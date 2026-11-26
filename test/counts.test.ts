import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, nowIso } from '../src/db.ts';
import { ingestObservation, flagOutOfScope } from '../src/core/ingest.ts';
import { bump } from '../src/core/version.ts';
import { pendingCount, pendingBreakdown } from '../src/core/alerts.ts';
import { createApp } from '../src/api.ts';
import { OlxClient } from '../src/olx/client.ts';
import { getMailConfig } from '../src/mail/config.ts';
import type { ParsedOffer } from '../src/olx/parse.ts';

const offer = (id: string, price = 100, extra: Partial<ParsedOffer> = {}): ParsedOffer => ({ id, url: 'u', title: `Offer ${id}`, description: '', price, currency: 'PLN', negotiable: false, priceLabel: null, location: 'W', sellerType: null, sellerName: null, photos: [], params: {}, createdAt: null, refreshedAt: null, validTo: null, promoted: false, categoryId: 1234, ...extra });
function setup() {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO items (name, query, created_at) VALUES ('A','a',?),('B','b',?)").run(nowIso(), nowIso());
  const app = createApp(db, new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: (async () => new Response('<html></html>', { status: 200 })) as any }), getMailConfig({}));
  const post = (p: string, b: any) => app.request(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  const j = async (p: string) => (await app.request(p, { headers: { 'cache-control': 'no-cache' } })).json() as Promise<any>;
  return { db, app, post, j };
}
const direct = (db: any) => (db.prepare(`SELECT COUNT(*) c FROM offer_items WHERE status='pending' AND out_of_scope=0`).get() as any).c as number;

/** Every number shown anywhere must equal the direct SQL count, after every kind of mutation. */
async function assertAll(label: string, { db, j }: any) {
  const want = direct(db), cc = await j('/api/counts-check');
  assert.equal(cc.consistent, true, `${label}: ${JSON.stringify(cc.parts)}`);
  assert.equal(cc.pending, want, label);
  assert.equal((await j('/api/badge')).count, want, `${label} badge`);
  assert.equal((await j('/api/inbox')).total, want, `${label} inbox`);
  assert.equal((await j('/api/overview?range=30d')).stats.pending, want, `${label} overview tile`);
  assert.equal(pendingCount(db), want, `${label} pendingCount`);
  const lite = await j('/api/items-lite');
  for (const it of lite) {
    const perItem = (db.prepare(`SELECT COUNT(*) c FROM offer_items WHERE item_id=? AND status='pending' AND out_of_scope=0`).get(it.id) as any).c;
    assert.equal(it.pending, perItem, `${label} items-lite ${it.id}`);
    assert.equal((await j(`/api/items/${it.id}`)).counts.pending, perItem, `${label} item KPI/tab ${it.id}`);
    assert.equal(+((await j(`/api/items/${it.id}/offers?view=pending&limit=500`)) as any[]).length, perItem, `${label} Pending tab list ${it.id}`);
  }
}

test('pending counts agree everywhere after approve, reject, reset, move, undo, scope change and a scan', async () => {
  const s = setup(); const { db, post } = s;
  ingestObservation(db, 1, ['1', '2', '3', '4', '5', '6'].map((i) => offer(i, 100 * +i)), nowIso(), true);
  ingestObservation(db, 2, [offer('9')], nowIso(), true);
  await assertAll('initial', s);
  await post('/api/items/1/offers/1/decision', { status: 'approved' }); await assertAll('approve', s);
  await post('/api/items/1/offers/2/decision', { status: 'rejected' }); await assertAll('reject', s);
  await post('/api/items/1/offers/2/decision', { status: 'pending' }); await assertAll('reset to pending', s);
  await post('/api/items/1/decisions', { ids: ['3', '4'], status: 'rejected' }); await assertAll('bulk reject', s);
  const mv = await (await post('/api/items/1/offers/5/move', { to_item: 2, mode: 'pending' })).json() as any; await assertAll('move', s);
  await post(`/api/moves/${mv.move_id}/undo`, {}); await assertAll('undo move', s);
  const out = await post('/api/items/1/offers/6/move-new', { item: { name: 'Fresh', query: 'fresh' }, mode: 'pending' }); assert.equal(out.status, 201); await assertAll('new list + move', s);
  flagOutOfScope(db, 1, nowIso(), (_c: any, o: any) => (o.id === '2' ? 'price' : null)); await assertAll('scope change flags out of scope', s);
  // a later complete scan: 2 vanishes (gone but still pending in scope? it is out of scope), 7 appears
  ingestObservation(db, 1, [offer('1'), offer('7')], '2030-01-01T00:00:00.000Z', true); await assertAll('scan ingest (new + removed)', s);
});

test('the rule: out-of-scope pending offers are not counted, gone pending offers still are, and the breakdown says so', async () => {
  const s = setup(); const { db } = s;
  ingestObservation(db, 1, [offer('1'), offer('2'), offer('3')], '2026-11-01T10:00:00.000Z', true);
  ingestObservation(db, 1, [offer('1'), offer('2')], '2026-11-01T11:00:00.000Z', true); // 3 vanishes -> gone, still pending
  db.prepare("UPDATE offer_items SET out_of_scope=1 WHERE offer_id='1'").run(); bump(); // raw SQL bypasses the app's mutation paths, which bump the data version themselves
  const b = pendingBreakdown(db);
  assert.equal(b.out_of_scope, 1); assert.equal(b.in_scope, 2); assert.equal(b.gone_in_scope, 1);
  assert.equal(pendingCount(db), 2);
  await assertAll('rule', s);
  const ov = await s.j('/api/overview?range=30d'); assert.equal(ov.stats.pending_breakdown.out_of_scope, 1);
});

test('the overview ETag changes when a decision is made (no stale dashboard number)', async () => {
  const s = setup(); ingestObservation(s.db, 1, [offer('1'), offer('2')], nowIso(), true);
  const get = () => s.app.request('/api/overview?range=30d', { headers: { 'accept-encoding': 'gzip' } });
  const a = await get(); const ea = a.headers.get('etag'); assert.ok(ea);
  const same = await s.app.request('/api/overview?range=30d', { headers: { 'accept-encoding': 'gzip', 'if-none-match': ea! } }); assert.equal(same.status, 304);
  await s.post('/api/items/1/offers/1/decision', { status: 'rejected' });
  const b = await get(); assert.notEqual(b.headers.get('etag'), ea); const raw = Buffer.from(await b.arrayBuffer()); const body = JSON.parse((b.headers.get('content-encoding') === 'gzip' ? gunzipSync(raw) : raw).toString());   // (the body is only compressed above a size threshold)
  assert.equal(body.stats.pending, 1);
});
