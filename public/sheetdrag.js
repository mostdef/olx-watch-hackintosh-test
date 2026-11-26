// Drag-to-dismiss for the shared bottom sheet (openSheet). One implementation for every sheet.
//  - the handle / header always drag the sheet; the content drags it only when every scrollable area under the finger is already at its top
//    when the gesture STARTS (otherwise that area scrolls, as usual); horizontal swipes are left alone
//  - taps are never captured: nothing happens until the finger moves past a small slop
//  - while a text field is focused (keyboard up) only the handle / header drag (and the keyboard is put away first); the content does not
const SLOP = 8;
export const DISMISS = { distance: 110, share: 0.28, velocity: 0.55, minFlick: 36 };

/** Pure: should releasing here close the sheet? distance = how far down it is (px), velocity = px/ms (down positive), height = sheet height. */
export function shouldDismiss(distance, velocity, height) {
  if (distance <= 0) return false;
  if (velocity < -0.15) return false;                                                    // flicked back up: keep it
  return distance >= Math.min(DISMISS.distance, height * DISMISS.share) || (velocity >= DISMISS.velocity && distance >= DISMISS.minFlick);
}
/** Pure: where the sheet is drawn for a finger offset. Down follows 1:1; pulling above the resting place resists (rubber band). */
export const dragOffset = (dy) => (dy >= 0 ? dy : -Math.min(24, Math.sqrt(-dy) * 2));
/** Pure: what a gesture becomes once it has moved past the slop. */
export function classify({ dx, dy, onHandle, atTop, inputFocused }) {
  if (Math.abs(dx) > Math.abs(dy)) return 'ignore';                                      // horizontal (chips, pills): not ours
  if (onHandle) return 'drag';
  if (inputFocused) return 'ignore';
  return dy > 0 && atTop ? 'drag' : 'scroll';
}

const isField = (el) => !!el?.closest?.('input, textarea, select, [contenteditable="true"]');
/** Every scrollable ancestor of `from` (up to the sheet) is at its top. */
function allAtTop(from, sheet) {
  for (let n = from; n && n !== sheet.parentElement; n = n.parentElement) if (n.scrollHeight > n.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(n).overflowY) && n.scrollTop > 0) return false;
  return true;
}

export function attachSheetDrag(root, close) {
  const sheet = root.querySelector('.sheet'), bg = root.querySelector('.sheet-bg');
  const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  let g = null, swallowUntil = 0, closing = false;

  const start = (x, y, target) => {
    if (closing || !sheet.contains(target) || target.closest('[data-close], input[type=range]')) return;
    const onHandle = !!target.closest('.sheet-grab, .sheet-h');
    if (!onHandle && isField(target)) return;                                            // touching a text field never drags
    g = { x0: x, y0: y, y, t: performance.now(), v: 0, mode: 'undecided', onHandle, atTop: allAtTop(target, sheet), off: 0 };
  };
  const move = (x, y, ev) => {
    if (!g || g.mode === 'ignore' || g.mode === 'scroll') return;
    const dx = x - g.x0, dy = y - g.y0;
    if (g.mode === 'undecided') {
      if (Math.hypot(dx, dy) < SLOP) return;
      const focused = isField(document.activeElement) && sheet.contains(document.activeElement);
      g.mode = classify({ dx, dy, onHandle: g.onHandle, atTop: g.atTop, inputFocused: focused });
      if (g.mode !== 'drag') return;
      if (focused) document.activeElement.blur();
      sheet.style.transition = 'none'; bg.style.transition = 'none'; root.classList.add('dragging');
      g.y0 = y - Math.sign(dy) * SLOP;                                                   // no jump when the drag is recognised
    }
    if (ev.cancelable) ev.preventDefault();
    const now = performance.now(); if (now > g.t) g.v = 0.7 * ((y - g.y) / (now - g.t)) + 0.3 * g.v; g.y = y; g.t = now;
    g.off = dragOffset(y - g.y0);
    sheet.style.transform = `translate3d(0,${g.off}px,0)`;
    bg.style.opacity = String(Math.max(0.15, 1 - Math.max(0, g.off) / sheet.offsetHeight));
  };
  const finish = (cancelled) => {
    const d = g; g = null; if (!d || d.mode !== 'drag') return;
    swallowUntil = Date.now() + 350;                                                     // the lift of a drag is not a tap on whatever is under it
    root.classList.remove('dragging');
    const v = performance.now() - d.t > 120 ? 0 : d.v;                                   // a finger that rested before lifting has no flick
    const out = !cancelled && shouldDismiss(d.off, v, sheet.offsetHeight);
    const quick = reduced();
    sheet.style.transition = quick ? 'none' : 'transform .22s cubic-bezier(.2,.8,.2,1)'; bg.style.transition = quick ? 'none' : 'opacity .22s';
    if (!out) { sheet.style.transform = ''; bg.style.opacity = ''; return; }
    closing = true;
    if (quick) return close();
    sheet.style.transform = 'translate3d(0,105%,0)'; bg.style.opacity = '0'; setTimeout(close, 220);
  };

  root.addEventListener('touchstart', (e) => { if (e.touches.length === 1) start(e.touches[0].clientX, e.touches[0].clientY, e.target); }, { passive: true });
  root.addEventListener('touchmove', (e) => { if (g) move(e.touches[0].clientX, e.touches[0].clientY, e); }, { passive: false });
  root.addEventListener('touchend', () => finish(false)); root.addEventListener('touchcancel', () => finish(true));
  // mouse (desktop): the handle and header only, so text in the content can still be selected
  root.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || !e.target.closest('.sheet-grab, .sheet-h')) return;
    start(e.clientX, e.clientY, e.target); if (!g) return; e.preventDefault();
    const mm = (m) => move(m.clientX, m.clientY, m), mu = () => { removeEventListener('mousemove', mm); removeEventListener('mouseup', mu); finish(false); };
    addEventListener('mousemove', mm); addEventListener('mouseup', mu);
  });
  root.addEventListener('click', (e) => { if (Date.now() < swallowUntil) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
}
