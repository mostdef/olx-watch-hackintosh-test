import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
// @ts-ignore plain browser module
import { shouldDismiss, dragOffset, classify, DISMISS } from '../public/sheetdrag.js';

test('release: past the threshold or a quick flick closes, otherwise springs back', () => {
  assert.equal(shouldDismiss(60, 0, 700), false); assert.equal(shouldDismiss(DISMISS.distance, 0, 700), true); assert.equal(shouldDismiss(200, 0, 700), true);
  assert.equal(shouldDismiss(50, 0.9, 700), true, 'flick'); assert.equal(shouldDismiss(20, 2, 700), false, 'a twitch is not a flick'); assert.equal(shouldDismiss(200, -0.5, 700), false, 'flicked back up');
  assert.equal(shouldDismiss(60, 0, 200), true, 'a small sheet needs less'); assert.equal(shouldDismiss(0, 5, 700), false); assert.equal(shouldDismiss(-40, 1, 700), false);
});
test('rubber band above the resting place, 1:1 below', () => {
  assert.equal(dragOffset(80), 80); assert.equal(dragOffset(0), 0); assert.ok(dragOffset(-50) < 0 && dragOffset(-50) > -24); assert.equal(dragOffset(-10000), -24);
});
test('arbitration: handle always drags; content only from the top, downward, without a focused field; horizontal ignored', () => {
  const base = { dx: 0, dy: 20, onHandle: false, atTop: true, inputFocused: false };
  assert.equal(classify(base), 'drag'); assert.equal(classify({ ...base, atTop: false }), 'scroll'); assert.equal(classify({ ...base, dy: -20 }), 'scroll'); assert.equal(classify({ ...base, inputFocused: true }), 'ignore');
  assert.equal(classify({ ...base, onHandle: true, atTop: false, inputFocused: true }), 'drag'); assert.equal(classify({ ...base, onHandle: true, dy: -20 }), 'drag'); assert.equal(classify({ ...base, dx: 30, dy: 10 }), 'ignore');
});
test('every sheet comes from the one openSheet, which has the handle and the drag', () => {
  const js = readFileSync('public/app.js', 'utf8'); assert.equal((js.match(/id = 'sheet'/g) || []).length, 1); assert.match(js, /class="sheet-grab"/); assert.match(js, /attachSheetDrag\(s,/);
  for (const f of ['public/deck.js', 'public/wizard.js']) assert.ok(!/class="sheet"/.test(readFileSync(f, 'utf8')), f + ' must use openSheet');
});
