import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, nowIso } from '../src/db.ts';
import { ingestObservation, setDecision } from '../src/core/ingest.ts';
import { moveOffer, undoMove, moveTargets } from '../src/core/moves.ts';
import { itemSeries } from '../src/core/stats.ts';
import { pendingCount, planAlert } from '../src/core/alerts.ts';
import { buildDigest } from '../src/core/digest.ts';
import { createApp } from '../src/api.ts';
import { OlxClient } from '../src/olx/client.ts';
import { getMailConfig } from '../src/mail/config.ts';
import type { ParsedOffer } from '../src/olx/parse.ts';

const offer = (id: string, price = 100, extra: Partial<ParsedOffer> = {}): ParsedOffer => ({ id, url: 'u', title: `Offer ${id}`, description: '', price, currency: 'PLN', negotiable: false, priceLabel: null, location: 'W', sellerType: null, sellerName: null, photos: ['https://img/' + id], params: {}, createdAt: null, refreshedAt: null, validTo: null, promoted: false, ...extra });
const T = (h: number, m = 0) => new Date(Date.UTC(2026, 10, 1, h, m)).toISOString();
function setup() {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO items (name, query, category_path, created_at) VALUES ('Line 6 Helix LT','a','muzyka-edukacja/instrumenty',?),('Line 6 Helix Floor','b','muzyka-edukacja/instrumenty',?),('Xbox Series X','c','elektronika/gry-konsole',?)").run(nowIso(), nowIso(), nowIso());
  return db;
}
const link = (db: any, item: number, id: string) => db.prepare('SELECT * FROM offer_items WHERE item_id=? AND offer_id=?').get(item, id) as any;
const count = (db: any, sql: string, ...a: any[]) => (db.prepare(sql).get(...a) as any).c as number;

test('move keeps price history + photos, re-parents the link, status kept or reset to pending', () => {
  const db = setup();
  ingestObservation(db, 1, [offer('x', 500), offer('y', 700)], T(0), true); ingestObservation(db, 1, [offer('x', 450), offer('y', 700)], T(6), true);
  setDecision(db, 1, 'x', 'approved', T(7)); setDecision(db, 1, 'y', 'approved', T(7));
  const hist = count(db, "SELECT COUNT(*) c FROM price_history WHERE offer_id='x'");
  const r = moveOffer(db, { from: 1, to: 2, offerId: 'x', mode: 'keep', at: T(8) });
  assert.equal(r.status, 'approved'); assert.equal(link(db, 1, 'x'), undefined);
  assert.deepEqual([link(db, 2, 'x').status, link(db, 2, 'x').moved_from, link(db, 2, 'x').decided_at], ['approved', 1, T(7)]);
  assert.equal(count(db, "SELECT COUNT(*) c FROM price_history WHERE offer_id='x'"), hist);
  assert.equal(count(db, "SELECT COUNT(*) c FROM offers WHERE id='x' AND photos_remote!='[]'"), 1);
  const r2 = moveOffer(db, { from: 1, to: 2, offerId: 'y', mode: 'pending', at: T(8) });
  assert.equal(r2.status, 'pending'); assert.deepEqual([link(db, 2, 'y').status, link(db, 2, 'y').decided_at], ['pending', null]);
});

test('stats on both sides: approved move shifts the price series; pending counts follow', () => {
  const db = setup();
  ingestObservation(db, 1, [offer('x', 500), offer('y', 700)], T(0), true); ingestObservation(db, 1, [offer('x', 500), offer('y', 700)], T(6), true);
  ingestObservation(db, 2, [offer('f', 2000)], T(0, 1), true);
  for (const [i, id] of [[1, 'x'], [1, 'y'], [2, 'f']] as const) setDecision(db, i, id, 'approved', T(7));
  assert.deepEqual(itemSeries(db, 1, null).series.at(-1)!.median, 600);
  moveOffer(db, { from: 1, to: 2, offerId: 'y', mode: 'keep', at: T(8) });
  const s1 = itemSeries(db, 1, null), s2 = itemSeries(db, 2, null);
  assert.deepEqual([s1.series.at(-1)!.count, s1.series.at(-1)!.median, s1.lines.map((l) => l.id)], [1, 500, ['x']]);
  assert.deepEqual([s2.series.at(-1)!.count, s2.series.at(-1)!.median, s2.lines.map((l) => l.id).sort()], [2, 1350, ['f', 'y']]);
  assert.equal(pendingCount(db), 0);
  ingestObservation(db, 1, [offer('x', 500), offer('y', 700), offer('p1')], T(12), true); assert.equal(pendingCount(db), 1);
  moveOffer(db, { from: 1, to: 3, offerId: 'p1', mode: 'keep' }); assert.equal(pendingCount(db), 1, 'pending stays pending, total unchanged');
  assert.equal(count(db, "SELECT COUNT(*) c FROM offer_items WHERE item_id=3 AND status='pending'"), 1);
});

test('pin: the source search keeps returning the offer but it never reappears there; the target follows the origin search for removal', () => {
  const db = setup();
  ingestObservation(db, 1, [offer('x', 500), offer('z', 9)], T(0), true);
  setDecision(db, 1, 'x', 'approved', T(1));
  moveOffer(db, { from: 1, to: 2, offerId: 'x', mode: 'keep', at: T(2) });
  const r = ingestObservation(db, 1, [offer('x', 450), offer('z', 9)], T(6), true);
  assert.equal(link(db, 1, 'x'), undefined, 'not re-created in the source'); assert.deepEqual(r.newOffers, []);
  assert.equal(count(db, "SELECT COUNT(*) c FROM offers WHERE id='x'"), 1); assert.equal(count(db, "SELECT COUNT(*) c FROM price_history WHERE offer_id='x'"), 2, 'observation still recorded');
  assert.equal(link(db, 2, 'x').last_seen, T(6), 'target link refreshed by the origin search');
  // the target's own scan does not return it: NOT marked gone (the origin search still sees it)
  ingestObservation(db, 2, [offer('f')], T(7), true); assert.equal(link(db, 2, 'x').removed_at, null);
  // sold: origin search no longer returns it -> gone on the target link
  ingestObservation(db, 1, [offer('z', 9)], T(12), true); assert.equal(link(db, 2, 'x').removed_at, T(12));
  assert.equal(link(db, 1, 'x'), undefined);
  // and it comes back to life if it is relisted
  ingestObservation(db, 1, [offer('x', 400), offer('z', 9)], T(18), true); assert.equal(link(db, 2, 'x').removed_at, null);
});

test('dedupe: the target search later finds the same OLX id -> same offer, same link, no duplicate', () => {
  const db = setup();
  ingestObservation(db, 1, [offer('x', 500)], T(0), true); setDecision(db, 1, 'x', 'approved', T(1));
  moveOffer(db, { from: 1, to: 2, offerId: 'x', mode: 'keep', at: T(2) });
  const r = ingestObservation(db, 2, [offer('x', 480)], T(6), true);
  assert.deepEqual(r.newOffers, [], 'not new for the target'); assert.deepEqual(r.newGlobal, []);
  assert.equal(count(db, "SELECT COUNT(*) c FROM offers"), 1); assert.equal(count(db, "SELECT COUNT(*) c FROM offer_items WHERE offer_id='x'"), 1);
  assert.equal(link(db, 2, 'x').status, 'approved', 'owner decision survives');
  // target already had its own (pending) link when the owner moves a second copy over: statuses merge onto ONE link
  ingestObservation(db, 1, [offer('w', 5)], T(7), true); ingestObservation(db, 2, [offer('w', 5)], T(7, 1), true);
  moveOffer(db, { from: 1, to: 2, offerId: 'w', mode: 'keep' });
  assert.equal(count(db, "SELECT COUNT(*) c FROM offer_items WHERE offer_id='w'"), 1);
});

test('undo restores the previous item, status and pin; guards against double/stale undo', () => {
  const db = setup();
  ingestObservation(db, 1, [offer('x', 500)], T(0), true); setDecision(db, 1, 'x', 'approved', T(1));
  const before = link(db, 1, 'x');
  const m = moveOffer(db, { from: 1, to: 2, offerId: 'x', mode: 'pending', at: T(2) });
  assert.deepEqual(undoMove(db, m.id), { from: 1, to: 2, offerId: 'x' });
  assert.deepEqual(link(db, 1, 'x'), before); assert.equal(link(db, 2, 'x'), undefined);
  assert.equal(count(db, 'SELECT COUNT(*) c FROM offer_blocks'), 0, 'pin removed: the source search owns it again');
  assert.throws(() => undoMove(db, m.id), /Already undone/);
  const r = ingestObservation(db, 1, [offer('x', 500)], T(6), true); assert.deepEqual(r.newOffers, []);
  // two moves: only the latest can be undone first
  const a = moveOffer(db, { from: 1, to: 2, offerId: 'x', mode: 'keep' }), b = moveOffer(db, { from: 2, to: 3, offerId: 'x', mode: 'keep' });
  assert.throws(() => undoMove(db, a.id), /more recent/);
  undoMove(db, b.id); assert.equal(link(db, 2, 'x').status, 'approved'); undoMove(db, a.id); assert.equal(link(db, 1, 'x').status, 'approved');
  // undo when the target already had a link: its previous state is restored, not deleted
  ingestObservation(db, 2, [offer('x', 500)], T(8), true); setDecision(db, 2, 'x', 'rejected', T(9));
  const c = moveOffer(db, { from: 1, to: 2, offerId: 'x', mode: 'keep' }); assert.equal(link(db, 2, 'x').status, 'approved');
  undoMove(db, c.id); assert.equal(link(db, 2, 'x').status, 'rejected'); assert.equal(link(db, 1, 'x').status, 'approved');
});

test('moving back clears pins; chain keeps the origin; moved_from is null when home again', () => {
  const db = setup();
  ingestObservation(db, 1, [offer('x')], T(0), true);
  moveOffer(db, { from: 1, to: 2, offerId: 'x', mode: 'keep' }); moveOffer(db, { from: 2, to: 3, offerId: 'x', mode: 'keep' });
  assert.equal(link(db, 3, 'x').moved_from, 1); assert.equal(count(db, "SELECT COUNT(*) c FROM offer_blocks WHERE offer_id='x'"), 2);
  moveOffer(db, { from: 3, to: 1, offerId: 'x', mode: 'keep' });
  assert.equal(link(db, 1, 'x').moved_from, null); assert.deepEqual(db.prepare("SELECT item_id FROM offer_blocks WHERE offer_id='x' ORDER BY 1").all().map((r: any) => r.item_id), [2, 3]);
});

test('opening-snapshot semantics: first_seen travels, moved offers never alert or count as new for the target', () => {
  const db = setup();
  ingestObservation(db, 1, [offer('snap')], T(0), true);            // item 1 baseline pass
  ingestObservation(db, 2, [offer('other')], T(0, 1), true);        // item 2 baseline pass (slightly later)
  ingestObservation(db, 1, [offer('snap'), offer('late')], T(6), true); // 'late' is genuinely new for item 1
  moveOffer(db, { from: 1, to: 2, offerId: 'snap', mode: 'keep' }); moveOffer(db, { from: 1, to: 2, offerId: 'late', mode: 'pending' });
  assert.equal(link(db, 2, 'snap').first_seen, T(0), 'opening-snapshot offer stays one'); assert.equal(link(db, 2, 'late').first_seen, T(6));
  const d = buildDigest(db, T(0, 2), 2, undefined, 'https://x'); assert.deepEqual(d.items[0].new_offers.map((o) => o.id), [], 'moved offers are not "new" for the target');
  const plan = planAlert(db, 2, { now: new Date(T(12)), cursor: null, lastAlertAt: null, throttleMin: 60, enabled: true, baseUrl: 'x' });
  assert.equal(plan.state, 'none', 'no alert for a manual move');
  ingestObservation(db, 2, [offer('other'), offer('genuine')], T(13), true);
  assert.deepEqual(buildDigest(db, T(0, 2), 2, undefined, 'https://x').items[0].new_offers.map((o) => o.id), ['genuine']);
});

test('api: validation, targets ranked siblings first, move + undo round trip, offer page shows moves', async () => {
  const db = setup(); db.prepare("INSERT INTO items (name, query, category_path, created_at) VALUES ('Fender Princeton Reverb ''65','a',NULL,?),('Fender Princeton Reverb ''68','a',NULL,?)").run(nowIso(), nowIso());
  const app = createApp(db, new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')) }), getMailConfig({}));
  const post = (p: string, b: any) => app.request(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  ingestObservation(db, 1, [offer('x', 500)], T(0), true);
  assert.equal((await post('/api/items/1/offers/x/move', { to_item: 1 })).status, 400);
  assert.equal((await post('/api/items/1/offers/x/move', { to_item: 999 })).status, 400);
  assert.equal((await post('/api/items/1/offers/x/move', { to_item: 2, mode: 'nope' })).status, 400);
  assert.equal((await post('/api/items/1/offers/nope/move', { to_item: 2 })).status, 404);
  const t = await (await app.request('/api/items/1/move-targets')).json() as any[];
  assert.equal(t[0].name, 'Line 6 Helix Floor'); assert.equal(t[0].sibling, true); assert.equal(t.find((x) => x.name === 'Xbox Series X').sibling, false);
  const fenders = await (await app.request('/api/items/4/move-targets')).json() as any[]; assert.equal(fenders[0].name, "Fender Princeton Reverb '68");
  const mv = await (await post('/api/items/1/offers/x/move', { to_item: 2, mode: 'keep' })).json() as any;
  assert.equal(mv.ok, true); assert.equal(mv.to_name, 'Line 6 Helix Floor');
  const list = await (await app.request('/api/items/2/offers?view=pending')).json() as any[]; assert.equal(list[0].moved_from, 1); assert.equal(list[0].moved_from_name, 'Line 6 Helix LT');
  assert.equal(((await (await app.request('/api/items/1/offers?view=pending')).json()) as any[]).length, 0);
  const page = await (await app.request('/api/offers/x')).json() as any; assert.equal(page.moves[0].id, mv.move_id); assert.equal(page.links[0].moved_from, 1);
  assert.equal((await post(`/api/moves/${mv.move_id}/undo`, {})).status, 200); assert.equal((await post(`/api/moves/${mv.move_id}/undo`, {})).status, 409);
  assert.equal(((await (await app.request('/api/items/1/offers?view=pending')).json()) as any[]).length, 1);
});
