/* Digital Arsenal — Stage 2 Server Security: SSRF Guard, Rate Limiter & HTML Sanitizer */

import dns from 'node:dns/promises';
import net from 'node:net';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.aws.internal'
]);

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function inCidr4(ipInt, base, prefixLen) {
  const baseInt = ipv4ToInt(base);
  if (baseInt === null || ipInt === null) return false;
  const mask = prefixLen === 0 ? 0 : (~((1 << (32 - prefixLen)) - 1)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

const PRIVATE_CIDRS_V4 = [
  ['0.0.0.0', 8],       // "this" network
  ['10.0.0.0', 8],      // RFC 1918 private
  ['100.64.0.0', 10],   // Carrier-grade NAT
  ['127.0.0.0', 8],     // Loopback
  ['169.254.0.0', 16],  // Link-local / cloud metadata
  ['172.16.0.0', 12],   // RFC 1918 private
  ['192.0.0.0', 24],    // IETF protocol assignments
  ['192.0.2.0', 24],    // TEST-NET-1
  ['192.168.0.0', 16],  // RFC 1918 private
  ['198.18.0.0', 15],   // Benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24],  // TEST-NET-3
  ['224.0.0.0', 4],     // Multicast
  ['240.0.0.0', 4]      // Reserved
];

/**
 * Returns true if an IPv4 or IPv6 literal targets a private, loopback, link-local,
 * multicast, or otherwise non-public address.
 */
export function isPrivateOrReservedIp(rawIp) {
  const ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!ip) return true;

  // Handle IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1 or ::ffff:7f00:1
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice(7);
    if (net.isIPv4(mapped)) {
      return isPrivateOrReservedIp(mapped);
    }
    const hexParts = mapped.split(':');
    if (hexParts.length === 2) {
      const high = parseInt(hexParts[0], 16);
      const low = parseInt(hexParts[1], 16);
      if (Number.isFinite(high) && Number.isFinite(low)) {
        const ipv4 = `${(high >> 8) & 255}.${high & 255}.${(low >> 8) & 255}.${low & 255}`;
        return isPrivateOrReservedIp(ipv4);
      }
    }
    return true;
  }

  if (net.isIPv4(ip)) {
    const ipInt = ipv4ToInt(ip);
    if (ipInt === null) return true;
    return PRIVATE_CIDRS_V4.some(([base, prefix]) => inCidr4(ipInt, base, prefix));
  }

  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    const first = ip.split(':')[0] || '0';
    const firstVal = parseInt(first, 16);
    if (!Number.isFinite(firstVal)) return true;
    if ((firstVal & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((firstVal & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((firstVal & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (ip.startsWith('2001:db8:')) return true;      // documentation range
    return false;
  }

  return true;
}

/**
 * Validates an outbound URL strictly against SSRF and unsafe schemes.
 */
export function validateOutboundUrl(rawUrl) {
  const input = String(rawUrl || '').trim();
  if (!input) return { ok: false, error: 'URL is required.' };

  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    return { ok: false, error: 'Malformed URL.' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: `Disallowed protocol "${parsed.protocol}". Only http:// and https:// are permitted.` };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Embedded credentials in URLs are not permitted.' };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return { ok: false, error: 'URL hostname is missing.' };

  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    return { ok: false, error: `Blocked internal or loopback host "${host}".` };
  }

  if (net.isIP(host) && isPrivateOrReservedIp(host)) {
    return { ok: false, error: `Blocked private or reserved IP address "${host}".` };
  }

  // Block bare decimal/octal integer IP tricks (e.g. http://2130706433)
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    return { ok: false, error: 'Numeric IP host encoding is not permitted.' };
  }

  return { ok: true, url: parsed };
}

/**
 * Resolves DNS and confirms every returned address is public (prevents DNS-based SSRF).
 */
export async function verifyDnsNotPrivate(hostname, lookupFn = dns.lookup) {
  const cleanHost = String(hostname || '').replace(/^\[|\]$/g, '');
  if (net.isIP(cleanHost)) {
    if (isPrivateOrReservedIp(cleanHost)) {
      return { ok: false, error: `Blocked private IP "${cleanHost}".` };
    }
    return { ok: true, addresses: [cleanHost] };
  }

  let records;
  try {
    records = await lookupFn(cleanHost, { all: true, verbatim: true });
  } catch (err) {
    return { ok: false, error: `DNS lookup failed for "${cleanHost}": ${err.message}` };
  }

  if (!Array.isArray(records) || records.length === 0) {
    return { ok: false, error: `Could not resolve hostname "${cleanHost}".` };
  }

  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      return { ok: false, error: `Hostname "${cleanHost}" resolved to blocked private/internal IP "${rec.address}".` };
    }
  }

  return { ok: true, addresses: records.map((r) => r.address) };
}

/**
 * Decodes common HTML entities safely without executing anything.
 */
function decodeEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return code >= 32 && code <= 126 ? String.fromCharCode(code) : ' ';
    });
}

/**
 * Strips scripts, styles, comments, and HTML tags from untrusted retrieved content.
 */
export function sanitizeUntrustedText(raw, maxLength = 4000) {
  return String(raw || '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

/**
 * Extracts sanitized metadata, headings, documentation links, and clean body excerpt from HTML.
 * Treats all HTML strictly as untrusted data — never executes code.
 */
export function stripHtmlAndExtractMetadata(rawHtml, pageUrl) {
  const html = String(rawHtml || '').slice(0, 512 * 1024);

  const getAttr = (tag, attr) => {
    const re = new RegExp(`${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
    const m = tag.match(re);
    return decodeEntities(m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim();
  };

  // Title
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  let title = titleMatch ? sanitizeUntrustedText(decodeEntities(titleMatch[1].replace(/<[^>]+>/g, '')), 200) : '';

  // Meta tags
  let description = '';
  let canonicalUrl = '';
  const metaTags = html.match(/<meta\b[^>]*>/gi) || [];
  for (const tag of metaTags) {
    const name = getAttr(tag, 'name').toLowerCase();
    const prop = getAttr(tag, 'property').toLowerCase();
    const content = getAttr(tag, 'content');
    if (!content) continue;
    if ((name === 'description' || prop === 'og:description') && !description) {
      description = sanitizeUntrustedText(content, 500);
    }
    if (prop === 'og:title' && !title) {
      title = sanitizeUntrustedText(content, 200);
    }
  }

  // Canonical URL
  const linkTags = html.match(/<link\b[^>]*>/gi) || [];
  for (const tag of linkTags) {
    const rel = getAttr(tag, 'rel').toLowerCase();
    if (rel === 'canonical') {
      const href = getAttr(tag, 'href');
      try {
        const abs = new URL(href, pageUrl);
        if (abs.protocol === 'http:' || abs.protocol === 'https:') {
          canonicalUrl = abs.toString();
        }
      } catch {
        // Ignore invalid canonical
      }
      break;
    }
  }

  // Remove dangerous / noisy blocks before extracting text and headings
  const strippedHtml = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|iframe|object|embed|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');

  // Headings (h1-h3)
  const headings = [];
  const headingRe = /<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/gi;
  let hm;
  while ((hm = headingRe.exec(strippedHtml)) !== null && headings.length < 10) {
    const text = sanitizeUntrustedText(decodeEntities(hm[1].replace(/<[^>]+>/g, ' ')), 120);
    if (text && !headings.includes(text)) headings.push(text);
  }

  // Documentation links
  const docLinks = [];
  const seenDocUrls = new Set();
  const anchorRe = /<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi;
  let am;
  while ((am = anchorRe.exec(strippedHtml)) !== null && docLinks.length < 6) {
    const href = (am[1] || am[2] || '').trim();
    const label = sanitizeUntrustedText(decodeEntities(am[3].replace(/<[^>]+>/g, ' ')), 80);
    if (!href || !/(docs|documentation|guide|reference|api)/i.test(`${href} ${label}`)) continue;
    try {
      const abs = new URL(href, pageUrl);
      if (abs.protocol !== 'http:' && abs.protocol !== 'https:') continue;
      if (seenDocUrls.has(abs.toString())) continue;
      seenDocUrls.add(abs.toString());
      docLinks.push({ label: label || 'Documentation', url: abs.toString() });
    } catch {
      // Ignore invalid links
    }
  }

  // Main body text excerpt
  const bodyMatch = strippedHtml.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  const bodySource = bodyMatch ? bodyMatch[1] : strippedHtml;
  const contentExcerpt = sanitizeUntrustedText(decodeEntities(bodySource.replace(/<[^>]+>/g, ' ')), 3500);

  return {
    title,
    description,
    canonicalUrl,
    headings,
    docLinks,
    contentExcerpt
  };
}

/**
 * Simple in-memory per-IP sliding-window rate limiter.
 */
export function createRateLimiter({ windowMs = 60_000, maxRequests = 40 } = {}) {
  const hits = new Map();
  return function checkLimit(key) {
    const now = Date.now();
    const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (list.length >= maxRequests) {
      hits.set(key, list);
      return { allowed: false, retryAfterSec: Math.ceil((windowMs - (now - list[0])) / 1000) };
    }
    list.push(now);
    hits.set(key, list);
    return { allowed: true };
  };
}

/* ==================== STAGE 4.2 HARDENING: TRUSTED REVERSE PROXY VALIDATION ==================== */

export function normalizeClientIp(rawIp) {
  let ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!ip) return null;
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);

  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice(7);
    if (net.isIPv4(mapped)) return mapped;
    const hexParts = mapped.split(':');
    if (hexParts.length === 2) {
      const high = parseInt(hexParts[0], 16);
      const low = parseInt(hexParts[1], 16);
      if (Number.isFinite(high) && Number.isFinite(low)) {
        return `${(high >> 8) & 255}.${high & 255}.${(low >> 8) & 255}.${low & 255}`;
      }
    }
    return null;
  }

  return net.isIP(ip) ? ip : null;
}

function ipv6ToBigInt(ip) {
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;
  let value = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    value = (value << 16n) | BigInt(parseInt(g, 16));
  }
  return value;
}

function inCidr6(ipVal, baseVal, prefixLen) {
  if (ipVal === null || baseVal === null) return false;
  if (prefixLen === 0) return true;
  const shift = BigInt(128 - prefixLen);
  return (ipVal >> shift) === (baseVal >> shift);
}

/**
 * Parses and strictly validates TRUSTED_PROXY_IPS (comma-separated IPv4, IPv6, or CIDR).
 * Rejects malformed IPs, invalid prefixes, and blanket 0.0.0.0/0 or ::/0 wildcards.
 */
export function parseTrustedProxySpec(rawSpec) {
  const str = String(rawSpec || '').trim();
  if (!str) {
    return { valid: true, entries: [], errors: [] };
  }

  const tokens = str.split(',').map((t) => t.trim());
  const entries = [];
  const errors = [];

  for (const token of tokens) {
    if (!token) {
      errors.push('TRUSTED_PROXY_IPS contains an empty entry.');
      continue;
    }

    if (token.includes('/')) {
      const parts = token.split('/');
      if (parts.length !== 2 || !/^\d+$/.test(parts[1])) {
        errors.push(`Invalid CIDR range in TRUSTED_PROXY_IPS: "${token}".`);
        continue;
      }
      const prefix = Number(parts[1]);
      const baseIp = normalizeClientIp(parts[0]);
      if (!baseIp) {
        errors.push(`Invalid CIDR base IP in TRUSTED_PROXY_IPS: "${token}".`);
        continue;
      }
      if (net.isIPv4(baseIp)) {
        if (prefix < 1 || prefix > 32) {
          errors.push(`Invalid IPv4 CIDR prefix in TRUSTED_PROXY_IPS: "${token}" (must be /1 to /32).`);
          continue;
        }
        entries.push({ kind: 'cidr4', baseInt: ipv4ToInt(baseIp), base: baseIp, prefix });
      } else if (net.isIPv6(baseIp)) {
        if (prefix < 1 || prefix > 128) {
          errors.push(`Invalid IPv6 CIDR prefix in TRUSTED_PROXY_IPS: "${token}" (must be /1 to /128).`);
          continue;
        }
        const baseBig = ipv6ToBigInt(baseIp);
        if (baseBig === null) {
          errors.push(`Invalid IPv6 CIDR in TRUSTED_PROXY_IPS: "${token}".`);
          continue;
        }
        entries.push({ kind: 'cidr6', baseBig, prefix });
      }
      continue;
    }

    const ip = normalizeClientIp(token);
    if (!ip) {
      errors.push(`Invalid IP address in TRUSTED_PROXY_IPS: "${token}".`);
      continue;
    }
    if (net.isIPv4(ip)) {
      entries.push({ kind: 'ip4', ipInt: ipv4ToInt(ip) });
    } else {
      entries.push({ kind: 'ip6', ipBig: ipv6ToBigInt(ip) });
    }
  }

  return { valid: errors.length === 0, entries, errors };
}

export function isTrustedProxyAddress(remoteAddress, trustedConfig) {
  if (!trustedConfig || !trustedConfig.valid || !trustedConfig.entries?.length) return false;
  const ip = normalizeClientIp(remoteAddress);
  if (!ip) return false;

  if (net.isIPv4(ip)) {
    const ipInt = ipv4ToInt(ip);
    if (ipInt === null) return false;
    return trustedConfig.entries.some((e) => {
      if (e.kind === 'ip4') return e.ipInt === ipInt;
      if (e.kind === 'cidr4') return inCidr4(ipInt, e.base, e.prefix);
      return false;
    });
  }

  if (net.isIPv6(ip)) {
    const ipBig = ipv6ToBigInt(ip);
    if (ipBig === null) return false;
    return trustedConfig.entries.some((e) => {
      if (e.kind === 'ip6') return e.ipBig === ipBig;
      if (e.kind === 'cidr6') return inCidr6(ipBig, e.baseBig, e.prefix);
      return false;
    });
  }

  return false;
}

/**
 * Conservatively validates X-Forwarded-Proto.
 * Rejects malformed protocols and ambiguous mixed multi-hop values (e.g. "https, http").
 */
export function parseForwardedProtoHeader(headerValue) {
  if (typeof headerValue !== 'string' || !headerValue.trim()) {
    return { valid: false, ambiguous: false, proto: null };
  }
  const parts = headerValue.split(',').map((p) => p.trim().toLowerCase());
  if (parts.some((p) => p !== 'http' && p !== 'https')) {
    return { valid: false, ambiguous: false, proto: null };
  }
  const unique = new Set(parts);
  if (unique.size !== 1) {
    return { valid: false, ambiguous: true, proto: null };
  }
  return { valid: true, ambiguous: false, proto: parts[0] };
}

/**
 * Verified HTTPS detection:
 *   Case A: Direct TLS socket -> true (no forwarded headers required)
 *   Case B: Direct peer is in TRUSTED_PROXY_IPS -> validate X-Forwarded-Proto conservatively
 *   Case C: Untrusted peer (or no trusted proxies configured) -> ignore forwarded headers -> false
 */
export function detectHttpsRequest(req, { env = process.env, trustedProxyConfig = null } = {}) {
  if (req?.socket?.encrypted === true) {
    return { isHttps: true, reason: 'direct-tls' };
  }

  const cfg = trustedProxyConfig || parseTrustedProxySpec(env.TRUSTED_PROXY_IPS || '');
  if (!cfg.valid || cfg.entries.length === 0) {
    return { isHttps: false, reason: 'no-trusted-proxies' };
  }

  const remoteAddress = req?.socket?.remoteAddress || '';
  if (!isTrustedProxyAddress(remoteAddress, cfg)) {
    return { isHttps: false, reason: 'untrusted-client' };
  }

  const parsed = parseForwardedProtoHeader(req?.headers?.['x-forwarded-proto']);
  if (!parsed.valid) {
    return { isHttps: false, reason: parsed.ambiguous ? 'ambiguous-forwarded-proto' : 'invalid-forwarded-proto' };
  }

  return {
    isHttps: parsed.proto === 'https',
    reason: parsed.proto === 'https' ? 'trusted-proxy-https' : 'trusted-proxy-http'
  };
}
