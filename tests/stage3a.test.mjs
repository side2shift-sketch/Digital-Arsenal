import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  STORAGE_KEY,
  CORRUPT_BACKUP_KEY
} from '../assets/js/storage.js';
import {
  createIndexedDbAdapter
} from '../assets/js/storage-idb.js';
import {
  createStorageManager,
  SYNC_STATES
} from '../assets/js/storage-manager.js';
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
    removeItem: (k) => map.delete(k),
    has: (k) => map.has(k)
  };
}

/**
 * Minimal deterministic IndexedDB mock supporting open, objectStores, get, put, delete,
 * plus fault injection (failWrite, writeDelayMs, corruptReadBack).
 */
function createMockIndexedDB({ failOpen = false, failWrite = false, writeDelayMs = 0, corruptReadBack = false } = {}) {
  const dbs = new Map();

  function makeFactory() {
    return {
      open(name) {
        const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
        queueMicrotask(() => {
          if (failOpen) {
            req.error = new Error('IndexedDB open blocked');
            req.onerror?.();
            return;
          }
          if (!dbs.has(name)) {
            dbs.set(name, new Map());
          }
          const stores = dbs.get(name);
          const db = {
            objectStoreNames: { contains: (s) => stores.has(s) },
            createObjectStore: (s) => {
              if (!stores.has(s)) stores.set(s, new Map());
            },
            close: () => {},
            onversionchange: null,
            transaction(storeName) {
              const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
              const storeMap = stores.get(storeName);
              const finish = (err = null) => {
                if (err) {
                  tx.error = err;
                  tx.onerror?.();
                } else {
                  tx.oncomplete?.();
                }
              };

              tx.objectStore = () => ({
                get(key) {
                  const gReq = { result: undefined, error: null, onsuccess: null, onerror: null };
                  queueMicrotask(() => {
                    const val = storeMap?.get(key);
                    if (corruptReadBack && val && Array.isArray(val.resources)) {
                      gReq.result = { ...val, resources: val.resources.slice(0, Math.max(0, val.resources.length - 1)) };
                    } else {
                      gReq.result = val !== undefined ? structuredClone(val) : undefined;
                    }
                    gReq.onsuccess?.();
                    finish();
                  });
                  return gReq;
                },
                put(val, key) {
                  const run = () => {
                    if (failWrite) {
                      finish(new Error('IndexedDB quota exceeded'));
                      return;
                    }
                    storeMap?.set(key, structuredClone(val));
                    finish();
                  };
                  if (writeDelayMs > 0) setTimeout(run, writeDelayMs);
                  else queueMicrotask(run);
                },
                delete(key) {
                  queueMicrotask(() => {
                    storeMap?.delete(key);
                    finish();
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

  return makeFactory();
}

/* ==================== ASYNC STORAGE INTERFACE & INDEXEDDB ==================== */
test('IndexedDB adapter saves and loads full library preserving notes and intelligence', async () => {
  const idbFactory = createMockIndexedDB();
  const adapter = createIndexedDbAdapter({ indexedDBFactory: idbFactory });
  const seed = loadRealSeed();
  seed.resources[0].personalNotes = 'Preserved in IndexedDB';
  seed.resources[0].intelligence = {
    status: 'partial',
    analysedAt: '2026-12-20T12:00:00Z',
    provider: null,
    model: null,
    overview: 'Official repo desc',
    problemSolved: '',
    howItWorks: '',
    whenToUse: [],
    practicalExamples: [],
    technologies: ['Rust'],
    targetAudience: [],
    limitations: [],
    alternatives: [],
    whyUsefulToMe: '',
    sources: [],
    evidenceNotes: ''
  };

  await adapter.writeLibrary(seed);
  const loaded = await adapter.readLibrary();
  assert.equal(loaded.resources.length, seed.resources.length);
  assert.equal(loaded.resources[0].personalNotes, 'Preserved in IndexedDB');
  assert.equal(loaded.resources[0].intelligence.status, 'partial');
});

test('storageManager implements required async interface and never reports "synced"', async () => {
  const mgr = createStorageManager({
    indexedDBFactory: createMockIndexedDB(),
    localStorageRef: createMemoryStorage(),
    seedLoader: async () => loadRealSeed(),
    isOnlineFn: () => true
  });

  for (const fn of ['load', 'save', 'reset', 'export', 'import', 'getStatus']) {
    assert.equal(typeof mgr[fn], 'function');
  }

  const loaded = await mgr.load();
  assert.equal(loaded.backend, 'indexedDB');
  let status = await mgr.getStatus();
  assert.equal(status.syncState, SYNC_STATES.LOCAL_ONLY);
  assert.equal(status.cloudConnected, false);
  assert.notEqual(String(status.syncState).toLowerCase(), 'synced');

  const saved = await mgr.save(loaded);
  assert.equal(saved.ok, true);
  status = await mgr.getStatus();
  assert.equal(status.syncState, SYNC_STATES.SAVED_LOCAL);
  assert.equal(status.cloudConnected, false);
});

/* ==================== MIGRATION & IDEMPOTENCY ==================== */
test('migrates existing localStorage library to IndexedDB idempotently without deleting legacy copy', async () => {
  const seed = loadRealSeed();
  seed.resources[0].personalNotes = 'Legacy note survives migration';
  const legacyPayload = JSON.stringify(seed);
  const localStorageRef = createMemoryStorage({ [STORAGE_KEY]: legacyPayload });
  const indexedDBFactory = createMockIndexedDB();

  // First launch performs migration
  const mgr1 = createStorageManager({
    indexedDBFactory,
    localStorageRef,
    seedLoader: async () => loadRealSeed()
  });
  const load1 = await mgr1.load();
  assert.equal(load1.backend, 'indexedDB');
  assert.equal(load1.migration.status, 'migrated');
  assert.equal(load1.resources.length, seed.resources.length);
  assert.equal(load1.resources[0].personalNotes, 'Legacy note survives migration');
  // Old localStorage copy MUST remain intact
  assert.equal(localStorageRef.getItem(STORAGE_KEY), legacyPayload);

  // Repeated launch does NOT duplicate or corrupt data
  const mgr2 = createStorageManager({
    indexedDBFactory,
    localStorageRef,
    seedLoader: async () => loadRealSeed()
  });
  const load2 = await mgr2.load();
  assert.equal(load2.backend, 'indexedDB');
  assert.equal(load2.migration.status, 'already-migrated');
  assert.equal(load2.resources.length, seed.resources.length);
  assert.equal(load2.resources[0].personalNotes, 'Legacy note survives migration');
  assert.equal(localStorageRef.getItem(STORAGE_KEY), legacyPayload);
});

test('migration failure falls back cleanly to localStorage and preserves original data', async () => {
  const seed = loadRealSeed();
  const legacyPayload = JSON.stringify(seed);
  const localStorageRef = createMemoryStorage({ [STORAGE_KEY]: legacyPayload });

  // Simulate verification mismatch after IDB write
  const mgr = createStorageManager({
    indexedDBFactory: createMockIndexedDB({ corruptReadBack: true }),
    localStorageRef,
    seedLoader: async () => loadRealSeed()
  });

  const loaded = await mgr.load();
  assert.equal(loaded.backend, 'localStorage-fallback');
  assert.equal(loaded.migration.status, 'failed');
  assert.equal(loaded.resources.length, seed.resources.length);
  assert.equal(localStorageRef.getItem(STORAGE_KEY), legacyPayload);
});

test('corrupt localStorage payload is preserved under backup key during load', async () => {
  const localStorageRef = createMemoryStorage({ [STORAGE_KEY]: '{broken-json' });
  const mgr = createStorageManager({
    indexedDBFactory: createMockIndexedDB(),
    localStorageRef,
    seedLoader: async () => loadRealSeed()
  });
  const loaded = await mgr.load();
  assert.equal(loaded.recoveredFromCorruption, true);
  assert.equal(localStorageRef.getItem(CORRUPT_BACKUP_KEY), '{broken-json');
});

test('falls back to localStorage cleanly when IndexedDB is unavailable', async () => {
  const localStorageRef = createMemoryStorage();
  const mgr = createStorageManager({
    indexedDBFactory: null,
    localStorageRef,
    seedLoader: async () => loadRealSeed()
  });
  const loaded = await mgr.load();
  assert.equal(loaded.backend, 'localStorage-fallback');
  assert.equal(loaded.resources.length, loadRealSeed().resources.length);

  const status = await mgr.getStatus();
  assert.equal(status.backend, 'localStorage-fallback');
});

/* ==================== CONCURRENT SAVE PROTECTION ==================== */
test('concurrent saves coalesce stale snapshots so older writes cannot overwrite newer ones', async () => {
  const idbFactory = createMockIndexedDB({ writeDelayMs: 10 });
  const mgr = createStorageManager({
    indexedDBFactory: idbFactory,
    localStorageRef: createMemoryStorage(),
    seedLoader: async () => loadRealSeed()
  });
  const base = await mgr.load();

  const v1 = { ...base, resources: base.resources.map((r, i) => (i === 0 ? { ...r, personalNotes: 'OLD v1' } : r)) };
  const v2 = { ...base, resources: base.resources.map((r, i) => (i === 0 ? { ...r, personalNotes: 'MID v2' } : r)) };
  const v3 = { ...base, resources: base.resources.map((r, i) => (i === 0 ? { ...r, personalNotes: 'NEW v3' } : r)) };

  const [r1, r2, r3] = await Promise.all([mgr.save(v1), mgr.save(v2), mgr.save(v3)]);
  assert.equal(r1.skippedStale, true);
  assert.equal(r2.skippedStale, true);
  assert.equal(r3.skippedStale, false);

  // Reload from IndexedDB and verify newest revision won
  const mgrReload = createStorageManager({
    indexedDBFactory: idbFactory,
    localStorageRef: createMemoryStorage(),
    seedLoader: async () => loadRealSeed()
  });
  const reloaded = await mgrReload.load();
  assert.equal(reloaded.resources[0].personalNotes, 'NEW v3');
});

/* ==================== IMPORT / EXPORT COMPATIBILITY ==================== */
test('storageManager export and import round-trip preserves full data cleanly', async () => {
  const mgr = createStorageManager({
    indexedDBFactory: createMockIndexedDB(),
    localStorageRef: createMemoryStorage(),
    seedLoader: async () => loadRealSeed()
  });
  const loaded = await mgr.load();
  loaded.resources[0].personalNotes = 'Round-trip note';
  await mgr.save(loaded);

  const exported = await mgr.export(loaded);
  assert.equal(exported.app, 'Digital Arsenal');
  assert.equal(exported.resources.length, loaded.resources.length);

  const reimport = await mgr.import(exported, { mode: 'replace', existingState: loaded });
  assert.equal(reimport.applied, true);
  assert.equal(reimport.validation.valid, true);
  assert.equal(reimport.state.resources[0].personalNotes, 'Round-trip note');
});

/* ==================== PWA MANIFEST & SERVICE WORKER ==================== */
test('PWA manifest is valid, matches dark theme, and references existing icons', () => {
  const manifestPath = path.join(rootDir, 'manifest.webmanifest');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.name, 'Digital Arsenal');
  assert.equal(manifest.short_name, 'Digital Arsenal');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.theme_color, '#050505');
  assert.equal(manifest.background_color, '#050505');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3);

  const sizes = new Set(manifest.icons.map((i) => i.sizes));
  assert.ok(sizes.has('192x192'));
  assert.ok(sizes.has('512x512'));
  for (const iconEntry of manifest.icons) {
    const resolved = path.resolve(rootDir, iconEntry.src);
    assert.ok(fs.existsSync(resolved), `Missing icon file: ${iconEntry.src}`);
  }
});

test('Service Worker lists valid existing shell assets and excludes API/auth/sync endpoints', () => {
  const swCode = fs.readFileSync(path.join(rootDir, 'sw.js'), 'utf8');
  const listeners = {};
  const sandbox = {
    URL,
    Set,
    RegExp,
    Promise,
    self: {
      location: { origin: 'http://127.0.0.1:8000' },
      addEventListener: (evt, fn) => { listeners[evt] = fn; },
      skipWaiting: () => {},
      clients: { claim: () => {} }
    },
    caches: {
      open: async () => ({ addAll: async () => {}, put: async () => {} }),
      keys: async () => [],
      delete: async () => {},
      match: async () => undefined
    },
    fetch: async () => ({ ok: true, type: 'basic', clone: () => ({}) })
  };

  vm.runInNewContext(swCode, sandbox);
  assert.equal(typeof listeners.install, 'function');
  assert.equal(typeof listeners.activate, 'function');
  assert.equal(typeof listeners.fetch, 'function');

  // Verify cache decision helper directly
  const shouldCache = (url, method = 'GET') => vm.runInNewContext(`shouldCacheRequest(${JSON.stringify({ url, method })})`, sandbox);
  assert.equal(shouldCache('http://127.0.0.1:8000/index.html'), true);
  assert.equal(shouldCache('http://127.0.0.1:8000/assets/js/app.js'), true);
  assert.equal(shouldCache('http://127.0.0.1:8000/api/health'), false);
  assert.equal(shouldCache('http://127.0.0.1:8000/api/metadata/website', 'POST'), false);
  assert.equal(shouldCache('http://127.0.0.1:8000/api/intelligence/analyze', 'POST'), false);
  assert.equal(shouldCache('http://127.0.0.1:8000/auth/callback'), false);
  assert.equal(shouldCache('http://127.0.0.1:8000/login/oauth/authorize'), false);
  assert.equal(shouldCache('http://127.0.0.1:8000/sync/state'), false);
  assert.equal(shouldCache('https://api.github.com/repos/astral-sh/uv'), false);
  assert.equal(shouldCache('https://api.openai.com/v1/chat/completions'), false);

  // Confirm every precached asset path actually exists on disk
  const assetsMatch = swCode.match(/APP_SHELL_ASSETS\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(assetsMatch);
  const paths = [...assetsMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(paths.length >= 20);
  for (const rel of paths) {
    if (rel === './') continue;
    const abs = path.resolve(rootDir, rel);
    assert.ok(fs.existsSync(abs), `Service worker precache asset missing: ${rel}`);
  }
});
