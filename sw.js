/* Digital Arsenal — Stage 3A: Offline App-Shell Service Worker
 *
 * Caching policy:
 *   - Caches static same-origin application shell assets ONLY.
 *   - NEVER caches /api/* endpoints, GitHub API calls, auth/OAuth endpoints,
 *     private API responses, or future cloud sync responses.
 */

const CACHE_NAME = 'digital-arsenal-shell-v6';

const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './assets/css/variables.css',
  './assets/css/layout.css',
  './assets/css/components.css',
  './assets/css/responsive.css',
  './assets/js/icons.js',
  './assets/js/url-utils.js',
  './assets/js/metadata.js',
  './assets/js/intelligence.js',
  './assets/js/resources.js',
  './assets/js/storage.js',
  './assets/js/storage-idb.js',
  './assets/js/storage-manager.js',
  './assets/js/sync-conflict.js',
  './assets/js/sync-engine.js',
  './assets/js/search.js',
  './assets/js/filters.js',
  './assets/js/ui-stage2.js',
  './assets/js/ui-github.js',
  './assets/js/ui.js',
  './assets/js/app.js',
  './assets/icons/favicon.svg',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png',
  './assets/icons/icon-512-maskable.png',
  './data/resources.json',
  './data/collections.json',
  './data/tags.json'
];

const EXCLUDED_PATH_PATTERNS = [
  /^\/api(\/|$)/i,
  /^\/api\/sync(\/|$)/i,
  /^\/api\/cloud(\/|$)/i,
  /\/oauth/i,
  /\/auth(\/|$)/i,
  /\/sync(\/|$)/i
];

const EXCLUDED_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'api.openai.com',
  'api.anthropic.com',
  'openrouter.ai'
]);

function shouldCacheRequest(request) {
  if (!request || request.method !== 'GET') return false;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.origin !== self.location.origin) return false;
  if (EXCLUDED_HOSTS.has(url.hostname.toLowerCase())) return false;
  if (EXCLUDED_PATH_PATTERNS.some((re) => re.test(url.pathname))) return false;
  return true;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (!shouldCacheRequest(request)) {
    return; // Pass straight to network — never cache APIs, auth, or cross-origin data
  }

  // Network-first for HTML navigations so updates propagate when online,
  // falling back cleanly to cached app shell when offline.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  // Cache-first for static app shell assets with background cache population
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (response && response.ok && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
        }
        return response;
      });
    })
  );
});

// Optional Background Sync enhancement (IndexedDB queue + lifecycle events remain primary)
self.addEventListener('sync', (event) => {
  if (event.tag === 'digital-arsenal-sync') {
    event.waitUntil(
      self.clients.matchAll({ type: 'window', includeUncontrolled: true })
        .then((clients) => {
          for (const client of clients) {
            client.postMessage({ type: 'BACKGROUND_SYNC_TRIGGER' });
          }
        })
        .catch(() => {})
    );
  }
});
