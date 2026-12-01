import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore plain browser module
import { cartIcon } from '../public/icons.js';

test('cartIcon: renders inline SVG (never emoji, so it looks the same on iOS), outline when off and filled when on', () => {
  const off = cartIcon(false), on = cartIcon(true);
  assert.match(off, /^<svg\b/); assert.match(on, /^<svg\b/);
  assert.doesNotMatch(off, /[\u{1F000}-\u{1FFFF}☀-➿]/u, 'no emoji glyph');
  assert.doesNotMatch(on, /[\u{1F000}-\u{1FFFF}☀-➿]/u, 'no emoji glyph');
  assert.ok(!off.includes('fill="currentColor"'), 'outline state has no filled shapes');
  assert.ok(on.includes('fill="currentColor"'), 'on state fills the basket and wheels');
  assert.notEqual(off, on);
});
