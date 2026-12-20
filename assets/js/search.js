/* Digital Arsenal — Multi-Field Weighted Search Engine */

import { getResourceTechnologies } from './resources.js';

/**
 * Computes a relevance score for a resource against a search query.
 * Returns 0 if the resource does not match all whitespace-separated tokens.
 *
 * Matches: name, owner, description, technology, programming language,
 * tags, personal notes, use cases, why saved, problem solves, category, domain.
 */
export function scoreResourceMatch(resource, query) {
  const cleaned = String(query || '').trim().toLowerCase();
  if (!cleaned) return 1;

  const tokens = cleaned.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return 1;

  const fields = {
    name: String(resource.name || '').toLowerCase(),
    owner: String(resource.owner || '').toLowerCase(),
    domain: String(resource.domain || '').toLowerCase(),
    language: String(resource.language || '').toLowerCase(),
    tags: (resource.tags || []).join(' ').toLowerCase(),
    tech: getResourceTechnologies(resource).join(' ').toLowerCase(),
    category: String(resource.category || '').toLowerCase(),
    description: String(resource.description || '').toLowerCase(),
    useCases: (resource.useCases || []).join(' ').toLowerCase(),
    whySaved: String(resource.whySaved || '').toLowerCase(),
    problemSolves: String(resource.problemSolves || '').toLowerCase(),
    personalNotes: String(resource.personalNotes || '').toLowerCase(),
    url: String(resource.url || '').toLowerCase()
  };

  let totalScore = 0;

  for (const token of tokens) {
    let tokenScore = 0;

    if (fields.name === token) tokenScore += 18;
    else if (fields.name.includes(token)) tokenScore += 12;

    if (fields.owner.includes(token)) tokenScore += 8;
    if (fields.tags.includes(token)) tokenScore += 8;
    if (fields.language.includes(token)) tokenScore += 7;
    if (fields.tech.includes(token)) tokenScore += 6;
    if (fields.domain.includes(token)) tokenScore += 5;
    if (fields.category.includes(token)) tokenScore += 5;
    if (fields.description.includes(token)) tokenScore += 4;
    if (fields.useCases.includes(token)) tokenScore += 3;
    if (fields.whySaved.includes(token)) tokenScore += 3;
    if (fields.problemSolves.includes(token)) tokenScore += 3;
    if (fields.personalNotes.includes(token)) tokenScore += 3;
    if (fields.url.includes(token)) tokenScore += 1;

    if (tokenScore === 0) return 0; // Require every token to match somewhere
    totalScore += tokenScore;
  }

  return totalScore;
}

export function searchResources(resources, query) {
  const cleaned = String(query || '').trim();
  if (!cleaned) return resources;

  return resources
    .map((resource) => ({ resource, score: scoreResourceMatch(resource, cleaned) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.resource);
}
