import test from 'node:test';
import assert from 'node:assert/strict';
import { buildVintedSearchUrl } from '../src/vinted/search.ts';

test('buildVintedSearchUrl: query, price range, pagination', () => {
  assert.equal(buildVintedSearchUrl({ query: 'iphone 11' }), 'https://www.vinted.pl/catalog?search_text=iphone+11&order=newest_first');
  const u = new URL(buildVintedSearchUrl({ query: 'kurtka', price_min: 10, price_max: 200 }, 2));
  assert.equal(u.searchParams.get('search_text'), 'kurtka');
  assert.equal(u.searchParams.get('price_from'), '10');
  assert.equal(u.searchParams.get('price_to'), '200');
  assert.equal(u.searchParams.get('page'), '3');
  assert.equal(u.searchParams.get('order'), 'newest_first');
});

test('buildVintedSearchUrl: page 0 omits the page param', () => {
  const u = new URL(buildVintedSearchUrl({ query: 'x' }, 0));
  assert.equal(u.searchParams.has('page'), false);
});

test('buildVintedSearchUrl: no price bounds -> no price params', () => {
  const u = new URL(buildVintedSearchUrl({ query: 'x', price_min: null, price_max: null }));
  assert.equal(u.searchParams.has('price_from'), false);
  assert.equal(u.searchParams.has('price_to'), false);
});
