/* Digital Arsenal — Stage 2: Modular Metadata Extraction Adapters */

import { parseGitHubRepositoryUrl } from './url-utils.js';

const DEFAULT_TIMEOUT_MS = 10000;

/**
 * Wraps fetch with an AbortController timeout and optional caller abort signal.
 */
async function fetchWithTimeout(fetchFn, url, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS, parentSignal = null) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(new Error('Request timed out')), timeoutMs);

  const onParentAbort = () => controller.abort(parentSignal.reason || new Error('Cancelled'));
  if (parentSignal) {
    if (parentSignal.aborted) {
      clearTimeout(timeoutId);
      throw new Error('Cancelled');
    }
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    return await fetchFn(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
    if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
  }
}

function decodeBase64Utf8(b64) {
  try {
    const clean = String(b64 || '').replace(/\s+/g, '');
    if (typeof atob === 'function') {
      const binary = atob(clean);
      const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
      return new TextDecoder('utf-8').decode(bytes);
    }
    return Buffer.from(clean, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

/**
 * GitHub Metadata Adapter — Official GitHub REST API.
 * Retrieves repository metadata and publicly accessible README without inventing missing data.
 */
export async function fetchGitHubMetadata(rawUrl, {
  fetchFn = globalThis.fetch,
  apiBase = 'https://api.github.com',
  proxyEndpoint = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal = null
} = {}) {
  const gh = parseGitHubRepositoryUrl(rawUrl);
  if (!gh) {
    return {
      ok: false,
      status: 'failed',
      source: 'GitHub API',
      error: 'Invalid GitHub repository URL.',
      metadata: null,
      readmeExcerpt: '',
      sources: []
    };
  }

  // Prefer server-side proxy when available (supports optional GITHUB_TOKEN for higher rate limits)
  if (proxyEndpoint) {
    try {
      const resp = await fetchWithTimeout(fetchFn, proxyEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: rawUrl })
      }, timeoutMs, signal);

      if (resp.ok) {
        return await resp.json();
      }
      // Fall through cleanly to direct public GitHub API if proxy returned 404/unavailable
      if (resp.status !== 404 && resp.status !== 501) {
        const body = await resp.json().catch(() => ({}));
        return {
          ok: false,
          status: resp.status === 429 ? 'rate-limited' : 'failed',
          source: 'GitHub API',
          error: body.error || `GitHub proxy error (HTTP ${resp.status}).`,
          metadata: null,
          readmeExcerpt: '',
          sources: []
        };
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      // Fall back to direct public GitHub REST API
    }
  }

  const repoUrl = `${apiBase}/repos/${encodeURIComponent(gh.owner)}/${encodeURIComponent(gh.name)}`;
  const headers = { Accept: 'application/vnd.github+json' };

  let repoResp;
  try {
    repoResp = await fetchWithTimeout(fetchFn, repoUrl, { headers }, timeoutMs, signal);
  } catch (err) {
    if (signal?.aborted) throw err;
    return {
      ok: false,
      status: 'failed',
      source: 'GitHub API',
      error: err?.name === 'AbortError' ? 'GitHub API request timed out.' : `Network error reaching GitHub API: ${err.message}`,
      metadata: null,
      readmeExcerpt: '',
      sources: []
    };
  }

  const rateRemaining = repoResp.headers?.get?.('x-ratelimit-remaining');
  const rateReset = repoResp.headers?.get?.('x-ratelimit-reset');

  if (repoResp.status === 403 || repoResp.status === 429) {
    const resetHint = rateReset
      ? ` Resets around ${new Date(Number(rateReset) * 1000).toLocaleTimeString()}.`
      : '';
    return {
      ok: false,
      status: 'rate-limited',
      source: 'GitHub API',
      error: `GitHub API rate limit reached (remaining: ${rateRemaining ?? '0'}).${resetHint} Try again later or configure GITHUB_TOKEN on the backend.`,
      metadata: null,
      readmeExcerpt: '',
      sources: []
    };
  }

  if (repoResp.status === 404) {
    return {
      ok: false,
      status: 'not-found',
      source: 'GitHub API',
      error: `Repository "${gh.fullName}" was not found (it may be missing, deleted, or private).`,
      metadata: null,
      readmeExcerpt: '',
      sources: []
    };
  }

  if (!repoResp.ok) {
    return {
      ok: false,
      status: 'failed',
      source: 'GitHub API',
      error: `GitHub API returned HTTP ${repoResp.status}.`,
      metadata: null,
      readmeExcerpt: '',
      sources: []
    };
  }

  let data;
  try {
    data = await repoResp.json();
  } catch {
    return {
      ok: false,
      status: 'failed',
      source: 'GitHub API',
      error: 'GitHub API returned malformed JSON.',
      metadata: null,
      readmeExcerpt: '',
      sources: []
    };
  }

  const sources = [
    { type: 'github-api', label: 'GitHub API', url: repoUrl }
  ];

  // Attempt to retrieve public README (non-fatal if missing)
  let readmeExcerpt = '';
  let readmeMissing = false;
  try {
    const readmeUrl = `${repoUrl}/readme`;
    const readmeResp = await fetchWithTimeout(fetchFn, readmeUrl, { headers }, timeoutMs, signal);
    if (readmeResp.ok) {
      const readmeData = await readmeResp.json();
      if (readmeData?.content && readmeData.encoding === 'base64') {
        readmeExcerpt = decodeBase64Utf8(readmeData.content).slice(0, 6000);
        sources.push({
          type: 'github-readme',
          label: 'Repository README',
          url: readmeData.html_url || `${data.html_url || gh.parentRepoUrl}#readme`
        });
      }
    } else if (readmeResp.status === 404) {
      readmeMissing = true;
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    readmeMissing = true;
  }

  const metadata = {
    name: data.name || gh.name,
    fullName: data.full_name || gh.fullName,
    owner: data.owner?.login || gh.owner,
    description: typeof data.description === 'string' ? data.description.trim() : '',
    htmlUrl: data.html_url || gh.parentRepoUrl,
    language: data.language || '',
    stars: typeof data.stargazers_count === 'number' ? data.stargazers_count : null,
    forks: typeof data.forks_count === 'number' ? data.forks_count : null,
    topics: Array.isArray(data.topics) ? data.topics.filter((t) => typeof t === 'string') : [],
    defaultBranch: data.default_branch || '',
    repoCreatedAt: data.created_at || null,
    repoUpdatedAt: data.updated_at || data.pushed_at || null,
    license: data.license?.spdx_id && data.license.spdx_id !== 'NOASSERTION' ? data.license.spdx_id : (data.license?.name || ''),
    archivedOnGitHub: Boolean(data.archived),
    parentRepoUrl: data.html_url || gh.parentRepoUrl,
    repoBranch: gh.branch || null,
    repoSubpath: gh.subpath || null
  };

  return {
    ok: true,
    status: readmeMissing ? 'partial' : 'complete',
    source: readmeExcerpt ? 'GitHub API + README' : 'GitHub API',
    error: readmeMissing ? 'Repository README was not publicly accessible.' : null,
    metadata,
    readmeExcerpt,
    sources,
    rateLimitRemaining: rateRemaining !== null && rateRemaining !== undefined ? Number(rateRemaining) : null
  };
}

/**
 * Website Metadata Adapter.
 * Uses the optional server-side SSRF-guarded endpoint when available.
 * On static hosting without a backend (where browser CORS prevents fetching arbitrary sites),
 * returns an honest partial/unavailable result so URL is preserved for manual review.
 */
export async function fetchWebsiteMetadata(rawUrl, {
  fetchFn = globalThis.fetch,
  endpoint = '/api/metadata/website',
  backendAvailable = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal = null
} = {}) {
  if (!backendAvailable || !endpoint) {
    return {
      ok: false,
      status: 'partial',
      source: 'URL Structure Only',
      error: 'Direct browser fetching is blocked by CORS on static hosting. Start the optional Node backend (`node server/index.mjs`) to retrieve website titles, descriptions, and headings.',
      metadata: null,
      contentExcerpt: '',
      sources: [{ type: 'url-only', label: 'Submitted URL', url: rawUrl }]
    };
  }

  let resp;
  try {
    resp = await fetchWithTimeout(fetchFn, endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: rawUrl })
    }, timeoutMs, signal);
  } catch (err) {
    if (signal?.aborted) throw err;
    return {
      ok: false,
      status: 'partial',
      source: 'URL Structure Only',
      error: err?.name === 'AbortError' ? 'Website retrieval timed out.' : `Website metadata backend unreachable: ${err.message}`,
      metadata: null,
      contentExcerpt: '',
      sources: [{ type: 'url-only', label: 'Submitted URL', url: rawUrl }]
    };
  }

  const data = await resp.json().catch(() => null);
  if (!resp.ok || !data || !data.ok) {
    return {
      ok: false,
      status: data?.blocked ? 'blocked' : 'partial',
      source: 'URL Structure Only',
      error: data?.error || `Website metadata could not be retrieved (HTTP ${resp.status}).`,
      metadata: null,
      contentExcerpt: '',
      sources: [{ type: 'url-only', label: 'Submitted URL', url: rawUrl }]
    };
  }

  return {
    ok: true,
    status: data.partial ? 'partial' : 'complete',
    source: data.contentExcerpt ? 'Website metadata + content' : 'Website metadata',
    error: data.warning || null,
    metadata: data.metadata,
    contentExcerpt: data.contentExcerpt || '',
    sources: data.sources || [{ type: 'website-metadata', label: 'Website metadata', url: rawUrl }]
  };
}

/**
 * Runs an async worker over items with bounded concurrency, per-item progress,
 * optional retries for transient errors, and AbortController cancellation.
 * One failed item never halts the batch.
 */
export async function runWithConcurrency(items, worker, {
  concurrency = 3,
  maxRetries = 1,
  signal = null,
  onProgress = null
} = {}) {
  const results = new Array(items.length);
  let nextIndex = 0;
  let completed = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));

  async function runOne(idx) {
    const item = items[idx];
    let attempt = 0;
    while (true) {
      if (signal?.aborted) {
        results[idx] = { ok: false, cancelled: true, error: 'Cancelled' };
        return;
      }
      try {
        const value = await worker(item, idx, { signal, attempt });
        results[idx] = value;
        break;
      } catch (err) {
        if (signal?.aborted) {
          results[idx] = { ok: false, cancelled: true, error: 'Cancelled' };
          return;
        }
        attempt++;
        if (attempt > maxRetries) {
          results[idx] = { ok: false, error: err?.message || 'Unexpected error' };
          break;
        }
        // Brief linear backoff before retry
        await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
      }
    }
    completed++;
    if (typeof onProgress === 'function') {
      onProgress({ index: idx, completed, total: items.length, item, result: results[idx] });
    }
  }

  async function consumer() {
    while (true) {
      if (signal?.aborted) return;
      const idx = nextIndex++;
      if (idx >= items.length) return;
      await runOne(idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => consumer()));
  return results;
}
