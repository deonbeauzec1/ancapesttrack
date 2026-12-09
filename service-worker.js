// PestTrack Service Worker — offline-first caching strategy
const CACHE_NAME = 'pesttrack-v22';
const RUNTIME_CACHE = 'pesttrack-runtime-v22';

// Files to pre-cache on install (app shell)
const PRECACHE_URLS = [
  '/',
  '/index.html',
  '/manifest.json',
];

// CDN assets to cache on first fetch
const CDN_HOSTS = [
  'cdn.jsdelivr.net',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
];

// ── Install: cache app shell ──
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting())
  );
});

// ── Activate: clean up old caches ──
self.addEventListener('activate', event => {
  const validCaches = [CACHE_NAME, RUNTIME_CACHE];
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        keys.filter(k => !validCaches.includes(k)).map(k => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

// ── Fetch: offline-first for app shell, network-first for API calls ──
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);

  // Skip non-GET and backend API calls (let those fail gracefully — the app queues them).
  // Matched by path, not hostname, so this keeps working whether the backend is
  // Supabase (xxxx.supabase.co/rest/v1/...) or the self-hosted MSSQL middleware
  // (home-ip:3000/rest/v1/...) — both expose the same /rest/v1/ route shape.
  if (event.request.method !== 'GET') return;
  if (url.pathname.startsWith('/rest/v1/')) return;

  // App pages (index.html, admin.html, manifest): NETWORK-FIRST so a new deploy shows up on the
  // next load. Falls back to the cached copy when offline or when the network takes > 4 s.
  // (Cache-first here kept browsers on old builds until the cache was cleared by hand.)
  const isPage = url.origin === self.location.origin &&
    (url.pathname === '/' || url.pathname.endsWith('.html') || url.pathname.endsWith('.json'));
  if (isPage) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      try {
        const response = await Promise.race([
          fetch(event.request, { cache: 'no-cache' }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 4000)),
        ]);
        if (response && response.status === 200) cache.put(event.request, response.clone());
        return response;
      } catch (e) {
        return (await caches.match(event.request)) || (await caches.match('/index.html')) || Response.error();
      }
    })());
    return;
  }

  // CDN assets (fonts, icons, scanner library): cache-first — versioned URLs, rarely change
  if (CDN_HOSTS.some(h => url.hostname.includes(h))) {
    event.respondWith(
      caches.match(event.request).then(cached => {
        if (cached) return cached;
        return fetch(event.request).then(response => {
          if (!response || (response.status !== 200 && response.type !== 'opaque')) return response;
          const clone = response.clone();
          caches.open(RUNTIME_CACHE).then(cache => cache.put(event.request, clone));
          return response;
        });
      })
    );
    return;
  }

  // Everything else: network with cache fallback
  event.respondWith(
    fetch(event.request)
      .then(response => {
        if (!response || response.status !== 200 || response.type !== 'basic') return response;
        const clone = response.clone();
        caches.open(RUNTIME_CACHE).then(cache => cache.put(event.request, clone));
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});

// ── Background sync (when connection restores) ──
self.addEventListener('sync', event => {
  if (event.tag === 'sync-inspections') {
    event.waitUntil(syncInspections());
  }
});

async function syncInspections() {
  // Notify all open clients to trigger sync
  const clients = await self.clients.matchAll({ type: 'window' });
  clients.forEach(client => client.postMessage({ type: 'TRIGGER_SYNC' }));
}

self.addEventListener('message', event => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});
