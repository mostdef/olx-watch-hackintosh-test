// Pure mapping from a queued write (public/queue.js entry) to the HTTP request that applies it, and which HTTP statuses mean
// "the server said no, permanently — never retry" (gone/invalid; a stale phone offline for a while hits these often and must not
// retry them forever). Kept separate from queue.js (generic FIFO/backoff/persistence) and app.js (DOM/transport) so the one part
// that changes whenever a write path is added — and the part that silently drops everything when it is wrong — is unit-testable.
//
// Every kind handled here must be safe to retry blind (idempotent, or turns into one of its own `final` statuses once it has
// already succeeded): that is what lets the queue retry it after a network blip without asking the user. A write whose result
// can't be re-derived this way (creating something, where a lost response would duplicate it) does not belong in the queue —
// it stays a direct, single-shot call in app.js instead.
export function writeRequest(d) {
  if (d.kind === 'order') return { path: '/items/order', body: { ids: d.ids }, final: (s) => s === 400 || s === 404 };
  if (d.kind === 'order-reset') return { path: '/items/order/reset', body: {} };
  if (d.kind === 'bulk') return { path: `/items/${d.itemId}/decisions`, body: { ids: d.ids, status: d.status } };
  if (d.kind === 'autopilot-resume') return { path: `/items/${d.itemId}/autopilot/resume`, body: {} };
  if (d.kind === 'shortlist') return { path: `/items/${d.itemId}/offers/${d.oid}/shortlist`, body: { on: d.on }, final: (s) => s === 400 || s === 404 };
  if (!d.kind && d.itemId != null && d.oid != null) return { path: `/items/${d.itemId}/offers/${d.oid}/decision`, body: { status: d.status }, final: (s) => s === 400 || s === 404 };
  return null; // unrecognized shape: the caller must treat this as a bug (never retried, never silently dropped either)
}
