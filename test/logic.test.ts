import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, nowIso } from '../src/db.ts';
import { ingestObservation, setDecision } from '../src/core/ingest.ts';
import { computeSeries, itemSeries, priceAt, median } from '../src/core/stats.ts';
import { recentChanges } from '../src/core/changes.ts';
import { OlxClient, BlockedError } from '../src/olx/client.ts';
import { scrapeItem } from '../src/scraper.ts';
import type { ParsedOffer } from '../src/olx/parse.ts';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const offer = (id: string, price: number | null, extra: Partial<ParsedOffer> = {}): ParsedOffer => ({
  id, url: `https://www.olx.pl/d/oferta/${id}.html`, title: `Offer ${id}`, description: '', price, currency: 'PLN', negotiable: false,
  priceLabel: null, location: 'Warszawa', sellerType: 'private', sellerName: 'x', photos: [], params: {}, createdAt: null, refreshedAt: null, validTo: null, promoted: false, ...extra,
});
const T = (h: number) => new Date(Date.UTC(2026, 10, 1, h)).toISOString();
function setup() {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO items (name, query, created_at) VALUES ('A','a',?), ('B','b',?)").run(nowIso(), nowIso());
  return db;
}
const link = (db: any, item: number, id: string) => db.prepare('SELECT * FROM offer_items WHERE item_id=? AND offer_id=?').get(item, id);

test('new offers land pending; each observation adds a price_history row', () => {
  const db = setup();
  const r = ingestObservation(db, 1, [offer('1', 1000), offer('2', 2000)], T(0), true);
  assert.deepEqual(r.newOffers, ['1', '2']);
  assert.equal(link(db, 1, '1').status, 'pending');
  ingestObservation(db, 1, [offer('1', 1000), offer('2', 2000)], T(6), true);
  assert.equal((db.prepare('SELECT COUNT(*) c FROM price_history WHERE offer_id=?').get('1') as any).c, 2);
});

test('price change detected and offer price updated', () => {
  const db = setup();
  ingestObservation(db, 1, [offer('1', 1000)], T(0), true);
  const r = ingestObservation(db, 1, [offer('1', 900)], T(6), true);
  assert.deepEqual(r.priceChanges, [{ offerId: '1', from: 1000, to: 900 }]);
  assert.equal((db.prepare('SELECT price FROM offers WHERE id=1').get() as any).price, 900);
  assert.equal(r.newOffers.length, 0);
});

test('not-seen offers are marked removed only on complete runs; reappearing clears it', () => {
  const db = setup();
  ingestObservation(db, 1, [offer('1', 1), offer('2', 2)], T(0), true);
  let r = ingestObservation(db, 1, [offer('1', 1)], T(6), false);
  assert.deepEqual(r.removed, [], 'incomplete run must not remove');
  r = ingestObservation(db, 1, [offer('1', 1)], T(12), true);
  assert.deepEqual(r.removed, ['2']);
  assert.equal(link(db, 1, '2').removed_at, T(12));
  r = ingestObservation(db, 1, [offer('1', 1), offer('2', 2)], T(18), true);
  assert.deepEqual(r.reappeared, ['2']);
  assert.equal(link(db, 1, '2').removed_at, null);
});

test('approve / reject / reset is reversible and per item; rejected offers do not return as pending', () => {
  const db = setup();
  ingestObservation(db, 1, [offer('1', 1)], T(0), true);
  ingestObservation(db, 2, [offer('1', 1)], T(0), true); // same offer found by another item
  assert.ok(setDecision(db, 1, '1', 'rejected', T(1)));
  ingestObservation(db, 1, [offer('1', 1)], T(6), true);
  assert.equal(link(db, 1, '1').status, 'rejected', 'stays rejected after being seen again');
  assert.equal(link(db, 2, '1').status, 'pending', 'other item unaffected');
  setDecision(db, 1, '1', 'approved', T(7));
  assert.equal(link(db, 1, '1').status, 'approved');
  setDecision(db, 1, '1', 'pending');
  assert.equal(link(db, 1, '1').decided_at, null);
  assert.equal(setDecision(db, 1, 'nope', 'approved'), false);
});

test('stats: only approved offers feed series; min/median/avg over active priced offers', () => {
  const db = setup();
  const obs = (h: number, ps: Record<string, number>) => ingestObservation(db, 1, Object.entries(ps).map(([id, p]) => offer(id, p)), T(h), true);
  obs(0, { a: 100, b: 200, c: 9999 });
  obs(6, { a: 90, b: 200, c: 9999 });
  obs(12, { a: 90, c: 9999 }); // b sold
  setDecision(db, 1, 'a', 'approved'); setDecision(db, 1, 'b', 'approved'); setDecision(db, 1, 'c', 'rejected');
  const { series, lines } = itemSeries(db, 1, null);
  assert.equal(series.length, 3);
  assert.deepEqual(series.map((p) => [p.min, p.median, p.avg, p.count]), [[100, 150, 150, 2], [90, 145, 145, 2], [90, 90, 90, 1]]);
  assert.equal(lines.length, 2);
  assert.ok(!lines.some((l) => l.id === 'c'), 'rejected offer excluded');
  // unapproving b removes it from history retroactively
  setDecision(db, 1, 'b', 'pending');
  assert.deepEqual(itemSeries(db, 1, null).series.map((p) => p.count), [1, 1, 1]);
});

test('stats: range filter keeps one carry-in point; empty items give empty series', () => {
  const db = setup();
  for (const h of [0, 6, 12, 18]) ingestObservation(db, 1, [offer('a', 100 + h)], T(h), true);
  setDecision(db, 1, 'a', 'approved');
  const s = itemSeries(db, 1, Date.parse(T(10))).series;
  assert.deepEqual(s.map((p) => p.t), [Date.parse(T(6)), Date.parse(T(12)), Date.parse(T(18))]);
  assert.deepEqual(itemSeries(db, 2, null), { series: [], lines: [] });
});

test('stats helpers', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  const o = { id: 'x', title: '', firstSeen: 10, removedAt: 50, points: [{ t: 10, price: 5 }, { t: 30, price: 7 }] };
  assert.equal(priceAt(o, 5), null);
  assert.equal(priceAt(o, 20), 5);
  assert.equal(priceAt(o, 40), 7);
  assert.equal(priceAt(o, 50), null);
  assert.deepEqual(computeSeries([o], [20])[0], { t: 20, min: 5, median: 5, avg: 5, count: 1 });
  assert.equal(computeSeries([{ ...o, points: [{ t: 10, price: null }] }], [20])[0].count, 0);
});

test('price-change feed: approved offers only, drops and rises, newest first', () => {
  const db = setup();
  const obs = (h: number, ps: Record<string, number>) => ingestObservation(db, 1, Object.entries(ps).map(([id, p]) => offer(id, p)), T(h), true);
  obs(0, { a: 1000, b: 500, c: 300 }); obs(6, { a: 800, b: 500, c: 250 }); obs(12, { a: 800, b: 600, c: 250 });
  setDecision(db, 1, 'a', 'approved'); setDecision(db, 1, 'b', 'approved');
  const ch = recentChanges(db, null, 10);
  assert.deepEqual(ch.map((c) => [c.offerId, c.from, c.to, Math.round(c.pct)]), [['b', 500, 600, 20], ['a', 1000, 800, -20]]);
  assert.equal(recentChanges(db, T(10), 10).length, 1);
});

// --- scraper end-to-end with a stubbed fetch serving real fixtures ---
const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}.html`, import.meta.url), 'utf8');
const mkClient = (fetchImpl: any) => new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl });

test('scrapeItem: stores filtered offers, caps pages, flags partial', async () => {
  const db = setup();
  db.prepare("UPDATE items SET query='honda xr600r', require_terms='xr600', max_pages=2 WHERE id=1").run();
  const urls: string[] = [];
  const client = mkClient(async (u: string) => { urls.push(u); return new Response(u.includes('page=2') ? fx('xr600r_p2') : fx('xr600r_p1'), { status: 200 }); });
  const s = await scrapeItem(db, client, 1, { photos: false });
  assert.equal(urls.length, 2);
  assert.match(urls[1], /page=2/);
  assert.equal(s.status, 'partial'); // 3 pages exist, cap 2 => cannot detect removals
  assert.ok(s.found > 0 && s.found === s.newOffers);
  assert.equal((db.prepare("SELECT COUNT(*) c FROM offer_items WHERE status='pending'").get() as any).c, s.found);
  const again = await scrapeItem(db, client, 1, { photos: false });
  assert.equal(again.newOffers, 0);
  assert.equal(again.removed, 0);
});

test('scrapeItem: 403 is reported as blocked and stores nothing', async () => {
  const db = setup();
  const client = mkClient(async () => new Response('<h1>403 ERROR</h1>', { status: 403 }));
  const s = await scrapeItem(db, client, 1, { photos: false });
  assert.equal(s.status, 'blocked');
  assert.match(s.message!, /403/);
  assert.equal((db.prepare('SELECT COUNT(*) c FROM offers').get() as any).c, 0);
  assert.equal((db.prepare('SELECT status FROM scrape_runs').get() as any).status, 'blocked');
});

test('scrapeItem: unparseable page reports layout change, not a crash', async () => {
  const db = setup();
  const client = mkClient(async () => new Response('<html>hello</html>', { status: 200 }));
  const s = await scrapeItem(db, client, 1, { photos: false });
  assert.equal(s.status, 'error');
  assert.match(s.message!, /layout changed/);
});

test('client rate limits between requests', async () => {
  let n = 0;
  const c = new OlxClient({ minDelayMs: 80, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: (async () => { n++; return new Response('x'); }) as any });
  const t0 = Date.now();
  await c.getHtml('https://www.olx.pl/a'); await c.getHtml('https://www.olx.pl/b');
  assert.ok(Date.now() - t0 >= 75, 'second request delayed');
  assert.equal(n, 2);
});

test('client caches pages within TTL', async () => {
  let n = 0;
  const c = new OlxClient({ minDelayMs: 0, cacheTtlMs: 60_000, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: (async () => { n++; return new Response('<html>ok __PRERENDERED_STATE__</html>'); }) as any });
  await c.getHtml('https://www.olx.pl/a'); const second = await c.getHtml('https://www.olx.pl/a');
  assert.equal(n, 1); assert.ok(second.cached);
});

test('offer lines are clipped to the range with a carry-in point', async () => {
  const { clipToRange } = await import('../src/core/stats.ts');
  assert.deepEqual(clipToRange([[1, 10], [5, 20], [9, 30]], 6), [[6, 20], [9, 30]]);
  assert.deepEqual(clipToRange([[7, 10]], 6), [[7, 10]]);
  assert.deepEqual(clipToRange([[1, 10]], null), [[1, 10]]);
});

test('seed: NX650/NX500/Rolex items, legacy Dominator item retired, tight filters', async () => {
  const { seedItems, SEED_ITEMS } = await import('../src/seed.ts');
  const { matchesFilter } = await import('../src/olx/search.ts');
  const db = openDb(':memory:');
  db.prepare("INSERT INTO items (name, query, created_at) VALUES ('Honda Dominator NSX','honda dominator',?)").run(nowIso());
  seedItems(db);
  const names = (db.prepare('SELECT name FROM items').all() as any[]).map((r) => r.name);
  assert.ok(!names.includes('Honda Dominator NSX'));
  for (const n of ['Honda NX650 Dominator', 'Honda NX500', 'Rolex Explorer II']) assert.ok(names.includes(n), n);
  assert.equal(seedItems(db), 0, 'idempotent');
  const f = (n: string) => SEED_ITEMS.find((s) => s.name === n)! as any;
  const ok = (n: string, t: string) => matchesFilter({ require: f(n).require_terms, exclude: f(n).exclude_terms }, t);
  assert.ok(ok('Honda NX650 Dominator', 'Honda NX 650 Dominator 2001, w oryginalnym kolorze'));
  assert.ok(!ok('Honda NX650 Dominator', 'Honda NX650 owiewki + szyba'));
  assert.ok(ok('Honda NX500', 'Honda NX500 2024 salon PL'));
  assert.ok(!ok('Honda NX500', 'Honda NX500 klocki hamulcowe'));
  assert.ok(ok('Rolex Explorer II', 'Rolex Explorer II 216570 white, komplet'));
  assert.ok(!ok('Rolex Explorer II', 'Rolex Explorer II REPLIKA AAA'));
  assert.ok(!ok('Rolex Explorer II', 'Pasek do Rolex Explorer II'));
  assert.ok(!ok('Rolex Explorer II', 'Rolex Submariner 116610'));
  assert.ok(!ok('Rolex Explorer II', 'Zegarek Explorer II typ 16570'));
  // a retired item with owner decisions is kept
  const db2 = openDb(':memory:');
  db2.prepare("INSERT INTO items (name, query, created_at) VALUES ('Honda Dominator NSX','x',?)").run(nowIso());
  ingestObservation(db2, 1, [offer('9', 1)], T(0), true); setDecision(db2, 1, '9', 'approved');
  seedItems(db2);
  assert.ok((db2.prepare("SELECT 1 FROM items WHERE name='Honda Dominator NSX'").get()));
});

test('opening snapshot: first stored pass sets baseline_at once; distribution of approved offers at opening vs now', async () => {
  const { itemDistribution } = await import('../src/core/stats.ts');
  const db = setup();
  assert.equal((db.prepare('SELECT baseline_at FROM items WHERE id=1').get() as any).baseline_at, null);
  ingestObservation(db, 1, [], T(0), true); // empty pass does not count
  assert.equal((db.prepare('SELECT baseline_at FROM items WHERE id=1').get() as any).baseline_at, null);
  ingestObservation(db, 1, [offer('a', 100), offer('b', 200), offer('c', 300), offer('d', 400)], T(1), true);
  ingestObservation(db, 1, [offer('a', 90), offer('b', 200), offer('c', 300), offer('e', 1000)], T(7), true);
  assert.equal((db.prepare('SELECT baseline_at FROM items WHERE id=1').get() as any).baseline_at, T(1));
  for (const id of ['a', 'b', 'c', 'd', 'e']) setDecision(db, 1, id, 'approved');
  const d = itemDistribution(db, 1);
  assert.equal(d.opening!.count, 4);
  assert.deepEqual([d.opening!.min, d.opening!.median, d.opening!.max], [100, 250, 400]);
  assert.deepEqual(d.now!.prices, [90, 200, 300, 1000]); // d gone, e new
  assert.equal(itemDistribution(db, 2).opening, null);
});

test('digest: new offers (excl. opening snapshot), price changes, removed, pending counts, html', async () => {
  const { buildDigest, renderDigestHtml, parseSince } = await import('../src/core/digest.ts');
  process.env.BASE_URL = 'https://mac.tail1234.ts.net/';
  const db = setup();
  ingestObservation(db, 1, [offer('a', 100), offer('b', 200)], T(0), true); // opening
  ingestObservation(db, 1, [offer('a', 80), offer('c', 50, { title: 'New <b>one</b>', photos: ['https://img/1.jpg'] })], T(6), true); // a drops, b gone, c new
  setDecision(db, 1, 'a', 'approved');
  ingestObservation(db, 1, [offer('a', 80), offer('c', 50, { title: 'New <b>one</b>', photos: ['https://img/1.jpg'] }), offer('r', 5)], T(12), true);
  setDecision(db, 1, 'r', 'rejected');
  const d = buildDigest(db, T(3));
  assert.equal(d.base_url, 'https://mac.tail1234.ts.net');
  const it = d.items[0];
  assert.deepEqual(it.new_offers.map((o) => o.id), ['c']); // r rejected
  assert.equal(it.new_offers[0].app_url, 'https://mac.tail1234.ts.net/#/offer/c');
  assert.equal(it.new_offers[0].photo_remote_url, 'https://img/1.jpg');
  assert.deepEqual(it.price_changes.map((c) => [c.offer_id, c.from, c.to]), [['a', 100, 80]]);
  assert.deepEqual(it.removed.map((o) => o.id), ['b']);
  assert.equal(it.pending_review, 2); // c + the gone-but-undecided offer: one rule everywhere (PENDING_SQL in core/alerts.ts); gone offers count until decided
  assert.equal(d.totals.new_offers, 1);
  assert.equal(buildDigest(db, T(0)).items[0].new_offers.length, 1, 'opening snapshot offers are not "new"');
  assert.equal(buildDigest(db, T(20)).totals.price_changes, 0);
  const html = renderDigestHtml(d);
  assert.match(html, /New &lt;b&gt;one&lt;\/b&gt;/);
  assert.match(html, /https:\/\/mac\.tail1234\.ts\.net\/#\/offer\/c/);
  assert.ok(!/<script/i.test(html));
  assert.throws(() => parseSince('nonsense'));
  delete process.env.BASE_URL;
});

test('api: digest / new / digest.html endpoints answer and validate since', async () => {
  const { createApp } = await import('../src/api.ts');
  const db = setup();
  ingestObservation(db, 1, [offer('a', 100)], T(0), true);
  ingestObservation(db, 1, [offer('b', 100)], T(6), true);
  const app = createApp(db, mkClient(async () => new Response('')));
  const j = await (await app.request('/api/new?since=' + encodeURIComponent(T(3)))).json() as any;
  assert.equal(j.count, 1); assert.equal(j.offers[0].item_name, 'A');
  assert.equal((await app.request('/api/digest?since=bad')).status, 400);
  const h = await app.request('/api/digest.html?since=' + encodeURIComponent(T(3)));
  assert.match(h.headers.get('content-type')!, /html/);
  assert.match(await h.text(), /Offer b/);
  assert.equal((await app.request('/api/digest')).status, 200);
});
