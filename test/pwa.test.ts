import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync, brotliDecompressSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import sharp from 'sharp';
import { openDb, nowIso } from '../src/db.ts';
import { ingestObservation, setDecision, flagOutOfScope } from '../src/core/ingest.ts';
import { pendingCount } from '../src/core/alerts.ts';
import { createApp } from '../src/api.ts';
import { OlxClient } from '../src/olx/client.ts';
import { getMailConfig } from '../src/mail/config.ts';
import { getPushConfig, saveSubscription, removeSubscription, listSubscriptions, validateSubscription, alertPayload, deliver, sendPushAlert, runPushDigestIfDue, sendTestPush, subscriptionCount, type PushDeps, type Sub } from '../src/push/service.ts';
import { sendAlertForItem } from '../src/mail/service.ts';
import type { ParsedOffer } from '../src/olx/parse.ts';

const ENV = { VAPID_PUBLIC_KEY: 'BPublicKeyAAAA', VAPID_PRIVATE_KEY: 'privateKeyBBBB', VAPID_SUBJECT: 'mailto:owner@example.org', BASE_URL: 'https://x.ts.net' };
const cfg = (extra: Record<string, string> = {}) => getPushConfig({ ...ENV, ...extra });
const mkSub = (n: number): Sub => ({ endpoint: `https://web.push.apple.com/Q${n}abc`, keys: { p256dh: 'p'.repeat(87), auth: 'a'.repeat(22) } });
const offer = (id: string, price = 100, title = `Offer ${id}`): ParsedOffer => ({ id, url: 'u', title, description: '', price, currency: 'PLN', negotiable: false, priceLabel: null, location: 'W', sellerType: null, sellerName: null, photos: [], params: {}, createdAt: null, refreshedAt: null, validTo: null, promoted: false });
const at = (d: number, h = 0, m = 0) => new Date(Date.UTC(2026, 10, d, h, m));
function setup() { const db = openDb(':memory:'); db.prepare("INSERT INTO items (name, query, created_at) VALUES ('Alpha','a','x'),('Beta','b','x')").run(); return db; }
const scan = (db: any, item: number, offers: ParsedOffer[], when: Date) => ingestObservation(db, item, offers, when.toISOString(), true);
function recorder(fail?: (sub: Sub) => any) { const calls: { sub: Sub; payload: any }[] = []; const sender = async (sub: Sub, p: string) => { calls.push({ sub, payload: JSON.parse(p) }); const e = fail?.(sub); if (e) throw e; }; return { calls, sender }; }
const apiApp = (db: any, pushCfg = cfg(), sender?: any) => createApp(db, new OlxClient({ minDelayMs: 0 }), getMailConfig({}), { cfg: pushCfg, sender });

/* ---------- PWA assets ---------- */
test('manifest: valid, installable fields, icons resolve with the right sizes', async () => {
  const app = apiApp(setup());
  const res = await app.request('/manifest.webmanifest');
  assert.match(res.headers.get('content-type')!, /manifest\+json/);
  const m = await res.json() as any;
  assert.equal(m.display, 'standalone'); assert.equal(m.start_url, '/'); assert.equal(m.scope, '/');
  assert.ok(m.name && m.short_name); assert.match(m.background_color, /^#/); assert.match(m.theme_color, /^#/);
  const purposes = m.icons.map((i: any) => `${i.sizes}:${i.purpose ?? 'any'}`);
  for (const need of ['192x192:any', '512x512:any', '512x512:maskable']) assert.ok(purposes.includes(need), need);
  for (const ic of m.icons) {
    const r = await app.request(ic.src); assert.equal(r.status, 200, ic.src); assert.equal(r.headers.get('content-type'), 'image/png');
    const meta = await sharp(Buffer.from(await r.arrayBuffer())).metadata(); assert.equal(`${meta.width}x${meta.height}`, ic.sizes, ic.src);
  }
  const apple = await sharp(readFileSync('public/icons/apple-touch-icon.png')).metadata(); assert.equal(apple.width, 180);
});

test('index.html: iOS PWA meta tags, viewport-fit=cover, manifest + touch icon, critical CSS (no blank page without the stylesheet)', async () => {
  const html = await (await apiApp(setup()).request('/')).text();
  for (const needle of ['rel="manifest"', 'rel="apple-touch-icon"', 'apple-mobile-web-app-capable', 'apple-mobile-web-app-status-bar-style', 'viewport-fit=cover', 'name="theme-color"'])
    assert.ok(html.includes(needle), needle);
  assert.match(html, /<style>[\s\S]*background:#070a10[\s\S]*<\/style>/, 'inline critical CSS');
  assert.ok(html.includes('class="boot"') && html.includes("classList.remove('boot')"), 'boot class has an unconditional timeout fallback');
  assert.ok(/id="tab-pending"/.test(html) && /href="#\/settings"/.test(html));
  const css = readFileSync('public/style.css', 'utf8'); assert.ok(css.includes('env(safe-area-inset-bottom)') && css.includes('env(safe-area-inset-top)'));
});

test('service worker: versioned, never cached, kill switch, offline page, tolerant install, no secrets cached', async () => {
  const app = apiApp(setup());
  const sw = await app.request('/sw.js'); const body = await sw.text();
  assert.match(sw.headers.get('cache-control')!, /no-cache/); assert.equal(sw.headers.get('service-worker-allowed'), '/');
  assert.ok(!body.includes('__VERSION__') && /const VERSION = '[0-9a-f]{10}'/.test(body), 'version injected');
  // install is all-or-nothing for the files the app cannot start without (a half-filled snapshot made every open depend on the network), best effort for the rest
  const core = JSON.parse(body.match(/const CORE = (\[[^\]]+\])/)![1].replace(/'/g, '"')) as string[];
  for (const f of core) assert.equal((await app.request(f)).status, 200, `core file ${f} must exist or no new version could ever install`);
  const imports = [...readFileSync('public/app.js', 'utf8').matchAll(/(?:from |import\()'\.\/([\w-]+\.js)'/g)].map((m) => '/' + m[1]);
  for (const f of ['/', '/app.js', '/style.css', ...imports]) assert.ok(core.includes(f), `${f} is needed to start the app and must be in CORE`);
  assert.ok(/await Promise\.all\(CORE\.map\(get\)\)/.test(body) && /if \(!existed\) await caches\.delete\(SHELL\); throw err/.test(body), 'a failed core download fails the install and leaves the old version in charge');
  assert.ok(body.includes("if (url.pathname.startsWith('/api/')) return;"), 'data never goes through the worker (no hidden stale answers)');
  const html = readFileSync('public/index.html', 'utf8'); for (const f of imports.filter((f) => !['/deck.js', '/wizard.js'].includes(f))) assert.ok(html.includes(`rel="modulepreload" href="${f}"`), `${f} preloaded (no import waterfall without the worker)`);
  assert.ok(body.includes('setAppBadge') && body.includes('showNotification') && body.includes('notificationclick'));
  const kill = await (await app.request('/sw.js?kill')).text();
  assert.ok(kill.includes('unregister') && kill.includes('caches.delete') && !kill.includes("addEventListener('fetch'"));
  const off = await (await app.request('/offline.html')).text(); assert.ok(/Can’t reach your Mac/.test(off) && /Tailscale/.test(off) && /Retry/.test(off));
  process.env.SW_KILL = '1'; assert.ok((await (await app.request('/sw.js')).text()).includes('unregister')); delete process.env.SW_KILL;
});

test('static files: gzip/brotli compressed, ETag revalidation returns 304, cache-control no-cache', async () => {
  const app = apiApp(setup());
  const plain = await app.request('/app.js', { headers: { 'accept-encoding': 'identity' } });
  const raw = await plain.text(); assert.equal(plain.headers.get('content-encoding'), null);
  const g = await app.request('/app.js', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(g.headers.get('content-encoding'), 'gzip'); assert.equal(gunzipSync(Buffer.from(await g.arrayBuffer())).toString(), raw);
  const b = await app.request('/app.js', { headers: { 'accept-encoding': 'br, gzip' } });
  assert.equal(b.headers.get('content-encoding'), 'br'); const bb = Buffer.from(await b.arrayBuffer()); assert.ok(bb.length < raw.length / 2); assert.equal(brotliDecompressSync(bb).toString(), raw);
  const etag = g.headers.get('etag')!; assert.ok(etag); assert.match(g.headers.get('cache-control')!, /no-cache/);
  assert.equal((await app.request('/app.js', { headers: { 'if-none-match': etag } })).status, 304);
  assert.equal((await app.request('/../package.json')).status === 200, false, 'no traversal');
});

/* ---------- badge ---------- */
test('badge count = Inbox number: pending only; rejected, approved, out-of-scope excluded; /api/badge matches overview', async () => {
  const db = setup();
  scan(db, 1, [offer('a'), offer('b'), offer('c'), offer('d')], at(1)); scan(db, 2, [offer('x')], at(1));
  assert.equal(pendingCount(db), 5);
  setDecision(db, 1, 'a', 'approved'); setDecision(db, 1, 'b', 'rejected');
  assert.equal(pendingCount(db), 3);
  db.prepare("UPDATE items SET require_terms='zzz' WHERE id=1").run(); // c,d fall out of scope
  flagOutOfScope(db, 1, at(2).toISOString(), (await import('../src/olx/search.ts')).scopeReason);
  assert.equal(pendingCount(db), 1); // only item 2's x
  setDecision(db, 2, 'x', 'approved'); assert.equal(pendingCount(db), 0);
  setDecision(db, 2, 'x', 'pending'); // reversible
  const app = apiApp(db);
  assert.equal((await (await app.request('/api/badge')).json() as any).count, 1);
  assert.equal((await (await app.request('/api/overview')).json() as any).stats.pending, 1);
});

/* ---------- push: subscriptions ---------- */
test('subscriptions: validated (push services only), stored once per endpoint, removable', () => {
  const db = setup();
  assert.throws(() => validateSubscription({ endpoint: 'https://evil.example/x', keys: { p256dh: 'a', auth: 'b' } }), /unsupported/);
  assert.throws(() => validateSubscription({ endpoint: 'http://web.push.apple.com/x', keys: { p256dh: 'a', auth: 'b' } }), /unsupported/);
  assert.throws(() => validateSubscription({ endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: '', auth: 'b' } }), /invalid/);
  assert.throws(() => validateSubscription(null));
  for (const ok of ['https://web.push.apple.com/Q1', 'https://fcm.googleapis.com/fcm/send/abc', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-par02p.notify.windows.com/w/?token=1'])
    validateSubscription({ endpoint: ok, keys: { p256dh: 'a', auth: 'b' } });
  saveSubscription(db, mkSub(1), 'UA'); saveSubscription(db, mkSub(1), 'UA2'); saveSubscription(db, mkSub(2));
  assert.equal(subscriptionCount(db), 2);
  assert.equal(removeSubscription(db, mkSub(1).endpoint), true); assert.equal(removeSubscription(db, 'nope'), false);
  assert.deepEqual(listSubscriptions(db).map((s) => s.endpoint), [mkSub(2).endpoint]);
});

test('subscriptions API: configured -> subscribe/unsubscribe; not configured -> 503 and the rest of the app still works', async () => {
  const db = setup();
  const app = apiApp(db);
  const post = (path: string, body: any) => app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post('/api/push/subscribe', { subscription: { endpoint: 'https://evil.example', keys: { p256dh: 'a', auth: 'b' } } })).status, 400);
  assert.equal((await post('/api/push/subscribe', { subscription: mkSub(1) })).status, 200);
  const st = await (await app.request('/api/push/status')).json() as any;
  assert.deepEqual([st.configured, st.subscriptions, st.public_key], [true, 1, 'BPublicKeyAAAA']); assert.ok(!JSON.stringify(st).includes('privateKeyBBBB'));
  assert.equal((await (await post('/api/push/unsubscribe', { endpoint: mkSub(1).endpoint })).json() as any).ok, true);
  const off = apiApp(db, getPushConfig({}));
  assert.equal(((await (await off.request('/api/push/status')).json()) as any).configured, false);
  assert.equal((await off.request('/api/push/subscribe', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subscription: mkSub(1) }) })).status, 503);
  assert.equal((await off.request('/api/overview')).status, 200); assert.equal((await off.request('/')).status, 200);
});

test('delivery prunes dead subscriptions (404/410), keeps flaky ones, drops after repeated failures', async () => {
  const db = setup(); for (const n of [1, 2, 3, 4]) saveSubscription(db, mkSub(n));
  const r = recorder((s) => (s.endpoint.endsWith('Q2abc') ? Object.assign(new Error('gone'), { statusCode: 410 }) : s.endpoint.endsWith('Q3abc') ? Object.assign(new Error('nf'), { statusCode: 404 }) : s.endpoint.endsWith('Q4abc') ? Object.assign(new Error('boom'), { statusCode: 500 }) : null));
  const out = await deliver(db, { cfg: cfg(), sender: r.sender }, { title: 't', body: 'b', url: '/', count: 1 });
  assert.deepEqual(out, { sent: 1, pruned: 2, failed: 1 });
  assert.deepEqual(listSubscriptions(db).map((s) => s.endpoint.slice(-5)), ['Q1abc', 'Q4abc']);
  for (let i = 0; i < 9; i++) await deliver(db, { cfg: cfg(), sender: r.sender }, { title: 't', body: 'b', url: '/', count: 1 });
  assert.deepEqual(listSubscriptions(db).map((s) => s.endpoint.slice(-5)), ['Q1abc'], 'repeatedly failing subscription removed after 10 failures');
});

/* ---------- push: payload + batching/throttle shared with email ---------- */
test('payload: small, has title/body/url/count/tag; long titles truncated', () => {
  const p = alertPayload({ id: 3, name: 'Honda NX650 Dominator' }, [offer('a', 12500, 'Honda NX650 Dominator 2001 '.repeat(20)), offer('b', 9000), offer('c', 1)], 17);
  assert.deepEqual(Object.keys(p).sort(), ['body', 'count', 'tag', 'title', 'url']);
  assert.equal(p.url, '/#/item/3/pending'); assert.equal(p.count, 17); assert.match(p.title, /3 new offers/); assert.match(p.body, /\+1 more/);
  assert.ok(Buffer.byteLength(JSON.stringify(p)) < 700); assert.ok(p.body.length <= 180);
  assert.match(alertPayload({ id: 1, name: 'X' }, [offer('a')], 1).title, /1 new offer$/);
});

test('push alerts: ONE batched push per item per scan; pending, non-baseline, non-rejected only; count = Inbox number', async () => {
  const db = setup(); saveSubscription(db, mkSub(1)); const r = recorder(); const deps: PushDeps = { cfg: cfg(), sender: r.sender, now: () => at(23, 10) };
  scan(db, 1, [offer('old1'), offer('old2')], at(22, 6));
  assert.equal(await sendPushAlert(db, 1, deps), 'none', 'opening snapshot never notifies');
  scan(db, 1, [offer('old1'), offer('old2'), offer('n1', 300), offer('n2', 400), offer('n3', 500)], at(23, 9));
  setDecision(db, 1, 'n3', 'rejected');
  assert.equal(await sendPushAlert(db, 1, deps), 'sent');
  assert.equal(r.calls.length, 1);
  const p = r.calls[0].payload; assert.match(p.title, /Alpha: 2 new offers/); assert.ok(p.body.includes('Offer n1') && p.body.includes('Offer n2') && !p.body.includes('n3'));
  assert.equal(p.count, pendingCount(db)); assert.equal(p.url, '/#/item/1/pending');
  assert.equal(await sendPushAlert(db, 1, { ...deps, now: () => at(23, 12) }), 'none'); assert.equal(r.calls.length, 1);
});

test('push alerts: same throttle and mute rules as email (and the same planner)', async () => {
  const db = setup(); saveSubscription(db, mkSub(1)); const r = recorder();
  const d = (h: number, mi = 0, extra = {}): PushDeps => ({ cfg: cfg(extra), sender: r.sender, now: () => at(23, h, mi) });
  scan(db, 1, [offer('b')], at(22, 6));
  scan(db, 1, [offer('b'), offer('a1')], at(23, 9)); assert.equal(await sendPushAlert(db, 1, d(9, 1)), 'sent');
  scan(db, 1, [offer('b'), offer('a1'), offer('a2')], at(23, 9, 20)); assert.equal(await sendPushAlert(db, 1, d(9, 21)), 'throttled');
  scan(db, 1, [offer('b'), offer('a1'), offer('a2'), offer('a3')], at(23, 10, 5)); assert.equal(await sendPushAlert(db, 1, d(10, 6)), 'sent');
  assert.ok(r.calls[1].payload.body.includes('Offer a2') && r.calls[1].payload.body.includes('Offer a3') && !r.calls[1].payload.body.includes('a1'));
  // mute + global switch: skipped, cursor advances (no backlog later)
  scan(db, 2, [offer('z0')], at(22, 6)); scan(db, 2, [offer('z0'), offer('z1')], at(23, 11));
  db.prepare('UPDATE items SET muted=1 WHERE id=2').run();
  assert.equal(await sendPushAlert(db, 2, d(11, 5)), 'muted'); db.prepare('UPDATE items SET muted=0 WHERE id=2').run();
  assert.equal(await sendPushAlert(db, 2, d(11, 6)), 'none');
  scan(db, 2, [offer('z0'), offer('z1'), offer('z2')], at(23, 12)); assert.equal(await sendPushAlert(db, 2, d(12, 5, { ALERTS_ENABLED: '0' })), 'disabled');
  assert.equal(r.calls.length, 2);
  // the SAME decision on the email side for identical data
  const { planAlert } = await import('../src/core/alerts.ts');
  assert.equal(planAlert(db, 1, { now: at(23, 10, 7), cursor: at(23, 10, 5).toISOString(), lastAlertAt: at(23, 10, 6).toISOString(), throttleMin: 60, enabled: true, baseUrl: 'x' }).state, 'none');
});

test('push alerts: nothing happens without keys or subscribers; missing subscribers do not backlog', async () => {
  const db = setup(); const r = recorder();
  scan(db, 1, [offer('b')], at(22, 6)); scan(db, 1, [offer('b'), offer('a1')], at(23, 9));
  assert.equal(await sendPushAlert(db, 1, { cfg: getPushConfig({}), sender: r.sender, now: () => at(23, 10) }), 'off');
  assert.equal(await sendPushAlert(db, 1, { cfg: cfg(), sender: r.sender, now: () => at(23, 10) }), 'nosubs');
  saveSubscription(db, mkSub(1)); assert.equal(await sendPushAlert(db, 1, { cfg: cfg(), sender: r.sender, now: () => at(23, 10, 5) }), 'none', 'old offers are not dumped on a new subscriber');
  assert.equal(r.calls.length, 0);
});

test('email still behaves identically after sharing the planner (regression)', async () => {
  const db = setup();
  const sent: any[] = []; const f = (async (_u: string, init: any) => { sent.push(JSON.parse(init.body)); return new Response(JSON.stringify({ id: 'm' + sent.length }), { status: 200 }); }) as any;
  const mcfg = getMailConfig({ RESEND_API_KEY: 're_x12345678901', MAIL_FROM: 'a@b.pl', MAIL_TO: 'c@d.pl', BASE_URL: 'https://x.ts.net' });
  scan(db, 1, [offer('b')], at(22, 6)); scan(db, 1, [offer('b'), offer('a1')], at(23, 9));
  assert.equal(await sendAlertForItem(db, 1, { cfg: mcfg, fetchImpl: f, now: () => at(23, 10) }), 'sent'); assert.equal(sent.length, 1);
  scan(db, 1, [offer('b'), offer('a1'), offer('a2')], at(23, 10, 2));
  assert.equal(await sendAlertForItem(db, 1, { cfg: mcfg, fetchImpl: f, now: () => at(23, 10, 5) }), 'throttled');
});

test('daily digest push: optional, once per day, only when something happened; test push reports count', async () => {
  const db = setup(); saveSubscription(db, mkSub(1)); const r = recorder();
  const d = (when: Date, extra: Record<string, string> = { PUSH_DIGEST: '1' }): PushDeps => ({ cfg: cfg(extra), sender: r.sender, now: () => when });
  scan(db, 1, [offer('b')], at(21, 6)); scan(db, 1, [offer('b'), offer('x1')], at(22, 12));
  assert.equal(await runPushDigestIfDue(db, d(at(23, 7, 0), {})), 'off', 'disabled unless PUSH_DIGEST=1');
  assert.equal(await runPushDigestIfDue(db, d(at(23, 6, 59))), 'not-due');
  assert.equal(await runPushDigestIfDue(db, d(at(23, 7, 0))), 'sent'); assert.equal(await runPushDigestIfDue(db, d(at(23, 9))), 'not-due');
  assert.match(r.calls[0].payload.body, /1 new/); assert.equal(r.calls[0].payload.url, '/#/');
  assert.equal(await runPushDigestIfDue(db, d(at(24, 8))), 'skipped'); assert.equal(r.calls.length, 1);
  const t = await sendTestPush(db, d(at(24, 9))); assert.equal(t.ok, true); assert.equal(r.calls[1].payload.count, pendingCount(db));
  assert.equal((await sendTestPush(db, { cfg: getPushConfig({}) })).ok, false);
});

test('secrets: VAPID private key is never in API responses or logs of config', async () => {
  const db = setup(); saveSubscription(db, mkSub(1));
  const app = apiApp(db); const outs: string[] = [];
  for (const p of ['/api/push/status', '/healthz', '/api/status', '/api/overview']) outs.push(await (await app.request(p)).text());
  assert.ok(!outs.join('').includes('privateKeyBBBB'));
});

test('diag: payload endpoint returns incompressible bytes of the requested size (capped); diag page + offline page need no JS framework', async () => {
  const app = apiApp(setup());
  for (const kb of [5, 50, 200]) { const r = await app.request(`/api/diag/payload?kb=${kb}`); assert.equal((await r.arrayBuffer()).byteLength, kb * 1024); assert.equal(r.headers.get('cache-control'), 'no-store'); }
  assert.equal((await (await app.request('/api/diag/payload?kb=999999')).arrayBuffer()).byteLength, 2048 * 1024);
  const page = await (await app.request('/diag.html')).text(); assert.ok(page.includes('/api/diag/payload?kb=') && page.includes('/api/timing') && page.includes('mobile data') && page.includes('[10,30,60]') && page.includes('length:20') && !/<script[^>]+src=/.test(page));
});

test('index.html is self-sufficient (readable if every other request stalls) and has a patient load fallback (progress at 5 s, Retry from 12 s, never an automatic reload)', async () => {
  const res = await apiApp(setup()).request('/', { headers: { 'accept-encoding': 'br' } });
  const raw = brotliDecompressSync(Buffer.from(await res.arrayBuffer())).toString();
  const wire = Buffer.from(await (await apiApp(setup()).request('/', { headers: { 'accept-encoding': 'br' } })).arrayBuffer()).length;
  assert.ok(raw.length < 14000 && wire < 5200, `index.html raw ${raw.length} B, ${wire} B on the wire (it carries the inline load-telemetry script, which must work even if no other file arrives)`);
  assert.ok(raw.includes('window.__rum') && raw.includes("/api/timing") && raw.includes("send('stuck')"), 'inline load telemetry, incl. the never-finished case');
  assert.ok(raw.includes('window.__olxw') && raw.includes('did not finish loading') && raw.includes('Still loading') && raw.includes('/diag.html') && raw.includes('<noscript>'));
  const loader = raw.slice(raw.indexOf('/* Loader.'), raw.indexOf('</script>')); assert.ok(!/setTimeout\([^)]*location\.replace/.test(loader) && !loader.includes('sessionStorage'), 'the loader never reloads by itself');
});
