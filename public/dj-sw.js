// DJ Booth service worker: caches the app shell only, so the installed app opens fast and offline.
// Never touches /api/* — requests, votes and the library always come live from the network.
const CACHE = 'dj-shell-v8';
const SHELL = ['/dj', '/dj.js', '/app.css', '/lib/songs.js', '/lib/poll.js', '/lib/live.js', '/dj.webmanifest', '/icons/icon-192.png', '/icon.svg'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return; // network only, never cached
  if (!SHELL.includes(url.pathname)) return;
  // Network first (so a deploy shows up right away), cached shell as the offline fallback.
  e.respondWith(
    fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(url.pathname, copy)); }
      return res;
    }).catch(() => caches.match(url.pathname).then((r) => r || Response.error())),
  );
});
