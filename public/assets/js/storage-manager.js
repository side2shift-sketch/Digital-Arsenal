/* Digital Arsenal — Stage 3A: Unified Asynchronous Storage Manager
 *
 * Implements the cloud-ready async storage interface:
 *   - load()
 *   - save(state)
 *   - reset()
 *   - export(state)
 *   - import(parsedPayload, options)
 *   - getStatus()
 *
 * Primary local cache: IndexedDB (with safe, verified, idempotent migration from localStorage).
 * Fallback: localStorageAdapter (never discards existing data).
 * Concurrent save protection: serialized promise queue + monotonic revision coalescing.
 *
 * NOTE: Stage 3A is local-only. No GitHub auth, OAuth, or cloud requests exist yet.
 */

import {
  STORAGE_KEY,
  CORRUPT_BACKUP_KEY,
  SCHEMA_VERSION,
  loadSeedData,
  localStorageAdapter,
  enforceLibraryIntegrity,
  createExportPayload,
  validateImportPayload,
  mergeLibraries
} from './storage.js';
import { createIndexedDbAdapter, isIndexedDbAvailable } from './storage-idb.js';

export const RECOVERY_BACKUP_KEY = 'digital_arsenal_recovery_v1';
export const SYNC_META_FALLBACK_KEY = 'digital_arsenal_sync_meta_v1';
export const IDB_CLOUD_META_KEY = 'cloudState';
export const IDB_RECOVERY_META_KEY = 'recoverySnapshot';
export const IDB_SYNC_META_KEY = 'syncMeta';

export const SYNC_STATES = {
  LOCAL_ONLY: 'local-only',
  CONNECTING: 'connecting',
  SYNCING: 'syncing',
  SYNCED: 'synced',
  OFFLINE: 'offline',
  PENDING: 'pending-changes',
  SAVED_LOCAL: 'saved-local',
  CONFLICT: 'conflict',
  FAILED: 'sync-failed',
  AUTH_REQUIRED: 'auth-required',
  PREPARING_CLOUD: 'preparing-cloud'
};

function getDefaultLocalStorage() {
  if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
    return globalThis.localStorage;
  }
  return null;
}

function getDefaultOnline() {
  if (typeof globalThis !== 'undefined' && typeof globalThis.navigator?.onLine === 'boolean') {
    return globalThis.navigator.onLine;
  }
  return true;
}

const KNOWN_TOP_LEVEL_KEYS = new Set([
  'app', 'version', 'schemaVersion', 'documentId', 'source', 'revision',
  'createdAt', 'updatedAt', 'lastSavedAt', 'integrity',
  'resources', 'collections', 'tags', 'settings', 'extraFields',
  'backend', 'migration', 'recoveredFromCorruption', 'corruptionMessage'
]);

const FORBIDDEN_SECRET_KEYS = new Set([
  'accessToken', 'refreshToken', 'clientSecret', 'oauthState', 'codeVerifier', 'sessionId', 'da_session'
]);

function extractPreservedTopLevel(source = {}) {
  const settings = (source.settings && typeof source.settings === 'object' && !Array.isArray(source.settings))
    ? JSON.parse(JSON.stringify(source.settings))
    : {};
  const extraFields = (source.extraFields && typeof source.extraFields === 'object' && !Array.isArray(source.extraFields))
    ? JSON.parse(JSON.stringify(source.extraFields))
    : {};

  for (const [k, v] of Object.entries(source || {})) {
    if (KNOWN_TOP_LEVEL_KEYS.has(k) || FORBIDDEN_SECRET_KEYS.has(k)) continue;
    extraFields[k] = JSON.parse(JSON.stringify(v));
  }
  return { settings, extraFields };
}

function cloneForPersistence(state, revision, lastSavedAt) {
  const { settings, extraFields } = extractPreservedTopLevel(state);
  return JSON.parse(JSON.stringify({
    ...extraFields,
    version: SCHEMA_VERSION,
    source: 'local',
    revision,
    lastSavedAt,
    resources: state.resources || [],
    collections: state.collections || [],
    tags: state.tags || [],
    settings
  }));
}

function computeSimpleSignature(data) {
  const ids = (data.resources || []).map((r) => `${r.id}:${r.status}:${(r.personalNotes || '').length}`).sort().join('|');
  return `${(data.resources || []).length}:${(data.collections || []).length}:${(data.tags || []).length}:${ids.length}`;
}

function verifyMigratedSnapshot(source, readBack) {
  if (!readBack || !Array.isArray(readBack.resources) || !Array.isArray(readBack.collections)) {
    return false;
  }
  if (readBack.resources.length !== source.resources.length) return false;
  if (readBack.collections.length !== source.collections.length) return false;
  if ((readBack.tags || []).length !== (source.tags || []).length) return false;
  return computeSimpleSignature(source) === computeSimpleSignature(readBack);
}

function readLegacyLocalStorage(storage) {
  if (!storage) return { exists: false, valid: false, corrupt: false, raw: null, data: null, error: null };
  let raw = null;
  try {
    raw = storage.getItem(STORAGE_KEY);
  } catch (err) {
    return { exists: false, valid: false, corrupt: false, raw: null, data: null, error: err.message };
  }
  if (!raw) return { exists: false, valid: false, corrupt: false, raw: null, data: null, error: null };

  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray(parsed.resources) && Array.isArray(parsed.collections)) {
      return {
        exists: true,
        valid: true,
        corrupt: false,
        raw,
        data: enforceLibraryIntegrity({
          version: parsed.version || SCHEMA_VERSION,
          source: 'local',
          lastSavedAt: parsed.lastSavedAt || new Date().toISOString(),
          revision: Number(parsed.revision || 0),
          resources: parsed.resources,
          collections: parsed.collections,
          tags: parsed.tags || []
        }),
        error: null
      };
    }
    throw new Error('Stored localStorage payload is missing required resources or collections arrays.');
  } catch (err) {
    try {
      storage.setItem(CORRUPT_BACKUP_KEY, raw);
    } catch {
      // Best-effort backup only
    }
    return { exists: true, valid: false, corrupt: true, raw, data: null, error: err.message };
  }
}

export function createStorageManager({
  indexedDBFactory = typeof globalThis !== 'undefined' ? globalThis.indexedDB : null,
  localStorageRef = getDefaultLocalStorage(),
  seedLoader = loadSeedData,
  isOnlineFn = getDefaultOnline,
  fetchFn = typeof globalThis !== 'undefined' ? globalThis.fetch : null
} = {}) {
  const idb = isIndexedDbAvailable(indexedDBFactory)
    ? createIndexedDbAdapter({ indexedDBFactory })
    : null;

  let activeBackend = idb ? 'indexedDB' : 'localStorage-fallback';
  let fallbackReason = idb ? null : 'IndexedDB is unavailable in this browser/environment.';
  let revision = 0;
  let lastSavedAt = null;
  let lastError = null;
  let pendingSaves = 0;
  let syncState = isOnlineFn() ? SYNC_STATES.LOCAL_ONLY : SYNC_STATES.OFFLINE;
  let migrationInfo = {
    status: 'none', // 'none' | 'migrated' | 'already-migrated' | 'failed' | 'fallback'
    migratedAt: null,
    legacyPreserved: false,
    message: null
  };
  let lastPayloadBytes = 0;

  // Serialized async save queue prevents concurrent writes from clobbering newer revisions
  let saveChain = Promise.resolve();
  let latestQueuedRevision = 0;

  // Stage 3C.2: Durable sync metadata & mutation listeners
  const localMutationListeners = new Set();
  function generateOpaqueDeviceId() {
    if (typeof globalThis !== 'undefined' && globalThis.crypto?.randomUUID) {
      return `dev_${globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    }
    return `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  }

  let syncMeta = {
    deviceId: generateOpaqueDeviceId(),
    localRevision: 0,
    lastSyncedLocalRevision: 0,
    lastSyncedChecksum: null,
    lastObservedRemoteSha: null,
    lastObservedRemoteRevision: null,
    lastSuccessfulSyncAt: null,
    lastSyncAttemptAt: null,
    pendingSync: false,
    pendingSince: null,
    cloudConnected: false,
    lastError: null,
    conflict: null,
    baseSnapshot: null
  };

  async function readSyncMetaFromStorage() {
    if (activeBackend === 'indexedDB' && idb?.readMeta) {
      try {
        const stored = await idb.readMeta(IDB_SYNC_META_KEY);
        if (stored && typeof stored === 'object') {
          syncMeta = { ...syncMeta, ...stored, deviceId: stored.deviceId || syncMeta.deviceId };
          return { ...syncMeta };
        }
      } catch { /* fall through */ }
    }
    if (localStorageRef) {
      try {
        const raw = localStorageRef.getItem(SYNC_META_FALLBACK_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object') {
            syncMeta = { ...syncMeta, ...parsed, deviceId: parsed.deviceId || syncMeta.deviceId };
          }
        }
      } catch { /* ignore */ }
    }
    return { ...syncMeta };
  }

  async function writeSyncMeta(patch = {}) {
    syncMeta = { ...syncMeta, ...patch };
    if (activeBackend === 'indexedDB' && idb?.writeMeta) {
      try {
        await idb.writeMeta(IDB_SYNC_META_KEY, syncMeta);
      } catch { /* non-fatal */ }
    }
    if (localStorageRef) {
      try {
        localStorageRef.setItem(SYNC_META_FALLBACK_KEY, JSON.stringify(syncMeta));
      } catch { /* non-fatal */ }
    }
    return { ...syncMeta };
  }

  function onLocalMutation(listener) {
    if (typeof listener !== 'function') return () => {};
    localMutationListeners.add(listener);
    return () => localMutationListeners.delete(listener);
  }

  function notifyLocalMutation(info) {
    for (const fn of localMutationListeners) {
      try { fn(info); } catch { /* isolate listeners */ }
    }
  }

  async function writeToActiveBackend(record) {
    if (activeBackend === 'indexedDB' && idb) {
      await idb.writeLibrary(record);
      return;
    }
    localStorageAdapter.save(record, { storage: localStorageRef });
  }

  function updatePayloadSize(record) {
    try {
      const json = JSON.stringify(record);
      lastPayloadBytes = typeof Blob !== 'undefined'
        ? new Blob([json]).size
        : Buffer.byteLength(json, 'utf8');
    } catch {
      // ignore size calculation errors
    }
  }

  async function restoreDurableMetaAfterLoad(loadedRevision = revision) {
    await readSyncMetaFromStorage();
    if (activeBackend === 'indexedDB' && idb?.readMeta) {
      try {
        const storedCloud = await idb.readMeta(IDB_CLOUD_META_KEY);
        if (storedCloud && typeof storedCloud === 'object') {
          cloudMeta = { ...cloudMeta, ...storedCloud };
        }
      } catch { /* ignore */ }
    }
    if (!syncMeta.localRevision && loadedRevision) {
      syncMeta.localRevision = loadedRevision;
    }
    if (syncMeta.conflict) {
      syncState = SYNC_STATES.CONFLICT;
    } else if (!isOnlineFn()) {
      syncState = SYNC_STATES.OFFLINE;
    } else if (syncMeta.pendingSync && syncMeta.cloudConnected) {
      syncState = SYNC_STATES.PENDING;
    } else {
      syncState = SYNC_STATES.LOCAL_ONLY;
    }
  }

  async function load() {
    lastError = null;

    // 1. Try IndexedDB primary local cache first
    if (idb) {
      try {
        const existingIdb = await idb.readLibrary();
        const existingMeta = await idb.readMigrationMeta();

        if (existingIdb && Array.isArray(existingIdb.resources) && Array.isArray(existingIdb.collections)) {
          const preserved = extractPreservedTopLevel(existingIdb);
          const clean = enforceLibraryIntegrity({
            version: existingIdb.version || SCHEMA_VERSION,
            source: 'indexedDB',
            lastSavedAt: existingIdb.lastSavedAt || new Date().toISOString(),
            revision: Number(existingIdb.revision || 0),
            resources: existingIdb.resources,
            collections: existingIdb.collections,
            tags: existingIdb.tags || [],
            settings: preserved.settings,
            extraFields: preserved.extraFields
          });
          activeBackend = 'indexedDB';
          fallbackReason = null;
          revision = clean.revision;
          latestQueuedRevision = revision;
          lastSavedAt = clean.lastSavedAt;
          updatePayloadSize(clean);

          if (existingMeta?.migratedFromLocalStorage) {
            migrationInfo = {
              status: 'already-migrated',
              migratedAt: existingMeta.migratedAt,
              legacyPreserved: Boolean(localStorageRef?.getItem?.(STORAGE_KEY)),
              message: `Migrated from localStorage (${existingMeta.resourceCount} items). Legacy backup preserved.`
            };
          } else {
            migrationInfo = {
              status: 'none',
              migratedAt: null,
              legacyPreserved: Boolean(localStorageRef?.getItem?.(STORAGE_KEY)),
              message: null
            };
          }

          await restoreDurableMetaAfterLoad(clean.revision);
          return { ...clean, backend: activeBackend, migration: { ...migrationInfo }, recoveredFromCorruption: false };
        }

        // 2. IndexedDB is empty: check legacy localStorage for safe idempotent migration
        const legacy = readLegacyLocalStorage(localStorageRef);
        if (legacy.valid && legacy.data) {
          const candidateRecord = cloneForPersistence(legacy.data, Math.max(1, legacy.data.revision || 0), legacy.data.lastSavedAt);
          try {
            await idb.writeLibrary(candidateRecord);
            const readBack = await idb.readLibrary();
            if (!verifyMigratedSnapshot(candidateRecord, readBack)) {
              throw new Error('Verification check failed after writing migrated data to IndexedDB.');
            }
            const migratedAt = new Date().toISOString();
            await idb.writeMigrationMeta({
              migratedFromLocalStorage: true,
              migratedAt,
              resourceCount: candidateRecord.resources.length,
              signature: computeSimpleSignature(candidateRecord),
              version: SCHEMA_VERSION
            });

            // Never delete old localStorage key — preserve as recovery backup!
            activeBackend = 'indexedDB';
            fallbackReason = null;
            revision = candidateRecord.revision;
            latestQueuedRevision = revision;
            lastSavedAt = candidateRecord.lastSavedAt;
            updatePayloadSize(candidateRecord);
            migrationInfo = {
              status: 'migrated',
              migratedAt,
              legacyPreserved: true,
              message: `Successfully migrated ${candidateRecord.resources.length} resource(s) from localStorage to IndexedDB. Original localStorage data was kept intact as a backup.`
            };
            syncState = isOnlineFn() ? SYNC_STATES.LOCAL_ONLY : SYNC_STATES.OFFLINE;
            return {
              ...legacy.data,
              source: 'indexedDB-migrated',
              backend: activeBackend,
              migration: { ...migrationInfo },
              recoveredFromCorruption: false
            };
          } catch (migErr) {
            // Recovery path: fall back to localStorage without touching or deleting it
            console.warn('Digital Arsenal: IndexedDB migration failed, staying on localStorage fallback.', migErr);
            activeBackend = 'localStorage-fallback';
            fallbackReason = `Migration to IndexedDB failed: ${migErr.message}`;
            revision = legacy.data.revision || 0;
            latestQueuedRevision = revision;
            lastSavedAt = legacy.data.lastSavedAt;
            updatePayloadSize(legacy.data);
            migrationInfo = {
              status: 'failed',
              migratedAt: null,
              legacyPreserved: true,
              message: `Migration to IndexedDB failed (${migErr.message}). Your original localStorage library was preserved and loaded safely.`
            };
            syncState = isOnlineFn() ? SYNC_STATES.LOCAL_ONLY : SYNC_STATES.OFFLINE;
            return {
              ...legacy.data,
              source: 'localStorage-recovery',
              backend: activeBackend,
              migration: { ...migrationInfo },
              recoveredFromCorruption: false
            };
          }
        }

        if (legacy.corrupt) {
          const seed = await seedLoader();
          activeBackend = 'indexedDB';
          revision = 0;
          latestQueuedRevision = 0;
          lastSavedAt = seed.lastSavedAt;
          updatePayloadSize(seed);
          migrationInfo = {
            status: 'failed',
            migratedAt: null,
            legacyPreserved: true,
            message: `Corrupt localStorage payload preserved under "${CORRUPT_BACKUP_KEY}".`
          };
          syncState = isOnlineFn() ? SYNC_STATES.LOCAL_ONLY : SYNC_STATES.OFFLINE;
          return {
            ...seed,
            source: 'seed-recovery',
            backend: activeBackend,
            migration: { ...migrationInfo },
            recoveredFromCorruption: true,
            corruptionMessage: `Stored browser data was unreadable (${legacy.error}). A raw copy was preserved under "${CORRUPT_BACKUP_KEY}" and demo data was loaded in memory.`
          };
        }

        // 3. Both IndexedDB and localStorage are empty: initialize from seed JSON
        const seed = enforceLibraryIntegrity(await seedLoader());
        const record = cloneForPersistence(seed, 1, new Date().toISOString());
        await idb.writeLibrary(record);
        activeBackend = 'indexedDB';
        revision = 1;
        latestQueuedRevision = 1;
        lastSavedAt = record.lastSavedAt;
        updatePayloadSize(record);
        syncState = isOnlineFn() ? SYNC_STATES.LOCAL_ONLY : SYNC_STATES.OFFLINE;
        return {
          ...seed,
          source: 'seed',
          lastSavedAt: record.lastSavedAt,
          backend: activeBackend,
          migration: { ...migrationInfo },
          recoveredFromCorruption: false
        };
      } catch (idbErr) {
        console.warn('Digital Arsenal: IndexedDB failed during load, falling back to localStorage.', idbErr);
        activeBackend = 'localStorage-fallback';
        fallbackReason = idbErr.message || 'IndexedDB failed to open.';
        migrationInfo = {
          status: 'fallback',
          migratedAt: null,
          legacyPreserved: Boolean(localStorageRef?.getItem?.(STORAGE_KEY)),
          message: `IndexedDB unavailable (${fallbackReason}). Using localStorage fallback.`
        };
      }
    } else {
      migrationInfo = {
        status: 'fallback',
        migratedAt: null,
        legacyPreserved: Boolean(localStorageRef?.getItem?.(STORAGE_KEY)),
        message: 'IndexedDB unavailable in this browser. Using localStorage fallback.'
      };
    }

    // Fallback path: existing localStorageAdapter
    const loaded = await localStorageAdapter.load({ storage: localStorageRef, seedLoader });
    activeBackend = 'localStorage-fallback';
    lastSavedAt = loaded.lastSavedAt;
    revision = loaded.revision || 0;
    latestQueuedRevision = revision;
    updatePayloadSize(loaded);
    await restoreDurableMetaAfterLoad(revision);
    return {
      ...loaded,
      backend: activeBackend,
      migration: { ...migrationInfo }
    };
  }

  /**
   * Serialized, coalesced asynchronous save.
   * Prevents concurrent writes from overwriting newer snapshots.
   */
  function save(state, options = {}) {
    const { fromRemoteSync = false, skipSyncSchedule = false } = options || {};
    const nextRevision = ++latestQueuedRevision;
    const savedAt = new Date().toISOString();
    const snapshot = cloneForPersistence(state, nextRevision, savedAt);
    pendingSaves++;

    const task = saveChain.then(async () => {
      // Coalesce stale queued snapshots if a newer revision has already been enqueued
      if (nextRevision < latestQueuedRevision) {
        return { ok: true, skippedStale: true, revision: latestQueuedRevision, lastSavedAt };
      }

      try {
        await writeToActiveBackend(snapshot);
        revision = nextRevision;
        lastSavedAt = savedAt;
        lastError = null;
        updatePayloadSize(snapshot);

        if (fromRemoteSync) {
          await writeSyncMeta({
            localRevision: nextRevision,
            lastSyncedLocalRevision: nextRevision,
            pendingSync: false,
            pendingSince: null,
            lastError: null
          });
        } else {
          await writeSyncMeta({
            localRevision: nextRevision,
            pendingSync: true,
            pendingSince: syncMeta.pendingSince || savedAt
          });
          syncState = !isOnlineFn()
            ? SYNC_STATES.OFFLINE
            : (syncMeta.cloudConnected ? SYNC_STATES.PENDING : SYNC_STATES.SAVED_LOCAL);
          if (!skipSyncSchedule) {
            notifyLocalMutation({ revision: nextRevision, savedAt, snapshot });
          }
        }

        return { ok: true, skippedStale: false, revision, lastSavedAt, backend: activeBackend };
      } catch (err) {
        lastError = err?.message || 'Storage write failed.';
        throw err;
      } finally {
        pendingSaves = Math.max(0, pendingSaves - 1);
      }
    });

    // Keep chain alive even if an individual write fails
    saveChain = task.catch(() => {});
    return task;
  }

  async function reset() {
    const seed = enforceLibraryIntegrity(await seedLoader());
    const result = await save(seed);
    return {
      ...seed,
      lastSavedAt: result.lastSavedAt,
      backend: activeBackend,
      migration: { ...migrationInfo }
    };
  }

  async function exportData(state) {
    return createExportPayload(state);
  }

  async function importData(parsedPayload, { mode = 'validate', existingState = null } = {}) {
    const validation = validateImportPayload(parsedPayload, existingState?.resources || []);
    if (mode === 'validate' || !validation.valid || !validation.data) {
      return { validation, applied: false };
    }

    if (mode === 'replace') {
      const next = enforceLibraryIntegrity({
        resources: validation.data.resources,
        collections: validation.data.collections,
        tags: validation.data.tags
      });
      const saved = await save(next);
      return { validation, applied: true, mode: 'replace', state: next, saved };
    }

    if (mode === 'merge') {
      const merged = mergeLibraries(existingState || { resources: [], collections: [], tags: [] }, validation.data);
      const saved = await save(merged);
      return { validation, applied: true, mode: 'merge', state: merged, summary: merged.summary, saved };
    }

    return { validation, applied: false };
  }

  function setSyncState(nextState) {
    const allowed = new Set(Object.values(SYNC_STATES));
    if (allowed.has(nextState)) {
      syncState = nextState;
    }
  }

  async function getStatus() {
    const online = isOnlineFn();
    // Never claim "synced" if offline or if cloud is not connected & verified
    let effectiveSyncState = !online ? SYNC_STATES.OFFLINE : syncState;
    if (effectiveSyncState === SYNC_STATES.SYNCED && (!syncMeta.cloudConnected || syncMeta.pendingSync || syncMeta.conflict)) {
      effectiveSyncState = syncMeta.conflict
        ? SYNC_STATES.CONFLICT
        : (syncMeta.pendingSync ? SYNC_STATES.PENDING : SYNC_STATES.LOCAL_ONLY);
    }
    return {
      backend: activeBackend,
      fallbackReason,
      online,
      syncState: effectiveSyncState,
      cloudConnected: Boolean(syncMeta.cloudConnected),
      revision,
      pendingSaves,
      pendingSync: Boolean(syncMeta.pendingSync),
      pendingSince: syncMeta.pendingSince || null,
      lastSuccessfulSyncAt: syncMeta.lastSuccessfulSyncAt || null,
      lastSyncAttemptAt: syncMeta.lastSyncAttemptAt || null,
      lastObservedRemoteSha: syncMeta.lastObservedRemoteSha || cloudMeta.remoteSha || null,
      lastObservedRemoteRevision: syncMeta.lastObservedRemoteRevision ?? cloudMeta.remoteRevision ?? null,
      hasConflict: Boolean(syncMeta.conflict),
      deviceId: syncMeta.deviceId,
      lastSavedAt,
      lastError: syncMeta.lastError || lastError,
      bytes: lastPayloadBytes,
      kb: (lastPayloadBytes / 1024).toFixed(1),
      migration: { ...migrationInfo }
    };
  }

  /* ==================== STAGE 3C.1: CLOUD STORAGE ADAPTER & RECOVERY ==================== */
  let cloudMeta = {
    initialized: false,
    repo: null,
    remoteSha: null,
    remoteRevision: null,
    lastCloudReadAt: null,
    lastCloudWriteAt: null,
    lastUpdatedAt: null,
    resourceCount: 0,
    collectionCount: 0,
    tagCount: 0,
    lastError: null
  };

  async function saveCloudMetaLocal(meta) {
    cloudMeta = { ...cloudMeta, ...meta };
    if (activeBackend === 'indexedDB' && idb?.writeMeta) {
      try {
        await idb.writeMeta(IDB_CLOUD_META_KEY, cloudMeta);
      } catch { /* non-fatal */ }
    }
  }

  async function saveRecoverySnapshot(currentState, reason = 'Before cloud download') {
    const snapshot = {
      savedAt: new Date().toISOString(),
      reason,
      library: cloneForPersistence(currentState, revision, lastSavedAt || new Date().toISOString())
    };
    if (activeBackend === 'indexedDB' && idb?.writeMeta && idb?.readMeta) {
      await idb.writeMeta(IDB_RECOVERY_META_KEY, snapshot);
      const readBack = await idb.readMeta(IDB_RECOVERY_META_KEY);
      if (!readBack || readBack.library?.resources?.length !== snapshot.library.resources.length) {
        throw new Error('Failed to verify local recovery snapshot in IndexedDB.');
      }
      return snapshot;
    }
    if (localStorageRef) {
      localStorageRef.setItem(RECOVERY_BACKUP_KEY, JSON.stringify(snapshot));
      return snapshot;
    }
    throw new Error('No local storage available for recovery snapshot.');
  }

  async function getRecoverySnapshot() {
    if (activeBackend === 'indexedDB' && idb?.readMeta) {
      try {
        const snap = await idb.readMeta(IDB_RECOVERY_META_KEY);
        if (snap?.library) return snap;
      } catch { /* fall through */ }
    }
    if (localStorageRef) {
      try {
        const raw = localStorageRef.getItem(RECOVERY_BACKUP_KEY);
        if (raw) return JSON.parse(raw);
      } catch { /* ignore */ }
    }
    return null;
  }

  async function restoreRecoverySnapshot() {
    const snap = await getRecoverySnapshot();
    if (!snap?.library) {
      return { ok: false, error: 'No local recovery snapshot found.' };
    }
    const preserved = extractPreservedTopLevel(snap.library);
    const restored = enforceLibraryIntegrity({
      resources: snap.library.resources,
      collections: snap.library.collections,
      tags: snap.library.tags,
      settings: preserved.settings,
      extraFields: preserved.extraFields
    });
    const saved = await save(restored);
    return { ok: true, state: restored, saved, snapshotSavedAt: snap.savedAt };
  }

  async function cloudFetch(url, options = {}) {
    if (!isOnlineFn()) {
      return { ok: false, status: 0, offline: true, data: { ok: false, error: 'Internet connection required for cloud operations.' } };
    }
    if (!fetchFn) {
      return { ok: false, status: 0, data: { ok: false, error: 'Fetch API unavailable.' } };
    }
    try {
      const resp = await fetchFn(url, {
        credentials: 'same-origin',
        cache: 'no-store',
        ...options
      });
      const data = await resp.json().catch(() => ({}));
      return { ok: resp.ok, status: resp.status, data };
    } catch (err) {
      return { ok: false, status: 0, data: { ok: false, error: `Network error reaching cloud backend: ${err.message}` } };
    }
  }

  async function cloudStatus() {
    const res = await cloudFetch('/api/cloud/status', { method: 'GET' });
    if (!res.ok) {
      await saveCloudMetaLocal({ lastError: res.data?.error || `HTTP ${res.status}` });
      return { ok: false, status: res.status, offline: Boolean(res.offline), error: res.data?.error || 'Could not load cloud status.' };
    }
    await saveCloudMetaLocal({
      initialized: Boolean(res.data.initialized),
      repo: res.data.repo || null,
      remoteSha: res.data.remoteSha || null,
      remoteRevision: res.data.remoteRevision ?? null,
      lastUpdatedAt: res.data.lastUpdatedAt || null,
      resourceCount: res.data.resourceCount || 0,
      collectionCount: res.data.collectionCount || 0,
      tagCount: res.data.tagCount || 0,
      lastCloudReadAt: res.data.lastCloudReadAt || cloudMeta.lastCloudReadAt,
      lastCloudWriteAt: res.data.lastCloudWriteAt || cloudMeta.lastCloudWriteAt,
      lastError: null
    });
    return { ok: true, ...cloudMeta };
  }

  async function initializeCloud(state, { confirm = false } = {}) {
    if (confirm !== true) {
      return { ok: false, status: 400, error: 'Explicit confirmation is required before initialising cloud library.' };
    }
    const payload = cloneForPersistence(state, revision, lastSavedAt || new Date().toISOString());
    const res = await cloudFetch('/api/cloud/initialize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true, library: payload })
    });
    if (!res.ok) {
      await saveCloudMetaLocal({ lastError: res.data?.error || `HTTP ${res.status}` });
      return { ok: false, status: res.status, code: res.data?.code, offline: Boolean(res.offline), error: res.data?.error || 'Cloud initialisation failed.' };
    }
    await saveCloudMetaLocal({
      initialized: true,
      repo: res.data.repo,
      remoteSha: res.data.remoteSha,
      remoteRevision: res.data.remoteRevision,
      lastUpdatedAt: res.data.lastUpdatedAt,
      lastCloudWriteAt: res.data.lastCloudWriteAt,
      resourceCount: res.data.integrity?.resourceCount ?? payload.resources.length,
      collectionCount: res.data.integrity?.collectionCount ?? payload.collections.length,
      tagCount: res.data.integrity?.tagCount ?? payload.tags.length,
      lastError: null
    });
    return { ok: true, ...res.data, cloudMeta: { ...cloudMeta } };
  }

  async function uploadCloud(state, { expectedSha = cloudMeta.remoteSha } = {}) {
    const payload = cloneForPersistence(state, revision, lastSavedAt || new Date().toISOString());
    const res = await cloudFetch('/api/cloud/library', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedSha, library: payload })
    });
    if (!res.ok) {
      await saveCloudMetaLocal({ lastError: res.data?.error || `HTTP ${res.status}` });
      return {
        ok: false,
        status: res.status,
        code: res.data?.code,
        remoteSha: res.data?.remoteSha || null,
        offline: Boolean(res.offline),
        error: res.data?.error || 'Cloud upload failed.'
      };
    }
    await saveCloudMetaLocal({
      initialized: true,
      repo: res.data.repo,
      remoteSha: res.data.remoteSha,
      remoteRevision: res.data.remoteRevision,
      lastUpdatedAt: res.data.lastUpdatedAt,
      lastCloudWriteAt: res.data.lastCloudWriteAt,
      resourceCount: res.data.integrity?.resourceCount ?? payload.resources.length,
      collectionCount: res.data.integrity?.collectionCount ?? payload.collections.length,
      tagCount: res.data.integrity?.tagCount ?? payload.tags.length,
      lastError: null
    });
    return { ok: true, ...res.data, cloudMeta: { ...cloudMeta } };
  }

  async function downloadCloud() {
    const res = await cloudFetch('/api/cloud/library', { method: 'GET' });
    if (!res.ok) {
      await saveCloudMetaLocal({ lastError: res.data?.error || `HTTP ${res.status}` });
      return { ok: false, status: res.status, offline: Boolean(res.offline), error: res.data?.error || 'Cloud download failed.' };
    }
    const doc = res.data.document;
    await saveCloudMetaLocal({
      initialized: true,
      repo: res.data.repo,
      remoteSha: res.data.remoteSha,
      remoteRevision: doc?.revision ?? null,
      lastUpdatedAt: doc?.updatedAt || null,
      lastCloudReadAt: res.data.lastCloudReadAt,
      resourceCount: Array.isArray(doc?.resources) ? doc.resources.length : 0,
      collectionCount: Array.isArray(doc?.collections) ? doc.collections.length : 0,
      tagCount: Array.isArray(doc?.tags) ? doc.tags.length : 0,
      lastError: null
    });
    return {
      ok: true,
      repo: res.data.repo,
      remoteSha: res.data.remoteSha,
      document: doc
    };
  }

  async function verifyPersistedState(expected) {
    let stored = null;
    if (activeBackend === 'indexedDB' && idb?.readLibrary) {
      stored = await idb.readLibrary();
    } else if (localStorageRef) {
      const raw = localStorageRef.getItem(STORAGE_KEY);
      stored = raw ? JSON.parse(raw) : null;
    }
    if (!stored || !Array.isArray(stored.resources)) return false;
    if (stored.resources.length !== expected.resources.length) return false;
    if ((stored.collections || []).length !== (expected.collections || []).length) return false;
    if ((stored.tags || []).length !== (expected.tags || []).length) return false;
    return true;
  }

  async function applyCloudDownload(cloudDocument, currentState, { confirm = false, fromRemoteSync = false } = {}) {
    if (confirm !== true) {
      return { ok: false, error: 'Explicit confirmation is required before replacing your local library.' };
    }
    if (!cloudDocument || !Array.isArray(cloudDocument.resources)) {
      return { ok: false, error: 'Invalid cloud document.' };
    }

    // Create & verify complete local recovery snapshot BEFORE replacing local data
    const backup = await saveRecoverySnapshot(currentState, fromRemoteSync ? 'Pre-sync local recovery copy' : 'Pre-download local recovery copy');
    const preserved = extractPreservedTopLevel(cloudDocument);

    try {
      const next = enforceLibraryIntegrity({
        resources: cloudDocument.resources,
        collections: cloudDocument.collections || [],
        tags: cloudDocument.tags || [],
        settings: preserved.settings,
        extraFields: preserved.extraFields
      });
      const saved = await save(next, { fromRemoteSync, skipSyncSchedule: true });
      const verified = await verifyPersistedState(next);
      if (!verified) {
        throw new Error('Post-replacement verification check failed.');
      }
      return { ok: true, state: next, saved, backupSavedAt: backup.savedAt };
    } catch (err) {
      // Roll back to complete pre-download snapshot (including settings & extraFields)
      try {
        const backupPreserved = extractPreservedTopLevel(backup.library);
        const rollback = enforceLibraryIntegrity({
          resources: backup.library.resources,
          collections: backup.library.collections,
          tags: backup.library.tags,
          settings: backupPreserved.settings,
          extraFields: backupPreserved.extraFields
        });
        await save(rollback, { skipSyncSchedule: true });
      } catch { /* best effort rollback */ }
      return { ok: false, error: `Failed to apply cloud library locally (${err.message}). Previous local data was retained.` };
    }
  }

  async function verifyCloud() {
    return cloudStatus();
  }

  async function checkRemoteChanges({ knownSha = syncMeta.lastObservedRemoteSha, knownRevision = syncMeta.lastObservedRemoteRevision, etag = null } = {}) {
    const params = new URLSearchParams();
    if (knownSha) params.set('knownSha', knownSha);
    if (knownRevision !== null && knownRevision !== undefined) params.set('knownRevision', String(knownRevision));
    const headers = {};
    if (etag) headers['If-None-Match'] = etag;
    const qs = params.toString();
    const res = await cloudFetch(`/api/sync/changes${qs ? `?${qs}` : ''}`, {
      method: 'GET',
      headers
    });
    if (res.status === 304) {
      return {
        ok: true,
        status: 304,
        changed: false,
        notModified: true,
        initialized: true,
        remoteSha: knownSha,
        remoteRevision: knownRevision
      };
    }
    if (!res.ok) {
      return { ok: false, status: res.status, offline: Boolean(res.offline), code: res.data?.code, error: res.data?.error || `HTTP ${res.status}` };
    }
    return { ok: true, status: res.status, ...res.data };
  }

  async function pushSync(state, { expectedSha = syncMeta.lastObservedRemoteSha || cloudMeta.remoteSha } = {}) {
    const payload = cloneForPersistence(state, revision, lastSavedAt || new Date().toISOString());
    const res = await cloudFetch('/api/sync/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedSha, library: payload })
    });
    if (!res.ok) {
      await saveCloudMetaLocal({ lastError: res.data?.error || `HTTP ${res.status}` });
      return {
        ok: false,
        status: res.status,
        code: res.data?.code,
        remoteSha: res.data?.remoteSha || null,
        offline: Boolean(res.offline),
        error: res.data?.error || 'Sync push failed.'
      };
    }
    await saveCloudMetaLocal({
      initialized: true,
      repo: res.data.repo,
      remoteSha: res.data.remoteSha,
      remoteRevision: res.data.remoteRevision,
      lastUpdatedAt: res.data.lastUpdatedAt,
      lastCloudWriteAt: res.data.lastCloudWriteAt,
      resourceCount: res.data.integrity?.resourceCount ?? payload.resources.length,
      collectionCount: res.data.integrity?.collectionCount ?? payload.collections.length,
      tagCount: res.data.integrity?.tagCount ?? payload.tags.length,
      lastError: null
    });
    return { ok: true, ...res.data, cloudMeta: { ...cloudMeta } };
  }

  async function pullSync() {
    const res = await cloudFetch('/api/sync/pull', { method: 'POST' });
    if (!res.ok) {
      await saveCloudMetaLocal({ lastError: res.data?.error || `HTTP ${res.status}` });
      return { ok: false, status: res.status, code: res.data?.code, offline: Boolean(res.offline), error: res.data?.error || 'Sync pull failed.' };
    }
    const doc = res.data.document;
    await saveCloudMetaLocal({
      initialized: true,
      repo: res.data.repo,
      remoteSha: res.data.remoteSha,
      remoteRevision: doc?.revision ?? null,
      lastUpdatedAt: doc?.updatedAt || null,
      lastCloudReadAt: res.data.lastCloudReadAt,
      resourceCount: Array.isArray(doc?.resources) ? doc.resources.length : 0,
      collectionCount: Array.isArray(doc?.collections) ? doc.collections.length : 0,
      tagCount: Array.isArray(doc?.tags) ? doc.tags.length : 0,
      lastError: null
    });
    return { ok: true, repo: res.data.repo, remoteSha: res.data.remoteSha, document: doc };
  }

  async function readPersistedSnapshot() {
    if (activeBackend === 'indexedDB' && idb?.readLibrary) {
      const lib = await idb.readLibrary();
      if (lib) return lib;
    }
    if (localStorageRef) {
      try {
        const raw = localStorageRef.getItem(STORAGE_KEY);
        if (raw) return JSON.parse(raw);
      } catch { /* ignore */ }
    }
    return null;
  }

  return {
    load,
    save,
    reset,
    export: exportData,
    import: importData,
    getStatus,
    setSyncState,
    cloudStatus,
    initializeCloud,
    uploadCloud,
    downloadCloud,
    applyCloudDownload,
    verifyCloud,
    getRecoverySnapshot,
    restoreRecoverySnapshot,
    getCloudMeta: () => ({ ...cloudMeta }),
    // Stage 3C.2 sync primitives
    getSyncMeta: () => ({ ...syncMeta }),
    getLatestQueuedRevision: () => latestQueuedRevision,
    readSyncMeta: readSyncMetaFromStorage,
    writeSyncMeta,
    onLocalMutation,
    checkRemoteChanges,
    pushSync,
    pullSync,
    readPersistedSnapshot,
    saveCloudMetaLocal,
    buildPersistenceSnapshot: (state) => cloneForPersistence(state, revision, lastSavedAt || new Date().toISOString())
  };
}
