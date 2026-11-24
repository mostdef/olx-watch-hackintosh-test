import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore plain browser module (no DOM needed for the pure helpers)
import { compactPrice, axisLabels, priceAxis } from '../public/chart.js';

test('compactPrice: k / M, at most one decimal, no trailing .0, half-up rounding, safe on junk', () => {
  const c = compactPrice as (v: number, d?: number) => string;
  assert.equal(c(0), '0'); assert.equal(c(950), '950'); assert.equal(c(999), '999');
  assert.equal(c(1000), '1k'); assert.equal(c(1300), '1.3k'); assert.equal(c(4300), '4.3k'); assert.equal(c(12000), '12k'); assert.equal(c(15000), '15k');
  // rounding rule: HALF UP at one decimal (not banker's): 1250 -> 1.3k, 1350 -> 1.4k, 1240 -> 1.2k
  assert.equal(c(1250), '1.3k'); assert.equal(c(1350), '1.4k'); assert.equal(c(1240), '1.2k'); assert.equal(c(2250), '2.3k');
  assert.equal(c(999.6), '1k'); assert.equal(c(999_960), '1M'); assert.equal(c(1.2e6), '1.2M'); assert.equal(c(2.5e6), '2.5M'); assert.equal(c(1e6), '1M');
  assert.equal(c(-1500), '-1.5k'); assert.equal(c(-0.2), '0'); assert.equal(c(NaN), ''); assert.equal(c(Infinity), ''); assert.equal(c(undefined as any), '');
  assert.equal(c(4275, 2), '4.28k'); // more decimals only on request (used when ticks would collide)
});

test('priceAxis: nice ticks and unique labels for wide and narrow ranges', () => {
  const wide = priceAxis(800, 15000, 4); // e.g. 0, 5k, 10k, 15k style steps
  assert.deepEqual(wide.labels, wide.labels.map((x: string) => x)); assert.equal(new Set(wide.labels).size, wide.labels.length);
  for (const t of wide.ticks) assert.ok(Math.abs(t / 2500 - Math.round(t / 2500)) < 1e-9 || Math.abs(t / 1000 - Math.round(t / 1000)) < 1e-9, `nice tick ${t}`);
  const ten = priceAxis(0, 10000, 4); assert.deepEqual(ten.labels, ['0', '2.5k', '5k', '7.5k', '10k']);
  const narrow = priceAxis(4300, 4600, 4); assert.equal(new Set(narrow.labels).size, narrow.labels.length); assert.ok(narrow.labels.every((l: string) => l.length > 0));
  // pathological: ticks 25 apart inside one "4.3k" bucket still get unique labels (extra decimals)
  const tiny = priceAxis(4300, 4390, 4); assert.equal(new Set(tiny.labels).size, tiny.labels.length, tiny.labels.join(' '));
  for (let lo = 0; lo < 5000; lo += 137) for (const span of [20, 90, 300, 2000, 90000]) { const a = priceAxis(lo, lo + span, 4); assert.equal(new Set(a.labels).size, a.labels.length, `${lo}+${span}: ${a.labels}`); }
  assert.deepEqual(priceAxis(NaN, 5).labels, []); assert.equal(new Set(axisLabels([1.2e6, 1.25e6, 1.3e6])).size, 3);
});
