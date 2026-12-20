/* Digital Arsenal — Stage 2: Provider-Independent Resource Intelligence Module
 *
 * Principles:
 * - Never place AI API keys in frontend JavaScript.
 * - Never fabricate fake AI explanations when no provider is configured.
 * - Strictly separate source-verified metadata facts from AI interpretation.
 * - Never overwrite user personalNotes.
 */

export const INTELLIGENCE_STATUSES = [
  { id: 'verified', label: 'Verified', description: 'Sufficient retrieved source material supports the explanation.' },
  { id: 'partial', label: 'Partial', description: 'Some source metadata or AI analysis is missing.' },
  { id: 'needs-review', label: 'Needs Review', description: 'Insufficient source information or awaiting manual review.' },
  { id: 'failed', label: 'Failed', description: 'Analysis could not be completed.' }
];

export const INTELLIGENCE_STATUS_MAP = Object.fromEntries(INTELLIGENCE_STATUSES.map((s) => [s.id, s]));

function toCleanStringArray(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((v) => String(v || '').trim()).filter(Boolean))];
}

function normalizeSources(sources) {
  if (!Array.isArray(sources)) return [];
  return sources
    .filter((s) => s && typeof s === 'object' && (s.label || s.url))
    .map((s) => ({
      type: String(s.type || 'source'),
      label: String(s.label || s.url || 'Source'),
      url: s.url ? String(s.url) : ''
    }));
}

/**
 * Normalizes an intelligence object into the canonical backward-compatible Stage 2 schema.
 * Returns null if input is null/undefined/invalid.
 */
export function normalizeIntelligence(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const status = INTELLIGENCE_STATUS_MAP[raw.status] ? raw.status : 'needs-review';
  return {
    status,
    analysedAt: raw.analysedAt || null,
    provider: raw.provider ? String(raw.provider) : null,
    model: raw.model ? String(raw.model) : null,
    overview: String(raw.overview || '').trim(),
    problemSolved: String(raw.problemSolved || '').trim(),
    howItWorks: String(raw.howItWorks || '').trim(),
    whenToUse: toCleanStringArray(raw.whenToUse),
    practicalExamples: toCleanStringArray(raw.practicalExamples),
    technologies: toCleanStringArray(raw.technologies),
    targetAudience: toCleanStringArray(raw.targetAudience),
    limitations: toCleanStringArray(raw.limitations),
    alternatives: toCleanStringArray(raw.alternatives),
    whyUsefulToMe: String(raw.whyUsefulToMe || '').trim(),
    sources: normalizeSources(raw.sources),
    evidenceNotes: String(raw.evidenceNotes || '').trim()
  };
}

/**
 * Validates an AI provider's structured JSON response.
 * Rejects malformed responses cleanly instead of silently saving broken content.
 */
export function validateIntelligenceResponse(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { valid: false, error: 'AI response must be a JSON object.' };
  }
  const requiredStrings = ['overview', 'problemSolved', 'howItWorks'];
  for (const field of requiredStrings) {
    if (typeof payload[field] !== 'string' || !payload[field].trim()) {
      return { valid: false, error: `AI response is missing required string field "${field}".` };
    }
  }
  const arrayFields = ['whenToUse', 'practicalExamples', 'technologies', 'targetAudience', 'limitations', 'alternatives'];
  for (const field of arrayFields) {
    if (payload[field] !== undefined && !Array.isArray(payload[field])) {
      return { valid: false, error: `AI response field "${field}" must be an array.` };
    }
  }
  return { valid: true, data: normalizeIntelligence(payload) };
}

/**
 * Probes the optional local/server backend (/api/health) to honestly report
 * whether server-side website retrieval and an AI provider are available.
 */
export async function checkBackendCapabilities({ fetchFn = globalThis.fetch, endpoint = '/api/health' } = {}) {
  const fallback = {
    backendAvailable: false,
    websiteFetchAvailable: false,
    githubProxyAvailable: false,
    aiConfigured: false,
    aiProvider: null,
    aiModel: null
  };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    const resp = await fetchFn(endpoint, { signal: controller.signal, cache: 'no-cache' });
    clearTimeout(timer);
    if (!resp.ok) return fallback;
    const data = await resp.json();
    if (!data || data.service !== 'digital-arsenal-backend') return fallback;
    return {
      backendAvailable: true,
      websiteFetchAvailable: Boolean(data.capabilities?.websiteMetadata),
      githubProxyAvailable: Boolean(data.capabilities?.githubProxy),
      aiConfigured: Boolean(data.capabilities?.ai?.configured),
      aiProvider: data.capabilities?.ai?.provider || null,
      aiModel: data.capabilities?.ai?.model || null
    };
  } catch {
    return fallback;
  }
}

/**
 * Builds a factual, non-fabricated intelligence baseline from retrieved metadata alone
 * when no AI provider is configured. Clearly labels AI analysis as unavailable.
 */
export function buildMetadataOnlyIntelligence({ metadataResult, identified, userContext = '' }) {
  const sources = metadataResult?.sources || (identified?.originalUrl ? [{ type: 'url-only', label: 'Submitted URL', url: identified.originalUrl }] : []);
  const meta = metadataResult?.metadata || null;
  const technologies = [];

  if (meta?.language) technologies.push(meta.language);
  if (Array.isArray(meta?.topics)) technologies.push(...meta.topics.slice(0, 8));

  const hasDescription = Boolean(meta?.description);
  const hasReadme = Boolean(metadataResult?.readmeExcerpt);
  const hasContent = Boolean(metadataResult?.contentExcerpt);

  let status = 'needs-review';
  if (metadataResult?.ok && (hasDescription || hasReadme || hasContent)) {
    status = 'partial';
  } else if (metadataResult?.status === 'not-found' || metadataResult?.status === 'failed') {
    status = metadataResult.status === 'failed' ? 'failed' : 'needs-review';
  }

  const evidenceParts = [];
  if (metadataResult?.ok) {
    evidenceParts.push(`Source metadata retrieved via ${metadataResult.source}.`);
  } else if (metadataResult?.error) {
    evidenceParts.push(metadataResult.error);
  }
  evidenceParts.push('AI analysis is unavailable because no AI provider is configured on a server backend. No AI-generated explanation was fabricated — review or edit fields manually.');

  return normalizeIntelligence({
    status,
    analysedAt: new Date().toISOString(),
    provider: null,
    model: null,
    overview: meta?.description || '',
    problemSolved: '',
    howItWorks: '',
    whenToUse: [],
    practicalExamples: [],
    technologies: [...new Set(technologies)],
    targetAudience: [],
    limitations: [],
    alternatives: [],
    whyUsefulToMe: userContext ? `User context noted: ${userContext}` : '',
    sources,
    evidenceNotes: evidenceParts.join(' ')
  });
}

/**
 * Calls the secure server-side AI analysis endpoint when available and configured.
 * Falls back honestly to metadata-only baseline if unconfigured or unreachable.
 */
export async function analyzeResourceIntelligence({
  identified,
  metadataResult,
  userContext = '',
  mode = 'standard',
  backendCapabilities = null,
  fetchFn = globalThis.fetch,
  endpoint = '/api/intelligence/analyze',
  signal = null
}) {
  if (!backendCapabilities?.aiConfigured) {
    return {
      aiUsed: false,
      intelligence: buildMetadataOnlyIntelligence({ metadataResult, identified, userContext }),
      notice: 'AI provider not configured — showing retrieved source metadata only.'
    };
  }

  try {
    const resp = await fetchFn(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        url: identified.originalUrl,
        type: identified.type,
        name: metadataResult?.metadata?.name || identified.name,
        mode,
        userContext: String(userContext || '').slice(0, 1000),
        metadata: metadataResult?.metadata || null,
        sourceExcerpt: String(metadataResult?.readmeExcerpt || metadataResult?.contentExcerpt || '').slice(0, 6000),
        sources: metadataResult?.sources || []
      })
    });

    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data?.available) {
      return {
        aiUsed: false,
        intelligence: buildMetadataOnlyIntelligence({ metadataResult, identified, userContext }),
        notice: data?.error || `AI analysis unavailable (HTTP ${resp.status}).`
      };
    }

    const validated = validateIntelligenceResponse(data.intelligence);
    if (!validated.valid) {
      return {
        aiUsed: false,
        intelligence: {
          ...buildMetadataOnlyIntelligence({ metadataResult, identified, userContext }),
          status: 'failed',
          evidenceNotes: `AI provider returned invalid structured output: ${validated.error}`
        },
        notice: validated.error
      };
    }

    const merged = normalizeIntelligence({
      ...validated.data,
      provider: data.provider || backendCapabilities.aiProvider,
      model: data.model || backendCapabilities.aiModel,
      analysedAt: new Date().toISOString(),
      sources: [...(metadataResult?.sources || []), ...(validated.data.sources || [])],
      status: metadataResult?.ok ? validated.data.status : 'partial'
    });

    return { aiUsed: true, intelligence: merged, notice: null };
  } catch (err) {
    if (signal?.aborted) throw err;
    return {
      aiUsed: false,
      intelligence: buildMetadataOnlyIntelligence({ metadataResult, identified, userContext }),
      notice: `AI analysis request failed: ${err.message}`
    };
  }
}
