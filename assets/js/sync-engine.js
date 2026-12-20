/* Digital Arsenal — Stage 3C.2: Automatic Bidirectional Sync Engine
 *
 * Coordinates:
 *   - Debounced automatic local change detection (via storageManager.onLocalMutation)
 *   - Durable offline pending queue (persisted in IndexedDB syncMeta)
 *   - Lightweight remote change detection (GET /api/sync/changes w/ ETag / SHA)
 *   - Bidirectional sync (push local when clean remote, pull remote when clean local)
 *   - Safe 3-way conflict detection & resolution (never silent last-write-wins)
 *   - Lifecycle-aware polling (visibilitychange, focus, online/offline, backoff)
 */

import { SYNC_STATES } from './storage-manager.js';
import { enforceLibraryIntegrity } from './storage.js';
import { analyzeSyncConflict, applyManualConflictResolutions, canonicalJson } from './sync-conflict.js';

export function createSyncEngine({
  storageManager,
  getCurrentState = () => null,
  onRemoteApplied = () => {},
  onStatusChange = () => {},
  isOnlineFn = () => (typeof navigator !== 'undefined' ? navigator.onLine : true),
  isVisibleFn = () => (typeof document !== 'undefined' ? document.visibilityState !== 'hidden' : true),
  checkAuthFn = null,
  debounceMs = 2000,
  pollIntervalMs = 30000,
  maxBackoffMs = 120000,
  timerApi = globalThis
} = {}) {
  let debounceTimer = null;
  let pollTimer = null;
  let activeSyncPromise = null;
  let unsubscribeMutation = null;
  let started = false;
  let consecutiveErrors = 0;
  let lastEtag = null;
  let authBlocked = false;
  let rerunRequested = false;

  const setTimer = timerApi.setTimeout.bind(timerApi);
  const clearTimer = timerApi.clearTimeout.bind(timerApi);

  function getCurrentLocalRevision() {
    const metaRev = storageManager.getSyncMeta()?.localRevision || 0;
    const queuedRev = storageManager.getLatestQueuedRevision?.() || 0;
    return Math.max(metaRev, queuedRev);
  }

  function stripVolatileForCompare(snap) {
    if (!snap) return null;
    return {
      resources: (snap.resources || []).map((r) => {
        const copy = { ...r };
        delete copy.lastViewedAt;
        return copy;
      }),
      collections: snap.collections || [],
      tags: snap.tags || [],
      settings: snap.settings || {},
      extraFields: snap.extraFields || {}
    };
  }

  function snapshotsEquivalent(a, b) {
    if (!a || !b) return false;
    return canonicalJson(stripVolatileForCompare(a)) === canonicalJson(stripVolatileForCompare(b));
  }

  async function finalizeSuccessfulUpload({ capturedRevision, uploadSnapshot, pushRes }) {
    const nowOk = new Date().toISOString();
    const latestRevision = getCurrentLocalRevision();
    const hasNewerLocalChanges = latestRevision > capturedRevision;
    const currentMeta = storageManager.getSyncMeta();

    await storageManager.writeSyncMeta({
      pendingSync: hasNewerLocalChanges,
      pendingSince: hasNewerLocalChanges ? (currentMeta.pendingSince || nowOk) : null,
      lastObservedRemoteSha: pushRes.remoteSha,
      lastObservedRemoteRevision: pushRes.remoteRevision,
      lastSyncedLocalRevision: capturedRevision,
      lastSyncedChecksum: pushRes.integrity?.checksum || null,
      lastSuccessfulSyncAt: nowOk,
      lastError: null,
      conflict: null,
      baseSnapshot: snapshotFromDoc(uploadSnapshot)
    });
    lastEtag = pushRes.remoteSha ? `"${pushRes.remoteSha}"` : null;

    if (hasNewerLocalChanges) {
      rerunRequested = true;
      storageManager.setSyncState(isOnlineFn() ? SYNC_STATES.PENDING : SYNC_STATES.OFFLINE);
    } else {
      storageManager.setSyncState(SYNC_STATES.SYNCED);
    }
    return { hasNewerLocalChanges };
  }

  async function emitStatus() {
    try {
      const status = await storageManager.getStatus();
      onStatusChange(status, storageManager.getSyncMeta());
    } catch { /* ignore listener errors */ }
  }

  function snapshotFromDoc(doc) {
    if (!doc) return null;
    return {
      resources: doc.resources || [],
      collections: doc.collections || [],
      tags: doc.tags || [],
      settings: doc.settings || {},
      extraFields: doc.extraFields || {}
    };
  }

  function clearDebounce() {
    if (debounceTimer) {
      clearTimer(debounceTimer);
      debounceTimer = null;
    }
  }

  function clearPoll() {
    if (pollTimer) {
      clearTimer(pollTimer);
      pollTimer = null;
    }
  }

  function scheduleNextPoll() {
    clearPoll();
    if (!started || authBlocked || !isOnlineFn() || !isVisibleFn()) return;
    const meta = storageManager.getSyncMeta();
    const cloud = storageManager.getCloudMeta();
    if (!meta.cloudConnected || !cloud.initialized || meta.conflict) return;

    const backoff = consecutiveErrors > 0
      ? Math.min(maxBackoffMs, pollIntervalMs * Math.pow(2, Math.min(consecutiveErrors, 4)))
      : pollIntervalMs;

    pollTimer = setTimer(() => {
      syncNow({ reason: 'poll' }).catch(() => {});
    }, backoff);
  }

  function scheduleSync({ reason = 'mutation' } = {}) {
    clearDebounce();
    if (!isOnlineFn()) {
      storageManager.setSyncState(SYNC_STATES.OFFLINE);
      emitStatus();
      return;
    }
    const meta = storageManager.getSyncMeta();
    if (!meta.cloudConnected) {
      emitStatus();
      return;
    }
    if (authBlocked) {
      storageManager.setSyncState(SYNC_STATES.AUTH_REQUIRED);
      emitStatus();
      return;
    }
    if (activeSyncPromise) {
      rerunRequested = true;
    }
    storageManager.setSyncState(SYNC_STATES.PENDING);
    emitStatus();

    debounceTimer = setTimer(() => {
      debounceTimer = null;
      syncNow({ reason }).catch(() => {});
    }, debounceMs);
  }

  async function handleConflictDetected(localSnapshot, remoteDoc, remoteSha, remoteRevision) {
    const meta = storageManager.getSyncMeta();
    const analysis = analyzeSyncConflict(meta.baseSnapshot, localSnapshot, snapshotFromDoc(remoteDoc));

    if (analysis.canAutoMerge) {
      // Safe auto-merge: no genuine conflicts (e.g. disjoint additions)
      const mergedClean = enforceLibraryIntegrity(analysis.mergedLibrary);
      const mergeSaveRes = await storageManager.save(mergedClean, { skipSyncSchedule: true });
      const capturedRevision = mergeSaveRes?.revision || getCurrentLocalRevision();
      const uploadSnapshot = storageManager.buildPersistenceSnapshot(mergedClean);
      const pushRes = await storageManager.pushSync(uploadSnapshot, { expectedSha: remoteSha });
      if (!pushRes.ok) {
        if (pushRes.status === 409) {
          // Remote changed again while pushing merged result; escalate cleanly to conflict
          const conflictRecord = {
            detectedAt: new Date().toISOString(),
            remoteSha: pushRes.remoteSha || remoteSha,
            remoteRevision,
            summary: 'Concurrent cloud update occurred during auto-merge.',
            conflicts: analysis.conflicts,
            remoteDocument: remoteDoc
          };
          await storageManager.writeSyncMeta({ conflict: conflictRecord, lastError: conflictRecord.summary });
          storageManager.setSyncState(SYNC_STATES.CONFLICT);
          await emitStatus();
          return { ok: false, conflict: true, analysis };
        }
        throw new Error(pushRes.error || 'Failed to push merged library.');
      }

      const { hasNewerLocalChanges } = await finalizeSuccessfulUpload({
        capturedRevision,
        uploadSnapshot,
        pushRes
      });
      onRemoteApplied(mergedClean, { autoMerged: true, summary: analysis.summary });
      await emitStatus();
      return { ok: true, synced: !hasNewerLocalChanges, pendingFollowUp: hasNewerLocalChanges, autoMerged: true, state: mergedClean };
    }

    // Genuine conflicts exist: store conflict record and stop auto-syncing until resolved
    const conflictRecord = {
      detectedAt: new Date().toISOString(),
      remoteSha,
      remoteRevision: remoteDoc?.revision ?? remoteRevision ?? null,
      summary: `${analysis.conflicts.length} conflict(s) detected between local and cloud changes.`,
      conflicts: analysis.conflicts,
      remoteDocument: remoteDoc
    };
    await storageManager.writeSyncMeta({
      conflict: conflictRecord,
      lastError: conflictRecord.summary
    });
    storageManager.setSyncState(SYNC_STATES.CONFLICT);
    await emitStatus();
    return { ok: false, conflict: true, conflictRecord, analysis };
  }

  async function runSyncCycle({ reason = 'manual' } = {}) {
    clearDebounce();
    const nowAttempt = new Date().toISOString();

    if (!isOnlineFn()) {
      storageManager.setSyncState(SYNC_STATES.OFFLINE);
      await emitStatus();
      return { ok: false, offline: true, reason };
    }

    const meta = storageManager.getSyncMeta();
    if (meta.conflict) {
      storageManager.setSyncState(SYNC_STATES.CONFLICT);
      await emitStatus();
      return { ok: false, conflict: true, conflictRecord: meta.conflict };
    }

    if (checkAuthFn) {
      const auth = await checkAuthFn();
      if (!auth?.authenticated) {
        authBlocked = true;
        storageManager.setSyncState(auth?.configured === false ? SYNC_STATES.LOCAL_ONLY : SYNC_STATES.AUTH_REQUIRED);
        await storageManager.writeSyncMeta({ cloudConnected: false, lastSyncAttemptAt: nowAttempt });
        await emitStatus();
        return { ok: false, authRequired: true };
      }
      if (!auth?.selectedRepo) {
        await storageManager.writeSyncMeta({ cloudConnected: false, lastSyncAttemptAt: nowAttempt });
        storageManager.setSyncState(meta.pendingSync ? SYNC_STATES.SAVED_LOCAL : SYNC_STATES.LOCAL_ONLY);
        await emitStatus();
        return { ok: false, noRepository: true };
      }
      authBlocked = false;
      await storageManager.writeSyncMeta({ cloudConnected: true });
    }

    const currentMeta = storageManager.getSyncMeta();
    if (!currentMeta.cloudConnected) {
      storageManager.setSyncState(currentMeta.pendingSync ? SYNC_STATES.SAVED_LOCAL : SYNC_STATES.LOCAL_ONLY);
      await emitStatus();
      return { ok: false, localOnly: true };
    }

    storageManager.setSyncState(SYNC_STATES.SYNCING);
    await storageManager.writeSyncMeta({ lastSyncAttemptAt: nowAttempt, lastError: null });
    await emitStatus();

    const changesRes = await storageManager.checkRemoteChanges({
      knownSha: currentMeta.lastObservedRemoteSha,
      knownRevision: currentMeta.lastObservedRemoteRevision,
      etag: lastEtag
    });

    if (!changesRes.ok) {
      if (changesRes.status === 401 || changesRes.code === 'AUTH_EXPIRED' || changesRes.code === 'TOKEN_REVOKED') {
        authBlocked = true;
        await storageManager.writeSyncMeta({ lastError: changesRes.error || 'Authentication required.' });
        storageManager.setSyncState(SYNC_STATES.AUTH_REQUIRED);
        await emitStatus();
        return { ok: false, authRequired: true, error: changesRes.error };
      }
      if (changesRes.offline) {
        storageManager.setSyncState(SYNC_STATES.OFFLINE);
        await emitStatus();
        return { ok: false, offline: true };
      }
      consecutiveErrors++;
      await storageManager.writeSyncMeta({ lastError: changesRes.error || 'Remote check failed.' });
      storageManager.setSyncState(SYNC_STATES.FAILED);
      await emitStatus();
      scheduleNextPoll();
      return { ok: false, error: changesRes.error };
    }

    consecutiveErrors = 0;
    if (changesRes.etag) lastEtag = changesRes.etag;

    if (!changesRes.initialized) {
      // Cloud repository is empty/uninitialised — never auto-upload without explicit user init confirmation
      await storageManager.saveCloudMetaLocal({ initialized: false, remoteSha: null, remoteRevision: null });
      storageManager.setSyncState(currentMeta.pendingSync ? SYNC_STATES.PENDING : SYNC_STATES.LOCAL_ONLY);
      await emitStatus();
      return { ok: true, initialized: false };
    }

    await storageManager.saveCloudMetaLocal({
      initialized: true,
      repo: changesRes.repo || storageManager.getCloudMeta().repo,
      remoteSha: changesRes.remoteSha,
      remoteRevision: changesRes.remoteRevision
    });

    const localState = getCurrentState() || await storageManager.readPersistedSnapshot();
    const localSnapshot = snapshotFromDoc(localState);

    // FIX 1: First-time device connection against an existing cloud library.
    // Never automatically upload pending local changes without pulling and comparing first.
    if (!currentMeta.lastObservedRemoteSha) {
      const pullRes = await storageManager.pullSync();
      if (!pullRes.ok) {
        if (pullRes.status === 401 || pullRes.code === 'AUTH_EXPIRED' || pullRes.code === 'TOKEN_REVOKED') {
          authBlocked = true;
          storageManager.setSyncState(SYNC_STATES.AUTH_REQUIRED);
        } else {
          consecutiveErrors++;
          storageManager.setSyncState(pullRes.offline ? SYNC_STATES.OFFLINE : SYNC_STATES.FAILED);
        }
        await storageManager.writeSyncMeta({ lastError: pullRes.error });
        await emitStatus();
        return { ok: false, error: pullRes.error };
      }

      const remoteDoc = pullRes.document;
      const remoteSnapshot = snapshotFromDoc(remoteDoc);

      // 1A. Equivalent local & cloud snapshots -> establish baseline safely
      if (localSnapshot && snapshotsEquivalent(localSnapshot, remoteSnapshot)) {
        const nowOk = new Date().toISOString();
        const capturedRev = getCurrentLocalRevision();
        await storageManager.writeSyncMeta({
          pendingSync: false,
          pendingSince: null,
          lastObservedRemoteSha: pullRes.remoteSha,
          lastObservedRemoteRevision: remoteDoc?.revision ?? null,
          lastSyncedLocalRevision: capturedRev,
          lastSyncedChecksum: remoteDoc?.integrity?.checksum || null,
          lastSuccessfulSyncAt: nowOk,
          lastError: null,
          conflict: null,
          baseSnapshot: remoteSnapshot
        });
        lastEtag = pullRes.remoteSha ? `"${pullRes.remoteSha}"` : null;
        storageManager.setSyncState(SYNC_STATES.SYNCED);
        await emitStatus();
        scheduleNextPoll();
        return { ok: true, direction: 'none', baselineEstablished: true, remoteSha: pullRes.remoteSha };
      }

      // 1B. Device has local edits/meaningful data -> enter conflict resolution (never auto-overwrite!)
      const hasLocalEdits = Boolean(currentMeta.pendingSync) || (currentMeta.localRevision || 0) > 1;
      if (hasLocalEdits && localSnapshot) {
        const analysis = analyzeSyncConflict(null, localSnapshot, remoteSnapshot);
        const conflictRecord = {
          detectedAt: new Date().toISOString(),
          remoteSha: pullRes.remoteSha,
          remoteRevision: remoteDoc?.revision ?? null,
          firstTimeSync: true,
          summary: analysis.conflicts.length
            ? `Existing cloud library found with ${analysis.conflicts.length} conflict(s). Choose Keep Cloud, Keep Local, or resolve manually.`
            : 'Existing cloud library differs from your local edits. Choose Keep Cloud, Keep Local, or merge manually.',
          conflicts: analysis.conflicts,
          remoteDocument: remoteDoc
        };
        await storageManager.writeSyncMeta({
          conflict: conflictRecord,
          lastError: conflictRecord.summary
        });
        storageManager.setSyncState(SYNC_STATES.CONFLICT);
        await emitStatus();
        return { ok: false, conflict: true, firstTimeConflict: true, conflictRecord, analysis };
      }

      // 1C. Untouched seed-only or empty local device -> safe download with recovery snapshot
      const applied = await storageManager.applyCloudDownload(remoteDoc, localState || { resources: [], collections: [], tags: [] }, {
        confirm: true,
        fromRemoteSync: true
      });
      if (!applied.ok) {
        await storageManager.writeSyncMeta({ lastError: applied.error });
        storageManager.setSyncState(SYNC_STATES.FAILED);
        await emitStatus();
        return { ok: false, error: applied.error };
      }

      const nowOk = new Date().toISOString();
      await storageManager.writeSyncMeta({
        pendingSync: false,
        pendingSince: null,
        lastObservedRemoteSha: pullRes.remoteSha,
        lastObservedRemoteRevision: remoteDoc?.revision ?? null,
        lastSyncedChecksum: remoteDoc?.integrity?.checksum || null,
        lastSuccessfulSyncAt: nowOk,
        lastError: null,
        conflict: null,
        baseSnapshot: remoteSnapshot
      });
      lastEtag = pullRes.remoteSha ? `"${pullRes.remoteSha}"` : null;
      storageManager.setSyncState(SYNC_STATES.SYNCED);
      onRemoteApplied(applied.state, { remoteSha: pullRes.remoteSha, remoteRevision: remoteDoc?.revision });
      await emitStatus();
      scheduleNextPoll();
      return { ok: true, direction: 'pull', state: applied.state, remoteSha: pullRes.remoteSha };
    }

    // Case A: Local has pending unsynchronised changes
    if (currentMeta.pendingSync) {
      if (!localSnapshot || !Array.isArray(localSnapshot.resources) || !Array.isArray(localSnapshot.collections)) {
        await storageManager.writeSyncMeta({ lastError: 'Refusing to sync invalid local snapshot.' });
        storageManager.setSyncState(SYNC_STATES.FAILED);
        await emitStatus();
        return { ok: false, error: 'Invalid local snapshot.' };
      }

      // If remote has changed since our last observed SHA, pull & run 3-way conflict check
      if (changesRes.changed && changesRes.remoteSha !== currentMeta.lastObservedRemoteSha) {
        const pullRes = await storageManager.pullSync();
        if (!pullRes.ok) {
          consecutiveErrors++;
          await storageManager.writeSyncMeta({ lastError: pullRes.error });
          storageManager.setSyncState(SYNC_STATES.FAILED);
          await emitStatus();
          return { ok: false, error: pullRes.error };
        }
        return handleConflictDetected(localSnapshot, pullRes.document, pullRes.remoteSha, pullRes.document?.revision);
      }

      // FIX 2: Capture exact revision and immutable snapshot BEFORE uploading
      const capturedRevision = getCurrentLocalRevision();
      const uploadSnapshot = storageManager.buildPersistenceSnapshot(localState);
      const expectedSha = currentMeta.lastObservedRemoteSha;
      const pushRes = await storageManager.pushSync(uploadSnapshot, { expectedSha });

      if (!pushRes.ok) {
        if (pushRes.status === 401 || pushRes.code === 'AUTH_EXPIRED' || pushRes.code === 'TOKEN_REVOKED') {
          authBlocked = true;
          await storageManager.writeSyncMeta({ lastError: pushRes.error });
          storageManager.setSyncState(SYNC_STATES.AUTH_REQUIRED);
          await emitStatus();
          return { ok: false, authRequired: true, error: pushRes.error };
        }
        if (pushRes.status === 409) {
          const pullRes = await storageManager.pullSync();
          if (!pullRes.ok) {
            await storageManager.writeSyncMeta({ lastError: pullRes.error || pushRes.error });
            storageManager.setSyncState(SYNC_STATES.CONFLICT);
            await emitStatus();
            return { ok: false, conflict: true, error: pushRes.error };
          }
          return handleConflictDetected(localSnapshot, pullRes.document, pullRes.remoteSha, pullRes.document?.revision);
        }
        if (pushRes.offline) {
          storageManager.setSyncState(SYNC_STATES.OFFLINE);
          await emitStatus();
          return { ok: false, offline: true };
        }
        consecutiveErrors++;
        await storageManager.writeSyncMeta({ lastError: pushRes.error });
        storageManager.setSyncState(SYNC_STATES.FAILED);
        await emitStatus();
        scheduleNextPoll();
        return { ok: false, error: pushRes.error };
      }

      const { hasNewerLocalChanges } = await finalizeSuccessfulUpload({
        capturedRevision,
        uploadSnapshot,
        pushRes
      });
      await emitStatus();
      if (!hasNewerLocalChanges) {
        scheduleNextPoll();
      }
      return {
        ok: true,
        direction: 'push',
        remoteSha: pushRes.remoteSha,
        remoteRevision: pushRes.remoteRevision,
        syncedRevision: capturedRevision,
        pendingFollowUp: hasNewerLocalChanges
      };
    }

    // Case B: Local has no pending changes
    if (!changesRes.changed && currentMeta.lastObservedRemoteSha) {
      // Verified equivalent without downloading full library
      storageManager.setSyncState(SYNC_STATES.SYNCED);
      await emitStatus();
      scheduleNextPoll();
      return { ok: true, direction: 'none', unchanged: true };
    }

    // Remote changed (or first sync on this device): pull & verify
    const pullRes = await storageManager.pullSync();
    if (!pullRes.ok) {
      if (pullRes.status === 401 || pullRes.code === 'AUTH_EXPIRED' || pullRes.code === 'TOKEN_REVOKED') {
        authBlocked = true;
        storageManager.setSyncState(SYNC_STATES.AUTH_REQUIRED);
      } else {
        consecutiveErrors++;
        storageManager.setSyncState(pullRes.offline ? SYNC_STATES.OFFLINE : SYNC_STATES.FAILED);
      }
      await storageManager.writeSyncMeta({ lastError: pullRes.error });
      await emitStatus();
      return { ok: false, error: pullRes.error };
    }

    // If this device has never synced before AND already has local modifications beyond seed,
    // compare before overwriting!
    const isFreshDeviceWithLocalChanges = !currentMeta.lastObservedRemoteSha
      && currentMeta.localRevision > 1
      && localSnapshot
      && canonicalJson(localSnapshot.resources) !== canonicalJson(pullRes.document.resources);

    if (isFreshDeviceWithLocalChanges) {
      return handleConflictDetected(localSnapshot, pullRes.document, pullRes.remoteSha, pullRes.document?.revision);
    }

    const applied = await storageManager.applyCloudDownload(pullRes.document, localState || { resources: [], collections: [], tags: [] }, {
      confirm: true,
      fromRemoteSync: true
    });
    if (!applied.ok) {
      await storageManager.writeSyncMeta({ lastError: applied.error });
      storageManager.setSyncState(SYNC_STATES.FAILED);
      await emitStatus();
      return { ok: false, error: applied.error };
    }

    const nowOk = new Date().toISOString();
    await storageManager.writeSyncMeta({
      pendingSync: false,
      pendingSince: null,
      lastObservedRemoteSha: pullRes.remoteSha,
      lastObservedRemoteRevision: pullRes.document?.revision ?? null,
      lastSyncedChecksum: pullRes.document?.integrity?.checksum || null,
      lastSuccessfulSyncAt: nowOk,
      lastError: null,
      conflict: null,
      baseSnapshot: snapshotFromDoc(pullRes.document)
    });
    lastEtag = pullRes.remoteSha ? `"${pullRes.remoteSha}"` : null;
    storageManager.setSyncState(SYNC_STATES.SYNCED);
    onRemoteApplied(applied.state, { remoteSha: pullRes.remoteSha, remoteRevision: pullRes.document?.revision });
    await emitStatus();
    scheduleNextPoll();
    return { ok: true, direction: 'pull', state: applied.state, remoteSha: pullRes.remoteSha };
  }

  function triggerFollowUpIfNeeded() {
    if (!rerunRequested || debounceTimer || !isOnlineFn() || authBlocked) return;
    const meta = storageManager.getSyncMeta();
    if (!meta.cloudConnected || meta.conflict) return;
    if (!meta.pendingSync && getCurrentLocalRevision() <= (meta.lastSyncedLocalRevision || 0)) {
      rerunRequested = false;
      return;
    }
    rerunRequested = false;
    setTimer(() => {
      syncNow({ reason: 'follow-up' }).catch(() => {});
    }, 0);
  }

  function syncNow(options = {}) {
    if (activeSyncPromise) {
      if (options.reason !== 'poll') {
        rerunRequested = true;
      }
      return activeSyncPromise;
    }
    activeSyncPromise = runSyncCycle(options).finally(() => {
      activeSyncPromise = null;
      triggerFollowUpIfNeeded();
    });
    return activeSyncPromise;
  }

  async function resolveConflictKeepCloud() {
    const meta = storageManager.getSyncMeta();
    const conflict = meta.conflict;
    if (!conflict?.remoteDocument) {
      return { ok: false, error: 'No pending cloud conflict document found.' };
    }
    const localState = getCurrentState() || await storageManager.readPersistedSnapshot();
    const applied = await storageManager.applyCloudDownload(conflict.remoteDocument, localState, {
      confirm: true,
      fromRemoteSync: true
    });
    if (!applied.ok) return applied;

    const nowOk = new Date().toISOString();
    await storageManager.writeSyncMeta({
      pendingSync: false,
      pendingSince: null,
      lastObservedRemoteSha: conflict.remoteSha,
      lastObservedRemoteRevision: conflict.remoteDocument.revision ?? conflict.remoteRevision,
      lastSyncedChecksum: conflict.remoteDocument.integrity?.checksum || null,
      lastSuccessfulSyncAt: nowOk,
      lastError: null,
      conflict: null,
      baseSnapshot: snapshotFromDoc(conflict.remoteDocument)
    });
    lastEtag = conflict.remoteSha ? `"${conflict.remoteSha}"` : null;
    storageManager.setSyncState(SYNC_STATES.SYNCED);
    onRemoteApplied(applied.state, { resolved: 'cloud' });
    await emitStatus();
    scheduleNextPoll();
    return { ok: true, state: applied.state };
  }

  async function resolveConflictKeepLocal() {
    const meta = storageManager.getSyncMeta();
    const conflict = meta.conflict;
    if (!conflict) {
      return { ok: false, error: 'No active conflict to resolve.' };
    }
    // Verify latest remote SHA before overwriting
    const remoteCheck = await storageManager.checkRemoteChanges({ knownSha: conflict.remoteSha });
    if (!remoteCheck.ok) {
      await storageManager.writeSyncMeta({ lastError: remoteCheck.error });
      await emitStatus();
      return remoteCheck;
    }
    if (remoteCheck.initialized && remoteCheck.remoteSha && remoteCheck.remoteSha !== conflict.remoteSha) {
      const msg = 'Cloud library changed again while reviewing conflict. Refreshing conflict state.';
      await storageManager.writeSyncMeta({ lastError: msg });
      await emitStatus();
      return { ok: false, status: 409, error: msg };
    }

    const localState = getCurrentState() || await storageManager.readPersistedSnapshot();
    const capturedRevision = getCurrentLocalRevision();
    const uploadSnapshot = storageManager.buildPersistenceSnapshot(localState);
    const pushRes = await storageManager.pushSync(uploadSnapshot, { expectedSha: conflict.remoteSha });
    if (!pushRes.ok) {
      await storageManager.writeSyncMeta({ lastError: pushRes.error });
      await emitStatus();
      return pushRes;
    }

    const { hasNewerLocalChanges } = await finalizeSuccessfulUpload({
      capturedRevision,
      uploadSnapshot,
      pushRes
    });
    await emitStatus();
    if (hasNewerLocalChanges) {
      triggerFollowUpIfNeeded();
    } else {
      scheduleNextPoll();
    }
    return { ok: true, remoteSha: pushRes.remoteSha, pendingFollowUp: hasNewerLocalChanges };
  }

  async function resolveConflictManual(resolutions = {}) {
    const meta = storageManager.getSyncMeta();
    const conflict = meta.conflict;
    if (!conflict?.remoteDocument) {
      return { ok: false, error: 'No active conflict to resolve.' };
    }
    const localState = getCurrentState() || await storageManager.readPersistedSnapshot();
    const analysis = analyzeSyncConflict(meta.baseSnapshot, snapshotFromDoc(localState), snapshotFromDoc(conflict.remoteDocument));
    const resolvedRaw = applyManualConflictResolutions(analysis, resolutions);
    const resolvedClean = enforceLibraryIntegrity(resolvedRaw);

    await storageManager.saveRecoverySnapshot(localState, 'Pre-conflict-resolution local recovery copy');
    const saveRes = await storageManager.save(resolvedClean, { skipSyncSchedule: true });
    const capturedRevision = saveRes?.revision || getCurrentLocalRevision();
    const uploadSnapshot = storageManager.buildPersistenceSnapshot(resolvedClean);

    const pushRes = await storageManager.pushSync(uploadSnapshot, { expectedSha: conflict.remoteSha });
    if (!pushRes.ok) {
      await storageManager.writeSyncMeta({ lastError: pushRes.error });
      await emitStatus();
      return pushRes;
    }

    const { hasNewerLocalChanges } = await finalizeSuccessfulUpload({
      capturedRevision,
      uploadSnapshot,
      pushRes
    });
    onRemoteApplied(resolvedClean, { resolved: 'manual' });
    await emitStatus();
    if (hasNewerLocalChanges) {
      triggerFollowUpIfNeeded();
    } else {
      scheduleNextPoll();
    }
    return { ok: true, state: resolvedClean, remoteSha: pushRes.remoteSha, pendingFollowUp: hasNewerLocalChanges };
  }

  function handleOnline() {
    authBlocked = false;
    syncNow({ reason: 'online' }).catch(() => {});
  }

  function handleOffline() {
    clearDebounce();
    clearPoll();
    storageManager.setSyncState(SYNC_STATES.OFFLINE);
    emitStatus();
  }

  function handleVisibilityChange() {
    if (isVisibleFn()) {
      syncNow({ reason: 'visibility' }).catch(() => {});
    } else {
      clearPoll();
    }
  }

  function handleFocus() {
    if (isVisibleFn() && isOnlineFn()) {
      syncNow({ reason: 'focus' }).catch(() => {});
    }
  }

  function handleSwMessage(event) {
    if (event?.data?.type === 'BACKGROUND_SYNC_TRIGGER') {
      syncNow({ reason: 'background-sync' }).catch(() => {});
    }
  }

  function start() {
    if (started) return;
    started = true;
    unsubscribeMutation = storageManager.onLocalMutation(() => {
      scheduleSync({ reason: 'local-mutation' });
    });

    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleOnline);
      window.addEventListener('offline', handleOffline);
      window.addEventListener('focus', handleFocus);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof navigator !== 'undefined' && navigator.serviceWorker?.addEventListener) {
      navigator.serviceWorker.addEventListener('message', handleSwMessage);
    }
  }

  function stop() {
    started = false;
    clearDebounce();
    clearPoll();
    if (unsubscribeMutation) {
      unsubscribeMutation();
      unsubscribeMutation = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('focus', handleFocus);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof navigator !== 'undefined' && navigator.serviceWorker?.removeEventListener) {
      navigator.serviceWorker.removeEventListener('message', handleSwMessage);
    }
  }

  function notifyAuthRestored() {
    authBlocked = false;
    consecutiveErrors = 0;
  }

  return {
    start,
    stop,
    scheduleSync,
    syncNow,
    resolveConflictKeepCloud,
    resolveConflictKeepLocal,
    resolveConflictManual,
    notifyAuthRestored
  };
}
