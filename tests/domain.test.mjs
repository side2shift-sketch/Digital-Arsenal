import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  normalizeResource,
  archiveResource,
  restoreResource,
  transitionResourceStatus,
  getRelatedResources
} from '../assets/js/resources.js';
import {
  STORAGE_KEY,
  CORRUPT_BACKUP_KEY,
  localStorageAdapter,
  enforceLibraryIntegrity,
  createExportPayload,
  validateImportPayload,
  mergeLibraries
} from '../assets/js/storage.js';
import {
  filterAndSortResources,
  computeLibraryStats
} from '../assets/js/filters.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function loadRealSeed() {
  const resources = JSON.parse(fs.readFileSync(path.join(rootDir, 'data/resources.json'), 'utf8'));
  const collections = JSON.parse(fs.readFileSync(path.join(rootDir, 'data/collections.json'), 'utf8'));
  const tags = JSON.parse(fs.readFileSync(path.join(rootDir, 'data/tags.json'), 'utf8'));
  return { resources, collections, tags };
}

function createMemoryStorage(initial = {}, { failOnSet = false } = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => {
      if (failOnSet) throw new Error('QuotaExceededError: Storage full');
      store.set(k, String(v));
    },
    removeItem: (k) => store.delete(k),
    dump: () => Object.fromEntries(store.entries())
  };
}

/* ==================== ARCHIVE & RESTORE ==================== */
test('archive and restore preserve "useful" status and record activity', () => {
  const original = normalizeResource({
    id: 'r-useful',
    type: 'github',
    name: 'uv',
    url: 'https://github.com/astral-sh/uv',
    status: 'useful',
    personalNotes: 'Fast Python tool'
  });

  const archived = archiveResource(original, '2026-12-20T10:00:00Z');
  assert.equal(archived.changed, true);
  assert.equal(archived.resource.status, 'archived');
  assert.equal(archived.resource.statusBeforeArchive, 'useful');
  assert.equal(archived.resource.updatedAt, '2026-12-20T10:00:00Z');
  assert.match(archived.resource.activity.at(-1).message, /Archived.*Useful/i);

  // Guard: archiving an already archived resource is a no-op
  const archivedAgain = archiveResource(archived.resource, '2026-12-20T10:05:00Z');
  assert.equal(archivedAgain.changed, false);
  assert.equal(archivedAgain.resource.statusBeforeArchive, 'useful');

  const restored = restoreResource(archived.resource, '2026-12-20T11:00:00Z');
  assert.equal(restored.changed, true);
  assert.equal(restored.resource.status, 'useful');
  assert.equal(restored.resource.statusBeforeArchive, null);
  assert.equal(restored.resource.personalNotes, 'Fast Python tool');
  assert.match(restored.resource.activity.at(-1).message, /Restored.*Useful/i);
});

test('archive and restore preserve "explored" and "to-explore" statuses', () => {
  for (const status of ['explored', 'to-explore', 'inbox']) {
    const res = normalizeResource({ id: `r-${status}`, type: 'website', name: status, status });
    const arch = archiveResource(res, '2026-12-20T10:00:00Z');
    assert.equal(arch.resource.status, 'archived');
    assert.equal(arch.resource.statusBeforeArchive, status);
    const rest = restoreResource(arch.resource, '2026-12-20T11:00:00Z');
    assert.equal(rest.resource.status, status);
    assert.equal(rest.resource.statusBeforeArchive, null);
  }
});

test('restore legacy archived resource without statusBeforeArchive falls back to to-explore', () => {
  const legacy = normalizeResource({
    id: 'r-legacy',
    type: 'github',
    name: 'legacy-tool',
    status: 'archived'
  });
  assert.equal(legacy.statusBeforeArchive, null);

  const restored = restoreResource(legacy, '2026-12-20T12:00:00Z');
  assert.equal(restored.changed, true);
  assert.equal(restored.resource.status, 'to-explore');
  assert.equal(restored.resource.statusBeforeArchive, null);
  assert.match(restored.resource.activity.at(-1).message, /default/i);

  // Guard: restoring a non-archived resource is a no-op
  const restoredAgain = restoreResource(restored.resource);
  assert.equal(restoredAgain.changed, false);
});

test('transitionResourceStatus clears statusBeforeArchive when explicitly leaving archive', () => {
  const archived = archiveResource(
    normalizeResource({ id: 'r-1', type: 'tool', name: 'rg', status: 'explored' })
  ).resource;
  const moved = transitionResourceStatus(archived, 'useful', '2026-12-20T12:00:00Z');
  assert.equal(moved.changed, true);
  assert.equal(moved.resource.status, 'useful');
  assert.equal(moved.resource.statusBeforeArchive, null);
});

/* ==================== IMPORT VALIDATION ==================== */
test('valid full seed backup passes strict import validation cleanly', () => {
  const seed = loadRealSeed();
  const payload = createExportPayload(seed);
  const result = validateImportPayload(payload, []);
  assert.equal(result.valid, true);
  assert.equal(result.errors.length, 0);
  assert.equal(result.summary.totalFound, seed.resources.length);
  assert.equal(result.summary.validCount, seed.resources.length);
  assert.equal(result.summary.invalidCount, 0);
  assert.ok(result.data);
});

test('rejects invalid JSON root and missing resources array', () => {
  assert.equal(validateImportPayload(null).valid, false);
  assert.equal(validateImportPayload('hello').valid, false);
  assert.equal(validateImportPayload({ collections: [] }).valid, false);
  assert.equal(validateImportPayload({ resources: 'not-an-array' }).valid, false);
});

test('strictly blocks partial valid imports when any resource has errors', () => {
  const payload = {
    resources: [
      { id: 'ok-1', type: 'website', name: 'Valid Site', url: 'https://example.com', status: 'to-explore', collections: [], tags: [], relatedIds: [] },
      { id: 'bad-1', type: 'website', name: '', url: 'https://bad.example.com', status: 'inbox', collections: [], tags: [], relatedIds: [] }
    ],
    collections: [],
    tags: []
  };
  const result = validateImportPayload(payload);
  assert.equal(result.valid, false);
  assert.equal(result.data, null, 'must never return partial data on error');
  assert.equal(result.summary.totalFound, 2);
  assert.equal(result.summary.validCount, 1);
  assert.equal(result.summary.invalidCount, 1);
  assert.ok(result.errors.some((e) => /name/i.test(e)));
});

test('detects invalid type, invalid status, duplicate IDs, and bad URL', () => {
  const payload = {
    resources: [
      { id: 'dup-1', type: 'invalid-type', name: 'Bad Type', status: 'inbox', url: 'ftp://example.com' },
      { id: 'dup-1', type: 'website', name: 'Dup ID', status: 'bogus-status', url: 'https://ok.example.com' }
    ],
    collections: [],
    tags: []
  };
  const result = validateImportPayload(payload);
  assert.equal(result.valid, false);
  assert.equal(result.data, null);
  assert.ok(result.errors.some((e) => /invalid type/i.test(e)));
  assert.ok(result.errors.some((e) => /invalid status/i.test(e)));
  assert.ok(result.errors.some((e) => /duplicate ID/i.test(e)));
  assert.ok(result.errors.some((e) => /invalid URL/i.test(e)));
});

test('detects invalid relationships, self-references, missing collection and tag refs', () => {
  const payload = {
    resources: [
      {
        id: 'r1',
        type: 'github',
        name: 'repo-one',
        url: 'https://github.com/org/one',
        status: 'to-explore',
        collections: ['missing-col'],
        tags: ['missing-tag'],
        relatedIds: ['r1', 'non-existent']
      }
    ],
    collections: [{ id: 'real-col', name: 'Real Col' }],
    tags: [{ id: 'real-tag', name: 'real-tag' }]
  };
  const result = validateImportPayload(payload);
  assert.equal(result.valid, false);
  assert.equal(result.data, null);
  assert.ok(result.errors.some((e) => /missing collection/i.test(e)));
  assert.ok(result.errors.some((e) => /missing tag/i.test(e)));
  assert.ok(result.errors.some((e) => /self-reference/i.test(e)));
  assert.ok(result.errors.some((e) => /unknown related resource/i.test(e)));
});

test('plain array import warns clearly about inferred taxonomy and flags duplicates', () => {
  const existing = [
    normalizeResource({ id: 'ex-1', type: 'website', name: 'MDN', url: 'https://developer.mozilla.org', status: 'useful' })
  ];
  const arr = [
    { id: 'in-1', type: 'website', name: 'MDN Duplicate', url: 'https://developer.mozilla.org/', status: 'inbox', collections: ['docs'], tags: ['web'] }
  ];
  const result = validateImportPayload(arr, existing);
  assert.equal(result.valid, true);
  assert.equal(result.summary.duplicateCount, 1);
  assert.ok(result.warnings.length > 0);
});

/* ==================== MERGE & ID MAPPING ==================== */
test('mergeLibraries remaps duplicate IDs, preserves relationships & existing personal notes', () => {
  const existingState = {
    resources: [
      normalizeResource({
        id: 'res_001',
        type: 'website',
        name: 'Existing Project',
        url: 'https://example.com/project',
        status: 'useful',
        personalNotes: 'KEEP MY EXISTING NOTES',
        collections: ['web'],
        tags: ['javascript'],
        relatedIds: []
      })
    ],
    collections: [{ id: 'web', name: 'Web' }],
    tags: [{ id: 'javascript', name: 'javascript' }]
  };

  const incomingData = {
    resources: [
      normalizeResource({
        id: 'imported_001',
        type: 'website',
        name: 'Duplicate Project',
        url: 'https://www.example.com/project/',
        status: 'inbox',
        personalNotes: 'SHOULD NOT OVERWRITE',
        collections: ['web'],
        tags: ['javascript'],
        relatedIds: ['imported_002']
      }),
      normalizeResource({
        id: 'imported_002',
        type: 'tool',
        name: 'Brand New Tool',
        url: 'https://tool.example.com',
        status: 'to-explore',
        collections: ['web', 'cli-tools'],
        tags: ['javascript', 'cli'],
        relatedIds: ['imported_001', 'imported_002', 'ghost-id']
      })
    ],
    collections: [
      { id: 'web', name: 'Web' },
      { id: 'cli-tools', name: 'CLI Tools' }
    ],
    tags: [
      { id: 'javascript', name: 'javascript' },
      { id: 'cli', name: 'cli' }
    ]
  };

  const merged = mergeLibraries(existingState, incomingData, '2026-12-20T13:00:00Z');
  assert.equal(merged.summary.added, 1);
  assert.equal(merged.summary.skipped, 1);
  assert.equal(merged.summary.mappedDuplicates, 1);
  assert.equal(merged.idMap.imported_001, 'res_001');
  assert.equal(merged.idMap.imported_002, 'imported_002');

  const existingAfter = merged.resources.find((r) => r.id === 'res_001');
  const addedAfter = merged.resources.find((r) => r.id === 'imported_002');

  // Personal notes untouched
  assert.equal(existingAfter.personalNotes, 'KEEP MY EXISTING NOTES');
  assert.equal(existingAfter.status, 'useful');

  // Relationship remapped, self-ref and ghost-id removed, bidirectional link preserved
  assert.deepEqual(addedAfter.relatedIds, ['res_001']);
  assert.ok(existingAfter.relatedIds.includes('imported_002'));

  // No duplicate collections or tags
  assert.equal(merged.collections.length, 2);
  assert.equal(merged.tags.length, 2);
});

/* ==================== STORAGE & INTEGRITY ==================== */
test('localStorageAdapter saves, loads, preserves notes & archive metadata', async () => {
  const storage = createMemoryStorage();
  const state = {
    resources: [
      archiveResource(
        normalizeResource({
          id: 'r-save-1',
          type: 'github',
          name: 'uv',
          url: 'https://github.com/astral-sh/uv',
          status: 'useful',
          personalNotes: 'Critical benchmark note'
        }),
        '2026-12-20T10:00:00Z'
      ).resource
    ],
    collections: [{ id: 'python', name: 'Python' }],
    tags: [{ id: 'cli', name: 'cli' }]
  };

  localStorageAdapter.save(state, { storage });
  const loaded = await localStorageAdapter.load({
    storage,
    seedLoader: async () => loadRealSeed()
  });

  assert.equal(loaded.recoveredFromCorruption, false);
  assert.equal(loaded.resources[0].personalNotes, 'Critical benchmark note');
  assert.equal(loaded.resources[0].status, 'archived');
  assert.equal(loaded.resources[0].statusBeforeArchive, 'useful');

  // Export & re-import round trip
  const exported = JSON.parse(JSON.stringify(createExportPayload(loaded)));
  const validation = validateImportPayload(exported);
  assert.equal(validation.valid, true);
  assert.equal(validation.data.resources[0].statusBeforeArchive, 'useful');
  assert.equal(validation.data.resources[0].personalNotes, 'Critical benchmark note');
});

test('localStorageAdapter preserves corrupt raw payload without silent deletion', async () => {
  const storage = createMemoryStorage({ [STORAGE_KEY]: '{not valid json!!!' });
  const loaded = await localStorageAdapter.load({
    storage,
    seedLoader: async () => enforceLibraryIntegrity(loadRealSeed())
  });

  assert.equal(loaded.recoveredFromCorruption, true);
  assert.equal(storage.getItem(CORRUPT_BACKUP_KEY), '{not valid json!!!');
  // Original key was not silently overwritten
  assert.equal(storage.getItem(STORAGE_KEY), '{not valid json!!!');
});

test('localStorageAdapter throws clearly on write failure without destroying data', () => {
  const failingStorage = createMemoryStorage({ [STORAGE_KEY]: '{"keep":"me"}' }, { failOnSet: true });
  assert.throws(
    () => localStorageAdapter.save({ resources: [], collections: [], tags: [] }, { storage: failingStorage }),
    /QuotaExceededError/
  );
  assert.equal(failingStorage.getItem(STORAGE_KEY), '{"keep":"me"}');
});

/* ==================== LIBRARY-FIRST FILTERING ==================== */
test('Library hides archived resources by default and shows them when filtered', () => {
  const seed = loadRealSeed();
  const resources = seed.resources.map(normalizeResource);
  const stats = computeLibraryStats(resources, seed.collections, seed.tags);

  const defaultLibrary = filterAndSortResources(resources, {
    view: 'library',
    searchQuery: '',
    filterType: '',
    filterStatus: '',
    filterCollection: '',
    filterTags: [],
    filterLanguage: '',
    sortBy: 'recently-added'
  });

  assert.equal(defaultLibrary.length, stats.activeCount);
  assert.ok(defaultLibrary.every((r) => r.status !== 'archived'));

  const archivedOnly = filterAndSortResources(resources, {
    view: 'library',
    searchQuery: '',
    filterType: '',
    filterStatus: 'archived',
    filterCollection: '',
    filterTags: [],
    filterLanguage: '',
    sortBy: 'recently-added'
  });

  assert.equal(archivedOnly.length, stats.byStatus.archived);
  assert.ok(archivedOnly.every((r) => r.status === 'archived'));
});

test('related resources excludes self and ranks manual links highest', () => {
  const seed = loadRealSeed();
  const resources = seed.resources.map(normalizeResource);
  const uv = resources.find((r) => r.id === 'res-gh-astral-uv');
  const related = getRelatedResources(uv, resources, 5);
  assert.ok(related.length > 0);
  assert.ok(related.every((entry) => entry.resource.id !== uv.id));
  assert.equal(related[0].resource.id, 'res-gh-ruff');
  assert.equal(related[0].manual, true);
});
