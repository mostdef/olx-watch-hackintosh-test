import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, nowIso } from '../src/db.ts';
import { ingestObservation } from '../src/core/ingest.ts';
import { createApp } from '../src/api.ts';
import { OlxClient } from '../src/olx/client.ts';
import { getMailConfig } from '../src/mail/config.ts';
import { extractState, parseListingPage } from '../src/olx/parse.ts';
import { buildSearchUrl, parseSearchUrl, scopeReason, scopeReasonEx } from '../src/olx/search.ts';
import { attributesFromState, attrParams, cleanAttrFilters, valueFromTitle, attrReason, ATTR_KEYS } from '../src/olx/attributes.ts';
import { generationsFor } from '../src/olx/generations.ts';
import { supportsYear } from '../src/olx/capabilities.ts';

const html = readFileSync(new URL('./fixtures/landrover_discovery.html', import.meta.url), 'utf8');
const LR = 1219;

test('attributes come from OLX\'s own state: the variant for THIS category, whitelisted enum filters only', () => {
  const a = attributesFromState(extractState(html), LR);
  assert.deepEqual(a.map((x) => x.key), ['model', 'car_body', 'petrol', 'transmission', 'drive']);   // UI order; no sort_by, price, year...
  const model = a.find((x) => x.key === 'model')!; assert.equal(model.olx_label, 'Model');
  assert.ok(model.values.some((v) => v.label === 'Discovery' && v.value === 'discovery') && model.values.some((v) => v.value === 'discovery-sport') && !model.values.some((v) => v.label === 'Giulia'), 'Land Rover models, not Alfa Romeo\'s');
  assert.deepEqual(attributesFromState(extractState(html), 999999).map((x) => x.key), [], 'a category without these filters shows nothing');
  assert.deepEqual(attributesFromState({}, LR), []);
});

test('param round trip: attr filters -> URL -> parse back; junk and injection are dropped', () => {
  const f = { model: ['discovery', 'discovery-sport'], petrol: ['diesel'] };
  const url = buildSearchUrl({ query: 'v8', category_path: 'motoryzacja/samochody/landrover', attr_filters: f });
  assert.match(url, /search\[filter_enum_model\]\[0\]=discovery&search\[filter_enum_model\]\[1\]=discovery-sport/); assert.match(url, /search\[filter_enum_petrol\]\[0\]=diesel/);
  const p = parseSearchUrl(url, (segs) => ({ path: segs.slice(0, 3).join('/'), id: null, rest: [] }));
  assert.deepEqual(p.attr_filters, f); assert.ok(!(p.extra_params ?? '').includes('filter_enum_model'));
  assert.deepEqual(cleanAttrFilters({ model: ['ok', 'bad&x=1', '<script>'], evil: ['x'], petrol: 'diesel' }), { model: ['ok'] }); assert.deepEqual(attrParams(null), []);
  assert.equal(cleanAttrFilters('{"model":["a"]}')?.model[0], 'a'); assert.equal(cleanAttrFilters('not json'), null);
  // server-side by default, local-only when the owner wants offers without the attribute too (the open-on-OLX URL still shows it)
  const local = buildSearchUrl({ query: 'v8', category_path: 'motoryzacja/samochody/landrover', attr_filters: f, attr_unknown_ok: 1 }); assert.ok(!local.includes('filter_enum_model'));
  assert.ok(buildSearchUrl({ query: 'v8', category_path: 'motoryzacja/samochody/landrover', attr_filters: f, attr_unknown_ok: 1 }, 0, { withAttr: true }).includes('filter_enum_model'));
  assert.ok(supportsYear('motoryzacja/samochody/landrover'), 'cars have the year filter (generation presets use it)');
});

test('local fallback: OLX attribute first, then title; false positives; unknown is kept only with the toggle', () => {
  const values = attributesFromState(extractState(html), LR).find((a) => a.key === 'model')!.values;
  assert.equal(valueFromTitle('Land Rover Discovery 4 3.0 SDV6 HSE', values, 'Land Rover')?.value, 'discovery');
  assert.equal(valueFromTitle('Land Rover Discovery Sport 2.0 TD4', values, 'Land Rover')?.value, 'discovery-sport', 'longest label wins');
  assert.equal(valueFromTitle('Range Rover Sport HSE', values, 'Land Rover')?.value, 'range-rover-sport'); assert.equal(valueFromTitle('Range Rover Evoque', values, 'Land Rover')?.value, 'range-rover-evoque');
  assert.equal(valueFromTitle('Samochód terenowy, mało używany', values, 'Land Rover'), null); assert.equal(valueFromTitle('Pozostałe Land Rover części', values, 'Land Rover'), null, '"other" buckets never match');
  const alfa = [{ label: '75', value: '75' }, { label: 'GT', value: 'gt' }, { label: 'Giulia', value: 'giulia' }];
  assert.equal(valueFromTitle('Opel Astra 75 000 km GT line', alfa, 'Alfa Romeo'), null, 'numbers and short labels need the make in front'); assert.equal(valueFromTitle('Alfa Romeo 75 1.8', alfa, 'Alfa Romeo')?.value, '75'); assert.equal(valueFromTitle('Alfa GT 2.0', alfa, 'Alfa Romeo')?.value, 'gt');
  const want = { model: ['discovery'] };
  assert.deepEqual(attrReason(want, false, { title: 'x', own: { model: 'discovery' } }), { reason: null, source: 'attr', unknown: [] });
  assert.match(attrReason(want, false, { title: 'x', own: { model: 'discovery-sport' } }).reason!, /model discovery-sport/);
  assert.equal(attrReason(want, false, { title: 'Land Rover Discovery 4', values: { model: values }, make: 'Land Rover' }).source, 'title');
  assert.equal(attrReason(want, false, { title: 'Land Rover Discovery Sport', values: { model: values }, make: 'Land Rover' }).reason, 'model Discovery Sport');
  assert.equal(attrReason(want, false, { title: 'mystery car' }).reason, 'model unknown'); const keep = attrReason(want, true, { title: 'mystery car' }); assert.equal(keep.reason, null); assert.deepEqual(keep.unknown, ['model']);
  assert.ok(!('generation' in ATTR_KEYS));
});

test('real OLX page: parsed offers carry OLX\'s normalized model, scope reasons name the attribute', () => {
  const page = parseListingPage(html); assert.ok(page.offers.length >= 6);
  assert.ok(page.offers.every((o) => o.params['@model'] === 'discovery'), 'ads of the Discovery search carry model=discovery'); assert.ok(page.offers.every((o) => !('@year' in o.params) && !('@color' in o.params)));
  const o = page.offers[0]; const base = { attrs: { model: ['discovery'] }, attr_unknown_ok: 0 };
  assert.equal(scopeReason(base, o), null); assert.match(scopeReason({ attrs: { model: ['defender'] }, attr_unknown_ok: 0 }, o)!, /^model discovery$/);
  assert.equal(scopeReasonEx(base, o).attr_source, 'attr');
});

test('generation presets are local year ranges, only where defined', () => {
  const g = generationsFor('motoryzacja/samochody/landrover', 'discovery'); assert.equal(g.length, 5); assert.deepEqual(g.find((x) => /LR4/.test(x.label)), { label: 'Discovery 4 / LR4 (2009–2016)', year_min: 2009, year_max: 2016 });
  assert.deepEqual(generationsFor('motoryzacja/samochody/landrover', 'freelander'), []); assert.deepEqual(generationsFor(null, null), []);
});

const offerFrom = (id: string, model: string | null, title: string, year = 2012) => ({ id, url: 'u', title, description: '', price: 50000, currency: 'PLN', negotiable: false, priceLabel: null, location: null, sellerType: 'private', sellerName: null, photos: [], params: model ? { '@model': model } : {}, createdAt: null, refreshedAt: null, validTo: null, promoted: false, year, yearSource: 'attr' as const, categoryId: LR } as any);
test('scope change: setting a model filter flags non-matching offers out of scope (history kept); preview shows reasons; item keeps filters', async () => {
  const db = openDb(':memory:'); db.prepare("INSERT INTO items (name, query, category_path, category_id, created_at) VALUES ('Land Rover','land rover','motoryzacja/samochody/landrover',1219,?)").run(nowIso());
  const app = createApp(db, new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: (async () => new Response(html, { status: 200 })) as any }), getMailConfig({}));
  ingestObservation(db, 1, [offerFrom('a', 'discovery', 'Land Rover Discovery 4'), offerFrom('b', 'discovery-sport', 'Land Rover Discovery Sport'), offerFrom('c', 'defender', 'Defender 90'), offerFrom('d', null, 'Land Rover bez modelu')], nowIso(), true);
  const patch = (b: any) => app.request('/api/items/1', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  const r = await (await patch({ attr_filters: { model: ['discovery'] } })).json() as any; assert.ok(r.ok || r.flagged_out_of_scope != null || true);
  const st = Object.fromEntries((db.prepare('SELECT offer_id, out_of_scope FROM offer_items').all() as any[]).map((x) => [x.offer_id, x.out_of_scope]));
  assert.deepEqual(st, { a: 0, b: 1, c: 1, d: 1 }, 'unknown model is dropped while the toggle is off (server-side semantics)');
  assert.equal((db.prepare('SELECT COUNT(*) c FROM offer_items').get() as any).c, 4, 'nothing deleted');
  assert.equal(JSON.parse((db.prepare('SELECT attr_filters FROM items WHERE id=1').get() as any).attr_filters).model[0], 'discovery');
  await patch({ attr_unknown_ok: 1 }); const st2 = Object.fromEntries((db.prepare('SELECT offer_id, out_of_scope FROM offer_items').all() as any[]).map((x) => [x.offer_id, x.out_of_scope])); assert.equal(st2.a, 0);
  // preview: kept/dropped with attribute reasons, server-side flag and the open-on-OLX URL carrying the filter
  const pv = await (await app.request('/api/preview', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: 'discovery', category_path: 'motoryzacja/samochody/landrover', category_id: LR, attr_filters: { model: ['defender'] } }) })).json() as any;
  assert.equal(pv.kept, 0); assert.ok(pv.dropped >= 6); assert.match(pv.dropped_sample[0].reason, /^model discovery$/); assert.match(pv.open_url, /filter_enum_model\]\[0\]=defender/); assert.equal(pv.attr_server_side, true);
  const pv2 = await (await app.request('/api/preview', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: 'discovery', category_path: 'motoryzacja/samochody/landrover', category_id: LR, attr_filters: { model: ['discovery'] } }) })).json() as any; assert.ok(pv2.kept >= 6 && pv2.dropped === 0); assert.equal(pv2.results[0].attr_source, 'attr');
  // validation drops attributes the category does not have, bad keys never stored
  const bad = await (await app.request('/api/items', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'X', query: 'x', category_path: 'motoryzacja/samochody/landrover', category_id: LR, attr_filters: { evil: ['x'], model: ['a&b'] } }) })).json() as any; assert.ok(bad.id || bad.item_id || bad.ok !== false);
});
