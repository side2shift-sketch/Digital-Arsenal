/* Digital Arsenal — Stage 2: SSRF-Guarded Server-Side Website Metadata Fetcher */

import {
  validateOutboundUrl,
  verifyDnsNotPrivate,
  stripHtmlAndExtractMetadata
} from './security.mjs';

const MAX_RESPONSE_BYTES = 1024 * 1024; // 1 MB
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 8000;

async function readBodyLimited(response, maxBytes = MAX_RESPONSE_BYTES) {
  if (!response.body?.getReader) {
    const text = await response.text();
    return text.slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        chunks.push(value.subarray(0, Math.max(0, value.byteLength - (total - maxBytes))));
        await reader.cancel();
        break;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

/**
 * Lightweight robots.txt check: returns false if Disallow: / applies to * for this path.
 * Never tries to bypass robots restrictions.
 */
async function isAllowedByRobots(urlObj, fetchFn = globalThis.fetch) {
  try {
    const robotsUrl = `${urlObj.protocol}//${urlObj.host}/robots.txt`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const resp = await fetchFn(robotsUrl, { signal: controller.signal });
    clearTimeout(timer);
    if (!resp.ok) return true;
    const text = await readBodyLimited(resp, 32 * 1024);
    const lines = text.split(/\r?\n/).map((l) => l.trim());
    let inWildcard = false;
    for (const line of lines) {
      if (!line || line.startsWith('#')) continue;
      if (/^user-agent:\s*\*/i.test(line)) {
        inWildcard = true;
      } else if (/^user-agent:/i.test(line)) {
        inWildcard = false;
      } else if (inWildcard && /^disallow:\s*(.+)/i.test(line)) {
        const rule = line.replace(/^disallow:\s*/i, '').trim();
        if (rule === '/' || (rule && urlObj.pathname.startsWith(rule))) {
          return false;
        }
      }
    }
    return true;
  } catch {
    return true;
  }
}

export async function retrieveWebsiteMetadata(rawUrl, { fetchFn = globalThis.fetch, lookupFn } = {}) {
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const check = validateOutboundUrl(currentUrl);
    if (!check.ok) {
      return { ok: false, blocked: true, error: check.error };
    }

    const dnsCheck = await verifyDnsNotPrivate(check.url.hostname, lookupFn);
    if (!dnsCheck.ok) {
      return { ok: false, blocked: true, error: dnsCheck.error };
    }

    if (hop === 0) {
      const allowed = await isAllowedByRobots(check.url, fetchFn);
      if (!allowed) {
        return {
          ok: false,
          blocked: true,
          error: `Website robots.txt disallows automated retrieval for "${check.url.pathname}".`
        };
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let resp;
    try {
      resp = await fetchFn(check.url.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': 'DigitalArsenalBot/0.2 (+local-personal-library)',
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9'
        }
      });
    } catch (err) {
      clearTimeout(timer);
      return {
        ok: false,
        error: err?.name === 'AbortError' ? 'Website request timed out.' : `Network error retrieving website: ${err.message}`
      };
    } finally {
      clearTimeout(timer);
    }

    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers?.get?.('location');
      if (!loc) return { ok: false, error: 'Redirect response missing Location header.' };
      try {
        currentUrl = new URL(loc, check.url).toString();
        continue;
      } catch {
        return { ok: false, error: 'Invalid redirect URL.' };
      }
    }

    if (resp.status === 401 || resp.status === 403 || resp.status === 429) {
      return {
        ok: false,
        blocked: true,
        error: `Website restricted access (HTTP ${resp.status}). Digital Arsenal does not bypass auth, CAPTCHAs, or bot gates.`
      };
    }

    if (!resp.ok) {
      return { ok: false, error: `Website returned HTTP ${resp.status}.` };
    }

    const contentType = String(resp.headers?.get?.('content-type') || '').toLowerCase();
    if (!contentType.includes('text/html') && !contentType.includes('text/plain') && !contentType.includes('application/xhtml')) {
      return { ok: false, error: `Unsupported content type "${contentType || 'unknown'}".` };
    }

    const body = await readBodyLimited(resp, MAX_RESPONSE_BYTES);
    const extracted = stripHtmlAndExtractMetadata(body, check.url.toString());

    const sources = [
      { type: 'website-metadata', label: 'Website metadata', url: check.url.toString() }
    ];
    if (extracted.contentExcerpt) {
      sources.push({ type: 'website-content', label: 'Website content', url: check.url.toString() });
    }

    return {
      ok: true,
      partial: !extracted.description || !extracted.contentExcerpt,
      metadata: {
        name: extracted.title || check.url.hostname.replace(/^www\./, ''),
        title: extracted.title,
        description: extracted.description,
        canonicalUrl: extracted.canonicalUrl || check.url.toString(),
        domain: check.url.hostname.toLowerCase().replace(/^www\./, ''),
        headings: extracted.headings,
        docLinks: extracted.docLinks
      },
      contentExcerpt: extracted.contentExcerpt,
      sources
    };
  }

  return { ok: false, error: 'Too many redirects.' };
}
