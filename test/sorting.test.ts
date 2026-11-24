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
import type { ParsedOffer } from '../src/olx/parse.ts';
// @ts-ignore plain browser module
import { SORTS, SORT_KEYS, DEFAULT_SORT, normalizeSort, sortsFor, sortStore, sortShort } from '../public/sorts.js';

const T = (h: number) => new Date(Date.UTC(2026, 10, 1, h)).toISOString();
const offer = (id: string, price: number | null, extra: Partial<ParsedOffer> = {}): ParsedOffer => ({ id, url: 'u', title: `T ${id}`, description: '', price, currency: 'PLN', negotiable: false, priceLabel: null, location: 'W', sellerType: null, sellerName: null, photos: [], params: {}, createdAt: null, refreshedAt: null, validTo: null, promoted: false, ...extra });
function setup() {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO items (name, query, category_path, created_at) VALUES ('Moto','m','motoryzacja/motocykle-skutery',?),('Games','g','elektronika/gry-konsole',?)").run(nowIso(), nowIso());
  // seen: a(t0) b(t1) c(t2) d(t3) e(t4) f(t5); first prices and later changes
  const spec: [string, number | null, number | null, string, number | null][] = [ // id, first price, current price, title, year
    ['a', 1000, 900, 'Zebra', 1999], ['b', 2000, 2000, 'apple', 2010], ['c', 3000, 1500, 'Mango', null], ['d', null, null, 'banana', 2005], ['e', 500, 500, 'Cherry', 1999], ['f', 800, 880, 'dates', null],
  ];
  const app = createApp(db, new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')) }), getMailConfig({}));
  spec.forEach(([id, p0, , title, year], i) => ingestObservation(db, 1, [offer(id, p0, { title, year, yearSource: year ? 'attr' : null })], T(i), true));
  // price changes at distinct times: c dropped at T(20), a dropped at T(30), f rose at T(25)
  const change = (id: string, price: number, h: number) => { const s = spec.find((x) => x[0] === id)!; ingestObservation(db, 1, spec.map(([i, p0, p1, title, year]) => offer(i, i === id ? price : (i === 'c' && h > 20 ? 1500 : i === 'a' && h > 30 ? 900 : i === 'f' && h > 25 ? 880 : p0), { title, year })), T(h), false); void s; };
  ingestObservation(db, 1, spec.map(([i, p0, , title, year]) => offer(i, i === 'c' ? 1500 : p0, { title, year })), T(20), false);
  ingestObservation(db, 1, spec.map(([i, p0, , title, year]) => offer(i, i === 'c' ? 1500 : i === 'f' ? 880 : p0, { title, year })), T(25), false);
  ingestObservation(db, 1, spec.map(([i, p0, p1, title, year]) => offer(i, i === 'c' ? 1500 : i === 'f' ? 880 : i === 'a' ? 900 : p0, { title, year })), T(30), false);
  void change;
  // keep first_seen order a<b<c<d<e<f deterministic (ingest set them at T(0..5))
  for (const id of ['a', 'b', 'c', 'e']) setDecision(db, 1, id, 'approved');
  return { db, app };
}
const ids = async (app: any, q: string) => ((await (await app.request(q)).json()) as any[]).map((o) => o.id);

test('every sort order, nulls always last, deterministic tie-breaks', async () => {
  const { app } = setup(); const L = (sort: string) => ids(app, `/api/items/1/offers?view=pending&sort=${sort}`);
  // pending: d, f (not approved) + nothing else? -> use the approved view to have more rows
  const A = (sort: string) => ids(app, `/api/items/1/offers?view=approved&sort=${sort}`);
  assert.deepEqual(await A('new'), ['e', 'c', 'b', 'a']); assert.deepEqual(await A('old'), ['a', 'b', 'c', 'e']);
  assert.deepEqual(await A('price_asc'), ['e', 'a', 'c', 'b']); assert.deepEqual(await A('price_desc'), ['b', 'c', 'a', 'e']);
  assert.deepEqual(await A('drop'), ['c', 'a', 'e', 'b'], 'c -50%, a -10%, then unchanged (tie: newest first)');
  assert.deepEqual(await A('changed'), ['a', 'c', 'e', 'b'], 'a changed last (T30), c at T20; never-changed last, newest first');
  assert.deepEqual(await A('year_desc'), ['b', 'e', 'a', 'c'], 'c has no year -> last; e/a tie 1999 -> newest first'); assert.deepEqual(await A('year_asc'), ['e', 'a', 'b', 'c']);
  assert.deepEqual(await A('title'), ['b', 'e', 'c', 'a'], 'apple, Cherry, Mango, Zebra (case-insensitive)');
  assert.deepEqual(await A('discount'), ['e', 'a', 'c', 'b'], 'cheapest vs the approved median first (most negative %)');
  // nulls last: d has no price, in the pending view (d, f)
  assert.deepEqual(await L('price_asc'), ['f', 'd']); assert.deepEqual(await L('price_desc'), ['f', 'd']); assert.deepEqual(await L('drop'), ['f', 'd'].sort((x, y) => (x === 'f' ? -1 : 1)));
  assert.deepEqual(await L('year_desc'), ['d', 'f'], 'd has 2005, f unknown last');
});

test('pagination is stable for every sort: pages concatenate to the full list, no duplicates, no gaps', async () => {
  const { app } = setup();
  for (const k of SORT_KEYS) {
    const full = await ids(app, `/api/items/1/offers?view=approved&sort=${k}`); const pages: string[] = [];
    for (let off = 0; off < 6; off += 2) pages.push(...(await ids(app, `/api/items/1/offers?view=approved&sort=${k}&limit=2&offset=${off}`)));
    assert.deepEqual(pages, full, k); assert.equal(new Set(pages).size, pages.length, 'no duplicates: ' + k);
  }
  const t = await app.request('/api/items/1/offers?view=approved&sort=price_asc&limit=2'); assert.equal(t.headers.get('x-total-count'), '4'); assert.equal(t.headers.get('x-sort'), 'price_asc');
});

test('whitelist: invalid values, injection attempts, year sorts on a non-year item, discount in the all-items deck all fall back to the default', async () => {
  const { app, db } = setup(); const def = await ids(app, '/api/items/1/offers?view=approved');
  for (const bad of ['nope', "new; DROP TABLE offers", "price_asc' OR 1=1 --", '(select 1)', 'o.price', '', 'NEW', '%00', 'title,id']) {
    assert.deepEqual(await ids(app, `/api/items/1/offers?view=approved&sort=${encodeURIComponent(bad)}`), def, JSON.stringify(bad));
  }
  assert.equal((db.prepare('SELECT COUNT(*) c FROM offers').get() as any).c, 6, 'nothing was dropped');
  ingestObservation(db, 2, [offer('g1', 5), offer('g2', 1, { year: 2001 })], T(1), true); for (const i of ['g1', 'g2']) setDecision(db, 2, i, 'approved');
  assert.deepEqual(await ids(app, '/api/items/2/offers?view=approved&sort=year_desc'), await ids(app, '/api/items/2/offers?view=approved&sort=new'), 'no year capability -> default');
  const all = await (await app.request('/api/items/0/deck?sort=discount')).json() as any; assert.ok(all.offers.length > 0);
  assert.equal((await app.request('/api/items/1/offers?view=approved&sort=year_desc')).headers.get('x-sort'), 'year_desc'); assert.equal((await app.request('/api/items/2/offers?view=approved&sort=year_desc')).headers.get('x-sort'), 'new');
  assert.equal(normalizeSort('cheap'), 'price_asc', 'legacy deck keys still work'); assert.equal(normalizeSort('last'), 'price_desc');
});

test('deck and archive use the same sort options and null handling', async () => {
  const { app } = setup();
  const deck = async (sort: string) => ((await (await app.request(`/api/items/1/deck?view=approved&sort=${sort}`)).json()) as any).offers.map((o: any) => o.id);
  assert.deepEqual(await deck('price_asc'), await ids(app, '/api/items/1/offers?view=approved&sort=price_asc'));
  const arc = async (sort: string) => ((await (await app.request(`/api/archive?sort=${sort}`)).json()) as any[]).map((o) => o.id);
  assert.deepEqual(await arc('price_asc'), ['e', 'a', 'c', 'b']); assert.deepEqual(await arc('price_desc'), ['b', 'c', 'a', 'e']); assert.deepEqual(await arc('title'), ['b', 'e', 'c', 'a']);
  assert.deepEqual(await arc('year_desc'), ['b', 'e', 'a', 'c']); assert.deepEqual(await arc('drop'), ['c', 'a', 'e', 'b']); assert.deepEqual(await arc('changed'), ['a', 'c', 'e', 'b']);
  assert.deepEqual(await arc('bogus'), await arc('new')); assert.deepEqual(await arc('last'), await arc('price_desc'), 'legacy key');
  // pagination across pages on the archive too
  const p1 = ((await (await app.request('/api/archive?sort=price_asc&limit=3&offset=0')).json()) as any[]).map((o) => o.id), p2 = ((await (await app.request('/api/archive?sort=price_asc&limit=3&offset=3')).json()) as any[]).map((o) => o.id);
  assert.deepEqual([...p1, ...p2], ['e', 'a', 'c', 'b']);
});

test('ETag/caching is per sort (different order = different body = different validator)', async () => {
  const { app } = setup(); const H = { 'accept-encoding': 'gzip' }; const a = await app.request('/api/items/1/offers?view=approved&sort=price_asc', { headers: H }), b = await app.request('/api/items/1/offers?view=approved&sort=price_desc', { headers: H });
  assert.notEqual(a.headers.get('etag'), b.headers.get('etag')); const again = await app.request('/api/items/1/offers?view=approved&sort=price_asc', { headers: { ...H, 'if-none-match': a.headers.get('etag')! } }); assert.equal(again.status, 304);
});

test('client sort model: options, labels, per-scope persistence with memory fallback, reset', () => {
  assert.equal(DEFAULT_SORT, 'new'); assert.deepEqual(sortsFor({ yearCap: false }).map((s: any) => s.key), SORT_KEYS.filter((k: string) => !k.startsWith('year'))); assert.ok(sortsFor({ yearCap: true }).some((s: any) => s.key === 'year_desc'));
  assert.ok(!sortsFor({ itemOnly: false, yearCap: true }).some((s: any) => s.key === 'discount')); assert.ok(SORTS.every((s: any) => s.label && s.short)); assert.equal(sortShort('price_asc'), 'Price ↑');
  const m = new Map<string, string>(); const store = sortStore({ getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) });
  store.set('item.5.pending', 'price_asc'); store.set('item.5.approved', 'title'); assert.equal(store.get('item.5.pending'), 'price_asc'); assert.equal(store.get('item.5.approved'), 'title'); assert.equal(store.get('item.6.pending'), null);
  assert.equal(m.get('olxw.sort.item.5.pending'), 'price_asc', 'stored under a device-local key'); store.reset('item.5.pending'); assert.equal(store.get('item.5.pending'), null);
  const broken = sortStore({ getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => { throw new Error('denied'); } });
  broken.set('x', 'drop'); assert.equal(broken.get('x'), 'drop', 'private mode: memory fallback'); broken.reset('x'); assert.equal(broken.get('x'), null);
});

test('entry point default: Dashboard tile visit = price high to low only when nothing is stored; stored choice wins everywhere', async () => {
  // @ts-ignore plain browser module
  const { entrySort } = await import('../public/sorts.js');
  assert.equal(entrySort(null, 5, 5), 'price_desc', 'fresh item opened from its Dashboard tile');
  assert.equal(entrySort('old', 5, 5), 'old', 'an owner-chosen sort wins even from the tile');
  assert.equal(entrySort('price_desc', 5, 5), 'price_desc'); assert.equal(entrySort('price_asc', 5, 5), 'price_asc');
  assert.equal(entrySort(null, null, 5), 'new', 'jump menu / Open list / search / back-forward: the usual default'); assert.equal(entrySort(null, 6, 5), 'new', 'a tile visit of ANOTHER item does not leak'); assert.equal(entrySort(null, '5', 5), 'price_desc');
});
