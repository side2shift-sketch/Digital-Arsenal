import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadSeedData } from '../assets/js/storage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

async function walkFiles(dir, base = dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      out.push(...await walkFiles(full, base));
    } else {
      out.push(rel);
    }
  }
  return out;
}

test('firebase.json points to dedicated "public" directory, omits /api or /auth rewrites, and sets caching headers', async () => {
  const raw = await fs.readFile(path.join(ROOT_DIR, 'firebase.json'), 'utf8');
  const cfg = JSON.parse(raw);

  assert.equal(cfg.hosting?.public, 'public');
  assert.ok(Array.isArray(cfg.hosting?.ignore));

  // No catch-all rewrite that would silently redirect /api/* or /auth/* to index.html
  const rewrites = cfg.hosting?.rewrites || [];
  assert.equal(rewrites.length, 0, 'Must not add SPA catch-all rewrite that swallows /api/* or /auth/*');

  const headersBySource = new Map((cfg.hosting?.headers || []).map((h) => [h.source, h.headers]));
  const hasHeader = (source, key, pattern) => {
    const list = headersBySource.get(source) || [];
    return list.some((h) => h.key.toLowerCase() === key.toLowerCase() && pattern.test(h.value));
  };

  assert.ok(hasHeader('/', 'Cache-Control', /no-cache/i));
  assert.ok(hasHeader('/index.html', 'Cache-Control', /no-cache/i));
  assert.ok(hasHeader('/sw.js', 'Cache-Control', /no-cache/i));
  assert.ok(hasHeader('/sw.js', 'Service-Worker-Allowed', /^\/$/));
  assert.ok(hasHeader('/assets/**', 'Cache-Control', /max-age=\d+/i));
  assert.ok(hasHeader('**', 'X-Content-Type-Options', /nosniff/i));
});

test('dedicated public/ directory contains ONLY approved frontend files and excludes private data & backend files', async () => {
  const deployed = await walkFiles(PUBLIC_DIR);

  assert.ok(deployed.includes('index.html'));
  assert.ok(deployed.includes('manifest.webmanifest'));
  assert.ok(deployed.includes('sw.js'));
  assert.ok(deployed.some((f) => f.startsWith('assets/')));

  // Must NOT contain private library data or any server/env/session/test/doc/git files
  for (const forbidden of [
    'data/resources.json',
    'data/collections.json',
    'data/tags.json',
    'server/index.mjs',
    '.env',
    '.env.example',
    'Dockerfile',
    'package.json',
    'README.md'
  ]) {
    assert.equal(deployed.includes(forbidden), false, `Forbidden file found in public/: ${forbidden}`);
  }

  for (const file of deployed) {
    const allowed = file === 'index.html'
      || file === 'manifest.webmanifest'
      || file === 'sw.js'
      || file.startsWith('assets/');
    assert.equal(allowed, true, `Unexpected file in public/: "${file}"`);
  }

  // Verify local data/*.json files remain preserved intact
  for (const localData of ['data/resources.json', 'data/collections.json', 'data/tags.json']) {
    const stat = await fs.stat(path.join(ROOT_DIR, localData));
    assert.ok(stat.isFile(), `Local ${localData} must remain preserved`);
  }
});

test('frontend loadSeedData and sw.js handle omitted ./data/*.json cleanly without breaking startup or SW install', async () => {
  const swText = await fs.readFile(path.join(PUBLIC_DIR, 'sw.js'), 'utf8');
  assert.equal(/\.\/data\/(resources|collections|tags)\.json/.test(swText), false, 'sw.js must not precache omitted data/*.json');

  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 404, async json() { return []; } });
  try {
    const emptySeed = await loadSeedData();
    assert.equal(emptySeed.source, 'empty-initial');
    assert.deepEqual(emptySeed.resources, []);
    assert.deepEqual(emptySeed.collections, []);
    assert.deepEqual(emptySeed.tags, []);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('docs/FIREBASE_HOSTING_SETUP.md exists and documents Spark-plan manual deploy steps', async () => {
  const doc = await fs.readFile(path.join(ROOT_DIR, 'docs', 'FIREBASE_HOSTING_SETUP.md'), 'utf8');
  assert.match(doc, /prepare-firebase-public\.mjs/);
  assert.match(doc, /firebase login/);
  assert.match(doc, /firebase use --add/);
  assert.match(doc, /firebase deploy --only hosting/);
  assert.match(doc, /Spark/i);
});

test('navigation regression fixes: sidebar z-index > backdrop, pushState history, no Inbox hijack on quick capture, SW v9', async () => {
  const varsCss = await fs.readFile(path.join(PUBLIC_DIR, 'assets/css/variables.css'), 'utf8');
  const backdropMatch = varsCss.match(/--z-backdrop:\s*(\d+)/);
  const sidebarMatch = varsCss.match(/--z-sidebar:\s*(\d+)/);
  assert.ok(backdropMatch && sidebarMatch);
  assert.ok(Number(sidebarMatch[1]) > Number(backdropMatch[1]), 'Sidebar z-index must exceed backdrop z-index so mobile sidebar links stay clickable');

  const responsiveCss = await fs.readFile(path.join(PUBLIC_DIR, 'assets/css/responsive.css'), 'utf8');
  assert.match(responsiveCss, /@media\s*\(\s*min-width:\s*901px\s*\)/);
  assert.match(responsiveCss, /\.sidebar-backdrop\.visible/);

  const layoutCss = await fs.readFile(path.join(PUBLIC_DIR, 'assets/css/layout.css'), 'utf8');
  assert.match(layoutCss, /visibility:\s*hidden;/);

  const appJs = await fs.readFile(path.join(PUBLIC_DIR, 'assets/js/app.js'), 'utf8');
  assert.match(appJs, /view:\s*'library'/, 'Default view must be library');
  assert.match(appJs, /window\.history\.pushState\(/, 'updateHash must push history entries for Back/Forward navigation');
  assert.match(appJs, /addEventListener\('popstate'/, 'Must listen for popstate for Back/Forward navigation');
  assert.match(appJs, /addEventListener\('resize'/, 'Must clear mobileSidebarOpen when resizing to desktop');
  assert.equal(/else if \(isQuick\) \{\s*state\.view = 'inbox'/.test(appJs), false, 'Quick capture must not forcibly redirect current view to Inbox');

  const swText = await fs.readFile(path.join(PUBLIC_DIR, 'sw.js'), 'utf8');
  assert.match(swText, /digital-arsenal-shell-v9/);
  assert.match(swText, /cache:\s*'reload'/);
});
