/* Digital Arsenal — UI Rendering Module (Pure HTML template generators) */

import { icon } from './icons.js';
import {
  RESOURCE_TYPES,
  RESOURCE_STATUSES,
  TYPE_MAP,
  STATUS_MAP,
  escapeHtml,
  getLanguageColor,
  getResourceDisplaySlug,
  getResourceTechnologies,
  getRelatedResources,
  formatCount,
  formatRelativeDate,
  formatDateTime,
  formatDateShort,
  isValidUrl
} from './resources.js';
import {
  SORT_OPTIONS,
  computeLibraryStats,
  getDashboardSlices,
  getDiscoverySlices,
  hasActiveFilters
} from './filters.js';
import {
  renderBulkCaptureView,
  renderDetailIntelligenceSection,
  renderBulkEditModal
} from './ui-stage2.js';
import { renderGitHubConnectionCard, renderCloudDownloadPreviewModal, renderSyncConflictModal } from './ui-github.js';

export { renderBulkCaptureView };

function safeHref(url) {
  return isValidUrl(url) ? escapeHtml(url) : '#';
}

function formatSyncStateLabel(syncState) {
  switch (syncState) {
    case 'connecting': return 'Connecting';
    case 'syncing': return 'Syncing';
    case 'synced': return 'Synced';
    case 'offline': return 'Offline';
    case 'pending-changes': return 'Pending changes';
    case 'saved-local': return 'Local changes saved';
    case 'conflict': return 'Conflict';
    case 'sync-failed': return 'Sync failed';
    case 'auth-required': return 'Authentication required';
    case 'preparing-cloud': return 'Preparing cloud connection';
    case 'local-only':
    default:
      return 'Local only';
  }
}

/* ==================== SIDEBAR ==================== */
export function renderSidebar(state, stats) {
  const navItems = [
    { id: 'library', label: 'All Resources', icon: 'library', count: stats.activeCount },
    { id: 'bulk-capture', label: 'Bulk Capture', icon: 'bulkCapture', count: state.bulk?.items?.length || null },
    { id: 'dashboard', label: 'Dashboard', icon: 'dashboard', count: null },
    { id: 'recent', label: 'Recently Viewed', icon: 'clock', count: stats.recentlyViewedCount },
    { id: 'inbox', label: 'Inbox', icon: 'inbox', count: stats.byStatus.inbox },
    { id: 'discover', label: 'Discover', icon: 'compass', count: null }
  ];

  const navHtml = navItems.map((item) => {
    const isActive = state.view === item.id && !state.filterCollection && state.activeResourceId === null;
    const countHtml = item.count !== null ? `<span class="nav-count">${item.count}</span>` : '';
    return `
      <button type="button" class="nav-item ${isActive ? 'active' : ''}" data-action="navigate" data-view="${item.id}" title="${escapeHtml(item.label)}">
        <span class="nav-icon">${icon(item.icon, 15)}</span>
        <span class="nav-label">${escapeHtml(item.label)}</span>
        ${countHtml}
      </button>
    `;
  }).join('');

  const collectionsHtml = state.collections.map((col) => {
    const isActive = state.view === 'library' && state.filterCollection === col.id && !state.activeResourceId;
    const count = stats.byCollection[col.id] || 0;
    return `
      <div class="nav-item-wrapper">
        <button type="button" class="nav-item ${isActive ? 'active' : ''}" data-action="select-collection" data-id="${escapeHtml(col.id)}" title="${escapeHtml(col.name)}">
          <span class="nav-icon">${icon('folder', 14)}</span>
          <span class="nav-label">${escapeHtml(col.name)}</span>
          <span class="nav-count">${count}</span>
        </button>
        <div class="nav-row-actions">
          <button type="button" class="sidebar-icon-action" data-action="edit-collection" data-id="${escapeHtml(col.id)}" title="Rename collection" aria-label="Rename ${escapeHtml(col.name)}">
            ${icon('edit', 12)}
          </button>
          <button type="button" class="sidebar-icon-action" data-action="delete-collection" data-id="${escapeHtml(col.id)}" title="Delete collection" aria-label="Delete ${escapeHtml(col.name)}">
            ${icon('trash', 12)}
          </button>
        </div>
      </div>
    `;
  }).join('');

  const sortedTags = [...state.tags].sort((a, b) => (stats.byTag[b.id] || 0) - (stats.byTag[a.id] || 0) || a.name.localeCompare(b.name));
  const tagsHtml = sortedTags.map((tag) => {
    const isActive = state.filterTags.includes(tag.id);
    const count = stats.byTag[tag.id] || 0;
    return `
      <button type="button" class="sidebar-tag ${isActive ? 'active' : ''}" data-action="toggle-tag" data-id="${escapeHtml(tag.id)}" title="Filter by #${escapeHtml(tag.name)}">
        <span>#${escapeHtml(tag.name)}</span>
        <span class="tag-count">${count}</span>
      </button>
    `;
  }).join('');

  const settingsActive = state.view === 'settings' && !state.activeResourceId;

  const st = state.storageStatus || {};
  const effectiveSyncState = state.isOnline === false ? 'offline' : (st.syncState || 'local-only');
  const syncLabel = formatSyncStateLabel(effectiveSyncState);
  const backendShort = st.backend === 'indexedDB' ? 'IndexedDB' : 'localStorage';

  return `
    <div class="sidebar-header">
      <div class="brand" data-action="navigate" data-view="library" role="button" tabindex="0" aria-label="Digital Arsenal Library">
        <div class="brand-mark">${icon('brand', 16)}</div>
        <div class="brand-text">
          <span class="brand-name">Digital Arsenal</span>
          <span class="brand-subtitle">Your personal resource library.</span>
        </div>
      </div>
      <button type="button" class="sidebar-collapse-btn" data-action="toggle-sidebar" title="${state.prefs.sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}" aria-label="Toggle sidebar">
        ${icon('panelLeft', 15)}
      </button>
    </div>

    <div class="sidebar-scroll">
      <nav class="sidebar-section" aria-label="Primary navigation">
        ${navHtml}
      </nav>

      <div class="sidebar-section">
        <div class="sidebar-section-header">
          <span class="sidebar-section-title">Collections</span>
          <div class="sidebar-section-actions">
            <button type="button" class="sidebar-icon-action" data-action="new-collection" title="New collection" aria-label="New collection">
              ${icon('plus', 13)}
            </button>
          </div>
        </div>
        ${collectionsHtml || `<div class="nav-label text-muted" style="padding:4px 8px;font-size:11px;">No collections yet</div>`}
      </div>

      <div class="sidebar-section sidebar-tags-section">
        <div class="sidebar-section-header">
          <span class="sidebar-section-title">Tags</span>
          <div class="sidebar-section-actions">
            <button type="button" class="sidebar-icon-action" data-action="manage-tags" title="Create & manage tags" aria-label="Manage tags">
              ${icon('settings', 12)}
            </button>
            <button type="button" class="sidebar-icon-action" data-action="quick-new-tag" title="New tag" aria-label="New tag">
              ${icon('plus', 13)}
            </button>
          </div>
        </div>
        <div class="sidebar-tags">
          ${tagsHtml || `<span class="text-muted" style="font-size:11px;padding:0 2px;">No tags yet</span>`}
        </div>
      </div>
    </div>

    <div class="sidebar-footer">
      <button type="button" class="nav-item ${settingsActive ? 'active' : ''}" data-action="navigate" data-view="settings" title="Data & Settings">
        <span class="nav-icon">${icon('database', 14)}</span>
        <span class="nav-label">Data &amp; Settings</span>
      </button>
      <button type="button" class="sync-status-btn" data-action="navigate" data-view="settings" title="${escapeHtml(`${syncLabel} · ${backendShort} · Cloud sync not connected`)}">
        <span class="sync-dot ${escapeHtml(effectiveSyncState)}"></span>
        <span class="sync-status-text truncate">${escapeHtml(syncLabel)}</span>
      </button>
    </div>
  `;
}

/* ==================== TOP BAR ==================== */
export function renderTopbar(state) {
  const typeOptions = RESOURCE_TYPES.map((t) =>
    `<option value="${t.id}" ${state.filterType === t.id ? 'selected' : ''}>${escapeHtml(t.shortLabel)}</option>`
  ).join('');

  const statusOptions = RESOURCE_STATUSES.map((s) =>
    `<option value="${s.id}" ${state.filterStatus === s.id ? 'selected' : ''}>${escapeHtml(s.label)}</option>`
  ).join('');

  const sortOptions = SORT_OPTIONS.map((o) =>
    `<option value="${o.id}" ${state.sortBy === o.id ? 'selected' : ''}>${escapeHtml(o.label)}</option>`
  ).join('');

  const hasQuery = Boolean(state.searchQuery);

  return `
    <button type="button" class="mobile-menu-btn" data-action="toggle-mobile-sidebar" aria-label="Open navigation menu">
      ${icon('menu', 16)}
    </button>

    <div class="search-box">
      <span class="search-icon">${icon('search', 14)}</span>
      <input
        type="text"
        id="global-search-input"
        class="search-input"
        placeholder="Search resources, tags, technologies and actions..."
        value="${escapeHtml(state.searchQuery)}"
        aria-label="Search resources"
        autocomplete="off"
      />
      ${hasQuery
        ? `<button type="button" class="search-clear-btn" data-action="clear-search" title="Clear search" aria-label="Clear search">${icon('close', 12)}</button>`
        : `<span class="search-kbd" aria-hidden="true">Ctrl + K</span>`}
    </div>

    <div class="topbar-controls">
      ${state.isOnline === false ? `<span class="offline-pill" title="Working offline with cached app shell"><span class="sync-dot offline"></span>Offline</span>` : ''}
      <select class="select-compact hide-sm ${state.filterType ? 'has-value' : ''}" id="filter-type-select" aria-label="Filter by resource type">
        <option value="">All Types</option>
        ${typeOptions}
      </select>

      <select class="select-compact hide-sm ${state.filterStatus ? 'has-value' : ''}" id="filter-status-select" aria-label="Filter by status">
        <option value="">All Status</option>
        ${statusOptions}
      </select>

      <select class="select-compact hide-lg" id="sort-select" aria-label="Sort resources">
        ${sortOptions}
      </select>

      <div class="view-toggle hide-sm" role="group" aria-label="Layout mode">
        <button type="button" class="view-toggle-btn ${state.prefs.viewMode === 'grid' ? 'active' : ''}" data-action="set-view-mode" data-mode="grid" title="Grid view" aria-label="Grid view">
          ${icon('grid', 14)}
        </button>
        <button type="button" class="view-toggle-btn ${state.prefs.viewMode === 'list' ? 'active' : ''}" data-action="set-view-mode" data-mode="list" title="List view" aria-label="List view">
          ${icon('list', 14)}
        </button>
      </div>

      <button type="button" class="btn btn-primary" data-action="open-add-modal">
        ${icon('plus', 14)}
        <span class="btn-label-hide-sm">Add Resource</span>
      </button>
    </div>
  `;
}

/* ==================== RESOURCE CARD & ROW ==================== */
function renderStatusSelect(resource, extraClass = '') {
  const options = RESOURCE_STATUSES.map((s) =>
    `<option value="${s.id}" ${resource.status === s.id ? 'selected' : ''}>${escapeHtml(s.label)}</option>`
  ).join('');
  return `
    <select
      class="status-select status-${resource.status} ${extraClass}"
      data-action="change-status"
      data-id="${escapeHtml(resource.id)}"
      aria-label="Update status for ${escapeHtml(resource.name)}"
    >${options}</select>
  `;
}

function renderCardMeta(resource) {
  if (resource.type === 'github') {
    const langHtml = resource.language
      ? `<span class="card-meta-item"><span class="lang-dot" style="background:${getLanguageColor(resource.language)}"></span>${escapeHtml(resource.language)}</span>`
      : '';
    const starsHtml = resource.stars !== null && resource.stars !== undefined
      ? `<span class="card-meta-item">${icon('star', 11)}${formatCount(resource.stars)}</span>`
      : '';
    const forksHtml = resource.forks !== null && resource.forks !== undefined
      ? `<span class="card-meta-item">${icon('fork', 11)}${formatCount(resource.forks)}</span>`
      : '';
    return `${langHtml}${starsHtml}${forksHtml}`;
  }

  if (resource.type === 'website' || resource.type === 'documentation') {
    const cat = resource.category ? `<span class="card-meta-item">${escapeHtml(resource.category)}</span>` : '';
    const dom = resource.domain ? `<span class="card-meta-item">${escapeHtml(resource.domain)}</span>` : '';
    return `${cat}${dom}`;
  }

  if (resource.type === 'tool') {
    const cat = resource.category ? `<span class="card-meta-item">${escapeHtml(resource.category)}</span>` : '';
    const techs = (resource.supportedTechnologies || []).slice(0, 2).join(' · ');
    return `${cat}${techs ? `<span class="card-meta-item">${escapeHtml(techs)}</span>` : ''}`;
  }

  if (resource.type === 'api') {
    const cat = resource.category ? `<span class="card-meta-item">${escapeHtml(resource.category)}</span>` : '';
    const auth = resource.authType ? `<span class="card-meta-item">${icon('link', 11)}${escapeHtml(resource.authType)}</span>` : '';
    return `${cat}${auth}`;
  }

  // Knowledge
  const cat = resource.category ? `<span class="card-meta-item">${escapeHtml(resource.category)}</span>` : '';
  const techs = (resource.relatedTechnologies || []).slice(0, 2).join(' · ');
  return `${cat}${techs ? `<span class="card-meta-item">${escapeHtml(techs)}</span>` : ''}`;
}

export function renderResourceCard(resource, activeTags = []) {
  const typeInfo = TYPE_MAP[resource.type] || TYPE_MAP.website;
  const isArchived = resource.status === 'archived';
  const isRepo = resource.type === 'github';
  const eyebrowText = isRepo
    ? (resource.owner || 'github.com')
    : (resource.domain || resource.category || typeInfo.label);

  const visibleTags = (resource.tags || []).slice(0, 3);
  const extraTagsCount = Math.max(0, (resource.tags || []).length - 3);
  const tagsHtml = visibleTags.map((t) =>
    `<button type="button" class="tag-pill ${activeTags.includes(t) ? 'active' : ''}" data-action="card-filter-tag" data-id="${escapeHtml(t)}">#${escapeHtml(t)}</button>`
  ).join('') + (extraTagsCount > 0 ? `<span class="tag-pill more">+${extraTagsCount}</span>` : '');

  const dateLabel = isRepo && resource.repoUpdatedAt
    ? formatRelativeDate(resource.repoUpdatedAt)
    : formatRelativeDate(resource.updatedAt || resource.createdAt);

  const extBtn = isValidUrl(resource.url)
    ? `<a href="${safeHref(resource.url)}" target="_blank" rel="noopener noreferrer" class="icon-btn" data-stop-card="true" title="Open external link" aria-label="Open ${escapeHtml(resource.name)} in new tab">${icon('external', 13)}</a>`
    : '';

  return `
    <article
      class="resource-card ${isArchived ? 'is-archived' : ''}"
      data-action="open-resource"
      data-id="${escapeHtml(resource.id)}"
      tabindex="0"
      role="button"
      aria-label="Open ${escapeHtml(resource.name)}"
    >
      <div class="card-header">
        <div class="card-title-wrap">
          <div class="card-eyebrow">
            ${icon(typeInfo.icon, 11)}
            <span>${escapeHtml(eyebrowText)}</span>
          </div>
          <h3 class="card-title ${isRepo ? 'is-mono' : ''}" title="${escapeHtml(resource.name)}">${escapeHtml(resource.name)}</h3>
        </div>
        <div class="card-quick-actions" data-stop-card="true">
          ${extBtn}
          <button type="button" class="icon-btn" data-action="edit-resource" data-id="${escapeHtml(resource.id)}" title="Edit resource" aria-label="Edit ${escapeHtml(resource.name)}">
            ${icon('edit', 13)}
          </button>
          <button type="button" class="icon-btn" data-action="toggle-archive" data-id="${escapeHtml(resource.id)}" title="${isArchived ? `Restore to ${STATUS_MAP[resource.statusBeforeArchive]?.label || 'To Explore'}` : 'Archive resource'}" aria-label="${isArchived ? 'Restore' : 'Archive'} ${escapeHtml(resource.name)}">
            ${icon(isArchived ? 'restore' : 'archive', 13)}
          </button>
        </div>
      </div>

      <p class="card-desc">${escapeHtml(resource.description || 'No description added yet.')}</p>

      <div class="card-meta-row">
        ${renderCardMeta(resource)}
      </div>

      ${tagsHtml ? `<div class="card-tags" data-stop-card="true">${tagsHtml}</div>` : ''}

      <div class="card-footer">
        <div class="card-footer-left" data-stop-card="true">
          ${renderStatusSelect(resource)}
        </div>
        <span class="card-date" title="Updated ${escapeHtml(formatDateTime(resource.updatedAt))}">${escapeHtml(dateLabel)}</span>
      </div>
    </article>
  `;
}

export function renderResourceList(resources, activeTags = []) {
  const header = `
    <div class="resource-row is-header">
      <div>Resource</div>
      <div class="col-type">Type</div>
      <div class="col-desc">Description</div>
      <div class="col-meta">Metadata</div>
      <div class="col-tags">Tags</div>
      <div>Status</div>
      <div style="text-align:right">Actions</div>
    </div>
  `;

  const rows = resources.map((r) => {
    const typeInfo = TYPE_MAP[r.type] || TYPE_MAP.website;
    const isArchived = r.status === 'archived';
    const isRepo = r.type === 'github';
    const sub = isRepo ? (r.owner || 'github.com') : (r.domain || r.category || '—');

    let metaText = '—';
    if (r.type === 'github') {
      const parts = [];
      if (r.language) parts.push(`<span class="lang-dot" style="background:${getLanguageColor(r.language)}"></span><span class="row-meta-text">${escapeHtml(r.language)}</span>`);
      if (r.stars !== null && r.stars !== undefined) parts.push(`<span class="row-meta-text" style="color:var(--text-muted)">· ${formatCount(r.stars)}</span>`);
      metaText = parts.join('') || '—';
    } else if (r.type === 'api') {
      metaText = `<span class="row-meta-text" title="${escapeHtml(r.authType || r.category || 'API')}">${escapeHtml(r.authType || r.category || 'API')}</span>`;
    } else {
      const rawMeta = r.category || r.domain || '—';
      metaText = `<span class="row-meta-text" title="${escapeHtml(rawMeta)}">${escapeHtml(rawMeta)}</span>`;
    }

    const rowVisibleTags = (r.tags || []).slice(0, 1);
    const rowExtraTags = Math.max(0, (r.tags || []).length - 1);
    const tagsHtml = rowVisibleTags.map((t) =>
      `<button type="button" class="tag-pill ${activeTags.includes(t) ? 'active' : ''}" data-action="card-filter-tag" data-id="${escapeHtml(t)}" style="max-width:112px;overflow:hidden;text-overflow:ellipsis;">#${escapeHtml(t)}</button>`
    ).join('') + (rowExtraTags > 0 ? `<span class="tag-pill more">+${rowExtraTags}</span>` : '');

    const extBtn = isValidUrl(r.url)
      ? `<a href="${safeHref(r.url)}" target="_blank" rel="noopener noreferrer" class="icon-btn" title="Open link" aria-label="Open ${escapeHtml(r.name)}">${icon('external', 13)}</a>`
      : '';

    return `
      <div class="resource-row ${isArchived ? 'is-archived' : ''}" data-action="open-resource" data-id="${escapeHtml(r.id)}" tabindex="0" role="button">
        <div class="row-primary">
          <span class="row-name ${isRepo ? 'is-mono' : ''}">${escapeHtml(r.name)}</span>
          <span class="row-sub">${escapeHtml(sub)}</span>
        </div>
        <div class="col-type">
          <span class="type-badge type-${r.type}">${escapeHtml(typeInfo.shortLabel)}</span>
        </div>
        <div class="row-desc col-desc">${escapeHtml(r.description || '—')}</div>
        <div class="row-meta col-meta">${metaText}</div>
        <div class="row-tags col-tags" data-stop-card="true">${tagsHtml}</div>
        <div data-stop-card="true">${renderStatusSelect(r)}</div>
        <div class="row-actions" data-stop-card="true">
          ${extBtn}
          <button type="button" class="icon-btn" data-action="edit-resource" data-id="${escapeHtml(r.id)}" title="Edit" aria-label="Edit ${escapeHtml(r.name)}">${icon('edit', 13)}</button>
          <button type="button" class="icon-btn" data-action="toggle-archive" data-id="${escapeHtml(r.id)}" title="${isArchived ? 'Restore' : 'Archive'}" aria-label="${isArchived ? 'Restore' : 'Archive'} ${escapeHtml(r.name)}">${icon(isArchived ? 'restore' : 'archive', 13)}</button>
        </div>
      </div>
    `;
  }).join('');

  return `<div class="resource-list">${header}${rows}</div>`;
}

export function renderResourceCollection(resources, viewMode, activeTags = []) {
  if (viewMode === 'list') {
    return renderResourceList(resources, activeTags);
  }
  return `<div class="resource-grid">${resources.map((r) => renderResourceCard(r, activeTags)).join('')}</div>`;
}

/* ==================== DASHBOARD VIEW ==================== */
export function renderDashboard(state, stats) {
  const { recentlyAdded, continueExploring, recentlyViewed } = getDashboardSlices(state.resources);

  const statCards = [
    { label: 'Total Resources', value: stats.total, icon: 'library', action: 'navigate', view: 'library' },
    { label: 'GitHub Repos', value: stats.byType.github, icon: 'github', action: 'quick-filter', filterType: 'github' },
    { label: 'Websites', value: stats.byType.website, icon: 'globe', action: 'quick-filter', filterType: 'website' },
    { label: 'To Explore', value: stats.byStatus['to-explore'], icon: 'compass', action: 'quick-filter', filterStatus: 'to-explore' },
    { label: 'Explored', value: stats.byStatus.explored, icon: 'check', action: 'quick-filter', filterStatus: 'explored' },
    { label: 'Useful', value: stats.byStatus.useful, icon: 'sparkles', action: 'quick-filter', filterStatus: 'useful', accent: true }
  ];

  const statsHtml = statCards.map((s) => `
    <button
      type="button"
      class="stat-card ${s.accent ? 'accent' : ''}"
      data-action="${s.action}"
      ${s.view ? `data-view="${s.view}"` : ''}
      ${s.filterType ? `data-type="${s.filterType}"` : ''}
      ${s.filterStatus ? `data-status="${s.filterStatus}"` : ''}
    >
      <span class="stat-label">${escapeHtml(s.label)} ${icon(s.icon, 13)}</span>
      <span class="stat-value">${s.value}</span>
    </button>
  `).join('');

  // Top collections breakdown
  const maxCol = Math.max(1, ...state.collections.map((c) => stats.byCollection[c.id] || 0));
  const collectionRows = [...state.collections]
    .sort((a, b) => (stats.byCollection[b.id] || 0) - (stats.byCollection[a.id] || 0))
    .slice(0, 6)
    .map((c) => {
      const cnt = stats.byCollection[c.id] || 0;
      const pct = Math.round((cnt / maxCol) * 100);
      return `
        <div class="breakdown-row" data-action="select-collection" data-id="${escapeHtml(c.id)}" role="button" tabindex="0">
          <span class="breakdown-name">${escapeHtml(c.name)}</span>
          <div class="breakdown-bar-track"><div class="breakdown-bar-fill" style="width:${pct}%"></div></div>
          <span class="breakdown-count">${cnt}</span>
        </div>
      `;
    }).join('');

  const lifecycleRows = RESOURCE_STATUSES.map((s) => {
    const cnt = stats.byStatus[s.id] || 0;
    const pct = stats.total ? Math.round((cnt / stats.total) * 100) : 0;
    return `
      <div class="breakdown-row" data-action="quick-filter" data-status="${s.id}" role="button" tabindex="0">
        <span class="breakdown-name" style="display:flex;align-items:center;gap:6px;">
          <span class="status-dot" style="background:var(--status-${s.id})"></span>
          ${escapeHtml(s.label)}
        </span>
        <div class="breakdown-bar-track"><div class="breakdown-bar-fill" style="width:${pct}%;background:var(--status-${s.id});opacity:0.85;"></div></div>
        <span class="breakdown-count">${cnt}</span>
      </div>
    `;
  }).join('');

  return `
    <div class="view-header">
      <div class="view-title-group">
        <div class="view-breadcrumb">DIGITAL ARSENAL / OVERVIEW</div>
        <h1 class="view-title">Command Centre</h1>
        <p class="view-subtitle">Organise, understand, and revisit your technical discoveries.</p>
      </div>
      <div class="view-header-meta">
        <span class="results-count">${stats.byStatus.inbox} in Inbox · ${stats.byStatus.archived} archived</span>
      </div>
    </div>

    <div class="stats-grid">${statsHtml}</div>

    <div class="quick-actions-bar">
      <span class="quick-actions-label">Quick Actions</span>
      <button type="button" class="btn btn-primary btn-sm" data-action="open-add-modal">${icon('plus', 13)} Add Resource</button>
      <button type="button" class="btn btn-sm" data-action="navigate" data-view="library">${icon('library', 13)} Browse Library</button>
      <button type="button" class="btn btn-sm" data-action="explore-random">${icon('shuffle', 13)} Explore Random Resource</button>
      <button type="button" class="btn btn-sm" data-action="navigate" data-view="inbox">${icon('inbox', 13)} Open Inbox (${stats.byStatus.inbox})</button>
    </div>

    <section class="dashboard-section">
      <div class="section-header">
        <h2 class="section-title">Continue Exploring <span class="section-count">${stats.byStatus['to-explore']}</span></h2>
        <button type="button" class="btn btn-ghost btn-sm" data-action="quick-filter" data-status="to-explore">View all ${icon('arrowRight', 12)}</button>
      </div>
      ${continueExploring.length
        ? `<div class="resource-grid">${continueExploring.map((r) => renderResourceCard(r, state.filterTags)).join('')}</div>`
        : `<div class="empty-state" style="padding:26px;"><p>Nothing queued with <strong>To Explore</strong> status right now.</p></div>`}
    </section>

    <section class="dashboard-section">
      <div class="section-header">
        <h2 class="section-title">Recently Added <span class="section-count">${stats.total}</span></h2>
        <button type="button" class="btn btn-ghost btn-sm" data-action="navigate" data-view="library">Browse all ${icon('arrowRight', 12)}</button>
      </div>
      ${recentlyAdded.length
        ? `<div class="resource-grid">${recentlyAdded.map((r) => renderResourceCard(r, state.filterTags)).join('')}</div>`
        : renderEmptyState('No resources yet', 'Add your first GitHub repo, tool, website, API, or technical note.', false)}
    </section>

    <section class="dashboard-section">
      <div class="section-header">
        <h2 class="section-title">Recently Viewed <span class="section-count">${stats.recentlyViewedCount}</span></h2>
        <button type="button" class="btn btn-ghost btn-sm" data-action="navigate" data-view="recent">Open history ${icon('arrowRight', 12)}</button>
      </div>
      ${recentlyViewed.length
        ? `<div class="resource-grid">${recentlyViewed.map((r) => renderResourceCard(r, state.filterTags)).join('')}</div>`
        : `<div class="empty-state" style="padding:24px;"><p>Open any resource card to build your recently viewed trail.</p></div>`}
    </section>

    <div class="dashboard-split">
      <div class="panel">
        <div class="panel-title"><span>Top Collections</span><span class="results-count">${state.collections.length} total</span></div>
        <div class="breakdown-list">${collectionRows}</div>
      </div>
      <div class="panel">
        <div class="panel-title"><span>Lifecycle Breakdown</span><span class="results-count">${stats.total} resources</span></div>
        <div class="breakdown-list">${lifecycleRows}</div>
      </div>
    </div>
  `;
}

/* ==================== LIBRARY / INBOX / RECENT VIEW ==================== */
export function renderLibraryView(state, filteredResources, stats) {
  const activeCol = state.filterCollection
    ? state.collections.find((c) => c.id === state.filterCollection)
    : null;

  let breadcrumb = 'DIGITAL ARSENAL / ALL RESOURCES';
  let title = 'All Resources';
  let subtitle = 'Your complete searchable technical library.';

  if (state.view === 'inbox') {
    breadcrumb = 'DIGITAL ARSENAL / INBOX';
    title = 'Inbox';
    subtitle = 'Recently captured resources awaiting triage, tagging, and review.';
  } else if (state.view === 'recent') {
    breadcrumb = 'DIGITAL ARSENAL / RECENTLY VIEWED';
    title = 'Recently Viewed';
    subtitle = 'Resources you opened most recently, ready to pick back up.';
  } else if (activeCol) {
    breadcrumb = 'DIGITAL ARSENAL / COLLECTIONS';
    title = activeCol.name;
    subtitle = activeCol.description || `Resources filed under ${activeCol.name}.`;
  }

  // Status quick tabs (only on All Resources / Collection)
  const showStatusTabs = state.view === 'library';
  const statusTabsHtml = showStatusTabs
    ? `<div class="filter-tabs">
        <button type="button" class="status-tab ${!state.filterStatus ? 'active' : ''}" data-action="set-status-filter" data-status="">
          Active <span class="status-tab-count">${stats.activeCount}</span>
        </button>
        ${RESOURCE_STATUSES.map((s) => `
          <button type="button" class="status-tab ${state.filterStatus === s.id ? 'active' : ''}" data-action="set-status-filter" data-status="${s.id}">
            <span class="status-dot" style="background:var(--status-${s.id})"></span>
            ${escapeHtml(s.label)}
            <span class="status-tab-count">${stats.byStatus[s.id] || 0}</span>
          </button>
        `).join('')}
      </div>`
    : `<div class="filter-tabs"><span class="results-count">${filteredResources.length} item${filteredResources.length === 1 ? '' : 's'} shown</span></div>`;

  const languageOptions = stats.languages.map((lang) =>
    `<option value="${escapeHtml(lang)}" ${state.filterLanguage === lang ? 'selected' : ''}>${escapeHtml(lang)}</option>`
  ).join('');

  const filtersActive = hasActiveFilters(state);

  // Active filter chips
  const chips = [];
  if (state.searchQuery.trim()) {
    chips.push({ label: `search: "${state.searchQuery.trim()}"`, action: 'clear-search' });
  }
  if (state.filterType) {
    chips.push({ label: `type: ${TYPE_MAP[state.filterType]?.shortLabel || state.filterType}`, action: 'remove-filter', key: 'filterType' });
  }
  if (state.filterStatus) {
    chips.push({ label: `status: ${STATUS_MAP[state.filterStatus]?.label || state.filterStatus}`, action: 'remove-filter', key: 'filterStatus' });
  }
  if (activeCol) {
    chips.push({ label: `collection: ${activeCol.name}`, action: 'remove-filter', key: 'filterCollection' });
  }
  if (state.filterLanguage) {
    chips.push({ label: `lang: ${state.filterLanguage}`, action: 'remove-filter', key: 'filterLanguage' });
  }
  for (const tid of state.filterTags) {
    chips.push({ label: `#${tid}`, action: 'toggle-tag', id: tid });
  }

  const chipsHtml = filtersActive
    ? `<div class="active-filters-bar">
        ${chips.map((c) => `
          <span class="filter-chip">
            ${escapeHtml(c.label)}
            <button type="button" data-action="${c.action}" ${c.key ? `data-key="${c.key}"` : ''} ${c.id ? `data-id="${escapeHtml(c.id)}"` : ''} aria-label="Remove filter ${escapeHtml(c.label)}">
              ${icon('close', 11)}
            </button>
          </span>
        `).join('')}
        <button type="button" class="btn btn-ghost btn-sm" data-action="clear-filters">Clear Filters</button>
      </div>`
    : '';

  const baseCount = state.view === 'inbox'
    ? stats.byStatus.inbox
    : state.view === 'recent'
      ? stats.recentlyViewedCount
      : (state.filterStatus === 'archived' ? stats.byStatus.archived : stats.activeCount);

  let emptyTitle = 'Library is empty';
  let emptyMessage = 'Add a GitHub repo, website, developer tool, API, or knowledge note to get started.';
  let emptySecondary = null;

  if (state.view === 'inbox' && !filtersActive) {
    emptyTitle = 'Inbox is clear';
    emptyMessage = 'Quick-captured resources land here until you tag and classify them.';
    emptySecondary = { label: 'Browse Library', action: 'navigate', view: 'library' };
  } else if (state.view === 'recent' && !filtersActive) {
    emptyTitle = 'No recently viewed items';
    emptyMessage = 'Click any resource card to open its detailed view and track your history.';
    emptySecondary = { label: 'Browse Library', action: 'navigate', view: 'library' };
  } else if (state.filterStatus === 'archived' && !state.searchQuery.trim() && !state.filterType && !state.filterCollection && !state.filterLanguage && state.filterTags.length === 0) {
    emptyTitle = 'No archived resources';
    emptyMessage = 'Archived resources remain safely stored here and remember their previous status when restored.';
    emptySecondary = { label: 'Show Active Resources', action: 'clear-filters' };
  } else if (activeCol && !state.searchQuery.trim() && !state.filterType && !state.filterStatus && !state.filterLanguage && state.filterTags.length === 0) {
    emptyTitle = `No active resources in ${activeCol.name}`;
    emptyMessage = 'Add a resource to this collection or browse all resources to assign existing items.';
    emptySecondary = { label: 'Browse All Resources', action: 'clear-filters' };
  } else if (filtersActive) {
    emptyTitle = 'No matching resources';
    emptyMessage = 'Try removing a filter, loosening your search query, or clearing all filters.';
    emptySecondary = { label: 'Clear Filters', action: 'clear-filters' };
  }

  return `
    <div class="view-header">
      <div class="view-title-group">
        <div class="view-breadcrumb">${escapeHtml(breadcrumb)}</div>
        <h1 class="view-title">${escapeHtml(title)}</h1>
        <p class="view-subtitle">${escapeHtml(subtitle)}</p>
      </div>
      <div class="view-header-meta">
        <span class="results-count">${filteredResources.length} of ${baseCount} matching${state.view === 'library' && !state.filterStatus && stats.byStatus.archived > 0 ? ` · ${stats.byStatus.archived} archived` : ''}</span>
        ${activeCol ? `
          <button type="button" class="btn btn-sm" data-action="edit-collection" data-id="${escapeHtml(activeCol.id)}">${icon('edit', 12)} Rename</button>
          <button type="button" class="btn btn-sm btn-danger" data-action="delete-collection" data-id="${escapeHtml(activeCol.id)}">${icon('trash', 12)}</button>
        ` : ''}
      </div>
    </div>

    <div class="filter-bar">
      ${statusTabsHtml}
      <div class="filter-bar-right">
        <select class="select-compact select-xs ${state.filterLanguage ? 'has-value' : ''}" id="filter-language-select" aria-label="Filter by programming language">
          <option value="">All Languages</option>
          ${languageOptions}
        </select>
        ${filtersActive ? `<button type="button" class="btn btn-sm" data-action="clear-filters">${icon('close', 12)} Clear Filters</button>` : ''}
      </div>
    </div>

    ${chipsHtml}

    ${filteredResources.length > 0
      ? renderResourceCollection(filteredResources, state.prefs.viewMode, state.filterTags)
      : renderEmptyState(emptyTitle, emptyMessage, emptySecondary)}
  `;
}

function renderEmptyState(title, message, secondaryAction = null) {
  let secondaryBtn = '';
  if (secondaryAction === true) {
    secondaryBtn = `<button type="button" class="btn btn-sm" data-action="clear-filters">Clear Filters</button>`;
  } else if (secondaryAction && typeof secondaryAction === 'object') {
    secondaryBtn = `<button type="button" class="btn btn-sm" data-action="${escapeHtml(secondaryAction.action)}" ${secondaryAction.view ? `data-view="${escapeHtml(secondaryAction.view)}"` : ''}>${escapeHtml(secondaryAction.label)}</button>`;
  }
  return `
    <div class="empty-state">
      <div class="empty-state-icon">${icon('search', 18)}</div>
      <h3>${escapeHtml(title)}</h3>
      <p>${escapeHtml(message)}</p>
      <div class="empty-state-actions">
        ${secondaryBtn}
        <button type="button" class="btn btn-primary btn-sm" data-action="open-add-modal">${icon('plus', 13)} Add Resource</button>
      </div>
    </div>
  `;
}

/* ==================== DISCOVERY VIEW ==================== */
export function renderDiscoveryView(state) {
  const { unexplored, stale, recentlyArchived } = getDiscoverySlices(state.resources);
  const spotlight = state.resources.find((r) => r.id === state.discoverySpotlightId) || state.resources[0] || null;
  const related = spotlight ? getRelatedResources(spotlight, state.resources, 4) : [];

  const spotlightHtml = spotlight ? (() => {
    const typeInfo = TYPE_MAP[spotlight.type] || TYPE_MAP.website;
    const isRepo = spotlight.type === 'github';
    const tags = (spotlight.tags || []).map((t) =>
      `<button type="button" class="tag-pill" data-action="card-filter-tag" data-id="${escapeHtml(t)}">#${escapeHtml(t)}</button>`
    ).join('');
    return `
      <div class="spotlight-card">
        <div class="spotlight-eyebrow">
          <span class="spotlight-label">${icon('shuffle', 12)} Random Resource from Your Library</span>
          <div style="display:flex;align-items:center;gap:6px;">
            <span class="type-badge type-${spotlight.type}">${escapeHtml(typeInfo.shortLabel)}</span>
            <span class="status-badge status-${spotlight.status}"><span class="status-dot"></span>${escapeHtml(STATUS_MAP[spotlight.status]?.label || spotlight.status)}</span>
          </div>
        </div>
        <h2 class="spotlight-title ${isRepo ? 'is-mono' : ''}">${escapeHtml(getResourceDisplaySlug(spotlight))}</h2>
        <p class="spotlight-desc">${escapeHtml(spotlight.description || 'No overview added yet.')}</p>
        ${spotlight.whySaved ? `<div class="spotlight-why"><strong>Why you saved it:</strong> ${escapeHtml(spotlight.whySaved)}</div>` : ''}
        ${tags ? `<div class="card-tags" style="margin-bottom:14px;">${tags}</div>` : ''}
        <div class="spotlight-actions">
          <button type="button" class="btn btn-primary btn-sm" data-action="open-resource" data-id="${escapeHtml(spotlight.id)}">Open Resource ${icon('arrowRight', 13)}</button>
          <button type="button" class="btn btn-sm" data-action="shuffle-discovery">${icon('shuffle', 13)} Shuffle Another</button>
          ${isValidUrl(spotlight.url) ? `<a href="${safeHref(spotlight.url)}" target="_blank" rel="noopener noreferrer" class="btn btn-sm">${icon('external', 13)} Open URL</a>` : ''}
          ${spotlight.status !== 'explored' && spotlight.status !== 'useful'
            ? `<button type="button" class="btn btn-sm" data-action="mark-explored" data-id="${escapeHtml(spotlight.id)}">${icon('check', 13)} Mark Explored</button>`
            : ''}
        </div>
      </div>
    `;
  })() : renderEmptyState('Nothing to discover yet', 'Add resources to your library to unlock random rediscovery.', false);

  return `
    <div class="view-header">
      <div class="view-title-group">
        <div class="view-breadcrumb">DIGITAL ARSENAL / DISCOVER</div>
        <h1 class="view-title">Discover &amp; Revisit</h1>
        <p class="view-subtitle">Surface forgotten gems, unexplored saves, and connected knowledge from your own library.</p>
      </div>
      <div class="view-header-meta">
        <button type="button" class="btn btn-sm" data-action="shuffle-discovery">${icon('shuffle', 13)} Random Resource</button>
      </div>
    </div>

    ${spotlightHtml}

    ${related.length ? `
      <section class="dashboard-section">
        <div class="section-header">
          <h2 class="section-title">Related to ${escapeHtml(spotlight.name)} <span class="section-count">${related.length}</span></h2>
        </div>
        <div class="resource-grid">
          ${related.map((entry) => renderResourceCard(entry.resource, state.filterTags)).join('')}
        </div>
      </section>
    ` : ''}

    <section class="dashboard-section">
      <div class="section-header">
        <h2 class="section-title">Unexplored Resources <span class="section-count">${unexplored.length}</span></h2>
        <button type="button" class="btn btn-ghost btn-sm" data-action="quick-filter" data-status="to-explore">Filter To Explore ${icon('arrowRight', 12)}</button>
      </div>
      ${unexplored.length
        ? `<div class="resource-grid">${unexplored.slice(0, 8).map((r) => renderResourceCard(r, state.filterTags)).join('')}</div>`
        : `<div class="empty-state" style="padding:24px;"><p>Every active resource has been explored. Nice work.</p></div>`}
    </section>

    <section class="dashboard-section">
      <div class="section-header">
        <h2 class="section-title">Not Visited Recently <span class="section-count">${stale.length}</span></h2>
      </div>
      ${stale.length
        ? `<div class="resource-grid">${stale.map((r) => renderResourceCard(r, state.filterTags)).join('')}</div>`
        : `<div class="empty-state" style="padding:24px;"><p>No stale resources found.</p></div>`}
    </section>

    <section class="dashboard-section">
      <div class="section-header">
        <h2 class="section-title">Recently Archived <span class="section-count">${recentlyArchived.length}</span></h2>
        ${recentlyArchived.length ? `<button type="button" class="btn btn-ghost btn-sm" data-action="quick-filter" data-status="archived">View all archived ${icon('arrowRight', 12)}</button>` : ''}
      </div>
      ${recentlyArchived.length
        ? `<div class="resource-grid">${recentlyArchived.slice(0, 4).map((r) => renderResourceCard(r, state.filterTags)).join('')}</div>`
        : `<div class="empty-state" style="padding:24px;"><p>No archived resources yet.</p></div>`}
    </section>
  `;
}

/* ==================== RESOURCE DETAIL VIEW ==================== */
export function renderDetailView(state, resource) {
  if (!resource) {
    return `
      <div class="empty-state">
        <h3>Resource not found</h3>
        <p>This resource may have been deleted or moved.</p>
        <div class="empty-state-actions">
          <button type="button" class="btn btn-primary btn-sm" data-action="close-detail">${icon('arrowLeft', 13)} Back to Library</button>
        </div>
      </div>
    `;
  }

  const typeInfo = TYPE_MAP[resource.type] || TYPE_MAP.website;
  const isRepo = resource.type === 'github';
  const isArchived = resource.status === 'archived';
  const related = getRelatedResources(resource, state.resources, 8);
  const manualIds = new Set(resource.relatedIds || []);

  // Candidate options for manual linking
  const linkCandidates = state.resources
    .filter((r) => r.id !== resource.id && !manualIds.has(r.id))
    .sort((a, b) => a.name.localeCompare(b.name));

  const collectionNames = (resource.collections || []).map((cid) => {
    const col = state.collections.find((c) => c.id === cid);
    return col
      ? `<button type="button" class="tag-pill" data-action="select-collection" data-id="${escapeHtml(col.id)}">${escapeHtml(col.name)}</button>`
      : `<span class="tag-pill">${escapeHtml(cid)}</span>`;
  }).join('');

  const tagsHtml = (resource.tags || []).map((t) =>
    `<button type="button" class="tag-pill" data-action="card-filter-tag" data-id="${escapeHtml(t)}">#${escapeHtml(t)}</button>`
  ).join('');

  // Type-specific metadata pairs
  const metaPairs = [];
  metaPairs.push({ k: 'Type', v: typeInfo.label });
  if (isRepo) {
    if (resource.owner) metaPairs.push({ k: 'Owner', v: resource.owner });
    if (resource.language) metaPairs.push({ k: 'Language', v: `<span style="display:inline-flex;align-items:center;gap:5px;"><span class="lang-dot" style="background:${getLanguageColor(resource.language)}"></span>${escapeHtml(resource.language)}</span>`, raw: true });
    if (resource.stars !== null && resource.stars !== undefined) metaPairs.push({ k: 'Stars', v: resource.stars.toLocaleString() });
    if (resource.forks !== null && resource.forks !== undefined) metaPairs.push({ k: 'Forks', v: resource.forks.toLocaleString() });
    if (resource.repoUpdatedAt) metaPairs.push({ k: 'Repo Updated', v: formatDateShort(resource.repoUpdatedAt) });
    if ((resource.topics || []).length) metaPairs.push({ k: 'Topics', v: resource.topics.join(', ') });
  } else if (resource.type === 'website' || resource.type === 'documentation') {
    if (resource.domain) metaPairs.push({ k: 'Domain', v: resource.domain });
    if (resource.category) metaPairs.push({ k: 'Category', v: resource.category });
  } else if (resource.type === 'tool') {
    if (resource.domain) metaPairs.push({ k: 'Domain', v: resource.domain });
    if (resource.category) metaPairs.push({ k: 'Category', v: resource.category });
    if ((resource.supportedTechnologies || []).length) metaPairs.push({ k: 'Technologies', v: resource.supportedTechnologies.join(', ') });
  } else if (resource.type === 'api') {
    if (resource.domain) metaPairs.push({ k: 'Domain', v: resource.domain });
    if (resource.category) metaPairs.push({ k: 'Category', v: resource.category });
    if (resource.authType) metaPairs.push({ k: 'Auth Type', v: resource.authType });
    if ((resource.supportedTechnologies || []).length) metaPairs.push({ k: 'Technologies', v: resource.supportedTechnologies.join(', ') });
  } else if (resource.type === 'knowledge') {
    if (resource.category) metaPairs.push({ k: 'Main Category', v: resource.category });
    if ((resource.relatedTechnologies || []).length) metaPairs.push({ k: 'Technologies', v: resource.relatedTechnologies.join(', ') });
  }
  if (resource.status === 'archived') {
    const restoreLabel = STATUS_MAP[resource.statusBeforeArchive]?.label || 'To Explore (default)';
    metaPairs.push({ k: 'Restores To', v: restoreLabel });
  }
  metaPairs.push({ k: 'ID', v: resource.id });

  const activityItems = [...(resource.activity || [])].reverse().slice(0, 8);

  return `
    <div class="detail-page">
      <div class="detail-topbar">
        <button type="button" class="btn btn-sm" data-action="close-detail">${icon('arrowLeft', 13)} Back</button>
        <span class="results-count">Updated ${escapeHtml(formatRelativeDate(resource.updatedAt))}</span>
      </div>

      <div class="detail-header-card">
        <div class="detail-badges">
          <span class="type-badge type-${resource.type}">${icon(typeInfo.icon, 11)} ${escapeHtml(typeInfo.label)}</span>
          ${renderStatusSelect(resource, 'detail-status-select')}
          ${resource.status !== 'useful' && resource.status !== 'archived'
            ? `<button type="button" class="btn btn-sm" data-action="mark-useful" data-id="${escapeHtml(resource.id)}">${icon('sparkles', 12)} Mark Useful</button>`
            : ''}
        </div>

        <div class="detail-title-row">
          <div style="min-width:0;flex:1;">
            <h1 class="detail-title ${isRepo ? 'is-mono' : ''}">${escapeHtml(getResourceDisplaySlug(resource))}</h1>
            ${resource.url ? `<div class="detail-subline">${escapeHtml(resource.url)}</div>` : ''}
          </div>
          <div class="detail-actions">
            ${isValidUrl(resource.url) ? `<a href="${safeHref(resource.url)}" target="_blank" rel="noopener noreferrer" class="btn btn-primary btn-sm">${icon('external', 13)} Open External</a>` : ''}
            <button type="button" class="btn btn-sm" data-action="edit-resource" data-id="${escapeHtml(resource.id)}">${icon('edit', 13)} Edit</button>
            <button type="button" class="btn btn-sm" data-action="toggle-archive" data-id="${escapeHtml(resource.id)}">${icon(isArchived ? 'restore' : 'archive', 13)} ${isArchived ? 'Restore' : 'Archive'}</button>
            <button type="button" class="btn btn-sm btn-danger" data-action="delete-resource" data-id="${escapeHtml(resource.id)}" title="Delete resource" aria-label="Delete resource">${icon('trash', 13)}</button>
          </div>
        </div>
      </div>

      <div class="detail-layout">
        <div class="detail-main">
          <section class="detail-section">
            <div class="detail-section-header">
              <h2 class="detail-section-title">${icon('book', 12)} Overview</h2>
              <span class="detail-source-tag">Reference Description</span>
            </div>
            <p class="detail-prose ${resource.description ? '' : 'muted'}">${escapeHtml(resource.description || 'No overview added yet. Click Edit to add a reference description.')}</p>
          </section>

          <section class="detail-section">
            <div class="detail-section-header">
              <h2 class="detail-section-title">${icon('alert', 12)} Problem It Solves</h2>
            </div>
            <p class="detail-prose ${resource.problemSolves ? '' : 'muted'}">${escapeHtml(resource.problemSolves || 'Not documented yet — add the specific problem or friction this resource addresses.')}</p>
          </section>

          <section class="detail-section">
            <div class="detail-section-header">
              <h2 class="detail-section-title">${icon('compass', 12)} When Should I Use It?</h2>
            </div>
            ${(resource.useCases || []).length
              ? `<ul class="use-cases-list">${resource.useCases.map((u) => `<li class="use-case-item"><span class="use-case-bullet">›</span><span>${escapeHtml(u)}</span></li>`).join('')}</ul>`
              : `<p class="detail-prose muted">No practical use cases listed yet.</p>`}
          </section>

          ${resource.gettingStarted ? `
            <section class="detail-section">
              <div class="detail-section-header">
                <h2 class="detail-section-title">${icon('api', 12)} Getting Started</h2>
                <button type="button" class="btn btn-sm btn-ghost" data-action="copy-text" data-text="${escapeHtml(resource.gettingStarted)}">${icon('copy', 12)} Copy</button>
              </div>
              <pre class="getting-started-box">${escapeHtml(resource.gettingStarted)}</pre>
            </section>
          ` : ''}

          <section class="detail-section">
            <div class="detail-section-header">
              <h2 class="detail-section-title">${icon('star', 12)} ${resource.type === 'knowledge' ? 'Why This Matters' : 'Why I Saved This'}</h2>
              <span class="detail-source-tag personal">Original Context</span>
            </div>
            <p class="detail-prose ${resource.whySaved ? '' : 'muted'}">${escapeHtml(resource.whySaved || 'No reason captured yet. Recording why you saved it helps future you decide whether it still matters.')}</p>
          </section>

          ${renderDetailIntelligenceSection(state, resource)}

          <section class="detail-section">
            <div class="detail-section-header">
              <h2 class="detail-section-title">${icon('note', 12)} Personal Notes</h2>
              <span class="detail-source-tag personal">Private · Never Overwritten</span>
            </div>
            <textarea
              id="detail-personal-notes"
              class="notes-textarea"
              placeholder="Write your own observations, benchmarks, gotchas, commands, or verdict..."
              data-resource-id="${escapeHtml(resource.id)}"
            >${escapeHtml(resource.personalNotes || '')}</textarea>
            <div class="notes-footer">
              <span class="form-hint" id="notes-status-hint">Stored separately from reference description · Ctrl + S to save</span>
              <button type="button" class="btn btn-primary btn-sm" data-action="save-notes" data-id="${escapeHtml(resource.id)}">${icon('check', 13)} Save Notes</button>
            </div>
          </section>

          <section class="detail-section">
            <div class="detail-section-header">
              <h2 class="detail-section-title">${icon('link', 12)} Related Resources</h2>
              <span class="results-count">${related.length} connected</span>
            </div>
            ${related.length
              ? `<div class="related-grid">
                  ${related.map((entry) => `
                    <div class="related-mini-card" data-action="open-resource" data-id="${escapeHtml(entry.resource.id)}" role="button" tabindex="0">
                      <div class="related-mini-top">
                        <span class="type-badge type-${entry.resource.type}">${escapeHtml(TYPE_MAP[entry.resource.type]?.shortLabel || entry.resource.type)}</span>
                        ${entry.manual ? `<button type="button" class="icon-btn" style="width:20px;height:20px;" data-stop-card="true" data-action="unlink-related" data-source="${escapeHtml(resource.id)}" data-target="${escapeHtml(entry.resource.id)}" title="Remove manual link">${icon('close', 11)}</button>` : ''}
                      </div>
                      <div class="related-mini-title">${escapeHtml(getResourceDisplaySlug(entry.resource))}</div>
                      <div class="related-mini-reason">${escapeHtml(entry.reasons.join(' · '))}</div>
                    </div>
                  `).join('')}
                </div>`
              : `<p class="detail-prose muted">No related resources detected yet. Share tags or link one manually below.</p>`}

            ${linkCandidates.length ? `
              <div class="link-related-bar">
                <select class="select-compact select-xs" id="link-related-select" style="flex:1;min-width:0;">
                  <option value="">Link another resource manually...</option>
                  ${linkCandidates.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(getResourceDisplaySlug(c))}</option>`).join('')}
                </select>
                <button type="button" class="btn btn-sm" data-action="link-related" data-id="${escapeHtml(resource.id)}">${icon('plus', 12)} Link</button>
              </div>
            ` : ''}
          </section>
        </div>

        <aside class="detail-aside">
          <div class="detail-section">
            <div class="detail-section-header">
              <h2 class="detail-section-title">Metadata</h2>
            </div>
            <div class="meta-table">
              ${metaPairs.map((p) => `
                <div class="meta-pair">
                  <span class="meta-key">${escapeHtml(p.k)}</span>
                  <span class="meta-val">${p.raw ? p.v : escapeHtml(p.v)}</span>
                </div>
              `).join('')}
            </div>
          </div>

          <div class="detail-section">
            <div class="detail-section-header">
              <h2 class="detail-section-title">Collections</h2>
            </div>
            <div class="card-tags" style="flex-wrap:wrap;margin-bottom:0;">
              ${collectionNames || `<span class="form-hint">Unassigned</span>`}
            </div>
          </div>

          <div class="detail-section">
            <div class="detail-section-header">
              <h2 class="detail-section-title">Tags</h2>
            </div>
            <div class="card-tags" style="flex-wrap:wrap;margin-bottom:0;">
              ${tagsHtml || `<span class="form-hint">No tags assigned</span>`}
            </div>
          </div>

          <div class="detail-section">
            <div class="detail-section-header">
              <h2 class="detail-section-title">Activity</h2>
            </div>
            <div class="meta-table" style="margin-bottom:12px;">
              <div class="meta-pair"><span class="meta-key">Date Added</span><span class="meta-val">${escapeHtml(formatDateShort(resource.createdAt))}</span></div>
              <div class="meta-pair"><span class="meta-key">Last Opened</span><span class="meta-val">${escapeHtml(formatRelativeDate(resource.lastViewedAt))}</span></div>
              <div class="meta-pair"><span class="meta-key">Last Explored</span><span class="meta-val">${escapeHtml(resource.lastExploredAt ? formatDateShort(resource.lastExploredAt) : 'Not yet')}</span></div>
            </div>
            <div class="activity-list">
              ${activityItems.map((item, idx) => `
                <div class="activity-item">
                  <span class="activity-dot ${idx === 0 ? 'accent' : ''}"></span>
                  <div>
                    <span>${escapeHtml(item.message)}</span>
                    <span class="activity-time">${escapeHtml(formatDateTime(item.timestamp))}</span>
                  </div>
                </div>
              `).join('')}
            </div>
          </div>
        </aside>
      </div>
    </div>
  `;
}

/* ==================== SETTINGS & DATA VIEW ==================== */
export function renderSettingsView(state, storageInfo) {
  const stats = computeLibraryStats(state.resources, state.collections, state.tags);

  return `
    <div class="view-header">
      <div class="view-title-group">
        <div class="view-breadcrumb">DIGITAL ARSENAL / DATA &amp; SETTINGS</div>
        <h1 class="view-title">Data &amp; Storage</h1>
        <p class="view-subtitle">Export backups, import validated JSON libraries, manage taxonomy, or reset to demo data.</p>
      </div>
    </div>

    <div class="settings-grid">
      ${renderGitHubConnectionCard(state)}

      <div class="settings-card">
        <h3>${icon('download', 15)} Export Library</h3>
        <p>Download your complete library (resources, collections, tags, notes, and activity logs) as a single structured JSON backup file.</p>
        <div class="meta-table" style="margin-top:4px;">
          <div class="meta-pair"><span class="meta-key">Resources</span><span class="meta-val">${stats.total}</span></div>
          <div class="meta-pair"><span class="meta-key">Collections</span><span class="meta-val">${state.collections.length}</span></div>
          <div class="meta-pair"><span class="meta-key">Tags</span><span class="meta-val">${state.tags.length}</span></div>
          <div class="meta-pair"><span class="meta-key">Local Payload Size</span><span class="meta-val">${storageInfo.kb} KB</span></div>
        </div>
        <div class="settings-actions">
          <button type="button" class="btn btn-primary btn-sm" data-action="export-json">${icon('download', 13)} Export JSON Backup</button>
        </div>
      </div>

      <div class="settings-card">
        <h3>${icon('upload', 15)} Import Library</h3>
        <p>Import a previously exported Digital Arsenal JSON file or compatible resource array. Files are validated before any changes are applied.</p>
        <div class="alert-box">
          <span>Supports full backups (<code>{ resources, collections, tags }</code>) or plain arrays of resources. You can preview and choose Merge or Replace.</span>
        </div>
        <div class="settings-actions">
          <label class="btn btn-sm" for="import-json-input" style="cursor:pointer;">
            ${icon('upload', 13)} Choose JSON File
          </label>
          <input type="file" id="import-json-input" accept="application/json,.json" class="sr-only" />
        </div>
      </div>

      <div class="settings-card">
        <h3>${icon('tag', 15)} Taxonomy Management</h3>
        <p>Create, rename, or remove collections and tags. Renaming or deleting updates affected resources automatically.</p>
        <div class="settings-actions">
          <button type="button" class="btn btn-sm" data-action="new-collection">${icon('plus', 13)} New Collection</button>
          <button type="button" class="btn btn-sm" data-action="manage-tags">${icon('tag', 13)} Manage Tags (${state.tags.length})</button>
        </div>
      </div>

      <div class="settings-card">
        <h3>${icon('restore', 15)} Reset to Demo Data</h3>
        <p>Discard local edits and restore the original sample resources, collections, and tags from <code>./data/*.json</code>.</p>
        <div class="alert-box warning">
          <span>Export a backup first if you have created resources or personal notes you want to keep.</span>
        </div>
        <div class="settings-actions">
          <button type="button" class="btn btn-danger btn-sm" data-action="confirm-reset-demo">${icon('restore', 13)} Reset to Demo Data</button>
        </div>
      </div>

      <div class="settings-card full">
        <h3>Storage Architecture &amp; PWA Readiness (Stage 3A)</h3>
        <p>
          Digital Arsenal uses an <strong>asynchronous storage manager</strong> backed by <strong>IndexedDB</strong> as the primary local cache,
          with safe idempotent migration from legacy <code>localStorage</code> and automatic fallback if IndexedDB is unavailable.
          The app shell is cached via a Service Worker for offline access — API, GitHub, auth, and future cloud-sync endpoints are strictly excluded from caching.
        </p>
        <div class="meta-table">
          <div class="meta-pair"><span class="meta-key">Active Storage Backend</span><span class="meta-val">${escapeHtml(storageInfo.backend || 'indexedDB')}</span></div>
          <div class="meta-pair"><span class="meta-key">Sync Status</span><span class="meta-val">${escapeHtml(formatSyncStateLabel(state.isOnline === false ? 'offline' : (storageInfo.syncState || 'local-only')))}</span></div>
          <div class="meta-pair"><span class="meta-key">Local Revision</span><span class="meta-val">rev ${escapeHtml(String(storageInfo.revision ?? 0))}</span></div>
          <div class="meta-pair"><span class="meta-key">Last Saved Locally</span><span class="meta-val">${escapeHtml(formatDateTime(state.lastSavedAt))}</span></div>
          <div class="meta-pair"><span class="meta-key">Migration Status</span><span class="meta-val">${escapeHtml(storageInfo.migration?.status || 'none')}${storageInfo.migration?.legacyPreserved ? ' (legacy copy kept)' : ''}</span></div>
          <div class="meta-pair"><span class="meta-key">Service Worker (Offline)</span><span class="meta-val">${escapeHtml(state.swStatus || 'checking...')}</span></div>
          <div class="meta-pair"><span class="meta-key">Cloud Sync (Stage 3C.2)</span><span class="meta-val">${escapeHtml(state.syncMeta?.cloudConnected ? (state.cloudMeta?.initialized ? 'Automatic sync enabled' : 'Connected (not initialised)') : 'Not connected yet')}</span></div>
          <div class="meta-pair"><span class="meta-key">Last Successful Sync</span><span class="meta-val">${escapeHtml(state.syncMeta?.lastSuccessfulSyncAt ? formatDateTime(state.syncMeta.lastSuccessfulSyncAt) : 'Never')}</span></div>
          <div class="meta-pair"><span class="meta-key">Pending Local Changes</span><span class="meta-val">${state.syncMeta?.pendingSync ? 'Yes (queued in IndexedDB)' : 'No'}</span></div>
        </div>
        ${storageInfo.migration?.message ? `<div class="alert-box" style="margin-top:4px;"><span>${escapeHtml(storageInfo.migration.message)}</span></div>` : ''}
        <div class="settings-actions">
          ${state.installPromptEvent ? `<button type="button" class="btn btn-primary btn-sm" data-action="install-pwa">${icon('download', 13)} Install App</button>` : ''}
          <button type="button" class="btn btn-sm" data-action="toggle-preparing-cloud">
            ${storageInfo.syncState === 'preparing-cloud' ? 'Return to Local Only' : 'Prepare Cloud Connection'}
          </button>
        </div>
      </div>
    </div>
  `;
}

/* ==================== MODALS ==================== */
export function renderModal(state) {
  const modal = state.modal;
  if (!modal) return '';

  if (modal.type === 'resource') {
    return renderResourceModal(state, modal);
  }
  if (modal.type === 'collection') {
    return renderCollectionModal(modal);
  }
  if (modal.type === 'tags') {
    return renderTagsModal(state, modal);
  }
  if (modal.type === 'import-preview') {
    return renderImportPreviewModal(modal);
  }
  if (modal.type === 'confirm') {
    return renderConfirmModal(modal);
  }
  if (modal.type === 'bulk-edit') {
    return renderBulkEditModal(state, modal);
  }
  if (modal.type === 'cloud-download-preview') {
    return renderCloudDownloadPreviewModal(state, modal);
  }
  if (modal.type === 'sync-conflict') {
    return renderSyncConflictModal(state, modal);
  }
  return '';
}

function renderResourceModal(state, modal) {
  const isEdit = Boolean(modal.resourceId);
  const mode = isEdit ? 'detailed' : (modal.mode || 'quick');
  const d = modal.draft;
  const errors = modal.errors || {};

  const typeGrid = RESOURCE_TYPES.map((t) => `
    <button type="button" class="type-option ${d.type === t.id ? 'selected' : ''}" data-action="modal-set-type" data-type="${t.id}">
      ${icon(t.icon, 16)}
      <span>${escapeHtml(t.shortLabel)}</span>
    </button>
  `).join('');

  const dupHtml = modal.duplicate ? `
    <div class="alert-box warning">
      <span>
        <strong>Possible duplicate found:</strong> "${escapeHtml(getResourceDisplaySlug(modal.duplicate))}" already exists in your library.
      </span>
      <button type="button" class="btn btn-sm" data-action="open-resource-from-modal" data-id="${escapeHtml(modal.duplicate.id)}">Open Existing</button>
    </div>
  ` : '';

  const collectionOptions = state.collections.map((c) => `
    <button type="button" class="tag-picker-item ${(d.collections || []).includes(c.id) ? 'selected' : ''}" data-action="modal-toggle-collection" data-id="${escapeHtml(c.id)}">
      ${escapeHtml(c.name)}
    </button>
  `).join('');

  const tagOptions = state.tags.map((t) => `
    <button type="button" class="tag-picker-item ${(d.tags || []).includes(t.id) ? 'selected' : ''}" data-action="modal-toggle-tag" data-id="${escapeHtml(t.id)}">
      #${escapeHtml(t.name)}
    </button>
  `).join('');

  const statusOptions = RESOURCE_STATUSES.map((s) =>
    `<option value="${s.id}" ${d.status === s.id ? 'selected' : ''}>${escapeHtml(s.label)}</option>`
  ).join('');

  // Type-specific fields for Detailed mode
  let typeFields = '';
  if (d.type === 'github') {
    typeFields = `
      <div class="form-field">
        <label class="form-label" for="rf-owner">Repository Owner</label>
        <input id="rf-owner" class="form-input mono" data-field="owner" value="${escapeHtml(d.owner || '')}" placeholder="e.g. astral-sh" />
      </div>
      <div class="form-field">
        <label class="form-label" for="rf-language">Programming Language</label>
        <input id="rf-language" class="form-input" data-field="language" value="${escapeHtml(d.language || '')}" placeholder="e.g. Python, Rust, TypeScript" />
      </div>
      <div class="form-field">
        <label class="form-label" for="rf-stars">Stars</label>
        <input id="rf-stars" type="number" min="0" class="form-input mono" data-field="stars" value="${d.stars ?? ''}" placeholder="e.g. 12400" />
      </div>
      <div class="form-field">
        <label class="form-label" for="rf-forks">Forks</label>
        <input id="rf-forks" type="number" min="0" class="form-input mono" data-field="forks" value="${d.forks ?? ''}" placeholder="e.g. 840" />
      </div>
      <div class="form-field">
        <label class="form-label" for="rf-repoupdated">Repo Last Updated</label>
        <input id="rf-repoupdated" type="date" class="form-input mono" data-field="repoUpdatedAt" value="${d.repoUpdatedAt ? escapeHtml(String(d.repoUpdatedAt).slice(0, 10)) : ''}" />
      </div>
      <div class="form-field">
        <label class="form-label" for="rf-topics">Topics (comma separated)</label>
        <input id="rf-topics" class="form-input" data-field="topics" value="${escapeHtml(Array.isArray(d.topics) ? d.topics.join(', ') : (d.topics || ''))}" placeholder="cli, python, packaging" />
      </div>
    `;
  } else if (d.type === 'website' || d.type === 'documentation') {
    typeFields = `
      <div class="form-field">
        <label class="form-label" for="rf-domain">Domain</label>
        <input id="rf-domain" class="form-input mono" data-field="domain" value="${escapeHtml(d.domain || '')}" placeholder="Auto-filled from URL" />
      </div>
      <div class="form-field">
        <label class="form-label" for="rf-category">${d.type === 'documentation' ? 'Documentation Category' : 'Website Category'}</label>
        <input id="rf-category" class="form-input" data-field="category" value="${escapeHtml(d.category || '')}" placeholder="e.g. Documentation, Reference" />
      </div>
    `;
  } else if (d.type === 'tool') {
    typeFields = `
      <div class="form-field">
        <label class="form-label" for="rf-category">Tool Category</label>
        <input id="rf-category" class="form-input" data-field="category" value="${escapeHtml(d.category || '')}" placeholder="e.g. CLI Search, API Client" />
      </div>
      <div class="form-field">
        <label class="form-label" for="rf-supported">Supported Technologies</label>
        <input id="rf-supported" class="form-input" data-field="supportedTechnologies" value="${escapeHtml(Array.isArray(d.supportedTechnologies) ? d.supportedTechnologies.join(', ') : (d.supportedTechnologies || ''))}" placeholder="Rust, Git, Linux" />
      </div>
    `;
  } else if (d.type === 'api') {
    typeFields = `
      <div class="form-field">
        <label class="form-label" for="rf-category">API Category</label>
        <input id="rf-category" class="form-input" data-field="category" value="${escapeHtml(d.category || '')}" placeholder="e.g. LLM Gateway, Market Data" />
      </div>
      <div class="form-field">
        <label class="form-label" for="rf-authtype">Authentication Type</label>
        <input id="rf-authtype" class="form-input" data-field="authType" value="${escapeHtml(d.authType || '')}" placeholder="e.g. Bearer API Key, OAuth" />
      </div>
      <div class="form-field full">
        <label class="form-label" for="rf-supported">Supported Technologies</label>
        <input id="rf-supported" class="form-input" data-field="supportedTechnologies" value="${escapeHtml(Array.isArray(d.supportedTechnologies) ? d.supportedTechnologies.join(', ') : (d.supportedTechnologies || ''))}" placeholder="REST, Python, JavaScript" />
      </div>
    `;
  } else if (d.type === 'knowledge') {
    typeFields = `
      <div class="form-field">
        <label class="form-label" for="rf-category">Main Category</label>
        <input id="rf-category" class="form-input" data-field="category" value="${escapeHtml(d.category || '')}" placeholder="e.g. Architecture, Systems Design" />
      </div>
      <div class="form-field">
        <label class="form-label" for="rf-relatedtech">Related Technologies</label>
        <input id="rf-relatedtech" class="form-input" data-field="relatedTechnologies" value="${escapeHtml(Array.isArray(d.relatedTechnologies) ? d.relatedTechnologies.join(', ') : (d.relatedTechnologies || ''))}" placeholder="SQLite, BM25, JSON" />
      </div>
    `;
  }

  return `
    <div class="modal-overlay" data-action="modal-backdrop">
      <form class="modal-dialog" id="resource-form" novalidate>
        <div class="modal-header">
          <h2 class="modal-title">${isEdit ? 'Edit Resource' : 'Add Resource'}</h2>
          <button type="button" class="icon-btn" data-action="close-modal" aria-label="Close modal">${icon('close', 16)}</button>
        </div>

        <div class="modal-body">
          ${!isEdit ? `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
              <div class="modal-tabs" role="tablist">
                <button type="button" class="modal-tab ${mode === 'quick' ? 'active' : ''}" data-action="modal-set-mode" data-mode="quick">Quick Capture</button>
                <button type="button" class="modal-tab ${mode === 'detailed' ? 'active' : ''}" data-action="modal-set-mode" data-mode="detailed">Detailed Mode</button>
              </div>
              ${mode === 'quick' ? `<span class="form-hint">Auto-saved into <strong>Inbox</strong></span>` : ''}
            </div>
          ` : ''}

          <div class="form-field">
            <span class="form-label">Resource Type <span class="req">*</span></span>
            <div class="type-selector-grid">${typeGrid}</div>
          </div>

          <div class="form-field">
            <label class="form-label" for="rf-url">${d.type === 'knowledge' ? 'Reference URL (optional)' : 'URL'} ${d.type !== 'knowledge' ? '<span class="req">*</span>' : ''}</label>
            <input id="rf-url" type="url" class="form-input mono ${errors.url ? 'invalid' : ''}" data-field="url" value="${escapeHtml(d.url || '')}" placeholder="${d.type === 'github' ? 'https://github.com/owner/repository' : 'https://example.com/resource'}" />
            ${errors.url ? `<span class="form-error">${escapeHtml(errors.url)}</span>` : `<span class="form-hint">No external metadata APIs used in Phase 1 — GitHub owner/name and domain are parsed locally.</span>`}
          </div>

          ${dupHtml}

          ${mode === 'quick' ? `
            <div class="form-field">
              <label class="form-label" for="rf-why-quick">Short Note / Why I Saved This (optional)</label>
              <textarea id="rf-why-quick" class="form-textarea" data-field="whySaved" placeholder="Why is this worth revisiting later?">${escapeHtml(d.whySaved || '')}</textarea>
            </div>
          ` : `
            <div class="form-grid-2">
              <div class="form-field">
                <label class="form-label" for="rf-name">${d.type === 'knowledge' ? 'Topic Name' : d.type === 'github' ? 'Repository Name' : 'Name'} <span class="req">*</span></label>
                <input id="rf-name" class="form-input ${errors.name ? 'invalid' : ''}" data-field="name" value="${escapeHtml(d.name || '')}" placeholder="Enter resource name" />
                ${errors.name ? `<span class="form-error">${escapeHtml(errors.name)}</span>` : ''}
              </div>
              <div class="form-field">
                <label class="form-label" for="rf-status">Status</label>
                <select id="rf-status" class="form-select" data-field="status">${statusOptions}</select>
              </div>
              ${typeFields}
              <div class="form-field full">
                <label class="form-label" for="rf-desc">${d.type === 'knowledge' ? 'Short Explanation' : 'Description'}</label>
                <textarea id="rf-desc" class="form-textarea" data-field="description" placeholder="Concise summary of what this resource is...">${escapeHtml(d.description || '')}</textarea>
              </div>
            </div>

            <div class="form-divider">
              <div class="form-divider-label">Understanding &amp; Context</div>
              <div class="form-grid-2">
                <div class="form-field full">
                  <label class="form-label" for="rf-why">${d.type === 'knowledge' ? 'Why This Matters' : 'Why I Saved This'}</label>
                  <input id="rf-why" class="form-input" data-field="whySaved" value="${escapeHtml(d.whySaved || '')}" placeholder="Your original reason for bookmarking this..." />
                </div>
                <div class="form-field full">
                  <label class="form-label" for="rf-problem">Problem It Solves</label>
                  <input id="rf-problem" class="form-input" data-field="problemSolves" value="${escapeHtml(d.problemSolves || '')}" placeholder="What specific pain point or gap does this solve?" />
                </div>
                <div class="form-field full">
                  <label class="form-label" for="rf-usecases">Use Cases (one per line or comma separated)</label>
                  <textarea id="rf-usecases" class="form-textarea" data-field="useCases" placeholder="When should I reach for this?">${escapeHtml(Array.isArray(d.useCases) ? d.useCases.join('\n') : (d.useCases || ''))}</textarea>
                </div>
                <div class="form-field full">
                  <label class="form-label" for="rf-start">Getting Started (optional snippet or steps)</label>
                  <textarea id="rf-start" class="form-textarea mono" data-field="gettingStarted" placeholder="e.g. pip install ...">${escapeHtml(d.gettingStarted || '')}</textarea>
                </div>
                <div class="form-field full">
                  <label class="form-label" for="rf-notes">Personal Notes (separate from description)</label>
                  <textarea id="rf-notes" class="form-textarea" data-field="personalNotes" placeholder="Observations, benchmarks, gotchas...">${escapeHtml(d.personalNotes || '')}</textarea>
                </div>
              </div>
            </div>

            <div class="form-divider">
              <div class="form-divider-label">Organisation</div>
              <div class="form-field" style="margin-bottom:10px;">
                <span class="form-label">Collections</span>
                <div class="tag-picker">${collectionOptions}</div>
              </div>
              <div class="form-field">
                <span class="form-label">Tags</span>
                <div class="tag-picker">${tagOptions}</div>
                <div class="tag-add-inline">
                  <input id="rf-new-tag" class="form-input mono" placeholder="Create new tag (e.g. docker)" style="height:30px;font-size:12px;" />
                  <button type="button" class="btn btn-sm" data-action="modal-create-tag">${icon('plus', 12)} Add Tag</button>
                </div>
              </div>
            </div>
          `}
        </div>

        <div class="modal-footer">
          <button type="button" class="btn btn-sm" data-action="close-modal">Cancel</button>
          <button type="submit" class="btn btn-primary btn-sm">
            ${isEdit ? 'Save Changes' : (mode === 'quick' ? 'Capture to Inbox' : 'Save Resource')}
          </button>
        </div>
      </form>
    </div>
  `;
}

function renderCollectionModal(modal) {
  const isEdit = Boolean(modal.collectionId);
  return `
    <div class="modal-overlay" data-action="modal-backdrop">
      <form class="modal-dialog sm" id="collection-form" novalidate>
        <div class="modal-header">
          <h2 class="modal-title">${isEdit ? 'Rename Collection' : 'New Collection'}</h2>
          <button type="button" class="icon-btn" data-action="close-modal" aria-label="Close modal">${icon('close', 16)}</button>
        </div>
        <div class="modal-body">
          <div class="form-field">
            <label class="form-label" for="cf-name">Collection Name <span class="req">*</span></label>
            <input id="cf-name" class="form-input ${modal.error ? 'invalid' : ''}" value="${escapeHtml(modal.name || '')}" placeholder="e.g. Systems Programming" required />
            ${modal.error ? `<span class="form-error">${escapeHtml(modal.error)}</span>` : ''}
          </div>
          <div class="form-field">
            <label class="form-label" for="cf-desc">Description (optional)</label>
            <textarea id="cf-desc" class="form-textarea" placeholder="Short summary of what belongs here...">${escapeHtml(modal.description || '')}</textarea>
          </div>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-sm" data-action="close-modal">Cancel</button>
          <button type="submit" class="btn btn-primary btn-sm">${isEdit ? 'Save Collection' : 'Create Collection'}</button>
        </div>
      </form>
    </div>
  `;
}

function renderTagsModal(state, modal) {
  const stats = computeLibraryStats(state.resources, state.collections, state.tags);
  const rows = state.tags.map((t) => {
    const isEditing = modal.editingTagId === t.id;
    if (isEditing) {
      return `
        <form class="manage-row" id="tag-rename-form" data-id="${escapeHtml(t.id)}" style="gap:6px;">
          <input id="tf-rename-input" class="form-input mono" style="height:28px;font-size:12px;" value="${escapeHtml(modal.editingTagValue ?? t.name)}" />
          <div class="manage-row-actions">
            <button type="submit" class="btn btn-primary btn-sm">Save</button>
            <button type="button" class="btn btn-sm" data-action="cancel-rename-tag">Cancel</button>
          </div>
        </form>
      `;
    }
    return `
      <div class="manage-row">
        <div>
          <span class="manage-row-name">#${escapeHtml(t.name)}</span>
          <span class="results-count" style="margin-left:6px;">${stats.byTag[t.id] || 0}</span>
        </div>
        <div class="manage-row-actions">
          <button type="button" class="icon-btn" data-action="rename-tag-prompt" data-id="${escapeHtml(t.id)}" title="Rename tag" aria-label="Rename tag ${escapeHtml(t.name)}">${icon('edit', 12)}</button>
          <button type="button" class="icon-btn danger" data-action="delete-tag" data-id="${escapeHtml(t.id)}" title="Delete tag" aria-label="Delete tag ${escapeHtml(t.name)}">${icon('trash', 12)}</button>
        </div>
      </div>
    `;
  }).join('');

  return `
    <div class="modal-overlay" data-action="modal-backdrop">
      <div class="modal-dialog md">
        <div class="modal-header">
          <h2 class="modal-title">Manage Tags</h2>
          <button type="button" class="icon-btn" data-action="close-modal" aria-label="Close modal">${icon('close', 16)}</button>
        </div>
        <div class="modal-body">
          <form id="tag-create-form" style="display:flex;gap:8px;">
            <input id="tf-name" class="form-input mono" placeholder="New tag name (e.g. kubernetes)" value="${escapeHtml(modal.draftName || '')}" />
            <button type="submit" class="btn btn-primary btn-sm" style="height:34px;">${icon('plus', 13)} Create</button>
          </form>
          ${modal.error ? `<span class="form-error">${escapeHtml(modal.error)}</span>` : ''}
          <div class="manage-list">${rows || `<p class="form-hint">No tags created yet.</p>`}</div>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-sm" data-action="close-modal">Done</button>
        </div>
      </div>
    </div>
  `;
}

function renderImportPreviewModal(modal) {
  const { validation, filename } = modal;
  const { data, warnings = [], errors = [], valid } = validation;
  const summary = validation.summary || {
    totalFound: data ? data.resources.length : 0,
    validCount: data ? data.resources.length : 0,
    invalidCount: 0,
    duplicateCount: 0,
    collectionCount: data ? data.collections.length : 0,
    tagCount: data ? data.tags.length : 0
  };
  const canProceed = Boolean(valid && data && errors.length === 0);

  return `
    <div class="modal-overlay" data-action="modal-backdrop">
      <div class="modal-dialog md">
        <div class="modal-header">
          <h2 class="modal-title">Import Preview</h2>
          <button type="button" class="icon-btn" data-action="close-modal" aria-label="Close modal">${icon('close', 16)}</button>
        </div>
        <div class="modal-body">
          <div class="meta-table">
            <div class="meta-pair"><span class="meta-key">File</span><span class="meta-val">${escapeHtml(filename)}</span></div>
            <div class="meta-pair"><span class="meta-key">Total Records Found</span><span class="meta-val">${summary.totalFound}</span></div>
            <div class="meta-pair"><span class="meta-key">Valid Records</span><span class="meta-val" style="color:var(--accent)">${summary.validCount}</span></div>
            <div class="meta-pair"><span class="meta-key">Invalid Records</span><span class="meta-val" style="color:${summary.invalidCount > 0 ? 'var(--danger)' : 'var(--text-primary)'}">${summary.invalidCount}</span></div>
            <div class="meta-pair"><span class="meta-key">Warnings</span><span class="meta-val" style="color:${warnings.length > 0 ? 'var(--status-inbox)' : 'var(--text-primary)'}">${warnings.length}</span></div>
            <div class="meta-pair"><span class="meta-key">Duplicate Records (vs existing)</span><span class="meta-val">${summary.duplicateCount}</span></div>
            <div class="meta-pair"><span class="meta-key">Collections</span><span class="meta-val">${summary.collectionCount}</span></div>
            <div class="meta-pair"><span class="meta-key">Tags</span><span class="meta-val">${summary.tagCount}</span></div>
          </div>

          ${!canProceed ? `
            <div class="alert-box danger" style="flex-direction:column;gap:8px;">
              <div>
                <strong>Import blocked — validation errors detected.</strong><br>
                Digital Arsenal refuses partial imports so your library cannot be silently overwritten or corrupted. Fix the issues below and try again.
              </div>
              <div style="max-height:160px;overflow-y:auto;width:100%;font-family:var(--font-mono);font-size:11px;line-height:1.55;">
                ${errors.slice(0, 20).map((err) => `• ${escapeHtml(err)}`).join('<br>')}
                ${errors.length > 20 ? `<br>...and ${errors.length - 20} more errors (download report for full list)` : ''}
              </div>
              <button type="button" class="btn btn-sm" data-action="download-import-errors">${icon('download', 12)} Download Error Report</button>
            </div>
          ` : ''}

          ${warnings.length ? `
            <div class="alert-box warning" style="flex-direction:column;gap:4px;">
              <strong>Normalisation Notices:</strong>
              <div>${warnings.slice(0, 8).map((w) => `• ${escapeHtml(w)}`).join('<br>')}${warnings.length > 8 ? `<br>...and ${warnings.length - 8} more` : ''}</div>
            </div>
          ` : ''}

          ${canProceed ? `
            <div class="alert-box success">
              <span>JSON schema validated cleanly. <strong>Merge</strong> skips duplicates, maps relationships, and never overwrites existing personal notes. <strong>Replace</strong> requires confirmation and overwrites your entire library.</span>
            </div>
          ` : ''}
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-sm" data-action="close-modal">Cancel</button>
          <button type="button" class="btn btn-sm" data-action="request-import" data-mode="merge" ${canProceed ? '' : 'disabled'}>Merge with Existing</button>
          <button type="button" class="btn btn-primary btn-sm" data-action="request-import" data-mode="replace" ${canProceed ? '' : 'disabled'}>Replace Library</button>
        </div>
      </div>
    </div>
  `;
}

export function renderStatusBanner(state) {
  const parts = [];
  if (state.storageError) {
    parts.push(`
      <div class="alert-box danger" style="margin-bottom:12px;align-items:center;flex-wrap:wrap;">
        <span><strong>Storage save failed:</strong> ${escapeHtml(state.storageError)} Changes remain in memory for this session — export a JSON backup to avoid data loss.</span>
        <div style="display:flex;gap:6px;">
          <button type="button" class="btn btn-sm" data-action="export-json">${icon('download', 12)} Export Backup</button>
          <button type="button" class="icon-btn" data-action="dismiss-storage-error" aria-label="Dismiss storage error">${icon('close', 12)}</button>
        </div>
      </div>
    `);
  }
  if (state.recoveryMessage) {
    parts.push(`
      <div class="alert-box warning" style="margin-bottom:12px;align-items:center;flex-wrap:wrap;">
        <span><strong>Recovery notice:</strong> ${escapeHtml(state.recoveryMessage)}</span>
        <div style="display:flex;gap:6px;">
          <button type="button" class="btn btn-sm" data-action="export-json">${icon('download', 12)} Export Backup</button>
          <button type="button" class="icon-btn" data-action="dismiss-recovery" aria-label="Dismiss notice">${icon('close', 12)}</button>
        </div>
      </div>
    `);
  }
  return parts.join('');
}

function renderConfirmModal(modal) {
  return `
    <div class="modal-overlay" data-action="modal-backdrop">
      <div class="modal-dialog sm">
        <div class="modal-header">
          <h2 class="modal-title">${escapeHtml(modal.title || 'Confirm Action')}</h2>
          <button type="button" class="icon-btn" data-action="close-modal" aria-label="Close modal">${icon('close', 16)}</button>
        </div>
        <div class="modal-body">
          <p class="detail-prose" style="font-size:13px;color:var(--text-secondary);">${escapeHtml(modal.message || '')}</p>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-sm" data-action="close-modal">Cancel</button>
          <button type="button" class="btn ${modal.danger ? 'btn-danger' : 'btn-primary'} btn-sm" data-action="confirm-modal-accept">
            ${escapeHtml(modal.confirmLabel || 'Confirm')}
          </button>
        </div>
      </div>
    </div>
  `;
}
