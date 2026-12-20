import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  validateSafeUrl,
  parseGitHubRepositoryUrl,
  canonicalizeUrl,
  identifyUrl,
  parseBulkUrlInput,
  suggestCollectionsAndTags
} from '../assets/js/url-utils.js';
import {
  fetchGitHubMetadata,
  fetchWebsiteMetadata,
  runWithConcurrency
} from '../assets/js/metadata.js';
import {
  normalizeIntelligence,
  validateIntelligenceResponse,
  buildMetadataOnlyIntelligence,
  analyzeResourceIntelligence
} from '../assets/js/intelligence.js';
import {
  normalizeResource,
  findDuplicateResource
} from '../assets/js/resources.js';
import {
  validateImportPayload
} from '../assets/js/storage.js';
import {
  isPrivateOrReservedIp,
  validateOutboundUrl,
  verifyDnsNotPrivate,
  stripHtmlAndExtractMetadata
} from '../server/security.mjs';
import { retrieveWebsiteMetadata } from '../server/website-fetcher.mjs';
import { getAiProviderConfig, analyzeWithAiProvider } from '../server/providers/ai-provider.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const cols = JSON.parse(fs.readFileSync(path.join(rootDir, 'data/collections.json'), 'utf8'));
const tags = JSON.parse(fs.readFileSync(path.join(rootDir, 'data/tags.json'), 'utf8'));

function mockResponse(status, body, headers = {}) {
  const hdr = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => hdr.get(k.toLowerCase()) ?? null },
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
  };
}

/* ==================== URL HANDLING & IDENTIFICATION ==================== */
test('validates safe URLs and rejects unsafe schemes and malformed inputs', () => {
  assert.equal(validateSafeUrl('https://github.com/astral-sh/uv').valid, true);
  assert.equal(validateSafeUrl('http://example.com/docs?page=2').valid, true);
  assert.equal(validateSafeUrl('javascript:alert(1)').valid, false);
  assert.equal(validateSafeUrl('data:text/html,<script>alert(1)</script>').valid, false);
  assert.equal(validateSafeUrl('file:///etc/passwd').valid, false);
  assert.equal(validateSafeUrl('ftp://example.com/file').valid, false);
  assert.equal(validateSafeUrl('not a url').valid, false);
  assert.equal(validateSafeUrl('https://user:pass@example.com').valid, false);
});

test('parses GitHub repo URLs including /tree/, /blob/, /issues/, and /releases/', () => {
  const root = parseGitHubRepositoryUrl('https://github.com/codecrafters-io/build-your-own-x');
  assert.equal(root.owner, 'codecrafters-io');
  assert.equal(root.name, 'build-your-own-x');
  assert.equal(root.isSubpath, false);

  const tree = parseGitHubRepositoryUrl('https://github.com/asabeneh/30-Days-Of-Python/tree/master/01_Day_Introduction');
  assert.equal(tree.parentRepoUrl, 'https://github.com/asabeneh/30-Days-Of-Python');
  assert.equal(tree.branch, 'master');
  assert.equal(tree.subpath, '01_Day_Introduction');
  assert.equal(tree.isSubpath, true);

  const blob = parseGitHubRepositoryUrl('https://github.com/astral-sh/uv/blob/main/README.md');
  assert.equal(blob.subType, 'blob');
  assert.equal(blob.canonicalKey, 'astral-sh/uv');

  const issue = parseGitHubRepositoryUrl('https://github.com/astral-sh/uv/issues/1234');
  assert.equal(issue.issueNumber, '1234');
  assert.equal(issue.canonicalKey, 'astral-sh/uv');

  const rel = parseGitHubRepositoryUrl('https://github.com/astral-sh/uv/releases/tag/0.5.0');
  assert.equal(rel.releaseTag, '0.5.0');
});

test('normalises URLs stripping tracking params & fragments while preserving meaningful params', () => {
  const a = canonicalizeUrl('https://www.example.com/docs/?utm_source=hn&id=42#intro');
  const b = canonicalizeUrl('https://example.com/docs?id=42');
  assert.equal(a, b);
  assert.ok(a.includes('id=42'));
  assert.ok(!a.includes('utm_source'));
  assert.ok(!a.includes('#intro'));
});

test('identifies resource types and detects GitHub subpath duplicates without merging different repos', () => {
  assert.equal(identifyUrl('https://github.com/public-apis/public-apis').type, 'github');
  assert.equal(identifyUrl('https://docs.python.org/3/library/').type, 'documentation');
  assert.equal(identifyUrl('https://api.example.com/v1/openapi').type, 'api');
  assert.equal(identifyUrl('https://example.com/').type, 'website');

  const existing = [
    normalizeResource({ id: 'r1', type: 'github', name: 'uv', owner: 'astral-sh', url: 'https://github.com/astral-sh/uv', status: 'useful' })
  ];
  assert.ok(findDuplicateResource(existing, { type: 'github', url: 'https://github.com/astral-sh/uv/blob/main/README.md' }));
  assert.equal(findDuplicateResource(existing, { type: 'github', url: 'https://github.com/other-org/uv' }), null);
});

test('parseBulkUrlInput keeps valid and invalid URLs separated', () => {
  const out = parseBulkUrlInput([
    'https://github.com/public-apis/public-apis',
    'javascript:void(0)',
    'https://docs.python.org/3/',
    'not-a-valid-url'
  ].join('\n'));
  assert.equal(out.validItems.length, 2);
  assert.equal(out.invalidItems.length, 2);
  assert.equal(out.invalidItems[0].lineNumber, 2);
  assert.match(out.invalidItems[0].reason, /javascript/i);
});

/* ==================== METADATA ADAPTERS ==================== */
test('GitHub metadata adapter retrieves repo info and README', async () => {
  const fakeFetch = async (url) => {
    if (url.endsWith('/readme')) {
      return mockResponse(200, {
        encoding: 'base64',
        content: Buffer.from('# Sample Repo\nFast Python toolkit.', 'utf8').toString('base64'),
        html_url: 'https://github.com/org/repo/blob/main/README.md'
      });
    }
    return mockResponse(200, {
      name: 'repo',
      full_name: 'org/repo',
      owner: { login: 'org' },
      description: 'Fast toolkit',
      html_url: 'https://github.com/org/repo',
      language: 'Python',
      stargazers_count: 1200,
      forks_count: 85,
      topics: ['python', 'cli'],
      default_branch: 'main',
      created_at: '2025-01-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
      license: { spdx_id: 'MIT' }
    }, { 'x-ratelimit-remaining': '58' });
  };

  const res = await fetchGitHubMetadata('https://github.com/org/repo', { fetchFn: fakeFetch });
  assert.equal(res.ok, true);
  assert.equal(res.status, 'complete');
  assert.equal(res.metadata.stars, 1200);
  assert.equal(res.metadata.license, 'MIT');
  assert.match(res.readmeExcerpt, /Fast Python toolkit/);
  assert.equal(res.sources.length, 2);
});

test('GitHub metadata adapter handles 404, rate limit, and missing README honestly', async () => {
  const notFound = await fetchGitHubMetadata('https://github.com/org/missing', {
    fetchFn: async () => mockResponse(404, { message: 'Not Found' })
  });
  assert.equal(notFound.ok, false);
  assert.equal(notFound.status, 'not-found');

  const rateLimited = await fetchGitHubMetadata('https://github.com/org/repo', {
    fetchFn: async () => mockResponse(403, { message: 'rate limit' }, { 'x-ratelimit-remaining': '0' })
  });
  assert.equal(rateLimited.ok, false);
  assert.equal(rateLimited.status, 'rate-limited');

  const noReadme = await fetchGitHubMetadata('https://github.com/org/noreadme', {
    fetchFn: async (url) => (url.endsWith('/readme')
      ? mockResponse(404, {})
      : mockResponse(200, { name: 'noreadme', full_name: 'org/noreadme', owner: { login: 'org' }, description: 'Desc' }))
  });
  assert.equal(noReadme.ok, true);
  assert.equal(noReadme.status, 'partial');
  assert.equal(noReadme.readmeExcerpt, '');
});

test('Website metadata adapter degrades honestly in static mode without backend', async () => {
  const res = await fetchWebsiteMetadata('https://example.com', { backendAvailable: false });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'partial');
  assert.match(res.error, /CORS/i);
});

test('runWithConcurrency bounds parallelism and preserves partial batch results on failure', async () => {
  let active = 0;
  let peak = 0;
  const items = [1, 2, 3, 4, 5];
  const results = await runWithConcurrency(
    items,
    async (n) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 15));
      active--;
      if (n === 3) throw new Error('Simulated failure');
      return { ok: true, value: n * 10 };
    },
    { concurrency: 2, maxRetries: 0 }
  );
  assert.ok(peak <= 2);
  assert.equal(results[0].value, 10);
  assert.equal(results[2].ok, false);
  assert.equal(results[4].value, 50);
});

/* ==================== RESOURCE INTELLIGENCE ==================== */
test('Intelligence module returns honest non-fabricated result when AI is unconfigured', async () => {
  const identified = identifyUrl('https://github.com/org/tool');
  const metadataResult = {
    ok: true,
    source: 'GitHub API',
    metadata: { description: 'Official repo desc', language: 'Python', topics: ['cli'] },
    readmeExcerpt: '',
    sources: [{ type: 'github-api', label: 'GitHub API', url: 'https://api.github.com/repos/org/tool' }]
  };
  const out = await analyzeResourceIntelligence({
    identified,
    metadataResult,
    backendCapabilities: { aiConfigured: false }
  });
  assert.equal(out.aiUsed, false);
  assert.equal(out.intelligence.status, 'partial');
  assert.equal(out.intelligence.overview, 'Official repo desc');
  assert.equal(out.intelligence.problemSolved, '');
  assert.match(out.intelligence.evidenceNotes, /unavailable/i);
});

test('validateIntelligenceResponse rejects malformed AI outputs cleanly', () => {
  assert.equal(validateIntelligenceResponse(null).valid, false);
  assert.equal(validateIntelligenceResponse({ overview: 'only one field' }).valid, false);
  assert.equal(validateIntelligenceResponse({
    overview: 'A', problemSolved: 'B', howItWorks: 'C', technologies: 'not-an-array'
  }).valid, false);

  const ok = validateIntelligenceResponse({
    status: 'verified',
    overview: 'A fast CLI.',
    problemSolved: 'Slow search.',
    howItWorks: 'Uses parallel traversal.',
    whenToUse: ['Large codebases'],
    technologies: ['Rust']
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.data.status, 'verified');
});

test('Stage 2 resource schema with intelligence remains backward-compatible with Stage 1 validator', () => {
  const res = normalizeResource({
    id: 'res-intel-1',
    type: 'documentation',
    name: 'Python Docs',
    url: 'https://docs.python.org/3/',
    status: 'inbox',
    personalNotes: 'Keep personal notes separate',
    collections: ['python-development'],
    tags: ['python'],
    intelligence: normalizeIntelligence({
      status: 'partial',
      overview: 'Official Python docs.',
      sources: [{ type: 'website-metadata', label: 'Website metadata', url: 'https://docs.python.org/3/' }]
    })
  });
  const payload = {
    resources: [res],
    collections: cols,
    tags
  };
  const validation = validateImportPayload(payload);
  assert.equal(validation.valid, true);
  assert.equal(validation.data.resources[0].personalNotes, 'Keep personal notes separate');
  assert.equal(validation.data.resources[0].intelligence.status, 'partial');
});

/* ==================== SUGGESTIONS ==================== */
test('suggestCollectionsAndTags maps metadata to existing collections without duplicates', () => {
  const sug = suggestCollectionsAndTags(
    {
      name: '30-Days-Of-Python',
      owner: 'asabeneh',
      url: 'https://github.com/asabeneh/30-Days-Of-Python',
      description: 'Step-by-step Python learning guide',
      language: 'Python',
      topics: ['python', 'tutorial']
    },
    cols,
    tags
  );
  assert.ok(sug.collections.includes('python-development'));
  assert.ok(sug.tags.includes('python'));
  assert.equal(sug.collections.length, new Set(sug.collections).size);
});

/* ==================== SECURITY (SERVER SSRF & SANITIZATION) ==================== */
test('SSRF guard blocks localhost, private IPs, metadata IPs, IPv6 loopback, and unsafe schemes', async () => {
  assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('10.0.0.5'), true);
  assert.equal(isPrivateOrReservedIp('172.16.0.1'), true);
  assert.equal(isPrivateOrReservedIp('192.168.1.10'), true);
  assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
  assert.equal(isPrivateOrReservedIp('::1'), true);
  assert.equal(isPrivateOrReservedIp('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('93.184.216.34'), false);

  assert.equal(validateOutboundUrl('http://localhost:8000').ok, false);
  assert.equal(validateOutboundUrl('http://127.0.0.1/secret').ok, false);
  assert.equal(validateOutboundUrl('http://169.254.169.254/latest/meta-data/').ok, false);
  assert.equal(validateOutboundUrl('file:///etc/passwd').ok, false);
  assert.equal(validateOutboundUrl('http://2130706433/').ok, false);
  assert.equal(validateOutboundUrl('https://example.com').ok, true);

  const dnsBlocked = await verifyDnsNotPrivate('evil.example.com', async () => [{ address: '127.0.0.1' }]);
  assert.equal(dnsBlocked.ok, false);

  const fetcherBlocked = await retrieveWebsiteMetadata('http://127.0.0.1:9200');
  assert.equal(fetcherBlocked.ok, false);
  assert.equal(fetcherBlocked.blocked, true);
});

test('stripHtmlAndExtractMetadata removes scripts/styles/comments and extracts clean data', () => {
  const html = `
    <html>
      <head>
        <title>Example Tool</title>
        <meta name="description" content="A clean developer utility." />
        <link rel="canonical" href="https://example.com/tool" />
        <script>alert("xss")</script>
        <style>body{color:red}</style>
      </head>
      <body>
        <h1>Example Tool</h1>
        <p>Helpful description text.</p>
        <a href="/docs">API Documentation</a>
        <!-- secret comment -->
        <script>evilCode()</script>
      </body>
    </html>
  `;
  const extracted = stripHtmlAndExtractMetadata(html, 'https://example.com/tool');
  assert.equal(extracted.title, 'Example Tool');
  assert.equal(extracted.description, 'A clean developer utility.');
  assert.deepEqual(extracted.headings, ['Example Tool']);
  assert.ok(!extracted.contentExcerpt.includes('alert("xss")'));
  assert.ok(!extracted.contentExcerpt.includes('evilCode'));
  assert.ok(!extracted.contentExcerpt.includes('secret comment'));
  assert.equal(extracted.docLinks.length, 1);
});

test('server AI provider refuses honestly when env vars are missing and never leaks keys', async () => {
  const cfg = getAiProviderConfig({});
  assert.equal(cfg.configured, false);
  const res = await analyzeWithAiProvider({ url: 'https://example.com', type: 'website', name: 'Ex' }, { env: {} });
  assert.equal(res.available, false);
  assert.match(res.error, /AI_PROVIDER/i);
});
