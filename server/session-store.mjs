/* Digital Arsenal — Stage 4.2: Persistent Encrypted Session Store
 *
 * Persists server-side GitHub App sessions across backend restarts using:
 *   - AES-256-GCM authenticated encryption with a 64-char hex (32-byte) key
 *   - Fresh 12-byte random IV (nonce) per write + AAD bound to hashed session ID
 *   - Atomic write-temp + rename persistence outside public static directories
 *   - Restricted permissions (0700 directory, 0600 session files where supported)
 *   - Safe handling of missing, expired, corrupted, or undecryptable records
 *
 * Never stores plaintext GitHub access tokens on disk and never exposes
 * session files, session IDs, or encryption keys to frontend code.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const KEY_HEX_RE = /^[0-9a-fA-F]{64}$/;
const ZERO_KEY_RE = /^0{64}$/;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{16,256}$/;
const SESSION_FILE_EXT = '.session.json';

export function validateSessionEncryptionKey(rawKey) {
  const keyStr = String(rawKey || '').trim();
  if (!keyStr) {
    return { valid: false, keyBuffer: null, error: 'SESSION_ENCRYPTION_KEY is missing.' };
  }
  if (!KEY_HEX_RE.test(keyStr)) {
    return {
      valid: false,
      keyBuffer: null,
      error: 'SESSION_ENCRYPTION_KEY must be a 64-character hexadecimal string (32 bytes).'
    };
  }
  if (ZERO_KEY_RE.test(keyStr)) {
    return {
      valid: false,
      keyBuffer: null,
      error: 'SESSION_ENCRYPTION_KEY must not be all zeros.'
    };
  }
  return {
    valid: true,
    keyBuffer: Buffer.from(keyStr, 'hex'),
    error: null
  };
}

export function isValidSessionId(sessionId) {
  return typeof sessionId === 'string' && SAFE_SESSION_ID_RE.test(sessionId);
}

function hashSessionId(sessionId) {
  return crypto.createHash('sha256').update(sessionId, 'utf8').digest('hex');
}

export function encryptSessionRecord(sessionObj, keyBuffer, aadString = '') {
  if (!Buffer.isBuffer(keyBuffer) || keyBuffer.length !== 32) {
    throw new Error('Invalid 32-byte encryption key buffer.');
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuffer, iv);
  if (aadString) {
    cipher.setAAD(Buffer.from(aadString, 'utf8'));
  }
  const plaintext = Buffer.from(JSON.stringify(sessionObj), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    ciphertext: ciphertext.toString('base64url')
  };
}

export function decryptSessionRecord(envelope, keyBuffer, aadString = '') {
  if (!Buffer.isBuffer(keyBuffer) || keyBuffer.length !== 32) {
    throw new Error('Invalid 32-byte encryption key buffer.');
  }
  if (!envelope || typeof envelope !== 'object' || envelope.v !== 1 || envelope.alg !== 'aes-256-gcm') {
    throw new Error('Unsupported or malformed encrypted session envelope.');
  }
  const iv = Buffer.from(String(envelope.iv || ''), 'base64url');
  const tag = Buffer.from(String(envelope.tag || ''), 'base64url');
  const ciphertext = Buffer.from(String(envelope.ciphertext || ''), 'base64url');
  if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    throw new Error('Malformed AES-256-GCM parameters.');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuffer, iv);
  if (aadString) {
    decipher.setAAD(Buffer.from(aadString, 'utf8'));
  }
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  return JSON.parse(plain);
}

export function createMemorySessionStore() {
  const map = new Map();
  return {
    storeType: 'memory',
    isPersistent: false,
    encryptionValid: false,
    isOperational: true,
    get: (id) => (isValidSessionId(id) ? map.get(id) || null : null),
    set: (id, session) => {
      if (!isValidSessionId(id)) throw new Error('Invalid session identifier.');
      map.set(id, session);
    },
    delete: (id) => {
      if (!isValidSessionId(id)) return;
      map.delete(id);
    },
    entries: () => map.entries(),
    cleanupExpired: (now = Date.now()) => {
      let removed = 0;
      for (const [id, sess] of map.entries()) {
        if (!sess || sess.expiresAt <= now) {
          map.delete(id);
          removed++;
        }
      }
      return removed;
    },
    getDiagnostics: () => ({
      storeType: 'memory',
      persistent: false,
      encryptionConfigured: false,
      operational: true
    })
  };
}

export function createEncryptedFileSessionStore({
  dir,
  encryptionKey,
  nowFn = () => Date.now()
} = {}) {
  if (!dir || typeof dir !== 'string') {
    throw new Error('Persistent session store directory is required.');
  }
  const keyCheck = validateSessionEncryptionKey(encryptionKey);
  if (!keyCheck.valid) {
    throw new Error(keyCheck.error);
  }
  const keyBuffer = keyCheck.keyBuffer;
  const resolvedDir = path.resolve(dir);

  fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(resolvedDir, 0o700);
  } catch { /* chmod may be a no-op on Windows */ }

  const cache = new Map();
  let tmpCounter = 0;
  let corruptedCountOnBoot = 0;

  function filePathForHash(fileHash) {
    const candidate = path.resolve(resolvedDir, `${fileHash}${SESSION_FILE_EXT}`);
    if (!candidate.startsWith(resolvedDir + path.sep)) {
      throw new Error('Unsafe session file path.');
    }
    return candidate;
  }

  function safeUnlink(filePath) {
    try {
      fs.unlinkSync(filePath);
    } catch { /* ignore */ }
  }

  // Hydrate valid non-expired sessions on startup; safely discard corrupted/undecryptable files
  function loadAllFromDisk() {
    const now = nowFn();
    let files = [];
    try {
      files = fs.readdirSync(resolvedDir);
    } catch {
      return;
    }
    for (const name of files) {
      if (name.includes('.tmp.')) {
        safeUnlink(path.join(resolvedDir, name));
        continue;
      }
      if (!name.endsWith(SESSION_FILE_EXT)) continue;
      const fileHash = name.slice(0, -SESSION_FILE_EXT.length);
      if (!/^[0-9a-f]{64}$/.test(fileHash)) continue;
      const fullPath = filePathForHash(fileHash);
      try {
        const raw = fs.readFileSync(fullPath, 'utf8');
        const envelope = JSON.parse(raw);
        const session = decryptSessionRecord(envelope, keyBuffer, fileHash);
        if (!session || !isValidSessionId(session.id) || hashSessionId(session.id) !== fileHash) {
          throw new Error('Session ID mismatch.');
        }
        if (typeof session.expiresAt !== 'number' || session.expiresAt <= now) {
          safeUnlink(fullPath);
          continue;
        }
        cache.set(session.id, session);
      } catch {
        // Corrupted, tampered, or encrypted with an old key -> invalidate safely without crashing
        corruptedCountOnBoot++;
        safeUnlink(fullPath);
      }
    }
  }

  loadAllFromDisk();

  function writeSessionAtomic(sessionId, sessionObj) {
    const fileHash = hashSessionId(sessionId);
    const targetPath = filePathForHash(fileHash);
    const tmpPath = path.join(resolvedDir, `${fileHash}${SESSION_FILE_EXT}.tmp.${process.pid}.${++tmpCounter}`);
    const envelope = encryptSessionRecord(sessionObj, keyBuffer, fileHash);
    const json = JSON.stringify(envelope);

    fs.writeFileSync(tmpPath, json, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch { /* ignore on Windows */ }
    fs.renameSync(tmpPath, targetPath);
  }

  function removeSessionFile(sessionId) {
    const fileHash = hashSessionId(sessionId);
    safeUnlink(filePathForHash(fileHash));
  }

  return {
    storeType: 'encrypted-file',
    isPersistent: true,
    encryptionValid: true,
    isOperational: true,

    get(id) {
      if (!isValidSessionId(id)) return null;
      const sess = cache.get(id);
      if (!sess) return null;
      if (sess.expiresAt <= nowFn()) {
        this.delete(id);
        return null;
      }
      return sess;
    },

    set(id, session) {
      if (!isValidSessionId(id)) {
        throw new Error('Invalid session identifier.');
      }
      if (!session || typeof session !== 'object') {
        throw new Error('Invalid session payload.');
      }
      const copy = JSON.parse(JSON.stringify(session));
      writeSessionAtomic(id, copy);
      cache.set(id, copy);
    },

    delete(id) {
      if (!isValidSessionId(id)) return;
      cache.delete(id);
      removeSessionFile(id);
    },

    entries() {
      return cache.entries();
    },

    cleanupExpired(now = nowFn()) {
      let removed = 0;
      for (const [id, sess] of Array.from(cache.entries())) {
        if (!sess || sess.expiresAt <= now) {
          this.delete(id);
          removed++;
        }
      }
      return removed;
    },

    getDiagnostics() {
      return {
        storeType: 'encrypted-file',
        persistent: true,
        encryptionConfigured: true,
        operational: true,
        invalidatedOnBoot: corruptedCountOnBoot
      };
    }
  };
}

/**
 * Selects and validates the server SessionStore from environment variables.
 * - Production: MUST use encrypted persistent storage; throws if SESSION_ENCRYPTION_KEY is missing/invalid.
 * - Development: Uses encrypted persistent storage when SESSION_ENCRYPTION_KEY is set;
 *   explicitly falls back to in-memory store when unset (never when an invalid key is provided).
 */
export function createConfiguredSessionStore({
  env = process.env,
  defaultDir = path.resolve(process.cwd(), '.sessions'),
  nowFn = () => Date.now()
} = {}) {
  const isProduction = env.NODE_ENV === 'production';
  const rawKey = String(env.SESSION_ENCRYPTION_KEY || '').trim();
  const sessionDir = String(env.SESSION_STORE_DIR || '').trim() || defaultDir;
  const mode = String(env.SESSION_PERSISTENCE || 'auto').trim().toLowerCase();

  if (isProduction) {
    if (mode === 'memory') {
      throw new Error('In-memory session store is forbidden in production. Configure persistent encrypted sessions with SESSION_ENCRYPTION_KEY.');
    }
    const check = validateSessionEncryptionKey(rawKey);
    if (!check.valid) {
      throw new Error(`Production startup blocked: ${check.error}`);
    }
    return createEncryptedFileSessionStore({ dir: sessionDir, encryptionKey: rawKey, nowFn });
  }

  if (mode === 'file' || rawKey) {
    const check = validateSessionEncryptionKey(rawKey);
    if (!check.valid) {
      throw new Error(`Invalid persistent session configuration: ${check.error}`);
    }
    return createEncryptedFileSessionStore({ dir: sessionDir, encryptionKey: rawKey, nowFn });
  }

  return createMemorySessionStore();
}
