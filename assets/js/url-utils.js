/* Digital Arsenal — Stage 2: URL Validation, Identification & Taxonomy Suggestions */

const TRACKING_PARAMS = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'utm_id', 'utm_name', 'utm_reader', 'utm_viz_id',
  'fbclid', 'gclid', 'dclid', 'msclkid', 'twclid', 'yclid',
  'ref', 'ref_src', 'ref_url', 'mc_cid', 'mc_eid', 'igshid'
]);

const RESERVED_GITHUB_PATHS = new Set([
  'features', 'explore', 'topics', 'trending', 'collections', 'events',
  'sponsors', 'pricing', 'enterprise', 'login', 'signup', 'join', 'about',
  'settings', 'notifications', 'pulls', 'issues', 'marketplace', 'orgs', 'search'
]);

const UNSAFE_SCHEME_RE = /^(javascript|data|file|vbscript|blob|about|chrome|chrome-extension|ftp|ssh):/i;

/**
 * Validates that a URL string is strictly HTTP or HTTPS with a valid hostname.
 * Rejects unsafe schemes (javascript:, data:, file:, etc.) and malformed strings.
 */
export function validateSafeUrl(rawUrl) {
  const original = String(rawUrl ?? '').trim();
  if (!original) {
    return { valid: false, original, reason: 'URL is empty.' };
  }
  if (UNSAFE_SCHEME_RE.test(original)) {
    const scheme = original.split(':')[0].toLowerCase();
    return { valid: false, original, reason: `Unsafe or unsupported scheme "${scheme}:". Only http:// and https:// are allowed.` };
  }
  if (/\s/.test(original)) {
    return { valid: false, original, reason: 'URL contains whitespace characters.' };
  }
  let parsed;
  try {
    parsed = new URL(original);
  } catch {
    return { valid: false, original, reason: 'Malformed URL. Include full https:// or http:// prefix.' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { valid: false, original, reason: `Unsupported protocol "${parsed.protocol}". Only http:// and https:// are allowed.` };
  }
  if (!parsed.hostname || !parsed.hostname.includes('.') && parsed.hostname !== 'localhost') {
    return { valid: false, original, reason: 'URL hostname is incomplete or invalid.' };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, original, reason: 'URLs containing embedded credentials are not allowed.' };
  }
  return { valid: true, original, parsed };
}

/**
 * Strips safe tracking query params and fragments while preserving meaningful query params.
 */
export function stripTrackingParams(urlObj) {
  const cleaned = new URL(urlObj.toString());
  cleaned.hash = '';
  const toDelete = [];
  for (const key of cleaned.searchParams.keys()) {
    if (TRACKING_PARAMS.has(key.toLowerCase())) {
      toDelete.push(key);
    }
  }
  toDelete.forEach((k) => cleaned.searchParams.delete(k));
  cleaned.searchParams.sort();
  return cleaned;
}

/**
 * Parses a GitHub URL, supporting standard repo URLs as well as
 * /tree/, /blob/, /issues/, /releases/, /pull/, /discussions/, etc.
 */
export function parseGitHubRepositoryUrl(rawUrl) {
  const check = validateSafeUrl(rawUrl);
  if (!check.valid) return null;
  const u = check.parsed;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  if (host !== 'github.com') return null;

  const segments = u.pathname.split('/').filter(Boolean);
  if (segments.length < 2) return null;

  const owner = segments[0];
  if (RESERVED_GITHUB_PATHS.has(owner.toLowerCase())) return null;

  const repo = segments[1].replace(/\.git$/i, '');
  if (!repo) return null;

  const canonicalRepoUrl = `https://github.com/${owner}/${repo}`;
  const subType = segments[2] ? segments[2].toLowerCase() : null;
  let branch = null;
  let subpath = null;
  let issueNumber = null;
  let releaseTag = null;

  if ((subType === 'tree' || subType === 'blob') && segments.length >= 4) {
    branch = segments[3];
    subpath = segments.length > 4 ? segments.slice(4).join('/') : '';
  } else if (subType === 'issues' && segments[3]) {
    issueNumber = segments[3];
  } else if (subType === 'releases') {
    if (segments[3] === 'tag' && segments[4]) {
      releaseTag = segments.slice(4).join('/');
    } else if (segments[3]) {
      releaseTag = segments.slice(3).join('/');
    }
  } else if (segments.length > 2) {
    subpath = segments.slice(2).join('/');
  }

  return {
    owner,
    name: repo,
    fullName: `${owner}/${repo}`,
    canonicalKey: `${owner.toLowerCase()}/${repo.toLowerCase()}`,
    parentRepoUrl: canonicalRepoUrl,
    originalUrl: check.original,
    subType,
    branch,
    subpath,
    issueNumber,
    releaseTag,
    isSubpath: segments.length > 2
  };
}

/**
 * Produces a canonical normalised URL for duplicate detection.
 * For GitHub repositories, normalises repo & subpath URLs consistently while
 * keeping parentRepoUrl distinct for canonical repo identity checks.
 */
export function canonicalizeUrl(rawUrl) {
  const check = validateSafeUrl(rawUrl);
  if (!check.valid) return String(rawUrl || '').trim().toLowerCase().replace(/\/+$/, '');

  const gh = parseGitHubRepositoryUrl(check.original);
  if (gh) {
    if (!gh.isSubpath) {
      return `https://github.com/${gh.owner.toLowerCase()}/${gh.name.toLowerCase()}`;
    }
    const cleaned = stripTrackingParams(check.parsed);
    const path = cleaned.pathname.replace(/\/+$/, '');
    return `https://github.com${path}${cleaned.search}`;
  }

  const cleaned = stripTrackingParams(check.parsed);
  const host = cleaned.hostname.toLowerCase().replace(/^www\./, '');
  const pathname = cleaned.pathname.replace(/\/+$/, '') || '';
  return `${cleaned.protocol}//${host}${pathname}${cleaned.search}`;
}

/**
 * Infers resource type, category, and human-friendly fallback name from URL structure.
 * Never invents repository descriptions or unverified metadata.
 */
export function identifyUrl(rawUrl) {
  const check = validateSafeUrl(rawUrl);
  if (!check.valid) {
    return { valid: false, originalUrl: check.original, reason: check.reason };
  }

  const u = check.parsed;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const pathLower = u.pathname.toLowerCase();
  const fullLower = `${host}${pathLower}`;
  const cleanedUrl = stripTrackingParams(u).toString();
  const normalisedUrl = canonicalizeUrl(check.original);

  const gh = parseGitHubRepositoryUrl(check.original);
  if (gh) {
    const isDocsRepo = /awesome-|roadmap|30-days|build-your-own|handbook|guide|tutorial|learn/i.test(gh.name);
    const category = gh.isSubpath
      ? (gh.subType === 'issues' ? 'Issue Reference'
        : gh.subType === 'releases' ? 'Release'
        : gh.subType === 'blob' ? 'Repository File'
        : gh.subType === 'tree' ? 'Repository Folder'
        : 'Repository Subpath')
      : (isDocsRepo ? 'Learning / Reference Repo' : 'Open-Source Repository');

    return {
      valid: true,
      originalUrl: check.original,
      cleanedUrl,
      normalisedUrl,
      domain: 'github.com',
      type: 'github',
      name: gh.name,
      owner: gh.owner,
      fullName: gh.fullName,
      canonicalRepoKey: gh.canonicalKey,
      parentRepoUrl: gh.parentRepoUrl,
      repoBranch: gh.branch,
      repoSubpath: gh.subpath,
      repoSubType: gh.subType,
      isSubpath: gh.isSubpath,
      category
    };
  }

  // Classify non-GitHub URLs accurately
  let type = 'website';
  let category = 'General Website';

  if (/\b(docs\.|developer\.|devdocs\.|\/docs(\/|$)|\/documentation(\/|$)|\/reference(\/|$)|\/guide(\/|$)|\/manual(\/|$)|mdn\.io|mozilla\.org\/en-us\/docs)/i.test(fullLower)) {
    type = 'documentation';
    category = 'Technical Documentation';
  }
  if (/\b(api\.|\/api(\/|$)|\/openapi|\/swagger|\/graphql|\/rest(\/|$)|rapidapi\.|postman\.com|openrouter\.ai\/docs|alphavantage\.co|docs\.firecrawl\.dev)/i.test(fullLower)) {
    type = 'api';
    category = 'API Documentation';
  } else if (/\b(arxiv\.org|wikipedia\.org|inkandswitch\.com|martinfowler\.com|\/blog(\/|$)|\/articles?(\/|$)|\/papers?(\/|$)|\/wiki(\/|$)|roadmap\.sh)/i.test(fullLower)) {
    type = 'knowledge';
    category = 'Knowledge Resource';
  } else if (/\b(usebruno\.com|raycast\.com|obsidian\.md|excalidraw\.com|ngrok\.com|docker\.com|coolify\.io|n8n\.io|ollama\.com|pgtune\.|regex101\.com|jsonformatter\.)/i.test(fullLower)) {
    type = 'tool';
    category = 'Developer Tool';
  }

  // Derive clean readable fallback name from hostname / last meaningful segment
  const segs = u.pathname.split('/').filter(Boolean);
  const lastSeg = segs.length > 0 ? segs[segs.length - 1] : '';
  const cleanHostName = host.split('.')[0].replace(/-/g, ' ');
  let inferredName = cleanHostName.replace(/\b\w/g, (c) => c.toUpperCase());
  if (lastSeg && !/^(index|docs?|en|en-us|home|v\d+|overview)$/i.test(lastSeg)) {
    const segLabel = decodeURIComponent(lastSeg).replace(/[-_]+/g, ' ').replace(/\.(html?|md|php)$/i, '').trim();
    if (segLabel.length >= 2 && segLabel.length <= 48) {
      inferredName = segLabel.replace(/\b\w/g, (c) => c.toUpperCase());
    }
  }

  return {
    valid: true,
    originalUrl: check.original,
    cleanedUrl,
    normalisedUrl,
    domain: host,
    type,
    name: inferredName || host,
    owner: '',
    fullName: '',
    canonicalRepoKey: null,
    parentRepoUrl: null,
    repoBranch: null,
    repoSubpath: null,
    repoSubType: null,
    isSubpath: false,
    category
  };
}

/**
 * Parses multiline bulk capture input into valid identified items and invalid lines.
 * Supports up to maxBatch (default 150) URLs cleanly without silently discarding invalid entries.
 */
export function parseBulkUrlInput(rawText, { maxBatch = 150 } = {}) {
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((line, index) => ({ line: line.trim(), lineNumber: index + 1 }))
    .filter((entry) => entry.line.length > 0);

  const validItems = [];
  const invalidItems = [];
  const truncatedItems = [];

  for (const entry of lines) {
    const identified = identifyUrl(entry.line);
    if (!identified.valid) {
      invalidItems.push({
        lineNumber: entry.lineNumber,
        originalUrl: entry.line,
        reason: identified.reason
      });
      continue;
    }

    if (validItems.length >= maxBatch) {
      truncatedItems.push({
        lineNumber: entry.lineNumber,
        originalUrl: entry.line,
        reason: `Exceeded batch limit of ${maxBatch} URLs.`
      });
      continue;
    }

    validItems.push({
      lineNumber: entry.lineNumber,
      ...identified
    });
  }

  return {
    totalLines: lines.length,
    validItems,
    invalidItems,
    truncatedItems
  };
}

/* ==================== COLLECTION & TAG SUGGESTIONS ==================== */
const COLLECTION_RULES = [
  { keywords: ['llm', 'agent', 'rag', 'openai', 'anthropic', 'ollama', 'langchain', 'mcp', 'prompt', 'embedding', 'transformer', 'huggingface', 'ai'], targetTerms: ['ai', 'agent'] },
  { keywords: ['python', 'fastapi', 'django', 'flask', 'pytest', 'pip', 'poetry', 'ruff', 'pandas', 'polars', 'uv', '30-days-of-python'], targetTerms: ['python'] },
  { keywords: ['javascript', 'typescript', 'css', 'html', 'react', 'vue', 'svelte', 'next', 'frontend', 'web', 'mdn', 'browser', 'htmx'], targetTerms: ['web'] },
  { keywords: ['playwright', 'puppeteer', 'selenium', 'crawl', 'scrap', 'n8n', 'workflow', 'webhook', 'cron', 'automation'], targetTerms: ['automation'] },
  { keywords: ['docker', 'kubernetes', 'terraform', 'nginx', 'caddy', 'ci/cd', 'github-actions', 'coolify', 'deploy', 'devops', 'vps', 'observability'], targetTerms: ['devops'] },
  { keywords: ['sql', 'postgres', 'mysql', 'sqlite', 'duckdb', 'redis', 'mongo', 'supabase', 'vector', 'database', 'parquet'], targetTerms: ['database'] },
  { keywords: ['data-science', 'jupyter', 'numpy', 'scipy', 'scikit', 'pytorch', 'tensorflow', 'machine-learning', 'ml', 'statistics', 'dataframe'], targetTerms: ['data'] },
  { keywords: ['trading', 'finance', 'stock', 'equity', 'forex', 'crypto', 'backtest', 'quant', 'market', 'portfolio', 'ticker'], targetTerms: ['finance', 'trading'] },
  { keywords: ['self-host', 'homelab', 'selfhosted', 'vps'], targetTerms: ['self-hosted'] },
  { keywords: ['cli', 'terminal', 'shell', 'tui', 'git', 'editor', 'linter', 'formatter', 'devtools', 'developer-tool', 'api-client'], targetTerms: ['developer', 'tool'] },
  { keywords: ['build-your-own', 'awesome', 'roadmap', 'tutorial', 'learn', 'experiment', 'idea', 'architecture', 'design-pattern'], targetTerms: ['ideas', 'experiment'] }
];

const TAG_RULES = [
  { tag: 'ai', keywords: ['ai', 'llm', 'gpt', 'agent', 'rag', 'openai', 'anthropic', 'ollama', 'embedding', 'chatbot'] },
  { tag: 'machine-learning', keywords: ['machine-learning', 'pytorch', 'tensorflow', 'scikit', 'model', 'training', 'transformer', 'huggingface', 'ml'] },
  { tag: 'python', keywords: ['python', 'fastapi', 'django', 'flask', 'pip', 'pytest', 'polars', 'pandas', 'ruff'] },
  { tag: 'javascript', keywords: ['javascript', 'typescript', 'node', 'nodejs', 'npm', 'react', 'vue', 'htmx', 'web', 'css', 'html'] },
  { tag: 'automation', keywords: ['automation', 'workflow', 'cron', 'n8n', 'playwright', 'webhook', 'bot'] },
  { tag: 'api', keywords: ['api', 'rest', 'graphql', 'openapi', 'swagger', 'endpoint', 'sdk', 'public-apis'] },
  { tag: 'scraping', keywords: ['scrap', 'crawl', 'beautifulsoup', 'firecrawl', 'crawler', 'extract'] },
  { tag: 'self-hosted', keywords: ['self-host', 'selfhosted', 'docker', 'homelab', 'coolify', 'vps'] },
  { tag: 'cli', keywords: ['cli', 'command-line', 'terminal', 'tui', 'shell', 'bash', 'ripgrep', 'lazygit'] },
  { tag: 'database', keywords: ['database', 'sql', 'sqlite', 'postgres', 'duckdb', 'mysql', 'redis', 'parquet', 'vector'] },
  { tag: 'browser', keywords: ['browser', 'chrome', 'firefox', 'chromium', 'playwright', 'puppeteer', 'extension', 'dom', 'css'] },
  { tag: 'open-source', keywords: ['open-source', 'opensource', 'mit', 'apache-2', 'gpl', 'github.com'] }
];

/**
 * Suggests existing collections (never inventing duplicates) and concise reusable tags
 * from resource identity and retrieved metadata.
 */
export function suggestCollectionsAndTags(resourceInfo, existingCollections = [], existingTags = []) {
  const haystack = [
    resourceInfo.name,
    resourceInfo.owner,
    resourceInfo.domain,
    resourceInfo.url,
    resourceInfo.description,
    resourceInfo.language,
    resourceInfo.category,
    ...(resourceInfo.topics || []),
    ...(resourceInfo.technologies || [])
  ].filter(Boolean).join(' ').toLowerCase();

  // Match strictly against existing collections first
  const suggestedCollections = [];
  for (const rule of COLLECTION_RULES) {
    const matched = rule.keywords.some((kw) => haystack.includes(kw));
    if (!matched) continue;
    const existing = existingCollections.find((c) => {
      const cname = `${c.id} ${c.name}`.toLowerCase();
      return rule.targetTerms.some((term) => cname.includes(term));
    });
    if (existing && !suggestedCollections.includes(existing.id)) {
      suggestedCollections.push(existing.id);
    }
    if (suggestedCollections.length >= 2) break;
  }

  // Fallback to Developer Tools if nothing matched and it exists
  if (suggestedCollections.length === 0) {
    const fallback = existingCollections.find((c) => /developer|general|ideas/i.test(c.name));
    if (fallback) suggestedCollections.push(fallback.id);
  }

  // Suggest concise, high-signal reusable tags (prefer existing tags; limit to 4)
  const suggestedTags = [];
  const existingTagIds = new Set(existingTags.map((t) => t.id));
  for (const rule of TAG_RULES) {
    if (suggestedTags.length >= 4) break;
    const matched = rule.keywords.some((kw) => haystack.includes(kw));
    if (!matched) continue;
    if (existingTagIds.has(rule.tag) || ['ai', 'python', 'javascript', 'api', 'cli', 'open-source'].includes(rule.tag)) {
      if (!suggestedTags.includes(rule.tag)) suggestedTags.push(rule.tag);
    }
  }

  // Add GitHub language as a tag if it already exists in user's tag list
  if (resourceInfo.language && suggestedTags.length < 5) {
    const langSlug = String(resourceInfo.language).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-');
    if (existingTagIds.has(langSlug) && !suggestedTags.includes(langSlug)) {
      suggestedTags.push(langSlug);
    }
  }

  return {
    collections: suggestedCollections,
    tags: suggestedTags.slice(0, 4)
  };
}
