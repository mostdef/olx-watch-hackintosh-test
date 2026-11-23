import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, nowIso } from '../src/db.ts';
import { buildSearchUrl, parseSearchUrl, scopeReason, type SearchConfig } from '../src/olx/search.ts';
import { CategoryIndex, bundled, fromState } from '../src/olx/categories.ts';
import { ingestObservation, setDecision, flagOutOfScope } from '../src/core/ingest.ts';
import { itemSeries } from '../src/core/stats.ts';
import { OlxClient } from '../src/olx/client.ts';
import { createApp } from '../src/api.ts';
import { getMailConfig } from '../src/mail/config.ts';
import type { ParsedOffer } from '../src/olx/parse.ts';

const idx = new CategoryIndex(bundled());
const resolve = (segs: string[]) => { const r = idx.matchPrefix(segs); return { path: r.category?.path ?? null, id: r.category?.id ?? null, rest: r.rest }; };
const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}.html`, import.meta.url), 'utf8');

test('bundled category tree: OLX ids, breadcrumbs, path prefix matching', () => {
  const moto = idx.byPath.get('motoryzacja/motocykle-skutery')!;
  assert.equal(moto.name, 'Motocykle i Skutery'); assert.equal(moto.id, 81);
  assert.deepEqual(idx.breadcrumb(1367).map((c) => c.name), ['Motoryzacja', 'Motocykle i Skutery', 'Enduro - Funbike']);
  assert.deepEqual(idx.matchPrefix(['motoryzacja', 'motocykle-skutery', 'krakow']).rest, ['krakow']);
  assert.equal(idx.matchPrefix(['krakow']).category, null);
  assert.ok(bundled().length > 3000);
});

test('categories parsed from the OLX page state shape', () => {
  const list = fromState({ categories: { list: { 5: { id: 5, name: 'Motoryzacja', parentId: 0, path: 'motoryzacja' }, ...Object.fromEntries(Array.from({ length: 120 }, (_, i) => [i + 100, { id: i + 100, name: 'c' + i, parentId: 5, path: 'motoryzacja/c' + i }])) }, counts: { 5: 99 } } });
  assert.equal(list!.length, 121); assert.equal(list!.find((c) => c.id === 5)!.count, 99);
  assert.equal(fromState({}), null);
});

test('search URL round trip: query, category, location+radius, price, condition', () => {
  const cfgs: SearchConfig[] = [
    { query: 'honda nx650' },
    { query: 'honda nx650', category_path: 'motoryzacja/motocykle-skutery' },
    { query: 'line 6 helix lt', category_path: 'muzyka-edukacja/instrumenty', location: 'krakow', radius_km: 50, price_min: 1000, price_max: 4500, condition: 'used' },
    { query: 'xbox series x', location: 'warszawa', condition: 'new', price_max: 2500 },
    { query: 'łódka żaglowa', price_min: 10 },
  ];
  for (const c of cfgs) {
    const url = buildSearchUrl(c, 0, { withCondition: true });
    const p = parseSearchUrl(url, resolve);
    const q = c.query.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ł/g, 'l');
    assert.equal(p.query, q, url);
    assert.equal(p.category_path, c.category_path ?? null, url);
    assert.equal(p.location, c.location ?? null, url);
    assert.equal(p.radius_km, c.location ? c.radius_km ?? null : null, url);
    assert.equal(p.price_min, c.price_min ?? null); assert.equal(p.price_max, c.price_max ?? null);
    assert.equal(p.condition, c.condition ?? null);
    assert.equal(p.extra_params, null);
  }
  // scraping URL never carries the condition (category-specific param breaks pages where unsupported)
  assert.ok(!buildSearchUrl({ query: 'x', condition: 'used' }).includes('filter_enum_state'));
});

test('URL builder: category + city path, radius only with a city, page param', () => {
  assert.equal(buildSearchUrl({ query: 'honda nx650', category_path: 'motoryzacja/motocykle-skutery', location: 'Kraków', radius_km: 30 }),
    'https://www.olx.pl/motoryzacja/motocykle-skutery/krakow/q-honda-nx650/?search[dist]=30&search[order]=created_at:desc');
  assert.ok(!buildSearchUrl({ query: 'x', radius_km: 30 }).includes('dist'));
  assert.match(buildSearchUrl({ query: 'x', location: 'warszawa' }), /^https:\/\/www\.olx\.pl\/warszawa\/q-x\//);
  assert.match(buildSearchUrl({ query: 'x' }, 1), /page=2/);
});

test('pasted URL parsing: real OLX shapes, junk params dropped, unknown filters kept, bad input rejected', () => {
  const p = parseSearchUrl('https://www.olx.pl/motoryzacja/motocykle-skutery/krakow/q-honda-nx650/?search%5Bdist%5D=50&search%5Bfilter_float_price%3Afrom%5D=5000&search%5Bfilter_enum_state%5D%5B0%5D=used&utm_source=x&page=3&search%5Bfilter_enum_rodzaj%5D%5B0%5D=enduro', resolve);
  assert.deepEqual([p.query, p.category_path, p.category_id, p.location, p.radius_km, p.price_min, p.condition], ['honda nx650', 'motoryzacja/motocykle-skutery', 81, 'krakow', 50, 5000, 'used']);
  assert.equal(p.extra_params, 'search[filter_enum_rodzaj][0]=enduro');
  assert.equal(parseSearchUrl('https://www.olx.pl/oferty/q-honda-xr600r/', resolve).category_path, null);
  assert.equal(parseSearchUrl('olx.pl/elektronika/gry-konsole/', resolve).category_path, 'elektronika/gry-konsole');
  assert.throws(() => parseSearchUrl('https://example.com/q-x/', resolve), /olx\.pl/);
  assert.throws(() => parseSearchUrl('https://www.olx.pl/d/oferta/foo-CID5-IDabc.html', resolve), /offer page/);
  assert.throws(() => parseSearchUrl('not a url at all %%', resolve));
});

test('scopeReason: terms, price range, condition (only when the offer states it)', () => {
  const o = (title: string, price: number | null, stan?: string) => ({ title, price, params: (stan ? { Stan: stan } : {}) as Record<string, string> });
  assert.equal(scopeReason({ require: 'xr600' }, o('Honda XR 600R', 1)), null);
  assert.match(scopeReason({ require: 'xr600' }, o('iPhone XR', 1))!, /missing/);
  assert.match(scopeReason({ exclude: 'czesci,silnik' }, o('Silnik do Honda', 1))!, /excluded/);
  assert.equal(scopeReason({ price_min: 100, price_max: 200 }, o('x', null)), null);
  assert.match(scopeReason({ price_min: 100 }, o('x', 50))!, /below/); assert.match(scopeReason({ price_max: 100 }, o('x', 500))!, /above/);
  assert.equal(scopeReason({ condition: 'used' }, o('x', 1, 'Używane')), null);
  assert.match(scopeReason({ condition: 'used' }, o('x', 1, 'Nowe'))!, /new/);
  assert.equal(scopeReason({ condition: 'used' }, o('x', 1)), null);
});

// ---- scope change keeps history ----
const offer = (id: string, price: number, title = `Offer ${id}`): ParsedOffer => ({ id, url: 'u' + id, title, description: '', price, currency: 'PLN', negotiable: false, priceLabel: null, location: 'W', sellerType: 'private', sellerName: 'x', photos: [], params: {}, createdAt: null, refreshedAt: null, validTo: null, promoted: false });
const T = (h: number) => new Date(Date.UTC(2026, 10, 1, h)).toISOString();

test('scope change: offers that stop matching are kept but flagged, excluded from graphs until re-approved', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO items (name, query, require_terms, created_at) VALUES ('A','a','nx',?)").run(nowIso());
  const all = [offer('a', 100, 'Honda NX650'), offer('b', 200, 'Honda NX500'), offer('c', 300, 'Honda NX650 Dominator')];
  ingestObservation(db, 1, all, T(0), true);
  ingestObservation(db, 1, all, T(6), true);
  for (const id of 'abc') setDecision(db, 1, id, 'approved', T(7));
  const hist = () => (db.prepare('SELECT COUNT(*) c FROM price_history').get() as any).c;
  assert.equal(itemSeries(db, 1, null).series.at(-1)!.count, 3);
  const before = hist();
  // owner narrows must-contain to "dominator": local re-evaluation flags a and b immediately
  db.prepare("UPDATE items SET require_terms='dominator' WHERE id=1").run();
  assert.equal(flagOutOfScope(db, 1, T(8), scopeReason), 2);
  const flags = () => Object.fromEntries((db.prepare('SELECT offer_id, out_of_scope o, removed_at r FROM offer_items').all() as any[]).map((r) => [r.offer_id, [r.o, r.r]]));
  assert.deepEqual(flags(), { a: [1, null], b: [1, null], c: [0, null] });
  assert.equal(hist(), before, 'history rows untouched');
  assert.equal((db.prepare('SELECT COUNT(*) c FROM offers').get() as any).c, 3, 'offers kept');
  let s = itemSeries(db, 1, null);
  assert.equal(s.series.at(-1)!.count, 1); assert.deepEqual(s.lines.map((l) => l.id), ['c']);
  // owner re-approves a: it comes back into the graphs and survives the next scan
  setDecision(db, 1, 'a', 'approved', T(9));
  assert.equal(flags().a[0], 0);
  // next complete scan under the new scope only returns c; a (re-approved) is treated as gone from OLX, b as out of scope — never as "removed" by mistake
  const r = ingestObservation(db, 1, [offer('c', 300, 'Honda NX650 Dominator')], T(12), true);
  assert.deepEqual(r.outOfScope, []); // b already flagged
  assert.deepEqual(r.removed, ['a']);
  assert.deepEqual(flags().b, [1, null]);
});

test('scope change: server-side changes (query/category) are resolved by the next complete scan', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO items (name, query, created_at) VALUES ('A','a',?)").run(nowIso());
  ingestObservation(db, 1, [offer('a', 1), offer('b', 2), offer('c', 3)], T(0), true);
  setDecision(db, 1, 'a', 'approved', T(1)); setDecision(db, 1, 'b', 'approved', T(1));
  flagOutOfScope(db, 1, T(2), scopeReason); // category changed at T(2); nothing flagged locally
  assert.equal((db.prepare('SELECT COUNT(*) c FROM offer_items WHERE out_of_scope=1').get() as any).c, 0);
  const r = ingestObservation(db, 1, [offer('c', 3), offer('d', 4)], T(3), true); // a,b,… no longer returned by the new search
  assert.deepEqual(r.outOfScope.sort(), ['a', 'b']); assert.deepEqual(r.removed, []);
  assert.equal(itemSeries(db, 1, null).lines.length, 0, 'out-of-scope approved offers leave the graphs');
  // a later scan: they stay flagged (not "removed"), and an offer that returns to scope is restored automatically
  const r2 = ingestObservation(db, 1, [offer('a', 1), offer('c', 3), offer('d', 4)], T(9), true);
  assert.deepEqual(r2.removed, []);
  assert.equal((db.prepare("SELECT out_of_scope o FROM offer_items WHERE offer_id='a'").get() as any).o, 0);
  // genuinely sold afterwards => removed normally
  const r3 = ingestObservation(db, 1, [offer('c', 3), offer('d', 4)], T(15), true);
  assert.deepEqual(r3.removed, ['a']);
});

// ---- API ----
const mkClient = (html: string) => new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: (async () => new Response(html, { status: 200 })) as any });
const post = (app: any, path: string, body: any, method = 'POST') => app.request(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('api: validation (empty query, duplicate name, price order) and create queues a baseline scan', async () => {
  const db = openDb(':memory:');
  const app = createApp(db, mkClient(fx('xr600r_p1')), getMailConfig({}));
  assert.equal((await post(app, '/api/items', { name: 'X', query: '  ' })).status, 400);
  assert.equal((await post(app, '/api/items', { name: '', query: 'x' })).status, 400);
  const ok = await post(app, '/api/items', { name: 'Honda XR600R', query: 'honda xr600r', category_id: 81, require_terms: 'xr600' });
  assert.equal(ok.status, 201);
  const row = db.prepare('SELECT * FROM items WHERE id=1').get() as any;
  assert.equal(row.category_path, 'motoryzacja/motocykle-skutery', 'path derived from category id');
  const dup = await post(app, '/api/items', { name: 'honda xr600r', query: 'other' });
  assert.equal(dup.status, 409); assert.match((await dup.json() as any).error, /already exists/);
  assert.equal((await post(app, '/api/items', { name: 'P', query: 'p', price_min: 500, price_max: 100 })).status, 400);
  await new Promise((r) => setTimeout(r, 400)); // baseline scan runs in the background
  assert.ok((db.prepare('SELECT baseline_at b FROM items WHERE id=1').get() as any).b, 'opening snapshot taken right after save');
  assert.ok((db.prepare('SELECT COUNT(*) c FROM offer_items WHERE item_id=1').get() as any).c > 0);
});

test('api: editing the scope flags stored offers, keeps history; renaming to an existing name is refused', async () => {
  const db = openDb(':memory:');
  const app = createApp(db, mkClient(fx('xr600r_p1')), getMailConfig({}));
  await post(app, '/api/items', { name: 'A', query: 'honda xr600r' });
  await post(app, '/api/items', { name: 'B', query: 'x' });
  await new Promise((r) => setTimeout(r, 500));
  const n = (db.prepare('SELECT COUNT(*) c FROM offer_items WHERE item_id=1').get() as any).c;
  assert.ok(n > 10);
  const res = await (await post(app, '/api/items/1', { require_terms: 'zzzznomatch' }, 'PATCH')).json() as any;
  assert.equal(res.scope_changed, true); assert.equal(res.flagged, n);
  assert.equal((db.prepare('SELECT COUNT(*) c FROM offers').get() as any).c >= n, true);
  const counts = (await (await app.request('/api/items/1')).json() as any).counts;
  assert.equal(counts.out_of_scope, n); assert.equal(counts.pending, 0);
  const view = await (await app.request('/api/items/1/offers?view=scope')).json() as any[];
  assert.equal(view.length, n); assert.equal(view[0].out_of_scope, 1);
  assert.equal(((await (await app.request('/api/items/1/offers?view=pending')).json()) as any[]).length, 0);
  const same = await (await post(app, '/api/items/1', { name: 'A' }, 'PATCH')).json() as any; assert.equal(same.scope_changed, false);
  assert.equal((await post(app, '/api/items/2', { name: 'a' }, 'PATCH')).status, 409);
});

test('api: preview fetches one page, stores nothing, reports filter drops; zero-result pages are flagged', async () => {
  const db = openDb(':memory:');
  const app = createApp(db, mkClient(fx('xr600r_p1')), getMailConfig({}));
  const j = await (await post(app, '/api/preview', { query: 'honda xr600r', require_terms: 'xr600', exclude_terms: 'silnik' })).json() as any;
  assert.equal(j.total, 104); assert.equal(j.fetched, 40); assert.equal(j.kept + j.dropped, 40); assert.ok(j.dropped > 0 && j.results.length <= 12);
  assert.match(j.url, /q-honda-xr600r/); assert.ok(j.dropped_sample[0].reason);
  assert.equal((db.prepare('SELECT COUNT(*) c FROM offers').get() as any).c, 0, 'preview stores nothing');
  assert.equal((await post(app, '/api/preview', { query: '' })).status, 400);
  const empty = createApp(db, mkClient('<script>window.__PRERENDERED_STATE__= ' + JSON.stringify(JSON.stringify({ categories: {} })) + ';</script>'), getMailConfig({}));
  const z = await (await post(empty, '/api/preview', { query: 'nothing' })).json() as any;
  assert.equal(z.total, 0); assert.equal(z.no_listing, true);
  const parsed = await (await post(app, '/api/parse-url', { url: 'https://www.olx.pl/motoryzacja/motocykle-skutery/krakow/q-honda/' })).json() as any;
  assert.deepEqual([parsed.fields.category_id, parsed.fields.location, parsed.category], [81, 'krakow', ['Motoryzacja', 'Motocykle i Skutery']]);
  assert.equal((await post(app, '/api/parse-url', { url: 'https://evil.example/q-x/' })).status, 400);
  const cats = await (await app.request('/api/categories')).json() as any; assert.ok(cats.list.length > 3000);
});
