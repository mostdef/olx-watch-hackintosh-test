import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { openDb, nowIso, PHOTO_DIR } from '../src/db.ts';
import { ingestObservation } from '../src/core/ingest.ts';
import { repairPhotos } from '../src/photos.ts';
import { createApp } from '../src/api.ts';
import { OlxClient } from '../src/olx/client.ts';
import { getMailConfig } from '../src/mail/config.ts';
import { lagSnapshot } from '../src/health.ts';
// @ts-ignore plain .mjs script
import { decide, LIMITS } from '../scripts/watchdog.mjs';

test('/healthz: cheap, structured, reports loop lag, queues, scan and mail status', async () => {
  const db = openDb(':memory:');
  const app = createApp(db, new OlxClient({ minDelayMs: 0 }), getMailConfig({}));
  const t0 = Date.now();
  const res = await app.request('/healthz'); const h = await res.json() as any;
  assert.equal(res.status, 200); assert.ok(Date.now() - t0 < 200);
  assert.equal(h.ok, true); assert.equal(typeof h.uptime_s, 'number'); assert.equal(typeof h.rss_mb, 'number');
  for (const k of ['now_ms', 'p99_ms', 'max_ms']) assert.equal(typeof h.loop[k], 'number', k);
  assert.deepEqual(Object.keys(h.queues).sort(), ['photos', 'repair_running', 'step', 'thumbs', 'vinted_photos']);
  assert.ok('last' in h.scan && 'running_items' in h.scan && 'running_items_vinted' in h.scan); assert.equal(h.mail.configured, false);
  assert.ok(lagSnapshot().p99_ms >= 0);
});

test('repair is incremental and idempotent: second pass checks nothing, never resets healthy offers', async () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO items (name, query, created_at) VALUES ('A','a',?)").run(nowIso());
  const o = (id: string) => ({ id, url: 'u', title: id, description: '', price: 1, currency: 'PLN', negotiable: false, priceLabel: null, location: null, sellerType: null, sellerName: null, photos: [], params: {}, createdAt: null, refreshedAt: null, validTo: null, promoted: false });
  ingestObservation(db, 1, [o('a1'), o('a2')], nowIso(), true);
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
  for (const id of ['a1', 'a2']) { mkdirSync(`${PHOTO_DIR}/${id}`, { recursive: true }); writeFileSync(`${PHOTO_DIR}/${id}/0.jpg`, jpg); db.prepare('UPDATE offers SET photos_local=? WHERE id=?').run(`["${id}/0.jpg"]`, id); }
  const first = await repairPhotos(db, { full: true });
  assert.deepEqual([first.checked, first.offersReset], [2, 0]);
  // age the files so they count as "already verified"
  const old = new Date(Date.now() - 6 * 3600e3); const { utimesSync } = await import('node:fs');
  for (const id of ['a1', 'a2']) utimesSync(`${PHOTO_DIR}/${id}/0.jpg`, old, old);
  const again = await repairPhotos(db);
  assert.deepEqual([again.checked, again.offersReset], [0, 0]);
  assert.equal((db.prepare("SELECT COUNT(*) c FROM offers WHERE photos_local='[]'").get() as any).c, 0);
  // a bad file written later IS caught by the incremental pass
  writeFileSync(`${PHOTO_DIR}/a2/0.jpg`, '<html>nope</html>'); 
  const third = await repairPhotos(db);
  assert.deepEqual([third.checked, third.offersReset], [1, 1]);
});

test('repair yields to the event loop (does not block timers while checking many files)', async () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO items (name, query, created_at) VALUES ('A','a',?)").run(nowIso());
  const ins = db.prepare("INSERT INTO offers (id,url,title,price,first_seen,last_seen,photos_local) VALUES (?,?,?,?,?,?,?)");
  mkdirSync(`${PHOTO_DIR}/bulk`, { recursive: true });
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]); writeFileSync(`${PHOTO_DIR}/bulk/0.jpg`, jpg);
  for (let i = 0; i < 3000; i++) ins.run('b' + i, 'u', 't', 1, nowIso(), nowIso(), '["bulk/0.jpg"]');
  let ticks = 0; const iv = setInterval(() => ticks++, 1);
  await repairPhotos(db, { full: true }); clearInterval(iv);
  assert.ok(ticks > 3, `timers ran during repair (${ticks})`);
});

test('watchdog: 3 consecutive bad probes (down or lag > 5 s) trigger one kickstart, with cooldown; recovery resets', () => {
  const ok = { ok: true, lagMs: 3 }, down = { ok: false, lagMs: 0, reason: 'x' }, laggy = { ok: true, lagMs: LIMITS.lagMs + 1 };
  let s: any = {}; const step = (p: any, t: number) => { const r = decide(s, p, t); s = r.state; return r.action; };
  assert.equal(step(ok, 1), 'ok');
  assert.equal(step(down, 2), 'strike'); assert.equal(step(laggy, 3), 'strike'); assert.equal(step(down, 4), 'kickstart');
  assert.equal(step(down, 5), 'strike'); assert.equal(step(down, 6), 'strike');
  assert.equal(step(down, 7), 'strike', 'cooldown suppresses an immediate second kick');
  assert.equal(step(down, 4 + LIMITS.cooldownMs + 1), 'kickstart');
  assert.equal(step(down, 10_000_000), 'strike'); assert.equal(step(ok, 10_000_001), 'recovered'); assert.equal(s.bad, 0);
  assert.equal(step(down, 10_000_002), 'strike'); assert.equal(step(ok, 10_000_003), 'recovered'); // flapping never reaches 3 in a row
});
