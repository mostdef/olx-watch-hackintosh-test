import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { createApp } from '../src/api.ts';
import { OlxClient } from '../src/olx/client.ts';
import { getMailConfig } from '../src/mail/config.ts';
import { classifyAddr, parseStatus, summarize, originOf, clientIp, COLD_IDLE_MS } from '../src/timing.ts';
import { diagEnabled, DIAG_UNTIL } from '../src/diaglite.ts';

process.env.OLX_WATCH_NO_TAILSCALE = '1';   // unit tests never call the tailscale CLI
const mk = () => { const db = openDb(':memory:'); return { db, app: createApp(db, new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: (async () => new Response('', { status: 200 })) as any }), getMailConfig({})) }; };
const post = (app: any, b: any, headers: Record<string, string> = {}) => app.request('/api/timing', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof b === 'string' ? b : JSON.stringify(b) });
const beacon = (over: any = {}) => ({ v: 1, kind: 'load', id: 'abc12345', idle: 600_000, sw0: true, standalone: true, route: 'inbox', net: 'mobile', net_age: 5, m: { fcp: 180, app: 220, api: 900, content: 950, photo: 1400 }, nav: { ttfb: 12, h: 'h2' }, res: [['/app.js', 'script', 20, 0, 0, 0, 1, 5, 2, 8, 0, 15000, 'h2', 21, '']], ...over });

test('timing beacon: stored with extracted columns, bounded payload, bad input refused', async () => {
  const { app, db } = mk();
  assert.equal((await post(app, beacon(), { 'x-forwarded-for': '100.96.207.87', 'x-forwarded-proto': 'https' })).status, 200);
  assert.equal((await post(app, 'nope')).status, 400); assert.equal((await post(app, [1])).status, 400); assert.equal((await post(app, { pad: 'x'.repeat(41000) })).status, 413);
  const r = db.prepare('SELECT * FROM client_timing').all() as any[]; assert.equal(r.length, 1);
  assert.deepEqual([r[0].kind, r[0].origin, r[0].network, r[0].idle_ms, r[0].sw, r[0].route, r[0].ttfb_ms, r[0].content_ms, r[0].photo_ms, r[0].ip], ['load', 'serve', 'mobile', 600000, 1, 'inbox', 12, 950, 1400, '100.96.207.87']);
  assert.equal(JSON.parse(r[0].payload).res[0][0], '/app.js');
  await post(app, beacon({ kind: 'evil', net: 'x', net_age: 5 })); await post(app, beacon({ net: 'wifi', net_age: 9999 }));
  const rows = await (await app.request('/api/timing/recent?n=5&full')).json() as any[]; assert.equal(rows.length, 3); assert.equal(rows[1].kind, 'load'); assert.equal(rows[1].network, 'unknown'); assert.equal(rows[0].network, 'unknown', 'stale label ignored'); assert.ok(rows[0].payload.m);
});
test('timing table is bounded', async () => {
  const { app, db } = mk(); for (let i = 0; i < 860; i++) await post(app, beacon({ idle: i }));
  const n = (db.prepare('SELECT COUNT(*) c FROM client_timing').get() as any).c; assert.ok(n <= 850 && n >= 800, String(n));
});
test('summary: groups by front door x path x cold/warm, counts loads that never finished', async () => {
  const row = (o: any) => ({ kind: 'load', origin: 'serve', network: 'unknown', path: 'wan6', idle_ms: 600_000, sw: 1, ttfb_ms: 10, fcp_ms: 100, app_ms: 200, api_ms: 300, content_ms: 400, photo_ms: 500, at: '2026-11-24T08:00:00.000Z', route: 'dash', ...o });
  const s = summarize([row({ content_ms: 7000 }), row({ content_ms: 3000 }), row({ kind: 'stuck', app_ms: null, content_ms: null }), row({ idle_ms: 20_000, content_ms: 250 }), row({ path: 'lan4', content_ms: 200 }), row({ path: 'unknown', network: 'wifi', origin: 'ip', sw: 0 }), row({ idle_ms: null })]);
  const g = Object.fromEntries(s.groups.map((x) => [x.key, x]));
  assert.equal(g['serve | away, direct | cold | sw yes'].n, 4); assert.equal(g['serve | away, direct | cold | sw yes'].stuck, 1); assert.equal(g['serve | away, direct | cold | sw yes'].content!.max, 7000);
  assert.equal(g['serve | away, direct | warm | sw yes'].content!.p50, 250); assert.ok(g['serve | home LAN | cold | sw yes']); assert.ok(g['ip | wifi (label) | cold | sw no']);
  assert.equal(s.cold_idle_ms, COLD_IDLE_MS); assert.equal(s.recent.length, 7);
});
test('path classes from tailscale status; front door detection; client address', () => {
  assert.deepEqual(classifyAddr('192.168.1.20:41641'), { cls: 'lan', v: 4 }); assert.deepEqual(classifyAddr('[2a00:f41:1903::1]:41641'), { cls: 'wan', v: 6 }); assert.deepEqual(classifyAddr('[fe80::1]:1'), { cls: 'lan', v: 6 });
  assert.deepEqual(classifyAddr('83.1.2.3:555'), { cls: 'wan', v: 4 }); assert.deepEqual(classifyAddr(''), { cls: 'relay' });
  const now = Date.parse('2026-11-24T09:00:10+01:00');
  const m = parseStatus(JSON.stringify({ Self: { TailscaleIPs: ['100.81.135.36'] }, Peer: { k: { TailscaleIPs: ['100.96.207.87'], CurAddr: '', Relay: 'fra', LastHandshake: '2026-11-24T09:00:00+01:00', Active: true }, z: { TailscaleIPs: ['100.1.1.1'], CurAddr: '10.0.0.2:1', LastHandshake: '0001-01-01T00:00:00Z' } } }), now);
  assert.deepEqual(m.get('100.96.207.87'), { cls: 'relay', relay: 'fra', hs_age_ms: 10000, active: true }); assert.equal(m.get('100.81.135.36')!.cls, 'self'); assert.equal(m.get('100.1.1.1')!.hs_age_ms, null);
  const h = (o: Record<string, string>) => (n: string) => o[n];
  assert.equal(originOf(h({ 'x-olxw-listener': 'ip' })), 'ip'); assert.equal(originOf(h({ 'tailscale-user-login': 'a@b' })), 'serve'); assert.equal(originOf(h({})), 'direct');
  assert.equal(clientIp(h({ 'x-forwarded-for': '100.96.207.87, 127.0.0.1' }), '127.0.0.1'), '100.96.207.87'); assert.equal(clientIp(h({}), '::ffff:127.0.0.1'), '127.0.0.1');
});
test('diagnosis listener: self-disabling after DIAG_UNTIL, explicit on/off wins', () => {
  assert.equal(diagEnabled({}, new Date('2026-11-24T10:00:00Z')), true); assert.equal(diagEnabled({}, new Date(DIAG_UNTIL + 'T00:00:01Z')), false);
  assert.equal(diagEnabled({ OLX_WATCH_DIAG_LISTENER: '1' }, new Date('2030-01-01')), true); assert.equal(diagEnabled({ OLX_WATCH_DIAG_LISTENER: '0' }, new Date('2026-11-24')), false); assert.equal(diagEnabled({ OLX_WATCH_NO_DIAG_LISTENER: '1' }, new Date('2026-11-24')), false);
  const src = readFileSync('src/diaglite.ts', 'utf8'); assert.ok(!/0\.0\.0\.0['"]/.test(src) && /srv\.listen\(port, bind/.test(src), 'bound to the tailnet address only');
});
test('service worker: network test page is never served from the worker; only the app itself gets the shell', () => {
  const sw = readFileSync('public/sw.js', 'utf8');
  assert.ok(sw.includes("url.pathname === '/diag.html') return"), 'diag bypasses the worker');
  assert.ok(!/const hit = await c\.match\('\/'\); if \(hit\) return hit/.test(sw), 'navigations to other pages must not get the app shell');
  assert.ok(sw.includes("type === 'rum'") && sw.includes('BOOT'), 'worker reports what it did for the timing beacon');
});
