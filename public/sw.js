/* olx·watch service worker. __VERSION__ is replaced by the server with a hash of ALL shipped UI files, so HTML, JS and CSS always
   come from ONE consistent snapshot: the shell is precached atomically per version and served cache-first (instant), a new
   version installs in the background and the page reloads onto it once. Stale-forever and mixed-version bugs are impossible by construction. */
const VERSION = '__VERSION__';
const SHELL = `olxw-shell-${VERSION}`, API = `olxw-api-${VERSION}`, IMG = 'olxw-img-v1';
const SHELL_FILES = ['/', '/app.js', '/queue.js', '/gesture.js', '/suggest.js', '/sorts.js', '/reorder.js', '/drag.js', '/wizard.js', '/chart.js', '/deck.js', '/diag.html', '/style.css', '/manifest.webmanifest', '/offline.html', '/icons/icon-192.png', '/icons/apple-touch-icon.png'];
const IMG_MAX = 150, API_MAX = 40;
// read-only GETs that may be answered stale-while-revalidate (instant); everything else goes to the network (cache only as an offline fallback)
// counts must never be stale: only the heavy overview and status are SWR (the app follows up with a live read); inbox/badge/items-lite go to the network first
const API_SWR = /^\/api\/(overview|status)(\?|$)/;
const API_FALLBACK = /^\/api\/(overview|status|items(\/\d+)?(\/offers)?|offers\/[^/]+|categories|badge|inbox|items-lite|archive(\/status)?)(\?|$)/;
// load telemetry: what this worker did for each request (source + time), read by the page for its timing beacon. BOOT tells whether the worker itself was cold-started.
const BOOT = Date.now(), LOG = [];
const respond = (e, kind, run) => {
  const t0 = Date.now(), ent = [t0, new URL(e.request.url).pathname.slice(0, 60), kind, '?', -1, 0]; if (LOG.length >= 90) LOG.shift(); LOG.push(ent);
  e.respondWith(run(ent).then((res) => { ent[4] = Date.now() - t0; ent[5] = res.status; return res; }, (err) => { ent[4] = Date.now() - t0; ent[5] = -1; throw err; }));
};
self.addEventListener('message', (e) => { if (e.data?.type === 'rum' && e.ports?.[0]) e.ports[0].postMessage({ boot: BOOT, ver: VERSION, log: LOG.slice(-70) }); });
const NEVER = /^\/api\/(digest|new|push|mail|diag|export|backup)/;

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
const tell = async (msg) => { for (const c of await self.clients.matchAll({ type: 'window' })) c.postMessage(msg); };

/** Shell: exactly the cached snapshot of this version; network only if a file is missing from it. */
async function shell(req, ent = []) {
  const c = await caches.open(SHELL);
  const hit = await c.match(req, { ignoreSearch: true });
  if (hit) { ent[3] = 'cache'; return hit; }
  ent[3] = 'net'; return fetch(req);
}
/** Instant from cache, refreshed in the background; the page is told so it can re-render quietly. First visit: network. */
async function swr(req, ent = []) {
  const c = await caches.open(API); const hit = await c.match(req); ent[3] = hit ? 'stale' : 'net';
  const refresh = fetch(req).then(async (res) => { if (res.ok) { const prev = hit ? await hit.clone().text() : null; await c.put(req, res.clone()); trim(API, API_MAX); if (hit && prev !== (await res.clone().text())) tell({ type: 'refreshed', url: new URL(req.url).pathname + new URL(req.url).search }); } return res; });
  if (hit) { refresh.catch(() => {}); tell({ type: 'refreshing', url: new URL(req.url).pathname }); return hit; }
  return refresh;
}
async function networkWithFallback(req, ent = [], ms = 10000) {
  const c = await caches.open(API);
  try { ent[3] = 'net'; const res = await Promise.race([fetch(req), timeout(ms)]); if (res.ok) { c.put(req, res.clone()).then(() => trim(API, API_MAX)).catch(() => {}); } return res; }
  catch (e) { const hit = await c.match(req); if (hit) { ent[3] = 'fallback'; return hit; } throw e; }
}

self.addEventListener('fetch', (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (NEVER.test(url.pathname) || url.pathname === '/sw.js' || url.pathname === '/diag.html') return;   // the network test must always measure the network
  if (req.mode === 'navigate') {
    // the app shell is the cached snapshot (instant, consistent); if it is missing/broken fall back to the network, then the offline page
    // (only the app itself is the shell: any other page, e.g. /offline.html, is looked up by its own path)
    respond(e, 'nav', async (ent) => { try { const c = await caches.open(SHELL); const hit = await c.match(url.pathname === '/' || url.pathname === '/index.html' ? '/' : req, { ignoreSearch: true }); if (hit) { ent[3] = 'cache'; return hit; } ent[3] = 'net'; return await Promise.race([fetch(req), timeout(8000)]); } catch { ent[3] = 'offline'; return (await caches.match('/offline.html')) || new Response('offline', { status: 503 }); } });
    return;
  }
  if (url.pathname.startsWith('/api/')) {
    if (!API_FALLBACK.test(url.pathname + url.search)) return;
    const fresh = req.cache === 'no-cache' || req.cache === 'reload'; // pull-to-refresh / explicit refresh must see current data
    respond(e, 'api', (ent) => (API_SWR.test(url.pathname + url.search) && !fresh ? swr(req, ent) : networkWithFallback(req, ent)).catch(() => { ent[3] = 'net2'; return fetch(req); }));
    return;
  }
  if (url.pathname.startsWith('/thumbs/')) {                      // immutable: cache-first, bounded
    respond(e, 'img', (ent) => (async () => { const c = await caches.open(IMG); const hit = await c.match(req); if (hit) { ent[3] = 'cache'; return hit; }
      ent[3] = 'net'; const res = await fetch(req); if (res.ok) { c.put(req, res.clone()).then(() => trim(IMG, IMG_MAX)).catch(() => {}); } return res; })().catch(() => fetch(req)));
    return;
  }
  if (/\.(js|css|webmanifest|png|svg|html)$/.test(url.pathname)) respond(e, 'shell', (ent) => shell(req, ent).catch(() => fetch(req)));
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
