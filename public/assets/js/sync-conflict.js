/* Digital Arsenal — Stage 3C.2: Conflict Detection & Smart Merge
 *
 * Implements deterministic 3-way (and safe 2-way) comparison between:
 *   - baseSnapshot (last verified synced state, if available)
 *   - localSnapshot (current local IndexedDB library)
 *   - remoteSnapshot (latest verified GitHub cloud library)
 *
 * Rules:
 *   - Uses stable resource/collection/tag IDs (never title or URL alone).
 *   - Non-conflicting additions and single-side edits merge automatically.
 *   - Independent edits to the same resource (especially personalNotes)
 *     produce explicit conflict records — never silent last-write-wins.
 *   - Never silently deletes resources during a merge.
 *   - Preserves personal notes, statuses, archive metadata, collections,
 *     tags, relationships, Resource Intelligence, settings, and extraFields.
 */

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const entries = [];
  for (const key of keys) {
    if (value[key] === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  }
  return `{${entries.join(',')}}`;
}

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function resourceComparable(res) {
  if (!res || typeof res !== 'object') return null;
  const copy = deepClone(res);
  // Exclude purely local viewing timestamp from conflict comparison if nothing else differs,
  // while still preserving it in the merged object.
  delete copy.lastViewedAt;
  return copy;
}

function itemsEqual(a, b, { isResource = false } = {}) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (isResource) {
    return canonicalJson(resourceComparable(a)) === canonicalJson(resourceComparable(b));
  }
  return canonicalJson(a) === canonicalJson(b);
}

function computeResourceDiffFields(localRes, remoteRes) {
  const fields = [];
  const candidates = [
    'name', 'type', 'url', 'description', 'personalNotes', 'whySaved',
    'useCases', 'gettingStarted', 'status', 'statusBeforeArchive',
    'collections', 'tags', 'relatedIds', 'intelligence', 'metadata'
  ];
  for (const key of candidates) {
    if (canonicalJson(localRes?.[key] ?? null) !== canonicalJson(remoteRes?.[key] ?? null)) {
      fields.push(key);
    }
  }
  return fields;
}

export function analyzeSyncConflict(baseSnapshot, localSnapshot, remoteSnapshot) {
  const base = baseSnapshot || null;
  const local = localSnapshot || { resources: [], collections: [], tags: [], settings: {}, extraFields: {} };
  const remote = remoteSnapshot || { resources: [], collections: [], tags: [], settings: {}, extraFields: {} };

  const conflicts = [];
  let addedFromLocal = 0;
  let addedFromRemote = 0;
  let autoMergedResources = 0;

  // 1. Merge Resources by stable ID
  const baseResMap = new Map((base?.resources || []).map((r) => [r.id, r]));
  const localResMap = new Map((local.resources || []).map((r) => [r.id, r]));
  const remoteResMap = new Map((remote.resources || []).map((r) => [r.id, r]));

  const allResIds = [];
  const seenResIds = new Set();
  for (const src of [local.resources || [], remote.resources || [], base?.resources || []]) {
    for (const item of src) {
      if (item?.id && !seenResIds.has(item.id)) {
        seenResIds.add(item.id);
        allResIds.push(item.id);
      }
    }
  }

  const mergedResources = [];
  for (const id of allResIds) {
    const b = baseResMap.get(id) || null;
    const l = localResMap.get(id) || null;
    const r = remoteResMap.get(id) || null;

    if (l && r) {
      if (itemsEqual(l, r, { isResource: true })) {
        mergedResources.push(deepClone(l));
      } else if (b && itemsEqual(l, b, { isResource: true })) {
        mergedResources.push(deepClone(r));
        autoMergedResources++;
      } else if (b && itemsEqual(r, b, { isResource: true })) {
        mergedResources.push(deepClone(l));
        autoMergedResources++;
      } else {
        const diffFields = computeResourceDiffFields(l, r);
        const notesDiffer = (l.personalNotes || '') !== (r.personalNotes || '');
        conflicts.push({
          key: `resource:${id}`,
          kind: 'resource',
          id,
          name: l.name || r.name || id,
          reason: notesDiffer
            ? 'Personal notes (and/or fields) were edited independently on both devices.'
            : 'Resource fields were modified independently on both devices.',
          diffFields,
          local: deepClone(l),
          remote: deepClone(r),
          base: b ? deepClone(b) : null
        });
        // Placeholder in mergedResources (replaced after resolution)
        mergedResources.push(deepClone(l));
      }
    } else if (l && !r) {
      if (!b) {
        mergedResources.push(deepClone(l));
        addedFromLocal++;
      } else {
        // Existed in base, removed on remote, still present locally -> never silently delete
        conflicts.push({
          key: `resource:${id}`,
          kind: 'resource-deleted-remote',
          id,
          name: l.name || id,
          reason: 'Resource exists locally but was removed in the cloud library.',
          diffFields: ['status'],
          local: deepClone(l),
          remote: null,
          base: deepClone(b)
        });
        mergedResources.push(deepClone(l));
      }
    } else if (!l && r) {
      if (!b) {
        mergedResources.push(deepClone(r));
        addedFromRemote++;
      } else {
        // Existed in base, removed locally, still present on remote -> never silently delete
        conflicts.push({
          key: `resource:${id}`,
          kind: 'resource-deleted-local',
          id,
          name: r.name || id,
          reason: 'Resource was removed locally but still exists in the cloud library.',
          diffFields: ['status'],
          local: null,
          remote: deepClone(r),
          base: deepClone(b)
        });
        mergedResources.push(deepClone(r));
      }
    }
  }

  // 2. Merge Collections by stable ID
  const mergedCollections = mergeTaxonomyById({
    kind: 'collection',
    baseList: base?.collections || [],
    localList: local.collections || [],
    remoteList: remote.collections || [],
    conflicts
  });

  // 3. Merge Tags by stable ID
  const mergedTags = mergeTaxonomyById({
    kind: 'tag',
    baseList: base?.tags || [],
    localList: local.tags || [],
    remoteList: remote.tags || [],
    conflicts
  });

  // 4. Merge Settings
  const baseSettings = base?.settings || {};
  const localSettings = local.settings || {};
  const remoteSettings = remote.settings || {};
  let mergedSettings = deepClone(localSettings);
  if (!itemsEqual(localSettings, remoteSettings)) {
    if (bHasData(base) && itemsEqual(localSettings, baseSettings)) {
      mergedSettings = deepClone(remoteSettings);
    } else if (bHasData(base) && itemsEqual(remoteSettings, baseSettings)) {
      mergedSettings = deepClone(localSettings);
    } else if (Object.keys(localSettings).length === 0) {
      mergedSettings = deepClone(remoteSettings);
    } else if (Object.keys(remoteSettings).length === 0) {
      mergedSettings = deepClone(localSettings);
    } else {
      conflicts.push({
        key: 'settings',
        kind: 'settings',
        id: 'settings',
        name: 'Application Settings',
        reason: 'Settings were modified independently on both devices.',
        diffFields: ['settings'],
        local: deepClone(localSettings),
        remote: deepClone(remoteSettings),
        base: bHasData(base) ? deepClone(baseSettings) : null
      });
    }
  }

  // 5. Merge compatible unknown top-level fields
  const mergedExtraFields = {
    ...(remote.extraFields || {}),
    ...(local.extraFields || {})
  };

  return {
    hasConflicts: conflicts.length > 0,
    canAutoMerge: conflicts.length === 0,
    conflicts,
    mergedLibrary: {
      resources: mergedResources,
      collections: mergedCollections,
      tags: mergedTags,
      settings: mergedSettings,
      extraFields: mergedExtraFields
    },
    summary: {
      autoMergedResources,
      addedFromLocal,
      addedFromRemote,
      conflictCount: conflicts.length
    }
  };
}

function bHasData(base) {
  return Boolean(base && typeof base === 'object');
}

function mergeTaxonomyById({ kind, baseList, localList, remoteList, conflicts }) {
  const baseMap = new Map(baseList.map((item) => [item.id, item]));
  const localMap = new Map(localList.map((item) => [item.id, item]));
  const remoteMap = new Map(remoteList.map((item) => [item.id, item]));

  const allIds = [];
  const seen = new Set();
  for (const list of [localList, remoteList, baseList]) {
    for (const item of list) {
      if (item?.id && !seen.has(item.id)) {
        seen.add(item.id);
        allIds.push(item.id);
      }
    }
  }

  const merged = [];
  for (const id of allIds) {
    const b = baseMap.get(id) || null;
    const l = localMap.get(id) || null;
    const r = remoteMap.get(id) || null;

    if (l && r) {
      if (itemsEqual(l, r)) {
        merged.push(deepClone(l));
      } else if (b && itemsEqual(l, b)) {
        merged.push(deepClone(r));
      } else if (b && itemsEqual(r, b)) {
        merged.push(deepClone(l));
      } else {
        conflicts.push({
          key: `${kind}:${id}`,
          kind,
          id,
          name: l.name || r.name || id,
          reason: `${kind === 'collection' ? 'Collection' : 'Tag'} "${l.name || r.name || id}" was edited on both devices.`,
          diffFields: ['name'],
          local: deepClone(l),
          remote: deepClone(r),
          base: b ? deepClone(b) : null
        });
        merged.push(deepClone(l));
      }
    } else if (l && !r) {
      if (!b) {
        merged.push(deepClone(l));
      } else {
        // Keep safely unless user chooses to drop
        merged.push(deepClone(l));
      }
    } else if (!l && r) {
      if (!b) {
        merged.push(deepClone(r));
      } else {
        merged.push(deepClone(r));
      }
    }
  }
  return merged;
}

export function applyManualConflictResolutions(analysis, resolutions = {}) {
  const result = deepClone(analysis.mergedLibrary);

  for (const conflict of analysis.conflicts || []) {
    const choice = resolutions[conflict.key] || 'local';
    if (conflict.kind === 'resource' || conflict.kind === 'resource-deleted-remote' || conflict.kind === 'resource-deleted-local') {
      const idx = result.resources.findIndex((r) => r.id === conflict.id);
      let chosen = null;

      if (choice === 'cloud') {
        chosen = conflict.remote ? deepClone(conflict.remote) : null;
      } else if (choice === 'local') {
        chosen = conflict.local ? deepClone(conflict.local) : null;
      } else if (choice === 'both-notes') {
        const baseObj = deepClone(conflict.local || conflict.remote);
        const localNote = (conflict.local?.personalNotes || '').trim();
        const remoteNote = (conflict.remote?.personalNotes || '').trim();
        if (localNote && remoteNote && localNote !== remoteNote) {
          baseObj.personalNotes = `${localNote}\n\n--- Cloud Note ---\n${remoteNote}`;
        } else {
          baseObj.personalNotes = localNote || remoteNote;
        }
        chosen = baseObj;
      }

      if (chosen) {
        if (idx >= 0) result.resources[idx] = chosen;
        else result.resources.push(chosen);
      } else if (idx >= 0) {
        result.resources.splice(idx, 1);
      }
    } else if (conflict.kind === 'collection') {
      const idx = result.collections.findIndex((c) => c.id === conflict.id);
      const chosen = choice === 'cloud' ? conflict.remote : conflict.local;
      if (chosen && idx >= 0) result.collections[idx] = deepClone(chosen);
    } else if (conflict.kind === 'tag') {
      const idx = result.tags.findIndex((t) => t.id === conflict.id);
      const chosen = choice === 'cloud' ? conflict.remote : conflict.local;
      if (chosen && idx >= 0) result.tags[idx] = deepClone(chosen);
    } else if (conflict.kind === 'settings') {
      result.settings = deepClone(choice === 'cloud' ? conflict.remote : conflict.local);
    }
  }

  return result;
}
