// Decision queue: decisions apply instantly in the UI and are posted in the background, strictly in order.
// Persisted (localStorage) so nothing is lost across reloads/offline; retried with backoff; 404/400 are final.
// No DOM access: storage, transport and timers are injected so it can be unit-tested.
export function createQueue({ post, storage, setTimer = setTimeout, now = () => Date.now(), onChange = () => {}, key = 'olxw.queue.v1', backoff = [1500, 4000, 10000, 30000] }) {
  let items = [];
  try { items = JSON.parse(storage.getItem(key) || '[]'); } catch { items = []; }
  let busy = false, timer = null, fails = 0, lastError = null, sent = 0, dropped = [];
  const save = () => { try { storage.setItem(key, JSON.stringify(items)); } catch { /* storage full/blocked: keep in memory */ } };
  const state = () => ({ pending: items.length, failing: fails > 0, lastError, sent, dropped: dropped.length });
  const emit = () => onChange(state());
  async function pump() {
    if (busy || !items.length) return; busy = true; clearTimeout(timer); timer = null;
    while (items.length) {
      const it = items[0];
      try { await post(it); items.shift(); save(); sent++; fails = 0; lastError = null; emit(); }
      catch (e) {
        if (e && e.final) { items.shift(); save(); dropped.push({ it, error: String(e.message || e) }); emit(); continue; } // server said no (gone/invalid): never retry
        fails++; lastError = String((e && e.message) || e); it.tries = (it.tries || 0) + 1; if (it.tries >= 12 && !(e instanceof TypeError || e.offline)) { items.shift(); save(); dropped.push({ it, error: lastError }); fails = 0; emit(); continue; }   // a server-side poison entry must not block everything behind it
        emit();
        timer = setTimer(() => { timer = null; busy = false; pump(); }, backoff[Math.min(fails - 1, backoff.length - 1)]); return;
      }
    }
    busy = false; emit();
  }
  return {
    /** Enqueue one decision; the same offer decided again replaces an older not-yet-sent entry (last decision wins, order of others kept). */
    enqueue(d) {
      const e = { ...d, ts: now(), id: `${now()}-${Math.random().toString(36).slice(2, 7)}` };
      const j = e.kind === 'bulk' || e.oid == null ? -1 : items.findIndex((x, i) => (i > 0 || !busy) && x.kind !== 'bulk' && x.itemId === e.itemId && x.oid === e.oid && (x.kind || null) === (e.kind || null));
      if (j >= 0 && !(busy && j === 0)) items[j] = e; else items.push(e);
      save(); emit(); pump(); return e;
    },
    state, retryNow() { fails = 0; clearTimeout(timer); timer = null; busy = false; pump(); },
    resume() { if (items.length && !busy) pump(); },
    list: () => items.slice(), dropped: () => dropped.slice(),
    /** Resolves when the queue is empty (or rejects after timeoutMs). */
    drained(timeoutMs = 15000) { return new Promise((res, rej) => { const t0 = now(); const chk = () => (!items.length ? res() : now() - t0 > timeoutMs ? rej(new Error('still syncing')) : setTimer(chk, 100)); chk(); }); },
  };
}
