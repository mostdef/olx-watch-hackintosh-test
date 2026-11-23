/* olx·watch service worker. __VERSION__ is replaced by the server with a hash of the shipped UI files,
   so any deploy changes this file => browsers install the new worker => old caches are dropped on activate. */
const VERSION = '__VERSION__';
const SHELL = `olxw-shell-${VERSION}`, API = `olxw-api-${VERSION}`, IMG = 'olxw-img-v1';
const SHELL_FILES = ['/', '/app.js', '/wizard.js', '/diag.html', '/chart.js', '/style.css', '/manifest.webmanifest', '/offline.html', '/icons/icon-192.png', '/icons/apple-touch-icon.png'];
const IMG_MAX = 150, API_MAX = 40;
// only these GETs may be cached for offline viewing; never digests, push, mail or anything else with secrets
const API_CACHEABLE = /^\/api\/(overview|status|items(\/\d+)?(\/offers)?|offers\/[^/]+|categories|badge)(\?|$)/;
const NEVER = /^\/api\/(digest|new|push|mail|diag)/;

self.addEventListener('install', (e) => {
  e.waitUntil((async () => { const c = await caches.open(SHELL); await Promise.all(SHELL_FILES.map((u) => c.add(new Request(u, { cache: 'reload' })).catch(() => {}))); await self.skipWaiting(); })());
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if ((k.startsWith('olxw-shell-') && k !== SHELL) || (k.startsWith('olxw-api-') && k !== API)) await caches.delete(k);
    await self.clients.claim();
  })());
});

const trim = async (name, max) => { const c = await caches.open(name); const keys = await c.keys(); for (let i = 0; i < keys.length - max; i++) await c.delete(keys[i]); };
const timeout = (ms) => new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms));

async function networkFirst(req, cacheName, { ms = 4000, max } = {}) {
  const c = await caches.open(cacheName);
  try {
    const res = await Promise.race([fetch(req), timeout(ms)]);
    if (res.ok) { c.put(req, res.clone()).then(() => max && trim(cacheName, max)).catch(() => {}); }
    return res;
  } catch (e) {
    const hit = await c.match(req, { ignoreSearch: false });
    if (hit) return hit;
    throw e;
  }
}

self.addEventListener('fetch', (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (NEVER.test(url.pathname)) return; // straight to network, never stored
  if (url.pathname === '/sw.js') return;
  if (req.mode === 'navigate') {
    e.respondWith((async () => { try { return await networkFirst(new Request('/'), SHELL, { ms: 6000 }); } catch { return (await caches.match('/offline.html')) || new Response('offline', { status: 503 }); } })().catch(() => fetch(req)));
    return;
  }
  if (url.pathname.startsWith('/api/')) {
    if (!API_CACHEABLE.test(url.pathname + url.search)) return;
    e.respondWith(networkFirst(req, API, { ms: 8000, max: API_MAX }).catch(() => fetch(req)));
    return;
  }
  if (url.pathname.startsWith('/thumbs/')) {                      // immutable: cache-first, bounded
    e.respondWith((async () => { const c = await caches.open(IMG); const hit = await c.match(req); if (hit) return hit;
      const res = await fetch(req); if (res.ok) { c.put(req, res.clone()).then(() => trim(IMG, IMG_MAX)).catch(() => {}); } return res; })().catch(() => fetch(req)));
    return;
  }
  if (/\.(js|css|webmanifest|png|svg|html)$/.test(url.pathname)) {   // shell assets: network-first => deploys show up immediately
    e.respondWith(networkFirst(req, SHELL, { ms: 4000 }).catch(() => fetch(req)));
  }
});

/* ---- Web Push: iOS requires a visible notification for every push ---- */
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: 'olx·watch', body: e.data ? e.data.text() : '' }; }
  e.waitUntil((async () => {
    const n = Number.isFinite(d.count) ? d.count : null;
    try { if (n != null) { if (n > 0 && self.navigator.setAppBadge) await self.navigator.setAppBadge(n); else if (self.navigator.clearAppBadge) await self.navigator.clearAppBadge(); } } catch {}
    await self.registration.showNotification(d.title || 'olx·watch', { body: d.body || '', tag: d.tag || 'olxw', renotify: !!d.tag, icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', data: { url: d.url || '/#/inbox' } });
  })());
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const target = new URL(e.notification.data?.url || '/#/inbox', location.origin).href;
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) { if ('focus' in c) { await c.focus(); if ('navigate' in c) { try { await c.navigate(target); } catch { c.postMessage({ type: 'goto', url: target }); } } else c.postMessage({ type: 'goto', url: target }); return; } }
    await self.clients.openWindow(target);
  })());
});
self.addEventListener('pushsubscriptionchange', (e) => {
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then((cs) => cs.forEach((c) => c.postMessage({ type: 'resubscribe' }))));
});
