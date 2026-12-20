/* Digital Arsenal — Stage 3C.1: Server-Mediated GitHub Cloud Storage Engine
 *
 * Canonical repository layout (fixed paths — no client-supplied path traversal):
 *   library/library.json
 *   metadata/manifest.json
 *   backups/previous-version.json
 *
 * Security & Integrity Guarantees:
 *   - Credentials remain strictly in server-side sessions (never sent to browser).
 *   - Revalidates repository ownership, private === true, and read/write permissions on every call.
 *   - Optimistic concurrency via GitHub Contents API SHA checks (refuses 409 on conflict).
 *   - Verifies every write by reading the file back from GitHub and checking integrity + SHA.
 *   - Never strips compatible unknown fields; always strips accidental secret keys.
 */

import crypto from 'node:crypto';
import { redactSecrets } from './github-auth.mjs';
import { TYPE_MAP, STATUS_MAP, isValidUrl, slugify } from '../assets/js/resources.js';

export const CURRENT_CLOUD_SCHEMA_VERSION = 1;
export const CLOUD_LIBRARY_PATH = 'library/library.json';
export const CLOUD_MANIFEST_PATH = 'metadata/manifest.json';
export const CLOUD_BACKUP_PATH = 'backups/previous-version.json';
export const CLOUD_DOCUMENT_ID = 'digital-arsenal-library';
export const MAX_CLOUD_PAYLOAD_BYTES = 10 * 1024 * 1024; // 10 MB safety limit

const FORBIDDEN_KEYS = new Set([
  'accessToken',
  'refreshToken',
  'clientSecret',
  'oauthState',
  'codeVerifier',
  'sessionId',
  'da_session'
]);

function stripForbiddenKeys(value) {
  if (Array.isArray(value)) {
    return value.map(stripForbiddenKeys);
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    out[k] = stripForbiddenKeys(v);
  }
  return out;
}

/**
 * Deterministic canonical JSON serialisation: sorts object keys lexicographically
 * at every nesting level while preserving array element ordering.
 */
export function canonicalJsonStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const entries = [];
  for (const k of keys) {
    if (value[k] === undefined) continue;
    entries.push(`${JSON.stringify(k)}:${canonicalJsonStringify(value[k])}`);
  }
  return `{${entries.join(',')}}`;
}

/**
 * Computes SHA-256 over the entire persisted cloud document (including settings
 * and compatible unknown fields), excluding ONLY integrity.checksum itself.
 */
export function computeDocumentChecksum(doc) {
  const clean = stripForbiddenKeys(doc);
  const forHash = { ...clean };
  if (forHash.integrity && typeof forHash.integrity === 'object' && !Array.isArray(forHash.integrity)) {
    const { checksum: _omit, ...restIntegrity } = forHash.integrity;
    forHash.integrity = restIntegrity;
  }
  const canonical = canonicalJsonStringify(forHash);
  return `sha256-${crypto.createHash('sha256').update(canonical, 'utf8').digest('hex')}`;
}

export function computeLibraryChecksum(resources = [], collections = [], tags = []) {
  return computeDocumentChecksum({ resources, collections, tags });
}

/**
 * Builds the canonical versioned cloud library JSON document, preserving compatible
 * unknown fields on both the document and individual resources.
 */
export function buildCloudDocument(payload = {}, { previousDoc = null, now = new Date().toISOString() } = {}) {
  const cleanPayload = stripForbiddenKeys(payload);
  const resources = (Array.isArray(cleanPayload.resources) ? cleanPayload.resources : []).map(stripForbiddenKeys);
  const collections = (Array.isArray(cleanPayload.collections) ? cleanPayload.collections : []).map(stripForbiddenKeys);
  const tags = (Array.isArray(cleanPayload.tags) ? cleanPayload.tags : []).map(stripForbiddenKeys);
  const settings = (cleanPayload.settings && typeof cleanPayload.settings === 'object' && !Array.isArray(cleanPayload.settings))
    ? stripForbiddenKeys(cleanPayload.settings)
    : {};

  const prevRev = Number(previousDoc?.revision || 0);
  const localRev = Number(cleanPayload.revision || 0);
  const nextRevision = Math.max(prevRev + 1, localRev, 1);

  const doc = {
    ...cleanPayload,
    app: 'Digital Arsenal',
    schemaVersion: CURRENT_CLOUD_SCHEMA_VERSION,
    documentId: String(cleanPayload.documentId || previousDoc?.documentId || CLOUD_DOCUMENT_ID),
    revision: nextRevision,
    createdAt: String(cleanPayload.createdAt || previousDoc?.createdAt || now),
    updatedAt: now,
    integrity: {
      resourceCount: resources.length,
      collectionCount: collections.length,
      tagCount: tags.length
    },
    resources,
    collections,
    tags,
    settings
  };

  doc.integrity.checksum = computeDocumentChecksum(doc);
  return stripForbiddenKeys(doc);
}

/**
 * Validates a cloud library JSON document strictly while preserving compatible unknown fields.
 */
export function validateCloudDocument(doc) {
  const errors = [];
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { valid: false, errors: ['Cloud library document must be a JSON object.'], document: null };
  }

  const schemaVersion = doc.schemaVersion ?? doc.version;
  if (typeof schemaVersion !== 'number' || !Number.isInteger(schemaVersion) || schemaVersion < 1) {
    errors.push('Cloud document is missing a valid integer "schemaVersion".');
  } else if (schemaVersion > CURRENT_CLOUD_SCHEMA_VERSION) {
    errors.push(`Unsupported cloud schemaVersion ${schemaVersion} (max supported: ${CURRENT_CLOUD_SCHEMA_VERSION}). Update Digital Arsenal before downloading.`);
  }

  if (!Array.isArray(doc.resources)) {
    errors.push('Cloud document is missing required "resources" array.');
  }
  if (doc.collections !== undefined && !Array.isArray(doc.collections)) {
    errors.push('Cloud document "collections" must be an array.');
  }
  if (doc.tags !== undefined && !Array.isArray(doc.tags)) {
    errors.push('Cloud document "tags" must be an array.');
  }

  if (errors.length > 0) {
    return { valid: false, errors, document: null };
  }

  const seenIds = new Set();
  const resources = doc.resources.map((raw, idx) => {
    const label = `Resource #${idx + 1}`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(`${label} must be an object.`);
      return raw;
    }
    if (typeof raw.id !== 'string' || !raw.id.trim()) {
      errors.push(`${label} is missing a valid string "id".`);
    } else if (seenIds.has(raw.id.trim())) {
      errors.push(`${label} duplicates resource ID "${raw.id}".`);
    } else {
      seenIds.add(raw.id.trim());
    }
    if (typeof raw.name !== 'string' || !raw.name.trim()) {
      errors.push(`${label} is missing a required string "name".`);
    }
    if (!TYPE_MAP[raw.type]) {
      errors.push(`${label} ("${raw.name || 'unnamed'}") has invalid type "${raw.type}".`);
    }
    if (!STATUS_MAP[raw.status]) {
      errors.push(`${label} ("${raw.name || 'unnamed'}") has invalid status "${raw.status}".`);
    }
    if (raw.url && !isValidUrl(raw.url)) {
      errors.push(`${label} ("${raw.name || 'unnamed'}") has invalid URL "${raw.url}".`);
    }
    return stripForbiddenKeys(raw);
  });

  // Validate relatedIds references
  resources.forEach((r, idx) => {
    if (!r || !Array.isArray(r.relatedIds)) return;
    r.relatedIds.forEach((rid) => {
      if (rid === r.id) {
        errors.push(`Resource #${idx + 1} ("${r.name}") contains a self-reference in relatedIds.`);
      } else if (!seenIds.has(rid)) {
        errors.push(`Resource #${idx + 1} ("${r.name}") references missing relatedId "${rid}".`);
      }
    });
  });

  if (errors.length > 0) {
    return { valid: false, errors, document: null };
  }

  // Verify integrity checksum over the entire persisted document (settings & unknown fields included)
  const collections = (doc.collections || []).map(stripForbiddenKeys);
  const tags = (doc.tags || []).map(stripForbiddenKeys);
  const sanitizedDoc = {
    ...stripForbiddenKeys(doc),
    schemaVersion,
    resources,
    collections,
    tags
  };
  if (doc.integrity?.checksum) {
    const expected = computeDocumentChecksum(sanitizedDoc);
    if (doc.integrity.checksum !== expected) {
      errors.push('Cloud document integrity checksum mismatch (file may be corrupted or edited externally).');
      return { valid: false, errors, document: null };
    }
  }

  return { valid: true, errors: [], document: sanitizedDoc };
}

function encodeBase64Utf8(obj) {
  const json = JSON.stringify(obj, null, 2);
  return Buffer.from(json, 'utf8').toString('base64');
}

function decodeBase64Utf8(b64) {
  const clean = String(b64 || '').replace(/\s+/g, '');
  return Buffer.from(clean, 'base64').toString('utf8');
}

function mapGitHubErrorStatus(resp) {
  if (resp.status === 401) {
    return { status: 401, error: 'GitHub session expired or access was revoked. Please reconnect GitHub.' };
  }
  if (resp.status === 403 || resp.status === 429) {
    const rem = resp.headers?.get?.('x-ratelimit-remaining');
    if (rem === '0' || resp.status === 429) {
      return { status: 429, error: 'GitHub API rate limit reached. Please wait a moment and try again.' };
    }
    return { status: 403, error: 'GitHub App lacks required permissions on this repository.' };
  }
  return { status: resp.status || 502, error: `GitHub API returned HTTP ${resp.status}.` };
}

/**
 * Revalidates session, selected repo ownership, private === true, and R/W permissions
 * directly against GitHub on every cloud operation.
 */
async function verifyRepoAccess(session, authService) {
  if (!session) {
    return { ok: false, status: 401, error: 'Authentication required. Please sign in with GitHub first.' };
  }
  if (!session.selectedRepo?.fullName) {
    return { ok: false, status: 400, error: 'No private repository selected. Choose or create a repository first.' };
  }

  const [owner, repo] = session.selectedRepo.fullName.split('/');
  let resp;
  try {
    resp = await authService.githubApi(session, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
  } catch (err) {
    return { ok: false, status: 502, error: redactSecrets(`Network error verifying repository: ${err.message}`) };
  }

  if (resp.status === 404) {
    return { ok: false, status: 404, error: `Selected repository "${session.selectedRepo.fullName}" was not found or access was removed.` };
  }
  if (!resp.ok) {
    return { ok: false, ...mapGitHubErrorStatus(resp) };
  }

  const data = await resp.json();
  if (data.private !== true) {
    return { ok: false, status: 403, error: `Repository "${data.full_name}" is no longer private. Cloud operations are blocked.` };
  }
  if (!data.permissions?.pull || !data.permissions?.push) {
    return { ok: false, status: 403, error: `Missing read/write contents permission on "${data.full_name}".` };
  }

  return { ok: true, owner: data.owner?.login || owner, repo: data.name || repo, fullName: data.full_name };
}

/**
 * Reads a file from GitHub Contents API, falling back to Git Blob API if >1 MB.
 */
async function readGitHubJsonFile(session, authService, owner, repo, filePath) {
  const apiPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${filePath}`;
  let resp;
  try {
    resp = await authService.githubApi(session, apiPath);
  } catch (err) {
    return { ok: false, status: 502, error: redactSecrets(`Network error reading "${filePath}": ${err.message}`) };
  }

  if (resp.status === 404) {
    return { ok: true, exists: false, sha: null, content: null };
  }
  if (!resp.ok) {
    return { ok: false, ...mapGitHubErrorStatus(resp) };
  }

  const data = await resp.json();
  if (Array.isArray(data)) {
    return { ok: false, status: 422, error: `Expected file at "${filePath}", found a directory.` };
  }

  let textContent = '';
  if (typeof data.content === 'string' && data.encoding === 'base64') {
    textContent = decodeBase64Utf8(data.content);
  } else if (data.sha) {
    // GitHub omits `content` for files >1 MB; fetch raw blob by SHA
    const blobResp = await authService.githubApi(session, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(data.sha)}`);
    if (!blobResp.ok) {
      return { ok: false, ...mapGitHubErrorStatus(blobResp) };
    }
    const blobData = await blobResp.json();
    textContent = decodeBase64Utf8(blobData.content);
  }

  try {
    const parsed = JSON.parse(textContent);
    return { ok: true, exists: true, sha: data.sha, content: parsed };
  } catch {
    return { ok: false, status: 422, error: `Cloud file "${filePath}" contains invalid JSON.` };
  }
}

async function writeGitHubJsonFile(session, authService, owner, repo, filePath, jsonObj, message, sha = null) {
  const apiPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${filePath}`;
  const body = {
    message,
    content: encodeBase64Utf8(jsonObj),
    ...(sha ? { sha } : {})
  };

  let resp;
  try {
    resp = await authService.githubApi(session, apiPath, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
  } catch (err) {
    return { ok: false, status: 502, error: redactSecrets(`Network error writing "${filePath}": ${err.message}`) };
  }

  if (resp.status === 409) {
    return { ok: false, status: 409, code: 'SHA_CONFLICT', error: `Remote file "${filePath}" changed concurrently on GitHub (SHA conflict).` };
  }
  if (!resp.ok) {
    return { ok: false, ...mapGitHubErrorStatus(resp) };
  }

  const data = await resp.json();
  return { ok: true, sha: data?.content?.sha || null };
}

function buildManifest(doc, librarySha, previousSha = null) {
  return {
    app: 'Digital Arsenal',
    schemaVersion: CURRENT_CLOUD_SCHEMA_VERSION,
    documentId: doc.documentId,
    revision: doc.revision,
    updatedAt: doc.updatedAt,
    libraryPath: CLOUD_LIBRARY_PATH,
    librarySha,
    backupPath: CLOUD_BACKUP_PATH,
    previousSha,
    integrity: doc.integrity
  };
}

function verifyManifestAgainstLibrary(manifest, doc, librarySha) {
  if (!manifest || typeof manifest !== 'object') {
    return { valid: false, error: 'Manifest is missing or not an object.' };
  }
  if (manifest.librarySha !== librarySha) {
    return { valid: false, error: `Manifest librarySha (${String(manifest.librarySha || 'none').slice(0, 7)}) does not match library.json SHA (${String(librarySha).slice(0, 7)}).` };
  }
  if (manifest.revision !== doc.revision) {
    return { valid: false, error: `Manifest revision (${manifest.revision}) does not match library.json revision (${doc.revision}).` };
  }
  if (doc.integrity?.checksum && manifest.integrity?.checksum !== doc.integrity.checksum) {
    return { valid: false, error: 'Manifest integrity checksum does not match library.json.' };
  }
  return { valid: true };
}

async function writeAndVerifyManifest(session, authService, owner, repo, doc, librarySha, previousSha = null) {
  const existingManifest = await readGitHubJsonFile(session, authService, owner, repo, CLOUD_MANIFEST_PATH);
  if (!existingManifest.ok && existingManifest.status !== 422) {
    return {
      ok: false,
      status: existingManifest.status || 502,
      partialSuccess: true,
      code: 'MANIFEST_READ_FAILED',
      libraryWritten: true,
      remoteSha: librarySha,
      error: `Library file was written (SHA ${String(librarySha).slice(0, 7)}), but reading existing manifest failed: ${existingManifest.error}`
    };
  }

  const manifest = buildManifest(doc, librarySha, previousSha);
  const manifestWrite = await writeGitHubJsonFile(
    session,
    authService,
    owner,
    repo,
    CLOUD_MANIFEST_PATH,
    manifest,
    `Update Digital Arsenal manifest (rev ${doc.revision})`,
    existingManifest.exists ? existingManifest.sha : null
  );
  if (!manifestWrite.ok) {
    return {
      ok: false,
      status: manifestWrite.status || 502,
      partialSuccess: true,
      code: 'MANIFEST_WRITE_FAILED',
      libraryWritten: true,
      remoteSha: librarySha,
      error: `Library file was written and verified (SHA ${String(librarySha).slice(0, 7)}), but updating metadata/manifest.json failed: ${manifestWrite.error}`
    };
  }

  const manifestReadBack = await readGitHubJsonFile(session, authService, owner, repo, CLOUD_MANIFEST_PATH);
  if (!manifestReadBack.ok || !manifestReadBack.exists) {
    return {
      ok: false,
      status: 502,
      partialSuccess: true,
      code: 'MANIFEST_VERIFY_FAILED',
      libraryWritten: true,
      remoteSha: librarySha,
      error: 'Library file was written, but reading back metadata/manifest.json for verification failed.'
    };
  }

  const check = verifyManifestAgainstLibrary(manifestReadBack.content, doc, librarySha);
  if (!check.valid || (manifestWrite.sha && manifestReadBack.sha !== manifestWrite.sha)) {
    return {
      ok: false,
      status: 502,
      partialSuccess: true,
      code: 'MANIFEST_VERIFY_FAILED',
      libraryWritten: true,
      remoteSha: librarySha,
      error: `Library file was written, but manifest verification failed: ${check.error || 'manifest SHA mismatch'}`
    };
  }

  return { ok: true, manifestSha: manifestReadBack.sha };
}

export function createCloudStorageService({ authService, nowFn = () => new Date().toISOString() } = {}) {
  async function getCloudStatus(session) {
    const repoCheck = await verifyRepoAccess(session, authService);
    if (!repoCheck.ok) return repoCheck;

    const libFile = await readGitHubJsonFile(session, authService, repoCheck.owner, repoCheck.repo, CLOUD_LIBRARY_PATH);
    if (!libFile.ok && libFile.status !== 422) {
      return libFile;
    }

    if (!libFile.exists) {
      session.cloudMeta = {
        ...(session.cloudMeta || {}),
        remoteSha: null,
        remoteRevision: null
      };
      authService.saveSession?.(session);
      return {
        ok: true,
        status: 200,
        initialized: false,
        manifestConsistent: true,
        repo: repoCheck.fullName,
        remoteSha: null,
        remoteRevision: null,
        lastUpdatedAt: null,
        resourceCount: 0,
        collectionCount: 0,
        tagCount: 0,
        lastCloudReadAt: session.cloudMeta?.lastCloudReadAt || null,
        lastCloudWriteAt: session.cloudMeta?.lastCloudWriteAt || null
      };
    }

    const doc = libFile.content || {};
    const valid = libFile.ok ? validateCloudDocument(doc) : { valid: false, errors: [libFile.error] };
    const manifestFile = await readGitHubJsonFile(session, authService, repoCheck.owner, repoCheck.repo, CLOUD_MANIFEST_PATH);
    let manifestConsistent = false;
    let manifestError = null;
    if (!manifestFile.ok) {
      manifestError = manifestFile.error || 'Could not read metadata/manifest.json.';
    } else if (!manifestFile.exists) {
      manifestError = 'metadata/manifest.json is missing.';
    } else {
      const mCheck = verifyManifestAgainstLibrary(manifestFile.content, doc, libFile.sha);
      manifestConsistent = mCheck.valid;
      if (!mCheck.valid) manifestError = mCheck.error;
    }

    session.cloudMeta = {
      ...(session.cloudMeta || {}),
      remoteSha: libFile.sha,
      remoteRevision: doc.revision ?? null,
      lastCloudReadAt: nowFn()
    };
    authService.saveSession?.(session);

    const allErrors = [...(valid.errors || [])];
    if (manifestError) allErrors.push(manifestError);

    return {
      ok: true,
      status: 200,
      initialized: true,
      valid: valid.valid && manifestConsistent,
      manifestConsistent,
      manifestError,
      validationErrors: allErrors,
      repo: repoCheck.fullName,
      remoteSha: libFile.sha,
      remoteRevision: doc.revision ?? null,
      lastUpdatedAt: doc.updatedAt || null,
      resourceCount: Array.isArray(doc.resources) ? doc.resources.length : 0,
      collectionCount: Array.isArray(doc.collections) ? doc.collections.length : 0,
      tagCount: Array.isArray(doc.tags) ? doc.tags.length : 0,
      lastCloudReadAt: session.cloudMeta.lastCloudReadAt,
      lastCloudWriteAt: session.cloudMeta?.lastCloudWriteAt || null
    };
  }

  async function initializeCloud(session, { confirm = false, library } = {}) {
    if (confirm !== true) {
      return { ok: false, status: 400, error: 'Explicit user confirmation is required to initialise the cloud library.' };
    }

    const repoCheck = await verifyRepoAccess(session, authService);
    if (!repoCheck.ok) return repoCheck;

    // Refuse to overwrite an existing cloud library
    const existing = await readGitHubJsonFile(session, authService, repoCheck.owner, repoCheck.repo, CLOUD_LIBRARY_PATH);
    if (!existing.ok && existing.status !== 422) return existing;
    if (existing.exists) {
      return {
        ok: false,
        status: 409,
        code: 'ALREADY_INITIALIZED',
        error: 'A cloud library already exists in this repository. Use Download or Upload instead of Initialising.'
      };
    }

    const now = nowFn();
    const doc = buildCloudDocument(library, { now });
    const validation = validateCloudDocument(doc);
    if (!validation.valid) {
      return { ok: false, status: 422, error: `Local library failed validation: ${validation.errors.join(' ')}` };
    }

    const writeRes = await writeGitHubJsonFile(
      session,
      authService,
      repoCheck.owner,
      repoCheck.repo,
      CLOUD_LIBRARY_PATH,
      validation.document,
      `Initialize Digital Arsenal cloud library (rev ${validation.document.revision})`
    );
    if (!writeRes.ok) return writeRes;

    // Read back and verify integrity + SHA before marking initialised
    const readBack = await readGitHubJsonFile(session, authService, repoCheck.owner, repoCheck.repo, CLOUD_LIBRARY_PATH);
    if (!readBack.ok || !readBack.exists) {
      return { ok: false, status: 502, error: 'Cloud upload verification failed: could not read back library.json.' };
    }
    const readBackValid = validateCloudDocument(readBack.content);
    if (!readBackValid.valid || (writeRes.sha && readBack.sha !== writeRes.sha)) {
      return { ok: false, status: 502, error: 'Cloud upload verification failed: SHA or integrity mismatch on read-back.' };
    }

    // Write and verify manifest before marking initialisation complete
    const manifestRes = await writeAndVerifyManifest(
      session,
      authService,
      repoCheck.owner,
      repoCheck.repo,
      readBackValid.document,
      readBack.sha,
      null
    );
    if (!manifestRes.ok) {
      // Preserve recovery route: record written library SHA so user can inspect/recover
      session.cloudMeta = {
        ...(session.cloudMeta || {}),
        remoteSha: readBack.sha,
        remoteRevision: readBackValid.document.revision,
        lastCloudReadAt: now
      };
      authService.saveSession?.(session);
      return manifestRes;
    }

    session.cloudMeta = {
      remoteSha: readBack.sha,
      remoteRevision: readBackValid.document.revision,
      lastCloudReadAt: now,
      lastCloudWriteAt: now
    };
    authService.saveSession?.(session);

    return {
      ok: true,
      status: 201,
      repo: repoCheck.fullName,
      remoteSha: readBack.sha,
      remoteRevision: readBackValid.document.revision,
      lastUpdatedAt: readBackValid.document.updatedAt,
      lastCloudWriteAt: now,
      integrity: readBackValid.document.integrity
    };
  }

  async function downloadCloud(session) {
    const repoCheck = await verifyRepoAccess(session, authService);
    if (!repoCheck.ok) return repoCheck;

    const libFile = await readGitHubJsonFile(session, authService, repoCheck.owner, repoCheck.repo, CLOUD_LIBRARY_PATH);
    if (!libFile.ok) return libFile;
    if (!libFile.exists) {
      return { ok: false, status: 404, error: 'No cloud library found in this repository. Initialise Cloud Library first.' };
    }

    const validation = validateCloudDocument(libFile.content);
    if (!validation.valid) {
      return {
        ok: false,
        status: 422,
        error: `Cloud library failed validation: ${validation.errors.join(' ')}`,
        validationErrors: validation.errors
      };
    }

    const now = nowFn();
    session.cloudMeta = {
      ...(session.cloudMeta || {}),
      remoteSha: libFile.sha,
      remoteRevision: validation.document.revision,
      lastCloudReadAt: now
    };
    authService.saveSession?.(session);

    return {
      ok: true,
      status: 200,
      repo: repoCheck.fullName,
      remoteSha: libFile.sha,
      lastCloudReadAt: now,
      document: validation.document
    };
  }

  async function backupCloud(session) {
    const repoCheck = await verifyRepoAccess(session, authService);
    if (!repoCheck.ok) return repoCheck;

    const currentLib = await readGitHubJsonFile(session, authService, repoCheck.owner, repoCheck.repo, CLOUD_LIBRARY_PATH);
    if (!currentLib.ok) return currentLib;
    if (!currentLib.exists) {
      return { ok: false, status: 404, error: 'Cannot back up: no cloud library exists yet.' };
    }

    const existingBackup = await readGitHubJsonFile(session, authService, repoCheck.owner, repoCheck.repo, CLOUD_BACKUP_PATH);
    if (!existingBackup.ok && existingBackup.status !== 422) return existingBackup;

    const backupWrite = await writeGitHubJsonFile(
      session,
      authService,
      repoCheck.owner,
      repoCheck.repo,
      CLOUD_BACKUP_PATH,
      currentLib.content,
      `Backup Digital Arsenal library (previous SHA ${String(currentLib.sha).slice(0, 7)})`,
      existingBackup.exists ? existingBackup.sha : null
    );
    if (!backupWrite.ok) return backupWrite;

    const verifyBackup = await readGitHubJsonFile(session, authService, repoCheck.owner, repoCheck.repo, CLOUD_BACKUP_PATH);
    if (!verifyBackup.ok || !verifyBackup.exists) {
      return { ok: false, status: 502, error: 'Cloud backup verification failed.' };
    }

    return {
      ok: true,
      status: 200,
      backupSha: verifyBackup.sha,
      previousLibrarySha: currentLib.sha
    };
  }

  async function uploadCloud(session, { expectedSha, library } = {}) {
    const repoCheck = await verifyRepoAccess(session, authService);
    if (!repoCheck.ok) return repoCheck;

    const currentRemote = await readGitHubJsonFile(session, authService, repoCheck.owner, repoCheck.repo, CLOUD_LIBRARY_PATH);
    if (!currentRemote.ok && currentRemote.status !== 422) return currentRemote;
    if (!currentRemote.exists) {
      return { ok: false, status: 409, code: 'NOT_INITIALIZED', error: 'Cloud library is not initialised yet. Use Initialise Cloud Library first.' };
    }

    // Strict SHA optimistic concurrency check (never blindly retry with new SHA!)
    if (!expectedSha || currentRemote.sha !== expectedSha) {
      return {
        ok: false,
        status: 409,
        code: 'SHA_CONFLICT',
        error: `Cloud library changed remotely (expected SHA ${String(expectedSha || 'none').slice(0, 7)}, remote is ${String(currentRemote.sha).slice(0, 7)}). Download or inspect the remote version before uploading.`,
        remoteSha: currentRemote.sha
      };
    }

    const now = nowFn();
    const doc = buildCloudDocument(library, { previousDoc: currentRemote.content, now });
    const validation = validateCloudDocument(doc);
    if (!validation.valid) {
      return { ok: false, status: 422, error: `Library failed validation: ${validation.errors.join(' ')}` };
    }

    // Preserve previous cloud version in backups/previous-version.json and verify before overwriting
    if (currentRemote.ok && currentRemote.content) {
      const backupRes = await backupCloud(session);
      if (!backupRes.ok) {
        return { ok: false, status: backupRes.status || 502, error: `Aborted upload because cloud backup failed: ${backupRes.error}` };
      }
    }

    const writeRes = await writeGitHubJsonFile(
      session,
      authService,
      repoCheck.owner,
      repoCheck.repo,
      CLOUD_LIBRARY_PATH,
      validation.document,
      `Update Digital Arsenal library (rev ${validation.document.revision})`,
      currentRemote.sha
    );
    if (!writeRes.ok) return writeRes;

    // Read back and verify integrity + SHA
    const readBack = await readGitHubJsonFile(session, authService, repoCheck.owner, repoCheck.repo, CLOUD_LIBRARY_PATH);
    if (!readBack.ok || !readBack.exists) {
      return { ok: false, status: 502, error: 'Upload verification failed: could not read back library.json from GitHub.' };
    }
    const readBackValid = validateCloudDocument(readBack.content);
    if (!readBackValid.valid || (writeRes.sha && readBack.sha !== writeRes.sha)) {
      return { ok: false, status: 502, error: 'Upload verification failed: checksum or SHA mismatch on read-back.' };
    }

    // Update and verify manifest before reporting upload success
    const manifestRes = await writeAndVerifyManifest(
      session,
      authService,
      repoCheck.owner,
      repoCheck.repo,
      readBackValid.document,
      readBack.sha,
      currentRemote.sha
    );
    if (!manifestRes.ok) {
      // Preserve recovery route: record new library SHA so next operation isn't stuck on stale SHA
      session.cloudMeta = {
        ...(session.cloudMeta || {}),
        remoteSha: readBack.sha,
        remoteRevision: readBackValid.document.revision,
        lastCloudReadAt: now
      };
      authService.saveSession?.(session);
      return manifestRes;
    }

    session.cloudMeta = {
      remoteSha: readBack.sha,
      remoteRevision: readBackValid.document.revision,
      lastCloudReadAt: now,
      lastCloudWriteAt: now
    };
    authService.saveSession?.(session);

    return {
      ok: true,
      status: 200,
      repo: repoCheck.fullName,
      remoteSha: readBack.sha,
      previousSha: currentRemote.sha,
      remoteRevision: readBackValid.document.revision,
      lastUpdatedAt: readBackValid.document.updatedAt,
      lastCloudWriteAt: now,
      integrity: readBackValid.document.integrity
    };
  }

  async function checkRemoteChanges(session, { knownSha = null, knownRevision = null, ifNoneMatch = null } = {}) {
    const repoCheck = await verifyRepoAccess(session, authService);
    if (!repoCheck.ok) return repoCheck;

    const cleanIfNoneMatch = ifNoneMatch ? String(ifNoneMatch).trim().replace(/^W\//, '') : null;
    const manifestFile = await readGitHubJsonFile(session, authService, repoCheck.owner, repoCheck.repo, CLOUD_MANIFEST_PATH);
    if (!manifestFile.ok) return manifestFile;

    if (manifestFile.exists && manifestFile.content?.librarySha) {
      const m = manifestFile.content;
      const remoteSha = m.librarySha;
      const remoteRevision = m.revision ?? null;
      const etag = `"${remoteSha}"`;
      const etagMatches = Boolean(cleanIfNoneMatch && (cleanIfNoneMatch === etag || cleanIfNoneMatch === remoteSha));
      const shaMatches = Boolean(knownSha && remoteSha === knownSha && (knownRevision == null || Number(remoteRevision) === Number(knownRevision)));

      if (etagMatches) {
        return {
          ok: true,
          status: 304,
          notModified: true,
          changed: false,
          initialized: true,
          repo: repoCheck.fullName,
          remoteSha,
          remoteRevision,
          checksum: m.checksum || null,
          updatedAt: m.updatedAt || null,
          resourceCount: m.resourceCount ?? null,
          etag
        };
      }

      return {
        ok: true,
        status: 200,
        changed: !shaMatches,
        initialized: true,
        repo: repoCheck.fullName,
        remoteSha,
        remoteRevision,
        checksum: m.checksum || null,
        updatedAt: m.updatedAt || null,
        resourceCount: m.resourceCount ?? null,
        etag
      };
    }

    // Fallback when manifest is absent: inspect library.json directly
    const libFile = await readGitHubJsonFile(session, authService, repoCheck.owner, repoCheck.repo, CLOUD_LIBRARY_PATH);
    if (!libFile.ok) return libFile;
    if (!libFile.exists) {
      return {
        ok: true,
        status: 200,
        changed: Boolean(knownSha),
        initialized: false,
        repo: repoCheck.fullName,
        remoteSha: null,
        remoteRevision: null,
        checksum: null,
        updatedAt: null,
        resourceCount: 0,
        etag: null
      };
    }

    const validation = validateCloudDocument(libFile.content);
    const remoteSha = libFile.sha;
    const remoteRevision = validation.valid ? validation.document.revision : null;
    const etag = `"${remoteSha}"`;
    const etagMatches = Boolean(cleanIfNoneMatch && (cleanIfNoneMatch === etag || cleanIfNoneMatch === remoteSha));
    if (etagMatches) {
      return {
        ok: true,
        status: 304,
        notModified: true,
        changed: false,
        initialized: true,
        repo: repoCheck.fullName,
        remoteSha,
        remoteRevision,
        checksum: validation.valid ? validation.document.integrity?.checksum : null,
        updatedAt: validation.valid ? validation.document.updatedAt : null,
        resourceCount: validation.valid ? validation.document.resources.length : null,
        etag
      };
    }

    const shaMatches = Boolean(knownSha && remoteSha === knownSha);
    return {
      ok: true,
      status: 200,
      changed: !shaMatches,
      initialized: true,
      repo: repoCheck.fullName,
      remoteSha,
      remoteRevision,
      checksum: validation.valid ? validation.document.integrity?.checksum : null,
      updatedAt: validation.valid ? validation.document.updatedAt : null,
      resourceCount: validation.valid ? validation.document.resources.length : null,
      etag,
      manifestWarning: manifestFile.exists ? 'Manifest missing librarySha.' : 'Manifest file missing.'
    };
  }

  return {
    getCloudStatus,
    initializeCloud,
    downloadCloud,
    uploadCloud,
    backupCloud,
    checkRemoteChanges
  };
}
