import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, nowIso, tx } from '../src/db.ts';
import { ingestObservation, setDecision } from '../src/core/ingest.ts';
import { parseListingPage } from '../src/olx/parse.ts';
import { createApp } from '../src/api.ts';
import { OlxClient } from '../src/olx/client.ts';
import { getMailConfig } from '../src/mail/config.ts';
import type { ParsedOffer } from '../src/olx/parse.ts';
// @ts-ignore plain browser module
import { suggestListName, categoryOf } from '../public/suggest.js';

const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}.html`, import.meta.url), 'utf8');
const offer = (id: string, extra: Partial<ParsedOffer> = {}): ParsedOffer => ({ id, url: 'u', title: `Offer ${id}`, description: '', price: 100, currency: 'PLN', negotiable: false, priceLabel: null, location: 'W', sellerType: null, sellerName: null, photos: [], params: {}, createdAt: null, refreshedAt: null, validTo: null, promoted: false, categoryId: 1234, ...extra });
function setup() {
  const db = openDb(':memory:'); db.prepare("INSERT INTO items (name, query, created_at) VALUES ('Xbox Series X','xbox',?)").run(nowIso());
  ingestObservation(db, 1, [offer('p5', { title: 'Konsola Ps5 z napędem 825gb + gwarancja Stan Idealny' }), offer('x1')], nowIso(), true);
  const app = createApp(db, new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: (async () => new Response(fx('xr600r_p1'), { status: 200 })) as any }), getMailConfig({}));
  const post = (path: string, body: any) => app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { db, app, post };
}
const count = (db: any, sql: string, ...a: any[]) => (db.prepare(sql).get(...a) as any).c as number;

test('name suggestion: first 2-4 meaningful words, stops at connectors / specs / years, drops filler', () => {
  assert.equal(suggestListName('Konsola Ps5 z napędem 825gb + gwarancja Stan Idealny'), 'Konsola Ps5');
  assert.equal(suggestListName('Honda CB 500 X 2019 kat. A2'), 'Honda CB 500 X');
  assert.equal(suggestListName('Apple iPhone 13 Pro 128GB'), 'Apple iPhone 13 Pro');
  assert.equal(suggestListName('SPRZEDAM okazja Gitara elektryczna Fender Stratocaster, stan bdb'), 'Gitara elektryczna Fender Stratocaster');
  assert.equal(suggestListName('Nowy Rolex Explorer II 226570 - komplet'), 'Rolex Explorer II 226570');
  assert.equal(suggestListName('!!! (PILNIE) Xbox Series S 512GB'), 'Xbox Series S');
  assert.equal(suggestListName('Lego Technic 42115 Lamborghini'), 'Lego Technic 42115 Lamborghini');
  assert.equal(suggestListName('Ps5'), 'Ps5'); assert.equal(suggestListName(''), ''); assert.equal(suggestListName(null), '');
  assert.ok(suggestListName('a '.repeat(30)).split(' ').length <= 4);
});

test('category prefill: OLX category id is captured from the listing, stored, returned in lists, and resolved to a path/label', async () => {
  const p = parseListingPage(fx('nx650_moto')); assert.ok(p.offers.every((o) => Number.isInteger(o.categoryId)));
  const { db, app } = setup(); assert.equal((db.prepare("SELECT category_id c FROM offers WHERE id='p5'").get() as any).c, 1234);
  ingestObservation(db, 1, [offer('p5', { categoryId: null })], nowIso(), true); assert.equal((db.prepare("SELECT category_id c FROM offers WHERE id='p5'").get() as any).c, 1234, 'a missing id never wipes a known one');
  const tree = [{ id: 5, name: 'Elektronika', parentId: 0, path: 'elektronika' }, { id: 1234, name: 'Gry i konsole', parentId: 5, path: 'elektronika/gry-konsole' }];
  assert.deepEqual(categoryOf(tree, 1234), { id: 1234, path: 'elektronika/gry-konsole', label: 'Elektronika › Gry i konsole' }); assert.equal(categoryOf(tree, 999), null); assert.equal(categoryOf(tree, null), null);
  const l = (await (await app.request('/api/items/1/offers?view=pending')).json()) as any[]; assert.equal(l.find((o) => o.id === 'p5').category_id, 1234);
});

test('transactions are re-entrant: nested failure rolls back everything, nested success commits together', () => {
  const { db } = setup(); const n = () => count(db, 'SELECT COUNT(*) c FROM items');
  assert.throws(() => tx(db, () => { db.prepare("INSERT INTO items (name, query, created_at) VALUES ('A','a',?)").run(nowIso()); tx(db, () => { db.prepare("INSERT INTO items (name, query, created_at) VALUES ('B','b',?)").run(nowIso()); }); throw new Error('boom'); }), /boom/);
  assert.equal(n(), 1);
  tx(db, () => { db.prepare("INSERT INTO items (name, query, created_at) VALUES ('C','c',?)").run(nowIso()); try { tx(db, () => { db.prepare("INSERT INTO items (name, query, created_at) VALUES ('D','d',?)").run(nowIso()); throw new Error('inner'); }); } catch { /* inner rolled back only */ } });
  assert.deepEqual((db.prepare('SELECT name FROM items ORDER BY id').all() as any[]).map((r) => r.name), ['Xbox Series X', 'C']);
});

test('create list + move: one call creates the item, moves the offer (status kept or pending), queues the opening snapshot; undo reverts only the move', async () => {
  const { db, app, post } = setup(); setDecision(db, 1, 'p5', 'approved');
  const r = await post('/api/items/1/offers/p5/move-new', { item: { name: 'PlayStation 5', query: 'playstation 5', category_id: null }, mode: 'keep' }); const j = await r.json() as any;
  assert.equal(r.status, 201); assert.equal(j.status, 'approved'); assert.equal(j.item_name, 'PlayStation 5');
  const it = db.prepare('SELECT * FROM items WHERE id=?').get(j.item_id) as any; assert.equal(it.query, 'playstation 5');
  assert.deepEqual([count(db, "SELECT COUNT(*) c FROM offer_items WHERE item_id=1 AND offer_id='p5'"), (db.prepare("SELECT status s FROM offer_items WHERE item_id=? AND offer_id='p5'").get(j.item_id) as any).s], [0, 'approved']);
  assert.equal(count(db, "SELECT COUNT(*) c FROM offer_blocks WHERE item_id=1 AND offer_id='p5'"), 1, 'pinned: the Xbox search will not bring it back');
  await new Promise((res) => setTimeout(res, 400)); assert.ok((db.prepare('SELECT baseline_at b FROM items WHERE id=?').get(j.item_id) as any).b, 'opening-snapshot scan of the new list ran');
  const u = await post(`/api/moves/${j.move_id}/undo`, {}); assert.equal(u.status, 200);
  assert.equal(count(db, "SELECT COUNT(*) c FROM offer_items WHERE item_id=1 AND offer_id='p5'"), 1); assert.equal(count(db, 'SELECT COUNT(*) c FROM items WHERE id=?', j.item_id), 1, 'the new list stays');
  const r2 = await post('/api/items/1/offers/x1/move-new', { item: { name: 'Another', query: 'another' }, mode: 'pending' }); assert.equal(((await r2.json()) as any).status, 'pending');
});

test('create list + move is atomic: validation errors, missing offer, and a failing move leave NO item behind', async () => {
  const { db, app, post } = setup(); const n = () => count(db, 'SELECT COUNT(*) c FROM items');
  assert.equal((await post('/api/items/1/offers/p5/move-new', { item: { name: '', query: 'x' } })).status, 400);
  assert.equal((await post('/api/items/1/offers/p5/move-new', { item: { name: 'Q', query: '  ' } })).status, 400);
  assert.equal((await post('/api/items/1/offers/p5/move-new', { item: { name: 'xbox series x', query: 'dup' } })).status, 409);
  assert.equal((await post('/api/items/1/offers/nope/move-new', { item: { name: 'Ghost', query: 'ghost' } })).status, 404);
  assert.equal((await post('/api/items/1/offers/p5/move-new', { item: { name: 'P', query: 'p', price_min: 500, price_max: 100 } })).status, 400);
  assert.equal(n(), 1);
  db.exec("CREATE TRIGGER fail_move BEFORE INSERT ON offer_moves BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  const r = await post('/api/items/1/offers/p5/move-new', { item: { name: 'Half created', query: 'half' } }); assert.ok(r.status >= 500);
  assert.equal(n(), 1, 'the item insert was rolled back together with the failed move'); assert.equal(count(db, "SELECT COUNT(*) c FROM offer_items WHERE item_id=1 AND offer_id='p5'"), 1); assert.equal(count(db, 'SELECT COUNT(*) c FROM offer_blocks'), 0);
  db.exec('DROP TRIGGER fail_move'); assert.equal((await post('/api/items/1/offers/p5/move-new', { item: { name: 'Half created', query: 'half' } })).status, 201, 'works once the failure is gone');
});
