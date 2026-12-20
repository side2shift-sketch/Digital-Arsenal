/* Digital Arsenal — Resource Domain Logic, Schema & Helpers */

import { canonicalizeUrl, parseGitHubRepositoryUrl } from './url-utils.js';
import { normalizeIntelligence } from './intelligence.js';

export const RESOURCE_TYPES = [
  { id: 'github', label: 'GitHub Repo', shortLabel: 'GitHub', icon: 'github' },
  { id: 'website', label: 'Website', shortLabel: 'Website', icon: 'globe' },
  { id: 'tool', label: 'Developer Tool', shortLabel: 'Tool', icon: 'wrench' },
  { id: 'api', label: 'API', shortLabel: 'API', icon: 'api' },
  { id: 'documentation', label: 'Documentation', shortLabel: 'Docs', icon: 'fileText' },
  { id: 'knowledge', label: 'Knowledge', shortLabel: 'Knowledge', icon: 'book' }
];

export const RESOURCE_STATUSES = [
  { id: 'inbox', label: 'Inbox', description: 'Recently captured, not yet organised' },
  { id: 'to-explore', label: 'To Explore', description: 'Reviewed and selected for investigation' },
  { id: 'explored', label: 'Explored', description: 'Opened and investigated' },
  { id: 'useful', label: 'Useful', description: 'Found genuinely useful or tested' },
  { id: 'archived', label: 'Archived', description: 'No longer active, kept for reference' }
];

export const TYPE_MAP = Object.fromEntries(RESOURCE_TYPES.map((t) => [t.id, t]));
export const STATUS_MAP = Object.fromEntries(RESOURCE_STATUSES.map((s) => [s.id, s]));

const LANGUAGE_COLORS = {
  Python: '#4B8BBE',
  JavaScript: '#E2C96B',
  TypeScript: '#569CD6',
  Rust: '#CE8E6D',
  Go: '#5FB8C9',
  'C++': '#D47B9A',
  C: '#9098A4',
  PHP: '#8A94C8',
  Java: '#C88D56',
  Shell: '#89C07A',
  SQL: '#B89AD4',
  HTML: '#D17A5A',
  CSS: '#7A9AD1',
  Ruby: '#C96B6B',
  Swift: '#DF8E64',
  Kotlin: '#9D83D1'
};

export function getLanguageColor(language) {
  if (!language) return '#666666';
  return LANGUAGE_COLORS[language] || '#8BCF9A';
}

export function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || `item-${Date.now().toString(36)}`;
}

export function generateId(prefix = 'res') {
  const rand = Math.random().toString(36).slice(2, 7);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

export function isValidUrl(rawUrl) {
  if (!rawUrl || !String(rawUrl).trim()) return false;
  try {
    const parsed = new URL(String(rawUrl).trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function normalizeUrl(rawUrl) {
  if (!rawUrl || !String(rawUrl).trim()) return '';
  try {
    const u = new URL(String(rawUrl).trim());
    u.hash = '';
    const pathname = u.pathname.replace(/\/+$/, '') || '/';
    return `${u.protocol}//${u.hostname.toLowerCase().replace(/^www\./, '')}${pathname}${u.search}`;
  } catch {
    return String(rawUrl).trim().toLowerCase().replace(/\/+$/, '');
  }
}

export function extractDomain(rawUrl) {
  if (!rawUrl) return '';
  try {
    const u = new URL(String(rawUrl).trim());
    return u.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function parseGitHubUrl(rawUrl) {
  if (!isValidUrl(rawUrl)) return null;
  try {
    const u = new URL(String(rawUrl).trim());
    if (u.hostname.toLowerCase().replace(/^www\./, '') !== 'github.com') return null;
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return null;
    return {
      owner: parts[0],
      name: parts[1].replace(/\.git$/i, '')
    };
  } catch {
    return null;
  }
}

export function toStringArray(input) {
  if (Array.isArray(input)) {
    return [...new Set(input.map((v) => String(v || '').trim()).filter(Boolean))];
  }
  if (typeof input === 'string') {
    return [...new Set(input.split(/[\n,]+/).map((v) => v.trim()).filter(Boolean))];
  }
  return [];
}

export function isValidNonArchivedStatus(status) {
  return Boolean(status && status !== 'archived' && STATUS_MAP[status]);
}

export function normalizeResource(raw = {}) {
  const now = new Date().toISOString();
  const type = TYPE_MAP[raw.type] ? raw.type : 'website';
  const status = STATUS_MAP[raw.status] ? raw.status : 'inbox';
  const url = String(raw.url || '').trim();
  const gh = type === 'github' ? parseGitHubUrl(url) : null;
  const domain = raw.domain || (url ? extractDomain(url) : '');
  const statusBeforeArchive = status === 'archived' && isValidNonArchivedStatus(raw.statusBeforeArchive)
    ? raw.statusBeforeArchive
    : null;

  // Preserve compatible unknown fields on the resource while normalizing known fields
  const forbidden = new Set(['accessToken', 'refreshToken', 'clientSecret', 'oauthState', 'codeVerifier', 'sessionId', 'da_session']);
  const preservedExtras = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      if (!forbidden.has(k) && k !== 'collection' && k !== 'shortExplanation' && k !== 'whyMatters') {
        preservedExtras[k] = v;
      }
    }
  }

  const normalized = {
    ...preservedExtras,
    id: String(raw.id || generateId('res')).trim(),
    type,
    name: String(raw.name || gh?.name || domain || 'Untitled Resource').trim(),
    url,
    description: String(raw.description || raw.shortExplanation || '').trim(),
    problemSolves: String(raw.problemSolves || '').trim(),
    whySaved: String(raw.whySaved || raw.whyMatters || '').trim(),
    useCases: toStringArray(raw.useCases),
    gettingStarted: String(raw.gettingStarted || '').trim(),
    personalNotes: String(raw.personalNotes || '').trim(),
    collections: toStringArray(raw.collections || (raw.collection ? [raw.collection] : [])),
    tags: toStringArray(raw.tags).map((t) => slugify(t)),
    status,
    statusBeforeArchive,
    relatedIds: [],
    createdAt: raw.createdAt || now,
    updatedAt: raw.updatedAt || raw.createdAt || now,
    lastViewedAt: raw.lastViewedAt || null,
    lastExploredAt: raw.lastExploredAt || null,
    activity: Array.isArray(raw.activity) && raw.activity.length
      ? raw.activity.map((a) => ({
          type: String(a.type || 'info'),
          message: String(a.message || ''),
          timestamp: a.timestamp || raw.createdAt || now
        }))
      : [{ type: 'created', message: 'Added to library', timestamp: raw.createdAt || now }]
  };

  // Deduplicate and prevent self-references in relatedIds
  normalized.relatedIds = toStringArray(raw.relatedIds).filter((rid) => rid !== normalized.id);

  // Stage 2 backward-compatible optional metadata & intelligence fields
  if (raw.originalUrl) normalized.originalUrl = String(raw.originalUrl).trim();
  if (raw.normalisedUrl) normalized.normalisedUrl = String(raw.normalisedUrl).trim();
  if (raw.metadataSource) normalized.metadataSource = String(raw.metadataSource).trim();
  if (raw.parentRepoUrl) normalized.parentRepoUrl = String(raw.parentRepoUrl).trim();
  if (raw.repoBranch) normalized.repoBranch = String(raw.repoBranch).trim();
  if (raw.repoSubpath) normalized.repoSubpath = String(raw.repoSubpath).trim();
  if (raw.license) normalized.license = String(raw.license).trim();
  if (raw.defaultBranch) normalized.defaultBranch = String(raw.defaultBranch).trim();
  if (raw.repoCreatedAt) normalized.repoCreatedAt = String(raw.repoCreatedAt).trim();
  if (raw.intelligence) {
    normalized.intelligence = normalizeIntelligence(raw.intelligence);
  }

  // Type-specific fields
  if (type === 'github') {
    normalized.owner = String(raw.owner || gh?.owner || '').trim();
    normalized.language = String(raw.language || '').trim();
    normalized.stars = raw.stars !== '' && raw.stars !== null && raw.stars !== undefined && !Number.isNaN(Number(raw.stars))
      ? Math.max(0, Math.floor(Number(raw.stars)))
      : null;
    normalized.forks = raw.forks !== '' && raw.forks !== null && raw.forks !== undefined && !Number.isNaN(Number(raw.forks))
      ? Math.max(0, Math.floor(Number(raw.forks)))
      : null;
    normalized.repoUpdatedAt = raw.repoUpdatedAt || null;
    normalized.topics = toStringArray(raw.topics);
  } else if (type === 'website' || type === 'documentation') {
    normalized.domain = domain;
    normalized.category = String(raw.category || '').trim();
  } else if (type === 'tool') {
    normalized.domain = domain;
    normalized.category = String(raw.category || '').trim();
    normalized.supportedTechnologies = toStringArray(raw.supportedTechnologies);
  } else if (type === 'api') {
    normalized.domain = domain;
    normalized.category = String(raw.category || '').trim();
    normalized.authType = String(raw.authType || '').trim();
    normalized.supportedTechnologies = toStringArray(raw.supportedTechnologies);
  } else if (type === 'knowledge') {
    normalized.category = String(raw.category || '').trim();
    normalized.relatedTechnologies = toStringArray(raw.relatedTechnologies);
  }

  return normalized;
}

export function getResourceTechnologies(resource) {
  if (!resource) return [];
  const tech = [];
  if (resource.language) tech.push(resource.language);
  if (Array.isArray(resource.topics)) tech.push(...resource.topics);
  if (Array.isArray(resource.supportedTechnologies)) tech.push(...resource.supportedTechnologies);
  if (Array.isArray(resource.relatedTechnologies)) tech.push(...resource.relatedTechnologies);
  return [...new Set(tech.filter(Boolean))];
}

export function getResourceDisplaySlug(resource) {
  if (resource.type === 'github' && resource.owner) {
    return `${resource.owner}/${resource.name}`;
  }
  return resource.name;
}

export function findDuplicateResource(resources, candidate, excludeId = null) {
  const candCanonical = candidate.url ? canonicalizeUrl(candidate.url) : '';
  const candGh = candidate.url ? parseGitHubRepositoryUrl(candidate.url) : null;
  const candOwner = String(candidate.owner || candGh?.owner || '').trim().toLowerCase();
  const candName = String(candidate.name || candGh?.name || '').trim().toLowerCase();

  return resources.find((existing) => {
    if (excludeId && existing.id === excludeId) return false;

    // 1. Canonical normalised URL match (strips trailing slashes, fragments, safe tracking params)
    if (candCanonical && existing.url && canonicalizeUrl(existing.url) === candCanonical) {
      return true;
    }

    // 2. Canonical GitHub repository identity match (handles /tree/, /blob/, /issues/, /releases/)
    const existingGh = existing.url ? parseGitHubRepositoryUrl(existing.url) : null;
    if (candGh && existingGh && candGh.canonicalKey === existingGh.canonicalKey) {
      return true;
    }

    if (
      candidate.type === 'github' &&
      existing.type === 'github' &&
      candOwner &&
      candName &&
      String(existing.owner || '').toLowerCase() === candOwner &&
      String(existing.name || '').toLowerCase() === candName
    ) {
      return true;
    }
    return false;
  }) || null;
}

/**
 * Finds related resources based on explicit manual links + shared tags/collections/technologies.
 * Returns objects: { resource, score, manual, reasons }
 */
export function getRelatedResources(target, allResources, limit = 6) {
  if (!target) return [];
  const manualSet = new Set(target.relatedIds || []);
  const targetTags = new Set(target.tags || []);
  const targetCols = new Set(target.collections || []);
  const targetTech = new Set(getResourceTechnologies(target).map((t) => t.toLowerCase()));

  const scored = [];
  for (const candidate of allResources) {
    if (candidate.id === target.id) continue;
    const manual = manualSet.has(candidate.id) || (candidate.relatedIds || []).includes(target.id);
    const sharedTags = (candidate.tags || []).filter((t) => targetTags.has(t));
    const sharedCols = (candidate.collections || []).filter((c) => targetCols.has(c));
    const sharedTech = getResourceTechnologies(candidate).filter((t) => targetTech.has(t.toLowerCase()));

    const score = (manual ? 100 : 0) + sharedTags.length * 4 + sharedCols.length * 2 + sharedTech.length * 1.5;
    if (score <= 0) continue;

    const reasons = [];
    if (manual) reasons.push('linked');
    if (sharedTags.length) reasons.push(`${sharedTags.slice(0, 2).map((t) => `#${t}`).join(' ')}`);
    if (!reasons.length && sharedCols.length) reasons.push('same collection');
    if (!reasons.length && sharedTech.length) reasons.push(sharedTech[0]);

    scored.push({ resource: candidate, score, manual, reasons });
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

export function formatCount(num) {
  if (num === null || num === undefined || Number.isNaN(Number(num))) return '—';
  const n = Number(num);
  if (n >= 1000000) return `${(n / 1000000).toFixed(1).replace(/\.0$/, '')}m`;
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(n);
}

export function formatRelativeDate(isoDate) {
  if (!isoDate) return 'Never';
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return '—';
  const now = Date.now();
  const diffMs = now - date.getTime();
  const diffSec = Math.floor(diffMs / 1000);
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  const diffMo = Math.floor(diffDay / 30);
  if (diffMo < 12) return `${diffMo}mo ago`;
  const diffYr = Math.floor(diffDay / 365);
  return `${diffYr}y ago`;
}

export function formatDateTime(isoDate) {
  if (!isoDate) return 'Never';
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

export function formatDateShort(isoDate) {
  if (!isoDate) return '—';
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric'
  });
}

export function statusTransitionMessage(fromStatus, toStatus) {
  const fromLabel = STATUS_MAP[fromStatus]?.label || fromStatus;
  const toLabel = STATUS_MAP[toStatus]?.label || toStatus;
  return `Status changed: ${fromLabel} → ${toLabel}`;
}

/**
 * Pure domain transition: archives a resource while remembering its prior status.
 * Guards against archiving an already archived resource.
 */
export function archiveResource(resource, timestamp = new Date().toISOString()) {
  if (!resource || resource.status === 'archived') {
    return { changed: false, resource };
  }
  const previousStatus = isValidNonArchivedStatus(resource.status) ? resource.status : 'to-explore';
  const prevLabel = STATUS_MAP[previousStatus]?.label || previousStatus;
  const nextActivity = [
    ...(Array.isArray(resource.activity) ? resource.activity : []),
    {
      type: 'status',
      message: `Archived (previous status: ${prevLabel})`,
      timestamp
    }
  ];
  return {
    changed: true,
    previousStatus,
    resource: {
      ...resource,
      status: 'archived',
      statusBeforeArchive: previousStatus,
      updatedAt: timestamp,
      activity: nextActivity
    }
  };
}

/**
 * Pure domain transition: restores an archived resource to its previous status.
 * Falls back cleanly to 'to-explore' for legacy resources lacking statusBeforeArchive.
 */
export function restoreResource(resource, timestamp = new Date().toISOString()) {
  if (!resource || resource.status !== 'archived') {
    return { changed: false, resource };
  }
  const restoredStatus = isValidNonArchivedStatus(resource.statusBeforeArchive)
    ? resource.statusBeforeArchive
    : 'to-explore';
  const restoredLabel = STATUS_MAP[restoredStatus]?.label || restoredStatus;
  const hadStoredStatus = isValidNonArchivedStatus(resource.statusBeforeArchive);
  const nextActivity = [
    ...(Array.isArray(resource.activity) ? resource.activity : []),
    {
      type: 'status',
      message: hadStoredStatus
        ? `Restored from archive → ${restoredLabel}`
        : `Restored from archive → ${restoredLabel} (default)`,
      timestamp
    }
  ];
  return {
    changed: true,
    restoredStatus,
    resource: {
      ...resource,
      status: restoredStatus,
      statusBeforeArchive: null,
      updatedAt: timestamp,
      activity: nextActivity
    }
  };
}

/**
 * Pure domain transition for arbitrary status changes, keeping archive metadata consistent.
 */
export function transitionResourceStatus(resource, newStatus, timestamp = new Date().toISOString()) {
  if (!resource || !STATUS_MAP[newStatus] || resource.status === newStatus) {
    return { changed: false, resource };
  }
  if (newStatus === 'archived') {
    return archiveResource(resource, timestamp);
  }
  const oldStatus = resource.status;
  const nextActivity = [
    ...(Array.isArray(resource.activity) ? resource.activity : []),
    {
      type: 'status',
      message: oldStatus === 'archived'
        ? `Restored from archive → ${STATUS_MAP[newStatus]?.label || newStatus}`
        : statusTransitionMessage(oldStatus, newStatus),
      timestamp
    }
  ];
  return {
    changed: true,
    resource: {
      ...resource,
      status: newStatus,
      statusBeforeArchive: null,
      updatedAt: timestamp,
      lastExploredAt: (newStatus === 'explored' || newStatus === 'useful')
        ? timestamp
        : (resource.lastExploredAt || null),
      activity: nextActivity
    }
  };
}
