/* Digital Arsenal — Optional Zero-Dependency Backend Server (Stage 2)
 *
 * Serves the static frontend AND provides secure server-side endpoints for:
 *   - GET  /api/health                (capability probe; never leaks secrets)
 *   - POST /api/metadata/website      (SSRF-guarded website metadata extractor)
 *   - POST /api/metadata/github       (optional GitHub API proxy w/ server GITHUB_TOKEN)
 *   - POST /api/intelligence/analyze  (provider-independent AI adapter)
 *
 * Start: node server/index.mjs
 */

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createRateLimiter, parseTrustedProxySpec, detectHttpsRequest } from './security.mjs';
import { retrieveWebsiteMetadata } from './website-fetcher.mjs';
import { getAiProviderConfig, analyzeWithAiProvider } from './providers/ai-provider.mjs';
import { getGitHubAppConfig, validateStartupEnv, createGitHubAuthService, toPublicSession, redactSecrets } from './github-auth.mjs';
import { createConfiguredSessionStore } from './session-store.mjs';
import { createCloudStorageService, MAX_CLOUD_PAYLOAD_BYTES } from './cloud-storage.mjs';
import { parseGitHubRepositoryUrl } from '../assets/js/url-utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const APP_VERSION = '4.3.0';
const MAX_JSON_BODY = 64 * 1024;

function logServerEvent(level, event, details = '') {
  const safeDetails = details ? ` ${redactSecrets(String(details))}` : '';
  const line = `[${new Date().toISOString()}] [${level.toUpperCase()}] ${event}${safeDetails}`;
  if (level === 'error') console.error(line);
  else console.log(line);
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8'
};

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    Pragma: 'no-cache',
    ...extraHeaders
  });
  res.end(body);
}

function sendRedirect(res, location, extraHeaders = {}) {
  res.writeHead(302, {
    Location: location,
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders
  });
  res.end();
}

function isHttpsRequest(req) {
  return detectHttpsRequest(req, { env: process.env, trustedProxyConfig }).isHttps;
}

async function readJsonBody(req, maxBytes = MAX_JSON_BODY) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error(`Request payload exceeds ${Math.round(maxBytes / 1024)} KB limit.`);
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

async function handleGitHubProxy(url) {
  const gh = parseGitHubRepositoryUrl(url);
  if (!gh) {
    return { status: 400, body: { ok: false, status: 'failed', error: 'Invalid GitHub repository URL.' } };
  }
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'DigitalArsenalServer/0.2'
  };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  const repoUrl = `https://api.github.com/repos/${encodeURIComponent(gh.owner)}/${encodeURIComponent(gh.name)}`;
  const repoResp = await fetch(repoUrl, { headers });
  if (repoResp.status === 404) {
    return { status: 200, body: { ok: false, status: 'not-found', source: 'GitHub API', error: `Repository "${gh.fullName}" not found or private.`, metadata: null, readmeExcerpt: '', sources: [] } };
  }
  if (repoResp.status === 403 || repoResp.status === 429) {
    return { status: 429, body: { ok: false, status: 'rate-limited', source: 'GitHub API', error: 'GitHub API rate limit reached.' } };
  }
  if (!repoResp.ok) {
    return { status: 502, body: { ok: false, status: 'failed', source: 'GitHub API', error: `GitHub API returned HTTP ${repoResp.status}.` } };
  }
  const data = await repoResp.json();
  const sources = [{ type: 'github-api', label: 'GitHub API', url: repoUrl }];
  let readmeExcerpt = '';
  try {
    const readmeResp = await fetch(`${repoUrl}/readme`, { headers });
    if (readmeResp.ok) {
      const rData = await readmeResp.json();
      if (rData?.content && rData.encoding === 'base64') {
        readmeExcerpt = Buffer.from(rData.content, 'base64').toString('utf8').slice(0, 6000);
        sources.push({ type: 'github-readme', label: 'Repository README', url: rData.html_url || `${data.html_url}#readme` });
      }
    }
  } catch {
    // Non-fatal
  }
  return {
    status: 200,
    body: {
      ok: true,
      status: readmeExcerpt ? 'complete' : 'partial',
      source: readmeExcerpt ? 'GitHub API + README' : 'GitHub API',
      metadata: {
        name: data.name || gh.name,
        fullName: data.full_name || gh.fullName,
        owner: data.owner?.login || gh.owner,
        description: data.description || '',
        htmlUrl: data.html_url || gh.parentRepoUrl,
        language: data.language || '',
        stars: typeof data.stargazers_count === 'number' ? data.stargazers_count : null,
        forks: typeof data.forks_count === 'number' ? data.forks_count : null,
        topics: Array.isArray(data.topics) ? data.topics : [],
        defaultBranch: data.default_branch || '',
        repoCreatedAt: data.created_at || null,
        repoUpdatedAt: data.updated_at || data.pushed_at || null,
        license: data.license?.spdx_id && data.license.spdx_id !== 'NOASSERTION' ? data.license.spdx_id : '',
        parentRepoUrl: data.html_url || gh.parentRepoUrl,
        repoBranch: gh.branch || null,
        repoSubpath: gh.subpath || null
      },
      readmeExcerpt,
      sources
    }
  };
}

async function serveStatic(reqPath, res, rootDir = ROOT_DIR) {
  const safePath = reqPath === '/' ? '/index.html' : reqPath;
  const resolved = path.resolve(rootDir, `.${safePath}`);
  const rel = path.relative(rootDir, resolved);
  const segments = rel.split(path.sep);
  // Prevent directory traversal & never serve dot-files (.env, .sessions, .git, .dockerignore), server/, tests/, or docs/
  if (
    !resolved.startsWith(rootDir)
    || segments.some((seg) => seg.startsWith('.'))
    || segments[0] === 'server'
    || segments[0] === 'tests'
    || segments[0] === 'Dockerfile'
    || segments[0] === 'package.json'
  ) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  try {
    const content = await fs.readFile(resolved);
    const ext = path.extname(resolved).toLowerCase();
    const headers = {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff'
    };
    if (path.basename(resolved) === 'sw.js') {
      headers['Cache-Control'] = 'no-cache';
      headers['Service-Worker-Allowed'] = '/';
    }
    res.writeHead(200, headers);
    res.end(content);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
}

export function createAppServer({ env = process.env, rootDir = ROOT_DIR } = {}) {
  const isProduction = env.NODE_ENV === 'production';
  const port = Number(env.PORT || 8000);
  const host = String(env.HOST || (isProduction ? '0.0.0.0' : '127.0.0.1')).trim();

  const startupCheck = validateStartupEnv(env);
  const trustedProxyConfig = parseTrustedProxySpec(env.TRUSTED_PROXY_IPS || '');
  if (!trustedProxyConfig.valid) {
    throw new Error(`Invalid TRUSTED_PROXY_IPS configuration: ${trustedProxyConfig.errors.join(' ')}`);
  }
  if (isProduction && !startupCheck.ok) {
    throw new Error(`Production startup blocked: ${startupCheck.errors.join(' ')}`);
  }

  const checkRateLimit = createRateLimiter({ windowMs: 60_000, maxRequests: 60 });
  const checkAuthRateLimit = createRateLimiter({ windowMs: 60_000, maxRequests: 20 });
  const sessionStore = createConfiguredSessionStore({
    env,
    defaultDir: path.join(rootDir, '.sessions')
  });
  const githubAuth = createGitHubAuthService({ env, sessionStore });
  const cloudStorage = createCloudStorageService({ authService: githubAuth });
  let isShuttingDown = false;
  const startedAtMs = Date.now();

  function isHttps(req) {
    return detectHttpsRequest(req, { env, trustedProxyConfig }).isHttps;
  }

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const clientIp = req.socket.remoteAddress || 'unknown';

    if (urlObj.pathname === '/api/health' && req.method === 'GET') {
      const aiCfg = getAiProviderConfig(env);
      const ghCfg = getGitHubAppConfig(env);
      const storeDiag = githubAuth.getSessionStoreDiagnostics();
      const statusCode = isShuttingDown ? 503 : 200;
      return sendJson(res, statusCode, {
        service: 'digital-arsenal-backend',
        version: APP_VERSION,
        status: isShuttingDown ? 'shutting_down' : 'ok',
        environment: isProduction ? 'production' : 'development',
        uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
        ok: !isShuttingDown,
        capabilities: {
          websiteMetadata: true,
          githubProxy: true,
          githubTokenConfigured: Boolean(env.GITHUB_TOKEN),
          githubAuth: {
            configured: ghCfg.configured,
            sessionPersistent: githubAuth.isSessionPersistent,
            sessionStore: storeDiag,
            reason: isProduction ? null : ghCfg.reason,
            errors: isProduction ? [] : ghCfg.errors
          },
          ai: {
            configured: aiCfg.configured,
            provider: aiCfg.provider,
            model: aiCfg.model
          }
        }
      });
    }

  /* ==================== STAGE 3B: GITHUB APP AUTHENTICATION ==================== */
  if (urlObj.pathname.startsWith('/auth/')) {
    const authLimit = checkAuthRateLimit(clientIp);
    if (!authLimit.allowed) {
      return sendJson(res, 429, { ok: false, error: `Too many auth requests. Retry in ${authLimit.retryAfterSec}s.` });
    }

    if (isProduction && !isHttps(req)) {
      return sendJson(res, 403, { ok: false, error: 'HTTPS is required for authentication in production.' });
    }

    if (urlObj.pathname === '/auth/github/start' && req.method === 'GET') {
      const returnTo = urlObj.searchParams.get('returnTo') || '/#/settings';
      const result = githubAuth.startAuth({ returnTo });
      if (!result.ok) {
        return sendJson(res, result.status, { ok: false, error: result.error });
      }
      return sendRedirect(res, result.authorizeUrl);
    }

    if (urlObj.pathname === '/auth/github/callback' && req.method === 'GET') {
      const result = await githubAuth.handleCallback({
        code: urlObj.searchParams.get('code'),
        state: urlObj.searchParams.get('state'),
        error: urlObj.searchParams.get('error'),
        errorDescription: urlObj.searchParams.get('error_description'),
        isHttps: isHttps(req)
      });
      if (!result.ok) {
        return sendRedirect(res, result.redirectTo || '/#/settings?github_error=callback_failed');
      }
      return sendRedirect(res, result.redirectTo, { 'Set-Cookie': result.setCookie });
    }

    if (urlObj.pathname === '/auth/session' && req.method === 'GET') {
      const ghCfg = getGitHubAppConfig(env);
      const session = githubAuth.getSessionFromCookie(req.headers.cookie);
      return sendJson(res, 200, {
        configured: ghCfg.configured,
        configReason: isProduction ? null : ghCfg.reason,
        configErrors: isProduction ? [] : ghCfg.errors,
        ...toPublicSession(session)
      });
    }

    if (urlObj.pathname === '/auth/logout' && req.method === 'POST') {
      const result = githubAuth.logout(req.headers.cookie, { isHttps: isHttps(req) });
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': result.setCookie });
    }

    return sendJson(res, 404, { ok: false, error: 'Auth endpoint not found.' });
  }

  /* ==================== STAGE 3B: PRIVATE REPOSITORY CONNECTION ==================== */
  if (urlObj.pathname.startsWith('/api/github/repos')) {
    const limit = checkAuthRateLimit(clientIp);
    if (!limit.allowed) {
      return sendJson(res, 429, { ok: false, error: `Rate limit exceeded. Retry in ${limit.retryAfterSec}s.` });
    }

    const session = githubAuth.getSessionFromCookie(req.headers.cookie);
    if (!session) {
      return sendJson(res, 401, { ok: false, error: 'Authentication required. Please connect GitHub first.' });
    }

    if (urlObj.pathname === '/api/github/repos' && req.method === 'GET') {
      const result = await githubAuth.listPrivateRepos(session);
      return sendJson(res, result.status, result);
    }

    if (urlObj.pathname === '/api/github/repos/select' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const result = await githubAuth.selectRepository(session, { fullName: body.fullName });
        return sendJson(res, result.status, result);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (urlObj.pathname === '/api/github/repos/create' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const result = await githubAuth.createPrivateRepository(session, {
          name: body.name,
          confirm: body.confirm
        });
        return sendJson(res, result.status, result);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (urlObj.pathname === '/api/github/repos/disconnect' && req.method === 'POST') {
      const result = githubAuth.disconnectRepository(session);
      return sendJson(res, result.status, result);
    }

    return sendJson(res, 404, { ok: false, error: 'Repository endpoint not found.' });
  }

  /* ==================== STAGE 3C.1: GITHUB CLOUD STORAGE ==================== */
  if (urlObj.pathname.startsWith('/api/cloud/')) {
    const limit = checkAuthRateLimit(clientIp);
    if (!limit.allowed) {
      return sendJson(res, 429, { ok: false, error: `Rate limit exceeded. Retry in ${limit.retryAfterSec}s.` });
    }

    const session = githubAuth.getSessionFromCookie(req.headers.cookie);
    if (!session) {
      return sendJson(res, 401, { ok: false, error: 'Authentication required. Please connect GitHub first.' });
    }

    if (urlObj.pathname === '/api/cloud/status' && req.method === 'GET') {
      const result = await cloudStorage.getCloudStatus(session);
      return sendJson(res, result.status || (result.ok ? 200 : 500), result);
    }

    if (urlObj.pathname === '/api/cloud/initialize' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req, MAX_CLOUD_PAYLOAD_BYTES);
        const result = await cloudStorage.initializeCloud(session, {
          confirm: body.confirm,
          library: body.library
        });
        return sendJson(res, result.status || (result.ok ? 201 : 500), result);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
      }
    }

    if (urlObj.pathname === '/api/cloud/library' && req.method === 'GET') {
      const result = await cloudStorage.downloadCloud(session);
      return sendJson(res, result.status || (result.ok ? 200 : 500), result);
    }

    if (urlObj.pathname === '/api/cloud/library' && req.method === 'PUT') {
      try {
        const body = await readJsonBody(req, MAX_CLOUD_PAYLOAD_BYTES);
        const result = await cloudStorage.uploadCloud(session, {
          expectedSha: body.expectedSha,
          library: body.library
        });
        return sendJson(res, result.status || (result.ok ? 200 : 500), result);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
      }
    }

    if (urlObj.pathname === '/api/cloud/backup' && req.method === 'POST') {
      const result = await cloudStorage.backupCloud(session);
      return sendJson(res, result.status || (result.ok ? 200 : 500), result);
    }

    return sendJson(res, 404, { ok: false, error: 'Cloud storage endpoint not found.' });
  }

  /* ==================== STAGE 3C.2: AUTOMATIC SYNC ENDPOINTS ==================== */
  if (urlObj.pathname.startsWith('/api/sync/')) {
    const limit = checkAuthRateLimit(clientIp);
    if (!limit.allowed) {
      return sendJson(res, 429, { ok: false, error: `Rate limit exceeded. Retry in ${limit.retryAfterSec}s.` });
    }

    const session = githubAuth.getSessionFromCookie(req.headers.cookie);
    if (!session) {
      return sendJson(res, 401, { ok: false, error: 'Authentication required. Please connect GitHub first.' });
    }

    if (urlObj.pathname === '/api/sync/status' && req.method === 'GET') {
      const result = await cloudStorage.getCloudStatus(session);
      return sendJson(res, result.status || (result.ok ? 200 : 500), {
        ...result,
        authenticated: true,
        serverTime: new Date().toISOString()
      });
    }

    if (urlObj.pathname === '/api/sync/changes' && req.method === 'GET') {
      const result = await cloudStorage.checkRemoteChanges(session, {
        knownSha: urlObj.searchParams.get('knownSha') || null,
        knownRevision: urlObj.searchParams.get('knownRevision'),
        ifNoneMatch: req.headers['if-none-match'] || null
      });
      if (result.status === 304) {
        res.writeHead(304, {
          ETag: result.etag,
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          Pragma: 'no-cache',
          'X-Content-Type-Options': 'nosniff'
        });
        res.end();
        return;
      }
      const headers = result.etag ? { ETag: result.etag } : {};
      return sendJson(res, result.status || (result.ok ? 200 : 500), result, headers);
    }

    if (urlObj.pathname === '/api/sync/push' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req, MAX_CLOUD_PAYLOAD_BYTES);
        const result = await cloudStorage.uploadCloud(session, {
          expectedSha: body.expectedSha,
          library: body.library
        });
        return sendJson(res, result.status || (result.ok ? 200 : 500), result);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
      }
    }

    if (urlObj.pathname === '/api/sync/pull' && req.method === 'POST') {
      const result = await cloudStorage.downloadCloud(session);
      return sendJson(res, result.status || (result.ok ? 200 : 500), result);
    }

    return sendJson(res, 404, { ok: false, error: 'Sync endpoint not found.' });
  }

  if (urlObj.pathname.startsWith('/api/')) {
    const limit = checkRateLimit(clientIp);
    if (!limit.allowed) {
      return sendJson(res, 429, { ok: false, error: `Rate limit exceeded. Retry in ${limit.retryAfterSec}s.` });
    }
  }

  if (urlObj.pathname === '/api/metadata/website' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const result = await retrieveWebsiteMetadata(body.url);
      return sendJson(res, result.ok ? 200 : (result.blocked ? 403 : 422), result);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (urlObj.pathname === '/api/metadata/github' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const result = await handleGitHubProxy(body.url);
      return sendJson(res, result.status, result.body);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (urlObj.pathname === '/api/intelligence/analyze' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const result = await analyzeWithAiProvider(body);
      return sendJson(res, result.available ? 200 : 503, result);
    } catch (err) {
      return sendJson(res, 400, { available: false, error: err.message });
    }
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405);
    res.end('Method Not Allowed');
    return;
  }

  return serveStatic(urlObj.pathname, res, rootDir);
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  let shutdownPromise = null;
  function shutdown(signal = 'SIGTERM') {
    if (shutdownPromise) return shutdownPromise;
    isShuttingDown = true;
    logServerEvent('info', 'server.shutdown.start', `signal=${signal}`);
    shutdownPromise = new Promise((resolve) => {
      const forceTimer = setTimeout(() => {
        logServerEvent('warn', 'server.shutdown.timeout', 'Forcing remaining connections closed');
        server.closeAllConnections?.();
        resolve({ forced: true });
      }, 10_000);
      forceTimer.unref?.();

      server.close(() => {
        clearTimeout(forceTimer);
        logServerEvent('info', 'server.shutdown.complete');
        resolve({ forced: false });
      });
      server.closeIdleConnections?.();
    });
    return shutdownPromise;
  }

  return {
    server,
    port,
    host,
    isProduction,
    sessionStore,
    githubAuth,
    cloudStorage,
    trustedProxyConfig,
    shutdown
  };
}

const isMainModule = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMainModule) {
  const app = createAppServer();
  app.server.listen(app.port, app.host, () => {
    const ai = getAiProviderConfig();
    const gh = getGitHubAppConfig();
    const startupCheck = validateStartupEnv();
    const storeDiag = app.githubAuth.getSessionStoreDiagnostics();
    console.log(`Digital Arsenal server running at http://${app.host}:${app.port} (${app.isProduction ? 'production' : 'development'})`);
    console.log(`  Website metadata fetcher : enabled (SSRF-guarded)`);
    console.log(`  GitHub token configured  : ${process.env.GITHUB_TOKEN ? 'yes' : 'no (public rate limit)'}`);
    console.log(`  GitHub App Auth (4.1)    : ${gh.configured ? 'configured' : `incomplete (${gh.errors.join(' ')})`}`);
    console.log(`  Session Store (4.2)      : ${storeDiag.storeType} (persistent=${storeDiag.persistent}, encrypted=${storeDiag.encryptionConfigured})`);
    console.log(`  Trusted Proxies (4.2)    : ${app.trustedProxyConfig.entries.length} explicit rule(s)`);
    if (startupCheck.warnings.length) {
      console.log(`  Env warnings             : ${startupCheck.warnings.join(' ')}`);
    }
    console.log(`  AI Resource Intelligence : ${ai.configured ? `${ai.provider} (${ai.model})` : 'not configured (metadata-only mode)'}`);
  });

  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, async () => {
      await app.shutdown(sig);
      process.exit(0);
    });
  }
}
