import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore plain browser module
import { suggestExcludeWords } from '../public/suggest.js';

test('exclude suggestions come from the rejected titles only, never from the item\'s own words, filler, numbers or approved offers', () => {
  const rejected = ['Sprzedam obudowę Xbox Series X 2020 czarna uszkodzona', 'Xbox Series X pad kontroler zepsuty', 'Etui na konsolę Xbox Series X + gry'];
  const r = suggestExcludeWords(rejected, { query: 'xbox series x', name: 'Xbox Series X', approved: ['Xbox Series X 1TB komplet z padem'] });
  const all = r.groups.flatMap((g: any) => g.words);
  assert.ok(all.includes('uszkodzona') && all.includes('obudowę') && all.includes('zepsuty') && all.includes('etui'));
  assert.ok(!all.some((w: string) => /^(xbox|series|x|sprzedam|2020)$/.test(w)), 'own words, filler and bare numbers never offered');
  const r2 = suggestExcludeWords(rejected, { query: 'xbox series x', approved: ['Xbox Series X kontroler oryginalny'] }); assert.ok(!r2.groups.flatMap((g: any) => g.words).includes('kontroler'), 'a word seen in an approved offer is not offered (it would drop good offers)'); assert.ok(all.includes('kontroler'), 'without that approval it is');
  assert.equal(r.groups[0].title, 'Etui na konsolę Xbox Series X + gry', 'newest reject first');
  const again = suggestExcludeWords(['Wadliwy pad Xbox', 'Wadliwy zasilacz Xbox'], { query: 'xbox', exclude: '' }); assert.deepEqual(again.top, ['wadliwy'], 'a word in several rejects is surfaced first');
  assert.deepEqual(suggestExcludeWords(['Wadliwy pad'], { query: 'x', exclude: 'wadliwy' }).groups[0].words, ['pad'], 'already excluded words are not offered again');
  assert.deepEqual(suggestExcludeWords([], {}), { groups: [], top: [] }); assert.deepEqual(suggestExcludeWords(['', null as any, '12 34'], {}).groups, []);
});
