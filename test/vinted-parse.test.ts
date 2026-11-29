import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extractFlightText, extractJsonValue, hasNextPage, mapItem, parseListingPage } from '../src/vinted/parse.ts';
import { ParseError } from '../src/olx/parse.ts';

const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}.html`, import.meta.url), 'utf8');

test('parseListingPage reads the real Vinted catalog page shape: 3 items, prices, photos, condition/brand', () => {
  const page = parseListingPage(fx('vinted_iphone_p1'));
  assert.equal(page.offers.length, 3);
  const [iphone11, iphone16, kurtka] = page.offers;

  assert.equal(iphone11.id, 'vinted-11004728250');
  assert.equal(iphone11.url, 'https://www.vinted.pl/items/11004728250-iphone-11');
  assert.equal(iphone11.title, 'Iphone 11');
  assert.equal(iphone11.price, 300);
  assert.equal(iphone11.currency, 'PLN');
  assert.equal(iphone11.sellerType, 'private');
  assert.deepEqual(iphone11.photos, ['https://images1.vinted.net/t/05_00a00_x/f800/ff39f1be.webp?s=bbb']);
  assert.equal(iphone11.params['Stan'], 'Bardzo dobry');
  assert.equal(iphone11.params['Marka'], 'Apple');
  assert.equal(iphone11.params['Model'], 'iPhone 11');
  assert.equal(iphone11.source, 'vinted');
  assert.match(iphone11.description, /Marka: Apple/);

  assert.equal(iphone16.price, 1997);
  assert.equal(iphone16.sellerType, 'business');
  assert.equal(iphone16.photos.length, 2, 'all catalog photos are kept, not just the main one');
  assert.equal(iphone16.promoted, true);

  // a title containing literal brackets must not desync the bracket-depth scanner
  assert.equal(kurtka.title, 'Kurtka [NOWA] rozm. M');
  assert.equal(kurtka.price, 45);
  assert.equal(kurtka.params['Marka'], 'Nike');

  assert.equal(page.hasNext, true);
});

test('hasNextPage reflects the pagination nav\'s next-page aria-disabled attribute', () => {
  assert.equal(hasNextPage(fx('vinted_iphone_p1')), true);
  assert.equal(hasNextPage(fx('vinted_iphone_lastpage')), false);
  const last = parseListingPage(fx('vinted_iphone_lastpage'));
  assert.equal(last.hasNext, false);
  assert.equal(last.offers.length, 3);
});

test('an empty result set parses to zero offers, not a parse error', () => {
  const page = parseListingPage(fx('vinted_noresults'));
  assert.deepEqual(page.offers, []);
  assert.equal(page.hasNext, false);
});

test('missing flight data throws ParseError (loudly, not silently wrong) rather than crashing some other way', () => {
  assert.throws(() => parseListingPage('<html><body>not vinted at all</body></html>'), ParseError);
  assert.throws(() => extractFlightText('<html></html>'), ParseError);
});

test('a layout change (marker missing) throws ParseError instead of silently returning nothing', () => {
  const html = `<script>self.__next_f.push([1,${JSON.stringify('0:' + JSON.stringify({ somethingElse: true }))}])</script>`;
  assert.throws(() => parseListingPage(html), ParseError);
});

test('extractJsonValue is string/escape-aware: brackets inside a string value do not end the scan early', () => {
  const s = '{"a":"[not the end]","b":[1,2,3]}';
  assert.equal(extractJsonValue(s, 0), s);
});

test('mapItem tolerates missing optional fields (no user, no photos, no price) without throwing', () => {
  const o = mapItem({ id: 1, productItem: { id: 1, title: 'Coś', url: '/items/1-cos' } } as any);
  assert.equal(o.id, 'vinted-1');
  assert.equal(o.price, null);
  assert.deepEqual(o.photos, []);
  assert.equal(o.sellerType, null);
});
