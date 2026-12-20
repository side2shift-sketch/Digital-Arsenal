/* Digital Arsenal — Stage 2 UI Renderers (Bulk Capture & Resource Intelligence) */

import { icon } from './icons.js';
import {
  RESOURCE_TYPES,
  TYPE_MAP,
  escapeHtml,
  getResourceDisplaySlug,
  formatCount,
  isValidUrl
} from './resources.js';
import { INTELLIGENCE_STATUS_MAP } from './intelligence.js';

function safeHref(url) {
  return isValidUrl(url) ? escapeHtml(url) : '#';
}

function renderIntelBadge(status) {
  const info = INTELLIGENCE_STATUS_MAP[status] || INTELLIGENCE_STATUS_MAP['needs-review'];
  return `<span class="intel-badge intel-${info.id}" title="${escapeHtml(info.description)}">${escapeHtml(info.label)}</span>`;
}

function renderListOrFallback(items, emptyText = 'Not provided / not verified from available source material.') {
  if (!Array.isArray(items) || items.length === 0) {
    return `<span class="intel-block-text text-muted" style="font-style:italic;">${escapeHtml(emptyText)}</span>`;
  }
  return `<ul class="use-cases-list">${items.map((item) => `<li class="use-case-item"><span class="use-case-bullet">›</span><span>${escapeHtml(item)}</span></li>`).join('')}</ul>`;
}

function renderSourcesList(sources) {
  if (!Array.isArray(sources) || sources.length === 0) {
    return `<span class="text-muted">No external source recorded.</span>`;
  }
  return sources.map((s) => {
    const label = escapeHtml(s.label || s.type || 'Source');
    return isValidUrl(s.url)
      ? `<a href="${safeHref(s.url)}" target="_blank" rel="noopener noreferrer" class="tag-pill">${label} ${icon('external', 10)}</a>`
      : `<span class="tag-pill">${label}</span>`;
  }).join(' ');
}

function renderTenSectionGrid(intel, fallbackDesc = '', fallbackWhy = '') {
  if (!intel) return '';
  return `
    <div class="intel-detail-grid">
      <div class="intel-block full">
        <span class="intel-block-label">1. What is it?</span>
        <span class="intel-block-text">${escapeHtml(intel.overview || fallbackDesc || 'Not yet analysed. Add source details or connect an AI provider.')}</span>
      </div>
      <div class="intel-block">
        <span class="intel-block-label">2. What problem does it solve?</span>
        <span class="intel-block-text ${intel.problemSolved ? '' : 'text-muted'}">${escapeHtml(intel.problemSolved || 'Not yet analysed from source material.')}</span>
      </div>
      <div class="intel-block">
        <span class="intel-block-label">3. How does it work?</span>
        <span class="intel-block-text ${intel.howItWorks ? '' : 'text-muted'}">${escapeHtml(intel.howItWorks || 'Not yet analysed from source material.')}</span>
      </div>
      <div class="intel-block">
        <span class="intel-block-label">4. When should I use it?</span>
        ${renderListOrFallback(intel.whenToUse, 'Not yet generated.')}
      </div>
      <div class="intel-block">
        <span class="intel-block-label">5. Practical example</span>
        ${renderListOrFallback(intel.practicalExamples, 'No practical example verified yet.')}
      </div>
      <div class="intel-block">
        <span class="intel-block-label">6. Technologies &amp; dependencies</span>
        ${intel.technologies?.length
          ? `<div class="card-tags" style="flex-wrap:wrap;margin:2px 0 0;">${intel.technologies.map((t) => `<span class="tag-pill">${escapeHtml(t)}</span>`).join('')}</div>`
          : `<span class="intel-block-text text-muted" style="font-style:italic;">None identified from source metadata.</span>`}
      </div>
      <div class="intel-block">
        <span class="intel-block-label">7. Who benefits from it?</span>
        ${renderListOrFallback(intel.targetAudience, 'Not specified yet.')}
      </div>
      <div class="intel-block">
        <span class="intel-block-label">8. Limitations &amp; considerations</span>
        ${renderListOrFallback(intel.limitations, 'Limitations have not been verified from available source material.')}
      </div>
      <div class="intel-block">
        <span class="intel-block-label">9. Alternatives</span>
        ${renderListOrFallback(intel.alternatives, 'No verified alternatives suggested.')}
      </div>
      <div class="intel-block full">
        <span class="intel-block-label">10. Why might this be useful to me?</span>
        <span class="intel-block-text ${intel.whyUsefulToMe || fallbackWhy ? '' : 'text-muted'}">${escapeHtml(intel.whyUsefulToMe || fallbackWhy || 'Add context or notes to evaluate personal fit. General usefulness is separate from personally confirmed usefulness.')}</span>
      </div>
      <div class="intel-block full">
        <span class="intel-block-label">Evidence &amp; Sources</span>
        <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:2px;">${renderSourcesList(intel.sources)}</div>
        ${intel.evidenceNotes ? `<span class="form-hint" style="margin-top:4px;">${escapeHtml(intel.evidenceNotes)}</span>` : ''}
      </div>
    </div>
  `;
}

/* ==================== BULK CAPTURE PAGE ==================== */
export function renderBulkCaptureView(state) {
  const bulk = state.bulk;
  const caps = state.backendCaps || { backendAvailable: false, websiteFetchAvailable: false, aiConfigured: false };

  const githubPill = `<span class="capability-pill ok">${icon('github', 12)} GitHub API: ready${caps.githubTokenConfigured ? ' (token)' : ' (public)'}</span>`;
  const webPill = caps.websiteFetchAvailable
    ? `<span class="capability-pill ok">${icon('globe', 12)} Website fetcher: backend active</span>`
    : `<span class="capability-pill warn">${icon('globe', 12)} Website fetcher: static mode (CORS limited)</span>`;
  const aiPill = caps.aiConfigured
    ? `<span class="capability-pill ok">${icon('cpu', 12)} AI Intelligence: ${escapeHtml(caps.aiProvider)} (${escapeHtml(caps.aiModel)})</span>`
    : `<span class="capability-pill warn">${icon('cpu', 12)} AI Intelligence: not configured (metadata-only)</span>`;

  // Compute summary stats
  const totalSubmitted = bulk.invalidItems.length + bulk.items.length + bulk.truncatedItems.length;
  const validCount = bulk.items.length;
  const invalidCount = bulk.invalidItems.length;
  const verifiedCount = bulk.items.filter((i) => i.intelligence?.status === 'verified').length;
  const partialCount = bulk.items.filter((i) => i.intelligence?.status === 'partial' || i.intelligence?.status === 'needs-review').length;
  const failedCount = bulk.items.filter((i) => i.intelligence?.status === 'failed').length;
  const duplicateCount = bulk.items.filter((i) => Boolean(i.duplicateOf)).length;
  const newCount = bulk.items.filter((i) => !i.duplicateOf).length;
  const selectedImportable = bulk.items.filter((i) => i.selected && !i.skipped && !i.duplicateOf).length;

  const progressPct = bulk.progress.total > 0
    ? Math.round((bulk.progress.completed / bulk.progress.total) * 100)
    : 0;

  const invalidBox = (bulk.invalidItems.length > 0 || bulk.truncatedItems.length > 0) ? `
    <div class="invalid-urls-box">
      <div class="detail-section-header" style="margin-bottom:6px;">
        <span class="detail-section-title" style="color:var(--danger);">${icon('alert', 12)} Invalid or Rejected URLs (${bulk.invalidItems.length + bulk.truncatedItems.length})</span>
      </div>
      ${bulk.invalidItems.map((inv) => `
        <div class="invalid-url-row">
          <span style="color:var(--text-primary);word-break:break-all;">Line ${inv.lineNumber}: ${escapeHtml(inv.originalUrl)}</span>
          <span style="color:var(--danger);text-align:right;">${escapeHtml(inv.reason)}</span>
        </div>
      `).join('')}
      ${bulk.truncatedItems.map((tr) => `
        <div class="invalid-url-row">
          <span style="color:var(--text-primary);word-break:break-all;">Line ${tr.lineNumber}: ${escapeHtml(tr.originalUrl)}</span>
          <span style="color:var(--status-inbox);text-align:right;">${escapeHtml(tr.reason)}</span>
        </div>
      `).join('')}
    </div>
  ` : '';

  const reviewCardsHtml = bulk.items.map((item) => {
    const typeInfo = TYPE_MAP[item.type] || TYPE_MAP.website;
    const isExpanded = bulk.expandedIds.includes(item.tempId);
    const isDup = Boolean(item.duplicateOf);
    const colNames = (item.collections || []).map((cid) => state.collections.find((c) => c.id === cid)?.name || cid);
    const metaBadges = [];
    if (item.language) metaBadges.push(item.language);
    if (item.stars !== null && item.stars !== undefined) metaBadges.push(`${formatCount(item.stars)} stars`);
    if (item.forks !== null && item.forks !== undefined) metaBadges.push(`${formatCount(item.forks)} forks`);
    if (item.license) metaBadges.push(item.license);
    if (item.isSubpath && item.parentRepoUrl) metaBadges.push(`subpath of ${item.owner}/${item.name}`);

    return `
      <article class="review-card ${item.selected && !item.skipped ? 'is-selected' : ''} ${item.skipped ? 'is-skipped' : ''} ${isDup ? 'is-duplicate' : ''}">
        <div class="review-card-top">
          <div class="review-card-left">
            <input
              type="checkbox"
              class="review-checkbox"
              data-action="bulk-toggle-select"
              data-id="${escapeHtml(item.tempId)}"
              ${item.selected && !isDup && !item.skipped ? 'checked' : ''}
              ${isDup || item.skipped ? 'disabled' : ''}
              aria-label="Select ${escapeHtml(item.name)} for import"
            />
            <div style="min-width:0;flex:1;">
              <div class="review-title">
                <span class="${item.type === 'github' ? 'mono' : ''}">${escapeHtml(item.owner ? `${item.owner}/${item.name}` : item.name)}</span>
                <span class="type-badge type-${item.type}">${escapeHtml(typeInfo.shortLabel)}</span>
                ${renderIntelBadge(item.intelligence?.status || 'needs-review')}
                ${isDup ? `<span class="status-badge status-inbox">Duplicate of ${escapeHtml(getResourceDisplaySlug(item.duplicateOf))}</span>` : ''}
                ${item.skipped ? `<span class="status-badge status-archived">Skipped</span>` : ''}
              </div>
              <div class="review-url">${escapeHtml(item.originalUrl)}</div>
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:4px;flex-shrink:0;">
            ${isValidUrl(item.originalUrl) ? `<a href="${safeHref(item.originalUrl)}" target="_blank" rel="noopener noreferrer" class="icon-btn" title="Open original URL">${icon('external', 13)}</a>` : ''}
            <button type="button" class="icon-btn" data-action="bulk-toggle-expand" data-id="${escapeHtml(item.tempId)}" title="${isExpanded ? 'Collapse details' : 'Expand full explanation'}">
              ${icon(isExpanded ? 'chevronUp' : 'chevronDown', 14)}
            </button>
          </div>
        </div>

        <p class="review-summary">${escapeHtml(item.intelligence?.overview || item.description || 'No description retrieved yet — expand or edit to add details manually.')}</p>

        ${item.intelligence?.problemSolved ? `<div class="review-summary" style="color:var(--text-primary);"><strong>Problem solved:</strong> ${escapeHtml(item.intelligence.problemSolved)}</div>` : ''}

        <div class="review-meta-grid">
          <span>Source: <strong style="color:var(--text-secondary)">${escapeHtml(item.metadataSource || 'URL Structure Only')}</strong></span>
          ${metaBadges.map((m) => `<span>· ${escapeHtml(m)}</span>`).join('')}
          ${colNames.length ? `<span>· Collection: <strong style="color:var(--text-secondary)">${escapeHtml(colNames.join(', '))}</strong></span>` : ''}
        </div>

        ${(item.tags || []).length ? `
          <div class="card-tags" style="margin-bottom:0;flex-wrap:wrap;">
            ${item.tags.map((t) => `<span class="tag-pill">#${escapeHtml(t)}</span>`).join('')}
          </div>
        ` : ''}

        ${isDup ? `
          <div class="alert-box warning" style="padding:7px 10px;">
            <span>Matches existing library item <strong>${escapeHtml(getResourceDisplaySlug(item.duplicateOf))}</strong>. Skipped by default so your existing notes and edits are never overwritten.</span>
            <button type="button" class="btn btn-sm" data-action="open-resource" data-id="${escapeHtml(item.duplicateOf.id)}">Open Existing</button>
          </div>
        ` : ''}

        ${isExpanded ? renderTenSectionGrid(item.intelligence, item.description, item.whySaved) : ''}

        <div class="review-actions">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <button type="button" class="btn btn-sm" data-action="bulk-edit-item" data-id="${escapeHtml(item.tempId)}">${icon('edit', 12)} Edit</button>
            <button type="button" class="btn btn-sm" data-action="bulk-retry-item" data-id="${escapeHtml(item.tempId)}" ${bulk.isAnalyzing ? 'disabled' : ''}>${icon('refresh', 12)} Retry Analysis</button>
            <button type="button" class="btn btn-sm btn-ghost" data-action="bulk-toggle-skip" data-id="${escapeHtml(item.tempId)}">${item.skipped ? 'Unskip' : 'Skip'}</button>
          </div>
          <button type="button" class="btn btn-sm btn-ghost" data-action="bulk-toggle-expand" data-id="${escapeHtml(item.tempId)}">
            ${isExpanded ? 'Hide Details' : 'Full Explanation'}
          </button>
        </div>
      </article>
    `;
  }).join('');

  return `
    <div class="view-header">
      <div class="view-title-group">
        <div class="view-breadcrumb">DIGITAL ARSENAL / BULK CAPTURE</div>
        <h1 class="view-title">Bulk Capture</h1>
        <p class="view-subtitle">Bring your discoveries into Digital Arsenal. Capture and understanding are tracked separately.</p>
      </div>
      <div class="view-header-meta">
        <button type="button" class="btn btn-sm" data-action="bulk-refresh-caps" title="Re-check optional backend status">${icon('refresh', 12)} Check Backend</button>
      </div>
    </div>

    <div class="capability-strip">
      ${githubPill}
      ${webPill}
      ${aiPill}
    </div>

    ${!caps.aiConfigured ? `
      <div class="alert-box warning" style="margin-bottom:14px;">
        <span><strong>Honest AI Status:</strong> No server-side AI provider is currently configured. Digital Arsenal will still validate URLs, detect duplicates, pull real public GitHub API + README metadata, and suggest collections/tags — without fabricating fake AI explanations. To enable full AI analysis, run <code>node server/index.mjs</code> with <code>AI_PROVIDER</code> and <code>AI_API_KEY</code> set.</span>
      </div>
    ` : ''}

    <div class="bulk-capture-card">
      <div class="form-field">
        <label class="form-label" for="bulk-urls-input">URLs to Analyse (one per line · up to 150 per batch)</label>
        <textarea
          id="bulk-urls-input"
          class="bulk-textarea"
          placeholder="Paste multiple URLs here, one per line...&#10;https://github.com/codecrafters-io/build-your-own-x&#10;https://github.com/asabeneh/30-days-of-python&#10;https://github.com/public-apis/public-apis"
          ${bulk.isAnalyzing ? 'disabled' : ''}
        >${escapeHtml(bulk.rawInput)}</textarea>
      </div>

      <div class="form-field">
        <label class="form-label" for="bulk-common-note">Optional Common Note / Context for This Batch</label>
        <input
          id="bulk-common-note"
          class="form-input"
          placeholder="e.g. Useful for building my Python automation toolkit..."
          value="${escapeHtml(bulk.commonNote)}"
          ${bulk.isAnalyzing ? 'disabled' : ''}
        />
      </div>

      <div class="bulk-actions-row">
        <span class="form-hint">Rejects unsafe schemes (<code>javascript:</code>, <code>file:</code>, <code>data:</code>). Imported items always enter <strong>Inbox</strong>.</span>
        <div style="display:flex;align-items:center;gap:8px;">
          <button type="button" class="btn btn-sm" data-action="bulk-clear" ${bulk.isAnalyzing ? 'disabled' : ''}>Clear Input</button>
          ${bulk.isAnalyzing
            ? `<button type="button" class="btn btn-danger btn-sm" data-action="bulk-cancel">${icon('stop', 12)} Cancel</button>`
            : `<button type="button" class="btn btn-primary btn-sm" data-action="bulk-analyze">${icon('cpu', 13)} Analyze Resources</button>`}
        </div>
      </div>
    </div>

    ${bulk.isAnalyzing || bulk.progress.total > 0 ? `
      <div class="bulk-progress-box">
        <div class="bulk-progress-top">
          <span>${bulk.isAnalyzing ? `Analysing resources (${bulk.progress.completed} / ${bulk.progress.total})...` : `Batch complete (${bulk.progress.completed} / ${bulk.progress.total})`}</span>
          <span>${progressPct}%</span>
        </div>
        <div class="progress-track"><div class="progress-fill" style="width:${progressPct}%"></div></div>
      </div>
    ` : ''}

    ${bulk.hasRun ? `
      <div class="bulk-stats-grid">
        <div class="bulk-stat-cell"><span class="label">Submitted</span><span class="num">${totalSubmitted}</span></div>
        <div class="bulk-stat-cell"><span class="label">Valid</span><span class="num">${validCount}</span></div>
        <div class="bulk-stat-cell ${invalidCount > 0 ? 'danger' : ''}"><span class="label">Invalid</span><span class="num">${invalidCount}</span></div>
        <div class="bulk-stat-cell accent"><span class="label">Verified AI</span><span class="num">${verifiedCount}</span></div>
        <div class="bulk-stat-cell warn"><span class="label">Partial / Review</span><span class="num">${partialCount}</span></div>
        <div class="bulk-stat-cell ${failedCount > 0 ? 'danger' : ''}"><span class="label">Failed</span><span class="num">${failedCount}</span></div>
        <div class="bulk-stat-cell warn"><span class="label">Duplicates</span><span class="num">${duplicateCount}</span></div>
        <div class="bulk-stat-cell accent"><span class="label">New</span><span class="num">${newCount}</span></div>
      </div>
    ` : ''}

    ${invalidBox}

    ${bulk.items.length > 0 ? `
      <div class="review-toolbar">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <button type="button" class="btn btn-sm" data-action="bulk-select-all">Select All New</button>
          <button type="button" class="btn btn-sm btn-ghost" data-action="bulk-deselect-all">Deselect All</button>
          <span class="results-count">${selectedImportable} selected to import into Inbox</span>
        </div>
        <button type="button" class="btn btn-primary btn-sm" data-action="bulk-import-selected" ${selectedImportable === 0 || bulk.isAnalyzing ? 'disabled' : ''}>
          ${icon('inbox', 13)} Import Selected (${selectedImportable})
        </button>
      </div>
      <div class="review-list">${reviewCardsHtml}</div>
    ` : ''}
  `;
}

/* ==================== RESOURCE DETAIL INTELLIGENCE SECTION ==================== */
export function renderDetailIntelligenceSection(state, resource) {
  const intel = resource.intelligence || null;
  const activeMode = state.detailExplainMode || 'standard';
  const compareTarget = state.detailCompareId
    ? state.resources.find((r) => r.id === state.detailCompareId && r.id !== resource.id)
    : null;

  const compareOptions = state.resources
    .filter((r) => r.id !== resource.id)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((r) => `<option value="${escapeHtml(r.id)}" ${compareTarget?.id === r.id ? 'selected' : ''}>${escapeHtml(getResourceDisplaySlug(r))}</option>`)
    .join('');

  return `
    <section class="detail-section">
      <div class="detail-section-header" style="flex-wrap:wrap;gap:8px;">
        <h2 class="detail-section-title">${icon('cpu', 12)} Resource Intelligence ${intel ? renderIntelBadge(intel.status) : ''}</h2>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <div class="intel-mode-tabs" role="tablist" aria-label="Explanation mode">
            <button type="button" class="intel-mode-tab ${activeMode === 'simple' ? 'active' : ''}" data-action="set-explain-mode" data-mode="simple">Simple</button>
            <button type="button" class="intel-mode-tab ${activeMode === 'developer' ? 'active' : ''}" data-action="set-explain-mode" data-mode="developer">Developer</button>
            <button type="button" class="intel-mode-tab ${activeMode === 'example' ? 'active' : ''}" data-action="set-explain-mode" data-mode="example">Example</button>
          </div>
          <button type="button" class="btn btn-sm btn-primary" data-action="explain-resource" data-id="${escapeHtml(resource.id)}" ${state.explainingResourceId === resource.id ? 'disabled' : ''}>
            ${icon('cpu', 12)} ${state.explainingResourceId === resource.id ? 'Analysing...' : 'Explain This Resource'}
          </button>
        </div>
      </div>

      ${intel ? renderTenSectionGrid(intel, resource.description, resource.whySaved) : `
        <div class="alert-box">
          <span>No Resource Intelligence analysis stored yet. Click <strong>Explain This Resource</strong> to fetch available metadata (and AI explanation when a server-side AI provider is configured). Personal notes are never overwritten.</span>
        </div>
      `}

      <div class="link-related-bar" style="flex-wrap:wrap;">
        <select class="select-compact select-xs" id="compare-resource-select" style="flex:1;min-width:180px;">
          <option value="">Compare with another saved resource...</option>
          ${compareOptions}
        </select>
        ${compareTarget ? `<button type="button" class="btn btn-sm btn-ghost" data-action="clear-compare">Clear</button>` : ''}
      </div>

      ${compareTarget ? `
        <div class="compare-grid">
          <div class="intel-block">
            <span class="intel-block-label">${escapeHtml(getResourceDisplaySlug(resource))} (Current)</span>
            <span class="intel-block-text">${escapeHtml(resource.intelligence?.overview || resource.description || '—')}</span>
            <span class="form-hint">Problem: ${escapeHtml(resource.intelligence?.problemSolved || resource.problemSolves || '—')}</span>
            <span class="form-hint">Tags: ${escapeHtml((resource.tags || []).map((t) => `#${t}`).join(' ') || '—')}</span>
          </div>
          <div class="intel-block">
            <span class="intel-block-label">${escapeHtml(getResourceDisplaySlug(compareTarget))}</span>
            <span class="intel-block-text">${escapeHtml(compareTarget.intelligence?.overview || compareTarget.description || '—')}</span>
            <span class="form-hint">Problem: ${escapeHtml(compareTarget.intelligence?.problemSolved || compareTarget.problemSolves || '—')}</span>
            <span class="form-hint">Tags: ${escapeHtml((compareTarget.tags || []).map((t) => `#${t}`).join(' ') || '—')}</span>
          </div>
        </div>
      ` : ''}
    </section>
  `;
}

/* ==================== BULK REVIEW ITEM EDIT MODAL ==================== */
export function renderBulkEditModal(state, modal) {
  const item = modal.item;
  const typeOpts = RESOURCE_TYPES.map((t) =>
    `<option value="${t.id}" ${item.type === t.id ? 'selected' : ''}>${escapeHtml(t.label)}</option>`
  ).join('');
  const colButtons = state.collections.map((c) => `
    <button type="button" class="tag-picker-item ${(item.collections || []).includes(c.id) ? 'selected' : ''}" data-action="bulk-edit-toggle-col" data-id="${escapeHtml(c.id)}">
      ${escapeHtml(c.name)}
    </button>
  `).join('');

  return `
    <div class="modal-overlay" data-action="modal-backdrop">
      <form class="modal-dialog" id="bulk-edit-form" novalidate>
        <div class="modal-header">
          <h2 class="modal-title">Edit Staged Resource</h2>
          <button type="button" class="icon-btn" data-action="close-modal" aria-label="Close modal">${icon('close', 16)}</button>
        </div>
        <div class="modal-body">
          <div class="form-grid-2">
            <div class="form-field">
              <label class="form-label" for="be-name">Name</label>
              <input id="be-name" class="form-input" value="${escapeHtml(item.name)}" required />
            </div>
            <div class="form-field">
              <label class="form-label" for="be-type">Type</label>
              <select id="be-type" class="form-select">${typeOpts}</select>
            </div>
            <div class="form-field full">
              <label class="form-label" for="be-overview">What is it? / Overview</label>
              <textarea id="be-overview" class="form-textarea">${escapeHtml(item.intelligence?.overview || item.description || '')}</textarea>
            </div>
            <div class="form-field full">
              <label class="form-label" for="be-problem">Problem It Solves</label>
              <textarea id="be-problem" class="form-textarea">${escapeHtml(item.intelligence?.problemSolved || '')}</textarea>
            </div>
            <div class="form-field full">
              <label class="form-label" for="be-how">How It Works</label>
              <textarea id="be-how" class="form-textarea">${escapeHtml(item.intelligence?.howItWorks || '')}</textarea>
            </div>
            <div class="form-field full">
              <label class="form-label" for="be-tags">Tags (comma separated)</label>
              <input id="be-tags" class="form-input mono" value="${escapeHtml((item.tags || []).join(', '))}" />
            </div>
            <div class="form-field full">
              <span class="form-label">Collections</span>
              <div class="tag-picker">${colButtons}</div>
            </div>
            <div class="form-field full">
              <label class="form-label" for="be-notes">Personal Notes</label>
              <textarea id="be-notes" class="form-textarea" placeholder="Add your own notes...">${escapeHtml(item.personalNotes || '')}</textarea>
            </div>
          </div>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-sm" data-action="close-modal">Cancel</button>
          <button type="submit" class="btn btn-primary btn-sm">Save Changes</button>
        </div>
      </form>
    </div>
  `;
}
