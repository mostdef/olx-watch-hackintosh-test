import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore plain browser module
import { createArbiter, createPull, createCardSwipe, mergeWithQueue, photoWindow, prefetchIndex, nextCardPrefetch, clampIndex, stamp, DEFAULTS } from '../public/gesture.js';

type P = { x: number; y: number; t: number };
function run(a: any, region: 'photo' | 'info', pts: P[], third = 'center') {
  const [p0, ...rest] = pts; if (!a.start({ region, third, ...p0 })) return { action: 'ignored' };
  let last: any; for (const p of rest) last = a.move(p);
  return a.end(rest.at(-1) ?? p0);
}
const drag = (x0: number, y0: number, x1: number, y1: number, ms: number, steps = 6): P[] => Array.from({ length: steps + 1 }, (_, i) => ({ x: x0 + ((x1 - x0) * i) / steps, y: y0 + ((y1 - y0) * i) / steps, t: (ms * i) / steps }));

test('arbiter: horizontal drag on the PHOTO flips photos and never decides', () => {
  const a = createArbiter();
  assert.equal(run(a, 'photo', drag(300, 200, 120, 205, 300)).action, 'photo-next');
  assert.equal(run(a, 'photo', drag(100, 200, 280, 195, 300)).action, 'photo-prev');
  assert.equal(run(a, 'photo', drag(200, 200, 215, 200, 400)).action, 'photo-snap', 'short slow drag springs back');
  assert.equal(run(a, 'photo', drag(250, 200, 225, 200, 30)).action, 'photo-next', 'a quick flick is enough');
  for (const r of [drag(300, 200, 20, 200, 200), drag(60, 200, 380, 200, 200)]) assert.ok(!['approve', 'reject', 'move'].includes(run(a, 'photo', r).action), 'long photo drags still never decide');
});
test('arbiter: vertical drags on the photo do nothing (no page scroll turns into a flip or a decision)', () => {
  const a = createArbiter();
  assert.equal(run(a, 'photo', drag(200, 400, 205, 150, 250)).action, 'none');
  assert.equal(run(a, 'photo', drag(200, 150, 195, 420, 250)).action, 'none');
});
test('arbiter: info-area swipes decide: right approve, left reject, up move; short/slow ones spring back', () => {
  const a = createArbiter();
  assert.equal(run(a, 'info', drag(100, 600, 260, 610, 300)).action, 'approve');
  assert.equal(run(a, 'info', drag(300, 600, 120, 590, 300)).action, 'reject');
  assert.equal(run(a, 'info', drag(200, 650, 205, 500, 300)).action, 'move');
  assert.equal(run(a, 'info', drag(200, 600, 240, 602, 500)).action, 'spring');
  assert.equal(run(a, 'info', drag(200, 650, 200, 600, 400)).action, 'spring');
  assert.equal(run(a, 'info', drag(200, 500, 200, 650, 300)).action, 'none', 'downward drag does nothing');
  assert.equal(run(a, 'info', drag(100, 600, 150, 600, 60)).action, 'approve', 'fast flick with min distance');
  assert.equal(run(a, 'info', drag(100, 600, 112, 600, 10)).action, 'spring', 'tiny jitter is not a flick');
});
test('arbiter: diagonal drags are classified by the dominant axis (lock ratio), and a locked mode cannot flip mid-drag', () => {
  const a = createArbiter(); a.start({ region: 'info', x: 200, y: 600, t: 0 });
  assert.equal(a.move({ x: 215, y: 590, t: 20 }).mode, 'card'); assert.equal(a.move({ x: 230, y: 400, t: 60 }).mode, 'card', 'stays a card swipe');
  a.cancel(); a.start({ region: 'info', x: 200, y: 600, t: 0 }); assert.equal(a.move({ x: 208, y: 560, t: 20 }).mode, 'up');
  a.cancel(); a.start({ region: 'info', x: 200, y: 600, t: 0 }); assert.equal(a.move({ x: 215, y: 595, t: 20 }).mode, 'card'); // 15 vs 5
});
test('arbiter: edge guard ignores drags that start within 20px of the screen edge (iOS back swipe)', () => {
  const a = createArbiter({}, 390);
  assert.equal(run(a, 'info', drag(8, 600, 200, 600, 200)).action, 'ignored'); assert.equal(run(a, 'info', drag(385, 600, 100, 600, 200)).action, 'ignored');
  assert.equal(run(a, 'info', drag(25, 600, 200, 600, 200)).action, 'approve');
});
test('arbiter: taps — photo thirds step photos, centre opens the viewer, info opens details; slow presses are ignored', () => {
  const a = createArbiter();
  assert.equal(run(a, 'photo', [{ x: 60, y: 200, t: 0 }, { x: 61, y: 200, t: 90 }], 'left').action, 'photo-prev');
  assert.equal(run(a, 'photo', [{ x: 330, y: 200, t: 0 }, { x: 330, y: 201, t: 90 }], 'right').action, 'photo-next');
  assert.equal(run(a, 'photo', [{ x: 200, y: 200, t: 0 }, { x: 200, y: 200, t: 90 }], 'center').action, 'open-viewer');
  assert.equal(run(a, 'info', [{ x: 200, y: 600, t: 0 }, { x: 201, y: 600, t: 120 }]).action, 'open-details');
  assert.equal(run(a, 'info', [{ x: 200, y: 600, t: 0 }, { x: 201, y: 600, t: 900 }]).action, 'none');
});
test('arbiter: thresholds are configurable', () => {
  const a = createArbiter({ swipeDist: 200, swipeVel: 9, swipeMinDist: 999 });
  assert.equal(run(a, 'info', drag(100, 600, 260, 600, 300)).action, 'spring'); assert.equal(run(a, 'info', drag(60, 600, 280, 600, 600)).action, 'approve');
  assert.ok(stamp(45) > 0.5 && stamp(500) === 1 && stamp(0) === 0 && stamp(-45) === stamp(45)); assert.equal(DEFAULTS.edgeGuard, 20);
});

function runSwipe(a: any, pts: P[]) {
  const [p0, ...rest] = pts; a.start(p0);
  let last: any; for (const p of rest) last = a.move(p);
  return { last, end: a.end(rest.at(-1) ?? p0) };
}
test('card swipe: a horizontal drag on a list card\'s photo strip flips photos, never falls through as the card\'s tap', () => {
  const a = createCardSwipe();
  assert.equal(runSwipe(a, drag(300, 200, 120, 205, 300)).end.action, 'next');
  assert.equal(runSwipe(a, drag(100, 200, 280, 195, 300)).end.action, 'prev');
  assert.equal(runSwipe(a, drag(200, 200, 215, 200, 400)).end.action, 'snap', 'short slow drag springs back, but is still never a tap');
  assert.equal(runSwipe(a, drag(250, 200, 225, 200, 30)).end.action, 'next', 'a quick flick is enough');
});
test('card swipe: a vertical drag is left to the page (list scrolling) — never a flip, never the card\'s tap', () => {
  const a = createCardSwipe();
  const r = runSwipe(a, drag(200, 400, 205, 150, 250)); assert.equal(r.last.mode, 'scroll'); assert.equal(r.end.action, 'none');
  assert.equal(runSwipe(a, drag(200, 150, 195, 420, 250)).end.action, 'none');
});
test('card swipe: a stationary press is a tap (opens the offer); a long hold without movement is neither', () => {
  const a = createCardSwipe();
  assert.equal(runSwipe(a, [{ x: 200, y: 300, t: 0 }, { x: 201, y: 300, t: 90 }]).end.action, 'tap');
  assert.equal(runSwipe(a, [{ x: 200, y: 300, t: 0 }, { x: 201, y: 300, t: 900 }]).end.action, 'none');
});
test('card swipe: diagonal drags lock to the dominant axis and cannot flip mode mid-drag', () => {
  const a = createCardSwipe(); a.start({ x: 200, y: 300, t: 0 });
  assert.equal(a.move({ x: 215, y: 290, t: 20 }).mode, 'swipe'); assert.equal(a.move({ x: 230, y: 100, t: 60 }).mode, 'swipe', 'stays a swipe once locked');
  a.cancel(); a.start({ x: 200, y: 300, t: 0 }); assert.equal(a.move({ x: 206, y: 330, t: 20 }).mode, 'scroll');
});
test('card swipe: thresholds are configurable, same shape as the deck\'s photo flip', () => {
  const a = createCardSwipe({ photoDist: 200, photoVel: 9, photoMinDist: 999 });
  assert.equal(runSwipe(a, drag(100, 200, 260, 200, 300)).end.action, 'snap'); assert.equal(runSwipe(a, drag(280, 200, 60, 200, 600)).end.action, 'next');
});

test('photo window: at most 3 slides (prev/current/next), clamped; prefetch only the next; next card prefetches its first photo only', () => {
  assert.deepEqual(photoWindow(0, 9), [0, 1]); assert.deepEqual(photoWindow(4, 9), [3, 4, 5]); assert.deepEqual(photoWindow(8, 9), [7, 8]); assert.deepEqual(photoWindow(0, 1), [0]); assert.deepEqual(photoWindow(0, 0), []);
  for (let i = 0; i < 12; i++) assert.ok(photoWindow(i, 12).length <= 3);
  assert.equal(prefetchIndex(2, 9, 1), 3); assert.equal(prefetchIndex(2, 9, -1), 1); assert.equal(prefetchIndex(8, 9, 1), null); assert.equal(prefetchIndex(0, 9, -1), null);
  assert.equal(clampIndex(-3, 5), 0); assert.equal(clampIndex(9, 5), 4); assert.equal(clampIndex(2, 0), 0);
  assert.equal(nextCardPrefetch([1, 2, 3], 0), 1); assert.equal(nextCardPrefetch([1], 0), null);
});

test('pull-to-refresh: threshold, resistance, release-before-threshold cancels, not at top / blocked / h-scroll never start', () => {
  const p = createPull(); assert.ok(p.start({ y: 100, scrollTop: 0 }));
  let r = p.move({ y: 140 }); assert.deepEqual([r.active, r.armed, r.offset], [true, false, 20]);
  r = p.move({ y: 240 }); assert.equal(r.armed, true); assert.equal(r.offset, 70); assert.deepEqual(p.end(), { refresh: true, offset: 70 });
  p.start({ y: 100, scrollTop: 0 }); p.move({ y: 150 }); assert.equal(p.end().refresh, false, 'released before the threshold springs back');
  p.start({ y: 100, scrollTop: 0 }); p.move({ y: 400 }); assert.equal(p.move({ y: 900 }).offset, 120, 'rubber band max'); p.end();
  p.start({ y: 100, scrollTop: 0 }); p.move({ y: 240 }); p.move({ y: 120 }); assert.equal(p.end().refresh, false, 'dragging back below the threshold disarms');
  assert.equal(p.start({ y: 100, scrollTop: 12 }), false); assert.equal(p.move({ y: 300 }).active, false);
  assert.equal(p.start({ y: 100, scrollTop: 0, blocked: true }), false); assert.equal(p.start({ y: 100, scrollTop: 0, inHScroll: true }), false);
  p.start({ y: 300, scrollTop: 0 }); assert.equal(p.move({ y: 250 }).active, false, 'an upward first move cancels (normal scroll)');
  const c = createPull({ pullThreshold: 20, pullResistance: 1 }); c.start({ y: 0, scrollTop: 0 }); c.move({ y: 25 }); assert.equal(c.end().refresh, true);
});

test('merge with the optimistic queue: unsent decisions keep decided cards out of a refetched list; other items/views untouched', () => {
  const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.deepEqual(mergeWithQueue(list, 'pending', 1, [{ itemId: 1, oid: 'b', status: 'rejected' }]).map((o: any) => o.id), ['a', 'c']);
  assert.deepEqual(mergeWithQueue(list, 'pending', 1, [{ itemId: 2, oid: 'a', status: 'rejected' }]).length, 3, 'other item');
  assert.deepEqual(mergeWithQueue(list, 'pending', 1, [{ itemId: 1, oid: 'a', status: 'pending' }]).length, 3, 'undone decision keeps it');
  assert.deepEqual(mergeWithQueue(list, 'approved', 1, [{ itemId: 1, oid: 'a', status: 'approved' }]).length, 3, 'already in the approved view');
  assert.deepEqual(mergeWithQueue(list, 'pending', 1, [{ kind: 'bulk', itemId: 1, ids: ['a', 'c'], status: 'rejected' }]).map((o: any) => o.id), ['b']);
  assert.equal(mergeWithQueue(list, 'pending', 1, []), list);
  // a queue kind with no offer (order, order-reset, autopilot-resume, …) carries an itemId but no oid: must never be mistaken for a decided offer
  assert.equal(mergeWithQueue(list, 'pending', 1, [{ kind: 'autopilot-resume', itemId: 1 }]).length, 3, 'itemId-only entry (no oid) touches nothing');
});
