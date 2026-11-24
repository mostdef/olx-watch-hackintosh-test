import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, nowIso } from '../src/db.ts';
import { parseYear, yearFromTitle, yearFromDescription } from '../src/olx/year.ts';
import { parseListingPage } from '../src/olx/parse.ts';
import { buildSearchUrl, parseSearchUrl, scopeReason } from '../src/olx/search.ts';
import { supportsYear } from '../src/olx/capabilities.ts';
import { CategoryIndex, bundled } from '../src/olx/categories.ts';
import { ingestObservation, setDecision, flagOutOfScope } from '../src/core/ingest.ts';
import { itemSeries } from '../src/core/stats.ts';
import { scrapeItem } from '../src/scraper.ts';
import { OlxClient } from '../src/olx/client.ts';
import { createApp } from '../src/api.ts';
import { getMailConfig } from '../src/mail/config.ts';
import type { ParsedOffer } from '../src/olx/parse.ts';

const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}.html`, import.meta.url), 'utf8');
const idx = new CategoryIndex(bundled());
const resolve = (segs: string[]) => { const r = idx.matchPrefix(segs); return { path: r.category?.path ?? null, id: r.category?.id ?? null, rest: r.rest }; };

test('year parsing: structured attribute wins, then title forms; model numbers / displacement / mileage / prices are not years', () => {
  assert.deepEqual(parseYear({ title: 'Honda XR600R 1989', params: { 'Rok produkcji': '1996' } }), { year: 1996, source: 'attr' });
  const t = (s: string) => yearFromTitle(s);
  assert.equal(t('Honda XR600R 1996'), 1996);
  assert.equal(t('Honda NX650 Dominator rocznik 1998 stan bdb'), 1998);
  assert.equal(t('Honda NX650 96r.'), 1996); assert.equal(t('XR 600 R 91 r'), 1991); assert.equal(t('Suzuki 2005 r.'), 2005);
  assert.equal(t("Yamaha DT125 '96"), 1996); assert.equal(t('Honda XR650R rok 03'), 2003); assert.equal(t('Kawasaki 2001r KLE'), 2001);
  assert.equal(t('Honda NX500 2025'), 2025);
  // must NOT become years
  for (const bad of ['Honda XR600R', 'Honda NX650', 'Yamaha DT125 2-stroke 125', 'CB 1000R', 'CRF50R', 'Honda CB 50 R', 'Honda 2000 km przebiegu', 'cena 2000 zł', 'Honda 1998cc', 'KX125 250cc 2T', 'Suzuki GSX-R 1000', 'XR600R 600cc', 'Honda 2050', 'Honda 1850'])
    assert.equal(t(bad), null, bad);
  assert.equal(t('Honda XR 600 R 1989 / 1992'), 1989, 'first of several wins');
  assert.equal(t('Honda 2005 km 1996'), 1996, 'mileage skipped');
  // description: only an explicit statement
  assert.equal(yearFromDescription('Serwis w 2019, wymiana oleju 2021. Rok produkcji: 1997.'), 1997);
  assert.equal(yearFromDescription('Kupiony w 2019, serwis 2021'), null);
  assert.deepEqual(parseYear({ title: 'Dominator', description: 'Rocznik 2001, stan dobry' }), { year: 2001, source: 'desc' });
  assert.deepEqual(parseYear({ title: 'Dominator' }), { year: null, source: null });
  assert.deepEqual(parseYear({ title: 'x', params: { 'Rok produkcji': 'abc' } }), { year: null, source: null });
});

test('real OLX motorcycle listing: structured year attribute parsed for every ad', () => {
  const p = parseListingPage(fx('nx650_moto'));
  assert.equal(p.offers.length, 40);
  const withYear = p.offers.filter((o) => o.year != null);
  assert.equal(withYear.length, 40); assert.ok(withYear.every((o) => o.yearSource === 'attr' && o.year! >= 1980 && o.year! <= new Date().getFullYear() + 1));
});

test('capability: only motorcycle categories expose the year filter', () => {
  assert.ok(supportsYear('motoryzacja/motocykle-skutery')); assert.ok(supportsYear('motoryzacja/motocykle-skutery/enduro-funbike'));
  assert.ok(!supportsYear('motoryzacja/czesci-motocyklowe')); assert.ok(!supportsYear(null)); assert.ok(!supportsYear('elektronika/gry-konsole'));
});

test('URL builder/parser round trip with the year params (real OLX param search[filter_float_year:from|to])', () => {
  const cfg = { query: 'honda nx650', category_path: 'motoryzacja/motocykle-skutery', location: 'krakow', radius_km: 50, price_min: 3000, price_max: 20000, condition: 'used' as const, year_min: 1992, year_max: 2008 };
  const shown = buildSearchUrl(cfg, 0, { withCondition: true, withYear: true });
  assert.ok(shown.includes('search[filter_float_year:from]=1992') && shown.includes('search[filter_float_year:to]=2008'));
  const p = parseSearchUrl(shown, resolve);
  assert.deepEqual([p.query, p.category_path, p.location, p.radius_km, p.price_min, p.price_max, p.condition, p.year_min, p.year_max, p.extra_params], ['honda nx650', 'motoryzacja/motocykle-skutery', 'krakow', 50, 3000, 20000, 'used', 1992, 2008, null]);
  // one-sided ranges
  assert.deepEqual([parseSearchUrl(buildSearchUrl({ ...cfg, year_max: null }, 0, { withYear: true }), resolve).year_min, parseSearchUrl(buildSearchUrl({ ...cfg, year_min: null }, 0, { withYear: true }), resolve).year_max], [1992, 2008]);
  // scan URL: year sent to OLX only when unknown-year offers are NOT wanted (OLX's filter drops offers without the attribute)
  assert.ok(!buildSearchUrl({ ...cfg, year_unknown_ok: 1 }).includes('filter_float_year'));
  assert.ok(buildSearchUrl({ ...cfg, year_unknown_ok: 0 }).includes('search[filter_float_year:from]=1992'));
  // never for categories without the filter (it would break the result page)
  assert.ok(!buildSearchUrl({ ...cfg, category_path: 'elektronika/gry-konsole' }, 0, { withYear: true }).includes('filter_float_year'));
});

test('scopeReason: year range, one-sided, unknown-year toggle', () => {
  const o = (year: number | null) => ({ title: 'x', price: 1, year });
  const c = { year_min: 1992, year_max: 2008, year_unknown_ok: 1 };
  assert.equal(scopeReason(c, o(2000)), null);
  assert.equal(scopeReason(c, o(1992)), null); assert.equal(scopeReason(c, o(2008)), null);
  assert.equal(scopeReason(c, o(1989)), 'year 1989 < 1992'); assert.equal(scopeReason(c, o(2011)), 'year 2011 > 2008');
  assert.equal(scopeReason(c, o(null)), null, 'unknown kept by default');
  assert.equal(scopeReason({ ...c, year_unknown_ok: 0 }, o(null)), 'year unknown');
  assert.equal(scopeReason({ year_min: 2000 }, o(2020)), null); assert.match(scopeReason({ year_max: 2000 }, o(2020))!, /> 2000/);
  assert.equal(scopeReason({}, o(1950)), null, 'no range => no year filtering at all');
});

const offer = (id: string, year: number | null, extra: Partial<ParsedOffer> = {}): ParsedOffer => ({ id, url: 'u', title: `Honda ${id}`, description: '', price: 1000, currency: 'PLN', negotiable: false, priceLabel: null, location: 'W', sellerType: null, sellerName: null, photos: [], params: {}, createdAt: null, refreshedAt: null, validTo: null, promoted: false, year, yearSource: year ? 'attr' : null, ...extra });
const T = (h: number) => new Date(Date.UTC(2026, 10, 1, h)).toISOString();
function moto() { const db = openDb(':memory:'); db.prepare("INSERT INTO items (name, query, category_path, created_at) VALUES ('M','m','motoryzacja/motocykle-skutery',?)").run(nowIso()); return db; }

test('ingest stores year + source; backfill migration derives it for existing rows', () => {
  const db = moto();
  ingestObservation(db, 1, [offer('a', 1996), offer('b', null)], T(0), true);
  assert.deepEqual(db.prepare('SELECT id, year, year_source FROM offers ORDER BY id').all().map((r: any) => [r.id, r.year, r.year_source]), [['a', 1996, 'attr'], ['b', null, null]]);
  ingestObservation(db, 1, [offer('a', 1997)], T(6), true); assert.equal((db.prepare("SELECT year y FROM offers WHERE id='a'").get() as any).y, 1997);
});

test('changing the year range keeps history: offers outside the new range -> out of scope (graphs), back in when widened/re-approved; unknown toggle', () => {
  const db = moto();
  const all = [offer('old', 1985), offer('mid', 1998), offer('new', 2020), offer('unk', null)];
  ingestObservation(db, 1, all, T(0), true); ingestObservation(db, 1, all, T(6), true);
  for (const id of ['old', 'mid', 'new', 'unk']) setDecision(db, 1, id, 'approved', T(7));
  const hist = () => (db.prepare('SELECT COUNT(*) c FROM price_history').get() as any).c; const before = hist();
  db.prepare('UPDATE items SET year_min=1992, year_max=2008, year_unknown_ok=1 WHERE id=1').run();
  assert.equal(flagOutOfScope(db, 1, T(8), scopeReason), 2); // old (1985) and new (2020)
  const oos = () => (db.prepare('SELECT offer_id FROM offer_items WHERE out_of_scope=1 ORDER BY 1').all() as any[]).map((r) => r.offer_id);
  assert.deepEqual(oos(), ['new', 'old']);
  assert.equal(hist(), before); assert.equal((db.prepare('SELECT COUNT(*) c FROM offers').get() as any).c, 4);
  assert.deepEqual(itemSeries(db, 1, null).lines.map((l) => l.id).sort(), ['mid', 'unk']);
  // owner no longer wants unknown-year offers: unk goes out of scope too
  db.prepare('UPDATE items SET year_unknown_ok=0 WHERE id=1').run(); assert.equal(flagOutOfScope(db, 1, T(9), scopeReason), 1);
  assert.deepEqual(oos(), ['new', 'old', 'unk']);
  // re-approving brings one back
  setDecision(db, 1, 'new', 'approved', T(10)); assert.deepEqual(oos(), ['old', 'unk']);
  assert.deepEqual(itemSeries(db, 1, null).lines.map((l) => l.id).sort(), ['mid', 'new']);
});

test('scan applies the year range locally (unknown kept unless toggled off) on a real motorcycle page', async () => {
  const client = () => new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: (async () => new Response(fx('nx650_moto'), { status: 200 })) as any });
  const years = parseListingPage(fx('nx650_moto')).offers.map((o) => o.year!);
  const expected = years.filter((y) => y >= 2000 && y <= 2010).length; assert.ok(expected > 0 && expected < 40);
  const db = moto(); db.prepare("UPDATE items SET year_min=2000, year_max=2010, max_pages=1 WHERE id=1").run();
  const s = await scrapeItem(db, client(), 1, { photos: false });
  assert.equal(s.found, expected);
  assert.ok((db.prepare('SELECT MIN(year) a, MAX(year) b FROM offers').get() as any).a >= 2000);
});

test('api: year fields validated, ignored outside year-capable categories, preview reports year drops with reasons', async () => {
  const db = openDb(':memory:');
  const app = createApp(db, new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: (async () => new Response(fx('nx650_moto'), { status: 200 })) as any }), getMailConfig({}));
  const post = (path: string, body: any, method = 'POST') => app.request(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post('/api/items', { name: 'A', query: 'a', category_path: 'motoryzacja/motocykle-skutery', year_min: 2010, year_max: 2000 })).status, 400);
  assert.equal((await post('/api/items', { name: 'A', query: 'a', category_path: 'motoryzacja/motocykle-skutery', year_min: 1700 })).status, 400);
  assert.equal((await post('/api/items', { name: 'G', query: 'xbox', category_path: 'elektronika/gry-konsole', year_min: 2000 })).status, 201);
  assert.equal((db.prepare("SELECT year_min y FROM items WHERE name='G'").get() as any).y, null, 'year ignored where OLX has no such filter');
  const pv = await (await post('/api/preview', { query: 'honda nx650', category_path: 'motoryzacja/motocykle-skutery', year_min: 2000, year_max: 2010 })).json() as any;
  assert.ok(pv.dropped > 0 && pv.kept > 0 && pv.kept + pv.dropped === 40);
  assert.ok(pv.dropped_sample.every((o: any) => /^year \d{4} (<|>) \d{4}$/.test(o.reason)), JSON.stringify(pv.dropped_sample.map((o: any) => o.reason)));
  assert.ok(pv.results.every((o: any) => o.year >= 2000 && o.year <= 2010));
  assert.ok(pv.open_url.includes('search[filter_float_year:from]=2000') && !pv.url.includes('filter_float_year'), 'displayed URL has the range; scan URL (unknown kept) does not');
  const pv2 = await (await post('/api/preview', { query: 'honda nx650', category_path: 'motoryzacja/motocykle-skutery', year_min: 2000, year_unknown_ok: 0 })).json() as any;
  assert.ok(pv2.url.includes('search[filter_float_year:from]=2000'));
  const cats = await (await app.request('/api/categories')).json() as any; assert.deepEqual(cats.caps.year_prefixes, ['motoryzacja/motocykle-skutery', 'motoryzacja/samochody']);   // cars verified live (landrover/discovery 270 -> 83 for 2009-2016)
});
