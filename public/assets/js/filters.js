/* Digital Arsenal — Combined Filters, Sorting & Derived Analytics */

import { scoreResourceMatch } from './search.js';

export const SORT_OPTIONS = [
  { id: 'recently-added', label: 'Recently Added' },
  { id: 'recently-updated', label: 'Recently Updated' },
  { id: 'alphabetical', label: 'Alphabetical (A–Z)' },
  { id: 'recently-viewed', label: 'Most Recently Viewed' }
];

function timestampOf(iso) {
  if (!iso) return 0;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? 0 : t;
}

/**
 * Applies view context + all active filters + search + sorting together.
 */
export function filterAndSortResources(resources, state) {
  const {
    view,
    searchQuery,
    filterType,
    filterStatus,
    filterCollection,
    filterTags,
    filterLanguage,
    sortBy
  } = state;

  const activeTags = Array.isArray(filterTags) ? filterTags : [];
  const hasSearch = Boolean(String(searchQuery || '').trim());
  const scored = [];

  for (const r of resources) {
    // View scoping
    if (view === 'inbox' && r.status !== 'inbox') continue;
    if (view === 'recent' && !r.lastViewedAt) continue;

    // Library shows all non-archived resources by default.
    // Archived items remain accessible via explicit status === 'archived'.
    if (view === 'library' && !filterStatus && r.status === 'archived') continue;

    if (filterType && r.type !== filterType) continue;
    if (filterStatus && r.status !== filterStatus) continue;
    if (filterCollection && !(r.collections || []).includes(filterCollection)) continue;
    if (filterLanguage && String(r.language || '') !== filterLanguage) continue;
    if (activeTags.length > 0 && !activeTags.every((t) => (r.tags || []).includes(t))) continue;

    const matchScore = hasSearch ? scoreResourceMatch(r, searchQuery) : 1;
    if (matchScore === 0) continue;

    scored.push({ resource: r, score: matchScore });
  }

  // Sort
  scored.sort((a, b) => {
    const ra = a.resource;
    const rb = b.resource;

    // Respect view defaults when user is on Recently Viewed
    if (view === 'recent' && sortBy === 'recently-added' && !hasSearch) {
      return timestampOf(rb.lastViewedAt) - timestampOf(ra.lastViewedAt);
    }

    switch (sortBy) {
      case 'alphabetical':
        return ra.name.localeCompare(rb.name, undefined, { sensitivity: 'base' });
      case 'recently-updated':
        return timestampOf(rb.updatedAt || rb.repoUpdatedAt) - timestampOf(ra.updatedAt || ra.repoUpdatedAt);
      case 'recently-viewed':
        return timestampOf(rb.lastViewedAt) - timestampOf(ra.lastViewedAt);
      case 'recently-added':
      default:
        if (hasSearch && b.score !== a.score) return b.score - a.score;
        return timestampOf(rb.createdAt) - timestampOf(ra.createdAt);
    }
  });

  return scored.map((entry) => entry.resource);
}

/**
 * Calculates all dynamic dashboard, sidebar, collection, and tag counts from live data.
 */
export function computeLibraryStats(resources, collections, tags) {
  const byType = { github: 0, website: 0, tool: 0, api: 0, documentation: 0, knowledge: 0 };
  const byStatus = { inbox: 0, 'to-explore': 0, explored: 0, useful: 0, archived: 0 };
  const byCollection = {};
  const byTag = {};
  const languagesSet = new Set();

  let recentlyViewedCount = 0;

  for (const c of collections) byCollection[c.id] = 0;
  for (const t of tags) byTag[t.id] = 0;

  for (const r of resources) {
    if (byType[r.type] !== undefined) byType[r.type]++;
    if (byStatus[r.status] !== undefined) byStatus[r.status]++;
    if (r.lastViewedAt) recentlyViewedCount++;
    if (r.language) languagesSet.add(r.language);

    for (const cid of r.collections || []) {
      byCollection[cid] = (byCollection[cid] || 0) + 1;
    }
    for (const tid of r.tags || []) {
      byTag[tid] = (byTag[tid] || 0) + 1;
    }
  }

  const languages = [...languagesSet].sort((a, b) => a.localeCompare(b));
  const activeCount = resources.length - byStatus.archived;

  return {
    total: resources.length,
    activeCount,
    byType,
    byStatus,
    byCollection,
    byTag,
    recentlyViewedCount,
    languages
  };
}

export function getDashboardSlices(resources) {
  const nonArchived = resources.filter((r) => r.status !== 'archived');

  const recentlyAdded = [...resources]
    .sort((a, b) => timestampOf(b.createdAt) - timestampOf(a.createdAt))
    .slice(0, 4);

  const continueExploring = resources
    .filter((r) => r.status === 'to-explore')
    .sort((a, b) => timestampOf(b.updatedAt) - timestampOf(a.updatedAt))
    .slice(0, 4);

  const recentlyViewed = resources
    .filter((r) => Boolean(r.lastViewedAt))
    .sort((a, b) => timestampOf(b.lastViewedAt) - timestampOf(a.lastViewedAt))
    .slice(0, 4);

  const topActiveCount = nonArchived.length;

  return { recentlyAdded, continueExploring, recentlyViewed, topActiveCount };
}

export function getDiscoverySlices(resources) {
  const unexplored = resources
    .filter((r) => r.status === 'to-explore' || r.status === 'inbox')
    .sort((a, b) => timestampOf(b.createdAt) - timestampOf(a.createdAt));

  const stale = resources
    .filter((r) => r.status !== 'archived')
    .sort((a, b) => timestampOf(a.lastViewedAt || a.createdAt) - timestampOf(b.lastViewedAt || b.createdAt))
    .slice(0, 8);

  const recentlyArchived = resources
    .filter((r) => r.status === 'archived')
    .sort((a, b) => timestampOf(b.updatedAt) - timestampOf(a.updatedAt));

  return { unexplored, stale, recentlyArchived };
}

export function pickRandomResource(resources, excludeId = null) {
  if (!resources.length) return null;
  const pool = resources.length > 1 && excludeId
    ? resources.filter((r) => r.id !== excludeId)
    : resources;
  const idx = Math.floor(Math.random() * pool.length);
  return pool[idx];
}

export function hasActiveFilters(state) {
  return Boolean(
    String(state.searchQuery || '').trim() ||
    state.filterType ||
    state.filterStatus ||
    state.filterCollection ||
    state.filterLanguage ||
    (state.filterTags && state.filterTags.length > 0)
  );
}
