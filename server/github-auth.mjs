/* Digital Arsenal — Stage 3B: GitHub App User Authorization & Private Repo Manager
 *
 * Implements the official GitHub App user-to-server authorization flow:
 *   - PKCE (S256 code_challenge / code_verifier)
 *   - Cryptographic single-use OAuth state (CSRF protection)
 *   - Server-side authorization code exchange (client secret & tokens stay on server)
 *   - Opaque HttpOnly, SameSite=Lax (Secure in production/HTTPS) session cookie
 *   - Explicit session expiration & logout invalidation
 *   - Private repository listing, verified ownership/permission selection, and confirmed creation
 *
 * NOTE: Stage 3B does NOT upload or sync library JSON (reserved for Stage 3C).
 */

import crypto from 'node:crypto';
import { createMemorySessionStore, validateSessionEncryptionKey } from './session-store.mjs';
import { parseTrustedProxySpec } from './security.mjs';

export { createMemorySessionStore };

export const SESSION_COOKIE_NAME = 'da_session';
export const DEFAULT_REPO_NAME = 'Digital-Arsenal-Data';
const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const DEFAULT_SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours
const SAFE_REPO_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
const FULL_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function getGitHubAppConfig(env = process.env) {
  const clientId = String(env.GITHUB_APP_CLIENT_ID || '').trim();
  const clientSecret = String(env.GITHUB_APP_CLIENT_SECRET || '').trim();
  const callbackUrl = String(env.GITHUB_APP_CALLBACK_URL || 'http://127.0.0.1:8000/auth/github/callback').trim();
  const isProduction = env.NODE_ENV === 'production';
  const secureCookie = isProduction || String(env.FORCE_SECURE_COOKIES || '').toLowerCase() === 'true';

  const rawTtl = env.SESSION_TTL_MS;
  const parsedTtl = rawTtl !== undefined && String(rawTtl).trim() !== '' ? Number(rawTtl) : DEFAULT_SESSION_TTL_MS;
  const ttlValid = Number.isFinite(parsedTtl) && parsedTtl >= 60_000;
  const sessionTtlMs = ttlValid ? parsedTtl : DEFAULT_SESSION_TTL_MS;

  const errors = [];
  const warnings = [];

  if (!clientId) {
    errors.push('GITHUB_APP_CLIENT_ID is missing.');
  }
  if (!clientSecret) {
    errors.push('GITHUB_APP_CLIENT_SECRET is missing.');
  }

  let validCallback = false;
  try {
    const u = new URL(callbackUrl);
    const protocolOk = u.protocol === 'https:' || (!isProduction && u.protocol === 'http:');
    const noCreds = !u.username && !u.password;
    const pathOk = u.pathname === '/auth/github/callback';
    validCallback = protocolOk && noCreds && pathOk;
    if (!validCallback) {
      errors.push(
        !pathOk
          ? 'GITHUB_APP_CALLBACK_URL must end with /auth/github/callback.'
          : 'GITHUB_APP_CALLBACK_URL must be a valid HTTPS URL in production (or HTTP localhost in development).'
      );
    }
  } catch {
    validCallback = false;
    errors.push('GITHUB_APP_CALLBACK_URL is not a valid URL.');
  }

  if (!ttlValid) {
    warnings.push('SESSION_TTL_MS must be >= 60000 ms; using default 28800000 ms (8 hours).');
  }

  const configured = Boolean(clientId && clientSecret && validCallback);
  return {
    configured,
    clientId,
    clientSecret,
    callbackUrl,
    isProduction,
    secureCookie,
    sessionTtlMs,
    errors,
    warnings,
    reason: configured ? null : errors.join(' ')
  };
}

export function validateStartupEnv(env = process.env) {
  const gh = getGitHubAppConfig(env);
  const errors = [...gh.errors];
  const warnings = [...gh.warnings];
  const port = Number(env.PORT || 8000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    errors.push('PORT must be an integer between 1 and 65535.');
  }

  const rawEncKey = String(env.SESSION_ENCRYPTION_KEY || '').trim();
  const mode = String(env.SESSION_PERSISTENCE || 'auto').trim().toLowerCase();
  if (gh.isProduction) {
    if (mode === 'memory') {
      errors.push('In-memory session store is forbidden in production.');
    }
    const keyCheck = validateSessionEncryptionKey(rawEncKey);
    if (!keyCheck.valid) {
      errors.push(keyCheck.error);
    }
  } else if (rawEncKey || mode === 'file') {
    const keyCheck = validateSessionEncryptionKey(rawEncKey);
    if (!keyCheck.valid) {
      errors.push(keyCheck.error);
    }
  } else {
    warnings.push('SESSION_ENCRYPTION_KEY is unset; using in-memory sessions in development (sessions will not survive server restarts).');
  }

  const proxyCheck = parseTrustedProxySpec(env.TRUSTED_PROXY_IPS || '');
  if (!proxyCheck.valid) {
    errors.push(...proxyCheck.errors);
  } else if (String(env.TRUST_PROXY || '').toLowerCase() === 'true' && proxyCheck.entries.length === 0) {
    warnings.push('TRUST_PROXY=true is ignored because TRUSTED_PROXY_IPS is empty.');
  }

  return {
    ok: errors.length === 0,
    githubConfigured: gh.configured,
    errors,
    warnings
  };
}

export function generateCodeVerifier() {
  return crypto.randomBytes(32).toString('base64url');
}

export function computeCodeChallenge(verifier) {
  return crypto.createHash('sha256').update(String(verifier)).digest('base64url');
}

export function generateOpaqueToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * Prevents open redirects by allowing only same-origin relative paths/hashes.
 */
export function sanitizeReturnTo(raw) {
  const str = String(raw || '').trim();
  if (!str) return '/#/settings';
  if (!str.startsWith('/') || str.startsWith('//') || str.includes('\\')) return '/#/settings';
  if (/[\r\n]/.test(str)) return '/#/settings';
  return str;
}

/**
 * Strips known token patterns from error messages before sending or logging.
 */
export function redactSecrets(input, extraSecrets = []) {
  let out = String(input || '');
  out = out.replace(/(gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})/g, '[REDACTED_TOKEN]');
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]');
  out = out.replace(/(client_secret|access_token|refresh_token|code)=([^&\s]+)/gi, '$1=[REDACTED]');
  for (const s of extraSecrets) {
    if (s && String(s).length >= 6) {
      out = out.split(String(s)).join('[REDACTED]');
    }
  }
  return out;
}

export function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) cookies[key] = decodeURIComponent(val);
  }
  return cookies;
}

export function buildSessionCookie(sessionId, { maxAgeSec, secure = false } = {}) {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionId)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec || 0))}`
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export function buildClearSessionCookie({ secure = false } = {}) {
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

/**
 * Strips all server-side tokens/secrets before returning session data to browser JS.
 */
export function toPublicSession(session) {
  if (!session) {
    return { authenticated: false, user: null, selectedRepo: null, expiresAt: null };
  }
  return {
    authenticated: true,
    user: {
      id: session.user.id,
      login: session.user.login,
      name: session.user.name || session.user.login,
      avatarUrl: session.user.avatarUrl || ''
    },
    selectedRepo: session.selectedRepo ? { ...session.selectedRepo } : null,
    expiresAt: new Date(session.expiresAt).toISOString()
  };
}

/* ==================== ENCRYPTED / PLUGGABLE SESSION STORE INTERFACE ==================== */
// createMemorySessionStore is imported & re-exported from ./session-store.mjs above.

/**
 * AES-256-GCM helpers for future persistent encrypted session stores.
 * Never store plaintext GitHub credentials in files or databases.
 */
export function encryptSessionPayload(sessionObj, secretKey) {
  const key = crypto.createHash('sha256').update(String(secretKey)).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(sessionObj), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${ciphertext.toString('base64url')}`;
}

export function decryptSessionPayload(token, secretKey) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('Invalid encrypted session format.');
  const key = crypto.createHash('sha256').update(String(secretKey)).digest();
  const iv = Buffer.from(parts[0], 'base64url');
  const tag = Buffer.from(parts[1], 'base64url');
  const ciphertext = Buffer.from(parts[2], 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  return JSON.parse(plain);
}

/**
 * Creates a self-contained GitHub App auth & private repo service.
 * Dependencies (env, fetchFn, nowFn, sessionStore) are injectable for deterministic tests.
 */
export function createGitHubAuthService({
  env = process.env,
  fetchFn = globalThis.fetch,
  nowFn = () => Date.now(),
  oauthBase = 'https://github.com',
  apiBase = 'https://api.github.com',
  sessionStore = createMemorySessionStore()
} = {}) {
  const states = new Map();
  const sessions = sessionStore;

  function purgeExpired() {
    const now = nowFn();
    for (const [key, st] of states.entries()) {
      if (st.expiresAt <= now) states.delete(key);
    }
    if (typeof sessions.cleanupExpired === 'function') {
      sessions.cleanupExpired(now);
    } else {
      for (const [id, sess] of sessions.entries()) {
        if (sess.expiresAt <= now) sessions.delete(id);
      }
    }
  }

  function findStateEntry(incomingState) {
    purgeExpired();
    if (!incomingState || typeof incomingState !== 'string') return null;
    for (const [storedState, entry] of states.entries()) {
      if (timingSafeEqualStr(storedState, incomingState)) {
        states.delete(storedState); // Single-use state (anti-replay)
        return entry;
      }
    }
    return null;
  }

  function getSessionFromCookie(cookieHeader) {
    purgeExpired();
    const cookies = parseCookies(cookieHeader);
    const sessionId = cookies[SESSION_COOKIE_NAME];
    if (!sessionId) return null;
    const session = sessions.get(sessionId);
    if (!session) return null;
    if (session.expiresAt <= nowFn()) {
      sessions.delete(sessionId);
      return null;
    }
    return session;
  }

  function startAuth({ returnTo = '/#/settings' } = {}) {
    const cfg = getGitHubAppConfig(env);
    if (!cfg.configured) {
      return { ok: false, status: 503, error: cfg.reason };
    }

    purgeExpired();
    const state = generateOpaqueToken(32);
    const codeVerifier = generateCodeVerifier();
    const codeChallenge = computeCodeChallenge(codeVerifier);
    const now = nowFn();

    states.set(state, {
      codeVerifier,
      returnTo: sanitizeReturnTo(returnTo),
      createdAt: now,
      expiresAt: now + STATE_TTL_MS
    });

    // GitHub App user authorization uses configured fine-grained permissions (NO legacy scope=repo)
    const authUrl = new URL(`${oauthBase}/login/oauth/authorize`);
    authUrl.searchParams.set('client_id', cfg.clientId);
    authUrl.searchParams.set('redirect_uri', cfg.callbackUrl);
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');

    return { ok: true, authorizeUrl: authUrl.toString(), state };
  }

  async function handleCallback({ code, state, error, errorDescription, isHttps = false } = {}) {
    const cfg = getGitHubAppConfig(env);
    if (!cfg.configured) {
      return { ok: false, status: 503, error: cfg.reason, redirectTo: '/#/settings?github_error=not_configured' };
    }

    if (error) {
      // Consume state if present so it cannot be replayed
      if (state) findStateEntry(state);
      const safeErr = error === 'access_denied' ? 'denied' : 'oauth_error';
      return {
        ok: false,
        status: 400,
        error: redactSecrets(errorDescription || `GitHub authorization error: ${error}`),
        redirectTo: `/#/settings?github_error=${safeErr}`
      };
    }

    const stateEntry = findStateEntry(state);
    if (!stateEntry) {
      return {
        ok: false,
        status: 400,
        error: 'Invalid or expired authorization state. Please try connecting again.',
        redirectTo: '/#/settings?github_error=invalid_state'
      };
    }

    if (!code || typeof code !== 'string' || !code.trim()) {
      return {
        ok: false,
        status: 400,
        error: 'Missing authorization code from GitHub callback.',
        redirectTo: '/#/settings?github_error=missing_code'
      };
    }

    // Server-side code exchange with PKCE code_verifier
    let tokenResp;
    try {
      tokenResp = await fetchFn(`${oauthBase}/login/oauth/access_token`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': 'DigitalArsenalServer/0.3'
        },
        body: JSON.stringify({
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          code: code.trim(),
          redirect_uri: cfg.callbackUrl,
          code_verifier: stateEntry.codeVerifier
        })
      });
    } catch (err) {
      return {
        ok: false,
        status: 502,
        error: redactSecrets(`Network error contacting GitHub token endpoint: ${err.message}`, [cfg.clientSecret]),
        redirectTo: '/#/settings?github_error=network_error'
      };
    }

    const tokenData = await tokenResp.json().catch(() => ({}));
    if (!tokenResp.ok || !tokenData.access_token || tokenData.error) {
      return {
        ok: false,
        status: 401,
        error: redactSecrets(tokenData.error_description || tokenData.error || 'Failed to exchange authorization code.', [cfg.clientSecret, tokenData.access_token]),
        redirectTo: '/#/settings?github_error=token_exchange_failed'
      };
    }

    // Fetch authenticated user identity directly from GitHub
    let userResp;
    try {
      userResp = await fetchFn(`${apiBase}/user`, {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${tokenData.access_token}`,
          'User-Agent': 'DigitalArsenalServer/0.3'
        }
      });
    } catch (err) {
      return {
        ok: false,
        status: 502,
        error: redactSecrets(`Network error loading GitHub user identity: ${err.message}`, [tokenData.access_token]),
        redirectTo: '/#/settings?github_error=network_error'
      };
    }

    if (!userResp.ok) {
      return {
        ok: false,
        status: 401,
        error: 'GitHub rejected the access token while verifying user identity.',
        redirectTo: '/#/settings?github_error=user_fetch_failed'
      };
    }

    const userData = await userResp.json();
    const now = nowFn();
    const tokenTtlMs = tokenData.expires_in ? Math.min(cfg.sessionTtlMs, Number(tokenData.expires_in) * 1000) : cfg.sessionTtlMs;
    const sessionId = generateOpaqueToken(32);

    const session = {
      id: sessionId,
      user: {
        id: userData.id,
        login: userData.login,
        name: userData.name || userData.login,
        avatarUrl: userData.avatar_url || ''
      },
      accessToken: tokenData.access_token,
      tokenExpiresAt: tokenData.expires_in ? now + Number(tokenData.expires_in) * 1000 : (now + cfg.sessionTtlMs),
      refreshToken: tokenData.refresh_token || null,
      selectedRepo: null,
      cloudMeta: {
        remoteSha: null,
        remoteRevision: null,
        lastCloudReadAt: null,
        lastCloudWriteAt: null
      },
      createdAt: now,
      expiresAt: now + tokenTtlMs
    };
    sessions.set(sessionId, session);

    const cookie = buildSessionCookie(sessionId, {
      maxAgeSec: Math.floor(tokenTtlMs / 1000),
      secure: cfg.secureCookie || Boolean(isHttps)
    });

    return {
      ok: true,
      session: toPublicSession(session),
      setCookie: cookie,
      redirectTo: `${stateEntry.returnTo}?github_connected=1`
    };
  }

  function logout(cookieHeader, { isHttps = false } = {}) {
    const cfg = getGitHubAppConfig(env);
    const cookies = parseCookies(cookieHeader);
    const sessionId = cookies[SESSION_COOKIE_NAME];
    if (sessionId) {
      sessions.delete(sessionId);
    }
    return {
      ok: true,
      setCookie: buildClearSessionCookie({ secure: cfg.secureCookie || Boolean(isHttps) })
    };
  }

  async function refreshUserAccessToken(session) {
    const cfg = getGitHubAppConfig(env);
    if (!cfg.configured || !session?.refreshToken) {
      return false;
    }
    try {
      const resp = await fetchFn(`${oauthBase}/login/oauth/access_token`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': 'DigitalArsenalServer/0.3'
        },
        body: JSON.stringify({
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          grant_type: 'refresh_token',
          refresh_token: session.refreshToken
        })
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.access_token || data.error) {
        sessions.delete(session.id);
        return false;
      }
      const now = nowFn();
      session.accessToken = data.access_token;
      if (data.refresh_token) session.refreshToken = data.refresh_token;
      session.tokenExpiresAt = data.expires_in ? now + Number(data.expires_in) * 1000 : (now + cfg.sessionTtlMs);
      session.expiresAt = Math.max(session.expiresAt, session.tokenExpiresAt);
      sessions.set(session.id, session);
      return true;
    } catch {
      return false;
    }
  }

  async function ensureValidAccessToken(session) {
    if (!session || !session.accessToken) return { ok: false, error: 'Authentication required.' };
    const now = nowFn();
    const expiresAt = Number(session.tokenExpiresAt || session.expiresAt || 0);
    if (expiresAt > 0 && now >= expiresAt - 30_000) {
      if (session.refreshToken) {
        const refreshed = await refreshUserAccessToken(session);
        if (refreshed) return { ok: true, accessToken: session.accessToken };
      }
      sessions.delete(session.id);
      return { ok: false, error: 'GitHub token expired. Please reconnect your GitHub account.' };
    }
    return { ok: true, accessToken: session.accessToken };
  }

  function invalidateSession(session) {
    if (session?.id) sessions.delete(session.id);
  }

  async function githubApi(session, path, options = {}) {
    const tokenCheck = await ensureValidAccessToken(session);
    if (!tokenCheck.ok) {
      return { ok: false, status: 401, json: async () => ({ message: tokenCheck.error }), headers: new Headers() };
    }
    const resp = await fetchFn(`${apiBase}${path}`, {
      ...options,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${session.accessToken}`,
        'User-Agent': 'DigitalArsenalServer/0.3',
        ...(options.headers || {})
      }
    });
    if (resp.status === 401) {
      // Token revoked or expired upstream: attempt refresh once if refreshToken exists
      if (session.refreshToken && await refreshUserAccessToken(session)) {
        const retryResp = await fetchFn(`${apiBase}${path}`, {
          ...options,
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${session.accessToken}`,
            'User-Agent': 'DigitalArsenalServer/0.3',
            ...(options.headers || {})
          }
        });
        if (retryResp.status !== 401) return retryResp;
      }
      sessions.delete(session.id);
    }
    return resp;
  }

  async function listPrivateRepos(session) {
    if (!session) return { ok: false, status: 401, error: 'Authentication required.' };
    let resp;
    try {
      resp = await githubApi(session, '/user/repos?visibility=private&affiliation=owner,collaborator,organization_member&sort=updated&per_page=100');
    } catch (err) {
      return { ok: false, status: 502, error: redactSecrets(`Network error listing repositories: ${err.message}`, [session.accessToken]) };
    }
    if (resp.status === 401) {
      return { ok: false, status: 401, error: 'GitHub session expired or access was revoked. Please reconnect.' };
    }
    if (!resp.ok) {
      return { ok: false, status: resp.status, error: `GitHub API returned HTTP ${resp.status} while listing repositories.` };
    }
    const list = await resp.json();
    const privateRepos = (Array.isArray(list) ? list : [])
      .filter((r) => r && r.private === true)
      .map((r) => ({
        id: r.id,
        fullName: r.full_name,
        owner: r.owner?.login || '',
        name: r.name,
        private: true,
        htmlUrl: r.html_url,
        defaultBranch: r.default_branch || 'main',
        updatedAt: r.updated_at || null,
        permissions: {
          read: Boolean(r.permissions?.pull),
          write: Boolean(r.permissions?.push)
        }
      }));
    return { ok: true, status: 200, repos: privateRepos };
  }

  async function selectRepository(session, { fullName } = {}) {
    if (!session) return { ok: false, status: 401, error: 'Authentication required.' };
    const cleanFull = String(fullName || '').trim();
    if (!FULL_REPO_RE.test(cleanFull)) {
      return { ok: false, status: 400, error: 'Repository identifier must be in "owner/repo" format.' };
    }

    const [owner, repo] = cleanFull.split('/');
    let resp;
    try {
      resp = await githubApi(session, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
    } catch (err) {
      return { ok: false, status: 502, error: redactSecrets(`Network error verifying repository: ${err.message}`, [session.accessToken]) };
    }

    if (resp.status === 401) {
      return { ok: false, status: 401, error: 'GitHub session expired or access was revoked. Please reconnect.' };
    }
    if (resp.status === 404) {
      return { ok: false, status: 404, error: `Repository "${cleanFull}" was not found or your GitHub App does not have access to it.` };
    }
    if (!resp.ok) {
      return { ok: false, status: resp.status, error: `GitHub API returned HTTP ${resp.status} while verifying repository.` };
    }

    const data = await resp.json();
    // STRICT: Never silently accept a public repository!
    if (data.private !== true) {
      return { ok: false, status: 403, error: `Repository "${data.full_name}" is public. Digital Arsenal requires a private repository.` };
    }

    const canRead = Boolean(data.permissions?.pull);
    const canWrite = Boolean(data.permissions?.push);
    if (!canRead || !canWrite) {
      return { ok: false, status: 403, error: `Missing required contents read/write permissions on "${data.full_name}".` };
    }

    session.selectedRepo = {
      id: data.id,
      fullName: data.full_name,
      owner: data.owner?.login || owner,
      name: data.name || repo,
      private: true,
      htmlUrl: data.html_url,
      defaultBranch: data.default_branch || 'main',
      permissions: { read: true, write: true },
      verifiedAt: new Date(nowFn()).toISOString()
    };
    sessions.set(session.id, session);

    return { ok: true, status: 200, selectedRepo: { ...session.selectedRepo }, session: toPublicSession(session) };
  }

  async function createPrivateRepository(session, { name = DEFAULT_REPO_NAME, confirm = false } = {}) {
    if (!session) return { ok: false, status: 401, error: 'Authentication required.' };
    // STRICT: Never create a repository without explicit user confirmation
    if (confirm !== true) {
      return { ok: false, status: 400, error: 'Explicit user confirmation is required before creating a repository.' };
    }

    const repoName = String(name || DEFAULT_REPO_NAME).trim() || DEFAULT_REPO_NAME;
    if (!SAFE_REPO_NAME_RE.test(repoName)) {
      return { ok: false, status: 400, error: 'Invalid repository name. Use letters, numbers, ".", "_", or "-".' };
    }

    let resp;
    try {
      resp = await githubApi(session, '/user/repos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: repoName,
          private: true,
          auto_init: false,
          description: 'Private Digital Arsenal library storage (connected in Stage 3B; sync in Stage 3C).'
        })
      });
    } catch (err) {
      return { ok: false, status: 502, error: redactSecrets(`Network error creating repository: ${err.message}`, [session.accessToken]) };
    }

    if (resp.status === 401) {
      return { ok: false, status: 401, error: 'GitHub session expired or access was revoked. Please reconnect.' };
    }
    if (resp.status === 403) {
      return { ok: false, status: 403, error: 'GitHub App lacks permission to create repositories. Create a private repository named "Digital-Arsenal-Data" on GitHub and select it instead.' };
    }
    if (resp.status === 422) {
      const errBody = await resp.json().catch(() => ({}));
      return { ok: false, status: 422, error: redactSecrets(errBody.message || `Repository "${repoName}" already exists or name is invalid.`) };
    }
    if (!resp.ok) {
      return { ok: false, status: resp.status, error: `GitHub API returned HTTP ${resp.status} while creating repository.` };
    }

    const data = await resp.json();
    if (data.private !== true) {
      return { ok: false, status: 500, error: 'Created repository was not marked private. Aborting connection.' };
    }

    session.selectedRepo = {
      id: data.id,
      fullName: data.full_name,
      owner: data.owner?.login || session.user.login,
      name: data.name || repoName,
      private: true,
      htmlUrl: data.html_url,
      defaultBranch: data.default_branch || 'main',
      permissions: { read: true, write: true },
      verifiedAt: new Date(nowFn()).toISOString()
    };
    sessions.set(session.id, session);

    return { ok: true, status: 201, selectedRepo: { ...session.selectedRepo }, session: toPublicSession(session) };
  }

  function disconnectRepository(session) {
    if (!session) return { ok: false, status: 401, error: 'Authentication required.' };
    session.selectedRepo = null;
    sessions.set(session.id, session);
    return { ok: true, status: 200, session: toPublicSession(session) };
  }

  function saveSession(session) {
    if (session?.id) {
      sessions.set(session.id, session);
    }
  }

  function getSessionStoreDiagnostics() {
    if (typeof sessions.getDiagnostics === 'function') {
      return sessions.getDiagnostics();
    }
    return {
      storeType: sessions.isPersistent ? 'persistent' : 'memory',
      persistent: Boolean(sessions.isPersistent),
      encryptionConfigured: Boolean(sessions.encryptionValid),
      operational: true
    };
  }

  // Expose minimal test inspection hook (never returns secrets)
  return {
    isSessionPersistent: Boolean(sessions.isPersistent),
    startAuth,
    handleCallback,
    getSessionFromCookie,
    logout,
    listPrivateRepos,
    selectRepository,
    createPrivateRepository,
    disconnectRepository,
    githubApi,
    ensureValidAccessToken,
    invalidateSession,
    saveSession,
    getSessionStoreDiagnostics
  };
}
