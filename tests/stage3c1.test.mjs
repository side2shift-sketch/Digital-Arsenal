import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  createGitHubAuthService,
  encryptSessionPayload,
  decryptSessionPayload
} from '../server/github-auth.mjs';
import {
  CLOUD_LIBRARY_PATH,
  CLOUD_BACKUP_PATH,
  CLOUD_MANIFEST_PATH,
  buildCloudDocument,
  validateCloudDocument,
  createCloudStorageService
} from '../server/cloud-storage.mjs';
import { createStorageManager } from '../assets/js/storage-manager.js';
import { normalizeResource } from '../assets/js/resources.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function loadRealSeed() {
  return {
    version: 1,
    source: 'seed',
    lastSavedAt: '2026-12-20T12:00:00Z',
    resources: JSON.parse(fs.readFileSync(path.join(rootDir, 'data/resources.json'), 'utf8')).map(normalizeResource),
    collections: JSON.parse(fs.readFileSync(path.join(rootDir, 'data/collections.json'), 'utf8')),
    tags: JSON.parse(fs.readFileSync(path.join(rootDir, 'data/tags.json'), 'utf8'))
  };
}

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

function createMockIndexedDB() {
  const dbs = new Map();
  return {
    open(name) {
      const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      queueMicrotask(() => {
        if (!dbs.has(name)) dbs.set(name, new Map());
        const stores = dbs.get(name);
        const db = {
          objectStoreNames: { contains: (s) => stores.has(s) },
          createObjectStore: (s) => { if (!stores.has(s)) stores.set(s, new Map()); },
          close: () => {},
          transaction(storeName) {
            const tx = { oncomplete: null, onerror: null, onabort: null };
            const storeMap = stores.get(storeName);
            tx.objectStore = () => ({
              get(key) {
                const gReq = { result: undefined, onsuccess: null };
                queueMicrotask(() => {
                  const val = storeMap?.get(key);
                  gReq.result = val !== undefined ? structuredClone(val) : undefined;
                  gReq.onsuccess?.();
                  tx.oncomplete?.();
                });
                return gReq;
              },
              put(val, key) {
                queueMicrotask(() => {
                  storeMap?.set(key, structuredClone(val));
                  tx.oncomplete?.();
                });
              },
              delete(key) {
                queueMicrotask(() => {
                  storeMap?.delete(key);
                  tx.oncomplete?.();
                });
              }
            });
            return tx;
          }
        };
        req.result = db;
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    }
  };
}

const TEST_ENV = {
  NODE_ENV: 'development',
  GITHUB_APP_CLIENT_ID: 'Iv1.test_client',
  GITHUB_APP_CLIENT_SECRET: 'test_secret_value',
  GITHUB_APP_CALLBACK_URL: 'http://127.0.0.1:8000/auth/github/callback',
  SESSION_TTL_MS: '3600000'
};

/**
 * In-memory simulated GitHub Contents API backing a private repository.
 */
function createSimulatedGitHubApi({
  repoPrivate = true,
  canPush = true,
  rateLimit = false,
  revoked = false,
  corruptReadBack = false,
  failWriteOnPath = null,
  initialFiles = {}
} = {}) {
  const files = new Map(Object.entries(initialFiles));
  let seq = 100;
  let tokenCounter = 1;

  const fetchFn = async (url, options = {}) => {
    if (url.endsWith('/login/oauth/access_token')) {
      const body = JSON.parse(options.body || '{}');
      if (body.grant_type === 'refresh_token') {
        if (body.refresh_token === 'bad_refresh') {
          return { ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) };
        }
        tokenCounter++;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            access_token: `ghu_refreshed_${tokenCounter}`,
            refresh_token: `ghr_refreshed_${tokenCounter}`,
            expires_in: 3600
          })
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          access_token: 'ghu_initial_token',
          refresh_token: 'ghr_initial_refresh',
          expires_in: 3600
        })
      };
    }

    if (url.endsWith('/user')) {
      return { ok: true, status: 200, json: async () => ({ id: 7, login: 'octodev', name: 'Octo Dev' }) };
    }

    if (revoked) {
      return { ok: false, status: 401, headers: new Headers(), json: async () => ({ message: 'Bad credentials' }) };
    }
    if (rateLimit) {
      return { ok: false, status: 403, headers: new Headers({ 'x-ratelimit-remaining': '0' }), json: async () => ({ message: 'API rate limit exceeded' }) };
    }

    const repoMetaRe = /\/repos\/([^/]+)\/([^/]+)$/;
    const contentsRe = /\/repos\/([^/]+)\/([^/]+)\/contents\/(.+)$/;

    if (repoMetaRe.test(url)) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          id: 500,
          full_name: 'octodev/Digital-Arsenal-Data',
          name: 'Digital-Arsenal-Data',
          owner: { login: 'octodev' },
          private: repoPrivate,
          html_url: 'https://github.com/octodev/Digital-Arsenal-Data',
          default_branch: 'main',
          permissions: { pull: true, push: canPush }
        })
      };
    }

    const cm = url.match(contentsRe);
    if (cm) {
      const filePath = decodeURIComponent(cm[3]);
      if (options.method === 'PUT') {
        if (failWriteOnPath && filePath === failWriteOnPath) {
          return { ok: false, status: 500, headers: new Headers(), json: async () => ({ message: 'Simulated write error' }) };
        }
        const body = JSON.parse(options.body || '{}');
        const existing = files.get(filePath);
        if (existing && body.sha !== existing.sha) {
          return { ok: false, status: 409, headers: new Headers(), json: async () => ({ message: 'SHA mismatch' }) };
        }
        if (!existing && body.sha) {
          return { ok: false, status: 409, headers: new Headers(), json: async () => ({ message: 'Unexpected SHA' }) };
        }
        const newSha = `sha_${++seq}_${filePath.replace(/[^a-z0-9]/gi, '')}`;
        files.set(filePath, { sha: newSha, contentBase64: body.content });
        return {
          ok: true,
          status: existing ? 200 : 201,
          headers: new Headers(),
          json: async () => ({ content: { sha: corruptReadBack ? 'wrong_sha_mismatch' : newSha } })
        };
      }

      // GET file
      const entry = files.get(filePath);
      if (!entry) {
        return { ok: false, status: 404, headers: new Headers(), json: async () => ({ message: 'Not Found' }) };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ sha: entry.sha, encoding: 'base64', content: entry.contentBase64 })
      };
    }

    return { ok: false, status: 404, headers: new Headers(), json: async () => ({ message: 'Unknown route' }) };
  };

  return { fetchFn, files };
}

async function createAuthenticatedSession(sim, { nowFn = () => Date.now() } = {}) {
  const auth = createGitHubAuthService({ env: TEST_ENV, fetchFn: sim.fetchFn, nowFn });
  const started = auth.startAuth();
  const cb = await auth.handleCallback({ code: 'ok', state: started.state });
  const session = auth.getSessionFromCookie(cb.setCookie.split(';')[0]);
  await auth.selectRepository(session, { fullName: 'octodev/Digital-Arsenal-Data' });
  const cloud = createCloudStorageService({ authService: auth, nowFn: () => new Date(nowFn()).toISOString() });
  return { auth, session, cloud };
}

/* ==================== AUTH, REPO & STATUS CHECKS ==================== */
test('cloud status rejects unauthenticated session and missing repository', async () => {
  const sim = createSimulatedGitHubApi();
  const auth = createGitHubAuthService({ env: TEST_ENV, fetchFn: sim.fetchFn });
  const cloud = createCloudStorageService({ authService: auth });

  const unauth = await cloud.getCloudStatus(null);
  assert.equal(unauth.ok, false);
  assert.equal(unauth.status, 401);

  const cb = await auth.handleCallback({ code: 'ok', state: auth.startAuth().state });
  const sessionNoRepo = auth.getSessionFromCookie(cb.setCookie.split(';')[0]);
  const noRepo = await cloud.getCloudStatus(sessionNoRepo);
  assert.equal(noRepo.ok, false);
  assert.equal(noRepo.status, 400);
});

test('empty repository initialisation requires confirmation, uploads, and verifies read-back', async () => {
  const sim = createSimulatedGitHubApi();
  const { session, cloud } = await createAuthenticatedSession(sim);
  const seed = loadRealSeed();

  const emptyStatus = await cloud.getCloudStatus(session);
  assert.equal(emptyStatus.ok, true);
  assert.equal(emptyStatus.initialized, false);

  // Refuses without explicit confirmation
  const noConfirm = await cloud.initializeCloud(session, { confirm: false, library: seed });
  assert.equal(noConfirm.ok, false);
  assert.equal(noConfirm.status, 400);

  // Succeeds with confirmation and writes both library.json and manifest.json
  const initRes = await cloud.initializeCloud(session, { confirm: true, library: seed });
  assert.equal(initRes.ok, true);
  assert.equal(initRes.status, 201);
  assert.ok(initRes.remoteSha);
  assert.ok(sim.files.has(CLOUD_LIBRARY_PATH));
  assert.ok(sim.files.has(CLOUD_MANIFEST_PATH));

  // Refuses second initialisation over existing cloud library
  const doubleInit = await cloud.initializeCloud(session, { confirm: true, library: seed });
  assert.equal(doubleInit.ok, false);
  assert.equal(doubleInit.status, 409);
  assert.equal(doubleInit.code, 'ALREADY_INITIALIZED');
});

/* ==================== UPLOAD, SHA CONFLICT & BACKUP ==================== */
test('upload creates backup of previous cloud version, verifies read-back, and detects SHA conflicts', async () => {
  const sim = createSimulatedGitHubApi();
  const { session, cloud } = await createAuthenticatedSession(sim);
  const seed = loadRealSeed();

  const initRes = await cloud.initializeCloud(session, { confirm: true, library: seed });
  const sha1 = initRes.remoteSha;

  // Successful upload with matching SHA
  const updatedLib = {
    ...seed,
    resources: [
      { ...seed.resources[0], personalNotes: 'Updated in cloud v2' },
      ...seed.resources.slice(1)
    ]
  };
  const up1 = await cloud.uploadCloud(session, { expectedSha: sha1, library: updatedLib });
  assert.equal(up1.ok, true);
  assert.notEqual(up1.remoteSha, sha1);
  assert.ok(sim.files.has(CLOUD_BACKUP_PATH), 'previous cloud version must be backed up');

  // Stale SHA upload triggers 409 SHA_CONFLICT without overwriting
  const conflict = await cloud.uploadCloud(session, { expectedSha: sha1, library: seed });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.code, 'SHA_CONFLICT');
  assert.equal(conflict.remoteSha, up1.remoteSha);
});

test('upload aborts cleanly if read-back verification fails or backup fails', async () => {
  const simBadVerify = createSimulatedGitHubApi({ corruptReadBack: true });
  const ctx1 = await createAuthenticatedSession(simBadVerify);
  const initBad = await ctx1.cloud.initializeCloud(ctx1.session, { confirm: true, library: loadRealSeed() });
  assert.equal(initBad.ok, false);
  assert.equal(initBad.status, 502);

  // Backup write failure aborts upload before touching library.json
  const simBadBackup = createSimulatedGitHubApi();
  const ctx2 = await createAuthenticatedSession(simBadBackup);
  const initOk = await ctx2.cloud.initializeCloud(ctx2.session, { confirm: true, library: loadRealSeed() });

  // Inject failure specifically on backup path
  const origFetch = simBadBackup.fetchFn;
  ctx2.auth = createGitHubAuthService({
    env: TEST_ENV,
    fetchFn: async (url, opts) => {
      if (url.includes(CLOUD_BACKUP_PATH) && opts?.method === 'PUT') {
        return { ok: false, status: 500, headers: new Headers(), json: async () => ({ message: 'Backup failed' }) };
      }
      return origFetch(url, opts);
    }
  });
  // Re-test with backup failure directly via createCloudStorageService
  const cloudWithBadBackup = createCloudStorageService({ authService: ctx2.auth });
  const aborted = await cloudWithBadBackup.uploadCloud(ctx2.session, {
    expectedSha: initOk.remoteSha,
    library: loadRealSeed()
  });
  assert.equal(aborted.ok, false);
  assert.match(aborted.error, /backup failed/i);
  assert.equal(simBadBackup.files.get(CLOUD_LIBRARY_PATH).sha, initOk.remoteSha);
});

/* ==================== VALIDATION, UNKNOWN FIELDS & INTEGRITY ==================== */
test('download validates JSON, rejects invalid/broken documents, and preserves compatible unknown fields', async () => {
  const seed = loadRealSeed();
  const customDoc = buildCloudDocument({
    ...seed,
    customTopField: 'preserve-me',
    accessToken: 'ghu_should_be_stripped',
    resources: [
      { ...seed.resources[0], customResField: { extra: 42 } },
      ...seed.resources.slice(1)
    ]
  });
  assert.equal(customDoc.customTopField, 'preserve-me');
  assert.equal(customDoc.accessToken, undefined, 'forbidden secrets must be stripped');
  assert.equal(customDoc.resources[0].customResField.extra, 42);

  const validCheck = validateCloudDocument(customDoc);
  assert.equal(validCheck.valid, true);
  assert.equal(validCheck.document.customTopField, 'preserve-me');
  assert.equal(validCheck.document.resources[0].customResField.extra, 42);

  // Invalid JSON in repo
  const simBadJson = createSimulatedGitHubApi({
    initialFiles: { [CLOUD_LIBRARY_PATH]: { sha: 's1', contentBase64: Buffer.from('{bad json', 'utf8').toString('base64') } }
  });
  const ctxBad = await createAuthenticatedSession(simBadJson);
  const dlBad = await ctxBad.cloud.downloadCloud(ctxBad.session);
  assert.equal(dlBad.ok, false);
  assert.equal(dlBad.status, 422);

  // Broken relationship in cloud doc
  const brokenDoc = {
    schemaVersion: 1,
    resources: [
      { id: 'r1', type: 'website', name: 'Site', status: 'useful', relatedIds: ['missing-id'] }
    ],
    collections: [],
    tags: []
  };
  const brokenCheck = validateCloudDocument(brokenDoc);
  assert.equal(brokenCheck.valid, false);
  assert.ok(brokenCheck.errors.some((e) => /missing relatedId/i.test(e)));
});

/* ==================== TOKEN EXPIRY, REFRESH, REVOCATION & RATE LIMIT ==================== */
test('handles token refresh on expiry, invalidates on failed refresh/revocation, and reports rate limits', async () => {
  let now = 1_000_000;
  const sim = createSimulatedGitHubApi();
  const { auth, session, cloud } = await createAuthenticatedSession(sim, { nowFn: () => now });

  // Advance near expiry -> auto-refreshes seamlessly
  now += 3580 * 1000;
  const statusOk = await cloud.getCloudStatus(session);
  assert.equal(statusOk.ok, true);
  assert.equal(session.accessToken, 'ghu_refreshed_2');

  // Failed refresh invalidates session cleanly
  session.refreshToken = 'bad_refresh';
  now += 3580 * 1000;
  const expiredRes = await cloud.getCloudStatus(session);
  assert.equal(expiredRes.ok, false);
  assert.equal(expiredRes.status, 401);

  // Revoked token (401)
  const simRevoked = createSimulatedGitHubApi({ revoked: true });
  const ctxRev = await createAuthenticatedSession(createSimulatedGitHubApi());
  ctxRev.session.refreshToken = null;
  const authRev = createGitHubAuthService({ env: TEST_ENV, fetchFn: simRevoked.fetchFn });
  const cloudRev = createCloudStorageService({ authService: authRev });
  const revStatus = await cloudRev.getCloudStatus(ctxRev.session);
  assert.equal(revStatus.ok, false);
  assert.equal(revStatus.status, 401);

  // Rate-limit (429)
  const simRate = createSimulatedGitHubApi({ rateLimit: true });
  const authRate = createGitHubAuthService({ env: TEST_ENV, fetchFn: simRate.fetchFn });
  const cloudRate = createCloudStorageService({ authService: authRate });
  const rateRes = await cloudRate.getCloudStatus(ctxRev.session);
  assert.equal(rateRes.ok, false);
  assert.equal(rateRes.status, 429);
});

test('encrypted session payload helper round-trips safely', () => {
  const secret = 'server-session-key-123';
  const sealed = encryptSessionPayload({ user: 'octo', accessToken: 'ghu_secret' }, secret);
  assert.ok(!sealed.includes('ghu_secret'));
  const opened = decryptSessionPayload(sealed, secret);
  assert.equal(opened.accessToken, 'ghu_secret');
});

/* ==================== LOCAL RECOVERY & STORAGE MANAGER INTEGRATION ==================== */
test('applyCloudDownload creates verified local backup before replacement and supports recovery restore', async () => {
  const seed = loadRealSeed();
  const mgr = createStorageManager({
    indexedDBFactory: createMockIndexedDB(),
    localStorageRef: createMemoryStorage(),
    seedLoader: async () => seed,
    isOnlineFn: () => true
  });

  const localState = await mgr.load();
  localState.resources[0].personalNotes = 'ORIGINAL LOCAL NOTE';
  await mgr.save(localState);

  const cloudDoc = buildCloudDocument({
    resources: [
      normalizeResource({ id: 'cloud-1', type: 'github', name: 'cloud-repo', url: 'https://github.com/org/cloud-repo', status: 'useful' })
    ],
    collections: [{ id: 'cloud-col', name: 'Cloud Col' }],
    tags: [{ id: 'cloud', name: 'cloud' }]
  });

  // Requires confirmation
  const noConf = await mgr.applyCloudDownload(cloudDoc, localState, { confirm: false });
  assert.equal(noConf.ok, false);

  // Confirmed replacement creates backup first
  const applied = await mgr.applyCloudDownload(cloudDoc, localState, { confirm: true });
  assert.equal(applied.ok, true);
  assert.equal(applied.state.resources.length, 1);
  assert.equal(applied.state.resources[0].id, 'cloud-1');

  // Restore pre-download local backup
  const restored = await mgr.restoreRecoverySnapshot();
  assert.equal(restored.ok, true);
  assert.equal(restored.state.resources.length, seed.resources.length);
  assert.equal(restored.state.resources[0].personalNotes, 'ORIGINAL LOCAL NOTE');
});

test('offline storageManager refuses cloud calls honestly without corrupting local data', async () => {
  const mgr = createStorageManager({
    indexedDBFactory: createMockIndexedDB(),
    localStorageRef: createMemoryStorage(),
    seedLoader: async () => loadRealSeed(),
    isOnlineFn: () => false
  });
  const state = await mgr.load();
  const st = await mgr.cloudStatus();
  assert.equal(st.ok, false);
  assert.equal(st.offline, true);
  assert.match(st.error, /internet connection/i);
  assert.equal(state.resources.length, loadRealSeed().resources.length);
});

/* ==================== SERVICE WORKER EXCLUSIONS ==================== */
test('Service Worker strictly excludes all /api/cloud/* endpoints', () => {
  const swCode = fs.readFileSync(path.join(rootDir, 'sw.js'), 'utf8');
  const sandbox = {
    URL,
    Set,
    RegExp,
    Promise,
    self: { location: { origin: 'http://127.0.0.1:8000' }, addEventListener: () => {}, skipWaiting: () => {}, clients: { claim: () => {} } },
    caches: { open: async () => ({ addAll: async () => {}, put: async () => {} }), keys: async () => [], delete: async () => {}, match: async () => undefined },
    fetch: async () => ({ ok: true })
  };
  vm.runInNewContext(swCode, sandbox);
  const shouldCache = (url, method = 'GET') => vm.runInNewContext(`shouldCacheRequest(${JSON.stringify({ url, method })})`, sandbox);

  assert.equal(shouldCache('http://127.0.0.1:8000/api/cloud/status'), false);
  assert.equal(shouldCache('http://127.0.0.1:8000/api/cloud/library'), false);
  assert.equal(shouldCache('http://127.0.0.1:8000/api/cloud/library', 'PUT'), false);
  assert.equal(shouldCache('http://127.0.0.1:8000/api/cloud/initialize', 'POST'), false);
  assert.equal(shouldCache('http://127.0.0.1:8000/api/cloud/backup', 'POST'), false);
});
