// Activity Log app (PWA) service worker: keeps the app shell so the window opens instantly and
// still shows a useful screen if the local server isn't running. Activity data (/api/*) is
// never cached: it always comes live from this PC's server.
const SHELL = 'activity-log-shell-v4';
const FILES = ['/', '/app.js', '/patina-fonts.css', '/patina-tokens.css', '/style.css', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon.svg'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== SHELL).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/')) return;
  const key = u.pathname === '/' || e.request.mode === 'navigate' ? '/' : u.pathname;
  // network first (always the latest app), cached copy when the server is down
  e.respondWith(fetch(e.request).then((r) => {
    if (r.ok && FILES.includes(key)) { const copy = r.clone(); caches.open(SHELL).then((c) => c.put(key, copy)); }
    return r;
  }).catch(() => caches.match(key).then((r) => r || Response.error())));
});
