// Pure helpers for the owner's item order (no DOM): used by the drag controller, the arrow buttons and the tests.
/** New array with the element at `from` moved to index `to` (both clamped; same index / invalid -> unchanged copy). */
export function moveIndex(arr, from, to) {
  const a = arr.slice(); if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= a.length) return a;
  const t = Math.max(0, Math.min(a.length - 1, to)); if (t === from) return a;
  const [x] = a.splice(from, 1); a.splice(t, 0, x); return a;
}
/** Order `items` (objects with .id) by the saved id list: ids no longer present are dropped, items not in the list are appended in their current order. */
export function applyOrder(items, ids) {
  const byId = new Map(items.map((i) => [i.id, i])), out = [];
  for (const id of ids || []) { const it = byId.get(id); if (it) { out.push(it); byId.delete(id); } }
  for (const it of items) if (byId.has(it.id)) out.push(it);
  return out;
}
/** Which slot is the pointer over? slots = [{cx, cy}] centres (page coordinates); returns the index of the nearest centre. */
export function nearestSlot(slots, x, y) {
  let best = 0, bd = Infinity; slots.forEach((s, i) => { const d = (s.cx - x) ** 2 + (s.cy - y) ** 2; if (d < bd) { bd = d; best = i; } }); return best;
}
/** Auto-scroll speed (px per frame, signed) when the pointer is near the top/bottom edge of the usable viewport. */
export function edgeSpeed(y, top, bottom, zone = 70, max = 16) {
  if (y < top + zone) return -Math.round(max * Math.min(1, (top + zone - y) / zone));
  if (y > bottom - zone) return Math.round(max * Math.min(1, (y - (bottom - zone)) / zone));
  return 0;
}
