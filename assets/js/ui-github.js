/* Digital Arsenal — Stage 3B/3C.2: GitHub Connection, Cloud Storage & Sync UI Renderer
 *
 * Security invariants:
 *   - Never reads, stores, or renders GitHub access tokens or secrets.
 *   - All auth & repo verification happens strictly server-side via HttpOnly cookies.
 *   - Only displays "Synced" when local and remote snapshots have been verified equivalent.
 */

import { icon } from './icons.js';
import { escapeHtml, isValidUrl, formatDateTime } from './resources.js';

export function renderGitHubConnectionCard(state) {
  const gh = state.githubAuth || {
    backendOnline: false,
    configured: false,
    authenticated: false,
    user: null,
    selectedRepo: null,
    repos: [],
    loadingRepos: false,
    changingRepo: false,
    error: null
  };

  const errorBanner = gh.error
    ? `<div class="alert-box danger"><span>${escapeHtml(gh.error)}</span></div>`
    : '';

  // State 1: Not authenticated
  if (!gh.authenticated) {
    const canConnect = gh.backendOnline && gh.configured;
    const configSummary = gh.backendOnline
      ? (gh.configured ? 'Ready' : `Incomplete${gh.configErrors?.length ? `: ${gh.configErrors.join(' ')}` : ' on server'}`)
      : 'Backend offline (static mode)';
    return `
      <div class="settings-card full">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
          <h3 style="display:flex;align-items:center;gap:8px;">${icon('github', 16)} GitHub Connection (Stage 4.1)</h3>
          <span class="status-badge status-archived"><span class="status-dot"></span>Not connected</span>
        </div>
        <p>
          Connect a GitHub account via a <strong>GitHub App</strong> (OAuth + PKCE with server-side <code>HttpOnly</code> session cookies)
          to choose or create a dedicated <strong>private</strong> repository for cloud storage and automatic sync.
          Authentication and repository selection are separate steps — nothing is uploaded until you select a repository and confirm.
        </p>
        <div class="meta-table">
          <div class="meta-pair"><span class="meta-key">Requested Permissions</span><span class="meta-val">Metadata: Read-only · Contents: Read &amp; write</span></div>
          <div class="meta-pair"><span class="meta-key">Optional (Create Repo)</span><span class="meta-val">Administration: Read &amp; write</span></div>
          <div class="meta-pair"><span class="meta-key">Token Storage</span><span class="meta-val">Server-side only (never in browser storage)</span></div>
          <div class="meta-pair"><span class="meta-key">GitHub App Config</span><span class="meta-val">${escapeHtml(configSummary)}</span></div>
        </div>
        ${!canConnect ? `
          <div class="alert-box warning">
            <span>${gh.backendOnline
              ? `${escapeHtml(gh.configReason || 'Set GITHUB_APP_CLIENT_ID, GITHUB_APP_CLIENT_SECRET, and GITHUB_APP_CALLBACK_URL on the server.')} See <code>docs/GITHUB_APP_SETUP.md</code> and <code>.env.example</code>.`
              : 'Run <code>node server/index.mjs</code> with your GitHub App credentials configured to enable GitHub authentication.'}</span>
          </div>
        ` : ''}
        ${errorBanner}
        <div class="settings-actions">
          ${canConnect
            ? `<a href="/auth/github/start?returnTo=/%23/settings" class="btn btn-primary btn-sm">${icon('github', 13)} Connect GitHub</a>`
            : `<button type="button" class="btn btn-primary btn-sm" disabled>${icon('github', 13)} Connect GitHub</button>`}
          <button type="button" class="btn btn-sm" data-action="github-refresh-session">${icon('refresh', 12)} Refresh Status</button>
        </div>
      </div>
    `;
  }

  const repo = gh.selectedRepo;
  const showRepoPicker = !repo || gh.changingRepo;
  const cloud = state.cloudMeta || {};
  const st = state.storageStatus || {};
  const sm = state.syncMeta || {};
  const isOffline = state.isOnline === false;
  const shortSha = cloud.remoteSha ? String(cloud.remoteSha).slice(0, 7) : '—';
  const syncState = isOffline ? 'offline' : (st.syncState || 'local-only');
  const syncBadgeClass = syncState === 'synced'
    ? 'status-useful'
    : (syncState === 'conflict' || syncState === 'sync-failed' || syncState === 'auth-required'
      ? 'status-archived'
      : 'status-to-explore');
  const syncBadgeText = syncState === 'synced'
    ? 'Auto-sync active · Synced'
    : syncState === 'conflict'
      ? 'Sync Conflict · Action Required'
      : syncState === 'auth-required'
        ? 'Authentication Required'
        : syncState === 'pending-changes'
          ? 'Pending Changes · Queued'
          : syncState === 'syncing'
            ? 'Syncing...'
            : (repo ? (cloud.initialized ? 'Auto-sync ready' : 'Repo connected · Not initialised') : 'Signed in · Select repo');

  const repoOptionsHtml = (gh.repos || []).map((r) => `
    <option value="${escapeHtml(r.fullName)}" ${repo?.fullName === r.fullName ? 'selected' : ''}>
      ${escapeHtml(r.fullName)} ${r.permissions?.read && r.permissions?.write ? '(R/W)' : '(missing write)'}
    </option>
  `).join('');

  return `
    <div class="settings-card full">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
        <h3 style="display:flex;align-items:center;gap:8px;">${icon('github', 16)} GitHub Connection &amp; Automatic Cloud Sync (Stage 3C.2)</h3>
        <span class="status-badge ${syncBadgeClass}"><span class="status-dot"></span>${escapeHtml(syncBadgeText)}</span>
      </div>

      <div class="meta-table">
        <div class="meta-pair"><span class="meta-key">Authenticated Account</span><span class="meta-val">@${escapeHtml(gh.user?.login || '')}</span></div>
        <div class="meta-pair"><span class="meta-key">Selected Repository</span><span class="meta-val">${repo ? (isValidUrl(repo.htmlUrl) ? `<a href="${escapeHtml(repo.htmlUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--accent);">${escapeHtml(repo.fullName)}</a>` : escapeHtml(repo.fullName)) : 'None selected'}</span></div>
        <div class="meta-pair"><span class="meta-key">Visibility &amp; Permissions</span><span class="meta-val">${repo ? `${repo.private ? 'Private ✓' : 'Public'} · ${repo.permissions?.read && repo.permissions?.write ? 'R/W verified ✓' : 'Insufficient'}` : '—'}</span></div>
        <div class="meta-pair"><span class="meta-key">Cloud Library Status</span><span class="meta-val">${repo ? (cloud.initialized ? `Initialised (${cloud.resourceCount ?? 0} resources)` : 'Not initialised yet') : '—'}</span></div>
        <div class="meta-pair"><span class="meta-key">Remote Revision / SHA</span><span class="meta-val">${cloud.initialized ? `rev ${escapeHtml(String(cloud.remoteRevision ?? '—'))} · ${escapeHtml(shortSha)}` : '—'}</span></div>
        <div class="meta-pair"><span class="meta-key">Last Successful Sync</span><span class="meta-val">${escapeHtml(sm.lastSuccessfulSyncAt ? formatDateTime(sm.lastSuccessfulSyncAt) : 'Never')}</span></div>
        <div class="meta-pair"><span class="meta-key">Pending Local Changes</span><span class="meta-val">${sm.pendingSync ? 'Yes (queued in IndexedDB)' : 'No'}</span></div>
        <div class="meta-pair"><span class="meta-key">Local Revision &amp; Device</span><span class="meta-val">rev ${escapeHtml(String(st.revision ?? 0))} · ${escapeHtml(st.backend || 'indexedDB')}${sm.deviceId ? ` · ${escapeHtml(String(sm.deviceId).slice(0, 12))}` : ''}</span></div>
      </div>

      ${errorBanner}
      ${sm.conflict ? `
        <div class="alert-box danger" style="align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;">
          <span><strong>Sync conflict detected:</strong> ${escapeHtml(sm.conflict.summary || 'Local and cloud libraries diverged.')} Resolve before automatic sync can resume.</span>
          <button type="button" class="btn btn-primary btn-sm" data-action="open-sync-conflict">Resolve Conflict</button>
        </div>
      ` : ''}
      ${(sm.lastError || cloud.lastError) && !sm.conflict ? `<div class="alert-box warning"><span>${escapeHtml(sm.lastError || cloud.lastError)}</span></div>` : ''}
      ${isOffline ? `<div class="alert-box warning"><span>You are offline. Local edits are safely queued in IndexedDB and will sync automatically when connectivity returns.</span></div>` : ''}

      ${showRepoPicker ? `
        <div class="form-divider" style="margin-top:4px;">
          <div class="form-divider-label">Choose or Create a Private Repository</div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px;">
            <select class="select-compact select-xs" id="github-repo-select" style="flex:1;min-width:220px;" ${gh.loadingRepos ? 'disabled' : ''}>
              <option value="">${gh.loadingRepos ? 'Loading private repositories...' : ((gh.repos || []).length ? 'Select an existing private repository...' : 'No accessible private repositories found')}</option>
              ${repoOptionsHtml}
            </select>
            <button type="button" class="btn btn-primary btn-sm" data-action="github-select-repo" ${gh.loadingRepos ? 'disabled' : ''}>Verify &amp; Connect</button>
            <button type="button" class="btn btn-sm" data-action="github-load-repos" ${gh.loadingRepos ? 'disabled' : ''}>${icon('refresh', 12)} Reload</button>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
            <button type="button" class="btn btn-sm" data-action="github-confirm-create-repo">${icon('plus', 12)} Create Private "Digital-Arsenal-Data"</button>
            ${repo && gh.changingRepo ? `<button type="button" class="btn btn-ghost btn-sm" data-action="github-cancel-change-repo">Cancel</button>` : ''}
          </div>
        </div>
      ` : ''}

      <div class="settings-actions">
        ${repo && !gh.changingRepo ? `
          ${!cloud.initialized
            ? `<button type="button" class="btn btn-primary btn-sm" data-action="cloud-init-request" ${state.cloudBusy || isOffline ? 'disabled' : ''}>${icon('upload', 13)} Initialise Cloud Library</button>`
            : `
              <button type="button" class="btn btn-primary btn-sm" data-action="sync-now" ${state.cloudBusy || isOffline ? 'disabled' : ''}>${icon('refresh', 12)} Sync Now</button>
              <button type="button" class="btn btn-sm" data-action="cloud-upload-request" ${state.cloudBusy || isOffline ? 'disabled' : ''}>${icon('upload', 13)} Upload to Cloud</button>
              <button type="button" class="btn btn-sm" data-action="cloud-download-request" ${state.cloudBusy || isOffline ? 'disabled' : ''}>${icon('download', 13)} Download from Cloud</button>
            `}
          <button type="button" class="btn btn-sm" data-action="cloud-refresh-status" ${state.cloudBusy || isOffline ? 'disabled' : ''}>${icon('refresh', 12)} Refresh Status</button>
          <button type="button" class="btn btn-sm" data-action="github-change-repo">Change Repository</button>
        ` : ''}
        ${state.recoverySnapshot ? `<button type="button" class="btn btn-sm" data-action="restore-recovery-snapshot">${icon('restore', 12)} Restore Pre-Sync Backup</button>` : ''}
        <button type="button" class="btn btn-danger btn-sm" data-action="github-disconnect">Disconnect GitHub</button>
      </div>
    </div>
  `;
}

export function renderCloudDownloadPreviewModal(state, modal) {
  const doc = modal.document;
  const shortSha = modal.remoteSha ? String(modal.remoteSha).slice(0, 7) : '—';
  const localCount = state.resources.length;
  return `
    <div class="modal-overlay" data-action="modal-backdrop">
      <div class="modal-dialog md">
        <div class="modal-header">
          <h2 class="modal-title">Cloud Library Download Preview</h2>
          <button type="button" class="icon-btn" data-action="close-modal" aria-label="Close modal">${icon('close', 16)}</button>
        </div>
        <div class="modal-body">
          <div class="meta-table">
            <div class="meta-pair"><span class="meta-key">Repository</span><span class="meta-val">${escapeHtml(modal.repo)}</span></div>
            <div class="meta-pair"><span class="meta-key">Schema Version</span><span class="meta-val">v${escapeHtml(String(doc.schemaVersion ?? 1))}</span></div>
            <div class="meta-pair"><span class="meta-key">Remote Revision / SHA</span><span class="meta-val">rev ${escapeHtml(String(doc.revision ?? 1))} · ${escapeHtml(shortSha)}</span></div>
            <div class="meta-pair"><span class="meta-key">Last Updated</span><span class="meta-val">${escapeHtml(formatDateTime(doc.updatedAt))}</span></div>
            <div class="meta-pair"><span class="meta-key">Resources</span><span class="meta-val" style="color:var(--accent)">${doc.resources.length}</span></div>
            <div class="meta-pair"><span class="meta-key">Collections</span><span class="meta-val">${(doc.collections || []).length}</span></div>
            <div class="meta-pair"><span class="meta-key">Tags</span><span class="meta-val">${(doc.tags || []).length}</span></div>
          </div>

          <div class="alert-box warning">
            <span>
              <strong>Confirm local replacement:</strong> Applying this cloud library will replace your current local library (${localCount} resources).
              A verified local recovery snapshot of your current library will be saved automatically before replacement.
            </span>
          </div>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-sm" data-action="close-modal">Cancel</button>
          <button type="button" class="btn btn-primary btn-sm" data-action="cloud-download-apply">Replace Local Library</button>
        </div>
      </div>
    </div>
  `;
}

export function renderSyncConflictModal(state, modal) {
  const conflict = modal.conflict || state.syncMeta?.conflict || {};
  const items = conflict.conflicts || [];
  const resolutions = modal.resolutions || {};
  const shortSha = conflict.remoteSha ? String(conflict.remoteSha).slice(0, 7) : '—';

  const itemsHtml = items.length ? items.map((item) => {
    const choice = resolutions[item.key] || 'local';
    const isResource = item.kind === 'resource' || item.kind === 'resource-deleted-remote' || item.kind === 'resource-deleted-local';
    const hasNotesDiff = isResource && ((item.local?.personalNotes || '') !== (item.remote?.personalNotes || ''));
    return `
      <div class="settings-card" style="margin-bottom:10px;padding:12px;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:6px;">
          <strong>${escapeHtml(item.name || item.id)}</strong>
          <span class="tag-chip">${escapeHtml(item.kind)}</span>
        </div>
        <p style="font-size:12px;color:var(--text-secondary);margin-bottom:8px;">${escapeHtml(item.reason || 'Concurrent modification')}</p>
        ${isResource ? `
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px;font-size:12px;">
            <div style="padding:8px;background:var(--bg-main);border:1px solid var(--border);border-radius:4px;">
              <div style="color:var(--accent);font-weight:600;margin-bottom:4px;">Local Version</div>
              <div>Status: <code>${escapeHtml(item.local?.status || 'removed')}</code></div>
              ${item.local ? `<div>Notes: ${escapeHtml((item.local.personalNotes || '(none)').slice(0, 140))}</div>` : ''}
            </div>
            <div style="padding:8px;background:var(--bg-main);border:1px solid var(--border);border-radius:4px;">
              <div style="color:var(--text-primary);font-weight:600;margin-bottom:4px;">Cloud Version</div>
              <div>Status: <code>${escapeHtml(item.remote?.status || 'removed')}</code></div>
              ${item.remote ? `<div>Notes: ${escapeHtml((item.remote.personalNotes || '(none)').slice(0, 140))}</div>` : ''}
            </div>
          </div>
        ` : ''}
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
          <label style="font-size:12px;display:flex;align-items:center;gap:4px;cursor:pointer;">
            <input type="radio" name="conflict-${escapeHtml(item.key)}" value="local" data-conflict-key="${escapeHtml(item.key)}" ${choice === 'local' ? 'checked' : ''} />
            Keep Local
          </label>
          <label style="font-size:12px;display:flex;align-items:center;gap:4px;cursor:pointer;">
            <input type="radio" name="conflict-${escapeHtml(item.key)}" value="cloud" data-conflict-key="${escapeHtml(item.key)}" ${choice === 'cloud' ? 'checked' : ''} />
            Keep Cloud
          </label>
          ${hasNotesDiff ? `
            <label style="font-size:12px;display:flex;align-items:center;gap:4px;cursor:pointer;">
              <input type="radio" name="conflict-${escapeHtml(item.key)}" value="both-notes" data-conflict-key="${escapeHtml(item.key)}" ${choice === 'both-notes' ? 'checked' : ''} />
              Merge Both Notes
            </label>
          ` : ''}
        </div>
      </div>
    `;
  }).join('') : `<p style="font-size:13px;color:var(--text-secondary);">Remote SHA (${escapeHtml(shortSha)}) changed concurrently. Choose how to reconcile local and cloud libraries.</p>`;

  return `
    <div class="modal-overlay" data-action="modal-backdrop">
      <div class="modal-dialog lg">
        <div class="modal-header">
          <h2 class="modal-title">Resolve Synchronisation Conflict</h2>
          <button type="button" class="icon-btn" data-action="close-modal" aria-label="Close modal">${icon('close', 16)}</button>
        </div>
        <div class="modal-body">
          <div class="alert-box danger" style="margin-bottom:12px;">
            <span>
              <strong>Conflict detected:</strong> ${escapeHtml(conflict.summary || 'Both this device and the cloud repository changed independently.')}
              Non-conflicting additions are preserved automatically. No data is overwritten without your choice.
            </span>
          </div>
          <div class="meta-table" style="margin-bottom:12px;">
            <div class="meta-pair"><span class="meta-key">Remote Revision / SHA</span><span class="meta-val">rev ${escapeHtml(String(conflict.remoteRevision ?? '—'))} · ${escapeHtml(shortSha)}</span></div>
            <div class="meta-pair"><span class="meta-key">Local Revision</span><span class="meta-val">rev ${escapeHtml(String(state.storageStatus?.revision ?? 0))}</span></div>
            <div class="meta-pair"><span class="meta-key">Conflicting Items</span><span class="meta-val">${items.length}</span></div>
          </div>
          ${itemsHtml}
        </div>
        <div class="modal-footer" style="justify-content:space-between;flex-wrap:wrap;gap:8px;">
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn-sm" data-action="conflict-keep-cloud">Keep Cloud Version</button>
            <button type="button" class="btn btn-sm" data-action="conflict-keep-local">Keep Local Version</button>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn-sm" data-action="close-modal">Cancel</button>
            ${items.length ? `<button type="button" class="btn btn-primary btn-sm" data-action="conflict-apply-manual">Apply Manual Resolutions</button>` : ''}
          </div>
        </div>
      </div>
    </div>
  `;
}
