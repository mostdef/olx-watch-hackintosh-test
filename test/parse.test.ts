import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseListingPage, ParseError, htmlToText } from '../src/olx/parse.ts';
import { buildSearchUrl, matchesFilter, slugify } from '../src/olx/search.ts';

const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}.html`, import.meta.url), 'utf8');

test('parses a real OLX listing page (XR600R, page 1)', () => {
  const p = parseListingPage(fx('xr600r_p1'));
  assert.equal(p.page, 0);
  assert.equal(p.totalPages, 3);
  assert.equal(p.totalElements, 104);
  assert.equal(p.offers.length, 40);
  const first = p.offers[0];
  assert.equal(first.id, '1087363500');
  assert.equal(first.title, 'Silnik Honda XL600R XR600 PD04');
  assert.equal(first.price, 3300);
  assert.equal(first.currency, 'PLN');
  assert.equal(first.sellerType, 'private');
  assert.match(first.url, /^https:\/\/www\.olx\.pl\/d\/oferta\//);
  assert.equal(first.location, 'Wielkopolskie, Ostrów Wielkopolski');
  assert.equal(first.photos.length, 10);
  assert.match(first.photos[0], /olxcdn\.com/);
  assert.ok(first.description.includes('kompletną jednostkę napędową'));
  assert.ok(!first.description.includes('<br'), 'html stripped from description');
  assert.equal(first.params['Stan'], 'Używane');
});

test('every offer has id, url, title; ids unique', () => {
  for (const f of ['xr600r_p1', 'xr600r_p2', 'helix_lt', 'xbox_seriesx', 'nomatch']) {
    const p = parseListingPage(fx(f));
    assert.ok(p.offers.length > 0, f);
    assert.equal(new Set(p.offers.map((o) => o.id)).size, p.offers.length, f + ' unique');
    for (const o of p.offers) { assert.ok(o.id && o.url && o.title, f); assert.ok(o.price === null || o.price >= 0); }
  }
});

test('offers without a numeric price parse to price=null (swap / free / ask)', () => {
  const p = parseListingPage(fx('helix_lt'));
  const none = p.offers.filter((o) => o.price === null);
  assert.ok(none.length > 0);
  assert.ok(p.offers.some((o) => o.price !== null));
});

test('promoted entries are flagged and deduped by id', () => {
  const p = parseListingPage(fx('xbox_seriesx'));
  assert.ok(p.offers.some((o) => o.promoted));
  assert.ok(p.offers.length <= 52);
});

test('page 2 reports page index 1', () => {
  assert.equal(parseListingPage(fx('xr600r_p2')).page, 1);
});

test('non-OLX / challenge pages raise ParseError', () => {
  assert.throws(() => parseListingPage('<html><body>Access denied</body></html>'), ParseError);
  assert.throws(() => parseListingPage('<script>window.__PRERENDERED_STATE__= "{not json";</script>'), ParseError);
});

test('htmlToText', () => {
  assert.equal(htmlToText('a<br />b &amp; c<br/><br/><br/><br/>d'), 'a\nb & c\n\nd');
});

test('search URL building', () => {
  assert.equal(slugify('Łódź Line 6 Helix®'), 'lodz-line-6-helix');
  assert.equal(buildSearchUrl({ query: 'honda xr600r' }), 'https://www.olx.pl/oferty/q-honda-xr600r/?search[order]=created_at:desc');
  assert.equal(
    buildSearchUrl({ query: 'xbox series x', category_path: '/elektronika/gry-konsole/', price_min: 1000, price_max: 2500 }, 2),
    'https://www.olx.pl/elektronika/gry-konsole/q-xbox-series-x/?search[order]=created_at:desc&search[filter_float_price:from]=1000&search[filter_float_price:to]=2500&page=3');
  assert.match(buildSearchUrl({ query: 'x', search_url: 'https://www.olx.pl/motoryzacja/q-dominator/?search[filter_enum_state][0]=used' }), /q-dominator.*filter_enum_state\]\[0\]=used.*order/);
  assert.throws(() => buildSearchUrl({ query: 'x', search_url: 'https://evil.example/q-x/' }));
});

test('text filter: require / exclude with alternatives, ignoring spaces and case', () => {
  assert.ok(matchesFilter({ require: 'xr600' }, 'Honda XR 600 R 1996'));
  assert.ok(matchesFilter({ require: 'xr600' }, 'honda xr-600r'));
  assert.ok(!matchesFilter({ require: 'xr600' }, 'iPhone XR 64GB'));
  assert.ok(matchesFilter({ require: 'helix' , exclude: 'helixlt|helixrack' }, 'Line 6 Helix Floor'));
  assert.ok(!matchesFilter({ require: 'helix', exclude: 'helixlt|helixrack' }, 'Line 6 Helix LT jak nowy'));
  assert.ok(matchesFilter({ require: 'princeton, reverb' }, 'Fender Princeton Reverb', ''));
  assert.ok(!matchesFilter({ require: 'princeton, reverb' }, 'Fender Princeton', ''));
  assert.ok(matchesFilter({}, 'anything'));
  // require also looks at description
  assert.ok(matchesFilter({ require: 'dominator' }, 'Motocykl Honda', 'Legendarny Dominator NX650'));
});

test('real data: XR600 filter drops most fuzzy OLX matches', () => {
  const p = parseListingPage(fx('xr600r_p2'));
  const kept = p.offers.filter((o) => matchesFilter({ require: 'xr600' }, o.title, o.description));
  assert.ok(kept.length < p.offers.length / 2, `kept ${kept.length}/${p.offers.length}`);
});
