import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, nowIso } from '../src/db.ts';
import { ingestObservation, setDecision, setShortlist } from '../src/core/ingest.ts';
import { moveOffer, undoMove } from '../src/core/moves.ts';
import { createApp } from '../src/api.ts';
import { OlxClient } from '../src/olx/client.ts';
import { getMailConfig } from '../src/mail/config.ts';
import type { ParsedOffer } from '../src/olx/parse.ts';

const offer = (id: string, price = 100, extra: Partial<ParsedOffer> = {}): ParsedOffer => ({ id, url: 'u', title: `Offer ${id}`, description: '', price, currency: 'PLN', negotiable: false, priceLabel: null, location: 'W', sellerType: null, sellerName: null, photos: [], params: {}, createdAt: null, refreshedAt: null, validTo: null, promoted: false, ...extra });
const T = (h: number, m = 0) => new Date(Date.UTC(2026, 10, 1, h, m)).toISOString();
const link = (db: any, item: number, id: string) => db.prepare('SELECT * FROM offer_items WHERE item_id=? AND offer_id=?').get(item, id) as any;

function setup() {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO items (name, query, created_at) VALUES ('A','a',?),('B','b',?)").run(nowIso(), nowIso());
  const app = createApp(db, new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: (async () => new Response('<html></html>', { status: 200 })) as any }), getMailConfig({}));
  const post = (p: string, b: any) => app.request(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  const j = async (p: string) => (await app.request(p, { headers: { 'cache-control': 'no-cache' } })).json() as Promise<any>;
  return { db, app, post, j };
}

test('setShortlist is orthogonal to status: toggling it never touches the decision, and vice versa', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO items (name, query, created_at) VALUES ('A','a',?)").run(nowIso());
  ingestObservation(db, 1, [offer('x')], T(0), true);
  assert.equal(setShortlist(db, 1, 'x', true, T(1)), true);
  assert.deepEqual([link(db, 1, 'x').status, link(db, 1, 'x').shortlisted_at], ['pending', T(1)]);
  setDecision(db, 1, 'x', 'approved', T(2));
  assert.deepEqual([link(db, 1, 'x').status, link(db, 1, 'x').shortlisted_at], ['approved', T(1)], 'approving does not clear the shortlist flag');
  setDecision(db, 1, 'x', 'rejected', T(3));
  assert.equal(link(db, 1, 'x').shortlisted_at, T(1), 'rejecting does not clear it either');
  assert.equal(setShortlist(db, 1, 'x', false, T(4)), true);
  assert.deepEqual([link(db, 1, 'x').status, link(db, 1, 'x').shortlisted_at], ['rejected', null], 'un-shortlisting does not touch the decision');
  assert.equal(setShortlist(db, 1, 'nope', true), false, 'unknown offer');
});

test('shortlist carries across a move, and restores on undo', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO items (name, query, created_at) VALUES ('A','a',?),('B','b',?)").run(nowIso(), nowIso());
  ingestObservation(db, 1, [offer('x')], T(0), true);
  setShortlist(db, 1, 'x', true, T(1));
  const m = moveOffer(db, { from: 1, to: 2, offerId: 'x', mode: 'keep', at: T(2) });
  assert.equal(link(db, 1, 'x'), undefined);
  assert.ok(link(db, 2, 'x').shortlisted_at, 'the flag travelled with the move');
  undoMove(db, m.id);
  assert.ok(link(db, 1, 'x').shortlisted_at, 'undo restores it on the source');
  assert.equal(link(db, 2, 'x'), undefined);
});

test('API: toggle endpoint, the Shortlist view/count span every status + gone + out-of-scope, and 404s for a missing offer', async () => {
  const s = setup(); const { db, post, j } = s;
  ingestObservation(db, 1, [offer('1'), offer('2'), offer('3'), offer('4'), offer('5')], T(0), true);
  await post('/api/items/1/offers/2/decision', { status: 'approved' });
  await post('/api/items/1/offers/3/decision', { status: 'rejected' });
  // 4 goes out of scope, 5 goes gone, by the usual mechanisms (not the shortlist code)
  db.prepare("UPDATE offer_items SET out_of_scope=1 WHERE offer_id='4'").run();
  ingestObservation(db, 1, [offer('1'), offer('2'), offer('3')], T(6), true); // '5' no longer seen -> removed

  for (const id of ['1', '2', '3', '4', '5']) {
    const r = await post(`/api/items/1/offers/${id}/shortlist`, { on: true });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true, on: true });
  }
  assert.equal((await post('/api/items/1/offers/nope/shortlist', { on: true })).status, 404);

  const counts = (await j('/api/items/1')).counts;
  assert.equal(counts.shortlisted, 5, 'counted regardless of status/out-of-scope/gone');

  const list = await j('/api/items/1/offers?view=shortlist&limit=500') as any[];
  assert.deepEqual(list.map((o: any) => o.id).sort(), ['1', '2', '3', '4', '5']);
  assert.ok(list.every((o: any) => o.shortlisted === true));

  // un-shortlist one: it drops out of the view and the count, but its decision is untouched
  await post('/api/items/1/offers/2/shortlist', { on: false });
  const list2 = await j('/api/items/1/offers?view=shortlist&limit=500') as any[];
  assert.deepEqual(list2.map((o: any) => o.id).sort(), ['1', '3', '4', '5']);
  assert.equal((await j('/api/items/1')).counts.shortlisted, 4);
  const approved = await j('/api/items/1/offers?view=approved&limit=500') as any[];
  assert.equal(approved.find((o: any) => o.id === '2').status, 'approved', 'decision unaffected by un-shortlisting');

  // every other view also reports whether a card is shortlisted, so the star/tag can show up there too
  const pending = await j('/api/items/1/offers?view=pending&limit=500') as any[];
  assert.equal(pending.find((o: any) => o.id === '1').shortlisted, true);
});

test('the offer detail page exposes shortlisted per tracked-item link', async () => {
  const s = setup(); const { db, post, j } = s;
  ingestObservation(db, 1, [offer('x')], T(0), true);
  await post('/api/items/1/offers/x/shortlist', { on: true });
  const page = await j('/api/offers/x');
  assert.equal(page.links[0].shortlisted, true);
  await post('/api/items/1/offers/x/shortlist', { on: false });
  assert.equal((await j('/api/offers/x')).links[0].shortlisted, false);
});
