import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, nowIso } from '../src/db.ts';
import { ingestObservation } from '../src/core/ingest.ts';
import { bump } from '../src/core/version.ts';
import type { ParsedOffer } from '../src/olx/parse.ts';
import { createApp } from '../src/api.ts';
import { OlxClient } from '../src/olx/client.ts';
import { getMailConfig } from '../src/mail/config.ts';
// @ts-ignore plain browser module
import { moveIndex, applyOrder, nearestSlot, edgeSpeed } from '../public/reorder.js';

test('moveIndex: move a to b, clamping, no-ops and invalid input never mutate or throw', () => {
  const a = [1, 2, 3, 4];
  assert.deepEqual(moveIndex(a, 0, 2), [2, 3, 1, 4]); assert.deepEqual(moveIndex(a, 3, 0), [4, 1, 2, 3]); assert.deepEqual(moveIndex(a, 1, 1), a);
  assert.deepEqual(moveIndex(a, 0, 99), [2, 3, 4, 1]); assert.deepEqual(moveIndex(a, 2, -5), [3, 1, 2, 4]); assert.deepEqual(moveIndex(a, 9, 0), a); assert.deepEqual(moveIndex(a, -1, 0), a);
  assert.deepEqual(moveIndex([], 0, 0), []); assert.deepEqual(moveIndex([7], 0, 3), [7]); assert.deepEqual(a, [1, 2, 3, 4]); assert.deepEqual(moveIndex(a, NaN as any, 1), a);
});
test('applyOrder: removed ids dropped, new items appended in current order, duplicates ignored', () => {
  const items = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }];
  assert.deepEqual(applyOrder(items, [3, 1]).map((x: any) => x.id), [3, 1, 2, 4]);
  assert.deepEqual(applyOrder(items, [9, 4, 4, 2, 8]).map((x: any) => x.id), [4, 2, 1, 3]);
  assert.deepEqual(applyOrder(items, []).map((x: any) => x.id), [1, 2, 3, 4]); assert.deepEqual(applyOrder([], [1, 2]), []); assert.deepEqual(applyOrder(items, undefined as any).map((x: any) => x.id), [1, 2, 3, 4]);
});
test('nearestSlot / edgeSpeed', () => {
  const slots = [{ cx: 100, cy: 100 }, { cx: 100, cy: 300 }, { cx: 100, cy: 500 }];
  assert.equal(nearestSlot(slots, 90, 120), 0); assert.equal(nearestSlot(slots, 100, 380), 1); assert.equal(nearestSlot(slots, 0, 9999), 2);
  assert.equal(edgeSpeed(400, 60, 800), 0); assert.ok(edgeSpeed(65, 60, 800) < 0); assert.ok(edgeSpeed(790, 60, 800) > 0); assert.equal(edgeSpeed(60, 60, 800), -16); assert.equal(edgeSpeed(800, 60, 800), 16);
});

function setup() {
  const db = openDb(':memory:'); const t = nowIso();
  db.prepare("INSERT INTO items (name, query, created_at) VALUES ('Alpha','a',?),('Bravo','b',?),('Charlie','c',?),('Delta','d',?)").run(t, t, t, t);
  const app = createApp(db, new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: (async () => new Response('', { status: 200 })) as any }), getMailConfig({}));
  const post = (p: string, b: any) => app.request(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof b === 'string' ? b : JSON.stringify(b) });
  const names = async (p: string) => ((await (await app.request(p, { headers: { 'cache-control': 'no-cache' } })).json()) as any[]).map((x) => x.name);
  const ovNames = async () => (((await (await app.request('/api/overview?range=30d')).json()) as any).items as any[]).map((x) => x.name);
  return { db, app, post, names, ovNames };
}
const offer = (id: string): ParsedOffer => ({ id, url: 'u', title: `Offer ${id}`, description: '', price: 100, currency: 'PLN', negotiable: false, priceLabel: null, location: 'W', sellerType: null, sellerName: null, photos: [], params: {}, createdAt: null, refreshedAt: null, validTo: null, promoted: false, categoryId: 1234 });

test('order API: validation, persistence across views, new items appended, reset, last write wins', async () => {
  const { db, post, names, ovNames } = setup();
  assert.deepEqual(await ovNames(), ['Alpha', 'Bravo', 'Charlie', 'Delta']); assert.deepEqual(await names('/api/items-lite'), ['Alpha', 'Bravo', 'Charlie', 'Delta']);
  for (const bad of [{ ids: 'x' }, { ids: [1, 1] }, { ids: [1, 'a'] }, { ids: [1.5] }, { ids: Array.from({ length: 501 }, (_, i) => i + 1) }, null, {}]) assert.equal((await post('/api/items/order', bad as any)).status, 400, JSON.stringify(bad)?.slice(0, 30));
  assert.equal((await post('/api/items/order', 'not json')).status, 400);
  assert.equal((await post('/api/items/order', { ids: [1, 99] })).status, 404);
  assert.equal(((await (await post('/api/items/order', { ids: [4, 2] })).json()) as any).n, 4);   // partial list: the rest are appended by id
  assert.deepEqual(await ovNames(), ['Delta', 'Bravo', 'Alpha', 'Charlie']); assert.deepEqual(await names('/api/items-lite'), ['Delta', 'Bravo', 'Alpha', 'Charlie']);
  assert.equal(((await (await post('/api/items/order', { ids: [3, 1, 2, 4] })).json()) as any).n, 4);   // last write wins
  assert.deepEqual(await ovNames(), ['Charlie', 'Alpha', 'Bravo', 'Delta']);
  // overview carries the flag; a new item goes to the end; deleting/disabling leaves the rest in order
  assert.equal(((await (await (await post('/api/items/order', { ids: [3, 1, 2, 4] })).json()) as any).ok), true);
  db.prepare("INSERT INTO items (name, query, created_at) VALUES ('Echo','e',?)").run(nowIso()); bump(); assert.deepEqual(await ovNames(), ['Charlie', 'Alpha', 'Bravo', 'Delta', 'Echo']);
  db.prepare('UPDATE items SET enabled=0 WHERE id=1').run(); db.prepare('DELETE FROM items WHERE id=2').run(); bump(); assert.deepEqual(await ovNames(), ['Charlie', 'Alpha', 'Delta', 'Echo']);
  assert.equal(((await (await post('/api/items/order', { ids: [5, 3] })).json()) as any).n, 4); assert.deepEqual(await ovNames(), ['Echo', 'Charlie', 'Alpha', 'Delta']);
  assert.equal(((await (await post('/api/items/order/reset', {})).json()) as any).ok, true);
  assert.deepEqual(await ovNames(), ['Alpha', 'Charlie', 'Delta', 'Echo']);   // standard order again (creation order); menus A-Z
  assert.deepEqual(await names('/api/items-lite'), ['Alpha', 'Charlie', 'Delta', 'Echo']);
});

test('custom order applies to the Inbox grid and the Move sheet (siblings still first); default Inbox stays most-pending-first', async () => {
  const { db, app, post } = setup();
  ingestObservation(db, 1, [offer('a1')], nowIso(), true); ingestObservation(db, 3, [offer('c1'), offer('c2'), offer('c3')], nowIso(), true); ingestObservation(db, 4, [offer('d1'), offer('d2')], nowIso(), true);
  const inbox = async () => (((await (await app.request('/api/inbox', { headers: { 'cache-control': 'no-cache' } })).json()) as any).categories as any[]).map((c) => c.name);
  assert.deepEqual(await inbox(), ['Charlie', 'Delta', 'Alpha']);
  await post('/api/items/order', { ids: [1, 4, 3, 2] }); assert.deepEqual(await inbox(), ['Alpha', 'Delta', 'Charlie']);
  const t = ((await (await app.request('/api/items/1/move-targets')).json()) as any[]).map((x) => x.name); assert.deepEqual(t, ['Delta', 'Charlie', 'Bravo']);   // no siblings: owner's order
  await post('/api/items/order/reset', {}); assert.deepEqual(await inbox(), ['Charlie', 'Delta', 'Alpha']);
  assert.deepEqual(((await (await app.request('/api/items/1/move-targets')).json()) as any[]).map((x) => x.name), ['Bravo', 'Charlie', 'Delta']);
  // the counts stay consistent whatever the order
  assert.equal(((await (await app.request('/api/counts-check')).json()) as any).consistent, true);
});
