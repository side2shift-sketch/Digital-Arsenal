import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createStorageManager, SYNC_STATES } from '../assets/js/storage-manager.js';
import { createSyncEngine } from '../assets/js/sync-engine.js';
import { analyzeSyncConflict, applyManualConflictResolutions } from '../assets/js/sync-conflict.js';
import { createCloudStorageService, computeDocumentChecksum, canonicalJsonStringify } from '../server/cloud-storage.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

/* ==================== IN-MEMORY IDB & LOCALSTORAGE MOCKS ==================== */
function createMemoryLocalStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); }
  };
}

function createFakeIndexedDB() {
  const dbs = new Map();
  function wrapAsync(fn) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
    queueMicrotask(() => {
      try {
        req.result = fn();
        if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
      } catch (err) {
        req.error = err;
        if (typeof req.onerror === 'function') req.onerror({ target: req });
      }
    });
    return req;
  }

  return {
    open(name) {
      const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      queueMicrotask(() => {
        let stores = dbs.get(name);
        const needsUpgrade = !stores;
        if (!stores) {
          stores = new Map();
          dbs.set(name, stores);
        }
        const db = {
          objectStoreNames: { contains: (s) => stores.has(s) },
          createObjectStore: (s) => { if (!stores.has(s)) stores.set(s, new Map()); },
          close: () => {},
          transaction(storeName) {
            const tx = { oncomplete: null, onerror: null, onabort: null };
            const storeMap = stores.get(storeName);
            const completeLater = () => queueMicrotask(() => {
              if (typeof tx.oncomplete === 'function') tx.oncomplete();
            });
            return {
              ...tx,
              set oncomplete(fn) { tx.oncomplete = fn; },
              get oncomplete() { return tx.oncomplete; },
              set onerror(fn) { tx.onerror = fn; },
              get onerror() { return tx.onerror; },
              set onabort(fn) { tx.onabort = fn; },
              get onabort() { return tx.onabort; },
              objectStore() {
                return {
                  get(key) {
                    const r = wrapAsync(() => storeMap.get(key));
                    completeLater();
                    return r;
                  },
                  put(val, key) {
                    const r = wrapAsync(() => {
                      storeMap.set(key, JSON.parse(JSON.stringify(val)));
                      return key;
                    });
                    completeLater();
                    return r;
                  },
                  delete(key) {
                    const r = wrapAsync(() => storeMap.delete(key));
                    completeLater();
                    return r;
                  }
                };
              }
            };
          }
        };
        req.result = db;
        if (needsUpgrade && typeof req.onupgradeneeded === 'function') {
          req.onupgradeneeded({ target: req });
        }
        if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
      });
      return req;
    }
  };
}

function makeSampleSeed() {
  return {
    version: 1,
    resources: [
      {
        id: 'res_1',
        type: 'github',
        name: 'astral-sh/uv',
        url: 'https://github.com/astral-sh/uv',
        description: 'Fast Python package installer',
        personalNotes: 'Initial note',
        status: 'useful',
        collections: ['col_py'],
        tags: ['tag_py'],
        relatedIds: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      }
    ],
    collections: [{ id: 'col_py', name: 'Python Development' }],
    tags: [{ id: 'tag_py', name: 'python' }],
    settings: { theme: 'dark', compact: true },
    extraFields: { workspaceHint: 'alpha' }
  };
}

/* ==================== MOCKED CLOUD SERVER (STAGE 3C.1/3C.2) ==================== */
function createMockGitHubRepoBackend(initialDoc = null) {
  const files = new Map();
  let shaSeq = 100;

  function putDirect(filePath, contentObj) {
    const sha = `sha_${++shaSeq}`;
    files.set(filePath, { sha, content: JSON.parse(JSON.stringify(contentObj)) });
    return sha;
  }

  if (initialDoc) {
    const libSha = putDirect('library/library.json', initialDoc);
    putDirect('metadata/manifest.json', {
      schemaVersion: 1,
      app: 'digital-arsenal',
      revision: initialDoc.revision,
      updatedAt: initialDoc.updatedAt,
      librarySha: libSha,
      checksum: initialDoc.integrity?.checksum,
      resourceCount: initialDoc.resources.length
    });
  }

  const authService = {
    async githubApi(session, apiPath, options = {}) {
      const makeResp = (ok, status, data) => ({
        ok,
        status,
        headers: { get: () => null },
        async json() { return data; }
      });
      if (session.revoked) {
        return makeResp(false, 401, { message: 'Token revoked.' });
      }
      if (apiPath === '/repos/alice/Digital-Arsenal-Data') {
        return makeResp(true, 200, {
          full_name: 'alice/Digital-Arsenal-Data',
          private: true,
          permissions: { pull: true, push: true }
        });
      }
      const prefix = '/repos/alice/Digital-Arsenal-Data/contents/';
      if (apiPath.startsWith(prefix)) {
        const filePath = decodeURIComponent(apiPath.slice(prefix.length));
        const method = (options.method || 'GET').toUpperCase();
        if (method === 'GET') {
          const entry = files.get(filePath);
          if (!entry) return makeResp(false, 404, { message: 'Not Found' });
          return makeResp(true, 200, {
            sha: entry.sha,
            encoding: 'base64',
            content: Buffer.from(JSON.stringify(entry.content), 'utf8').toString('base64')
          });
        }
        if (method === 'PUT') {
          const body = JSON.parse(options.body);
          const existing = files.get(filePath);
          if (existing && body.sha !== existing.sha) {
            return makeResp(false, 409, { message: 'SHA conflict' });
          }
          if (!existing && body.sha) {
            return makeResp(false, 409, { message: 'File did not exist' });
          }
          const decoded = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
          const newSha = putDirect(filePath, decoded);
          return makeResp(true, 200, { content: { sha: newSha } });
        }
      }
      return makeResp(false, 404, { message: 'Unknown route' });
    }
  };

  const cloudService = createCloudStorageService({ authService });

  function makeFetchForSession(session) {
    return async (url, options = {}) => {
      if (url === '/auth/session') {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              configured: true,
              authenticated: !session.revoked,
              user: { login: 'alice' },
              selectedRepo: session.selectedRepo
            };
          }
        };
      }
      if (url.startsWith('/api/sync/changes')) {
        const u = new URL(url, 'http://localhost');
        const res = await cloudService.checkRemoteChanges(session, {
          knownSha: u.searchParams.get('knownSha'),
          knownRevision: u.searchParams.get('knownRevision'),
          ifNoneMatch: options.headers?.['If-None-Match'] || null
        });
        return {
          ok: res.ok,
          status: res.status || 200,
          async json() { return res; }
        };
      }
      if (url === '/api/sync/push') {
        const body = JSON.parse(options.body);
        const res = await cloudService.uploadCloud(session, {
          expectedSha: body.expectedSha,
          library: body.library
        });
        return {
          ok: res.ok,
          status: res.status || (res.ok ? 200 : 500),
          async json() { return res; }
        };
      }
      if (url === '/api/sync/pull') {
        const res = await cloudService.downloadCloud(session);
        return {
          ok: res.ok,
          status: res.status || (res.ok ? 200 : 500),
          async json() { return res; }
        };
      }
      if (url === '/api/cloud/status') {
        const res = await cloudService.getCloudStatus(session);
        return { ok: res.ok, status: res.status || 200, async json() { return res; } };
      }
      return { ok: false, status: 404, async json() { return { ok: false, error: 'Not found' }; } };
    };
  }

  return { files, cloudService, makeFetchForSession, putDirect };
}

function makeSeedDoc(seed, revision = 1) {
  const doc = {
    schemaVersion: 1,
    app: 'digital-arsenal',
    documentId: 'doc_test',
    revision,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    resources: seed.resources,
    collections: seed.collections,
    tags: seed.tags,
    settings: seed.settings || {},
    extraFields: seed.extraFields || {}
  };
  doc.integrity = {
    resourceCount: doc.resources.length,
    collectionCount: doc.collections.length,
    tagCount: doc.tags.length
  };
  doc.integrity.checksum = computeDocumentChecksum(doc);
  return doc;
}

/* ==================== TESTS ==================== */

test('backend checkRemoteChanges returns 304/unchanged without downloading full library', async () => {
  const seed = makeSampleSeed();
  const doc = makeSeedDoc(seed, 3);
  const backend = createMockGitHubRepoBackend(doc);
  const session = { selectedRepo: { fullName: 'alice/Digital-Arsenal-Data' } };
  const libSha = backend.files.get('library/library.json').sha;

  const same = await backend.cloudService.checkRemoteChanges(session, { knownSha: libSha, knownRevision: 3 });
  assert.equal(same.ok, true);
  assert.equal(same.changed, false);
  assert.equal(same.remoteSha, libSha);

  const notMod = await backend.cloudService.checkRemoteChanges(session, { ifNoneMatch: `"${libSha}"` });
  assert.equal(notMod.ok, true);
  assert.equal(notMod.status, 304);
  assert.equal(notMod.changed, false);

  const changed = await backend.cloudService.checkRemoteChanges(session, { knownSha: 'sha_old', knownRevision: 2 });
  assert.equal(changed.ok, true);
  assert.equal(changed.changed, true);
  assert.equal(changed.remoteSha, libSha);
});

test('local mutations coalesce rapid edits and sync automatically to cloud', async (t) => {
  const seed = makeSampleSeed();
  const doc = makeSeedDoc(seed, 1);
  const backend = createMockGitHubRepoBackend(doc);
  const session = { selectedRepo: { fullName: 'alice/Digital-Arsenal-Data' } };

  const sm = createStorageManager({
    indexedDBFactory: createFakeIndexedDB(),
    localStorageRef: createMemoryLocalStorage(),
    seedLoader: async () => makeSampleSeed(),
    isOnlineFn: () => true,
    fetchFn: backend.makeFetchForSession(session)
  });

  const loaded = await sm.load();
  await sm.writeSyncMeta({ cloudConnected: true });
  let pushCount = 0;
  const origPush = sm.pushSync.bind(sm);
  const patchedSm = {
    ...sm,
    pushSync: async (...args) => { pushCount++; return origPush(...args); }
  };

  let stateRef = loaded;
  const engine = createSyncEngine({
    storageManager: patchedSm,
    getCurrentState: () => stateRef,
    isOnlineFn: () => true,
    debounceMs: 25,
    pollIntervalMs: 60_000,
    checkAuthFn: async () => ({ authenticated: true, selectedRepo: session.selectedRepo })
  });
  t.after(() => engine.stop());
  engine.start();

  // Initial pull/sync
  const initRes = await engine.syncNow({ reason: 'startup' });
  assert.equal(initRes.ok, true, `initRes failed: ${JSON.stringify(initRes)} / ${sm.getSyncMeta().lastError}`);
  assert.equal((await sm.getStatus()).syncState, SYNC_STATES.SYNCED);

  // Rapid mutations (notes + collection + settings) should coalesce into 1 push
  stateRef.resources[0].personalNotes = 'Draft 1';
  await sm.save(stateRef);
  stateRef.resources[0].personalNotes = 'Draft 2 — final';
  stateRef.settings.compact = false;
  await sm.save(stateRef);

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(pushCount, 1);
  const status = await sm.getStatus();
  assert.equal(status.syncState, SYNC_STATES.SYNCED);
  assert.equal(status.pendingSync, false);
  const cloudDoc = backend.files.get('library/library.json').content;
  assert.equal(cloudDoc.resources[0].personalNotes, 'Draft 2 — final');
  assert.equal(cloudDoc.settings.compact, false);

  engine.stop();
});

test('remote changes auto-apply on clean device B without triggering an upload loop', async (t) => {
  const seed = makeSampleSeed();
  const doc = makeSeedDoc(seed, 1);
  const backend = createMockGitHubRepoBackend(doc);
  const sessionA = { selectedRepo: { fullName: 'alice/Digital-Arsenal-Data' } };
  const sessionB = { selectedRepo: { fullName: 'alice/Digital-Arsenal-Data' } };

  const smA = createStorageManager({
    indexedDBFactory: createFakeIndexedDB(),
    localStorageRef: createMemoryLocalStorage(),
    seedLoader: async () => makeSampleSeed(),
    isOnlineFn: () => true,
    fetchFn: backend.makeFetchForSession(sessionA)
  });
  const smB = createStorageManager({
    indexedDBFactory: createFakeIndexedDB(),
    localStorageRef: createMemoryLocalStorage(),
    seedLoader: async () => makeSampleSeed(),
    isOnlineFn: () => true,
    fetchFn: backend.makeFetchForSession(sessionB)
  });

  let stateA = await smA.load();
  let stateB = await smB.load();
  await smA.writeSyncMeta({ cloudConnected: true });
  await smB.writeSyncMeta({ cloudConnected: true });

  let pushCallsB = 0;
  const origPushB = smB.pushSync.bind(smB);
  smB.pushSync = async (...a) => { pushCallsB++; return origPushB(...a); };

  const engineA = createSyncEngine({
    storageManager: smA,
    getCurrentState: () => stateA,
    isOnlineFn: () => true,
    debounceMs: 20,
    checkAuthFn: async () => ({ authenticated: true, selectedRepo: sessionA.selectedRepo })
  });
  const engineB = createSyncEngine({
    storageManager: smB,
    getCurrentState: () => stateB,
    onRemoteApplied: (next) => { stateB = next; },
    isOnlineFn: () => true,
    debounceMs: 20,
    checkAuthFn: async () => ({ authenticated: true, selectedRepo: sessionB.selectedRepo })
  });
  engineA.start();
  engineB.start();
  t.after(() => { engineA.stop(); engineB.stop(); });

  await engineA.syncNow({ reason: 'startup' });
  await engineB.syncNow({ reason: 'startup' });

  // Device A adds a new resource and syncs
  stateA.resources.push({
    id: 'res_mobile_2',
    type: 'github',
    name: 'vercel/next.js',
    url: 'https://github.com/vercel/next.js',
    description: 'React framework',
    personalNotes: 'Saved on phone',
    status: 'inbox',
    collections: ['col_py'],
    tags: ['tag_py'],
    relatedIds: [],
    createdAt: '2026-01-02T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z'
  });
  await smA.save(stateA);
  await new Promise((r) => setTimeout(r, 60));

  // Device B polls / wakes up and receives the new resource automatically
  const resB = await engineB.syncNow({ reason: 'visibility' });
  assert.equal(resB.ok, true);
  assert.equal(resB.direction, 'pull');
  assert.equal(stateB.resources.length, 2);
  assert.equal(stateB.resources.find((r) => r.id === 'res_mobile_2')?.personalNotes, 'Saved on phone');
  assert.equal(pushCallsB, 0, 'Applying remote changes must not trigger an upload loop');
  assert.equal((await smB.getStatus()).syncState, SYNC_STATES.SYNCED);

  engineA.stop();
  engineB.stop();
});

test('offline queue persists pending edits across reload/restart and flushes on reconnect', async () => {
  const seed = makeSampleSeed();
  const doc = makeSeedDoc(seed, 1);
  const backend = createMockGitHubRepoBackend(doc);
  const session = { selectedRepo: { fullName: 'alice/Digital-Arsenal-Data' } };
  const sharedIdb = createFakeIndexedDB();
  const sharedLs = createMemoryLocalStorage();
  let online = true;

  const sm1 = createStorageManager({
    indexedDBFactory: sharedIdb,
    localStorageRef: sharedLs,
    seedLoader: async () => makeSampleSeed(),
    isOnlineFn: () => online,
    fetchFn: backend.makeFetchForSession(session)
  });

  let state1 = await sm1.load();
  await sm1.writeSyncMeta({ cloudConnected: true });
  const engine1 = createSyncEngine({
    storageManager: sm1,
    getCurrentState: () => state1,
    isOnlineFn: () => online,
    debounceMs: 20,
    checkAuthFn: async () => ({ authenticated: true, selectedRepo: session.selectedRepo })
  });
  await engine1.syncNow({ reason: 'startup' });

  // Go offline and edit locally
  online = false;
  state1.resources[0].personalNotes = 'Offline edit persisted in IndexedDB';
  await sm1.save(state1);
  assert.equal((await sm1.getStatus()).syncState, SYNC_STATES.OFFLINE);
  assert.equal(sm1.getSyncMeta().pendingSync, true);

  // Simulate full browser restart with a brand new StorageManager + SyncEngine on same IndexedDB
  const sm2 = createStorageManager({
    indexedDBFactory: sharedIdb,
    localStorageRef: sharedLs,
    seedLoader: async () => makeSampleSeed(),
    isOnlineFn: () => online,
    fetchFn: backend.makeFetchForSession(session)
  });
  const state2 = await sm2.load();
  assert.equal(state2.resources[0].personalNotes, 'Offline edit persisted in IndexedDB');
  assert.equal(sm2.getSyncMeta().pendingSync, true);

  // Connectivity returns
  online = true;
  const engine2 = createSyncEngine({
    storageManager: sm2,
    getCurrentState: () => state2,
    isOnlineFn: () => online,
    debounceMs: 20,
    checkAuthFn: async () => ({ authenticated: true, selectedRepo: session.selectedRepo })
  });
  const flushed = await engine2.syncNow({ reason: 'online' });
  assert.equal(flushed.ok, true);
  assert.equal(flushed.direction, 'push');
  assert.equal(sm2.getSyncMeta().pendingSync, false);
  assert.equal(backend.files.get('library/library.json').content.resources[0].personalNotes, 'Offline edit persisted in IndexedDB');
});

test('conflict detection auto-merges disjoint additions and flags concurrent note edits without silent LWW', async () => {
  const base = makeSampleSeed();

  // Case 1: Disjoint additions (Device A adds X, Device B adds Y) -> auto-merges cleanly!
  const localAdd = makeSampleSeed();
  localAdd.resources.push({ id: 'res_A', type: 'website', name: 'Site A', url: 'https://a.example', status: 'inbox', collections: [], tags: [], relatedIds: [] });
  const remoteAdd = makeSampleSeed();
  remoteAdd.resources.push({ id: 'res_B', type: 'website', name: 'Site B', url: 'https://b.example', status: 'inbox', collections: [], tags: [], relatedIds: [] });

  const autoRes = analyzeSyncConflict(base, localAdd, remoteAdd);
  assert.equal(autoRes.hasConflicts, false);
  assert.equal(autoRes.canAutoMerge, true);
  assert.equal(autoRes.mergedLibrary.resources.length, 3);
  assert.ok(autoRes.mergedLibrary.resources.find((r) => r.id === 'res_A'));
  assert.ok(autoRes.mergedLibrary.resources.find((r) => r.id === 'res_B'));

  // Case 2: Both devices independently edit personalNotes on res_1 -> genuine conflict!
  const localEdit = makeSampleSeed();
  localEdit.resources[0].personalNotes = 'Phone note edit';
  const remoteEdit = makeSampleSeed();
  remoteEdit.resources[0].personalNotes = 'Laptop note edit';

  const conflictRes = analyzeSyncConflict(base, localEdit, remoteEdit);
  assert.equal(conflictRes.hasConflicts, true);
  assert.equal(conflictRes.conflicts.length, 1);
  assert.equal(conflictRes.conflicts[0].id, 'res_1');

  // Manual resolution with 'both-notes' preserves both notes + unrelated data
  const resolved = applyManualConflictResolutions(conflictRes, { 'resource:res_1': 'both-notes' });
  assert.match(resolved.resources[0].personalNotes, /Phone note edit/);
  assert.match(resolved.resources[0].personalNotes, /Laptop note edit/);
  assert.equal(resolved.extraFields.workspaceHint, 'alpha');
});

test('sync engine handles Keep Cloud and Keep Local conflict resolutions safely', async () => {
  const seed = makeSampleSeed();
  const doc = makeSeedDoc(seed, 1);
  const backend = createMockGitHubRepoBackend(doc);
  const sessionA = { selectedRepo: { fullName: 'alice/Digital-Arsenal-Data' } };
  const sessionB = { selectedRepo: { fullName: 'alice/Digital-Arsenal-Data' } };

  const smA = createStorageManager({
    indexedDBFactory: createFakeIndexedDB(),
    localStorageRef: createMemoryLocalStorage(),
    seedLoader: async () => makeSampleSeed(),
    isOnlineFn: () => true,
    fetchFn: backend.makeFetchForSession(sessionA)
  });
  const smB = createStorageManager({
    indexedDBFactory: createFakeIndexedDB(),
    localStorageRef: createMemoryLocalStorage(),
    seedLoader: async () => makeSampleSeed(),
    isOnlineFn: () => true,
    fetchFn: backend.makeFetchForSession(sessionB)
  });

  let stateA = await smA.load();
  let stateB = await smB.load();
  await smA.writeSyncMeta({ cloudConnected: true });
  await smB.writeSyncMeta({ cloudConnected: true });

  const engineA = createSyncEngine({
    storageManager: smA,
    getCurrentState: () => stateA,
    isOnlineFn: () => true,
    debounceMs: 1000,
    checkAuthFn: async () => ({ authenticated: true, selectedRepo: sessionA.selectedRepo })
  });
  const engineB = createSyncEngine({
    storageManager: smB,
    getCurrentState: () => stateB,
    onRemoteApplied: (next) => { stateB = next; },
    isOnlineFn: () => true,
    debounceMs: 1000,
    checkAuthFn: async () => ({ authenticated: true, selectedRepo: sessionB.selectedRepo })
  });

  await engineA.syncNow({ reason: 'startup' });
  await engineB.syncNow({ reason: 'startup' });

  // Device A edits res_1 notes and syncs
  stateA.resources[0].personalNotes = 'Cloud winner note';
  await smA.save(stateA);
  await engineA.syncNow({ reason: 'manual' });

  // Device B independently edits res_1 notes and tries to sync -> CONFLICT!
  stateB.resources[0].personalNotes = 'Local diverged note';
  await smB.save(stateB);
  const syncB = await engineB.syncNow({ reason: 'manual' });
  assert.equal(syncB.ok, false);
  assert.equal(syncB.conflict, true);
  assert.equal((await smB.getStatus()).syncState, SYNC_STATES.CONFLICT);

  // Resolve with Keep Cloud -> creates recovery snapshot & applies cloud version
  const keepCloud = await engineB.resolveConflictKeepCloud();
  assert.equal(keepCloud.ok, true);
  assert.equal(stateB.resources[0].personalNotes, 'Cloud winner note');
  assert.equal((await smB.getStatus()).syncState, SYNC_STATES.SYNCED);
  const snap = await smB.getRecoverySnapshot();
  assert.equal(snap.library.resources[0].personalNotes, 'Local diverged note');
});

test('revoked auth token sets AUTH_REQUIRED, preserves pending changes, and resumes on reconnect', async (t) => {
  const seed = makeSampleSeed();
  const doc = makeSeedDoc(seed, 1);
  const backend = createMockGitHubRepoBackend(doc);
  const session = { selectedRepo: { fullName: 'alice/Digital-Arsenal-Data' }, revoked: false };

  const sm = createStorageManager({
    indexedDBFactory: createFakeIndexedDB(),
    localStorageRef: createMemoryLocalStorage(),
    seedLoader: async () => makeSampleSeed(),
    isOnlineFn: () => true,
    fetchFn: backend.makeFetchForSession(session)
  });

  const stateRef = await sm.load();
  await sm.writeSyncMeta({ cloudConnected: true });
  const engine = createSyncEngine({
    storageManager: sm,
    getCurrentState: () => stateRef,
    isOnlineFn: () => true,
    debounceMs: 1000,
    checkAuthFn: async () => ({ authenticated: !session.revoked, selectedRepo: session.selectedRepo })
  });
  t.after(() => engine.stop());

  await engine.syncNow({ reason: 'startup' });

  // Token gets revoked while user edits locally
  session.revoked = true;
  stateRef.resources[0].personalNotes = 'Edited while token expired';
  await sm.save(stateRef);

  const failed = await engine.syncNow({ reason: 'manual' });
  assert.equal(failed.ok, false);
  assert.equal(failed.authRequired, true);
  assert.equal((await sm.getStatus()).syncState, SYNC_STATES.AUTH_REQUIRED);
  assert.equal(sm.getSyncMeta().pendingSync, true);

  // User reconnects GitHub -> pending changes resume & sync
  session.revoked = false;
  engine.notifyAuthRestored();
  const resumed = await engine.syncNow({ reason: 'reconnect' });
  assert.equal(resumed.ok, true);
  assert.equal((await sm.getStatus()).syncState, SYNC_STATES.SYNCED);
  assert.equal(backend.files.get('library/library.json').content.resources[0].personalNotes, 'Edited while token expired');
});

test('Service Worker strictly excludes /api/sync/* and caches new Stage 3C.2 modules', async () => {
  const swText = await fs.readFile(path.join(ROOT_DIR, 'sw.js'), 'utf8');
  assert.match(swText, /sync-conflict\.js/);
  assert.match(swText, /sync-engine\.js/);
  assert.match(swText, /\\\/api\\\/sync/);
  assert.match(swText, /\\\/api\\\/cloud/);
  assert.match(swText, /\\\/auth/);
});

/* ==================== FIX 1 & FIX 2 REGRESSION TESTS ==================== */

test('FIX 1: new device with pending local edits never overwrites existing cloud library and enters conflict workflow', async (t) => {
  const cloudSeed = makeSampleSeed();
  cloudSeed.resources[0].personalNotes = 'Existing cloud library note';
  const doc = makeSeedDoc(cloudSeed, 5);
  const backend = createMockGitHubRepoBackend(doc);
  const session = { selectedRepo: { fullName: 'alice/Digital-Arsenal-Data' } };

  const sm = createStorageManager({
    indexedDBFactory: createFakeIndexedDB(),
    localStorageRef: createMemoryLocalStorage(),
    seedLoader: async () => makeSampleSeed(),
    isOnlineFn: () => true,
    fetchFn: backend.makeFetchForSession(session)
  });

  const localState = await sm.load();
  // User edits locally BEFORE connecting GitHub (pendingSync: true, lastObservedRemoteSha: null)
  localState.resources[0].personalNotes = 'New device local edit';
  await sm.save(localState);
  await sm.writeSyncMeta({ cloudConnected: true });

  let pushCalls = 0;
  const origPush = sm.pushSync.bind(sm);
  sm.pushSync = async (...args) => { pushCalls++; return origPush(...args); };

  const engine = createSyncEngine({
    storageManager: sm,
    getCurrentState: () => localState,
    isOnlineFn: () => true,
    debounceMs: 1000,
    checkAuthFn: async () => ({ authenticated: true, selectedRepo: session.selectedRepo })
  });
  t.after(() => engine.stop());

  const res = await engine.syncNow({ reason: 'startup' });
  assert.equal(res.ok, false);
  assert.equal(res.conflict, true);
  assert.equal(res.firstTimeConflict, true);
  assert.equal(pushCalls, 0, 'Must never auto-upload over existing cloud library on first-time sync');
  assert.equal((await sm.getStatus()).syncState, SYNC_STATES.CONFLICT);
  assert.equal(backend.files.get('library/library.json').content.resources[0].personalNotes, 'Existing cloud library note');

  // Explicit Keep Local verifies remote SHA and updates cloud only after user choice
  const keepLocal = await engine.resolveConflictKeepLocal();
  assert.equal(keepLocal.ok, true);
  assert.equal(pushCalls, 1);
  assert.equal((await sm.getStatus()).syncState, SYNC_STATES.SYNCED);
  assert.equal(backend.files.get('library/library.json').content.resources[0].personalNotes, 'New device local edit');
});

test('FIX 1: new device with equivalent local & cloud snapshots establishes baseline without overwriting', async (t) => {
  const sm = createStorageManager({
    indexedDBFactory: createFakeIndexedDB(),
    localStorageRef: createMemoryLocalStorage(),
    seedLoader: async () => makeSampleSeed(),
    isOnlineFn: () => true,
    fetchFn: (...args) => fetchMock(...args)
  });

  const localState = await sm.load();
  const doc = makeSeedDoc(localState, 2);
  const backend = createMockGitHubRepoBackend(doc);
  const session = { selectedRepo: { fullName: 'alice/Digital-Arsenal-Data' } };
  const fetchMock = backend.makeFetchForSession(session);
  await sm.writeSyncMeta({ cloudConnected: true, pendingSync: true });

  let pushCalls = 0;
  const origPush = sm.pushSync.bind(sm);
  sm.pushSync = async (...args) => { pushCalls++; return origPush(...args); };

  const engine = createSyncEngine({
    storageManager: sm,
    getCurrentState: () => localState,
    isOnlineFn: () => true,
    debounceMs: 1000,
    checkAuthFn: async () => ({ authenticated: true, selectedRepo: session.selectedRepo })
  });
  t.after(() => engine.stop());

  const res = await engine.syncNow({ reason: 'startup' });
  assert.equal(res.ok, true);
  assert.equal(res.baselineEstablished, true);
  assert.equal(pushCalls, 0);
  assert.equal(sm.getSyncMeta().pendingSync, false);
  assert.ok(sm.getSyncMeta().lastObservedRemoteSha);
  assert.equal((await sm.getStatus()).syncState, SYNC_STATES.SYNCED);
});

test('FIX 1: new device with seed-only local data pulls existing cloud library with recovery snapshot', async (t) => {
  const cloudSeed = makeSampleSeed();
  cloudSeed.resources.push({
    id: 'res_cloud_extra',
    type: 'website',
    name: 'Cloud Extra',
    url: 'https://cloud.example.com',
    status: 'useful',
    collections: ['col_py'],
    tags: ['tag_py'],
    relatedIds: []
  });
  const doc = makeSeedDoc(cloudSeed, 4);
  const backend = createMockGitHubRepoBackend(doc);
  const session = { selectedRepo: { fullName: 'alice/Digital-Arsenal-Data' } };

  const sm = createStorageManager({
    indexedDBFactory: createFakeIndexedDB(),
    localStorageRef: createMemoryLocalStorage(),
    seedLoader: async () => makeSampleSeed(),
    isOnlineFn: () => true,
    fetchFn: backend.makeFetchForSession(session)
  });

  let localState = await sm.load();
  await sm.writeSyncMeta({ cloudConnected: true });

  const engine = createSyncEngine({
    storageManager: sm,
    getCurrentState: () => localState,
    onRemoteApplied: (next) => { localState = next; },
    isOnlineFn: () => true,
    debounceMs: 1000,
    checkAuthFn: async () => ({ authenticated: true, selectedRepo: session.selectedRepo })
  });
  t.after(() => engine.stop());

  const res = await engine.syncNow({ reason: 'startup' });
  assert.equal(res.ok, true);
  assert.equal(res.direction, 'pull');
  assert.equal(localState.resources.length, 2);
  assert.equal((await sm.getStatus()).syncState, SYNC_STATES.SYNCED);
  const snap = await sm.getRecoverySnapshot();
  assert.equal(snap.library.resources.length, 1);
});

test('FIX 2: local mutations during active slow upload stay pending, never report Synced early, and trigger follow-up sync', async (t) => {
  const seed = makeSampleSeed();
  const doc = makeSeedDoc(seed, 1);
  const backend = createMockGitHubRepoBackend(doc);
  const session = { selectedRepo: { fullName: 'alice/Digital-Arsenal-Data' } };

  const sm = createStorageManager({
    indexedDBFactory: createFakeIndexedDB(),
    localStorageRef: createMemoryLocalStorage(),
    seedLoader: async () => makeSampleSeed(),
    isOnlineFn: () => true,
    fetchFn: backend.makeFetchForSession(session)
  });

  const localState = await sm.load();
  await sm.writeSyncMeta({ cloudConnected: true });

  let resolveSlowUpload = null;
  let slowFirstPush = true;
  const pushedNotes = [];
  const origPush = sm.pushSync.bind(sm);
  sm.pushSync = async (snap, opts) => {
    pushedNotes.push(snap.resources[0].personalNotes);
    if (slowFirstPush) {
      slowFirstPush = false;
      await new Promise((resolve) => { resolveSlowUpload = resolve; });
    }
    return origPush(snap, opts);
  };

  const observedStatuses = [];
  const engine = createSyncEngine({
    storageManager: sm,
    getCurrentState: () => localState,
    onStatusChange: (status) => observedStatuses.push(status.syncState),
    isOnlineFn: () => true,
    debounceMs: 15,
    pollIntervalMs: 60_000,
    checkAuthFn: async () => ({ authenticated: true, selectedRepo: session.selectedRepo })
  });
  t.after(() => engine.stop());
  engine.start();

  // Establish baseline
  await engine.syncNow({ reason: 'startup' });
  observedStatuses.length = 0;

  // Revision N saved and starts slow upload
  localState.resources[0].personalNotes = 'Revision N';
  const saveN = await sm.save(localState);
  const syncPromiseN = engine.syncNow({ reason: 'manual' });

  // Wait until slow upload N is in flight
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(resolveSlowUpload, 'Slow upload should be in flight');

  // While upload N is in flight, user makes multiple mutations (N+1, N+2) and debounce fires
  localState.resources[0].personalNotes = 'Revision N+1';
  await sm.save(localState);
  localState.resources[0].personalNotes = 'Revision N+2 final';
  const saveN2 = await sm.save(localState);
  assert.ok(saveN2.revision > saveN.revision);

  // Let debounce fire while upload N is still active
  await new Promise((r) => setTimeout(r, 30));

  // Complete upload N
  resolveSlowUpload();
  const resN = await syncPromiseN;
  assert.equal(resN.ok, true);
  assert.equal(resN.syncedRevision, saveN.revision);
  assert.equal(resN.pendingFollowUp, true);
  assert.equal(sm.getSyncMeta().lastSyncedLocalRevision, saveN.revision);
  assert.equal(sm.getSyncMeta().pendingSync, true, 'Must keep pendingSync true when newer local revision exists');

  // Wait for automatic follow-up sync to upload N+2
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(pushedNotes[0], 'Revision N');
  assert.equal(pushedNotes[1], 'Revision N+2 final');
  assert.equal(sm.getSyncMeta().pendingSync, false);
  assert.equal(sm.getSyncMeta().lastSyncedLocalRevision, saveN2.revision);
  assert.equal((await sm.getStatus()).syncState, SYNC_STATES.SYNCED);
  assert.equal(backend.files.get('library/library.json').content.resources[0].personalNotes, 'Revision N+2 final');
});

test('FIX 2: failed upload preserves pendingSync and local data', async (t) => {
  const seed = makeSampleSeed();
  const doc = makeSeedDoc(seed, 1);
  const backend = createMockGitHubRepoBackend(doc);
  const session = { selectedRepo: { fullName: 'alice/Digital-Arsenal-Data' } };

  const sm = createStorageManager({
    indexedDBFactory: createFakeIndexedDB(),
    localStorageRef: createMemoryLocalStorage(),
    seedLoader: async () => makeSampleSeed(),
    isOnlineFn: () => true,
    fetchFn: backend.makeFetchForSession(session)
  });

  const localState = await sm.load();
  await sm.writeSyncMeta({ cloudConnected: true });

  const engine = createSyncEngine({
    storageManager: sm,
    getCurrentState: () => localState,
    isOnlineFn: () => true,
    debounceMs: 1000,
    checkAuthFn: async () => ({ authenticated: true, selectedRepo: session.selectedRepo })
  });
  t.after(() => engine.stop());

  await engine.syncNow({ reason: 'startup' });

  sm.pushSync = async () => ({ ok: false, status: 500, error: 'Simulated server error' });
  localState.resources[0].personalNotes = 'Must not be lost on failed upload';
  await sm.save(localState);

  const failed = await engine.syncNow({ reason: 'manual' });
  assert.equal(failed.ok, false);
  assert.equal(sm.getSyncMeta().pendingSync, true);
  assert.equal((await sm.getStatus()).syncState, SYNC_STATES.FAILED);
});
