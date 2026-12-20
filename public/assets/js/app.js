/* Digital Arsenal — Main Application Controller (ES Module) */

import {
  normalizeResource,
  archiveResource,
  restoreResource,
  transitionResourceStatus,
  parseGitHubUrl,
  extractDomain,
  isValidUrl,
  toStringArray,
  slugify,
  generateId,
  findDuplicateResource,
  escapeHtml
} from './resources.js';
import {
  enforceLibraryIntegrity,
  loadPrefs,
  savePrefs,
  downloadImportErrorReport
} from './storage.js';
import {
  createStorageManager,
  SYNC_STATES
} from './storage-manager.js';
import { createSyncEngine } from './sync-engine.js';
import {
  filterAndSortResources,
  computeLibraryStats,
  pickRandomResource
} from './filters.js';
import {
  renderSidebar,
  renderTopbar,
  renderDashboard,
  renderLibraryView,
  renderBulkCaptureView,
  renderDiscoveryView,
  renderDetailView,
  renderSettingsView,
  renderModal,
  renderStatusBanner
} from './ui.js';
import {
  parseBulkUrlInput,
  identifyUrl,
  suggestCollectionsAndTags
} from './url-utils.js';
import {
  fetchGitHubMetadata,
  fetchWebsiteMetadata,
  runWithConcurrency
} from './metadata.js';
import {
  checkBackendCapabilities,
  analyzeResourceIntelligence,
  normalizeIntelligence
} from './intelligence.js';
import { icon } from './icons.js';

const VALID_VIEWS = new Set(['dashboard', 'library', 'bulk-capture', 'recent', 'inbox', 'discover', 'settings']);
const storageManager = createStorageManager();
let syncEngine = null;

const state = {
  // Persisted domain data
  resources: [],
  collections: [],
  tags: [],
  settings: {},
  extraFields: {},
  lastSavedAt: null,

  // Navigation & filters (Library-first default homepage)
  view: 'library',
  previousView: 'library',
  activeResourceId: null,
  discoverySpotlightId: null,
  searchQuery: '',
  filterType: '',
  filterStatus: '',
  filterCollection: '',
  filterTags: [],
  filterLanguage: '',
  sortBy: 'recently-added',

  // UI & storage health state
  prefs: loadPrefs(),
  mobileSidebarOpen: false,
  modal: null,
  pendingConfirm: null,
  storageError: null,
  recoveryMessage: null,
  storageStatus: {
    backend: 'indexedDB',
    online: typeof navigator !== 'undefined' ? navigator.onLine : true,
    syncState: (typeof navigator !== 'undefined' && !navigator.onLine) ? SYNC_STATES.OFFLINE : SYNC_STATES.LOCAL_ONLY,
    cloudConnected: false,
    revision: 0,
    pendingSaves: 0,
    lastSavedAt: null,
    lastError: null,
    bytes: 0,
    kb: '0.0',
    migration: { status: 'none', migratedAt: null, legacyPreserved: false, message: null }
  },
  isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
  swStatus: 'checking...',
  installPromptEvent: null,

  // Stage 3B / 3C.1 / 3C.2: GitHub session & cloud sync display state (NEVER stores tokens!)
  syncMeta: storageManager.getSyncMeta(),
  githubAuth: {
    backendOnline: false,
    configured: false,
    authenticated: false,
    user: null,
    selectedRepo: null,
    repos: [],
    loadingRepos: false,
    changingRepo: false,
    error: null
  },
  cloudMeta: null,
  cloudBusy: false,
  recoverySnapshot: null,

  // Stage 2: Backend capabilities, Bulk Capture & Detail Intelligence state
  backendCaps: {
    backendAvailable: false,
    websiteFetchAvailable: false,
    githubProxyAvailable: false,
    aiConfigured: false,
    aiProvider: null,
    aiModel: null
  },
  bulk: {
    rawInput: '',
    commonNote: '',
    hasRun: false,
    isAnalyzing: false,
    progress: { completed: 0, total: 0 },
    items: [],
    invalidItems: [],
    truncatedItems: [],
    expandedIds: []
  },
  detailExplainMode: 'simple',
  detailCompareId: '',
  explainingResourceId: null
};

let bulkAbortController = null;

const els = {
  shell: null,
  sidebar: null,
  backdrop: null,
  topbar: null,
  content: null,
  modalRoot: null,
  toastRoot: null
};

/* ==================== INITIALIZATION ==================== */
async function init() {
  els.shell = document.getElementById('app-shell');
  els.sidebar = document.getElementById('sidebar');
  els.backdrop = document.getElementById('sidebar-backdrop');
  els.topbar = document.getElementById('topbar');
  els.content = document.getElementById('content-area');
  els.modalRoot = document.getElementById('modal-root');
  els.toastRoot = document.getElementById('toast-container');

  try {
    const loaded = await storageManager.load();
    state.resources = loaded.resources;
    state.collections = loaded.collections;
    state.tags = loaded.tags;
    state.settings = loaded.settings || {};
    state.extraFields = loaded.extraFields || {};
    state.lastSavedAt = loaded.lastSavedAt;
    state.storageStatus = await storageManager.getStatus();
    state.syncMeta = storageManager.getSyncMeta();
    state.recoverySnapshot = await storageManager.getRecoverySnapshot();
    state.discoverySpotlightId = state.resources[0]?.id || null;
    if (loaded.recoveredFromCorruption && loaded.corruptionMessage) {
      state.recoveryMessage = loaded.corruptionMessage;
    } else if (loaded.migration?.status === 'failed' && loaded.migration?.message) {
      state.recoveryMessage = loaded.migration.message;
    }
  } catch (err) {
    console.error('Digital Arsenal failed to initialize:', err);
    showBootstrapError(err);
    return;
  }

  syncEngine = createSyncEngine({
    storageManager,
    getCurrentState: () => state,
    checkAuthFn: async () => {
      try {
        const resp = await fetch('/auth/session', { credentials: 'same-origin', cache: 'no-store' });
        if (!resp.ok) return { authenticated: false, configured: false };
        return await resp.json();
      } catch {
        return { authenticated: false, configured: false };
      }
    },
    onRemoteApplied: async (nextState, info = {}) => {
      state.resources = nextState.resources;
      state.collections = nextState.collections;
      state.tags = nextState.tags;
      state.settings = nextState.settings || {};
      state.extraFields = nextState.extraFields || {};
      state.storageStatus = await storageManager.getStatus();
      state.syncMeta = storageManager.getSyncMeta();
      state.cloudMeta = storageManager.getCloudMeta();
      state.recoverySnapshot = await storageManager.getRecoverySnapshot();
      renderAll();
      if (info.autoMerged) {
        showToast('Cloud & local additions auto-merged cleanly', 'success');
      } else if (info.resolved) {
        showToast('Sync conflict resolved and library synchronised', 'success');
      } else {
        showToast('Library updated automatically from cloud', 'info');
      }
    },
    onStatusChange: (status, meta) => {
      state.storageStatus = status;
      state.syncMeta = meta;
      state.cloudMeta = storageManager.getCloudMeta();
      if (els.sidebar) {
        const stats = computeLibraryStats(state.resources);
        els.sidebar.innerHTML = renderSidebar(state, stats);
      }
      if (state.view === 'settings') renderMainContent();
    }
  });
  syncEngine.start();

  applyHashRoute();
  bindEvents();
  renderAll({ pushHistory: false });
  registerServiceWorker();
  // Probe optional Stage 2/3B backend capabilities asynchronously without blocking initial load
  refreshBackendCapabilities(false);
  refreshGitHubSession(false);
}

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || (window.location.protocol !== 'https:' && window.location.protocol !== 'http:')) {
    state.swStatus = 'unavailable (requires http/https)';
    return;
  }
  try {
    const reg = await navigator.serviceWorker.register('./sw.js', { scope: './' });
    state.swStatus = reg.active ? 'active (app shell cached)' : 'registered (caching shell...)';
    reg.addEventListener('updatefound', () => {
      const installing = reg.installing;
      installing?.addEventListener('statechange', () => {
        if (installing.state === 'activated') {
          state.swStatus = 'active (app shell cached)';
          if (state.view === 'settings') renderMainContent();
        }
      });
    });
    if (state.view === 'settings') renderMainContent();
  } catch (err) {
    console.warn('Digital Arsenal: Service Worker registration failed:', err);
    state.swStatus = `registration failed (${err.message})`;
  }
}

async function refreshBackendCapabilities(notify = true) {
  state.backendCaps = await checkBackendCapabilities();
  state.githubAuth.backendOnline = state.backendCaps.backendAvailable;
  if (state.view === 'bulk-capture' || state.view === 'settings') renderMainContent();
  if (notify) {
    const msg = state.backendCaps.backendAvailable
      ? `Backend online · AI: ${state.backendCaps.aiConfigured ? state.backendCaps.aiProvider : 'not configured'}`
      : 'No backend detected — running in static mode (GitHub API ready, website fetch & AI unavailable).';
    showToast(msg, state.backendCaps.backendAvailable ? 'success' : 'info');
  }
}

/* ==================== STAGE 3B: GITHUB APP SESSION & PRIVATE REPO ACTIONS ==================== */
async function refreshGitHubSession(notify = false) {
  try {
    const resp = await fetch('/auth/session', { credentials: 'same-origin', cache: 'no-store' });
    if (!resp.ok) {
      state.githubAuth.backendOnline = false;
      state.githubAuth.configured = false;
      state.githubAuth.authenticated = false;
      if (state.view === 'settings') renderMainContent();
      return;
    }
    const data = await resp.json();
    state.githubAuth.backendOnline = true;
    state.githubAuth.configured = Boolean(data.configured);
    state.githubAuth.configReason = data.configReason || null;
    state.githubAuth.configErrors = Array.isArray(data.configErrors) ? data.configErrors : [];
    state.githubAuth.authenticated = Boolean(data.authenticated);
    state.githubAuth.user = data.user || null;
    state.githubAuth.selectedRepo = data.selectedRepo || null;
    if (data.authenticated) {
      state.githubAuth.error = null;
      if (!data.selectedRepo) {
        await storageManager.writeSyncMeta({ cloudConnected: false });
        state.syncMeta = storageManager.getSyncMeta();
        await loadGitHubPrivateRepos();
      } else {
        await storageManager.writeSyncMeta({ cloudConnected: true });
        state.syncMeta = storageManager.getSyncMeta();
        syncEngine?.notifyAuthRestored();
        await refreshCloudStatus(false);
        // Trigger automatic startup sync cycle (checks remote changes & flushes pending queue)
        syncEngine?.syncNow({ reason: 'startup' }).catch(() => {});
      }
    } else {
      await storageManager.writeSyncMeta({ cloudConnected: false });
      state.syncMeta = storageManager.getSyncMeta();
    }
    if (state.view === 'settings') renderMainContent();
    if (notify) {
      showToast(data.authenticated ? `Connected as @${data.user?.login}` : 'Not connected to GitHub', 'info');
    }
  } catch {
    state.githubAuth.backendOnline = false;
    state.githubAuth.authenticated = false;
    if (state.view === 'settings') renderMainContent();
  }
}

async function loadGitHubPrivateRepos() {
  state.githubAuth.loadingRepos = true;
  state.githubAuth.error = null;
  if (state.view === 'settings') renderMainContent();
  try {
    const resp = await fetch('/api/github/repos', { credentials: 'same-origin', cache: 'no-store' });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      state.githubAuth.error = data.error || `Could not list repositories (HTTP ${resp.status}).`;
      if (resp.status === 401) {
        state.githubAuth.authenticated = false;
        state.githubAuth.user = null;
        state.githubAuth.selectedRepo = null;
      }
      return;
    }
    state.githubAuth.repos = Array.isArray(data.repos) ? data.repos : [];
  } catch (err) {
    state.githubAuth.error = `Network error loading private repositories: ${err.message}`;
  } finally {
    state.githubAuth.loadingRepos = false;
    if (state.view === 'settings') renderMainContent();
  }
}

async function selectGitHubRepo() {
  const select = document.getElementById('github-repo-select');
  const fullName = select?.value || '';
  if (!fullName) {
    showToast('Select a private repository first.', 'info');
    return;
  }
  state.githubAuth.error = null;
  const resp = await fetch('/api/github/repos/select', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fullName })
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    state.githubAuth.error = data.error || `Repository verification failed (HTTP ${resp.status}).`;
    renderMainContent();
    return;
  }
  state.githubAuth.selectedRepo = data.selectedRepo;
  state.githubAuth.changingRepo = false;
  await refreshCloudStatus(false);
  renderMainContent();
  showToast(`Verified private repository "${data.selectedRepo.fullName}"`);
}

async function createDefaultGitHubRepo() {
  state.githubAuth.error = null;
  const resp = await fetch('/api/github/repos/create', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Digital-Arsenal-Data', confirm: true })
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    state.githubAuth.error = data.error || `Could not create repository (HTTP ${resp.status}).`;
    renderMainContent();
    return;
  }
  state.githubAuth.selectedRepo = data.selectedRepo;
  state.githubAuth.changingRepo = false;
  await refreshCloudStatus(false);
  renderMainContent();
  showToast(`Created private repository "${data.selectedRepo.fullName}"`);
}

async function disconnectGitHub() {
  try {
    await fetch('/api/github/repos/disconnect', { method: 'POST', credentials: 'same-origin' });
  } catch { /* ignore */ }
  try {
    await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' });
  } catch { /* ignore */ }
  state.githubAuth.authenticated = false;
  state.githubAuth.user = null;
  state.githubAuth.selectedRepo = null;
  state.githubAuth.repos = [];
  state.githubAuth.changingRepo = false;
  state.githubAuth.error = null;
  state.cloudMeta = null;
  renderAll();
  showToast('Disconnected from GitHub — local library remains intact.', 'info');
}

/* ==================== STAGE 3C.1: CLOUD STORAGE OPERATIONS ==================== */
async function refreshCloudStatus(notify = false) {
  if (!state.githubAuth.authenticated || !state.githubAuth.selectedRepo) return;
  state.cloudBusy = true;
  if (state.view === 'settings') renderMainContent();
  const res = await storageManager.cloudStatus();
  state.cloudBusy = false;
  state.cloudMeta = storageManager.getCloudMeta();
  if (state.view === 'settings') renderMainContent();
  if (notify) {
    if (res.ok) {
      showToast(res.initialized ? `Cloud library ready (rev ${res.remoteRevision})` : 'Cloud repository is empty — ready to initialise.', 'info');
    } else {
      showToast(res.error || 'Could not check cloud status.', 'error');
    }
  }
}

async function performCloudInitialize() {
  state.cloudBusy = true;
  renderMainContent();
  const res = await storageManager.initializeCloud(state, { confirm: true });
  state.cloudBusy = false;
  state.cloudMeta = storageManager.getCloudMeta();
  renderMainContent();
  if (res.ok) {
    showToast(`Initialised cloud library & verified SHA (${String(res.remoteSha).slice(0, 7)})`);
  } else {
    showToast(res.error || 'Cloud initialisation failed.', 'error');
  }
}

async function performCloudUpload() {
  state.cloudBusy = true;
  renderMainContent();
  const res = await storageManager.uploadCloud(state);
  state.cloudBusy = false;
  state.cloudMeta = storageManager.getCloudMeta();
  renderMainContent();
  if (res.ok) {
    showToast(`Uploaded & verified in cloud (rev ${res.remoteRevision}, SHA ${String(res.remoteSha).slice(0, 7)})`);
  } else if (res.code === 'SHA_CONFLICT') {
    openConfirm(
      'Remote Cloud Conflict Detected',
      `${res.error} Digital Arsenal never overwrites newer remote changes blindly. Download the cloud preview first to inspect it.`,
      'Download Cloud Preview',
      async () => { await startCloudDownloadPreview(); },
      false
    );
  } else {
    showToast(res.error || 'Cloud upload failed.', 'error');
  }
}

async function startCloudDownloadPreview() {
  state.cloudBusy = true;
  renderMainContent();
  const res = await storageManager.downloadCloud();
  state.cloudBusy = false;
  state.cloudMeta = storageManager.getCloudMeta();
  if (!res.ok) {
    renderMainContent();
    showToast(res.error || 'Could not download cloud library.', 'error');
    return;
  }
  state.modal = {
    type: 'cloud-download-preview',
    repo: res.repo,
    remoteSha: res.remoteSha,
    document: res.document
  };
  renderModalLayer();
}

async function applyCloudDownloadConfirm() {
  const modal = state.modal;
  if (!modal || modal.type !== 'cloud-download-preview') return;
  const res = await storageManager.applyCloudDownload(modal.document, state, { confirm: true });
  state.modal = null;
  if (!res.ok) {
    renderAll();
    showToast(res.error || 'Failed to apply cloud library.', 'error');
    return;
  }
  state.resources = res.state.resources;
  state.collections = res.state.collections;
  state.tags = res.state.tags;
  state.settings = res.state.settings || {};
  state.extraFields = res.state.extraFields || {};
  state.lastSavedAt = res.saved?.lastSavedAt || state.lastSavedAt;
  state.storageStatus = await storageManager.getStatus();
  state.recoverySnapshot = await storageManager.getRecoverySnapshot();
  state.activeResourceId = null;
  renderAll();
  showToast(`Downloaded cloud library (${state.resources.length} resources). Pre-download local backup saved.`);
}

function showBootstrapError(err) {
  const isFileProtocol = window.location.protocol === 'file:';
  document.getElementById('app-shell').innerHTML = `
    <div class="loading-screen" style="width:100%;">
      <div class="error-banner">
        <h2 style="margin-bottom:8px;font-size:16px;">Unable to load initial data</h2>
        <p style="color:var(--text-secondary);font-size:13px;margin-bottom:10px;">
          ${isFileProtocol
            ? 'Browsers block <code>fetch()</code> requests to <code>./data/*.json</code> when opening HTML directly via <code>file://</code>. Start a local static server instead:'
            : escapeHtml(err.message || 'Unknown error while reading ./data/*.json')}
        </p>
        <p style="font-size:12px;"><code>python -m http.server 8000</code> and open <code>http://localhost:8000</code></p>
      </div>
    </div>
  `;
}

/* ==================== PERSISTENCE & ROUTING ==================== */
async function persist() {
  try {
    const res = await storageManager.save(state);
    state.lastSavedAt = res.lastSavedAt || state.lastSavedAt;
    state.storageStatus = await storageManager.getStatus();
    state.storageError = null;
    return { ok: true, lastSavedAt: state.lastSavedAt, skippedStale: Boolean(res.skippedStale) };
  } catch (err) {
    console.error('Failed to persist library:', err);
    const reason = err?.message || 'Storage quota exceeded or write blocked.';
    state.storageError = reason;
    state.storageStatus = await storageManager.getStatus();
    showToast('Save failed — changes are only in memory. Export a JSON backup.', 'error');
    return { ok: false, error: err };
  }
}

async function exportJsonBackup() {
  const payload = await storageManager.export(state);
  const dateStr = new Date().toISOString().slice(0, 10);
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `digital-arsenal-backup-${dateStr}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function updateHash({ push = true } = {}) {
  let hash = `#/${state.view}`;
  if (state.activeResourceId) {
    hash = `#/resource/${encodeURIComponent(state.activeResourceId)}`;
  } else if (state.view === 'library' && state.filterCollection) {
    hash = `#/collection/${encodeURIComponent(state.filterCollection)}`;
  }
  if (window.location.hash !== hash) {
    if (push) {
      window.history.pushState(null, '', hash);
    } else {
      window.history.replaceState(null, '', hash);
    }
  }
}

function applyHashRoute() {
  const fullHash = window.location.hash.replace(/^#\/?/, '').trim();
  if (!fullHash) {
    state.view = 'library';
    state.activeResourceId = null;
    return;
  }

  const [rawPath, queryStr] = fullHash.split('?');
  const raw = rawPath.trim();
  if (queryStr) {
    const params = new URLSearchParams(queryStr);
    if (params.get('github_connected') === '1') {
      window.setTimeout(() => showToast('Signed in with GitHub — select a private repository below.'), 50);
    } else if (params.get('github_error')) {
      const code = params.get('github_error');
      const map = {
        denied: 'GitHub authorization was denied.',
        invalid_state: 'Invalid or expired authorization state. Please try again.',
        token_exchange_failed: 'GitHub code exchange failed on the server.',
        not_configured: 'GitHub App credentials are not configured on the server.'
      };
      state.githubAuth.error = map[code] || `GitHub connection error (${code}).`;
      window.setTimeout(() => showToast(state.githubAuth.error, 'error'), 50);
    }
    window.history.replaceState(null, '', `#/${raw}`);
  }

  if (raw.startsWith('resource/')) {
    const id = decodeURIComponent(raw.slice('resource/'.length));
    if (state.resources.some((r) => r.id === id)) {
      state.activeResourceId = id;
      state.view = 'library';
      touchResourceViewed(id, false);
    }
    return;
  }

  if (raw.startsWith('collection/')) {
    const id = decodeURIComponent(raw.slice('collection/'.length));
    if (state.collections.some((c) => c.id === id)) {
      state.view = 'library';
      state.filterCollection = id;
      state.activeResourceId = null;
    }
    return;
  }

  if (VALID_VIEWS.has(raw)) {
    state.view = raw;
    state.activeResourceId = null;
    if (raw === 'library') {
      state.filterCollection = '';
    }
  }
}

/* ==================== RENDERING ==================== */
function renderAll({ preserveSearchFocus = false, pushHistory = true } = {}) {
  const searchEl = document.getElementById('global-search-input');
  const hadFocus = preserveSearchFocus && searchEl && document.activeElement === searchEl;
  const selStart = hadFocus ? searchEl.selectionStart : null;
  const selEnd = hadFocus ? searchEl.selectionEnd : null;

  els.shell.classList.toggle('sidebar-collapsed', state.prefs.sidebarCollapsed);
  els.shell.classList.toggle('mobile-sidebar-open', state.mobileSidebarOpen);
  els.backdrop.classList.toggle('visible', state.mobileSidebarOpen);

  const stats = computeLibraryStats(state.resources, state.collections, state.tags);

  els.sidebar.innerHTML = renderSidebar(state, stats);
  els.topbar.innerHTML = renderTopbar(state);
  renderMainContent(stats);
  renderModalLayer();

  if (hadFocus) {
    const nextSearch = document.getElementById('global-search-input');
    if (nextSearch) {
      nextSearch.focus();
      try {
        nextSearch.setSelectionRange(selStart, selEnd);
      } catch {
        // Ignore selection errors
      }
    }
  }

  updateHash({ push: pushHistory });
}

function renderMainContent(precomputedStats = null) {
  const stats = precomputedStats || computeLibraryStats(state.resources, state.collections, state.tags);
  const banner = renderStatusBanner(state);

  if (state.activeResourceId) {
    const res = state.resources.find((r) => r.id === state.activeResourceId);
    els.content.innerHTML = banner + renderDetailView(state, res);
    return;
  }

  if (state.view === 'dashboard') {
    els.content.innerHTML = banner + renderDashboard(state, stats);
    return;
  }

  if (state.view === 'bulk-capture') {
    els.content.innerHTML = banner + renderBulkCaptureView(state);
    return;
  }

  if (state.view === 'discover') {
    els.content.innerHTML = banner + renderDiscoveryView(state);
    return;
  }

  if (state.view === 'settings') {
    els.content.innerHTML = banner + renderSettingsView(state, state.storageStatus);
    return;
  }

  const filtered = filterAndSortResources(state.resources, state);
  els.content.innerHTML = banner + renderLibraryView(state, filtered, stats);
}

function renderModalLayer() {
  els.modalRoot.innerHTML = renderModal(state);
}

/* ==================== TOASTS ==================== */
function showToast(message, type = 'success') {
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  const iconName = type === 'error' ? 'alert' : type === 'info' ? 'compass' : 'check';
  toast.innerHTML = `<span style="display:flex;color:${type === 'error' ? 'var(--danger)' : type === 'info' ? 'var(--status-to-explore)' : 'var(--accent)'}">${icon(iconName, 14)}</span><span>${escapeHtml(message)}</span>`;
  els.toastRoot.appendChild(toast);

  window.setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transition = 'opacity 180ms ease';
    window.setTimeout(() => toast.remove(), 200);
  }, 2600);
}

/* ==================== DOMAIN ACTIONS ==================== */
function navigate(view, { resetCollection = true } = {}) {
  if (!VALID_VIEWS.has(view)) return;
  state.previousView = state.activeResourceId ? state.previousView : state.view;
  state.view = view;
  state.activeResourceId = null;
  if (resetCollection) {
    state.filterCollection = '';
  }
  if (view === 'discover' && (!state.discoverySpotlightId || !state.resources.some((r) => r.id === state.discoverySpotlightId))) {
    state.discoverySpotlightId = pickRandomResource(state.resources)?.id || null;
  }
  state.mobileSidebarOpen = false;
  renderAll();
  window.scrollTo({ top: 0, behavior: 'auto' });
}

function touchResourceViewed(id, shouldPersist = true) {
  const res = state.resources.find((r) => r.id === id);
  if (!res) return;
  res.lastViewedAt = new Date().toISOString();
  if (shouldPersist) persist();
}

function openResource(id) {
  const res = state.resources.find((r) => r.id === id);
  if (!res) return;
  if (!state.activeResourceId) {
    state.previousView = state.view;
  }
  state.activeResourceId = id;
  state.detailCompareId = '';
  state.modal = null;
  state.mobileSidebarOpen = false;
  touchResourceViewed(id, true);
  renderAll();
  window.scrollTo({ top: 0, behavior: 'auto' });
}

/* ==================== STAGE 2: BULK CAPTURE & INTELLIGENCE ==================== */
async function analyzeSingleBulkEntry(identified, commonNote, signal) {
  let metadataResult = null;
  if (identified.type === 'github') {
    metadataResult = await fetchGitHubMetadata(identified.originalUrl, {
      proxyEndpoint: state.backendCaps.githubProxyAvailable ? '/api/metadata/github' : null,
      signal
    });
  } else {
    metadataResult = await fetchWebsiteMetadata(identified.originalUrl, {
      backendAvailable: state.backendCaps.websiteFetchAvailable,
      signal
    });
  }

  const aiResult = await analyzeResourceIntelligence({
    identified,
    metadataResult,
    userContext: commonNote,
    mode: 'standard',
    backendCapabilities: state.backendCaps,
    signal
  });

  const meta = metadataResult?.metadata || null;
  const resolvedName = meta?.name || identified.name;
  const resolvedDescription = aiResult.intelligence?.overview || meta?.description || '';
  const suggestions = suggestCollectionsAndTags(
    {
      name: resolvedName,
      owner: meta?.owner || identified.owner,
      domain: meta?.domain || identified.domain,
      url: identified.originalUrl,
      description: meta?.description || '',
      language: meta?.language || '',
      category: identified.category,
      topics: meta?.topics || [],
      technologies: aiResult.intelligence?.technologies || []
    },
    state.collections,
    state.tags
  );

  const candidate = {
    type: identified.type,
    name: resolvedName,
    owner: meta?.owner || identified.owner || '',
    url: identified.originalUrl
  };
  const duplicateOf = findDuplicateResource(state.resources, candidate);

  return {
    tempId: generateId('bulk'),
    originalUrl: identified.originalUrl,
    normalisedUrl: identified.normalisedUrl,
    domain: meta?.domain || identified.domain || '',
    type: identified.type,
    name: resolvedName,
    owner: meta?.owner || identified.owner || '',
    category: identified.category || '',
    description: meta?.description || resolvedDescription || '',
    language: meta?.language || '',
    stars: meta?.stars ?? null,
    forks: meta?.forks ?? null,
    topics: meta?.topics || [],
    defaultBranch: meta?.defaultBranch || '',
    license: meta?.license || '',
    repoCreatedAt: meta?.repoCreatedAt || null,
    repoUpdatedAt: meta?.repoUpdatedAt || null,
    parentRepoUrl: meta?.parentRepoUrl || identified.parentRepoUrl || null,
    repoBranch: meta?.repoBranch || identified.repoBranch || null,
    repoSubpath: meta?.repoSubpath || identified.repoSubpath || null,
    isSubpath: Boolean(identified.isSubpath),
    metadataSource: metadataResult?.source || 'URL Structure Only',
    metadataError: metadataResult?.error || null,
    whySaved: commonNote || '',
    personalNotes: '',
    collections: suggestions.collections,
    tags: suggestions.tags,
    intelligence: aiResult.intelligence,
    duplicateOf,
    selected: !duplicateOf,
    skipped: false
  };
}

async function runBulkCaptureAnalysis() {
  const textarea = document.getElementById('bulk-urls-input');
  const noteInput = document.getElementById('bulk-common-note');
  if (textarea) state.bulk.rawInput = textarea.value;
  if (noteInput) state.bulk.commonNote = noteInput.value.trim();

  const parsed = parseBulkUrlInput(state.bulk.rawInput, { maxBatch: 150 });
  state.bulk.invalidItems = parsed.invalidItems;
  state.bulk.truncatedItems = parsed.truncatedItems;
  state.bulk.hasRun = true;
  state.bulk.expandedIds = [];

  if (parsed.validItems.length === 0) {
    state.bulk.items = [];
    state.bulk.progress = { completed: 0, total: 0 };
    renderMainContent();
    showToast(parsed.invalidItems.length ? 'No valid HTTP/HTTPS URLs found — check rejected list.' : 'Paste at least one URL to analyse.', 'error');
    return;
  }

  // Deduplicate exact same canonical URL inside the submitted batch while preserving first occurrence
  const seenInBatch = new Map();
  const uniqueBatch = [];
  for (const item of parsed.validItems) {
    const key = item.canonicalRepoKey || item.normalisedUrl;
    if (seenInBatch.has(key)) {
      state.bulk.invalidItems.push({
        lineNumber: item.lineNumber,
        originalUrl: item.originalUrl,
        reason: `Duplicate of line ${seenInBatch.get(key)} in this batch.`
      });
      continue;
    }
    seenInBatch.set(key, item.lineNumber);
    uniqueBatch.push(item);
  }

  state.bulk.isAnalyzing = true;
  state.bulk.items = [];
  state.bulk.progress = { completed: 0, total: uniqueBatch.length };
  bulkAbortController = new AbortController();
  renderMainContent();

  await runWithConcurrency(
    uniqueBatch,
    (identified) => analyzeSingleBulkEntry(identified, state.bulk.commonNote, bulkAbortController.signal),
    {
      concurrency: 3,
      maxRetries: 1,
      signal: bulkAbortController.signal,
      onProgress: ({ completed, total, result }) => {
        state.bulk.progress = { completed, total };
        if (result && !result.cancelled && result.tempId) {
          state.bulk.items.push(result);
        }
        renderMainContent();
      }
    }
  );

  const wasCancelled = bulkAbortController.signal.aborted;
  state.bulk.isAnalyzing = false;
  bulkAbortController = null;
  renderAll();
  showToast(
    wasCancelled
      ? `Analysis cancelled (${state.bulk.items.length} items retained for review)`
      : `Analysed ${state.bulk.items.length} resource${state.bulk.items.length === 1 ? '' : 's'} — review before importing`,
    wasCancelled ? 'info' : 'success'
  );
}

async function retryBulkItem(tempId) {
  const idx = state.bulk.items.findIndex((i) => i.tempId === tempId);
  if (idx === -1) return;
  const oldItem = state.bulk.items[idx];
  const identified = identifyUrl(oldItem.originalUrl);
  if (!identified.valid) return;

  showToast(`Retrying analysis for "${oldItem.name}"...`, 'info');
  try {
    const updated = await analyzeSingleBulkEntry(identified, oldItem.whySaved || state.bulk.commonNote, null);
    updated.tempId = oldItem.tempId;
    updated.personalNotes = oldItem.personalNotes || '';
    updated.skipped = oldItem.skipped;
    updated.selected = !updated.duplicateOf && !updated.skipped;
    state.bulk.items[idx] = updated;
    renderMainContent();
    showToast(`Updated analysis for "${updated.name}"`);
  } catch (err) {
    showToast(`Retry failed: ${err.message}`, 'error');
  }
}

function importSelectedBulkItems() {
  return importSelectedBulkItemsAsync();
}

async function importSelectedBulkItemsAsync() {
  const chosen = state.bulk.items.filter((i) => i.selected && !i.skipped && !i.duplicateOf);
  if (!chosen.length) {
    showToast('Select at least one new resource to import.', 'info');
    return;
  }

  const now = new Date().toISOString();
  let importedCount = 0;

  for (const item of chosen) {
    // Re-check duplicates right before committing
    if (findDuplicateResource(state.resources, item)) continue;

    // Ensure suggested tags exist without duplicating
    (item.tags || []).forEach((tid) => {
      const slug = slugify(tid);
      if (slug && !state.tags.some((t) => t.id === slug)) {
        state.tags.push({ id: slug, name: slug });
      }
    });

    const created = normalizeResource({
      id: generateId('res'),
      type: item.type,
      name: item.name,
      owner: item.owner,
      url: item.originalUrl,
      originalUrl: item.originalUrl,
      normalisedUrl: item.normalisedUrl,
      domain: item.domain,
      category: item.category,
      description: item.description || item.intelligence?.overview || '',
      problemSolves: item.intelligence?.problemSolved || '',
      whySaved: item.whySaved || '',
      useCases: item.intelligence?.whenToUse || [],
      personalNotes: item.personalNotes || '',
      language: item.language || '',
      stars: item.stars,
      forks: item.forks,
      topics: item.topics || [],
      defaultBranch: item.defaultBranch || '',
      license: item.license || '',
      repoCreatedAt: item.repoCreatedAt || null,
      repoUpdatedAt: item.repoUpdatedAt || null,
      parentRepoUrl: item.parentRepoUrl || null,
      repoBranch: item.repoBranch || null,
      repoSubpath: item.repoSubpath || null,
      metadataSource: item.metadataSource || 'Bulk Capture',
      intelligence: item.intelligence || null,
      collections: item.collections || [],
      tags: item.tags || [],
      // Stage 2 requirement: Bulk-captured items ALWAYS enter Inbox
      status: 'inbox',
      createdAt: now,
      updatedAt: now,
      lastViewedAt: null,
      lastExploredAt: null,
      activity: [
        {
          type: 'created',
          message: `Imported via Bulk Capture into Inbox (${item.intelligence?.status || 'needs-review'})`,
          timestamp: now
        }
      ]
    });

    state.resources.unshift(created);
    importedCount++;
  }

  const saved = await persist();
  if (saved.ok) {
    // Remove imported items from review queue
    const importedUrls = new Set(chosen.map((c) => c.normalisedUrl));
    state.bulk.items = state.bulk.items.filter((i) => !importedUrls.has(i.normalisedUrl));
    state.view = 'inbox';
    state.activeResourceId = null;
    renderAll();
    showToast(`Imported ${importedCount} resource${importedCount === 1 ? '' : 's'} into Inbox`);
  } else {
    renderAll();
  }
}

async function explainExistingResource(resourceId) {
  const idx = state.resources.findIndex((r) => r.id === resourceId);
  if (idx === -1) return;
  const resource = state.resources[idx];
  const identified = identifyUrl(resource.url);
  if (!identified.valid) {
    showToast('This resource has no valid URL to fetch metadata from.', 'info');
    return;
  }

  state.explainingResourceId = resourceId;
  renderMainContent();

  try {
    const metadataResult = identified.type === 'github'
      ? await fetchGitHubMetadata(identified.originalUrl, {
          proxyEndpoint: state.backendCaps.githubProxyAvailable ? '/api/metadata/github' : null
        })
      : await fetchWebsiteMetadata(identified.originalUrl, {
          backendAvailable: state.backendCaps.websiteFetchAvailable
        });

    const aiResult = await analyzeResourceIntelligence({
      identified,
      metadataResult,
      userContext: resource.whySaved || '',
      mode: state.detailExplainMode || 'simple',
      backendCapabilities: state.backendCaps
    });

    const now = new Date().toISOString();
    const target = state.resources[idx];
    // STRICT: Never overwrite user personalNotes!
    target.intelligence = normalizeIntelligence(aiResult.intelligence);
    target.metadataSource = metadataResult?.source || target.metadataSource || 'Manual';
    target.updatedAt = now;
    target.activity = [
      ...(target.activity || []),
      {
        type: 'intelligence',
        message: aiResult.aiUsed
          ? `Generated Resource Intelligence (${state.detailExplainMode} mode)`
          : `Refreshed source metadata (${target.intelligence.status})`,
        timestamp: now
      }
    ];
    const saved = await persist();
    state.explainingResourceId = null;
    renderAll();
    if (saved.ok) {
      showToast(
        aiResult.aiUsed
          ? `Explained "${target.name}" (${state.detailExplainMode} mode)`
          : (aiResult.notice || 'Refreshed metadata — AI provider not configured.'),
        aiResult.aiUsed ? 'success' : 'info'
      );
    }
  } catch (err) {
    state.explainingResourceId = null;
    renderMainContent();
    showToast(`Analysis error: ${err.message}`, 'error');
  }
}

async function updateResourceStatus(id, newStatus) {
  const idx = state.resources.findIndex((r) => r.id === id);
  if (idx === -1) return;
  const result = transitionResourceStatus(state.resources[idx], newStatus);
  if (!result.changed) return;
  state.resources[idx] = result.resource;
  const saved = await persist();
  renderAll();
  if (saved.ok) {
    showToast(`Moved "${result.resource.name}" to ${newStatus.replace('-', ' ')}`);
  }
}

async function toggleArchiveResource(id) {
  const idx = state.resources.findIndex((r) => r.id === id);
  if (idx === -1) return;
  const current = state.resources[idx];
  const isArchived = current.status === 'archived';
  const result = isArchived ? restoreResource(current) : archiveResource(current);
  if (!result.changed) return;
  state.resources[idx] = result.resource;
  const saved = await persist();
  renderAll();
  if (saved.ok) {
    if (isArchived) {
      showToast(`Restored "${result.resource.name}" to ${result.restoredStatus.replace('-', ' ')}`);
    } else {
      showToast(`Archived "${result.resource.name}" (saved previous status: ${result.previousStatus.replace('-', ' ')})`);
    }
  }
}

function clearFilters() {
  state.searchQuery = '';
  state.filterType = '';
  state.filterStatus = '';
  state.filterCollection = '';
  state.filterTags = [];
  state.filterLanguage = '';
  renderAll();
}

function openAddModal(mode = 'quick') {
  state.modal = {
    type: 'resource',
    mode,
    resourceId: null,
    draft: {
      type: 'github',
      url: '',
      name: '',
      owner: '',
      domain: '',
      language: '',
      stars: '',
      forks: '',
      repoUpdatedAt: '',
      topics: [],
      category: '',
      authType: '',
      supportedTechnologies: [],
      relatedTechnologies: [],
      description: '',
      problemSolves: '',
      whySaved: '',
      useCases: [],
      gettingStarted: '',
      personalNotes: '',
      collections: state.filterCollection ? [state.filterCollection] : [],
      tags: [...state.filterTags],
      status: 'to-explore'
    },
    errors: {},
    duplicate: null
  };
  renderModalLayer();
  window.setTimeout(() => {
    const first = document.getElementById('rf-url');
    if (first) first.focus();
  }, 20);
}

function openEditModal(id) {
  const res = state.resources.find((r) => r.id === id);
  if (!res) return;
  state.modal = {
    type: 'resource',
    mode: 'detailed',
    resourceId: id,
    draft: {
      ...res,
      collections: [...(res.collections || [])],
      tags: [...(res.tags || [])],
      topics: [...(res.topics || [])],
      useCases: [...(res.useCases || [])],
      supportedTechnologies: [...(res.supportedTechnologies || [])],
      relatedTechnologies: [...(res.relatedTechnologies || [])]
    },
    errors: {},
    duplicate: null
  };
  renderModalLayer();
  window.setTimeout(() => {
    const el = document.getElementById('rf-name');
    if (el) el.focus();
  }, 20);
}

function syncDraftFromForm() {
  const modal = state.modal;
  if (!modal || modal.type !== 'resource') return;
  const form = document.getElementById('resource-form');
  if (!form) return;

  form.querySelectorAll('[data-field]').forEach((el) => {
    const key = el.dataset.field;
    if (key === 'topics' || key === 'supportedTechnologies' || key === 'relatedTechnologies' || key === 'useCases') {
      modal.draft[key] = toStringArray(el.value);
    } else {
      modal.draft[key] = el.value;
    }
  });
}

function autoFillFromUrl(url) {
  const modal = state.modal;
  if (!modal || modal.type !== 'resource') return;
  const d = modal.draft;
  if (!isValidUrl(url)) return;

  if (d.type === 'github') {
    const gh = parseGitHubUrl(url);
    if (gh) {
      if (!d.owner) d.owner = gh.owner;
      if (!d.name) d.name = gh.name;
    }
  } else if (d.type === 'website' || d.type === 'tool' || d.type === 'api') {
    const dom = extractDomain(url);
    if (dom && !d.domain) d.domain = dom;
  }

  modal.duplicate = findDuplicateResource(state.resources, d, modal.resourceId);
}

async function handleResourceFormSubmit(e) {
  e.preventDefault();
  const modal = state.modal;
  if (!modal || modal.type !== 'resource') return;

  syncDraftFromForm();
  const d = modal.draft;
  const isEdit = Boolean(modal.resourceId);
  const mode = isEdit ? 'detailed' : modal.mode;
  const errors = {};

  const urlTrimmed = String(d.url || '').trim();
  if (d.type !== 'knowledge' && !urlTrimmed) {
    errors.url = 'URL is required for this resource type.';
  } else if (urlTrimmed && !isValidUrl(urlTrimmed)) {
    errors.url = 'Enter a valid http:// or https:// URL.';
  }

  if (mode === 'detailed') {
    if (!String(d.name || '').trim()) {
      errors.name = 'Name is required.';
    }
  }

  if (Object.keys(errors).length > 0) {
    modal.errors = errors;
    renderModalLayer();
    return;
  }

  // Auto-detect website vs GitHub in Quick Capture when default type is github for a non-GitHub URL
  if (mode === 'quick' && d.type === 'github' && urlTrimmed && !parseGitHubUrl(urlTrimmed)) {
    const detected = identifyUrl(urlTrimmed);
    d.type = (detected?.type && detected.type !== 'github') ? detected.type : 'website';
  }

  // Ensure derived fields for quick capture
  const gh = d.type === 'github' ? parseGitHubUrl(urlTrimmed) : null;
  const dom = extractDomain(urlTrimmed);
  const now = new Date().toISOString();

  if (isEdit) {
    const idx = state.resources.findIndex((r) => r.id === modal.resourceId);
    if (idx === -1) return;
    const prev = state.resources[idx];
    const requestedStatus = d.status || prev.status;
    let updated = normalizeResource({
      ...prev,
      ...d,
      id: prev.id,
      status: prev.status,
      statusBeforeArchive: prev.statusBeforeArchive || null,
      name: d.name || gh?.name || dom || prev.name,
      owner: d.owner || gh?.owner || prev.owner || '',
      domain: d.domain || dom || prev.domain || '',
      createdAt: prev.createdAt,
      updatedAt: now,
      lastViewedAt: prev.lastViewedAt,
      lastExploredAt: prev.lastExploredAt,
      activity: [
        ...(prev.activity || []),
        { type: 'edited', message: 'Edited resource details', timestamp: now }
      ]
    });
    if (requestedStatus !== prev.status) {
      updated = transitionResourceStatus(updated, requestedStatus, now).resource;
    }
    state.resources[idx] = updated;
    const saved = await persist();
    state.modal = null;
    renderAll();
    if (saved.ok) {
      showToast(`Saved changes to "${updated.name}"`);
    }
  } else {
    const isQuick = mode === 'quick';
    const created = normalizeResource({
      ...d,
      id: generateId('res'),
      name: isQuick ? (gh?.name || dom || 'Captured Resource') : d.name,
      owner: d.owner || gh?.owner || '',
      domain: d.domain || dom || '',
      status: isQuick ? 'inbox' : (d.status || 'to-explore'),
      createdAt: now,
      updatedAt: now,
      lastViewedAt: null,
      lastExploredAt: (d.status === 'explored' || d.status === 'useful') ? now : null,
      activity: [
        {
          type: 'created',
          message: isQuick ? 'Quick captured into Inbox' : 'Added to library',
          timestamp: now
        }
      ]
    });

    // Ensure any newly referenced tags exist
    created.tags.forEach((tid) => {
      if (!state.tags.some((t) => t.id === tid)) {
        state.tags.push({ id: tid, name: tid });
      }
    });

    state.resources.unshift(created);
    const saved = await persist();
    state.modal = null;
    // Stay on the user's current view instead of unexpectedly redirecting to Inbox
    renderAll({ pushHistory: false });
    if (saved.ok) {
      showToast(isQuick ? `Captured "${created.name}" into Inbox` : `Added "${created.name}"`);
    }
  }
}

async function saveDetailNotes(id) {
  const res = state.resources.find((r) => r.id === id);
  const textarea = document.getElementById('detail-personal-notes');
  if (!res || !textarea) return;

  res.personalNotes = textarea.value;
  res.updatedAt = new Date().toISOString();
  res.activity = Array.isArray(res.activity) ? res.activity : [];
  res.activity.push({ type: 'note', message: 'Updated personal notes', timestamp: res.updatedAt });
  const saved = await persist();
  if (state.view === 'settings' || els.sidebar) {
    const stats = computeLibraryStats(state.resources, state.collections, state.tags);
    els.sidebar.innerHTML = renderSidebar(state, stats);
  }

  const hint = document.getElementById('notes-status-hint');
  if (hint) {
    if (saved.ok) {
      hint.textContent = `Saved locally at ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
      hint.style.color = 'var(--accent)';
    } else {
      hint.textContent = 'Save failed — changes are only in memory. Export a backup.';
      hint.style.color = 'var(--danger)';
    }
  }
  if (saved.ok) {
    showToast('Personal notes saved');
  }
}

function openConfirm(title, message, confirmLabel, onConfirm, danger = true) {
  state.pendingConfirm = onConfirm;
  state.modal = { type: 'confirm', title, message, confirmLabel, danger };
  renderModalLayer();
}

function ensureTagExists(rawName) {
  const id = slugify(rawName);
  if (!id || !String(rawName || '').trim()) return null;
  const existing = state.tags.find((t) => t.id === id);
  if (existing) return existing;
  const tag = { id, name: id };
  state.tags.push(tag);
  return tag;
}

/* ==================== IMPORT / EXPORT ==================== */
function handleImportFile(file) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const parsed = JSON.parse(String(reader.result));
      const { validation } = await storageManager.import(parsed, { mode: 'validate', existingState: state });
      state.modal = {
        type: 'import-preview',
        filename: file.name,
        validation
      };
      renderModalLayer();
    } catch (err) {
      state.modal = {
        type: 'import-preview',
        filename: file.name,
        validation: {
          valid: false,
          errors: [`Invalid JSON syntax: ${err.message || 'Could not parse file contents.'}`],
          warnings: [],
          summary: {
            totalFound: 0,
            validCount: 0,
            invalidCount: 0,
            duplicateCount: 0,
            collectionCount: 0,
            tagCount: 0
          },
          data: null
        }
      };
      renderModalLayer();
    }
  };
  reader.onerror = () => showToast('Failed to read selected file.', 'error');
  reader.readAsText(file);
}

function requestImportConfirmation(mode) {
  const modal = state.modal;
  if (!modal || modal.type !== 'import-preview') return;
  const { validation } = modal;
  // Strict policy: never proceed if any validation errors exist
  if (!validation?.valid || !validation?.data || validation.errors.length > 0) {
    showToast('Import is blocked until all validation errors are resolved.', 'error');
    return;
  }

  const savedPreview = { validation, filename: modal.filename };
  const { summary } = validation;

  if (mode === 'replace') {
    openConfirm(
      'Confirm Library Replace',
      `This will completely replace your current library (${state.resources.length} resources) with ${summary.validCount} imported resources from "${savedPreview.filename}". Existing resources and personal notes not in the file will be removed. Export a backup first if you have not already done so.`,
      'Replace Entire Library',
      () => applyImport('replace', savedPreview),
      true
    );
  } else {
    openConfirm(
      'Confirm Library Merge',
      `Merge "${savedPreview.filename}" (${summary.validCount} valid records, ${summary.duplicateCount} matching existing items) into your library? Duplicate resources will be skipped, existing personal notes will NEVER be overwritten, and imported resource relationships will be remapped to canonical IDs.`,
      'Merge Safely',
      () => applyImport('merge', savedPreview),
      false
    );
  }
}

async function applyImport(mode, preview) {
  if (!preview?.validation?.valid || !preview?.validation?.data) return;
  const incoming = preview.validation.data;

  try {
    const result = await storageManager.import(incoming, { mode, existingState: state });
    if (result.applied && result.state) {
      state.resources = result.state.resources;
      state.collections = result.state.collections;
      state.tags = result.state.tags;
      state.lastSavedAt = result.saved?.lastSavedAt || state.lastSavedAt;
      state.storageStatus = await storageManager.getStatus();
      state.storageError = null;
      if (mode === 'replace') state.activeResourceId = null;
      renderAll();
      if (mode === 'replace') {
        showToast(`Replaced library with ${state.resources.length} resources`);
      } else {
        const { added, skipped, remappedLinks } = result.summary;
        const linkNote = remappedLinks > 0 ? ` · ${remappedLinks} link${remappedLinks === 1 ? '' : 's'} remapped` : '';
        showToast(`Merged ${added} new resource${added === 1 ? '' : 's'} (${skipped} duplicate${skipped === 1 ? '' : 's'} skipped${linkNote})`);
      }
    }
  } catch (err) {
    state.storageError = err?.message || 'Storage write failed during import.';
    state.storageStatus = await storageManager.getStatus();
    renderAll();
    showToast('Import failed to save — existing stored data was not deleted.', 'error');
  }
}

/* ==================== EVENT DELEGATION ==================== */
function bindEvents() {
  window.addEventListener('hashchange', () => {
    applyHashRoute();
    renderAll({ pushHistory: false });
  });

  window.addEventListener('popstate', () => {
    applyHashRoute();
    renderAll({ pushHistory: false });
  });

  // Clear mobile sidebar drawer state if viewport widens to desktop (> 900px)
  window.addEventListener('resize', () => {
    if (window.innerWidth > 900 && state.mobileSidebarOpen) {
      state.mobileSidebarOpen = false;
      els.shell?.classList.remove('mobile-sidebar-open');
      els.backdrop?.classList.remove('visible');
    }
  });

  // Online / offline network state listeners
  window.addEventListener('online', async () => {
    state.isOnline = true;
    state.storageStatus = await storageManager.getStatus();
    renderAll();
    showToast('Back online — library remains local until Stage 3B cloud sync.', 'info');
  });

  window.addEventListener('offline', async () => {
    state.isOnline = false;
    state.storageStatus = await storageManager.getStatus();
    renderAll();
    showToast('You are offline — cached app shell & IndexedDB remain available.', 'info');
  });

  // PWA install prompt capture
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.installPromptEvent = e;
    if (state.view === 'settings') renderMainContent();
  });

  window.addEventListener('appinstalled', () => {
    state.installPromptEvent = null;
    if (state.view === 'settings') renderMainContent();
    showToast('Digital Arsenal installed');
  });

  // Global keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    // Ctrl + K / Cmd + K -> Focus search
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      const input = document.getElementById('global-search-input');
      if (input) {
        input.focus();
        input.select();
      }
      return;
    }

    // Ctrl + S inside detail personal notes
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      const notesEl = document.getElementById('detail-personal-notes');
      if (notesEl && state.activeResourceId && document.activeElement === notesEl) {
        e.preventDefault();
        saveDetailNotes(state.activeResourceId);
        return;
      }
    }

    // Escape -> close modal, mobile drawer, search focus, or detail view
    if (e.key === 'Escape') {
      if (state.modal) {
        state.modal = null;
        state.pendingConfirm = null;
        renderModalLayer();
        return;
      }
      if (state.mobileSidebarOpen) {
        state.mobileSidebarOpen = false;
        renderAll();
        return;
      }
      const searchEl = document.getElementById('global-search-input');
      if (searchEl && document.activeElement === searchEl) {
        if (state.searchQuery) {
          state.searchQuery = '';
          renderAll({ preserveSearchFocus: true });
        }
        searchEl.blur();
        return;
      }
      if (state.activeResourceId) {
        state.activeResourceId = null;
        renderAll();
      }
    }
  });

  // Search input live filtering — updates main content in place without recreating the input
  document.addEventListener('input', (e) => {
    if (e.target.id === 'global-search-input') {
      state.searchQuery = e.target.value;
      const shouldSwitchToLibrary = (state.view === 'dashboard' || state.view === 'discover' || state.view === 'settings' || state.activeResourceId) && state.searchQuery.trim();
      if (shouldSwitchToLibrary) {
        state.view = 'library';
        state.activeResourceId = null;
        const stats = computeLibraryStats(state.resources, state.collections, state.tags);
        els.sidebar.innerHTML = renderSidebar(state, stats);
      }
      // Update clear button / shortcut badge in place
      const searchBox = e.target.closest('.search-box');
      if (searchBox) {
        const oldBadge = searchBox.querySelector('.search-kbd, .search-clear-btn');
        if (oldBadge) oldBadge.remove();
        if (state.searchQuery) {
          searchBox.insertAdjacentHTML('beforeend', `<button type="button" class="search-clear-btn" data-action="clear-search" title="Clear search" aria-label="Clear search">${icon('close', 12)}</button>`);
        } else {
          searchBox.insertAdjacentHTML('beforeend', `<span class="search-kbd" aria-hidden="true">Ctrl + K</span>`);
        }
      }
      renderMainContent();
      updateHash();
      return;
    }

    if (e.target.id === 'bulk-urls-input') {
      state.bulk.rawInput = e.target.value;
      return;
    }

    if (e.target.id === 'bulk-common-note') {
      state.bulk.commonNote = e.target.value;
      return;
    }

    // Track unsaved indicator for personal notes
    if (e.target.id === 'detail-personal-notes') {
      const hint = document.getElementById('notes-status-hint');
      if (hint) {
        hint.textContent = 'Unsaved changes · Ctrl + S to save';
        hint.style.color = 'var(--status-inbox)';
      }
      return;
    }

    // Live URL duplicate detection inside resource modal
    if (e.target.id === 'rf-url' && state.modal?.type === 'resource') {
      state.modal.draft.url = e.target.value;
      const prevDupId = state.modal.duplicate?.id || null;
      autoFillFromUrl(e.target.value);
      const nextDupId = state.modal.duplicate?.id || null;
      if (prevDupId !== nextDupId) {
        syncDraftFromForm();
        renderModalLayer();
        const urlEl = document.getElementById('rf-url');
        if (urlEl) {
          urlEl.focus();
          urlEl.setSelectionRange(urlEl.value.length, urlEl.value.length);
        }
      }
    }
  });

  // Dropdown filters, status selectors & file import
  document.addEventListener('change', (e) => {
    const t = e.target;

    if (t.id === 'filter-type-select') {
      state.filterType = t.value;
      if (state.view === 'dashboard' || state.view === 'discover' || state.view === 'settings' || state.activeResourceId) {
        state.view = 'library';
        state.activeResourceId = null;
      }
      renderAll();
      return;
    }

    if (t.id === 'filter-status-select') {
      state.filterStatus = t.value;
      if (state.view === 'dashboard' || state.view === 'discover' || state.view === 'settings' || state.activeResourceId) {
        state.view = 'library';
        state.activeResourceId = null;
      }
      renderAll();
      return;
    }

    if (t.id === 'filter-language-select') {
      state.filterLanguage = t.value;
      renderAll();
      return;
    }

    if (t.id === 'sort-select') {
      state.sortBy = t.value;
      renderAll();
      return;
    }

    if (t.dataset.action === 'change-status') {
      updateResourceStatus(t.dataset.id, t.value);
      return;
    }

    if (t.id === 'compare-resource-select') {
      state.detailCompareId = t.value;
      renderMainContent();
      return;
    }

    if (t.id === 'import-json-input' && t.files?.[0]) {
      handleImportFile(t.files[0]);
      t.value = '';
    }
  });

  // Form submissions
  document.addEventListener('submit', async (e) => {
    if (e.target.id === 'bulk-edit-form' && state.modal?.type === 'bulk-edit') {
      e.preventDefault();
      const target = state.bulk.items.find((i) => i.tempId === state.modal.item.tempId);
      if (target) {
        target.name = document.getElementById('be-name')?.value.trim() || target.name;
        target.type = document.getElementById('be-type')?.value || target.type;
        const overview = document.getElementById('be-overview')?.value.trim() || '';
        const problemSolved = document.getElementById('be-problem')?.value.trim() || '';
        const howItWorks = document.getElementById('be-how')?.value.trim() || '';
        target.description = overview;
        target.tags = toStringArray(document.getElementById('be-tags')?.value || '').map((tg) => slugify(tg));
        target.collections = [...(state.modal.item.collections || [])];
        target.personalNotes = document.getElementById('be-notes')?.value || '';
        target.intelligence = normalizeIntelligence({
          ...(target.intelligence || {}),
          overview,
          problemSolved,
          howItWorks,
          status: (overview && problemSolved) ? (target.intelligence?.status === 'verified' ? 'verified' : 'partial') : (target.intelligence?.status || 'needs-review')
        });
      }
      state.modal = null;
      renderModalLayer();
      renderMainContent();
      showToast('Updated staged resource');
      return;
    }

    if (e.target.id === 'resource-form') {
      handleResourceFormSubmit(e);
      return;
    }

    if (e.target.id === 'collection-form') {
      e.preventDefault();
      const nameInput = document.getElementById('cf-name');
      const descInput = document.getElementById('cf-desc');
      const name = String(nameInput?.value || '').trim();
      const description = String(descInput?.value || '').trim();

      if (!name) {
        state.modal.error = 'Collection name is required.';
        renderModalLayer();
        return;
      }

      if (state.modal.collectionId) {
        const col = state.collections.find((c) => c.id === state.modal.collectionId);
        if (col) {
          col.name = name;
          col.description = description;
          if ((await persist()).ok) showToast(`Renamed collection to "${name}"`);
        }
      } else {
        const id = slugify(name);
        if (state.collections.some((c) => c.id === id)) {
          state.modal.error = 'A collection with that name already exists.';
          renderModalLayer();
          return;
        }
        state.collections.push({ id, name, description });
        if ((await persist()).ok) showToast(`Created collection "${name}"`);
      }

      state.modal = null;
      renderAll();
      return;
    }

    if (e.target.id === 'tag-create-form') {
      e.preventDefault();
      const input = document.getElementById('tf-name');
      const raw = String(input?.value || '').trim();
      const id = slugify(raw);
      if (!raw || !id) {
        state.modal.error = 'Enter a valid tag name.';
        renderModalLayer();
        return;
      }
      if (state.tags.some((t) => t.id === id)) {
        state.modal.error = `Tag #${id} already exists.`;
        renderModalLayer();
        return;
      }
      state.tags.push({ id, name: id });
      state.modal.draftName = '';
      state.modal.error = '';
      const saved = await persist();
      renderAll();
      if (saved.ok) showToast(`Created tag #${id}`);
      return;
    }

    if (e.target.id === 'tag-rename-form') {
      e.preventDefault();
      const oldId = e.target.dataset.id;
      const input = document.getElementById('tf-rename-input');
      const nextRaw = String(input?.value || '').trim();
      const nextId = slugify(nextRaw);
      if (!nextRaw || !nextId) {
        state.modal.error = 'Enter a valid tag name.';
        renderModalLayer();
        return;
      }
      if (nextId === oldId) {
        state.modal.editingTagId = null;
        state.modal.error = '';
        renderModalLayer();
        return;
      }
      if (state.tags.some((t) => t.id === nextId)) {
        state.modal.error = `Tag #${nextId} already exists.`;
        renderModalLayer();
        return;
      }
      const tag = state.tags.find((t) => t.id === oldId);
      if (tag) {
        tag.id = nextId;
        tag.name = nextId;
        state.resources.forEach((r) => {
          r.tags = [...new Set((r.tags || []).map((tid) => (tid === oldId ? nextId : tid)))];
        });
        state.filterTags = state.filterTags.map((tid) => (tid === oldId ? nextId : tid));
        state.modal.editingTagId = null;
        state.modal.error = '';
        const saved = await persist();
        renderAll();
        if (saved.ok) showToast(`Renamed #${oldId} → #${nextId}`);
      }
    }
  });

  // Centralized click handler
  document.addEventListener('click', async (e) => {
    // Mobile backdrop click
    if (e.target.id === 'sidebar-backdrop') {
      state.mobileSidebarOpen = false;
      renderAll();
      return;
    }

    // Modal overlay backdrop click closes modal
    if (e.target.dataset.action === 'modal-backdrop') {
      state.modal = null;
      state.pendingConfirm = null;
      renderModalLayer();
      return;
    }

    const actionEl = e.target.closest('[data-action]');
    const stopCard = e.target.closest('[data-stop-card="true"]');

    if (!actionEl) return;
    const action = actionEl.dataset.action;

    // Prevent card click when interacting with nested controls inside card
    if (action === 'open-resource' && stopCard) return;

    switch (action) {
      case 'navigate':
        navigate(actionEl.dataset.view);
        break;

      case 'toggle-sidebar':
        state.prefs.sidebarCollapsed = !state.prefs.sidebarCollapsed;
        savePrefs(state.prefs);
        renderAll();
        break;

      case 'toggle-mobile-sidebar':
        state.mobileSidebarOpen = !state.mobileSidebarOpen;
        renderAll();
        break;

      case 'select-collection':
        state.view = 'library';
        state.activeResourceId = null;
        state.filterCollection = actionEl.dataset.id === state.filterCollection ? '' : actionEl.dataset.id;
        state.mobileSidebarOpen = false;
        renderAll();
        break;

      case 'toggle-tag':
      case 'card-filter-tag': {
        e.stopPropagation();
        const tid = actionEl.dataset.id;
        if (state.filterTags.includes(tid)) {
          state.filterTags = state.filterTags.filter((t) => t !== tid);
        } else {
          state.filterTags = [...state.filterTags, tid];
        }
        state.view = 'library';
        state.activeResourceId = null;
        state.mobileSidebarOpen = false;
        renderAll();
        break;
      }

      case 'quick-filter':
        state.view = 'library';
        state.activeResourceId = null;
        state.filterCollection = '';
        state.filterType = actionEl.dataset.type || '';
        state.filterStatus = actionEl.dataset.status || '';
        renderAll();
        break;

      case 'set-status-filter':
        state.filterStatus = actionEl.dataset.status || '';
        renderAll();
        break;

      case 'remove-filter': {
        const key = actionEl.dataset.key;
        if (key && key in state) state[key] = '';
        renderAll();
        break;
      }

      case 'clear-search':
        state.searchQuery = '';
        renderAll({ preserveSearchFocus: true });
        break;

      case 'clear-filters':
        clearFilters();
        break;

      case 'set-view-mode':
        state.prefs.viewMode = actionEl.dataset.mode === 'list' ? 'list' : 'grid';
        savePrefs(state.prefs);
        renderAll();
        break;

      case 'open-resource':
      case 'open-resource-from-modal':
        openResource(actionEl.dataset.id);
        break;

      case 'close-detail':
        state.activeResourceId = null;
        state.view = VALID_VIEWS.has(state.previousView) ? state.previousView : 'library';
        renderAll();
        break;

      case 'open-add-modal':
        openAddModal('quick');
        break;

      case 'edit-resource':
        e.stopPropagation();
        openEditModal(actionEl.dataset.id);
        break;

      case 'toggle-archive':
        e.stopPropagation();
        toggleArchiveResource(actionEl.dataset.id);
        break;

      case 'mark-explored':
        updateResourceStatus(actionEl.dataset.id, 'explored');
        break;

      case 'mark-useful':
        updateResourceStatus(actionEl.dataset.id, 'useful');
        break;

      case 'delete-resource': {
        const id = actionEl.dataset.id;
        const res = state.resources.find((r) => r.id === id);
        if (!res) return;
        openConfirm(
          'Delete Resource',
          `Permanently remove "${res.name}" from your library? You can archive it instead if you want to keep it for reference.`,
          'Delete Permanently',
          async () => {
            state.resources = state.resources.filter((r) => r.id !== id);
            // Also clean up manual links referencing it
            state.resources.forEach((r) => {
              if (r.relatedIds?.includes(id)) {
                r.relatedIds = r.relatedIds.filter((rid) => rid !== id);
              }
            });
            if (state.activeResourceId === id) state.activeResourceId = null;
            const saved = await persist();
            renderAll();
            if (saved.ok) showToast(`Deleted "${res.name}"`);
          },
          true
        );
        break;
      }

      case 'explore-random': {
        const pick = pickRandomResource(state.resources);
        if (pick) {
          state.discoverySpotlightId = pick.id;
          state.view = 'discover';
          state.activeResourceId = null;
          renderAll();
        } else {
          showToast('Add a resource first to explore randomly.', 'info');
        }
        break;
      }

      case 'shuffle-discovery': {
        const pick = pickRandomResource(state.resources, state.discoverySpotlightId);
        if (pick) {
          state.discoverySpotlightId = pick.id;
          renderMainContent();
        }
        break;
      }

      case 'save-notes':
        saveDetailNotes(actionEl.dataset.id);
        break;

      case 'copy-text': {
        const text = actionEl.dataset.text || '';
        navigator.clipboard?.writeText(text)
          .then(() => showToast('Copied snippet to clipboard'))
          .catch(() => showToast('Copy failed — select text manually', 'error'));
        break;
      }

      case 'link-related': {
        const sourceId = actionEl.dataset.id;
        const select = document.getElementById('link-related-select');
        const targetId = select?.value;
        const source = state.resources.find((r) => r.id === sourceId);
        if (!source || !targetId) return;
        source.relatedIds = [...new Set([...(source.relatedIds || []), targetId])];
        const target = state.resources.find((r) => r.id === targetId);
        if (target && target.id !== source.id) {
          target.relatedIds = [...new Set([...(target.relatedIds || []), source.id])];
        }
        source.updatedAt = new Date().toISOString();
        const saved = await persist();
        renderMainContent();
        if (saved.ok) showToast('Linked related resource');
        break;
      }

      case 'unlink-related': {
        e.stopPropagation();
        const source = state.resources.find((r) => r.id === actionEl.dataset.source);
        const targetId = actionEl.dataset.target;
        if (!source) return;
        source.relatedIds = (source.relatedIds || []).filter((rid) => rid !== targetId);
        // Also remove reciprocal link if present
        const target = state.resources.find((r) => r.id === targetId);
        if (target?.relatedIds) {
          target.relatedIds = target.relatedIds.filter((rid) => rid !== source.id);
        }
        const saved = await persist();
        renderMainContent();
        if (saved.ok) showToast('Removed manual link');
        break;
      }

      case 'new-collection':
        state.modal = { type: 'collection', collectionId: null, name: '', description: '', error: '' };
        renderModalLayer();
        window.setTimeout(() => document.getElementById('cf-name')?.focus(), 20);
        break;

      case 'edit-collection': {
        e.stopPropagation();
        const col = state.collections.find((c) => c.id === actionEl.dataset.id);
        if (!col) return;
        state.modal = { type: 'collection', collectionId: col.id, name: col.name, description: col.description || '', error: '' };
        renderModalLayer();
        window.setTimeout(() => document.getElementById('cf-name')?.focus(), 20);
        break;
      }

      case 'delete-collection': {
        e.stopPropagation();
        const col = state.collections.find((c) => c.id === actionEl.dataset.id);
        if (!col) return;
        openConfirm(
          'Delete Collection',
          `Delete "${col.name}"? Resources inside it will remain in your library and simply be unassigned from this collection.`,
          'Delete Collection',
          async () => {
            state.collections = state.collections.filter((c) => c.id !== col.id);
            state.resources.forEach((r) => {
              r.collections = (r.collections || []).filter((cid) => cid !== col.id);
            });
            if (state.filterCollection === col.id) state.filterCollection = '';
            const saved = await persist();
            renderAll();
            if (saved.ok) showToast(`Deleted collection "${col.name}"`);
          },
          true
        );
        break;
      }

      case 'manage-tags':
      case 'quick-new-tag':
        state.modal = { type: 'tags', draftName: '', error: '' };
        renderModalLayer();
        window.setTimeout(() => document.getElementById('tf-name')?.focus(), 20);
        break;

      case 'rename-tag-prompt': {
        const tag = state.tags.find((t) => t.id === actionEl.dataset.id);
        if (!tag || !state.modal) return;
        state.modal.editingTagId = tag.id;
        state.modal.editingTagValue = tag.name;
        state.modal.error = '';
        renderModalLayer();
        window.setTimeout(() => {
          const inp = document.getElementById('tf-rename-input');
          if (inp) {
            inp.focus();
            inp.select();
          }
        }, 20);
        break;
      }

      case 'cancel-rename-tag':
        if (state.modal?.type === 'tags') {
          state.modal.editingTagId = null;
          state.modal.error = '';
          renderModalLayer();
        }
        break;

      case 'delete-tag': {
        const id = actionEl.dataset.id;
        state.tags = state.tags.filter((t) => t.id !== id);
        state.resources.forEach((r) => {
          r.tags = (r.tags || []).filter((tid) => tid !== id);
        });
        state.filterTags = state.filterTags.filter((tid) => tid !== id);
        const saved = await persist();
        renderAll();
        if (saved.ok) showToast(`Deleted tag #${id}`);
        break;
      }

      /* Resource modal controls */
      case 'modal-set-mode':
        if (state.modal?.type === 'resource') {
          syncDraftFromForm();
          state.modal.mode = actionEl.dataset.mode;
          state.modal.errors = {};
          renderModalLayer();
        }
        break;

      case 'modal-set-type':
        if (state.modal?.type === 'resource') {
          syncDraftFromForm();
          state.modal.draft.type = actionEl.dataset.type;
          autoFillFromUrl(state.modal.draft.url);
          state.modal.errors = {};
          renderModalLayer();
        }
        break;

      case 'modal-toggle-collection':
        if (state.modal?.type === 'resource') {
          syncDraftFromForm();
          const cid = actionEl.dataset.id;
          const cols = state.modal.draft.collections || [];
          state.modal.draft.collections = cols.includes(cid) ? cols.filter((c) => c !== cid) : [...cols, cid];
          renderModalLayer();
        }
        break;

      case 'modal-toggle-tag':
        if (state.modal?.type === 'resource') {
          syncDraftFromForm();
          const tid = actionEl.dataset.id;
          const tags = state.modal.draft.tags || [];
          state.modal.draft.tags = tags.includes(tid) ? tags.filter((t) => t !== tid) : [...tags, tid];
          renderModalLayer();
        }
        break;

      case 'modal-create-tag': {
        if (state.modal?.type === 'resource') {
          syncDraftFromForm();
          const input = document.getElementById('rf-new-tag');
          const tag = ensureTagExists(input?.value || '');
          if (!tag) return;
          if (!state.modal.draft.tags.includes(tag.id)) {
            state.modal.draft.tags.push(tag.id);
          }
          await persist();
          renderModalLayer();
          showToast(`Added tag #${tag.name}`);
        }
        break;
      }

      /* Stage 2: Bulk Capture & Detail Intelligence Actions */
      case 'bulk-refresh-caps':
        refreshBackendCapabilities(true);
        break;

      case 'bulk-analyze':
        runBulkCaptureAnalysis();
        break;

      case 'bulk-cancel':
        if (bulkAbortController) bulkAbortController.abort();
        break;

      case 'bulk-clear':
        state.bulk.rawInput = '';
        state.bulk.commonNote = '';
        state.bulk.items = [];
        state.bulk.invalidItems = [];
        state.bulk.truncatedItems = [];
        state.bulk.expandedIds = [];
        state.bulk.hasRun = false;
        state.bulk.progress = { completed: 0, total: 0 };
        renderAll();
        break;

      case 'bulk-toggle-select': {
        const it = state.bulk.items.find((i) => i.tempId === actionEl.dataset.id);
        if (it && !it.duplicateOf && !it.skipped) {
          it.selected = !it.selected;
          renderMainContent();
        }
        break;
      }

      case 'bulk-toggle-expand': {
        const id = actionEl.dataset.id;
        state.bulk.expandedIds = state.bulk.expandedIds.includes(id)
          ? state.bulk.expandedIds.filter((x) => x !== id)
          : [...state.bulk.expandedIds, id];
        renderMainContent();
        break;
      }

      case 'bulk-toggle-skip': {
        const it = state.bulk.items.find((i) => i.tempId === actionEl.dataset.id);
        if (it) {
          it.skipped = !it.skipped;
          if (it.skipped) it.selected = false;
          renderMainContent();
        }
        break;
      }

      case 'bulk-select-all':
        state.bulk.items.forEach((i) => {
          if (!i.duplicateOf && !i.skipped) i.selected = true;
        });
        renderMainContent();
        break;

      case 'bulk-deselect-all':
        state.bulk.items.forEach((i) => { i.selected = false; });
        renderMainContent();
        break;

      case 'bulk-retry-item':
        retryBulkItem(actionEl.dataset.id);
        break;

      case 'bulk-edit-item': {
        const it = state.bulk.items.find((i) => i.tempId === actionEl.dataset.id);
        if (it) {
          state.modal = { type: 'bulk-edit', item: { ...it, collections: [...(it.collections || [])] } };
          renderModalLayer();
        }
        break;
      }

      case 'bulk-edit-toggle-col':
        if (state.modal?.type === 'bulk-edit') {
          const item = state.modal.item;
          item.name = document.getElementById('be-name')?.value ?? item.name;
          item.type = document.getElementById('be-type')?.value ?? item.type;
          item.description = document.getElementById('be-overview')?.value ?? item.description;
          item.tags = toStringArray(document.getElementById('be-tags')?.value ?? (item.tags || []).join(', '));
          item.personalNotes = document.getElementById('be-notes')?.value ?? item.personalNotes;
          item.intelligence = normalizeIntelligence({
            ...(item.intelligence || {}),
            overview: document.getElementById('be-overview')?.value ?? item.intelligence?.overview ?? '',
            problemSolved: document.getElementById('be-problem')?.value ?? item.intelligence?.problemSolved ?? '',
            howItWorks: document.getElementById('be-how')?.value ?? item.intelligence?.howItWorks ?? ''
          });
          const cid = actionEl.dataset.id;
          const cols = item.collections || [];
          item.collections = cols.includes(cid) ? cols.filter((c) => c !== cid) : [...cols, cid];
          renderModalLayer();
        }
        break;

      case 'bulk-import-selected':
        importSelectedBulkItems();
        break;

      case 'set-explain-mode':
        state.detailExplainMode = actionEl.dataset.mode || 'simple';
        renderMainContent();
        break;

      case 'explain-resource':
        explainExistingResource(actionEl.dataset.id);
        break;

      case 'clear-compare':
        state.detailCompareId = '';
        renderMainContent();
        break;

      /* Stage 3B: GitHub Connection Actions */
      case 'github-refresh-session':
        await refreshGitHubSession(true);
        break;

      case 'github-load-repos':
        await loadGitHubPrivateRepos();
        break;

      case 'github-select-repo':
        await selectGitHubRepo();
        break;

      case 'github-change-repo':
        state.githubAuth.changingRepo = true;
        await loadGitHubPrivateRepos();
        break;

      case 'github-cancel-change-repo':
        state.githubAuth.changingRepo = false;
        renderMainContent();
        break;

      case 'github-confirm-create-repo':
        openConfirm(
          'Create Private Repository',
          'Create a new private GitHub repository named "Digital-Arsenal-Data" under your authenticated account? Your local library will NOT be uploaded yet (sync belongs to Stage 3C).',
          'Create Private Repository',
          async () => { await createDefaultGitHubRepo(); },
          false
        );
        break;

      case 'github-disconnect':
        openConfirm(
          'Disconnect GitHub',
          'Disconnect your GitHub session and clear the selected repository? Your local Digital Arsenal library and any existing GitHub repository will remain untouched.',
          'Disconnect',
          async () => { await disconnectGitHub(); },
          false
        );
        break;

      case 'cloud-refresh-status':
        await refreshCloudStatus(true);
        break;

      case 'sync-now':
        if (syncEngine) {
          showToast('Synchronising with cloud...', 'info');
          const syncRes = await syncEngine.syncNow({ reason: 'manual' });
          state.storageStatus = await storageManager.getStatus();
          state.syncMeta = storageManager.getSyncMeta();
          state.cloudMeta = storageManager.getCloudMeta();
          renderAll();
          if (syncRes?.ok) {
            showToast(syncRes.unchanged ? 'Library is already in sync' : 'Library synchronised with cloud', 'success');
          } else if (syncRes?.conflict) {
            state.modal = { type: 'sync-conflict', conflict: state.syncMeta?.conflict, resolutions: {} };
            renderModalLayer();
          } else if (syncRes?.error) {
            showToast(syncRes.error, 'error');
          }
        }
        break;

      case 'open-sync-conflict':
        state.modal = {
          type: 'sync-conflict',
          conflict: state.syncMeta?.conflict || null,
          resolutions: {}
        };
        renderModalLayer();
        break;

      case 'conflict-keep-cloud':
        openConfirm(
          'Keep Cloud Version',
          'Replace your local library with the cloud version? A local recovery snapshot will be saved automatically before replacement.',
          'Keep Cloud Version',
          async () => {
            const res = await syncEngine.resolveConflictKeepCloud();
            if (!res?.ok) {
              showToast(res?.error || 'Could not apply cloud version.', 'error');
            }
          },
          true
        );
        break;

      case 'conflict-keep-local':
        openConfirm(
          'Keep Local Version',
          'Overwrite the cloud library with your local version? The previous cloud version will be backed up in backups/previous-version.json first.',
          'Overwrite Cloud with Local',
          async () => {
            const res = await syncEngine.resolveConflictKeepLocal();
            state.storageStatus = await storageManager.getStatus();
            state.syncMeta = storageManager.getSyncMeta();
            state.cloudMeta = storageManager.getCloudMeta();
            renderAll();
            if (res?.ok) {
              showToast('Cloud library updated with your local version', 'success');
            } else {
              showToast(res?.error || 'Could not upload local version.', 'error');
            }
          },
          true
        );
        break;

      case 'conflict-apply-manual':
        if (state.modal?.type === 'sync-conflict' && syncEngine) {
          const resolutions = state.modal.resolutions || {};
          state.modal = null;
          renderModalLayer();
          const res = await syncEngine.resolveConflictManual(resolutions);
          if (!res?.ok) {
            showToast(res?.error || 'Could not apply manual conflict resolution.', 'error');
          }
        }
        break;

      case 'cloud-init-request':
        openConfirm(
          'Initialise Cloud Library',
          `Upload your current local library (${state.resources.length} resources, ${state.collections.length} collections, ${state.tags.length} tags) to "${state.githubAuth.selectedRepo?.fullName}" and verify its SHA?`,
          'Initialise Cloud Library',
          async () => { await performCloudInitialize(); },
          false
        );
        break;

      case 'cloud-upload-request':
        openConfirm(
          'Upload Library to Cloud',
          `Upload your local library (${state.resources.length} resources) to "${state.githubAuth.selectedRepo?.fullName}"? The previous cloud version will be backed up to backups/previous-version.json first.`,
          'Upload to Cloud',
          async () => { await performCloudUpload(); },
          false
        );
        break;

      case 'cloud-download-request':
        await startCloudDownloadPreview();
        break;

      case 'cloud-download-apply':
        await applyCloudDownloadConfirm();
        break;

      case 'restore-recovery-snapshot':
        openConfirm(
          'Restore Pre-Download Backup',
          'Restore your local library from the pre-download recovery snapshot saved before the last cloud replacement?',
          'Restore Backup',
          async () => {
            const res = await storageManager.restoreRecoverySnapshot();
            if (!res.ok) {
              showToast(res.error || 'Could not restore backup.', 'error');
              return;
            }
            state.resources = res.state.resources;
            state.collections = res.state.collections;
            state.tags = res.state.tags;
            state.settings = res.state.settings || {};
            state.extraFields = res.state.extraFields || {};
            state.lastSavedAt = res.saved?.lastSavedAt || state.lastSavedAt;
            state.storageStatus = await storageManager.getStatus();
            renderAll();
            showToast(`Restored pre-download local backup (${state.resources.length} resources)`);
          },
          true
        );
        break;

      case 'export-json':
        await exportJsonBackup();
        showToast('Exported JSON backup');
        break;

      case 'install-pwa':
        if (state.installPromptEvent) {
          state.installPromptEvent.prompt();
          await state.installPromptEvent.userChoice.catch(() => {});
          state.installPromptEvent = null;
          renderMainContent();
        }
        break;

      case 'toggle-preparing-cloud': {
        const current = state.storageStatus?.syncState;
        const next = current === SYNC_STATES.PREPARING_CLOUD
          ? SYNC_STATES.LOCAL_ONLY
          : SYNC_STATES.PREPARING_CLOUD;
        storageManager.setSyncState(next);
        state.storageStatus = await storageManager.getStatus();
        renderAll();
        showToast(
          next === SYNC_STATES.PREPARING_CLOUD
            ? 'Preparing cloud connection (Stage 3B not connected yet).'
            : 'Returned to Local only mode.',
          'info'
        );
        break;
      }

      case 'download-import-errors':
        if (state.modal?.type === 'import-preview') {
          downloadImportErrorReport(state.modal.filename, state.modal.validation);
          showToast('Downloaded import error report');
        }
        break;

      case 'request-import':
        requestImportConfirmation(actionEl.dataset.mode);
        break;

      case 'dismiss-storage-error':
        state.storageError = null;
        renderMainContent();
        break;

      case 'dismiss-recovery':
        state.recoveryMessage = null;
        renderMainContent();
        break;

      case 'confirm-reset-demo':
        openConfirm(
          'Reset to Demo Data',
          'This will erase your current localStorage edits and restore the sample library from ./data/*.json. Export a backup first if needed.',
          'Reset Library',
          async () => {
            try {
              const resetData = await storageManager.reset();
              state.resources = resetData.resources;
              state.collections = resetData.collections;
              state.tags = resetData.tags;
              state.lastSavedAt = resetData.lastSavedAt;
              state.storageStatus = await storageManager.getStatus();
              state.activeResourceId = null;
              state.filterCollection = '';
              state.filterTags = [];
              state.filterType = '';
              state.filterStatus = '';
              state.filterLanguage = '';
              state.searchQuery = '';
              state.storageError = null;
              state.recoveryMessage = null;
              state.discoverySpotlightId = state.resources[0]?.id || null;
              renderAll();
              showToast('Library reset to demo data');
            } catch {
              showToast('Failed to reload demo JSON files', 'error');
            }
          },
          true
        );
        break;

      case 'confirm-modal-accept': {
        const fn = state.pendingConfirm;
        state.modal = null;
        state.pendingConfirm = null;
        if (typeof fn === 'function') fn();
        else renderModalLayer();
        break;
      }

      case 'close-modal':
        state.modal = null;
        state.pendingConfirm = null;
        renderModalLayer();
        break;
    }
  });

  // Conflict resolution radio choices
  document.addEventListener('change', (e) => {
    const radio = e.target.closest('input[type="radio"][data-conflict-key]');
    if (radio && state.modal?.type === 'sync-conflict') {
      state.modal.resolutions = state.modal.resolutions || {};
      state.modal.resolutions[radio.dataset.conflictKey] = radio.value;
    }
  });

  // Keyboard activation for clickable cards/rows
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const card = e.target.closest('[role="button"][data-action="open-resource"]');
    if (card && e.target === card) {
      e.preventDefault();
      openResource(card.dataset.id);
    }
  });
}

document.addEventListener('DOMContentLoaded', init);
