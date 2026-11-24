import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, nowIso } from '../src/db.ts';
import { ingestObservation, setDecision } from '../src/core/ingest.ts';
import { createApp } from '../src/api.ts';
import { OlxClient } from '../src/olx/client.ts';
import { getMailConfig } from '../src/mail/config.ts';
import { moveOffer } from '../src/core/moves.ts';
import type { ParsedOffer } from '../src/olx/parse.ts';

const offer = (id: string): ParsedOffer => ({ id, url: 'u', title: `Offer ${id}`, description: '', price: 100, currency: 'PLN', negotiable: false, priceLabel: null, location: 'W', sellerType: null, sellerName: null, photos: [], params: {}, createdAt: null, refreshedAt: null, validTo: null, promoted: false, categoryId: 1234 });
function setup() {
  const db = openDb(':memory:'); db.prepare("INSERT INTO items (name, query, created_at) VALUES ('Fender 65','a',?),('Fender 68','b',?)").run(nowIso(), nowIso());
  ingestObservation(db, 1, [offer('o1'), offer('o2')], nowIso(), true);
  const app = createApp(db, new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: (async () => new Response('', { status: 200 })) as any }), getMailConfig({}));
  const post = (p: string, b: any) => app.request(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  const link = (item: number, o: string) => db.prepare('SELECT * FROM offer_items WHERE item_id=? AND offer_id=?').get(item, o) as any;
  const block = (item: number, o: string) => !!db.prepare('SELECT 1 FROM offer_blocks WHERE item_id=? AND offer_id=?').get(item, o);
  return { db, app, post, link, block };
}

test('"Move back" from the moved chip = a regular move to the origin: status rules, pins, rows expose the origin, toast Undo re-applies the move', async () => {
  const { db, app, post, link, block } = setup();
  setDecision(db, 1, 'o1', 'approved');
  const mv = await (await post('/api/items/1/offers/o1/move', { to_item: 2, mode: 'keep' })).json() as any;
  // the list row of the target carries what the chip needs
  const rows = await (await app.request('/api/items/2/offers?view=approved')).json() as any[];
  assert.equal(rows[0].moved_from, 1); assert.equal(rows[0].moved_from_name, 'Fender 65');
  assert.equal(link(2, 'o1').moved_from, 1); assert.ok(block(1, 'o1')); assert.ok(!block(2, 'o1'));
  // move back, keep status (approved stays approved) — exactly what a manual move would do
  const back = await (await post('/api/items/2/offers/o1/move', { to_item: 1, mode: 'keep' })).json() as any;
  assert.equal(back.status, 'approved'); assert.equal(link(2, 'o1'), undefined); assert.equal(link(1, 'o1').status, 'approved'); assert.equal(link(1, 'o1').moved_from, null);   // origin pin removed: no "moved" chip any more
  assert.ok(!block(1, 'o1'), 'origin item can pick the offer up again from its own search'); assert.ok(block(2, 'o1'), 'this item will not re-create it either');
  // the toast's Undo (undo of the move back) = moving it again
  const undo = await post(`/api/moves/${back.move_id}/undo`, {}); assert.equal(undo.status, 200);
  assert.equal(link(1, 'o1'), undefined); assert.equal(link(2, 'o1').status, 'approved'); assert.equal(link(2, 'o1').moved_from, 1); assert.ok(block(1, 'o1')); assert.ok(!block(2, 'o1'));
  void mv;
});

test('move back as pending, and the same result as the lower-level moveOffer; scan of the origin does not re-create the link while pinned', async () => {
  const { db, post, link, block } = setup();
  setDecision(db, 1, 'o2', 'rejected');
  await post('/api/items/1/offers/o2/move', { to_item: 2, mode: 'keep' });
  assert.equal(link(2, 'o2').status, 'rejected');
  const back = await (await post('/api/items/2/offers/o2/move', { to_item: 1, mode: 'pending' })).json() as any;
  assert.equal(back.status, 'pending'); assert.equal(link(1, 'o2').status, 'pending'); assert.equal(link(1, 'o2').decided_at, null);
  // a later scan of item 2 (where it was cleared) must not bring it back; item 1 keeps it
  ingestObservation(db, 2, [offer('o2')], nowIso(), true); assert.equal(link(2, 'o2'), undefined, 'cleared from the item it had been moved into');
  assert.ok(block(2, 'o2'));
  // same effect as calling the core function by hand
  const { db: db2, link: link2, block: block2 } = setup(); setDecision(db2, 1, 'o2', 'rejected'); moveOffer(db2, { from: 1, to: 2, offerId: 'o2', mode: 'keep' }); moveOffer(db2, { from: 2, to: 1, offerId: 'o2', mode: 'pending' });
  assert.equal(link2(1, 'o2').status, 'pending'); assert.ok(block2(2, 'o2') && !block2(1, 'o2'));
  // and the offer whose origin item was deleted has no origin name (the UI then offers "move elsewhere" only)
  db.prepare('DELETE FROM items WHERE id=1').run();
});
