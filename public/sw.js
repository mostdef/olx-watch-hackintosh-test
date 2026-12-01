/* OLX Sonar service worker. __VERSION__ is replaced by the server with a hash of ALL shipped UI files, so HTML, JS and CSS always
   come from ONE consistent snapshot: the shell is precached atomically per version and served cache-first (instant), a new
   version installs in the background and the page reloads onto it once. Stale-forever and mixed-version bugs are impossible by construction. */
const VERSION = '__VERSION__';
const SHELL = `olxw-shell-${VERSION}`, IMG = 'olxw-img-v1';
// CORE must be complete or the new version is not installed at all (the old worker and its complete snapshot stay in charge and the install is
// retried later). A half-filled snapshot would make every open fetch the missing files over the network: slow or endless on a bad mobile link.
const CORE = ['/', '/app.js', '/queue.js', '/writes.js', '/gesture.js', '/photos.js', '/suggest.js', '/sorts.js', '/scanlog.js', '/sheetdrag.js', '/reorder.js', '/drag.js', '/wizard.js', '/chart.js', '/deck.js', '/icons.js', '/style.css'];
const EXTRA = ['/manifest.webmanifest', '/offline.html', '/icons/icon-192.png', '/icons/apple-touch-icon.png'];   // nice to have: best effort
const IMG_MAX = 600;
// load telemetry: what this worker did for each request (source + time), read by the page for its timing beacon. BOOT tells whether the worker itself was cold-started.
const BOOT = Date.now(), LOG = [];
const respond = (e, kind, run) => {
  const t0 = Date.now(), ent = [t0, new URL(e.request.url).pathname.slice(0, 60), kind, '?', -1, 0]; if (LOG.length >= 90) LOG.shift(); LOG.push(ent);
  e.respondWith(run(ent).then((res) => { ent[4] = Date.now() - t0; ent[5] = res.status; return res; }, (err) => { ent[4] = Date.now() - t0; ent[5] = -1; throw err; }));
};
self.addEventListener('message', (e) => { if (e.data?.type === 'rum' && e.ports?.[0]) e.ports[0].postMessage({ boot: BOOT, ver: VERSION, log: LOG.slice(-70) }); });

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const existed = await caches.has(SHELL), c = await caches.open(SHELL), get = (u) => c.add(new Request(u, { cache: 'reload' }));
    try { await Promise.all(CORE.map(get)); }
    catch (err) { if (!existed) await caches.delete(SHELL); throw err; }   // all or nothing
    await Promise.all(EXTRA.map((u) => get(u).catch(() => {})));
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if ((k.startsWith('olxw-shell-') && k !== SHELL) || k.startsWith('olxw-api-')) await caches.delete(k);   // (olxw-api-*: data caches of older versions)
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
// This worker's scope is the whole origin, and the origin is shared: other apps are published next to this one under their own paths
// (tailscale serve --set-path, e.g. /exp-a). Only the app's own paths are ever handled; everything else goes to the network as if no
// worker were installed (no cache, no offline page). A new top-level path of the app must be added here (test/sw.test.ts checks the files).
const OWN = new Set(['/', '/index.html', ...CORE, ...EXTRA]);
const ours = (path) => OWN.has(path) || path.startsWith('/api/') || path.startsWith('/thumbs/') || path.startsWith('/icons/');

self.addEventListener('fetch', (e) => {
  const req = e.request, url = new URL(req.url);
  if (url.origin !== location.origin || !ours(url.pathname)) return;   // first: not this app's business
  if (req.method !== 'GET') return;
  if (url.pathname === '/sw.js' || url.pathname === '/diag.html') return;   // the network test must always measure the network
  if (req.mode === 'navigate') {
    // the app shell is the cached snapshot (instant, consistent); if it is missing/broken fall back to the network, then the offline page
    // (only the app itself is the shell: any other page, e.g. /offline.html, is looked up by its own path)
    respond(e, 'nav', async (ent) => { try { const c = await caches.open(SHELL); const hit = await c.match(url.pathname === '/' || url.pathname === '/index.html' ? '/' : req, { ignoreSearch: true }); if (hit) { ent[3] = 'cache'; return hit; } ent[3] = 'net'; return await Promise.race([fetch(req), timeout(8000)]); } catch { ent[3] = 'offline'; return (await caches.match('/offline.html')) || new Response('offline', { status: 503 }); } });
    return;
  }
  if (url.pathname.startsWith('/api/')) return;   // data never goes through the worker: the page keeps its own last-known data and talks to the network directly (no extra hop, no hidden stale answers)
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
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: 'OLX Sonar', body: e.data ? e.data.text() : '' }; }
  e.waitUntil((async () => {
    const n = Number.isFinite(d.count) ? d.count : null;
    try { if (n != null) { if (n > 0 && self.navigator.setAppBadge) await self.navigator.setAppBadge(n); else if (self.navigator.clearAppBadge) await self.navigator.clearAppBadge(); } } catch {}
    await self.registration.showNotification(d.title || 'OLX Sonar', { body: d.body || '', tag: d.tag || 'olxw', renotify: !!d.tag, icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', data: { url: d.url || '/#/inbox' } });
  })());
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const target = new URL(e.notification.data?.url || '/#/inbox', location.origin).href;
  e.waitUntil((async () => {
    const all = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).filter((c) => ours(new URL(c.url).pathname));   // never take over another app's tab
    for (const c of all) { if ('focus' in c) { await c.focus(); if ('navigate' in c) { try { await c.navigate(target); } catch { c.postMessage({ type: 'goto', url: target }); } } else c.postMessage({ type: 'goto', url: target }); return; } }
    await self.clients.openWindow(target);
  })());
});
self.addEventListener('pushsubscriptionchange', (e) => {
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then((cs) => cs.forEach((c) => c.postMessage({ type: 'resubscribe' }))));
});
