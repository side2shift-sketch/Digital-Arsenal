import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createGitHubAuthService } from '../server/github-auth.mjs';
import {
  CLOUD_LIBRARY_PATH,
  CLOUD_MANIFEST_PATH,
  canonicalJsonStringify,
  computeDocumentChecksum,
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

function createMockIndexedDB({ failWriteOnCall = null } = {}) {
  const dbs = new Map();
  let writeCount = 0;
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
            const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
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
                  if (storeName === 'library') {
                    writeCount++;
                    if (failWriteOnCall && writeCount === failWriteOnCall) {
                      tx.error = new Error('Simulated IndexedDB write failure');
                      tx.onerror?.();
                      return;
                    }
                  }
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

function createSimulatedGitHub({ failManifestWrite = false, tamperManifestSha = false } = {}) {
  const files = new Map();
  let seq = 1;

  const fetchFn = async (url, options = {}) => {
    if (url.endsWith('/login/oauth/access_token')) {
      return { ok: true, status: 200, json: async () => ({ access_token: 'ghu_tok', expires_in: 3600 }) };
    }
    if (url.endsWith('/user')) {
      return { ok: true, status: 200, json: async () => ({ id: 7, login: 'octodev', name: 'Octo' }) };
    }
    if (/\/repos\/[^/]+\/[^/]+$/.test(url)) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          id: 1,
          full_name: 'octodev/Digital-Arsenal-Data',
          name: 'Digital-Arsenal-Data',
          owner: { login: 'octodev' },
          private: true,
          permissions: { pull: true, push: true }
        })
      };
    }

    const cm = url.match(/\/repos\/[^/]+\/[^/]+\/contents\/(.+)$/);
    if (cm) {
      const filePath = decodeURIComponent(cm[1]);
      if (options.method === 'PUT') {
        if (failManifestWrite && filePath === CLOUD_MANIFEST_PATH) {
          return { ok: false, status: 500, headers: new Headers(), json: async () => ({ message: 'Manifest write failed' }) };
        }
        const body = JSON.parse(options.body || '{}');
        const newSha = `sha_${++seq}`;
        let contentBase64 = body.content;
        if (tamperManifestSha && filePath === CLOUD_MANIFEST_PATH) {
          const m = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
          m.librarySha = 'sha_mismatched_999';
          contentBase64 = Buffer.from(JSON.stringify(m), 'utf8').toString('base64');
        }
        files.set(filePath, { sha: newSha, contentBase64 });
        return { ok: true, status: 200, headers: new Headers(), json: async () => ({ content: { sha: newSha } }) };
      }

      const entry = files.get(filePath);
      if (!entry) return { ok: false, status: 404, headers: new Headers(), json: async () => ({ message: 'Not found' }) };
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({ sha: entry.sha, encoding: 'base64', content: entry.contentBase64 }) };
    }

    return { ok: false, status: 404, headers: new Headers(), json: async () => ({}) };
  };

  return { fetchFn, files };
}

async function setupCloud(sim) {
  const auth = createGitHubAuthService({ env: TEST_ENV, fetchFn: sim.fetchFn });
  const cb = await auth.handleCallback({ code: 'c', state: auth.startAuth().state });
  const session = auth.getSessionFromCookie(cb.setCookie.split(';')[0]);
  await auth.selectRepository(session, { fullName: 'octodev/Digital-Arsenal-Data' });
  const cloud = createCloudStorageService({ authService: auth });
  return { session, cloud };
}

/* ==================== 1. MANIFEST CONSISTENCY ==================== */
test('manifest write failure during initialisation reports partial failure and preserves library SHA for recovery', async () => {
  const sim = createSimulatedGitHub({ failManifestWrite: true });
  const { session, cloud } = await setupCloud(sim);
  const res = await cloud.initializeCloud(session, { confirm: true, library: loadRealSeed() });

  assert.equal(res.ok, false);
  assert.equal(res.partialSuccess, true);
  assert.equal(res.code, 'MANIFEST_WRITE_FAILED');
  assert.equal(res.libraryWritten, true);
  assert.ok(res.remoteSha);
  assert.equal(session.cloudMeta.remoteSha, res.remoteSha);
});

test('manifest write failure during upload reports partial failure and never claims full success', async () => {
  const sim = createSimulatedGitHub();
  const { session, cloud } = await setupCloud(sim);
  const seed = loadRealSeed();
  const initRes = await cloud.initializeCloud(session, { confirm: true, library: seed });
  assert.equal(initRes.ok, true);

  // Now simulate manifest failure on upload
  const simFail = createSimulatedGitHub({ failManifestWrite: true });
  for (const [k, v] of sim.files.entries()) simFail.files.set(k, v);
  const ctxFail = await setupCloud(simFail);
  const upRes = await ctxFail.cloud.uploadCloud(ctxFail.session, { expectedSha: initRes.remoteSha, library: seed });

  assert.equal(upRes.ok, false);
  assert.equal(upRes.partialSuccess, true);
  assert.equal(upRes.code, 'MANIFEST_WRITE_FAILED');
  assert.ok(upRes.remoteSha);
});

test('detects manifest/library SHA mismatch in status and during manifest verification', async () => {
  const sim = createSimulatedGitHub({ tamperManifestSha: true });
  const { session, cloud } = await setupCloud(sim);

  const initRes = await cloud.initializeCloud(session, { confirm: true, library: loadRealSeed() });
  assert.equal(initRes.ok, false);
  assert.equal(initRes.code, 'MANIFEST_VERIFY_FAILED');

  const status = await cloud.getCloudStatus(session);
  assert.equal(status.ok, true);
  assert.equal(status.initialized, true);
  assert.equal(status.manifestConsistent, false);
  assert.equal(status.valid, false);
  assert.match(status.manifestError, /does not match/i);
});

/* ==================== 2. COMPLETE CANONICAL INTEGRITY CHECKSUM ==================== */
test('canonical checksum is key-order invariant, array-order sensitive, and catches settings/unknown tampering', () => {
  const docA = { b: 2, a: 1, nested: { y: [1, 2, 3], x: 'ok' } };
  const docB = { nested: { x: 'ok', y: [1, 2, 3] }, a: 1, b: 2 };
  const docC = { nested: { x: 'ok', y: [1, 3, 2] }, a: 1, b: 2 };

  assert.equal(canonicalJsonStringify(docA), canonicalJsonStringify(docB));
  assert.notEqual(canonicalJsonStringify(docA), canonicalJsonStringify(docC));
  assert.equal(computeDocumentChecksum(docA), computeDocumentChecksum(docB));

  const built = buildCloudDocument({
    ...loadRealSeed(),
    settings: { compactMode: true, theme: 'black' },
    customUnknownTop: { flag: 'alpha' }
  });
  assert.equal(validateCloudDocument(built).valid, true);

  // Tamper settings -> checksum MUST fail
  const tamperedSettings = structuredClone(built);
  tamperedSettings.settings.compactMode = false;
  assert.equal(validateCloudDocument(tamperedSettings).valid, false);

  // Tamper unknown top-level field -> checksum MUST fail
  const tamperedUnknown = structuredClone(built);
  tamperedUnknown.customUnknownTop.flag = 'beta';
  assert.equal(validateCloudDocument(tamperedUnknown).valid, false);
});

/* ==================== 3. DOWNLOAD, BACKUP & ROLLBACK PRESERVATION ==================== */
test('applyCloudDownload, recoverySnapshot, and rollback preserve settings and compatible unknown fields', async () => {
  const idbFactory = createMockIndexedDB();
  const mgr = createStorageManager({
    indexedDBFactory: idbFactory,
    localStorageRef: createMemoryStorage(),
    seedLoader: async () => loadRealSeed(),
    isOnlineFn: () => true
  });

  const local = await mgr.load();
  local.settings = { localSetting: 'keep-on-restore' };
  local.extraFields = { localCustomTop: 'top-local-val' };
  local.resources[0].customResMeta = 'res-local-meta';
  await mgr.save(local);

  const cloudDoc = buildCloudDocument({
    resources: [
      normalizeResource({
        id: 'c-1',
        type: 'github',
        name: 'cloud-item',
        url: 'https://github.com/org/cloud-item',
        status: 'useful',
        customCloudResField: { nested: [1, 2] }
      })
    ],
    collections: [{ id: 'c-col', name: 'Cloud Col', customColFlag: true }],
    tags: [{ id: 'c-tag', name: 'c-tag', customTagMeta: 'v1' }],
    settings: { cloudTheme: 'oled', denseGrid: true },
    futureSyncHint: 'preserve-top-unknown'
  });

  const applied = await mgr.applyCloudDownload(cloudDoc, local, { confirm: true });
  assert.equal(applied.ok, true);
  assert.deepEqual(applied.state.settings, { cloudTheme: 'oled', denseGrid: true });
  assert.equal(applied.state.extraFields.futureSyncHint, 'preserve-top-unknown');
  assert.equal(applied.state.resources[0].customCloudResField.nested[1], 2);
  assert.equal(applied.state.collections[0].customColFlag, true);
  assert.equal(applied.state.tags[0].customTagMeta, 'v1');

  // Reload from IndexedDB and verify everything persisted
  const mgrReload = createStorageManager({
    indexedDBFactory: idbFactory,
    localStorageRef: createMemoryStorage(),
    seedLoader: async () => loadRealSeed()
  });
  const reloaded = await mgrReload.load();
  assert.deepEqual(reloaded.settings, { cloudTheme: 'oled', denseGrid: true });
  assert.equal(reloaded.extraFields.futureSyncHint, 'preserve-top-unknown');
  assert.equal(reloaded.resources[0].customCloudResField.nested[1], 2);

  // Restore pre-download recovery snapshot -> verifies local settings & extraFields survived
  const restored = await mgrReload.restoreRecoverySnapshot();
  assert.equal(restored.ok, true);
  assert.deepEqual(restored.state.settings, { localSetting: 'keep-on-restore' });
  assert.equal(restored.state.extraFields.localCustomTop, 'top-local-val');
  assert.equal(restored.state.resources[0].customResMeta, 'res-local-meta');
});

test('rollback on failed replacement retains complete previous local state', async () => {
  // Fail the 3rd library write (the cloud replacement write after initial load + save)
  const idbFactory = createMockIndexedDB({ failWriteOnCall: 3 });
  const mgr = createStorageManager({
    indexedDBFactory: idbFactory,
    localStorageRef: createMemoryStorage(),
    seedLoader: async () => loadRealSeed()
  });

  const local = await mgr.load();
  local.settings = { keepMe: 'yes' };
  await mgr.save(local);

  const cloudDoc = buildCloudDocument({
    resources: [normalizeResource({ id: 'x', type: 'website', name: 'X', status: 'inbox' })],
    collections: [],
    tags: [],
    settings: { keepMe: 'overwritten' }
  });

  const failed = await mgr.applyCloudDownload(cloudDoc, local, { confirm: true });
  assert.equal(failed.ok, false);

  // Verify IndexedDB still holds the complete pre-download local state
  const reloaded = await createStorageManager({
    indexedDBFactory: idbFactory,
    localStorageRef: createMemoryStorage(),
    seedLoader: async () => loadRealSeed()
  }).load();
  assert.equal(reloaded.resources.length, loadRealSeed().resources.length);
  assert.deepEqual(reloaded.settings, { keepMe: 'yes' });
});

/* ==================== 4. RECURSIVE SECRET FILTERING ==================== */
test('recursively strips forbidden credential keys at every nesting depth while keeping safe data', () => {
  const seed = loadRealSeed();
  const dirty = {
    ...seed,
    accessToken: 'top-secret',
    settings: {
      theme: 'dark',
      nestedAuth: {
        refreshToken: 'nested-refresh',
        clientSecret: 'nested-secret',
        safeOption: 42
      }
    },
    customArray: [
      { sessionId: 'sess-123', da_session: 'cookie-val', label: 'keep-label' }
    ],
    resources: [
      {
        ...seed.resources[0],
        extraNested: { oauthState: 'state-val', codeVerifier: 'pkce-val', note: 'safe-note' }
      },
      ...seed.resources.slice(1)
    ]
  };

  const doc = buildCloudDocument(dirty);
  const serialized = JSON.stringify(doc);
  for (const secretVal of ['top-secret', 'nested-refresh', 'nested-secret', 'sess-123', 'cookie-val', 'state-val', 'pkce-val']) {
    assert.ok(!serialized.includes(secretVal), `Secret value "${secretVal}" leaked into cloud document`);
  }
  assert.equal(doc.settings.theme, 'dark');
  assert.equal(doc.settings.nestedAuth.safeOption, 42);
  assert.equal(doc.customArray[0].label, 'keep-label');
  assert.equal(doc.resources[0].extraNested.note, 'safe-note');
  assert.equal(validateCloudDocument(doc).valid, true);
});
