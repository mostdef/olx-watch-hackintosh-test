// Pure gesture / navigation logic (no DOM) so it can be unit-tested with synthetic pointer sequences. All thresholds are configurable
// (localStorage "olxw.deckcfg" is merged over DEFAULTS by the app) because real-iPhone feel needs tuning on the device.
export const DEFAULTS = {
  slop: 8,            // px before a drag is classified
  lockRatio: 1.2,     // |dx| must exceed |dy|*ratio to count as horizontal
  edgeGuard: 20,      // ignore drags starting this close to the left/right screen edge (iOS back-swipe)
  swipeDist: 90, swipeVel: 0.55, swipeMinDist: 36,   // card approve/reject: distance, or a flick (px/ms) with a minimum distance
  upDist: 110, upVel: 0.6, upMinDist: 40,            // swipe up = move
  photoDist: 40, photoVel: 0.4, photoMinDist: 12,    // photo flip
  tapMs: 320,
  pullThreshold: 64, pullResistance: 0.5, pullMax: 120,
};
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/**
 * Arbitration between the photo carousel and the card swipe. Scheme (documented in the deck's first-run hint):
 *  - a drag that STARTS on the photo area only ever flips photos (never decides); vertical drags there do nothing;
 *  - a drag that starts on the info area (title/price/description) swipes the card: right = approve, left = reject, up = move;
 *  - taps: left/right third of the photo steps photos, centre opens the full-screen viewer, info area opens details.
 */
export function createArbiter(cfg = {}, viewportW = 390) {
  const c = { ...DEFAULTS, ...cfg }; let st = null;
  return {
    config: c,
    start({ region, x, y, t, third = 'center' }) {
      if (x < c.edgeGuard || x > viewportW - c.edgeGuard) { st = { ignored: true }; return false; }
      st = { region, third, x0: x, y0: y, t0: t, x, y, t, mode: 'undecided' }; return true;
    },
    move({ x, y, t }) {
      if (!st || st.ignored) return { mode: 'none', dx: 0, dy: 0 };
      st.x = x; st.y = y; st.t = t; const dx = x - st.x0, dy = y - st.y0;
      if (st.mode === 'undecided' && Math.hypot(dx, dy) >= c.slop) {
        const horiz = Math.abs(dx) > Math.abs(dy) * c.lockRatio, up = dy < 0 && Math.abs(dy) > Math.abs(dx) * c.lockRatio;
        st.mode = st.region === 'photo' ? (horiz ? 'photo' : 'none') : horiz ? 'card' : up ? 'up' : 'none';
      }
      return { mode: st.mode, dx, dy };
    },
    end({ x, y, t } = {}) {
      if (!st || st.ignored) { st = null; return { action: 'none' }; }
      const s = st; st = null;
      const ex = x ?? s.x, ey = y ?? s.y, et = t ?? s.t, dx = ex - s.x0, dy = ey - s.y0, dt = Math.max(1, et - s.t0), vx = dx / dt, vy = dy / dt;
      if (s.mode === 'undecided') {
        if (dt > c.tapMs) return { action: 'none' };
        if (s.region === 'photo') return { action: s.third === 'left' ? 'photo-prev' : s.third === 'right' ? 'photo-next' : 'open-viewer' };
        return { action: 'open-details' };
      }
      if (s.mode === 'photo') return { action: dx <= -c.photoDist || (vx <= -c.photoVel && dx <= -c.photoMinDist) ? 'photo-next' : dx >= c.photoDist || (vx >= c.photoVel && dx >= c.photoMinDist) ? 'photo-prev' : 'photo-snap' };
      if (s.mode === 'card') return { action: dx >= c.swipeDist || (vx >= c.swipeVel && dx >= c.swipeMinDist) ? 'approve' : dx <= -c.swipeDist || (vx <= -c.swipeVel && dx <= -c.swipeMinDist) ? 'reject' : 'spring' };
      if (s.mode === 'up') return { action: dy <= -c.upDist || (vy <= -c.upVel && dy <= -c.upMinDist) ? 'move' : 'spring' };
      return { action: 'none' };
    },
    cancel() { st = null; },
  };
}
/** 0..1 strength of the APPROVE/REJECT stamp while dragging. */
export const stamp = (dx, cfg = {}) => clamp(Math.abs(dx) / ((cfg.swipeDist ?? DEFAULTS.swipeDist) * 0.85), 0, 1);

/**
 * A single card in a list (dashboard/item tabs) showing more than one photo: the whole card is a tap target that opens
 * the offer, so a horizontal drag on its thumbnail must flip photos WITHOUT ever letting the tap through, and a tap must
 * never be swallowed as a (near-zero) swipe. Simpler than the deck's arbiter (one region, no up/approve/reject): undecided
 * until the drag clears `slop`, then locked to 'swipe' (horizontal) or 'scroll' (vertical, left to the page) for its duration.
 */
export function createCardSwipe(cfg = {}) {
  const c = { ...DEFAULTS, ...cfg }; let st = null;
  return {
    start({ x, y, t }) { st = { x0: x, y0: y, t0: t, x, y, t, mode: 'undecided' }; return true; },
    move({ x, y, t }) {
      if (!st) return { mode: 'none', dx: 0 };
      st.x = x; st.y = y; st.t = t; const dx = x - st.x0, dy = y - st.y0;
      if (st.mode === 'undecided' && Math.hypot(dx, dy) >= c.slop) st.mode = Math.abs(dx) > Math.abs(dy) * c.lockRatio ? 'swipe' : 'scroll';
      return { mode: st.mode, dx };
    },
    end({ x, y, t } = {}) {
      if (!st) return { action: 'none' };
      const s = st; st = null;
      const ex = x ?? s.x, ey = y ?? s.y, et = t ?? s.t, dx = ex - s.x0, dt = Math.max(1, et - s.t0), vx = dx / dt;
      if (s.mode === 'undecided') return dt <= c.tapMs ? { action: 'tap' } : { action: 'none' };
      if (s.mode === 'swipe') return { action: dx <= -c.photoDist || (vx <= -c.photoVel && dx <= -c.photoMinDist) ? 'next' : dx >= c.photoDist || (vx >= c.photoVel && dx >= c.photoMinDist) ? 'prev' : 'snap' };
      return { action: 'none' };   // 'scroll': the page handled it, nothing to settle here
    },
    cancel() { st = null; },
  };
}

/* ---------- photo carousel: which slides exist / get fetched ---------- */
export const clampIndex = (i, total) => (total <= 0 ? 0 : clamp(i, 0, total - 1));
/** Slides kept in the DOM (and decoded) for a card: previous, current, next — never more than 3. */
export const photoWindow = (idx, total) => (total <= 0 ? [] : [idx - 1, idx, idx + 1].filter((i) => i >= 0 && i < total));
/** Index to prefetch when the user lands on `idx` moving in `dir` (+1/-1): the one further along, if any. */
export const prefetchIndex = (idx, total, dir = 1) => { const n = idx + (dir >= 0 ? 1 : -1); return n >= 0 && n < total ? n : null; };
/** First photo of the NEXT card only. */
export const nextCardPrefetch = (cards, idx) => (cards[idx + 1] ? idx + 1 : null);

/* ---------- pull-to-refresh state machine ---------- */
export function createPull(cfg = {}) {
  const c = { ...DEFAULTS, ...cfg }; let s = null;
  return {
    start({ y, scrollTop, blocked = false, inHScroll = false }) { s = scrollTop > 0 || blocked || inHScroll ? null : { y0: y, off: 0, armed: false, pulled: false }; return !!s; },
    move({ y }) {
      if (!s) return { active: false, offset: 0, armed: false };
      const dy = y - s.y0;
      if (dy <= 0) { if (!s.pulled) { s = null; return { active: false, offset: 0, armed: false }; } s.off = 0; s.armed = false; return { active: true, offset: 0, armed: false }; }
      s.pulled = true; s.off = Math.min(c.pullMax, dy * c.pullResistance); s.armed = s.off >= c.pullThreshold * 0.99;
      return { active: true, offset: s.off, armed: s.armed };
    },
    end() { const r = s; s = null; return { refresh: !!(r && r.armed), offset: r?.off ?? 0 }; },
    cancel() { s = null; },
    active: () => !!s,
  };
}

/** Apply unsent queued decisions to freshly fetched list data so cards the owner just decided do not reappear. */
export function mergeWithQueue(list, view, itemId, entries) {
  const gone = new Set();
  for (const e of entries) {
    if (e.kind === 'bulk') { if (e.itemId === itemId && e.status !== view) for (const id of e.ids) gone.add(String(id)); }
    else if (e.oid != null && e.itemId === itemId && e.status !== view) gone.add(String(e.oid));   // every other queue kind (order, order-reset, autopilot-resume, …) has no oid: never matches
  }
  return gone.size ? list.filter((o) => !gone.has(String(o.id))) : list;
}
