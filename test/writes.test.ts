import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore plain browser module
import { writeRequest } from '../public/writes.js';

test('writeRequest: a plain decision entry (no kind) maps to the per-offer endpoint, and treats gone/invalid as final', () => {
  const w = writeRequest({ itemId: 7, oid: 'abc', status: 'approved' });
  assert.equal(w.path, '/items/7/offers/abc/decision');
  assert.deepEqual(w.body, { status: 'approved' });
  assert.equal(w.final(404), true); assert.equal(w.final(400), true); assert.equal(w.final(500), false);
});

test('writeRequest: kind "bulk" (the deck quick filters, reject-all, autopilot-backlog undo) maps to the bulk decisions endpoint', () => {
  // this is the exact shape public/deck.js enqueues for "reject the matching pile" — it was never dispatched before writes.js existed,
  // so every bulk reject from the swipe deck silently vanished (a 404 on .../offers/undefined/decision was mistaken for "offer gone").
  const w = writeRequest({ kind: 'bulk', itemId: 3, ids: ['a', 'b', 'c'], status: 'rejected' });
  assert.equal(w.path, '/items/3/decisions');
  assert.deepEqual(w.body, { ids: ['a', 'b', 'c'], status: 'rejected' });
  assert.equal(w.final, undefined, 'bulk decisions never 404/400 on a mismatch — the server just skips ids it cannot find');
});

test('writeRequest: kind "order" (owner\'s drag-to-reorder) maps to the whole-list endpoint, gone/invalid is final', () => {
  const w = writeRequest({ kind: 'order', ids: [3, 1, 2] });
  assert.equal(w.path, '/items/order'); assert.deepEqual(w.body, { ids: [3, 1, 2] });
  assert.equal(w.final(404), true); assert.equal(w.final(500), false);
});

test('writeRequest: kind "order-reset" and "autopilot-resume" map to their idempotent endpoints with an empty body', () => {
  assert.deepEqual(writeRequest({ kind: 'order-reset' }), { path: '/items/order/reset', body: {} });
  assert.deepEqual(writeRequest({ kind: 'autopilot-resume', itemId: 9 }), { path: '/items/9/autopilot/resume', body: {} });
});

test('writeRequest: kind "shortlist" (the deck\'s cart button, and every other shortlist toggle) maps to the per-offer shortlist endpoint, gone/invalid is final', () => {
  const w = writeRequest({ kind: 'shortlist', itemId: 4, oid: 'z', on: true });
  assert.equal(w.path, '/items/4/offers/z/shortlist');
  assert.deepEqual(w.body, { on: true });
  assert.equal(w.final(404), true); assert.equal(w.final(400), true); assert.equal(w.final(500), false);
  assert.deepEqual(writeRequest({ kind: 'shortlist', itemId: 4, oid: 'z', on: false }).body, { on: false });
});

test('writeRequest: an unrecognized shape returns null, so the caller can refuse to silently drop it', () => {
  assert.equal(writeRequest({ kind: 'something-new' }), null);
  assert.equal(writeRequest({ itemId: 1 }), null, 'a decision-shaped entry missing oid is not a decision');
  assert.equal(writeRequest({}), null);
});
