/* Digital Arsenal — Storage Layer (Phase 1: JSON Seed + localStorage)
 *
 * Designed around a pluggable adapter interface so Phase 2 can introduce a
 * GitHubStorageAdapter without rewriting UI, search, or filtering modules.
 *
 * IMPORTANT: No GitHub credentials or secrets belong in frontend source code.
 */

import {
  normalizeResource,
  findDuplicateResource,
  isValidUrl,
  isValidNonArchivedStatus,
  slugify,
  generateId,
  TYPE_MAP,
  STATUS_MAP
} from './resources.js';

export const STORAGE_KEY = 'digital_arsenal_state_v1';
export const CORRUPT_BACKUP_KEY = 'digital_arsenal_state_v1_corrupt';
export const PREFS_KEY = 'digital_arsenal_prefs_v1';
export const SCHEMA_VERSION = 1;

const SEED_URLS = {
  resources: './data/resources.json',
  collections: './data/collections.json',
  tags: './data/tags.json'
};

function getDefaultStorage() {
  if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
    return globalThis.localStorage;
  }
  return null;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function cloneResource(resource) {
  return {
    ...resource,
    useCases: [...(resource.useCases || [])],
    collections: [...(resource.collections || [])],
    tags: [...(resource.tags || [])],
    relatedIds: [...(resource.relatedIds || [])],
    activity: (resource.activity || []).map((a) => ({ ...a })),
    ...(resource.topics ? { topics: [...resource.topics] } : {}),
    ...(resource.supportedTechnologies ? { supportedTechnologies: [...resource.supportedTechnologies] } : {}),
    ...(resource.relatedTechnologies ? { relatedTechnologies: [...resource.relatedTechnologies] } : {}),
    ...(resource.intelligence ? {
      intelligence: {
        ...resource.intelligence,
        whenToUse: [...(resource.intelligence.whenToUse || [])],
        practicalExamples: [...(resource.intelligence.practicalExamples || [])],
        technologies: [...(resource.intelligence.technologies || [])],
        targetAudience: [...(resource.intelligence.targetAudience || [])],
        limitations: [...(resource.intelligence.limitations || [])],
        alternatives: [...(resource.intelligence.alternatives || [])],
        sources: (resource.intelligence.sources || []).map((s) => ({ ...s }))
      }
    } : {})
  };
}

/**
 * Loads the static seed JSON files shipped with the repository.
 * Fails cleanly if opened over file:// where fetch is blocked by CORS.
 */
export async function loadSeedData() {
  const [resResp, colResp, tagResp] = await Promise.all([
    fetch(SEED_URLS.resources, { cache: 'no-cache' }),
    fetch(SEED_URLS.collections, { cache: 'no-cache' }),
    fetch(SEED_URLS.tags, { cache: 'no-cache' })
  ]);

  // On static deployments where private ./data/*.json are intentionally omitted (404),
  // initialize cleanly with an empty library rather than failing app startup.
  if (resResp.status === 404 || colResp.status === 404 || tagResp.status === 404) {
    return {
      version: SCHEMA_VERSION,
      source: 'empty-initial',
      lastSavedAt: new Date().toISOString(),
      resources: [],
      collections: [],
      tags: []
    };
  }

  if (!resResp.ok || !colResp.ok || !tagResp.ok) {
    throw new Error('Failed to load initial JSON datasets from ./data/');
  }

  const [rawResources, rawCollections, rawTags] = await Promise.all([
    resResp.json(),
    colResp.json(),
    tagResp.json()
  ]);

  return enforceLibraryIntegrity({
    version: SCHEMA_VERSION,
    source: 'seed',
    lastSavedAt: new Date().toISOString(),
    resources: (Array.isArray(rawResources) ? rawResources : []).map(normalizeResource),
    collections: normalizeCollections(rawCollections),
    tags: normalizeTags(rawTags)
  });
}

export function normalizeCollections(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item) continue;
    const name = typeof item === 'string' ? item.trim() : String(item.name || '').trim();
    if (!name) continue;
    const id = typeof item === 'object' && item.id ? slugify(item.id) : slugify(name);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      ...(typeof item === 'object' ? item : {}),
      id,
      name,
      description: typeof item === 'object' && item.description ? String(item.description).trim() : ''
    });
  }
  return out;
}

export function normalizeTags(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item) continue;
    const rawName = typeof item === 'string' ? item : item.name || item.id;
    const name = slugify(rawName);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({
      ...(typeof item === 'object' ? item : {}),
      id: name,
      name
    });
  }
  return out;
}

/**
 * Guarantees library invariants on load/reset/replace:
 * - Unique resource IDs
 * - Valid types, statuses, and consistent statusBeforeArchive
 * - Resolved collection and tag definitions
 * - Valid, deduplicated, non-self relatedIds
 */
export function enforceLibraryIntegrity(state) {
  const seenIds = new Set();
  const resources = (Array.isArray(state.resources) ? state.resources : []).map((raw, idx) => {
    const r = normalizeResource(raw);
    if (seenIds.has(r.id)) {
      r.id = `${r.id}-${idx}-${generateId('dup').slice(-4)}`;
    }
    seenIds.add(r.id);
    return r;
  });

  const validIds = new Set(resources.map((r) => r.id));
  resources.forEach((r) => {
    r.relatedIds = [...new Set((r.relatedIds || []).filter((rid) => rid !== r.id && validIds.has(rid)))];
  });

  const collections = normalizeCollections(state.collections || []);
  const colIds = new Set(collections.map((c) => c.id));
  resources.forEach((r) => {
    r.collections = [...new Set((r.collections || []).map((cid) => slugify(cid)))];
    r.collections.forEach((cid) => {
      if (!colIds.has(cid)) {
        colIds.add(cid);
        collections.push({
          id: cid,
          name: cid.replace(/-/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase()),
          description: ''
        });
      }
    });
  });

  const tags = normalizeTags(state.tags || []);
  const tagIds = new Set(tags.map((t) => t.id));
  resources.forEach((r) => {
    r.tags = [...new Set((r.tags || []).map((tid) => slugify(tid)))];
    r.tags.forEach((tid) => {
      if (!tagIds.has(tid)) {
        tagIds.add(tid);
        tags.push({ id: tid, name: tid });
      }
    });
  });

  return {
    ...state,
    version: state.version || SCHEMA_VERSION,
    resources,
    collections,
    tags,
    ...(state.settings ? { settings: state.settings } : {}),
    ...(state.extraFields ? { extraFields: state.extraFields } : {})
  };
}

/**
 * LocalStorageAdapter — Phase 1 persistence adapter.
 * Accepts optional custom storage & seed loader for deterministic unit testing.
 * A future GitHubStorageAdapter can implement the same { load, save, reset } shape.
 */
export const localStorageAdapter = {
  name: 'localStorage',

  async load({ storage = getDefaultStorage(), seedLoader = loadSeedData } = {}) {
    let raw = null;
    if (storage) {
      try {
        raw = storage.getItem(STORAGE_KEY);
      } catch (err) {
        console.warn('Digital Arsenal: Could not read localStorage.', err);
      }
    }

    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (isPlainObject(parsed) && Array.isArray(parsed.resources) && Array.isArray(parsed.collections)) {
          return enforceLibraryIntegrity({
            version: parsed.version || SCHEMA_VERSION,
            source: 'local',
            lastSavedAt: parsed.lastSavedAt || new Date().toISOString(),
            resources: parsed.resources,
            collections: parsed.collections,
            tags: parsed.tags || [],
            recoveredFromCorruption: false
          });
        }
        throw new Error('Stored payload is missing required resources or collections arrays.');
      } catch (err) {
        console.warn('Digital Arsenal: Corrupt localStorage payload detected.', err);
        // Preserve corrupt raw data under a separate backup key — never discard silently
        if (storage) {
          try {
            storage.setItem(CORRUPT_BACKUP_KEY, raw);
          } catch {
            // Best-effort backup only
          }
        }
        const seed = await seedLoader();
        return {
          ...seed,
          source: 'seed-recovery',
          recoveredFromCorruption: true,
          corruptionMessage: `Stored browser data was unreadable (${err.message}). A raw copy was preserved under "${CORRUPT_BACKUP_KEY}" and demo data was loaded in memory without overwriting your old key.`
        };
      }
    }

    const seed = await seedLoader();
    try {
      this.save(seed, { storage });
    } catch {
      // Allow initial app load even if storage is unavailable
    }
    return seed;
  },

  save(state, { storage = getDefaultStorage() } = {}) {
    if (!storage) {
      throw new Error('Browser localStorage is unavailable in this environment.');
    }
    const payload = {
      version: SCHEMA_VERSION,
      source: 'local',
      lastSavedAt: new Date().toISOString(),
      resources: state.resources,
      collections: state.collections,
      tags: state.tags
    };
    const serialized = JSON.stringify(payload);
    // Write directly without removing existing data first; throws on quota/security errors
    storage.setItem(STORAGE_KEY, serialized);
    return payload.lastSavedAt;
  },

  async reset({ storage = getDefaultStorage(), seedLoader = loadSeedData } = {}) {
    const seed = await seedLoader();
    if (storage) {
      this.save(seed, { storage });
    }
    return seed;
  },

  getStorageInfo({ storage = getDefaultStorage() } = {}) {
    let raw = '';
    try {
      raw = storage ? (storage.getItem(STORAGE_KEY) || '') : '';
    } catch {
      raw = '';
    }
    const bytes = typeof Blob !== 'undefined'
      ? new Blob([raw]).size
      : Buffer.byteLength(raw, 'utf8');
    return {
      bytes,
      kb: (bytes / 1024).toFixed(1),
      hasLocalData: Boolean(raw)
    };
  }
};

export function loadPrefs(storage = getDefaultStorage()) {
  const defaults = {
    viewMode: 'grid',
    sidebarCollapsed: false
  };
  try {
    const raw = storage ? storage.getItem(PREFS_KEY) : null;
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    return {
      viewMode: parsed.viewMode === 'list' ? 'list' : 'grid',
      sidebarCollapsed: Boolean(parsed.sidebarCollapsed)
    };
  } catch {
    return defaults;
  }
}

export function savePrefs(prefs, storage = getDefaultStorage()) {
  try {
    if (storage) storage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors for UI preferences
  }
}

/**
 * Builds the canonical export backup object containing all resource fields,
 * personal notes, relationships, archive restoration metadata, and activity history.
 */
export function createExportPayload(state, exportedAt = new Date().toISOString()) {
  return {
    app: 'Digital Arsenal',
    version: SCHEMA_VERSION,
    exportedAt,
    resources: (state.resources || []).map(cloneResource),
    collections: (state.collections || []).map((c) => ({ ...c })),
    tags: (state.tags || []).map((t) => ({ ...t }))
  };
}

/**
 * Downloads the library as a formatted JSON file.
 */
export function exportLibraryToJson(state) {
  const dateStr = new Date().toISOString().slice(0, 10);
  const payload = createExportPayload(state);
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

/**
 * Downloads a structured JSON report of import validation errors and warnings.
 */
export function downloadImportErrorReport(filename, validation) {
  const dateStr = new Date().toISOString().slice(0, 10);
  const report = {
    app: 'Digital Arsenal',
    reportType: 'Import Validation Report',
    sourceFile: filename,
    generatedAt: new Date().toISOString(),
    summary: validation.summary,
    errors: validation.errors,
    warnings: validation.warnings
  };
  const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `digital-arsenal-import-errors-${dateStr}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * Strict JSON import validator.
 *
 * Policy: If ANY validation error exists, `valid` is false and `data` is null.
 * Callers MUST block both Merge and Replace when `valid === false` to prevent
 * partial imports or silent data loss.
 */
export function validateImportPayload(parsed, existingResources = []) {
  const errors = [];
  const warnings = [];
  const emptySummary = {
    totalFound: 0,
    validCount: 0,
    invalidCount: 0,
    duplicateCount: 0,
    collectionCount: 0,
    tagCount: 0
  };

  if (!parsed || typeof parsed !== 'object') {
    errors.push('JSON root must be an object containing "resources" or a plain array of resource objects.');
    return { valid: false, errors, warnings, summary: emptySummary, data: null };
  }

  let rawResources;
  let hasExplicitCollections = false;
  let hasExplicitTags = false;
  let rawCollections = [];
  let rawTags = [];

  if (Array.isArray(parsed)) {
    rawResources = parsed;
    warnings.push('Plain resource array detected: collections and tags will be inferred and normalised from resource entries.');
  } else {
    if (!Array.isArray(parsed.resources)) {
      errors.push('Missing required "resources" array at the root level.');
      return { valid: false, errors, warnings, summary: emptySummary, data: null };
    }
    rawResources = parsed.resources;

    if (parsed.collections !== undefined) {
      if (!Array.isArray(parsed.collections)) {
        errors.push('"collections" must be an array when provided.');
      } else {
        hasExplicitCollections = true;
        rawCollections = parsed.collections;
      }
    } else {
      warnings.push('No "collections" array present: referenced collections will be inferred.');
    }

    if (parsed.tags !== undefined) {
      if (!Array.isArray(parsed.tags)) {
        errors.push('"tags" must be an array when provided.');
      } else {
        hasExplicitTags = true;
        rawTags = parsed.tags;
      }
    } else {
      warnings.push('No "tags" array present: referenced tags will be inferred.');
    }
  }

  // Validate explicit collections definitions
  const declaredColIds = new Set();
  if (hasExplicitCollections) {
    rawCollections.forEach((col, idx) => {
      if (typeof col === 'string') {
        if (!col.trim()) errors.push(`Collection #${idx + 1} cannot be an empty string.`);
        else declaredColIds.add(slugify(col));
      } else if (isPlainObject(col)) {
        const name = typeof col.name === 'string' ? col.name.trim() : '';
        const id = typeof col.id === 'string' ? col.id.trim() : '';
        if (!name) errors.push(`Collection #${idx + 1} is missing a required string "name".`);
        if (col.id !== undefined && (typeof col.id !== 'string' || !id)) {
          errors.push(`Collection #${idx + 1} has an invalid "id" field.`);
        }
        const resolvedId = id ? slugify(id) : (name ? slugify(name) : '');
        if (resolvedId) {
          if (declaredColIds.has(resolvedId)) {
            errors.push(`Collection #${idx + 1} duplicates collection ID "${resolvedId}".`);
          }
          declaredColIds.add(resolvedId);
        }
      } else {
        errors.push(`Collection #${idx + 1} must be an object or string.`);
      }
    });
  }

  // Validate explicit tags definitions
  const declaredTagIds = new Set();
  if (hasExplicitTags) {
    rawTags.forEach((tag, idx) => {
      if (typeof tag === 'string') {
        if (!tag.trim()) errors.push(`Tag #${idx + 1} cannot be an empty string.`);
        else declaredTagIds.add(slugify(tag));
      } else if (isPlainObject(tag)) {
        const name = typeof tag.name === 'string' ? tag.name.trim() : '';
        const id = typeof tag.id === 'string' ? tag.id.trim() : '';
        if (!name && !id) {
          errors.push(`Tag #${idx + 1} must include a non-empty string "name" or "id".`);
        }
        const resolvedId = slugify(id || name);
        if (resolvedId) {
          if (declaredTagIds.has(resolvedId)) {
            errors.push(`Tag #${idx + 1} duplicates tag ID "${resolvedId}".`);
          }
          declaredTagIds.add(resolvedId);
        }
      } else {
        errors.push(`Tag #${idx + 1} must be an object or string.`);
      }
    });
  }

  const normalizedResources = [];
  const seenIds = new Set();
  const invalidIndices = new Set();
  const existingArr = Array.isArray(existingResources) ? existingResources : [];
  let duplicateCount = 0;

  const stringFields = ['description', 'shortExplanation', 'problemSolves', 'whySaved', 'whyMatters', 'gettingStarted', 'personalNotes', 'owner', 'language', 'domain', 'category', 'authType'];
  const stringArrayFields = ['useCases', 'topics', 'supportedTechnologies', 'relatedTechnologies', 'collections', 'tags', 'relatedIds'];

  rawResources.forEach((item, index) => {
    const label = `Resource #${index + 1}`;
    const itemErrors = [];

    if (!isPlainObject(item)) {
      errors.push(`${label} must be a JSON object.`);
      invalidIndices.add(index);
      return;
    }

    // Required name
    if (typeof item.name !== 'string' || !item.name.trim()) {
      itemErrors.push(`${label} is missing a required non-empty string "name".`);
    }

    // Required valid type
    if (typeof item.type !== 'string' || !TYPE_MAP[item.type]) {
      itemErrors.push(`${label} ("${item.name || 'unnamed'}") has missing or invalid type "${item.type}". Expected one of: ${Object.keys(TYPE_MAP).join(', ')}.`);
    }

    // Required valid status
    if (typeof item.status !== 'string' || !STATUS_MAP[item.status]) {
      itemErrors.push(`${label} ("${item.name || 'unnamed'}") has missing or invalid status "${item.status}". Expected one of: ${Object.keys(STATUS_MAP).join(', ')}.`);
    }

    // ID uniqueness & type
    let idValue = '';
    if (item.id !== undefined) {
      if (typeof item.id !== 'string' || !item.id.trim()) {
        itemErrors.push(`${label} ("${item.name || 'unnamed'}") has an invalid non-string or empty "id".`);
      } else {
        idValue = item.id.trim();
        if (seenIds.has(idValue)) {
          itemErrors.push(`${label} ("${item.name || 'unnamed'}") has duplicate ID "${idValue}". Every resource ID must be unique.`);
        } else {
          seenIds.add(idValue);
        }
      }
    } else {
      warnings.push(`${label} ("${item.name || 'unnamed'}") has no "id" — a unique ID will be generated on import.`);
    }

    // URL type & format
    if (item.url !== undefined && item.url !== null) {
      if (typeof item.url !== 'string') {
        itemErrors.push(`${label} ("${item.name || 'unnamed'}") has a non-string "url" field.`);
      } else if (item.url.trim() && !isValidUrl(item.url)) {
        itemErrors.push(`${label} ("${item.name || 'unnamed'}") has invalid URL "${item.url}". Must start with http:// or https://.`);
      }
    }

    // Optional string fields type check
    for (const field of stringFields) {
      if (item[field] !== undefined && item[field] !== null && typeof item[field] !== 'string') {
        itemErrors.push(`${label} ("${item.name || 'unnamed'}") field "${field}" must be a string.`);
      }
    }

    // Optional string array fields type check
    for (const field of stringArrayFields) {
      if (item[field] !== undefined && item[field] !== null && !isStringArray(item[field])) {
        itemErrors.push(`${label} ("${item.name || 'unnamed'}") field "${field}" must be an array of strings.`);
      }
    }

    // Numeric fields type check
    for (const field of ['stars', 'forks']) {
      const v = item[field];
      if (v !== undefined && v !== null && v !== '') {
        const num = Number(v);
        if (typeof v === 'boolean' || !Number.isFinite(num) || num < 0) {
          itemErrors.push(`${label} ("${item.name || 'unnamed'}") field "${field}" must be a non-negative number or null.`);
        }
      }
    }

    // statusBeforeArchive check
    if (item.statusBeforeArchive !== undefined && item.statusBeforeArchive !== null) {
      if (typeof item.statusBeforeArchive !== 'string' || !isValidNonArchivedStatus(item.statusBeforeArchive)) {
        itemErrors.push(`${label} ("${item.name || 'unnamed'}") has invalid "statusBeforeArchive" value "${item.statusBeforeArchive}".`);
      } else if (item.status !== 'archived') {
        warnings.push(`${label} ("${item.name || 'unnamed'}") has "statusBeforeArchive" while not archived — it will be cleared.`);
      }
    }

    // Optional intelligence object check (Stage 2 backward-compatible)
    if (item.intelligence !== undefined && item.intelligence !== null) {
      if (!isPlainObject(item.intelligence)) {
        itemErrors.push(`${label} ("${item.name || 'unnamed'}") field "intelligence" must be an object or null.`);
      } else {
        const intelStatus = item.intelligence.status;
        if (intelStatus !== undefined && !['verified', 'partial', 'needs-review', 'failed'].includes(intelStatus)) {
          itemErrors.push(`${label} ("${item.name || 'unnamed'}") has invalid intelligence.status "${intelStatus}".`);
        }
      }
    }

    // Activity array check
    if (item.activity !== undefined && item.activity !== null) {
      if (!Array.isArray(item.activity) || !item.activity.every((a) => isPlainObject(a) && typeof a.message === 'string')) {
        itemErrors.push(`${label} ("${item.name || 'unnamed'}") field "activity" must be an array of objects with string "message".`);
      }
    }

    // Collection references (strict when collections array is declared)
    if (hasExplicitCollections && isStringArray(item.collections)) {
      item.collections.forEach((cid) => {
        const slug = slugify(cid);
        if (!declaredColIds.has(slug)) {
          itemErrors.push(`${label} ("${item.name || 'unnamed'}") references missing collection "${cid}".`);
        }
      });
    }

    // Tag references (strict when tags array is declared)
    if (hasExplicitTags && isStringArray(item.tags)) {
      item.tags.forEach((tid) => {
        const slug = slugify(tid);
        if (!declaredTagIds.has(slug)) {
          itemErrors.push(`${label} ("${item.name || 'unnamed'}") references missing tag "${tid}".`);
        }
      });
    }

    if (itemErrors.length > 0) {
      errors.push(...itemErrors);
      invalidIndices.add(index);
      return;
    }

    const normalized = normalizeResource(item);
    if (!idValue) {
      seenIds.add(normalized.id);
    }

    // Duplicate check against existing library (informational for Merge)
    if (
      existingArr.some((ex) => ex.id === normalized.id) ||
      Boolean(findDuplicateResource(existingArr, normalized))
    ) {
      duplicateCount++;
    }

    normalizedResources.push(normalized);
  });

  // Cross-resource relationship validation (strict: report self-refs & broken references on ALL records)
  const importedIdSet = new Set([
    ...seenIds,
    ...normalizedResources.map((r) => r.id)
  ]);
  rawResources.forEach((item, index) => {
    if (!isPlainObject(item) || !isStringArray(item.relatedIds)) return;
    const itemId = typeof item.id === 'string' ? item.id.trim() : '';
    const nameLabel = `Resource #${index + 1} ("${item.name || 'unnamed'}")`;

    item.relatedIds.forEach((rid) => {
      if (itemId && rid === itemId) {
        errors.push(`${nameLabel} contains a self-reference in "relatedIds" ("${rid}").`);
        invalidIndices.add(index);
      } else if (!importedIdSet.has(rid)) {
        errors.push(`${nameLabel} references unknown related resource ID "${rid}".`);
        invalidIndices.add(index);
      }
    });
  });

  // Build normalized collections & tags
  const normalizedCollections = normalizeCollections(rawCollections);
  if (!hasExplicitCollections) {
    const colSet = new Set(normalizedCollections.map((c) => c.id));
    normalizedResources.forEach((r) => {
      r.collections.forEach((cid) => {
        if (!colSet.has(cid)) {
          colSet.add(cid);
          normalizedCollections.push({
            id: cid,
            name: cid.replace(/-/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase()),
            description: ''
          });
        }
      });
    });
  }

  const normalizedTags = normalizeTags(rawTags);
  if (!hasExplicitTags) {
    const tagSet = new Set(normalizedTags.map((t) => t.id));
    normalizedResources.forEach((r) => {
      r.tags.forEach((tid) => {
        if (!tagSet.has(tid)) {
          tagSet.add(tid);
          normalizedTags.push({ id: tid, name: tid });
        }
      });
    });
  }

  const invalidCount = invalidIndices.size;
  const totalFound = rawResources.length;
  const validCount = Math.max(0, totalFound - invalidCount);
  const valid = errors.length === 0;

  return {
    valid,
    errors,
    warnings,
    summary: {
      totalFound,
      validCount,
      invalidCount,
      duplicateCount,
      collectionCount: normalizedCollections.length,
      tagCount: normalizedTags.length
    },
    // Strict policy: never expose partial data when validation errors exist
    data: valid
      ? {
          resources: normalizedResources,
          collections: normalizedCollections,
          tags: normalizedTags
        }
      : null
  };
}

/**
 * Merges a validated import payload into an existing library with full ID mapping
 * and bidirectional relationship consistency.
 *
 * Guarantees:
 * - Duplicate incoming resources (by ID, URL, or GitHub owner/name) are skipped.
 * - Existing resources and their personalNotes are NEVER overwritten.
 * - Incoming IDs mapped to existing IDs are rewritten in relatedIds of newly added items.
 * - Broken references and self-references are removed; relatedIds stay deduplicated.
 * - No duplicate collections or tags are created.
 */
export function mergeLibraries(existingState, incomingData, timestamp = new Date().toISOString()) {
  const mergedResources = (existingState.resources || []).map(cloneResource);
  const existingById = new Map(mergedResources.map((r) => [r.id, r]));
  const idMap = new Map();
  const addedResources = [];
  let skipped = 0;
  let mappedDuplicates = 0;

  // Step 1: Classify incoming resources and build oldId -> canonicalId map
  for (const rawIncoming of incomingData.resources || []) {
    const incoming = cloneResource(normalizeResource(rawIncoming));
    const matchById = existingById.get(incoming.id);
    if (matchById) {
      idMap.set(incoming.id, matchById.id);
      skipped++;
      continue;
    }

    const matchDup = findDuplicateResource(mergedResources, incoming);
    if (matchDup) {
      idMap.set(incoming.id, matchDup.id);
      skipped++;
      mappedDuplicates++;
      continue;
    }

    // Check against already-accepted incoming resources (prevents duplicate URLs inside same batch)
    const matchBatchDup = findDuplicateResource(addedResources, incoming);
    if (matchBatchDup) {
      idMap.set(incoming.id, matchBatchDup.id);
      skipped++;
      mappedDuplicates++;
      continue;
    }

    idMap.set(incoming.id, incoming.id);
    addedResources.push(incoming);
  }

  // Step 2: Combine resource pool and resolve valid ID set
  const allById = new Map();
  mergedResources.forEach((r) => allById.set(r.id, r));
  addedResources.forEach((r) => allById.set(r.id, r));

  // Step 3: Remap relatedIds on newly added resources & enforce bidirectional consistency
  let remappedLinks = 0;
  for (const res of addedResources) {
    const originalLinks = Array.isArray(res.relatedIds) ? res.relatedIds : [];
    const nextLinks = new Set();

    for (const rawTargetId of originalLinks) {
      const mappedTargetId = idMap.get(rawTargetId) || rawTargetId;
      if (mappedTargetId !== rawTargetId) {
        remappedLinks++;
      }
      if (mappedTargetId === res.id) continue; // no self-references
      if (!allById.has(mappedTargetId)) continue; // no broken references
      nextLinks.add(mappedTargetId);
    }

    res.relatedIds = [...nextLinks];

    // Maintain bidirectional links without modifying personalNotes on existing records
    for (const targetId of res.relatedIds) {
      const target = allById.get(targetId);
      if (!target || target.id === res.id) continue;
      if (!target.relatedIds.includes(res.id)) {
        target.relatedIds = [...target.relatedIds, res.id];
      }
    }
  }

  // Ensure existing resources don't contain broken or self-referencing links either
  for (const res of mergedResources) {
    res.relatedIds = [...new Set((res.relatedIds || []).filter((rid) => rid !== res.id && allById.has(rid)))];
  }

  // Step 4: Merge collections without duplicates
  const mergedCollections = normalizeCollections(existingState.collections || []);
  const colIds = new Set(mergedCollections.map((c) => c.id));
  for (const col of normalizeCollections(incomingData.collections || [])) {
    if (!colIds.has(col.id)) {
      colIds.add(col.id);
      mergedCollections.push(col);
    }
  }

  // Step 5: Merge tags without duplicates
  const mergedTags = normalizeTags(existingState.tags || []);
  const tagIds = new Set(mergedTags.map((t) => t.id));
  for (const tag of normalizeTags(incomingData.tags || [])) {
    if (!tagIds.has(tag.id)) {
      tagIds.add(tag.id);
      mergedTags.push(tag);
    }
  }

  const finalResources = [...addedResources, ...mergedResources];
  // Guarantee every referenced collection/tag exists
  for (const r of finalResources) {
    r.collections.forEach((cid) => {
      if (!colIds.has(cid)) {
        colIds.add(cid);
        mergedCollections.push({
          id: cid,
          name: cid.replace(/-/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase()),
          description: ''
        });
      }
    });
    r.tags.forEach((tid) => {
      if (!tagIds.has(tid)) {
        tagIds.add(tid);
        mergedTags.push({ id: tid, name: tid });
      }
    });
  }

  return {
    resources: finalResources,
    collections: mergedCollections,
    tags: mergedTags,
    summary: {
      added: addedResources.length,
      skipped,
      mappedDuplicates,
      remappedLinks,
      mergedAt: timestamp
    },
    idMap: Object.fromEntries(idMap.entries())
  };
}
