import { lineChart, boxPlot } from './chart.js';
import { createQueue } from './queue.js';
import { writeRequest } from './writes.js';
import { suggestListName, categoryOf } from './suggest.js';
import { makeSortable } from './drag.js';
import { attachSheetDrag } from './sheetdrag.js';
import { openScanPanel, closeScanPanel, inlineScanLog } from './scanlog.js';
import { entrySort, sortsFor, sortShort, sortStore, normalizeSort, DEFAULT_SORT } from './sorts.js';
import { mergeWithQueue, createPull, createCardSwipe, clampIndex, DEFAULTS as GESTURE_DEFAULTS } from './gesture.js';
import { photoSrc } from './photos.js';
import { cartIcon } from './icons.js';
const viewDeckLazy = async (...a) => (await import('./deck.js')).viewDeck(...a);
const viewWizard = async (...a) => (await import('./wizard.js')).viewWizard(...a); // loaded only when the add/edit flow opens

window.__olxw = 1; // tells the inline loader that the app script is running
const rum = window.__rum ?? { mark() {}, content() {} }; rum.mark('app');   // load telemetry (inline in index.html): app script started
const $ = (s, r = document) => r.querySelector(s);
const app = $('#app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const PLN = new Intl.NumberFormat('pl-PL', { maximumFractionDigits: 0 });
const money = (v, cur = 'PLN') => v == null ? '—' : `${PLN.format(Math.round(v))} ${cur === 'PLN' || !cur ? 'zł' : cur}`;
const srcName = (o) => o.source === 'vinted' ? 'Vinted' : 'OLX';
const dt = new Intl.DateTimeFormat('pl-PL', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const d0 = new Intl.DateTimeFormat('pl-PL', { day: 'numeric', month: 'short' });
const hm = new Intl.DateTimeFormat('pl-PL', { hour: '2-digit', minute: '2-digit' });
const ago = (iso) => {
  if (!iso) return 'never';
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 90) return 'just now'; if (s < 3600) return `${Math.round(s / 60)} min ago`; if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 14) return `${Math.round(s / 86400)} d ago`; return d0.format(Date.parse(iso));
};
const COLORS = ['#5ee0ff', '#a78bfa', '#7dffb2', '#ffc46b', '#f472b6', '#fb923c', '#60a5fa', '#c4f13b'];
const RANGES = [['24h', '24h'], ['7d', '7d'], ['30d', '30d'], ['90d', '90d'], ['1y', '1y'], ['all', 'All']];

// Lists load ~480px thumbnails (lazy, sized); full-size originals only in the offer-page gallery.
const stemOf = (f) => f.replace(/\.[a-z0-9]+$/i, '');
const thumbSrc = (o) => (o.photos?.[0] ? `/thumbs/${stemOf(o.photos[0])}.jpg` : (o.remote_photos?.[0] || '').replace(/;s=\d+x\d+/, ';s=480x360') || null);
const PAGE = 24; // cards rendered per list before "show more"
const store = {
  get(k, d) { try { return localStorage.getItem('olxw.' + k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('olxw.' + k, v); } catch {} },
};
let range = store.get('range', '30d');

/* ---- decisions: instant in the UI, posted in the background in order (persisted, retried, never lost) ----
   What a write entry turns into (path/body, and which HTTP statuses mean "never retry") lives in writes.js, kept pure and unit-tested
   on its own: that dispatch is exactly the part most likely to grow a new kind, and the part that silently drops everything when a
   kind is missing (a shape writeRequest() does not recognize throws instead — it stays visible and keeps retrying, it is never dropped). */
let lastDropped = 0;
const queue = createQueue({
  storage: (() => { try { localStorage.setItem('olxw.t', '1'); return localStorage; } catch { const m = {}; return { getItem: (k) => m[k] ?? null, setItem: (k, v) => { m[k] = v; } }; } })(),
  post: async (d) => {
    const w = writeRequest(d);
    if (!w) { console.error('queue: unrecognized entry', d); throw new Error('unrecognized change: ' + (d.kind || 'decision')); }   // a client bug, not a server one: must not be mistaken for "offer gone"
    const { r } = await tfetch('/api' + w.path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(w.body) }, API_CFG.write);   // a stalled POST must not block the queue forever: it times out and is retried
    if (w.final?.(r.status)) throw Object.assign(new Error('no longer valid — skipped'), { final: true });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    DC.markDirty();   // it landed after any read that was in flight: those answers predate it
  },
  onChange: (st) => {
    let el = document.getElementById('syncpill');
    if (!st.pending) { el?.remove(); if (st.sent) { refreshBadge(); warmCache(); } return; }
    if (!el) { el = document.createElement('button'); el.id = 'syncpill'; el.type = 'button'; el.onclick = () => queue.retryNow(); document.body.append(el); }
    el.className = st.failing ? 'bad' : ''; el.textContent = st.failing ? `⚠ ${st.pending} waiting for connection — tap to retry` : `⟳ ${st.pending} syncing`;
    if (st.dropped > lastDropped) toast(`${st.dropped - lastDropped} change${st.dropped - lastDropped > 1 ? 's' : ''} could not be saved (${st.lastError || 'no longer valid'}) — reload to see the current state`, true);   // a write the server refused for good must never vanish silently
    lastDropped = st.dropped;
  },
});
{ const enq = queue.enqueue; queue.enqueue = (d) => { DC.markDirty(); return enq(d); }; }
/* Connectivity recovery: a Tailscale path switch (direct ↔ DERP relay) or a cellular handoff never fires the browser's
   online/offline events — the interface itself never goes down — so the keepalive ping below doubles as the real reachability
   probe. Coming back from "down" (or an explicit 'online' event) flushes the write queue right away instead of waiting out
   its backoff, retries whatever read just failed instead of leaving a "Couldn't update" pill frozen until the user notices,
   and lets any open view retry its own failed load (onReconnect, cleared on route change — same lifecycle as onLeave below). */
let stalePillRetry = null, reconnectFns = [];
const onReconnect = (fn) => { reconnectFns.push(fn); return () => { reconnectFns = reconnectFns.filter((f) => f !== fn); }; };
function notifyReconnect() {
  queue.retryNow();
  if (app.dataset.stale === 'failed' && stalePillRetry) stalePillRetry();
  refreshBadge();
  for (const fn of reconnectFns.slice()) { try { fn(); } catch { /* a view's own retry failing must not break the others */ } }
}
/* Keep the path to the Mac awake while the app is on screen: after ~a minute of silence the tunnel falls back to the relay and the WireGuard session
   is dropped, and the next request pays seconds for the wake-up. One tiny request every 25 s while visible, and one at once when the app comes
   back to the foreground (so the wake-up starts before the first tap). Never while hidden. */
{ let ka = null, reachable = true;
  const ping = () => { if (document.hidden) return; tfetch('/api/diag/ping', { cache: 'no-store' }, 8000, true).then(() => { if (!reachable) notifyReconnect(); reachable = true; }, () => { reachable = false; }); };
  const start = () => { ka ??= setInterval(ping, 25000); }, stop = () => { clearInterval(ka); ka = null; };
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); else { ping(); start(); } }); if (!document.hidden) start(); }
addEventListener('online', notifyReconnect); document.addEventListener('visibilitychange', () => { if (!document.hidden) notifyReconnect(); });
const bumpCounts = (c, fromTab, to) => {
  if (fromTab === 'auto' && c.active_approved > 0) c.active_approved--; const dec = { pending: 'pending', approved: 'active_approved', auto: 'auto', rejected: 'rejected', removed: 'removed', scope: 'out_of_scope' }[fromTab]; if (dec && c[dec] > 0) c[dec]--;
  if (to === 'approved') c.active_approved++; else if (to === 'pending') c.pending++; else if (to === 'rejected') c.rejected++;
};
/** Optimistic shortlist (for buying) toggle, shared by every list that renders offerCard: flips the local flag + tab
 *  count at once, posts in the background, and puts the card back (with a toast) if the sync actually fails.
 *  `removeWhenOff`: drop the card from its list when un-starred (only correct while viewing the Shortlist tab itself). */
function toggleShortlist(itemId, btnEl, offers, counts, redraw, removeWhenOff) {
  const card = btnEl.closest('[data-oid]'); const oid = card.dataset.oid; const on = btnEl.dataset.shortlist === '1';
  const o = offers.find((x) => x.id === oid), idx = offers.findIndex((x) => x.id === oid);
  if (o) o.shortlisted = on;
  if (counts) counts.shortlisted = Math.max(0, (counts.shortlisted || 0) + (on ? 1 : -1));
  let removed = null;
  if (removeWhenOff && !on && idx >= 0) { card.classList.add('leaving'); removed = offers.splice(idx, 1)[0]; setTimeout(redraw, 200); }
  else redraw();
  api(`/items/${itemId}/offers/${oid}/shortlist`, { method: 'POST', body: { on } }).catch((er) => {
    if (o) o.shortlisted = !on; if (counts) counts.shortlisted = Math.max(0, (counts.shortlisted || 0) + (on ? -1 : 1));
    if (removed) offers.splice(idx, 0, removed);
    redraw(); toast(er.message, true);
  });
}

const perfLog = []; // last API calls + route loads, shown in Settings so a slow phone can be diagnosed
const perfNote = (e) => { perfLog.push({ t: Date.now(), ...e }); if (perfLog.length > 60) perfLog.shift(); };
rum.appInfo = () => ({ log: perfLog.slice(-40).map((x) => [x.k, String(x.path || '').replace(/\d{4,}/g, ':id').slice(0, 40), x.ms, x.err || x.status || 0, Math.round(x.t - (performance.timeOrigin || 0))]), queue: queue.state().pending });
/* ---- last-known data: every view paints at once from what this phone saw last (zero network), then revalidates ----
   DC = small LRU in localStorage (answers of read-only GETs, as text). A view run inside a "phase" gets its reads from DC; afterwards the same
   reads are fetched live in parallel and the view is redrawn only if something actually changed (silently if the user has not touched the page yet,
   otherwise via a "New data" pill). Entries older than the last change made from this phone (decision, move, edit) are never used for the instant
   paint, so a card you just rejected cannot come back; they still serve as the offline fallback. */
const DC = (() => {
  const P = 'olxw.d:', IDX = 'olxw.dx', MAX_TOTAL = 1200000, MAX_ONE = 300000;
  let idx = {}; try { idx = JSON.parse(localStorage.getItem(IDX) || '{}') || {}; } catch { idx = {}; }      // key -> [savedAt, size]
  const saveIdx = () => { try { localStorage.setItem(IDX, JSON.stringify(idx)); } catch { /* optional */ } };
  const drop = (k) => { delete idx[k]; try { localStorage.removeItem(P + k); } catch { /* optional */ } };
  const evict = (keep, target) => { const order = Object.keys(idx).filter((k) => k !== keep).sort((a, b) => idx[a][0] - idx[b][0]); let total = Object.values(idx).reduce((n, m) => n + m[1], 0); while (total > target && order.length) { const k = order.shift(); total -= idx[k][1]; drop(k); } };
  return {
    dirty: Number((() => { try { return localStorage.getItem('olxw.dirty'); } catch { return 0; } })()) || 0,
    get(k) { const m = idx[k]; if (!m) return null; let text = null; try { text = localStorage.getItem(P + k); } catch { /* blocked */ } if (text == null) { delete idx[k]; return null; } return { t: m[0], text }; },
    put(k, text) {
      if (text.length > MAX_ONE) { drop(k); return saveIdx(); }
      idx[k] = [Date.now(), text.length]; evict(k, MAX_TOTAL);
      try { localStorage.setItem(P + k, text); } catch { evict(k, MAX_TOTAL / 3); try { localStorage.setItem(P + k, text); } catch { delete idx[k]; } }
      saveIdx();
    },
    markDirty() { this.dirty = Date.now(); try { localStorage.setItem('olxw.dirty', String(this.dirty)); } catch { /* optional */ } },
  };
})();
const CACHEABLE = /^\/(overview|inbox|status|items-lite|items\/\d+(\/(offers|deck))?|offers\/[^/?]+|archive(\/status)?)(\?|$)/;
let phase = null;   // { used: Map(key -> {t,text}), fresh: Map(key -> text) | null, allowDirty, closed } while a view is being painted from last-known data
/** Inside a phase: the last-known (or just-fetched) text for this read, or undefined = go to the network. The first miss closes the phase. */
function cacheRead(key) {
  const ph = phase; if (!ph || ph.closed) return undefined;
  const f = ph.fresh?.get(key); if (f != null) return f;
  const hit = DC.get(key);
  if (hit && (ph.fresh || ph.allowDirty || hit.t > DC.dirty)) { if (!ph.fresh) ph.used.set(key, hit); return hit.text; }
  ph.closed = true; if (ph.offlineOnly) throw Object.assign(new Error('Can’t reach your Mac'), { offline: true, kind: 'offline' });   // offline fallback: saved data or nothing, never another wait
  return undefined;
}
/* Every request has a deadline: a stalled mobile connection must end in a visible, retryable error — never in an endless skeleton.
   Reads get one automatic retry. Errors carry .kind: 'timeout' | 'offline' | 'http'. Limits are overridable (tests): localStorage olxw.apicfg = {"read":ms,"write":ms}. */
const API_CFG = { read: 12000, write: 20000, retryDelay: 400, slowAfter: 4000, ...(() => { try { return JSON.parse(localStorage.getItem('olxw.apicfg') || '{}'); } catch { return {}; } })() };
let netWaiting = 0, netWaitTimer = null;
const netWaitUi = () => {   // one quiet pill while any request has been pending for a while: the app is waiting, not broken
  let el = document.getElementById('netwait');
  if (!netWaiting) { clearTimeout(netWaitTimer); netWaitTimer = null; el?.remove(); return; }
  if (el || netWaitTimer) return;
  netWaitTimer = setTimeout(() => { netWaitTimer = null; if (!netWaiting || document.getElementById('netwait')) return; el = document.createElement('div'); el.id = 'netwait'; el.textContent = 'Waiting for your Mac…'; document.body.append(el); }, API_CFG.slowAfter);
};
/** fetch with a hard deadline that also covers reading the body. Resolves { r, text }; rejects with .kind 'timeout' | 'offline'. */
async function tfetch(url, init = {}, ms = API_CFG.read, bg = false) {
  const ac = new AbortController(); let timedOut = false; const timer = setTimeout(() => { timedOut = true; ac.abort(); }, ms);
  if (!bg) { netWaiting++; netWaitUi(); }
  try { const r = await fetch(url, { ...init, signal: ac.signal }); const text = await r.text(); return { r, text }; }
  catch (e) {
    throw Object.assign(new Error(timedOut ? `No answer from your Mac after ${Math.round(ms / 1000)} s` : 'Can’t reach your Mac'), { offline: true, kind: timedOut ? 'timeout' : 'offline' });
  } finally { clearTimeout(timer); if (!bg) { netWaiting--; netWaitUi(); } }
}
const errKind = (e) => (e?.kind === 'timeout' ? 'timed out' : e?.kind === 'offline' ? 'no connection' : e?.status ? 'HTTP ' + e.status : 'error');
let forceFresh = false;   // set during a pull-to-refresh of a whole screen: every read bypasses the saved-data layer, the service worker and the HTTP cache
async function api(path, opts = {}) {
  const t0 = performance.now(); const { fresh, timeout, retry, live, bg, raw, ...rest } = opts;
  const init = rest.body ? { method: 'POST', headers: { 'content-type': 'application/json' }, ...rest, body: JSON.stringify(rest.body) } : { ...rest };
  const write = (init.method ?? 'GET').toUpperCase() !== 'GET', cacheable = !write && CACHEABLE.test(path);
  if (cacheable && !live) { const text = cacheRead(path); if (text !== undefined) { try { return JSON.parse(text); } catch { /* unreadable entry: fetch it */ } } }
  if (fresh || forceFresh) init.cache = 'no-cache'; // explicit refresh: revalidate with the server, not the HTTP cache
  const tries = write ? 1 : 1 + (retry ?? 1);   // writes are never repeated automatically (not idempotent)
  let got;
  for (let n = 1; ; n++) {
    try { got = await tfetch('/api' + path, init, timeout ?? (write ? API_CFG.write : API_CFG.read), !!bg); break; }
    catch (e) {
      perfNote({ k: 'api', path: path.split('?')[0], ms: Math.round(performance.now() - t0), err: e.kind || 'offline' });
      if (n >= tries) throw e;
      await new Promise((r) => setTimeout(r, API_CFG.retryDelay));
    }
  }
  const { r, text } = got; rum.mark('api');
  perfNote({ k: 'api', path: path.split('?')[0], ms: Math.round(performance.now() - t0), status: r.status, sw: !!navigator.serviceWorker?.controller });
  let j = {}; try { j = text ? JSON.parse(text) : {}; } catch { /* non-JSON body */ }
  if (!r.ok && r.status !== 202) throw Object.assign(new Error(j.error || j.reason || r.statusText || 'HTTP ' + r.status), { status: r.status, body: j, kind: 'http' });
  if (cacheable && r.status === 200) DC.put(path, text);
  if (write && !/^\/(timing|netlog|push|diag|preview|parse-url|export|backup)/.test(path)) DC.markDirty();   // this phone changed something: older saved answers are no longer trusted for the instant paint
  return raw ? text : j;
}
function toast(msg, err, action, link) {
  const t = document.createElement('div'); t.className = 'toast' + (err ? ' err' : ''); const sp = document.createElement('span'); sp.textContent = msg; t.append(sp);
  if (link) { const a = document.createElement('a'); a.href = link.href; a.textContent = link.label; a.className = 'btn sm'; a.onclick = () => t.remove(); t.append(a); }
  if (action) { const b = document.createElement('button'); b.className = 'btn sm'; b.textContent = action.label; b.onclick = async () => { b.disabled = true; t.remove(); try { await action.fn(); } catch (e) { toast(e.message, true); } }; t.append(b); }
  $('#toasts').append(t); setTimeout(() => t.remove(), action || link ? 9000 : 4500);
}
const sorts = sortStore();
/** Entry point rule: opening an item from its Dashboard tile defaults to "Price: high to low" for that visit, but ONLY where the owner has no stored sort for that item+tab
 *  (a stored choice always wins, from every entry point). The default is never written to storage; it lives for the visit (sessionStorage, so a reload keeps it). */
const DASH_KEY = 'olxw.dashdef';
const dashVisit = { get: () => { try { return sessionStorage.getItem(DASH_KEY); } catch { return null; } }, set: (id) => { try { sessionStorage.setItem(DASH_KEY, String(id)); } catch { /* optional */ } }, clear: () => { try { sessionStorage.removeItem(DASH_KEY); } catch { /* optional */ } } };
const entrySortFor = (scope, itemId) => entrySort(sorts.get(scope), dashVisit.get(), itemId);
/** Compact sort sheet shared by every list. onPick(key) / onReset(). `ctx` = { yearCap, itemOnly }. */
function openSortSheet({ current, ctx, onPick, onReset, title = 'Sort by' }) {
  const opts = sortsFor(ctx);
  const sh = openSheet(title, `<div class="sortlist">${opts.map((o) => `<button type="button" class="srow ${o.key === current ? 'on' : ''}" data-k="${o.key}"><span class="sr-t"><b>${esc(o.label)}</b>${o.hint ? `<small>${esc(o.hint)}</small>` : ''}</span><span class="sr-c">${o.key === current ? '✓' : ''}</span></button>`).join('')}</div><button type="button" class="btn sm" data-reset style="margin-top:12px" ${current === DEFAULT_SORT ? 'disabled' : ''}>Reset to default (${esc(sortShort(DEFAULT_SORT))})</button>`);
  sh.querySelector('.sheet-b').onclick = (e) => { const k = e.target.closest('[data-k]')?.dataset.k; if (k) { closeSheet(); onPick(k); } else if (e.target.closest('[data-reset]')) { closeSheet(); onReset(); } };
}
const sortBtn = (key, id = 'sort-b') => `<button type="button" class="btn sm sortb" id="${id}" aria-label="Sort: ${esc(sortShort(key))}" title="Sort order">⇅ ${esc(sortShort(key))}</button>`;
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
function openSheet(title, bodyHtml) {
  closeSheet(); const s = document.createElement('div'); s.id = 'sheet';
  s.innerHTML = `<div class="sheet-bg" data-close></div><div class="sheet" role="dialog" aria-modal="true"><div class="sheet-grab" aria-hidden="true"><i></i></div><div class="sheet-h"><div class="sheet-t">${title}</div><button type="button" class="btn sm" data-close aria-label="Close">✕</button></div><div class="sheet-b">${bodyHtml}</div></div>`;
  document.body.append(s); requestAnimationFrame(() => s.classList.add('open'));
  attachSheetDrag(s, () => { if (document.getElementById('sheet') === s) closeSheet(); });
  s.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeSheet(); });
  return s;
}
function closeSheet() { const el = document.getElementById('sheet'); if (!el) return; const f = el._onClose; el.remove(); f?.(); }
addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });

/** "Move to…" sheet: likely siblings first. Pending offers move in one tap; others choose keep-status or pending. */
async function openMoveSheet({ itemId, itemName, offer, onDone, onCancel, origin = null }) {   // origin = { id, name } of the item this offer was moved here from: offers a one-tap "Move back"
  let didMove = false;
  const sh = openSheet(`Move “${esc(clip(offer.title, 44))}”<small>from <b>${esc(itemName)}</b></small>`, '<div class="skeleton" style="height:140px"></div>');
  sh._onClose = () => { if (!didMove) onCancel?.(); };
  let targets; try { targets = await api(`/items/${itemId}/move-targets`); } catch (e) { closeSheet(); return toast(e.message, true); }
  const pend = offer.status === 'pending';
  const row = (t) => `<div class="mrow"><div class="mn">${esc(t.name)}</div><div class="mb">${pend ? `<button class="btn primary" data-to="${t.id}" data-mode="keep">Move</button>` : `<button class="btn primary" data-to="${t.id}" data-mode="keep">Move, keep ${esc(offer.status)}</button><button class="btn" data-to="${t.id}" data-mode="pending">Move to pending</button>`}</div></div>`;
  if (origin && !targets.some((t) => t.id === origin.id)) origin = null;   // the origin item no longer exists: only "move elsewhere"
  if (origin) targets = targets.filter((t) => t.id !== origin.id);
  const sib = targets.filter((t) => t.sibling), rest = targets.filter((t) => !t.sibling);
  const originRow = () => origin ? `<div class="mh" style="margin-top:0">Moved here from</div><div class="mrow origin"><div class="mn">↩ ${esc(origin.name)}</div><div class="mb">${pend ? `<button class="btn primary" data-to="${origin.id}" data-mode="keep" data-back>Move back</button>` : `<button class="btn primary" data-to="${origin.id}" data-mode="keep" data-back>Move back, keep ${esc(offer.status)}</button><button class="btn" data-to="${origin.id}" data-mode="pending" data-back>Move back to pending</button>`}</div></div><div class="mh">Or move it somewhere else</div>` : '';
  const body = sh.querySelector('.sheet-b'); const listHtml = () => originRow() + `<button type="button" class="btn primary newlist" data-newlist>＋ New list…</button>` + (sib.length ? `<div class="mh">Likely</div>${sib.map(row).join('')}` : '') + (rest.length ? `<div class="mh">${sib.length ? 'Other items' : 'Items'}</div>${rest.map(row).join('')}` : '') + (targets.length ? '' : '<div class="muted">No other tracked items.</div>') + '<div class="muted" style="font-size:12px;margin-top:10px">Price history and photos move with the offer. It stays out of this item’s inbox from now on.</div>';
  body.innerHTML = listHtml();
  const finish = (r, label) => {
    didMove = true; closeSheet();
    toast(`${label} ${r.to_name}${r.status === 'pending' ? ' (pending)' : ' (' + r.status + ')'}`, false, { label: 'Undo', fn: async () => { await api(`/moves/${r.move_id}/undo`, { method: 'POST', body: {} }); toast('Move undone'); onDone?.({ undone: true }); refreshBadge(); } }, r.item_id ? { label: 'Open list', href: `#/item/${r.item_id}/pending` } : null);
    onDone?.(r); refreshBadge();
  };
  body.onclick = async (e) => {
    if (e.target.closest('[data-newlist]')) return newListStep();
    const b = e.target.closest('[data-to]'); if (!b) return; sh.querySelectorAll('button').forEach((x) => (x.disabled = true));
    try {
      const r = await api(`/items/${itemId}/offers/${offer.id}/move`, { method: 'POST', body: { to_item: +b.dataset.to, mode: b.dataset.mode } });
      finish(r, b.hasAttribute('data-back') ? 'Moved back to' : 'Moved to');
    } catch (er) { toast(er.message, true); sh.querySelectorAll('button').forEach((x) => (x.disabled = false)); }
  };

  /* ---- inline "new list" step: same sheet, no wizard ---- */
  async function newListStep() {
    body.innerHTML = '<div class="skeleton" style="height:180px"></div>';
    let off = offer; try { if (off.category_id === undefined || off.title == null) off = { ...offer, ...(await api('/offers/' + offer.id)).offer }; } catch { /* use what we have */ }
    let tree = null; try { tree = (await api('/categories')); } catch { /* category stays optional */ }
    const f = { name: suggestListName(off.title), query: '', category: categoryOf(tree?.list ?? [], off.category_id), showMore: false };
    f.query = f.name; let queryTouched = false;
    const yearCap = () => !!f.category && (tree?.caps?.year_prefixes || []).some((x) => f.category.path === x || f.category.path.startsWith(x + '/'));
    const render = () => {
      body.innerHTML = `<div class="nl"><div class="mh" style="margin-top:0">New list</div>
        <label class="f"><span>Name</span><input id="nl-name" value="${esc(f.name)}" placeholder="e.g. PlayStation 5" autocomplete="off" enterkeyhint="next"></label>
        <label class="f"><span>Search words</span><input id="nl-query" value="${esc(f.query)}" autocomplete="off"></label>
        <div class="f"><span style="display:block;margin-bottom:4px">Category</span><div class="nl-cat"><b>${f.category ? esc(f.category.label) : 'Any category'}</b><button type="button" class="btn sm" id="nl-cat-b">Change</button></div></div>
        <details class="paste" ${f.showMore ? 'open' : ''} id="nl-more"><summary>More filters</summary>
          <div class="form" style="margin-top:8px"><label class="f"><span>Min price (zł)</span><input id="nl-pmin" type="number" inputmode="numeric" min="0"></label><label class="f"><span>Max price (zł)</span><input id="nl-pmax" type="number" inputmode="numeric" min="0"></label>
          ${yearCap() ? '<label class="f"><span>Year from</span><input id="nl-ymin" type="number" inputmode="numeric"></label><label class="f"><span>Year to</span><input id="nl-ymax" type="number" inputmode="numeric"></label>' : ''}
          <div class="f full"><span style="display:block;margin-bottom:4px">Condition</span><div class="seg" id="nl-cond"><button type="button" data-c="" class="on">Any</button><button type="button" data-c="new">New</button><button type="button" data-c="used">Used</button></div></div>
          <label class="f full"><span>Must contain</span><input id="nl-req" placeholder="ps5"></label><label class="f full"><span>Exclude if title contains</span><input id="nl-exc" placeholder="uszkodzona,etui"></label></div></details>
        <div class="nl-err" id="nl-err" hidden></div>
        <div class="nl-act">${offer.status === 'pending' ? '<button type="button" class="btn primary" data-go="keep">Create list and move</button>' : `<button type="button" class="btn primary" data-go="keep">Create &amp; move, keep ${esc(offer.status)}</button><button type="button" class="btn" data-go="pending">Create &amp; move to pending</button>`}</div>
        <div class="row" style="margin-top:8px"><button type="button" class="btn sm" data-go="edit">Create and edit search…</button><button type="button" class="btn sm" data-back>← Back</button></div></div>`;
      wire();
    };
    const val = (id) => body.querySelector(id)?.value ?? '';
    function wire() {
      body.querySelector('#nl-name').oninput = (e) => { f.name = e.target.value; if (!queryTouched) { f.query = f.name; body.querySelector('#nl-query').value = f.name; } };
      body.querySelector('#nl-query').oninput = (e) => { f.query = e.target.value; queryTouched = true; };
      body.querySelector('#nl-more').ontoggle = (e) => { f.showMore = e.target.open; };
      body.querySelectorAll('#nl-cond button').forEach((b) => (b.onclick = () => { body.querySelectorAll('#nl-cond button').forEach((x) => x.classList.toggle('on', x === b)); }));
      body.querySelector('#nl-cat-b').onclick = () => catPicker();
      body.onclick = async (e) => {
        if (e.target.closest('[data-back]')) { body.innerHTML = listHtml(); body.onclick = listClick; return; }
        const go = e.target.closest('[data-go]')?.dataset.go; if (!go) return;
        const err = body.querySelector('#nl-err'); err.hidden = true;
        const item = { name: f.name.trim(), query: f.query.trim() || f.name.trim(), category_id: f.category?.id ?? null, category_path: f.category?.path ?? null,
          price_min: val('#nl-pmin') || null, price_max: val('#nl-pmax') || null, year_min: val('#nl-ymin') || null, year_max: val('#nl-ymax') || null,
          condition: body.querySelector('#nl-cond .on')?.dataset.c || null, require_terms: val('#nl-req') || null, exclude_terms: val('#nl-exc') || null };
        if (!item.name) { err.textContent = 'Give the list a name.'; err.hidden = false; return; }
        body.querySelectorAll('button').forEach((x) => (x.disabled = true));
        try {
          const r = await api(`/items/${itemId}/offers/${offer.id}/move-new`, { method: 'POST', body: { item, mode: go === 'pending' ? 'pending' : 'keep' } });
          finish(r, 'Created list and moved to'); if (go === 'edit') location.hash = `#/item/${r.item_id}/edit`;
        } catch (er) { body.querySelectorAll('button').forEach((x) => (x.disabled = false)); err.textContent = er.offline ? 'Can’t reach your Mac — nothing was created. Try again when you are back online.' : er.message; err.hidden = false; }
      };
    }
    const listClick = body.onclick;
    function catPicker() {
      const fold = (x) => x.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      body.innerHTML = `<div class="nl"><div class="mh" style="margin-top:0">Category</div><input id="cp-q" type="search" placeholder="Search categories…" autocomplete="off"><div class="catlist" id="cp-l" style="max-height:40vh"></div><div class="row" style="margin-top:8px"><button type="button" class="btn sm" data-any>Any category</button><button type="button" class="btn sm" data-cback>← Back</button></div></div>`;
      const label = (c) => categoryOf(tree?.list ?? [], c.id)?.label ?? '';
      const draw = (q) => { const l = (tree?.list ?? []).filter((c) => !q || fold(c.name).includes(fold(q))).sort((a, b) => b.count - a.count).slice(0, 40); body.querySelector('#cp-l').innerHTML = l.map((c) => `<div class="catrow"><button type="button" class="main" data-pick="${c.id}"><span class="muted">${esc(label({ id: c.parentId }) || '')}${c.parentId ? ' › ' : ''}</span><b>${esc(c.name)}</b></button></div>`).join('') || '<div class="muted" style="padding:12px">No match.</div>'; };
      draw(''); body.querySelector('#cp-q').oninput = (e) => draw(e.target.value);
      body.onclick = (e) => { const p = e.target.closest('[data-pick]'); if (p) { f.category = categoryOf(tree.list, +p.dataset.pick); render(); } else if (e.target.closest('[data-any]')) { f.category = null; render(); } else if (e.target.closest('[data-cback]')) render(); };
    }
    render();
  }
}

/** Sticky context bar: which list am I looking at. Tap = jump menu. */
const ctxHtml = (name, tab, n) => `<div class="ctxbar" id="ctx"><button type="button" class="ctx" id="ctx-b" aria-label="Switch list"><span class="ctx-t"><b>${esc(name)}</b><i>·</i>${esc(tab)}<i>·</i><em>${n}</em></span><span class="ctx-c">▾</span></button><button type="button" class="ib-ico" id="ctx-r" aria-label="Refresh" title="Refresh">↻</button></div>`;
const setCtx = (name, tab, n) => { const t = document.querySelector('#ctx .ctx-t'); if (t) { const h = `<b>${esc(name)}</b><i>·</i>${esc(tab)}<i>·</i><em>${n}</em>`; if (t.innerHTML !== h) t.innerHTML = h; } };
async function openJump({ currentId, tab, tabs, onItem, onTab }) {
  const sh = openSheet('Switch list', '<div class="skeleton" style="height:140px"></div>');
  let items; try { items = await api('/items-lite'); } catch (e) { closeSheet(); return toast(e.message, true); }
  sh.querySelector('.sheet-b').innerHTML = (tabs ? `<div class="mh">View</div><div class="chips" id="jt">${tabs.map(([k, l, n]) => `<button type="button" class="chip tog ${k === tab ? 'on' : ''}" data-tab="${k}">${esc(l)} <b>${n}</b></button>`).join('')}</div>` : '') + `<div class="mh">Item</div>${items.map((i) => `<button type="button" class="jrow ${i.id === currentId ? 'cur' : ''}" data-item="${i.id}"><span>${esc(i.name)}</span><span class="pill">${i.pending}</span></button>`).join('')}`;
  sh.querySelector('.sheet-b').onclick = (e) => { const t = e.target.closest('[data-tab]'), i = e.target.closest('[data-item]'); if (t) { closeSheet(); onTab?.(t.dataset.tab); } else if (i) { closeSheet(); onItem?.(+i.dataset.item); } };
}
let hdrObs = null;
function syncHeaderHeight() { const h = document.querySelector('header.top'); if (!h) return; const set = () => document.documentElement.style.setProperty('--hdr-h', h.offsetHeight + 'px'); set(); if (!hdrObs && window.ResizeObserver) { hdrObs = new ResizeObserver(set); hdrObs.observe(h); } }
let scrollOff = null;

let charts = [], poll = null;
const leaveFns = []; const onLeave = (fn) => leaveFns.push(fn);
let refresher = null; const setRefresher = (fn) => { refresher = fn; };     // the current view's refetch-in-place (null = pull-to-refresh disabled, e.g. inside the deck)
let refreshing = false, ptrTimer = null;
/** Refetch the current view in place (also used by the ↻ button): no reload, scroll/tab/'show more' state and queued decisions are kept. */
async function doRefresh() {
  if (!refresher || refreshing) return false; refreshing = true; const ptr = document.getElementById('ptr'); ptr?.classList.add('busy');
  document.querySelectorAll('#ctx-r').forEach((b) => b.classList.add('spin'));
  try { await refresher(); queue.resume(); ptrFlash('Updated just now'); return true; }
  catch (e) { ptrFlash('Couldn’t refresh', true); toast(e.offline ? 'Can’t reach your Mac' : e.message, true, { label: 'Retry', fn: () => doRefresh() }); return false; }
  finally { refreshing = false; ptr?.classList.remove('busy'); document.querySelectorAll('#ctx-r').forEach((b) => b.classList.remove('spin')); }
}
function ptrFlash(text, bad) { const ptr = document.getElementById('ptr'); if (!ptr) return; const pill = ptr.querySelector('.pill-ptr'); ptr.querySelector('.txt').textContent = text; ptr.querySelector('.arr').textContent = bad ? '⚠' : '✓'; pill.style.transition = 'transform .25s, opacity .25s'; pill.style.transform = 'translate3d(0,0,0)'; pill.style.opacity = '1'; clearTimeout(ptrTimer); ptrTimer = setTimeout(() => { pill.style.transform = 'translate3d(0,-56px,0)'; pill.style.opacity = '0'; }, 1400); }
/** Pull-to-refresh (iOS standalone has none): only at scrollY 0, never with a sheet/viewer/deck open, never from inside horizontal scrollers or form controls. */
function setupPull() {
  const cfg = (() => { try { return { ...GESTURE_DEFAULTS, ...JSON.parse(localStorage.getItem('olxw.deckcfg') || '{}') }; } catch { return GESTURE_DEFAULTS; } })();
  const pull = createPull(cfg); const el = document.createElement('div'); el.id = 'ptr'; el.innerHTML = '<div class="pill-ptr"><span class="arr">↓</span><span class="txt">Pull to refresh</span></div>'; document.body.append(el);
  const pill = el.querySelector('.pill-ptr'), txt = el.querySelector('.txt'), arr = el.querySelector('.arr');
  const hscroll = (t) => { for (let n = t; n && n !== document.body; n = n.parentElement) { if (n.scrollWidth > n.clientWidth + 2 && /(auto|scroll)/.test(getComputedStyle(n).overflowX)) return true; } return false; };
  const blocked = (t) => !refresher || refreshing || !!document.getElementById('sheet') || !!document.getElementById('scanpanel') || !!document.getElementById('viewer') || document.body.classList.contains('deck-open') || document.body.classList.contains('ord-dragging') || !!document.querySelector('.sortable.ord-edit') || !!t.closest?.('input,textarea,select,.sc-inline,.chart,.seg,.tabs,.thumbs,.chips,.catlist');
  let onMove = null, onEnd = null;
  const draw = (off, armed) => { pill.style.transition = 'none'; pill.style.transform = `translate3d(0,${off - 56}px,0)`; pill.style.opacity = String(Math.min(1, off / 36)); el.classList.toggle('armed', armed); arr.textContent = '↓'; txt.textContent = armed ? 'Release to refresh' : 'Pull to refresh'; };
  const settle = (to, op) => { pill.style.transition = 'transform .25s cubic-bezier(.2,.8,.2,1), opacity .2s'; pill.style.transform = `translate3d(0,${to}px,0)`; pill.style.opacity = op; };
  const detach = () => { if (onMove) document.removeEventListener('touchmove', onMove); if (onEnd) { document.removeEventListener('touchend', onEnd); document.removeEventListener('touchcancel', onEnd); } onMove = onEnd = null; };
  document.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || !pull.start({ y: e.touches[0].clientY, scrollTop: window.scrollY, blocked: blocked(e.target), inHScroll: hscroll(e.target) })) return;
    onMove = (ev) => { if (document.body.classList.contains('ord-dragging')) { pull.cancel(); detach(); settle(-56, 0); return; }   // a card was lifted (long-press): that is a drag, never a pull
      const r = pull.move({ y: ev.touches[0].clientY }); if (!r.active) { detach(); return; } if (r.offset > 0) { if (ev.cancelable) ev.preventDefault(); draw(r.offset, r.armed); } };   // non-passive ONLY while a pull is active
    onEnd = async () => { detach(); const r = pull.end(); if (r.refresh) { arr.textContent = '↓'; txt.textContent = 'Refreshing…'; settle(0, 1); await doRefresh(); } else settle(-56, 0); };
    document.addEventListener('touchmove', onMove, { passive: false }); document.addEventListener('touchend', onEnd); document.addEventListener('touchcancel', onEnd);
  }, { passive: true });
}
const cleanup = () => { charts.forEach((c) => c.destroy()); charts = []; clearTimeout(poll); poll = null; scrollOff?.(); scrollOff = null; closeSheet(); closeScanPanel(); refresher = null; reconnectFns = []; while (leaveFns.length) { try { leaveFns.pop()(); } catch { /* ignore */ } } };

/* ---------- shell: status + banner ---------- */
async function refreshShell(overview) {
  const st = overview?.scheduler ?? await api('/status');
  const anyRun = overview?.items?.some((i) => i.running) || st.running;
  const dot = st.blocked ? 'bad' : anyRun ? 'run' : '';
  const nextBit = st.schedule ? (anyRun ? '' : st.next_scan_at ? ` · next scan around ${hm.format(Date.parse(st.next_scan_at))}` : '') : ' · auto-scan off';
  $('#status').innerHTML = `<span class="dotlive ${dot}"></span><span>${anyRun ? 'Scraping…' : st.last_ok_at ? 'Last scan ' + ago(st.last_ok_at) : 'No scan yet'}${st.photos_pending ? ` · ${st.photos_pending} photo sets downloading` : ''}${nextBit}${mailBit(st.mail)}</span>`;
  $('#banner').innerHTML = st.blocked ? `<div class="warn"><b>OLX appears to be blocking automated access</b> (${esc(st.blocked.message || 'HTTP 403/429')}) since ${ago(st.blocked.started_at)}. Scraping is paused for a few hours to stay polite; data collected so far is intact.</div>` : '';
  return anyRun;
}
function mailBit(m) {
  if (!m) return '';
  if (!m.configured) return ' · ✉ off';
  if (m.retrying) return ` · <span style="color:var(--amber)" title="${esc(m.last?.error || '')}">✉ retrying (${m.retrying})</span>`;
  if (m.last?.status === 'failed') return ` · <span style="color:var(--red)" title="${esc(m.last.error || '')}">✉ last ${m.last.kind} FAILED</span>`;
  return m.last_sent ? ` · ✉ ${m.last_sent.kind} sent ${ago(m.last_sent.sent_at)}` : ' · ✉ ready';
}
let lastPending = 0;
function setPending(n) {
  lastPending = n;
  for (const id of ['#nav-pending', '#tab-pending']) { const p = $(id); if (p) { p.hidden = !n; p.textContent = n > 99 ? '99+' : n; } }
  try { if (n > 0) navigator.setAppBadge?.(n); else navigator.clearAppBadge?.(); } catch { /* Badging API is optional */ }
}
/** Badge = pending offers awaiting review = the Inbox number (server-side single definition). */
async function refreshBadge() { try { setPending((await api('/badge', { bg: true })).count); } catch { /* offline: keep last value */ } }

/* ---------- scans: start one (or join the one already running) and watch it live ---------- */
/* the Dashboard's embedded log: one instance for as long as the Dashboard is the route (survives its own re-renders and pull-to-refresh) */
let dashScan = null, dashScanEnd = () => {};
const dropDashScan = () => { dashScan?.destroy(); dashScan = null; };
async function startScan(button, path, title, onEnd) {
  button.disabled = true;
  try { await api(path, { method: 'POST', body: {} }); }
  catch (e) { if (e.status !== 409) { button.disabled = false; return toast(e.message, true); } }   // 409 = already running: attach to it instead of starting a second one
  button.disabled = false;
  openScanPanel({ title, onEnd });
}

/* ---------- views ---------- */
async function viewDashboard() {
  let sortable = null, ordEdit = false; onLeave(() => sortable?.destroy());
  app.innerHTML = '<div class="stack"><div class="skeleton" style="height:90px"></div><div class="skeleton" style="height:320px"></div></div>';
  const load = async () => {
    // Queued decisions not yet on the server would make every count look stale: let them land first (short wait), then read fresh.
    if (queue.state().pending) await queue.drained(2500).catch(() => {});
    let o = await api('/overview?range=' + range, { fresh: !!queue.state().sent || queue.state().pending > 0 });
    setPending(o.stats.pending);
    const running = await refreshShell(o);
    render(o);
    if (running) poll = setTimeout(() => location.hash.match(/^#\/?$/) && load().catch(() => {}), 3000);
  };
  const render = (o) => {
    charts.forEach((c) => c.destroy()); charts = [];
    const withData = o.items.filter((i) => i.series.some((p) => p.count));
    const idxSeries = withData.map((it) => {
      const pts = it.series.filter((p) => p.median != null); const base = pts[0]?.median;
      return { key: 'i' + it.id, label: it.name, color: COLORS[(it.id - 1) % COLORS.length], width: 2, glow: false, points: pts.map((p) => [p.t, ((p.median / base) - 1) * 100]) };
    });
    app.innerHTML = `
    <div class="stack fade">
      <div class="row between"><div><h1>Price radar</h1><div class="muted">Approved offers only · median price per tracked item</div></div>
        <div class="row"><div class="seg" id="range">${RANGES.map(([k, l]) => `<button data-r="${k}" class="${k === range ? 'on' : ''}">${l}</button>`).join('')}</div>
        <button class="btn primary" id="runall">⟳ Scan all now</button><button class="btn" id="add">＋ Track item</button></div></div>
      <div id="scanslot"></div>
      <div class="kpis">
        <div class="panel kpi"><div class="l">Tracked items</div><div class="v">${o.stats.items}</div><div class="s">${o.stats.active_approved} approved live offers</div></div>
        <a class="panel kpi accent hover" href="#/inbox" style="color:inherit;text-decoration:none"><div class="l">Pending review</div><div class="v">${o.stats.pending}</div><div class="s" title="Pending = waiting for your decision and inside the search scope. Out-of-scope offers are not counted.">${o.stats.pending_breakdown?.out_of_scope ? `${o.stats.pending_breakdown.out_of_scope} out of scope not counted →` : 'awaiting your decision →'}${queue.state().pending ? ` · ${queue.state().pending} syncing` : ''}</div></a>
        <div class="panel kpi"><div class="l">Price drops</div><div class="v" style="color:var(--mint)">${o.stats.drops}</div><div class="s">in selected range</div></div>
        <div class="panel kpi"><div class="l">Price rises</div><div class="v" style="color:var(--red)">${o.stats.rises}</div><div class="s">in selected range</div></div>
      </div>
      <div class="panel"><div class="card-h"><h2>All items · median price change since start of range</h2><div class="legend">${idxSeries.map((s) => `<span><i style="background:${s.color}"></i> ${esc(s.label)}</span>`).join('')}</div></div><div id="idx"></div></div>
      <div class="layout">
        <div><div class="row between ord-bar"><h2>Tracked items</h2><div class="row"><button class="btn sm" id="ord-reset" ${o.order_custom ? '' : 'hidden'}>Reset order</button><button class="btn sm" id="ord-edit" aria-pressed="${ordEdit}">${ordEdit ? 'Done' : 'Edit order'}</button></div></div>
        <div class="grid2 sortable${ordEdit ? ' ord-edit' : ''}" id="cards">${o.items.map((it, n) => card(it, n)).join('')}</div></div>
        <aside class="panel" style="position:sticky;top:76px"><div class="card-h"><h2>Recent price changes</h2><span class="muted" style="font-size:12px">${RANGES.find((r) => r[0] === range)[1]}</span></div>
          <div class="feed">${o.changes.length ? o.changes.map(feedItem).join('') : '<div class="muted" style="padding:20px 4px">No price changes among approved offers in this range yet. Approve offers from the inbox, then changes show up after the next scans.</div>'}</div></aside>
      </div>
    </div>`;
    const idxEl = $('#idx');
    charts.push(lineChart(idxEl, { id: 'idx', height: 240, series: idxSeries, yFmt: (v) => (v > 0 ? '+' : '') + v.toFixed(0) + '%', empty: 'Approve some offers to see trends', tMax: Date.now() }));
    o.items.forEach((it) => {
      const el = $(`#c${it.id}`); if (!el) return;
      const pts = (k) => it.series.filter((p) => p[k] != null).map((p) => [p.t, p[k]]);
      charts.push(lineChart(el, { id: 'c' + it.id, compact: true, height: 110, series: [
        { key: 'min', label: 'Min', color: '#7dffb2', width: 1.3, opacity: .75, points: pts('min') },
        { key: 'median', label: 'Median', color: COLORS[(it.id - 1) % COLORS.length], width: 2.2, glow: true, area: true, points: pts('median') }], empty: 'No approved offers yet' }));
    });
    sortable?.destroy();
    sortable = makeSortable($('#cards'), { onReorder: (ids) => { queue.enqueue({ kind: 'order', ids }); o.order_custom = true; $('#ord-reset').hidden = false; }, topInset: () => Math.max(0, document.querySelector('header.top')?.getBoundingClientRect().bottom ?? 60), bottomInset: () => document.querySelector('.tabbar')?.offsetHeight ?? 70 });
    sortable.setEdit(ordEdit);
    const cardsEl = $('#cards');
    // THE WHOLE TILE opens its item (it looks tappable; for a long time only the title text was). Its own links/buttons keep their behaviour,
    // Edit order mode never navigates, and the click after a real drag is swallowed by the sortable before it gets here.
    cardsEl.addEventListener('click', (e) => {
      if (e.defaultPrevented || cardsEl.classList.contains('ord-edit') || e.target.closest('a, button, input, select, label')) return;
      const tile = e.target.closest('.ord-card[data-id]'); if (!tile || String(getSelection?.() ?? '')) return;
      dashVisit.set(+tile.dataset.id); location.hash = `#/item/${tile.dataset.id}`;   // same entry point as the title: price high to low unless a sort is stored
    });
    cardsEl.addEventListener('click', (e) => { const tl = e.target.closest('a[href^="#/item/"]'); if (tl && !e.defaultPrevented && !cardsEl.classList.contains('ord-edit')) dashVisit.set(+tl.getAttribute('href').split('/')[2]); const b = e.target.closest('.ord-up, .ord-dn'); if (!b) return; const c = b.closest('[data-id]'); sortable.move(+c.dataset.id, b.classList.contains('ord-up') ? -1 : 1); b.focus?.(); });
    cardsEl.addEventListener('keydown', (e) => { const h = e.target.closest('.ord-h'); if (!h || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return; e.preventDefault(); sortable.move(+h.closest('[data-id]').dataset.id, e.key === 'ArrowUp' ? -1 : 1); h.focus(); });
    $('#ord-edit').onclick = () => { ordEdit = !ordEdit; sortable.setEdit(ordEdit); $('#ord-edit').textContent = ordEdit ? 'Done' : 'Edit order'; $('#ord-edit').setAttribute('aria-pressed', String(ordEdit)); };
    $('#ord-reset').onclick = async () => { queue.enqueue({ kind: 'order-reset' }); toast('Order reset to the standard order'); await queue.drained(8000).catch(() => toast('Still syncing — it will finish in the background', true)); load(); };
    $('#range').onclick = (e) => { const r = e.target.dataset.r; if (!r) return; range = r; store.set('range', r); load(); };
    // inline scan log right under the button: appears by itself whenever a scan runs (started here, on a schedule, or from an item page)
    dashScanEnd = () => { if (/^#?\/?$/.test(location.hash)) load().catch(() => {}); };
    dashScan ??= inlineScanLog({ onEnd: () => dashScanEnd() });
    dashScan.mount($('#scanslot'));
    $('#runall').onclick = async (e) => {
      const b = e.currentTarget; b.disabled = true;
      try { await api('/scrape', { method: 'POST', body: {} }); }
      catch (er) { if (er.status !== 409) { b.disabled = false; return toast(er.message, true); } }   // already running: just show it
      b.disabled = false; dashScan?.reveal();
    };
    $('#add').onclick = () => { location.hash = '#/new'; };
  };
  await load();
}

const feedItem = (c) => `<a class="fi" href="#/offer/${c.offerId}"><div class="ti">${esc(c.title)}</div><div class="r delta ${c.delta < 0 ? 'down' : 'up'}">${c.delta < 0 ? '▼' : '▲'} ${Math.abs(c.pct).toFixed(1)}%</div><div class="sub">${esc(c.itemName)} · ${ago(c.at)}</div><div class="r sub mono">${PLN.format(c.from)} → ${PLN.format(c.to)} zł</div></a>`;

function card(it, n) {
  const c = it.counts, now = it.now, ch = it.median_change_pct;
  return `<div class="panel hover ord-card" data-id="${it.id}" style="animation:rise .4s both;animation-delay:${n * 40}ms">
    <div class="ord-ctl"><button type="button" class="ord-h" aria-label="Drag ${esc(it.name)} to reorder (or use the arrow keys)">⋮⋮</button><button type="button" class="ord-up" aria-label="Move ${esc(it.name)} up">▲</button><button type="button" class="ord-dn" aria-label="Move ${esc(it.name)} down">▼</button></div>
    <div class="card-h"><a class="t" href="#/item/${it.id}">${esc(it.name)}</a><div class="row" style="gap:6px">${c.shortlisted ? `<a class="chip star" href="#/item/${it.id}/shortlist" title="On the shopping list">${cartIcon(true)} ${c.shortlisted}</a>` : ''}${c.pending ? `<a class="chip pending" href="#/item/${it.id}/pending">${c.pending} pending</a>` : '<span class="chip">0 pending</span>'}</div></div>
    <div class="row between" style="margin-bottom:6px"><div><span class="big">${now ? money(now.median) : '—'}</span> <span class="muted" style="font-size:12px">median</span></div>
      <div class="delta ${ch == null ? 'flat' : ch < -0.05 ? 'down' : ch > 0.05 ? 'up' : 'flat'}">${ch == null ? '' : (ch > 0 ? '▲ +' : ch < 0 ? '▼ ' : '') + ch.toFixed(1) + '%'}</div></div>
    <div id="c${it.id}"></div>
    <div class="row between muted" style="font-size:12px;margin-top:8px"><span>${now ? `min <b class="mono" style="color:var(--mint)">${money(now.min)}</b> · ${now.count} live` : `${c.approved} approved`}</span><span>${it.running ? 'scanning…' : it.last_run?.status === 'blocked' ? '<span style="color:var(--red)">blocked</span>' : ago(it.last_run_at)}</span></div>
  </div>`;
}

/* ---------- autopilot (per item, off by default) ---------- */
const autoBar = (it) => `<div class="panel autobar" id="autobar"><div class="row between"><b>🤖 Autopilot</b><button type="button" class="btn sm ${it.autopilot ? 'primary' : ''}" id="ap-toggle" role="switch" aria-checked="${!!it.autopilot}">${it.autopilot ? 'On' : 'Off'}</button></div>
  <div class="muted" style="font-size:12.5px;margin-top:6px">${it.autopilot ? 'Offers that clearly match are approved automatically: your search words in the title, a sensible price, year/model stated by OLX, no parts or accessory wording. Anything uncertain still waits in Pending. It needs a minimum price or 5 offers you approved yourself to judge price. It cannot read the whole listing, so check the Auto-approved tab now and then.' : 'Off: every offer waits in Pending for you.'}</div>
  ${it.autopilot_paused_at ? `<div class="warnbox" style="margin-top:8px">⚠ ${esc(it.autopilot_note || 'Autopilot is paused.')}<div class="row" style="margin-top:8px"><button type="button" class="btn sm" id="ap-resume">Resume autopilot</button></div></div>` : ''}
  <div id="ap-backlog"></div>
  <div class="row" style="margin-top:8px"><button type="button" class="btn sm" id="ap-log">Decision log</button></div></div>`;
function wireAutoBar(it, reload) {
  const bar = $('#autobar'); if (!bar) return;
  $('#ap-toggle').onclick = async (e) => { e.target.disabled = true; try { await api(`/items/${it.id}`, { method: 'PATCH', body: { autopilot: it.autopilot ? 0 : 1 } }); toast(it.autopilot ? 'Autopilot off' : 'Autopilot on — applies to new offers from the next scan'); await reload(); } catch (er) { toast(er.message, true); e.target.disabled = false; } };
  const res = $('#ap-resume'); if (res) res.onclick = async () => { queue.enqueue({ kind: 'autopilot-resume', itemId: it.id }); toast('Autopilot resumed'); await queue.drained(8000).catch(() => toast('Still syncing — it will finish in the background', true)); await reload(); };
  $('#ap-log').onclick = async () => {
    const sh = openSheet(`Autopilot log<small>${esc(it.name)}</small>`, '<div class="skeleton" style="height:140px"></div>');
    try {
      const l = await api(`/items/${it.id}/autopilot/log?limit=100`, { fresh: true, live: true });
      const why = (r) => r.detail?.matched?.length ? 'matched: ' + r.detail.matched.join(', ') : r.detail?.why ? (Array.isArray(r.detail.why) ? r.detail.why.join(', ') : `${r.detail.why}${r.detail.offers != null ? ` (${r.detail.offers} offers)` : ''}`) : '';
      const label = { approved: '✓ auto-approved', backlog: '✓ approved (backlog)', held: '… held for you', held_flood: '⚠ held (flood limit)', undone: '↺ undone by you', confirmed: '✓ confirmed by you', skipped: '— pass skipped', enabled: 'autopilot turned on', disabled: 'autopilot turned off', resumed: 'autopilot resumed' };
      sh.querySelector('.sheet-b').innerHTML = `<a class="btn sm" href="/api/items/${it.id}/autopilot/log?format=csv" download="autopilot-${it.id}.csv">⬇ Export CSV</a>${l.length ? l.map((r) => `<div class="aplog"><div><b>${esc(label[r.action] || r.action)}</b> <span class="muted">${ago(r.at)}</span></div>${r.offer_id ? `<a href="#/offer/${r.offer_id}" data-close>${esc(r.title || r.offer_id)}</a>` : ''}<div class="muted">${esc(why(r))}</div></div>`).join('') : '<div class="muted" style="padding:14px 4px">Nothing logged yet.</div>'}`;
    } catch (er) { sh.querySelector('.sheet-b').innerHTML = `<div class="muted">${esc(er.message)}</div>`; }
  };
  if (!it.autopilot) return;
  // the backlog is only ever offered, never applied by itself
  api(`/items/${it.id}/autopilot/backlog`, { fresh: true, live: true }).then((b) => {
    const box = $('#ap-backlog'); if (!box || !b.count) return;
    box.innerHTML = `<button type="button" class="btn sm" id="ap-bl" style="margin-top:8px">Also auto-approve ${b.count} pending offer${b.count > 1 ? 's that qualify' : ' that qualifies'} now…</button>`;
    $('#ap-bl').onclick = () => {
      const sh = openSheet(`Approve ${b.count} pending?<small>${esc(it.name)} · only offers that clearly match</small>`, `${b.offers.slice(0, 60).map((o) => `<div class="aplog"><a href="#/offer/${o.id}" data-close>${esc(o.title)}</a><div class="muted">${o.price != null ? money(o.price) : ''} · ${esc(o.matched.join(', '))}</div></div>`).join('')}${b.count > 60 ? `<div class="muted">…and ${b.count - 60} more</div>` : ''}<div class="row" style="position:sticky;bottom:0;background:var(--panel,#0d121b);padding:10px 0"><button type="button" class="btn primary" id="ap-go">Approve ${b.count}</button><button type="button" class="btn" data-close>Not now</button></div>`);
      sh.querySelector('#ap-go').onclick = async (e) => {
        e.target.disabled = true;
        try {
          const r = await api(`/items/${it.id}/autopilot/backlog`, { method: 'POST', body: { ids: b.offers.map((o) => o.id) } }); closeSheet();
          toast(`${r.ids.length} approved by autopilot`, false, { label: 'Undo', fn: async () => { queue.enqueue({ kind: 'bulk', itemId: it.id, ids: r.ids, status: 'pending' }); toast('Back to pending — syncing'); await reload(); refreshBadge(); } });
          await reload(); refreshBadge();
        } catch (er) { toast(er.message, true); e.target.disabled = false; }
      };
    };
  }).catch(() => {});
}

/* ---------- item page ---------- */
async function viewItem(id, tab) {
  tab = tab || store.get('tab', 'pending');
  app.innerHTML = '<div class="skeleton" style="height:420px"></div>';
  let showLines = store.get('lines', '1') === '1', showAvg = true, showMin = true, shown = PAGE;
  const sortScope = `item.${id}.${tab}`; let sortKey = normalizeSort(entrySortFor(sortScope, id), { yearCap: true }), yearCap = true;
  const load = async (fresh = false) => {
    const [d, offersRaw] = await Promise.all([api(`/items/${id}?range=${range}`, { fresh: !!fresh }), api(`/items/${id}/offers?view=${tab}&limit=200&sort=${sortKey}`, { fresh: !!fresh })]);
    yearCap = !!d.yearSupported; sortKey = normalizeSort(sortKey, { yearCap });
    const offers = ['pending', 'approved', 'rejected'].includes(tab) ? mergeWithQueue(offersRaw, tab, id, queue.list()) : offersRaw;   // unsent decisions win over the server's stale view
    const running = await refreshShell();
    render(d, offers);
    if (running || d.running) poll = setTimeout(() => location.hash.startsWith('#/item/') && load().catch(() => {}), 3000);
  };
  setRefresher(async () => { const y = scrollY; await load(true); scrollTo(0, y); });
  const render = (d, offers) => {
    charts.forEach((c) => c.destroy()); charts = [];
    const it = d.item, c = d.counts;
    const col = COLORS[(it.id - 1) % COLORS.length];
    const pts = (k) => d.series.filter((p) => p[k] != null).map((p) => [p.t, p[k]]);
    const last = d.series.filter((p) => p.count).at(-1);
    const lr = d.runs[0];
    const tabsDef = tabDefs(c, it);
    const tabLabel = (tabsDef.find((t) => t[0] === tab) || [0, tab])[1], tabCount = (tabsDef.find((t) => t[0] === tab) || [0, 0, offers.length])[2];
    app.innerHTML = `<div class="stack fade">
      <div class="ctxbar itembar" id="ctx"><a class="ib-back" href="#/" aria-label="Dashboard">‹</a><button type="button" class="ctx" id="ctx-b" aria-label="Switch list"><span class="ctx-t"><b>${esc(it.name)}</b><i>·</i>${esc(tabLabel)}<i>·</i><em>${tabCount}</em></span><span class="ctx-c">▾</span></button><button type="button" class="ib-chip" id="ib-range">${(RANGES.find((r) => r[0] === range) || [0, range])[1]}</button><button type="button" class="ib-ico" id="ib-scan" aria-label="Scan now" title="Scan now">⟳</button><button type="button" class="ib-ico" id="ctx-r" aria-label="Refresh" title="Refresh">↻</button></div>
      <div class="row between"><div><a class="muted" href="#/">← Dashboard</a><h1 style="margin-top:4px" id="itemtitle">${esc(it.name)}</h1>
        <div class="muted" style="font-size:12.5px">${d.category.length ? esc(d.category.join(' › ')) + ' · ' : ''}Search “${esc(it.query)}”${it.location ? ` · ${esc(it.location)}${it.radius_km ? ' +' + it.radius_km + ' km' : ''}` : ''}${it.condition ? ' · ' + it.condition : ''}${it.price_min != null || it.price_max != null ? ` · ${it.price_min ?? 0}–${it.price_max ?? '∞'} zł` : ''}${d.yearSupported && (it.year_min != null || it.year_max != null) ? ` · year ${it.year_min ?? '…'}–${it.year_max ?? '…'}${it.year_unknown_ok === 0 ? ' (known only)' : ' (+unknown)'}` : ''}${(() => { try { const a = JSON.parse(it.attr_filters || 'null'); return a ? Object.entries(a).map(([k, v]) => ` · ${esc(k.replace('car_body', 'body').replace('petrol', 'fuel'))} <span class="mono">${esc(v.join('|'))}</span>`).join('') + (it.attr_unknown_ok ? ' (+unknown)' : '') : ''; } catch { return ''; } })()}${it.generation ? ` · generation <span class="mono">${esc(it.generation)}</span>` : ''}${it.require_terms ? ` · must match <span class="mono">${esc(it.require_terms)}</span>` : ''}${it.exclude_terms ? ` · exclude <span class="mono">${esc(it.exclude_terms)}</span>` : ''}${it.vinted_enabled ? ' · <span class="tag vinted">+ Vinted</span>' : ''}</div></div>
        <div class="row"><div class="seg" id="range">${RANGES.map(([k, l]) => `<button data-r="${k}" class="${k === range ? 'on' : ''}">${l}</button>`).join('')}</div>
          <button class="btn primary" id="scan">⟳ ${d.running ? 'Scanning… view log' : 'Scan now'}</button><button class="btn" id="edit">Edit search</button></div></div>
      ${autoBar(it)}
      <div class="urlbox"><div class="row between"><span class="muted" style="font-size:12px">Exact OLX search this item runs</span><a class="btn sm" href="${esc(d.openUrl)}" target="_blank" rel="noopener">Open on OLX ↗</a></div><code>${esc(d.openUrl)}</code>${d.searchUrl !== d.openUrl ? `<div class="muted" style="font-size:11.5px;margin-top:6px">OLX Sonar scans: <code style="display:inline">${esc(d.searchUrl)}</code>${d.yearSupported && (it.year_min != null || it.year_max != null) && it.year_unknown_ok !== 0 ? ' — the year range is applied locally so offers with an unknown year are kept' : ''}</div>` : ''}${it.condition ? `<div class="muted" style="font-size:11.5px;margin-top:4px">Condition “${it.condition}” is applied by olx-watch to offers that state it (the scan URL has no state filter).</div>` : ''}</div>
      ${lr && lr.status !== 'ok' && lr.message ? `<div class="panel" style="border-color:rgba(255,196,107,.4)">⚠ Last scan (${ago(lr.started_at)}): ${esc(lr.message)}</div>` : ''}
      <div class="kpis">
        <div class="panel kpi"><div class="l">Median</div><div class="v">${last ? money(last.median) : '—'}</div><div class="s">${last ? last.count + ' live approved offers' : 'approve offers to start'}</div></div>
        <div class="panel kpi"><div class="l">Lowest</div><div class="v" style="color:var(--mint)">${last ? money(last.min) : '—'}</div><div class="s">current approved min</div></div>
        <div class="panel kpi"><div class="l">Average</div><div class="v" style="color:var(--amber)">${last ? money(last.avg) : '—'}</div><div class="s">current approved avg</div></div>
        <div class="panel kpi accent"><div class="l">Pending</div><div class="v">${c.pending}</div><div class="s">${c.rejected} rejected · ${c.removed} gone</div></div>
      </div>
      <div class="panel"><div class="card-h"><h2>Price trend · approved offers</h2>
        <div class="legend"><label><input type="checkbox" id="tmin" ${showMin ? 'checked' : ''}><i style="background:#7dffb2"></i>Min</label><label><input type="checkbox" checked disabled><i style="background:${col}"></i>Median</label><label><input type="checkbox" id="tavg" ${showAvg ? 'checked' : ''}><i style="background:#ffc46b"></i>Average</label><label><input type="checkbox" id="tlines" ${showLines ? 'checked' : ''}><i style="background:#8ea0c4;opacity:.6"></i>Individual offers (${d.lines.length})</label></div></div>
        <div id="main"></div></div>
      <div class="panel"><div class="card-h"><h2>Price distribution · approved offers</h2><span class="muted" style="font-size:12px">box = middle 50 % · bar = median · dots = individual offers${it.baseline_at ? ' · opening snapshot ' + dt.format(Date.parse(it.baseline_at)) : ''}</span></div><div id="dist"></div></div>
      <div class="tabs" id="tabs">${tabDefs(c, it).map(([k, l, n]) => `<button data-t="${k}" class="${k === tab ? 'on' : ''}">${l}<span class="c">${n}</span></button>`).join('')}
        <div class="grow"></div>${sortBtn(sortKey)}${tab === 'pending' && offers.length > 1 ? '<button class="btn sm no" id="rejall" style="align-self:center">Reject all pending</button>' : ''}</div>
      <div class="offers" id="offers">${listHtml(offers, tab, shown)}</div>
      <div class="panel"><div class="card-h"><h2>Recent scans</h2></div><table class="t"><tr><th>When</th><th>Status</th><th class="r">Pages</th><th class="r">Found</th><th class="r">New</th><th class="r">Price Δ</th><th class="r">Gone</th></tr>${d.runs.map((r) => `<tr><td>${ago(r.started_at)}</td><td><span class="tag ${r.status === 'ok' ? 'approved' : r.status === 'running' ? 'pending' : 'gone'}">${r.status}</span></td><td class="r mono">${r.pages}</td><td class="r mono">${r.found}</td><td class="r mono">${r.new_offers}</td><td class="r mono">${r.price_changes}</td><td class="r mono">${r.removed}</td></tr>`).join('') || '<tr><td colspan=7 class="muted">Never scanned.</td></tr>'}</table></div>
    </div>`;
    const series = [];
    if (showLines) for (const l of d.lines) if (l.points.length) series.push({ key: l.id, label: l.title.slice(0, 44), color: '#9fb0d4', width: 1.1, opacity: .3, step: true, background: true, hoverable: true, points: l.points, endAt: l.removedAt ? undefined : undefined });
    if (showMin) series.push({ key: 'min', label: 'Min', color: '#7dffb2', width: 1.6, points: pts('min') });
    if (showAvg) series.push({ key: 'avg', label: 'Average', color: '#ffc46b', width: 1.6, dash: '5 4', points: pts('avg') });
    series.push({ key: 'median', label: 'Median', color: col, width: 2.6, glow: true, area: !showLines, points: pts('median') });
    const cnt = Object.fromEntries(d.series.map((p) => [p.t, p.count]));
    charts.push(lineChart($('#main'), { id: 'main', height: 340, series, yFmt: money, yCompact: true, yUnit: 'zł', yMin0: true, tMax: Date.now(), extraTip: (t) => (cnt[t] ?? '?') + ' offers', empty: 'Approve offers below to build this chart', includeBackgroundInScale: true, markers: it.baseline_at ? [{ t: Date.parse(it.baseline_at), label: 'opening snapshot' }] : [] }));
    boxPlot($('#dist'), [{ label: 'Opening snapshot', color: '#ffc46b', dist: d.distribution.opening }, { label: 'Latest scan', color: col, dist: d.distribution.now }], (v) => money(v));
    wireCardGalleries($('#offers'));
    $('#range').onclick = (e) => { const r = e.target.dataset.r; if (r) { range = r; store.set('range', r); load(); } };
    $('#tmin').onchange = (e) => { showMin = e.target.checked; render(d, offers); }; $('#tavg').onchange = (e) => { showAvg = e.target.checked; render(d, offers); };
    $('#tlines').onchange = (e) => { showLines = e.target.checked; store.set('lines', showLines ? '1' : '0'); render(d, offers); };
    $('#tabs').onclick = (e) => { const t = e.target.closest('[data-t]')?.dataset.t; if (t) { store.set('tab', t); history.replaceState(null, '', `#/item/${id}/${t}`); viewRoute(); } };
    $('#scan').onclick = (e) => startScan(e.currentTarget, `/items/${id}/scrape`, `Scan · ${it.name}`, () => { if (location.hash.startsWith(`#/item/${id}`)) load().catch(() => {}); });
    $('#edit').onclick = () => { location.hash = `#/item/${id}/edit`; };
    $('#rejall')?.addEventListener('click', () => { if (!confirm(`Reject all ${offers.length} pending offers for ${it.name}? You can restore them from the Rejected tab.`)) return; queue.enqueue({ kind: 'bulk', itemId: id, ids: offers.map((o) => o.id), status: 'rejected' }); toast('Rejected ' + offers.length); load(); });
    // merged sticky header: compact bar slides in once the big title has scrolled away (no layout jump: it is fixed)
    const bar = $('#ctx'), title = $('#itemtitle'); let io = null;
    if (bar && title && window.IntersectionObserver) { const h = (document.querySelector('header.top')?.offsetHeight || 52); io = new IntersectionObserver(([en]) => bar.classList.toggle('on', !en.isIntersecting && en.boundingClientRect.top < h), { rootMargin: `-${h + 4}px 0px 0px 0px` }); io.observe(title); onLeave(() => io.disconnect()); } else bar?.classList.add('on');
    $('#sort-b').onclick = () => openSortSheet({ current: sortKey, ctx: { yearCap }, onPick: (k) => { sorts.set(sortScope, k); sortKey = k; shown = PAGE; load(); }, onReset: () => { sorts.reset(sortScope); sortKey = DEFAULT_SORT; shown = PAGE; load(); } });
    $('#ctx-r').onclick = () => doRefresh();
    $('#ib-scan').onclick = () => $('#scan').click();
    wireAutoBar(it, () => load(true));
    $('#ib-range').onclick = () => { const sh = openSheet('Time range', `<div class="chips">${RANGES.map(([k, l]) => `<button type="button" class="chip tog ${k === range ? 'on' : ''}" data-r="${k}">${l}</button>`).join('')}</div>`); sh.querySelector('.sheet-b').onclick = (ev) => { const r = ev.target.closest('[data-r]')?.dataset.r; if (r) { range = r; store.set('range', r); closeSheet(); load(); } }; };
    const redrawList = (d2, offers2) => {   // only the list, tab counts and context bar: no chart re-render, no refetch
      const c2 = d2.counts, defs = tabDefs(c2, d2.item || it);
      $('#tabs').querySelectorAll('[data-t]').forEach((bt) => { const df = defs.find((x) => x[0] === bt.dataset.t); if (df) bt.querySelector('.c').textContent = df[2]; });
      const cur = defs.find((x) => x[0] === tab) || [0, tab, offers2.length]; setCtx(it.name, cur[1], cur[2]);
      $('#offers').innerHTML = listHtml(offers2, tab, shown);
      wireCardGalleries($('#offers'));
    };
    $('#ctx-b').onclick = () => openJump({ currentId: id, tab, tabs: tabsDef, onItem: (i) => { location.hash = `#/item/${i}/${tab}`; }, onTab: (t) => { store.set('tab', t); history.replaceState(null, '', `#/item/${id}/${t}`); viewRoute(); } });
    $('#offers').onclick = (e) => {
      if (e.target.closest('[data-more]')) { shown += PAGE; render(d, offers); return; }
      const mvb = e.target.closest('[data-move], [data-unmove]');
      if (mvb) { const o = offers.find((x) => x.id === mvb.closest('[data-oid]').dataset.oid); openMoveSheet({ itemId: id, itemName: it.name, offer: o, origin: mvb.hasAttribute('data-unmove') && o.moved_from ? { id: o.moved_from, name: o.moved_from_name } : null, onDone: () => load() }); return; }
      const starBtn = e.target.closest('[data-shortlist]');
      if (starBtn) { toggleShortlist(id, starBtn, offers, d.counts, () => redrawList(d, offers), tab === 'shortlist'); return; }
      const b = e.target.closest('[data-d]'); if (!b) return;
      const card = b.closest('[data-oid]'), oid = card.dataset.oid, to = b.dataset.d;
      queue.enqueue({ itemId: id, oid, status: to });                 // instant: no waiting for the network
      card.classList.add('leaving'); offers.splice(offers.findIndex((x) => x.id === oid), 1); bumpCounts(d.counts, tab, to);
      setPending(Math.max(0, lastPending - (tab === 'pending' ? 1 : 0) + (to === 'pending' && tab !== 'pending' ? 1 : 0)));
      toast({ approved: 'Approved — now counts in the charts', rejected: 'Rejected — it won’t come back', pending: 'Moved back to pending' }[to]);
      setTimeout(() => redrawList(d, offers), 200);
    };
  };
  await load();
}

function offerCard(o, tab, i = 0, itemId) {
  const n = o.photos.length;   // list endpoints cap this at 5 filenames (cheap strings — the badge/gallery never implies more than what's here)
  const src = n ? photoSrc(o, 0).thumb : thumbSrc(o);
  const delta = o.first_price && o.price != null && o.first_price !== o.price ? ((o.price - o.first_price) / o.first_price) * 100 : null;
  const btn = { pending: `<button class="btn ok" data-d="approved">✓ Approve</button><button class="btn no" data-d="rejected">✕ Reject</button>`, approved: `<button class="btn" data-d="pending">Back to pending</button><button class="btn no" data-d="rejected">✕ Reject</button>`, rejected: `<button class="btn ok" data-d="approved">✓ Approve</button><button class="btn" data-d="pending">Restore to pending</button>`, removed: `<button class="btn" data-d="pending">Back to pending</button>`, scope: `<button class="btn ok" data-d="approved" title="Put it back into scope and the graphs">✓ Re-approve</button><button class="btn no" data-d="rejected">✕ Reject</button>` };
  btn.auto = btn.approved;
  // the shortlist tab mixes offers of any status/scope/gone state: show the buttons for whatever it actually is right now
  btn.shortlist = o.out_of_scope ? btn.scope : o.removed_at ? btn.removed : btn[o.status];
  const star = `<button type="button" class="btn star ${o.shortlisted ? 'on' : ''}" data-shortlist="${o.shortlisted ? 0 : 1}" aria-pressed="${!!o.shortlisted}" aria-label="${o.shortlisted ? 'Remove from shopping list' : 'Add to shopping list'}" title="${o.shortlisted ? 'Remove from shopping list' : 'Add to shopping list'}">${cartIcon(o.shortlisted)}</button>`;
  const mv = '<button class="btn mv" data-move title="Move to another item" aria-label="Move to another item">⇄</button>';
  // n>1: a swipeable strip — only the first photo is in the DOM (native lazy); the rest are filenames only (cheap JSON) until the card is actually touched.
  const photo = n > 1
    ? `<div class="gtrack"><img class="gimg" data-k="0" src="${esc(src)}" width="480" height="360" loading="lazy" decoding="async" alt="" draggable="false"></div><div class="gdots">${Array.from({ length: n }, (_, k) => `<i class="${k === 0 ? 'on' : ''}"></i>`).join('')}</div>`
    : (src ? `<img src="${esc(src)}" width="480" height="360" loading="lazy" decoding="async" alt="">` : '');
  return `<article class="panel offer hover" style="--i:${Math.min(i, 14)}" data-oid="${o.id}">
    <a class="ph ${src ? '' : 'none'}${n > 1 ? ' gal' : ''}" href="#/offer/${o.id}"${n > 1 ? ` data-photos='${esc(JSON.stringify(o.photos))}'` : ''}>${photo}${n > 1 ? `<span class="ct">${n} 📷</span>` : ''}</a>
    <div class="b"><a class="ti" href="#/offer/${o.id}">${esc(o.title)}</a>
      <div class="row between"><span class="pr">${o.price != null ? money(o.price, o.currency) : esc(o.price_label || '—')}</span>${delta != null ? `<span class="delta ${delta < 0 ? 'down' : 'up'}">${delta < 0 ? '▼' : '▲'} ${Math.abs(delta).toFixed(1)}%</span>` : ''}</div>
      <div class="meta">${o.source === 'vinted' ? '<span class="tag vinted" title="Found on Vinted">Vinted</span>' : ''}${o.year ? `<span class="tag yr" title="Year of production (${o.year_source === 'attr' ? 'OLX attribute' : o.year_source === 'title' ? 'read from the title' : 'from the description'})">${o.year}</span>` : (o.year_cap ? '<span class="tag yr unk" title="Year could not be determined">year ?</span>' : '')}<span>📍 ${esc(o.location || '—')}</span>${o.seller_type === 'business' ? '<span class="tag business">business</span>' : ''}${o.moved_from ? `<button type="button" class="tag moved" data-unmove title="Moved here from ${esc(o.moved_from_name || 'another item')} — tap to move it back or elsewhere">moved${o.moved_from_name ? ' from ' + esc(clip(o.moved_from_name, 22)) : ''} ↩</button>` : ''}${o.auto ? '<span class="tag auto" title="Approved by autopilot, not by you">auto-approved</span>' : ''}${o.removed_at ? '<span class="tag gone">gone</span>' : ''}${o.out_of_scope ? '<span class="tag gone" title="No longer matches this item’s search scope. Kept, but not in the graphs until re-approved.">out of scope</span>' : ''}${o.shortlisted && tab !== 'shortlist' ? `<span class="tag star" title="On the shopping list">${cartIcon(true)} shopping list</span>` : ''}<span>seen ${ago(o.item_first_seen || o.first_seen)}</span></div>
      <div class="act">${btn[tab]}${star}${mv}</div></div></article>`;
}

/** Swipe through an offer's other photos right on its list card, without opening it. Only cards with >1 photo (the `.gal`
 *  marker from offerCard) get wired; a photo beyond the first is created in the DOM — and so fetched — only once the card
 *  is actually touched, never up front for a whole page of cards. A real swipe never falls through as the card's tap-to-open. */
function wireCardGalleries(root) {
  root.querySelectorAll('a.ph.gal').forEach((el) => {
    if (el._galWired) return; el._galWired = true;
    let photos; try { photos = JSON.parse(el.dataset.photos || '[]'); } catch { photos = []; }
    const n = photos.length; if (n < 2) return;
    const track = el.querySelector('.gtrack'), dots = [...el.querySelectorAll('.gdots i')];
    const slides = new Map([[0, track.querySelector('img')]]);
    let i = 0, dragId = null, swallowUntil = 0;
    const ensure = (k) => {
      if (slides.has(k) || k < 0 || k >= n) return;
      const img = document.createElement('img'); img.className = 'gimg'; img.draggable = false; img.alt = ''; img.decoding = 'async'; img.width = 480; img.height = 360;
      img.src = photoSrc({ photos }, k).thumb; img.style.transform = `translate3d(${(k - i) * 100}%,0,0)`; track.append(img); slides.set(k, img);
    };
    const layout = (dx = 0, animate = false) => {
      for (const [k, img] of slides) { img.style.transition = animate ? 'transform .2s cubic-bezier(.2,.8,.2,1)' : 'none'; img.style.transform = `translate3d(calc(${(k - i) * 100}% + ${dx}px),0,0)`; }
      dots.forEach((d, j) => d.classList.toggle('on', j === i));
    };
    const gesture = createCardSwipe();
    el.addEventListener('pointerdown', (e) => {
      if (e.button > 0 || dragId != null) return;
      gesture.start({ x: e.clientX, y: e.clientY, t: e.timeStamp }); dragId = e.pointerId; try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    });
    el.addEventListener('pointermove', (e) => {
      if (e.pointerId !== dragId) return;
      const r = gesture.move({ x: e.clientX, y: e.clientY, t: e.timeStamp });
      if (r.mode === 'swipe') { if (e.cancelable) e.preventDefault(); ensure(r.dx < 0 ? i + 1 : i - 1); layout(r.dx); }
    });
    const finish = (e, cancelled) => {
      if (e.pointerId !== dragId) return; dragId = null;
      const r = cancelled ? { action: 'none' } : gesture.end({ x: e.clientX, y: e.clientY, t: e.timeStamp }); if (cancelled) gesture.cancel();
      if (r.action === 'next' || r.action === 'prev') { const ni = clampIndex(i + (r.action === 'next' ? 1 : -1), n); if (ni !== i) { i = ni; swallowUntil = Date.now() + 500; } }
      layout(0, true);
    };
    el.addEventListener('pointerup', (e) => finish(e, false)); el.addEventListener('pointercancel', (e) => finish(e, true));
    el.addEventListener('dragstart', (e) => e.preventDefault());
    el.addEventListener('click', (e) => { if (Date.now() < swallowUntil) { e.preventDefault(); e.stopPropagation(); } }, true);
  });
}

const tabDefs = (c, it) => [['pending', 'Pending', c.pending], ['approved', 'Approved', c.active_approved], ['shortlist', 'Shopping list', c.shortlisted || 0], ...(it.autopilot || c.auto ? [['auto', 'Auto-approved', c.auto || 0]] : []), ['rejected', 'Rejected', c.rejected], ['removed', 'Gone', c.removed], ...(c.out_of_scope ? [['scope', 'Out of scope', c.out_of_scope]] : [])];
const EMPTY = { auto: 'Nothing has been approved by autopilot yet.', pending: 'Inbox zero — nothing waiting for review. 🎯', approved: 'No approved offers yet. Approve offers from the Pending tab to feed the charts.', shortlist: 'Nothing on your shopping list yet. Tap the cart on any offer to save it here for buying.', rejected: 'Nothing rejected.', removed: 'No offers have disappeared yet.', scope: 'Nothing is out of scope.' };
const listHtml = (offers, tab, shown) => (offers.length ? offers.slice(0, shown).map((o, i) => offerCard(o, tab, i)).join('') + moreBtn(offers.length - shown) : `<div class="empty-state" style="grid-column:1/-1">${EMPTY[tab]}</div>`);
const moreBtn = (left) => (left > 0 ? `<div style="grid-column:1/-1;text-align:center"><button class="btn" data-more>Show ${Math.min(left, PAGE)} more <span class="muted">(${left} left)</span></button></div>` : '');

/* ---------- inbox (all pending) ---------- */
async function viewInbox() { return store.get('inbox', 'grid') === 'list' ? viewInboxList() : viewInboxGrid(); }

/** Inbox landing: one tiny request, a grid of categories with their pending counts and a stack preview. */
async function viewInboxGrid() {
  app.innerHTML = '<div class="skeleton" style="height:300px"></div>';
  let sum = await api('/inbox'); setPending(sum.total); refreshShell();
  const stackImg = (t) => { const src = t.photo ? `/thumbs/${stemOf(t.photo)}.s.jpg` : (t.remote || '').replace(/;s=\d+x\d+/, ';s=240x180'); return src ? `<img src="${esc(src)}" width="120" height="90" loading="lazy" decoding="async" alt="">` : '<span class="noph"></span>'; };
  const card = (href, name, n, stack) => `<a class="catcard" href="${href}"><div class="stk">${(stack.length ? stack : [{}]).slice(0, 3).reverse().map((t, i, arr) => `<div class="sl s${arr.length - 1 - i}">${stackImg(t)}</div>`).join('')}</div><div class="cn">${esc(name)}</div><div class="cc">${n}</div></a>`;
  const draw = () => {
    app.innerHTML = `<div class="stack fade"><div class="row between"><div><h1>Inbox</h1><div class="muted">${sum.total} waiting · pick a category to review</div></div><div class="row"><button class="btn sm" id="rf" title="Refresh">↻</button><button class="btn sm" id="lv">List view</button></div></div>
      ${sum.total ? `<div class="catgrid${sum.categories.length === 1 ? ' one' : ''}">${sum.categories.map((c) => card(`#/inbox/deck/${c.id}`, c.name, c.pending, c.stack)).join('')}</div>` : '<div class="empty-state">Inbox zero — nothing waiting for review. 🎯</div>'}
      ${sum.auto?.length ? `<div class="autolist"><h2>🤖 Auto-approved</h2><div class="muted" style="font-size:12.5px">Approved by autopilot, not counted as pending. Tap to check them.</div>${sum.auto.map((a) => `<a class="autorow" href="#/item/${a.id}/auto"><span>${esc(a.name)}${a.paused ? ' <span class="tag gone">paused</span>' : ''}</span><b>${a.auto}</b></a>`).join('')}</div>` : ''}</div>`;
    $('#lv').onclick = () => { store.set('inbox', 'list'); viewRoute(); }; $('#rf').onclick = () => doRefresh();
  };
  draw();
  setRefresher(async () => { sum = await api('/inbox', { fresh: true }); setPending(sum.total); draw(); });
}

/** Classic list view (bulk / desktop): sections per item, paginated. */
async function viewInboxList() {
  app.innerHTML = '<div class="skeleton" style="height:300px"></div>';
  let isort = normalizeSort(sorts.get('inbox') ?? DEFAULT_SORT, { yearCap: false });
  const sum = await api('/inbox'); setPending(sum.total); refreshShell();
  const lists = await Promise.all(sum.categories.map(async (c) => [{ id: c.id, name: c.name, pending: c.pending }, await api(`/items/${c.id}/offers?view=pending&limit=24&sort=${isort}`), { shown: 0 }]));
  const first = Math.max(4, Math.min(12, Math.floor(60 / Math.max(1, lists.length)))); // cap the initial DOM/images across all sections
  lists.forEach((l) => { l[2].shown = first; });
  const draw = () => {
    scrollOff?.(); scrollOff = null;
    app.innerHTML = `<div class="stack fade"><div class="row between"><div><h1>Inbox</h1><div class="muted">${lists.reduce((a, l) => a + l[0].pending, 0)} offers waiting. Approve to include in price stats, reject to hide for good (reversible).</div></div><div class="row">${sortBtn(isort, 'isort-b')}<button class="btn sm" id="rf" title="Refresh">↻</button><button class="btn sm" id="gv">Category view</button></div></div>
    ${lists.length ? ctxHtml(lists[0][0].name, 'Pending', lists[0][0].pending) : ''}
    ${lists.length ? lists.map(([it, offers, st]) => `<section data-sec="${it.id}"><div class="card-h" style="margin:8px 0 12px"><h2><a href="#/item/${it.id}/pending" style="color:var(--text)">${esc(it.name)}</a> <span class="chip pending">${it.pending}</span></h2></div><div class="offers" data-item="${it.id}">${offers.slice(0, st.shown).map((x, i) => offerCard(x, 'pending', i)).join('')}${moreBtn(Math.max(offers.length, it.pending) - st.shown)}</div></section>`).join('') : '<div class="empty-state">Inbox zero — nothing waiting for review. 🎯</div>'}</div>`;
    wireCardGalleries(app);
    app.querySelectorAll('.offers[data-item]').forEach((g) => g.onclick = async (e) => {
      const entry = lists.find((l) => String(l[0].id) === g.dataset.item);
      if (e.target.closest('[data-more]')) {
        if (entry[2].shown + PAGE > entry[1].length && entry[0].pending > entry[1].length) {   // load the next page from the server
          try { const more = await api(`/items/${entry[0].id}/offers?view=pending&limit=24&offset=${entry[1].length}&sort=${isort}`); const have = new Set(entry[1].map((x) => x.id)); for (const m of more) if (!have.has(m.id)) entry[1].push(m); } catch (er) { toast(er.message, true); }
        }
        entry[2].shown += PAGE; draw(); return;
      }
      const mvb = e.target.closest('[data-move], [data-unmove]');
      if (mvb) { const o = entry[1].find((x) => x.id === mvb.closest('[data-oid]').dataset.oid); openMoveSheet({ itemId: entry[0].id, itemName: entry[0].name, offer: o, origin: mvb.hasAttribute('data-unmove') && o.moved_from ? { id: o.moved_from, name: o.moved_from_name } : null, onDone: async () => { const y = scrollY; await viewInbox(); scrollTo(0, y); } }); return; }
      const starBtn = e.target.closest('[data-shortlist]');
      if (starBtn) { toggleShortlist(entry[0].id, starBtn, entry[1], null, draw, false); return; }
      const b = e.target.closest('[data-d]'); if (!b) return;
      const card = b.closest('[data-oid]');
      queue.enqueue({ itemId: +g.dataset.item, oid: card.dataset.oid, status: b.dataset.d });   // instant, background sync
      card.classList.add('leaving'); entry[1] = entry[1].filter((x) => x.id !== card.dataset.oid); entry[0].pending = Math.max(0, entry[0].pending - 1);
      setPending(lists.reduce((a, l) => a + l[0].pending, 0));
      toast({ approved: 'Approved — now counts in the charts', rejected: 'Rejected — it won’t come back', pending: 'Moved back to pending' }[b.dataset.d]);
      setTimeout(draw, 180);
    });
    $('#isort-b').onclick = () => openSortSheet({ current: isort, ctx: { yearCap: false }, onPick: (k) => { sorts.set('inbox', k); viewRoute(); }, onReset: () => { sorts.reset('inbox'); viewRoute(); } });
    $('#gv').onclick = () => { store.set('inbox', 'grid'); viewRoute(); }; $('#rf').onclick = () => doRefresh();
    // sticky context bar follows the section at the top of the screen
    const ctx = $('#ctx'); if (ctx) {
      const active = () => { const th = ctx.getBoundingClientRect().bottom + 2; let cur = 0; const secs = app.querySelectorAll('[data-sec]'); secs.forEach((el, i) => { if (el.getBoundingClientRect().top <= th) cur = i; }); return lists[cur]; };
      let tick = false, last = null;
      const upd = () => { tick = false; const l = active(); if (l && l !== last) { last = l; setCtx(l[0].name, 'Pending', l[0].pending); } };
      const on = () => { if (!tick) { tick = true; requestAnimationFrame(upd); } };
      addEventListener('scroll', on, { passive: true }); scrollOff = () => removeEventListener('scroll', on); upd();
      $('#ctx-r')?.addEventListener('click', () => doRefresh());
      $('#ctx-b').onclick = () => openJump({ currentId: (active() || lists[0])[0].id, onItem: (i) => { const el = app.querySelector(`[data-sec="${i}"]`); if (el) scrollTo({ top: scrollY + el.getBoundingClientRect().top - ctx.getBoundingClientRect().bottom - 6, behavior: 'smooth' }); else location.hash = `#/item/${i}/pending`; } });
    }
  };
  draw();
  setRefresher(async () => { const s2 = await api('/inbox', { fresh: true }); const fresh = await Promise.all(s2.categories.map(async (c) => [c, await api(`/items/${c.id}/offers?view=pending&limit=24&sort=${isort}`, { fresh: true })])); const q = queue.list(); lists.length = 0; for (const [c, o] of fresh) lists.push([{ id: c.id, name: c.name, pending: c.pending }, mergeWithQueue(o, 'pending', c.id, q), { shown: first }]); setPending(s2.total); draw(); });
}

/* ---------- offer page ---------- */
async function viewOffer(id) {
  app.innerHTML = '<div class="skeleton" style="height:420px"></div>';
  let d; try { d = await api('/offers/' + id); } catch (e) { if (e.status !== 404) throw e; app.innerHTML = '<div class="empty-state">Offer not found. <a href="#/">Back</a></div>'; return; }   // only a real 404 means "not found"; network failures get the retryable error state
  refreshShell();
  const o = d.offer; const arcPhotos = d.archive?.photos?.length ? d.archive.photos : null;
  const photos = arcPhotos ? arcPhotos.map((f) => `/archive/${o.id}/photos/${f}`) : o.photos.length ? o.photos.map((p) => '/photos/' + p) : o.remote_photos;
  const thumbs = arcPhotos ? arcPhotos.map((f) => `/thumbs/${o.id}/${stemOf(f)}.s.jpg`) : o.photos.length ? o.photos.map((p) => `/thumbs/${stemOf(p)}.jpg`) : o.remote_photos.map((u) => u.replace(/;s=\d+x\d+/, ';s=240x180'));
  let cur = 0;
  const priced = d.history.filter((h) => h.price != null);
  const first = priced[0], lastH = priced.at(-1);
  const gone = d.links.every((l) => l.removed_at);
  const itemNames = d.links.map((l) => l.item_name).join(' · ');
  app.innerHTML = `<div class="stack fade"><div class="ctxbar itembar" id="ctx"><button type="button" class="ib-back" id="ob-back" aria-label="Back">‹</button><div class="ctx" style="cursor:default"><span class="ctx-t"><b>${esc(itemNames)}</b><i>›</i>${esc(o.title)}</span></div></div><div><a class="muted" href="javascript:history.back()">← Back</a>
    <div class="row between" style="margin-top:4px"><h1 style="max-width:820px">${esc(o.title)}</h1><a class="btn primary" href="${esc(o.url)}" target="_blank" rel="noopener">${gone ? `Original on ${srcName(o)} ↗ (may be gone)` : `Open on ${srcName(o)} ↗`}</a></div>
    ${d.archive ? `<div class="panel" style="border-color:${d.archive.status === 'complete' ? 'rgba(125,255,178,.35)' : 'rgba(255,196,107,.45)'}"><div class="state ${d.archive.status === 'complete' ? 'ok' : 'warn'}"><i></i>${d.archive.status === 'complete' ? 'Saved copy on this Mac' : 'Archive incomplete — still saving'}</div><div class="muted" style="font-size:12.5px;margin-top:4px">${d.archive.photos.length}/${d.archive.photos_total} original photos · details ✓ · ${d.archive.html_state === 'saved' ? 'listing page saved' : d.archive.html_state === 'gone' ? 'listing was already gone' : 'listing page pending'}${gone ? ' · <b style="color:var(--amber)">this listing is gone from OLX — you are viewing your saved copy</b>' : ''}${d.archive.status !== 'complete' && d.archive.error ? ' · ' + esc(d.archive.error) : ''}</div></div>` : ''}</div>
    <div class="offer-grid"><div class="gallery panel">
      ${photos.length ? `<div class="main" id="gm"><img id="gimg" width="864" height="648" decoding="async" alt=""><button class="nav l" aria-label="Previous photo">‹</button><button class="nav r" aria-label="Next photo">›</button></div><div class="thumbs" id="gt">${thumbs.map((p, i) => `<button data-i="${i}" aria-label="Photo ${i + 1}"><img src="${esc(p)}" width="76" height="58" loading="lazy" decoding="async" alt=""></button>`).join('')}</div>` : '<div class="empty-state">No photos</div>'}
    </div>
    <div class="stack">
      <div class="panel"><div class="row between"><div class="big" style="font-size:32px">${o.price != null ? money(o.price, o.currency) : esc(o.price_label || '—')}</div>${gone ? '<span class="tag gone">gone from OLX</span>' : '<span class="tag approved">live</span>'}</div>
        ${first && lastH && first.price !== lastH.price ? `<div class="delta ${lastH.price < first.price ? 'down' : 'up'}" style="margin-top:2px">${lastH.price < first.price ? '▼' : '▲'} ${(((lastH.price - first.price) / first.price) * 100).toFixed(1)}% since first seen (${money(first.price)})</div>` : '<div class="muted" style="font-size:12px">Price unchanged since first seen</div>'}
        <dl class="facts" style="margin-top:14px"><dt>Location</dt><dd>${esc(o.location || '—')}</dd><dt>Seller</dt><dd>${esc(o.seller_name || '—')} ${o.seller_type ? `<span class="tag ${o.seller_type}">${o.seller_type}</span>` : ''}</dd>
        ${Object.entries(o.params).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}
        ${o.year ? `<dt>Year of production</dt><dd>${o.year} <span class="muted">(${o.year_source === 'attr' ? 'OLX attribute' : o.year_source === 'title' ? 'from title' : 'from description'})</span></dd>` : ''}<dt>Source</dt><dd>${srcName(o)}</dd>${o.olx_created_at ? `<dt>Listed on OLX</dt><dd>${dt.format(Date.parse(o.olx_created_at))}</dd>` : ''}<dt>First seen</dt><dd>${dt.format(Date.parse(o.first_seen))}</dd><dt>Last seen</dt><dd>${dt.format(Date.parse(o.last_seen))}</dd><dt>Id</dt><dd class="mono">${esc(o.id)}</dd></dl></div>
      <div class="panel"><div class="card-h"><h2>Tracked as</h2></div>${d.links.map((l) => `<div class="trk" data-oid="${o.id}"><div class="trk-n"><a href="#/item/${l.item_id}">${esc(l.item_name)}</a> <span class="tag ${l.status}">${l.status}</span>${l.auto ? ' <span class="tag auto">auto-approved</span>' : ''}${l.moved_from ? ' <span class="tag moved">moved</span>' : ''}${l.removed_at ? ' <span class="tag gone">gone</span>' : ''}${l.shortlisted ? ` <span class="tag star">${cartIcon(true)} shopping list</span>` : ''}</div><div class="trk-b" data-item="${l.item_id}"><button type="button" class="btn sm star ${l.shortlisted ? 'on' : ''}" data-shortlist="${l.shortlisted ? 0 : 1}" aria-label="${l.shortlisted ? 'Remove from shopping list' : 'Add to shopping list'}" title="${l.shortlisted ? 'Remove from shopping list' : 'Add to shopping list'}">${cartIcon(l.shortlisted)}</button><button class="btn sm" data-move title="Move to another item">⇄ Move…</button>${l.status !== 'approved' ? '<button class="btn ok sm" data-d="approved">✓ Approve</button>' : ''}${l.status !== 'rejected' ? '<button class="btn no sm" data-d="rejected">✕ Reject</button>' : ''}${l.status !== 'pending' ? '<button class="btn sm" data-d="pending">Reset</button>' : ''}</div></div>`).join('')}</div>
    </div></div>
    ${d.moves.length ? `<div class="panel"><div class="card-h"><h2>Moves</h2></div>${d.moves.map((m, i) => `<div class="row between" style="padding:5px 0;font-size:13px"><span class="${m.undone_at ? 'dim' : ''}">${dt.format(Date.parse(m.at))} · ${esc(m.from_name || '?')} → <b>${esc(m.to_name || '?')}</b>${m.undone_at ? ' · undone' : ''}</span>${!m.undone_at && !d.moves.slice(0, i).some((x) => !x.undone_at) ? `<button class="btn sm" data-undo="${m.id}">Undo</button>` : ''}</div>`).join('')}</div>` : ''}
    <div class="panel"><div class="card-h"><h2>Price history</h2><span class="muted" style="font-size:12px">${d.history.length} observations</span></div><div id="ph"></div></div>
    <div class="grid2"><div class="panel"><div class="card-h"><h2>Description</h2></div><div class="desc">${esc(o.description) || '<span class="muted">No description.</span>'}</div></div>
      <div class="panel"><div class="card-h"><h2>Observations</h2></div><div style="max-height:360px;overflow:auto"><table class="t"><tr><th>When</th><th class="r">Price</th><th class="r">Δ</th></tr>${[...d.history].reverse().map((h, i, arr) => { const prev = arr[i + 1]; const dl = prev && prev.price != null && h.price != null ? h.price - prev.price : 0; return `<tr><td>${dt.format(Date.parse(h.t))}${d.baselines.includes(h.t) ? ' <span class="tag gone" title="First scan of a tracked item: history starts here">opening snapshot</span>' : ''}</td><td class="r mono">${h.price != null ? money(h.price, h.currency) : '—'}</td><td class="r mono delta ${dl < 0 ? 'down' : dl > 0 ? 'up' : 'flat'}">${dl ? (dl > 0 ? '+' : '') + PLN.format(dl) : '·'}</td></tr>`; }).join('')}</table></div></div></div></div>`;
  { const bar = $('#ctx'), t = app.querySelector('h1'); $('#ob-back').onclick = () => history.back(); if (bar && t && window.IntersectionObserver) { const h = (document.querySelector('header.top')?.offsetHeight || 52); const io = new IntersectionObserver(([en]) => bar.classList.toggle('on', !en.isIntersecting && en.boundingClientRect.top < h), { rootMargin: `-${h + 4}px 0px 0px 0px` }); io.observe(t); onLeave(() => io.disconnect()); } else bar?.classList.add('on'); }
  const setPhoto = (i) => { cur = (i + photos.length) % photos.length; const gm = $('#gm'); if (!gm) return; const im = $('#gimg'); im.src = photos[cur]; im.fetchPriority = 'high'; if (photos[cur + 1]) { const pre = new Image(); pre.decoding = 'async'; pre.src = photos[cur + 1]; } $('#gt').querySelectorAll('button').forEach((b, k) => b.classList.toggle('on', k === cur)); };
  if (photos.length) { setPhoto(0); $('#gt').onclick = (e) => { const i = e.target.closest('[data-i]')?.dataset.i; if (i != null) setPhoto(+i); }; $('#gm .l').onclick = () => setPhoto(cur - 1); $('#gm .r').onclick = () => setPhoto(cur + 1); }
  const pts = priced.map((h) => [Date.parse(h.t), h.price]);
  charts.push(lineChart($('#ph'), { id: 'ph', height: 260, yFmt: (v) => money(v), yCompact: true, yUnit: 'zł', yMin0: true, tMax: gone ? undefined : Date.now(), markers: d.baselines.map((b) => ({ t: Date.parse(b), label: 'opening snapshot' })), series: [{ key: 'p', label: 'Price', color: '#5ee0ff', width: 2.4, step: true, glow: true, area: true, dots: pts.length < 40, points: pts, endAt: gone ? undefined : Date.now() }], empty: 'No priced observations' }));
  app.querySelectorAll('[data-undo]').forEach((b) => b.onclick = async () => { try { await api(`/moves/${b.dataset.undo}/undo`, { method: 'POST', body: {} }); toast('Move undone'); refreshBadge(); viewOffer(id); } catch (er) { toast(er.message, true); } });
  app.querySelectorAll('[data-item]').forEach((g) => g.onclick = (e) => {
    if (e.target.closest('[data-move]')) { const l = d.links.find((x) => x.item_id === +g.dataset.item); openMoveSheet({ itemId: l.item_id, itemName: l.item_name, offer: { id: o.id, title: o.title, status: l.status }, onDone: () => viewOffer(id) }); return; }
    const starBtn = e.target.closest('[data-shortlist]');
    if (starBtn) { const on = starBtn.dataset.shortlist === '1'; starBtn.disabled = true; api(`/items/${g.dataset.item}/offers/${id}/shortlist`, { method: 'POST', body: { on } }).then(() => viewOffer(id)).catch((er) => { starBtn.disabled = false; toast(er.message, true); }); return; }
    const b = e.target.closest('[data-d]'); if (!b) return; b.disabled = true; queue.enqueue({ itemId: +g.dataset.item, oid: id, status: b.dataset.d }); toast('Saved'); queue.drained().then(() => viewOffer(id)).catch(() => toast('Still syncing — it will finish in the background', true)); });
}

/* ---------- archive: every approved offer, kept forever (also after OLX removed the listing) ---------- */
async function apiList(path, { live, bg, raw } = {}) {   // list + total from a header; saved as one "L:" entry
  if (!live) { const c = cacheRead('L:' + path); if (c !== undefined) { try { return JSON.parse(c); } catch { /* fetch it */ } } }
  const { r, text } = await tfetch('/api' + path, forceFresh ? { cache: 'no-cache' } : {}, API_CFG.read, !!bg); if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { status: r.status, kind: 'http' });
  const out = { list: JSON.parse(text), total: +(r.headers.get('x-total-count') || 0) }, packed = JSON.stringify(out); DC.put('L:' + path, packed); return raw ? packed : out;
}
async function viewArchive() {
  app.innerHTML = '<div class="skeleton" style="height:300px"></div>';
  const [items, st] = await Promise.all([api('/items-lite'), api('/archive/status')]); refreshShell();
  const f = { item: store.get('arc.item', ''), state: store.get('arc.state', ''), q: '', sort: normalizeSort(sorts.get('archive') ?? 'new', { yearCap: true, itemOnly: false }) }; let list = [], total = 0, busy = false;
  const q = (off) => `/archive?limit=24&offset=${off}&sort=${f.sort}${f.item ? '&item=' + f.item : ''}${f.state ? '&state=' + f.state : ''}${f.q ? '&q=' + encodeURIComponent(f.q) : ''}`;
  const card = (o, i) => {
    const src = o.photo ? `/thumbs/${stemOf(o.photo)}.jpg` : (o.remote || '').replace(/;s=\d+x\d+/, ';s=480x360');
    const chg = o.first_price && o.last_price && o.first_price !== o.last_price ? ((o.last_price - o.first_price) / o.first_price) * 100 : null;
    return `<a class="panel offer hover arc" style="--i:${Math.min(i, 12)}" href="#/offer/${o.id}"><span class="ph ${src ? '' : 'none'}">${src ? `<img src="${esc(src)}" width="480" height="360" loading="lazy" decoding="async" alt="">` : ''}${o.photo_count > 1 ? `<span class="ct">${o.photo_count} 📷</span>` : ''}</span>
      <div class="b"><span class="ti">${esc(o.title)}</span><div class="row between"><span class="pr">${o.last_price != null ? money(o.last_price, o.currency) : '—'}</span>${chg != null ? `<span class="delta ${chg < 0 ? 'down' : 'up'}">${chg < 0 ? '▼' : '▲'} ${Math.abs(chg).toFixed(1)}%</span>` : ''}</div>
      <div class="meta"><span>${esc(o.items.join(' · '))}</span>${o.gone ? `<span class="tag gone">gone ${o.gone_at ? new Date(o.gone_at).toLocaleDateString('pl-PL') : ''}</span>` : '<span class="tag approved">live</span>'}${o.astatus === 'complete' ? '<span class="tag" title="Originals, JSON and page saved locally">saved ✓</span>' : '<span class="tag gone" title="Some files are still being saved or retried">archive incomplete</span>'}${o.year ? `<span class="tag yr">${o.year}</span>` : ''}</div></div></a>`;
  };
  const draw = () => {
    $('#arc-grid').innerHTML = list.length ? list.map(card).join('') + (list.length < total ? `<div style="grid-column:1/-1;text-align:center"><button class="btn" id="arc-more">Show more <span class="muted">(${total - list.length} left)</span></button></div>` : '') : '<div class="empty-state" style="grid-column:1/-1">Nothing here yet. Approve offers and they are saved here permanently.</div>';
    $('#arc-n').textContent = `${total} offer${total === 1 ? '' : 's'}`;
  };
  let failed = false;
  const load = async (more = false) => { if (busy) return; busy = true; try { const r = await apiList(q(more ? list.length : 0)); list = more ? list.concat(r.list) : r.list; total = r.total; failed = false; draw(); } catch (e) { failed = true; toast(e.message, true); } busy = false; };
  onLeave(onReconnect(() => { if (failed && !busy) load(); }));   // "Show more" (or the current filter) failing on a blip must not need the owner to notice and tap it again
  app.innerHTML = `<div class="stack fade"><div class="row between"><div><h1>Archive</h1><div class="muted">${st.approved} approved · ${st.complete} saved copies on this Mac (kept forever${st.archived > st.approved ? `, incl. ${st.archived - st.approved} from offers you un-approved later` : ''})${st.incomplete ? ` · <span style="color:var(--amber)">${st.incomplete} still saving</span>` : ''} · showing <span id="arc-n"></span></div></div></div>
    <div class="arcbar"><input id="arc-q" type="search" placeholder="Search title, description, place…"><select id="arc-item"><option value="">All items</option>${items.map((i) => `<option value="${i.id}" ${String(i.id) === f.item ? 'selected' : ''}>${esc(i.name)}</option>`).join('')}</select>
      ${sortBtn(f.sort, 'arc-sort')}
      <div class="seg" id="arc-state">${[['', 'All'], ['active', 'Active'], ['gone', 'Gone']].map(([k, l]) => `<button data-s="${k}" class="${k === f.state ? 'on' : ''}">${l}</button>`).join('')}</div></div>
    <div class="offers" id="arc-grid"></div></div>`;
  let tm; $('#arc-q').oninput = (e) => { clearTimeout(tm); tm = setTimeout(() => { f.q = e.target.value.trim(); load(); }, 250); };
  $('#arc-item').onchange = (e) => { f.item = e.target.value; store.set('arc.item', f.item); load(); };
  $('#arc-sort').onclick = () => openSortSheet({ current: f.sort, ctx: { yearCap: true, itemOnly: false }, onPick: (k) => { f.sort = k; sorts.set('archive', k); $('#arc-sort').innerHTML = '⇅ ' + sortShort(k); load(); }, onReset: () => { f.sort = DEFAULT_SORT; sorts.reset('archive'); $('#arc-sort').innerHTML = '⇅ ' + sortShort(DEFAULT_SORT); load(); } });
  $('#arc-state').onclick = (e) => { const b = e.target.closest('[data-s]'); if (!b) return; f.state = b.dataset.s; store.set('arc.state', f.state); app.querySelectorAll('#arc-state button').forEach((x) => x.classList.toggle('on', x === b)); load(); };
  $('#arc-grid').onclick = (e) => { if (e.target.closest('#arc-more')) load(true); };
  await load();
}

/* ---------- settings: install + notifications ---------- */
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const b64 = (s) => { const p = '='.repeat((4 - (s.length % 4)) % 4); const r = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from([...r].map((c) => c.charCodeAt(0))); };
const within = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(what + ' did not answer')), ms))]);   // browser promises (worker ready, push subscription) can hang forever on iOS
const swReady = () => within(navigator.serviceWorker.ready, 4000, 'service worker');

/** Push state from what this device knows (no network) + the server's push config `st` (null while unknown). */
async function pushLocal() {
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  if (!supported) return { k: isIOS && !isStandalone() ? 'needs-install' : 'unsupported' };
  if (Notification.permission === 'denied') return { k: 'denied' };
  try {
    const reg = await within(navigator.serviceWorker.getRegistration(), 2500, 'service worker'); if (!reg) return { k: 'no-sw' };   // no worker registered: say so now instead of waiting for "ready"
    const sub = await within(reg.pushManager.getSubscription(), 4000, 'push subscription'); if (sub && Notification.permission === 'granted') return { k: 'enabled', sub };
  } catch { return { k: 'no-sw' }; }
  return { k: 'ready' };
}
async function enablePush(st) {
  const perm = await Notification.requestPermission();           // must run inside the tap handler
  if (perm !== 'granted') throw new Error('Permission was not granted');
  const reg = await swReady();
  const sub = (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(st.public_key) }));
  await api('/push/subscribe', { method: 'POST', body: { subscription: sub.toJSON() } });
}
async function resubscribe() { try { const st = await api('/push/status'); if (st.configured && Notification.permission === 'granted') await enablePush(st); } catch { /* user can re-enable in Settings */ } }

/* Settings draws its frame at once (no request needed), shows the last known server data immediately, and fills each panel on its own:
   ONE request (/api/settings/summary) for all server facts; a slow, failed or half-failed answer costs only the affected panels, each with its own Retry. */
async function viewSettings() {
  const PUSH_MSG = {
    'needs-install': ['warn', 'Not installed to the Home Screen', 'On iPhone, notifications and the icon badge only work for the installed app. Install it first (steps below), open it from the Home Screen icon, then come back here.'],
    unsupported: ['bad', 'Not supported in this browser', 'This browser has no Web Push support.'],
    'server-off': ['warn', 'Not configured on the server', 'Run <code>npm run push:keys</code> on the Mac and restart the server. Everything else keeps working without it.'],
    denied: ['bad', 'Permission denied', 'Notifications are blocked for this app. iPhone: Settings → Notifications → OLX Sonar → Allow Notifications (or delete the app, add it to the Home Screen again, and re-enable).'],
    'no-sw': ['warn', 'Background worker not ready', 'Reload the app once and try again.'],
    ready: ['warn', 'Off', 'Tap the button to allow notifications on this device.'],
    enabled: ['ok', 'Enabled on this device', 'You get one notification per scan with new offers (same mute and throttle rules as email) and the icon badge follows the Inbox.'],
  };
  const here = () => !!document.getElementById('sett');
  const wait = '<div class="state warn swait"><i></i>Loading…</div>';
  const failed = (e, part) => `<div class="state bad sfail"><i></i>Couldn’t load ${part} (${esc(typeof e === 'string' ? e : errKind(e))})</div><button type="button" class="btn sm" data-retry style="margin-top:10px">Retry</button>`;
  let sum = null; try { sum = JSON.parse(store.get('settings', 'null')); } catch { sum = null; }   // last known answer: shown at once, then refreshed
  let local = null, lastErr = null, loading = false;
  app.innerHTML = `<div class="stack sett fade" id="sett"><div><h1>Settings</h1><div class="muted">Install, badge and notifications <span id="s-fresh" class="muted" style="font-size:12px"></span></div></div>
    <div class="panel"><h2>Notifications</h2><div id="s-push">${wait}</div></div>
    <div class="panel"><h2>Home-screen badge</h2>
      <div class="state ${'setAppBadge' in navigator ? 'ok' : 'warn'}"><i></i>${'setAppBadge' in navigator ? 'Badge API available' : 'Badge API not available here'}</div>
      <p class="muted" style="margin:.5em 0 0">The badge shows the number of offers waiting for review (currently <b class="mono" id="s-badge">${lastPending || '…'}</b>) — the same number as the Inbox. It updates when you open the app, after each approve/reject and, with notifications on, when new offers arrive while the app is closed.</p></div>
    <div class="panel"><h2>Install on iPhone</h2><ol><li>Open this address in <b>Safari</b> (over Tailscale).</li><li>Tap <b>Share</b> <span class="mono">⎙</span> → <b>Add to Home Screen</b> → Add.</li><li>Open OLX Sonar from the new Home Screen icon (not from Safari).</li><li>Come back to Settings → <b>Enable notifications</b> and allow.</li></ol>
      <div class="state ${isStandalone() ? 'ok' : 'warn'}"><i></i>${isStandalone() ? 'Running as installed app' : 'Running in the browser'}</div></div>
    <div class="panel"><h2>Archive &amp; backups</h2><div id="s-arch">${wait}</div></div>
    <div class="panel"><h2>Speed diagnosis</h2><div class="muted" style="font-size:12.5px;margin-bottom:8px">This phone reports how long each open really took (timings only, saved on your Mac). Tell it which network you are on right now:</div>
      <div class="row" id="s-net"></div><div class="row" style="margin-top:10px"><a class="btn sm" href="/diag.html">Run network test</a><button type="button" class="btn sm" id="tm-copy">Copy timings</button></div>
      <div id="s-timing" class="muted" style="font-size:12px;margin-top:10px;line-height:1.6;overflow-x:auto">loading…</div></div>
    <div class="panel"><h2>Speed on this device</h2><div id="speed" class="muted" style="font-size:12.5px">measuring…</div><button class="btn sm" id="speed-copy" style="margin-top:10px">Copy report</button></div>
    <div class="panel"><h2>Email</h2><div id="s-mail">${wait}</div></div></div>`;
  const ok = (x) => x && !x.error;
  const draw = () => {
    if (!here()) return;
    // a part is: fresh data, last-known data, an error with Retry, or still loading
    const part = (x, name, html) => (ok(x) ? html(x) : x?.error ? failed(x.error, name) : lastErr && !loading ? failed(lastErr, name) : wait);
    $('#s-fresh').textContent = loading ? (sum ? '· refreshing…' : '') : lastErr && sum ? `· couldn’t refresh (${errKind(lastErr)}): showing data from ${ago(sum.at)}` : '';
    const st = ok(sum?.push) ? sum.push : null;
    const k = local && (local.k === 'needs-install' || local.k === 'unsupported' || local.k === 'denied') ? local.k : !st ? null : !st.configured ? 'server-off' : local?.k ?? null;
    const m = k && PUSH_MSG[k];
    $('#s-push').innerHTML = m ? `<div class="state ${m[0]}"><i></i>${m[1]}</div><p class="muted" style="margin:.5em 0 12px">${m[2]}</p>
      <div class="row">${k === 'ready' ? '<button class="btn primary" id="p-on">Enable notifications</button>' : ''}${k === 'enabled' ? '<button class="btn primary" id="p-test">Send test notification</button><button class="btn" id="p-off">Disable on this device</button>' : ''}</div>
      <p class="muted" style="font-size:12px;margin-top:12px">${st ? `${st.subscriptions} device(s) subscribed · alerts ${st.alerts_enabled ? 'on' : 'off'} · daily digest push ${st.digest_enabled ? 'on' : 'off'}` : ''}</p>`
      : !local ? wait : part(sum?.push, 'the notification status', () => wait);
    if (ok(sum?.badge)) $('#s-badge').textContent = sum.badge.count;
    $('#s-arch').innerHTML = part(sum?.archive, 'the archive status', (arch) => `<div class="state ${arch.incomplete ? 'warn' : 'ok'}"><i></i>${arch.complete} saved copies for ${arch.approved} approved offers${arch.incomplete ? ` · ${arch.incomplete} still saving` : ''}</div>
      <p class="muted" style="margin:.5em 0">${(arch.bytes / 1e6).toFixed(0)} MB of originals, JSON and pages in <code>${esc(arch.dir)}</code>. Approved offers are never deleted, even when OLX removes the listing.</p>
      <div class="state ${arch.backup?.at ? (arch.backup.ok ? 'ok' : 'bad') : 'warn'}"><i></i>${arch.backup?.at ? `Last backup ${ago(arch.backup.at)} · DB ${(arch.backup.db_bytes / 1e6).toFixed(1)} MB · ${(arch.backup.mirror_bytes / 1e6).toFixed(0)} MB of files${arch.backup.ok ? '' : ' — FAILED: ' + esc(arch.backup.error || '')}` : 'No backup yet (runs daily at 03:15)'}</div>
      <p class="muted" style="margin:.4em 0 10px;font-size:12px">Backup folder: <code>${esc(arch.backup?.dir || '')}</code></p>
      <div class="row"><button class="btn primary" id="exp-all">Export all approved offers</button><button class="btn" id="bak-now">Back up now</button></div><div id="exp-out" class="muted" style="font-size:12.5px;margin-top:8px"></div>`);
    $('#s-mail').innerHTML = part(sum?.status, 'the email status', (s) => `<div class="state ${s.mail.configured ? 'ok' : 'warn'}"><i></i>${s.mail.configured ? 'Configured' : 'Not configured (set RESEND_* in .env)'}</div>`);
    speed();
  };
  let cacheInfo = null;
  const speed = () => {
    const el = $('#speed'); if (!el) return;
    const nav = performance.getEntriesByType('navigation')[0], paint = Object.fromEntries(performance.getEntriesByType('paint').map((p) => [p.name, Math.round(p.startTime)]));
    const api2 = perfLog.filter((x) => x.k === 'api'), routes = perfLog.filter((x) => x.k === 'route');
    const med = (a) => { const v = a.map((x) => x.ms).sort((x, y) => x - y); return v.length ? v[v.length >> 1] : 0; };
    const cc = ok(sum?.counts) ? sum.counts : null;
    const lines = [`app load: DOM ready ${nav ? Math.round(nav.domContentLoadedEventEnd) : '?'} ms · first paint ${paint['first-paint'] ?? '?'} ms · first content ${paint['first-contentful-paint'] ?? '?'} ms`,
      `service worker: ${navigator.serviceWorker?.controller ? 'controlling' : 'not controlling'} · cache entries ${cacheInfo ? `${cacheInfo.entries} (${cacheInfo.caches} caches)` : '…'}`,
      `API calls: ${api2.length} · median ${med(api2.filter((x) => !x.err))} ms · slowest ${Math.max(0, ...api2.map((x) => x.ms))} ms · failed ${api2.filter((x) => x.err).length}`,
      `screens: ${routes.slice(-6).map((r) => `${r.path.split('/').slice(0, 2).join('/')} ${r.ms} ms`).join(' · ') || '—'}`, `decision queue: ${queue.state().pending} waiting, ${queue.state().sent} synced this session`,
      cc ? `counts: ${cc.consistent ? 'consistent: yes' : 'consistent: NO'} — ${cc.pending} pending (${Object.entries(cc.parts).map(([k, v]) => k + ' ' + v).join(', ')}); ${cc.out_of_scope_not_counted} out of scope not counted` : `counts: ${loading ? 'checking…' : 'check unavailable'}`, '',
      ...api2.slice(-10).map((x) => `${x.path}  ${x.ms} ms${x.err ? ' (' + x.err + ')' : ''}${x.status && x.status !== 200 ? ' HTTP ' + x.status : ''}`)];
    el.innerHTML = lines.map((l) => esc(l)).join('<br>'); el._lines = lines;
  };
  const load = async (force) => {
    if (loading) return; loading = true; lastErr = null; draw();
    try { const s = await api('/settings/summary' + (force ? '?fresh=1' : '')); sum = s; store.set('settings', JSON.stringify(s)); if (ok(s.badge)) setPending(s.badge.count); }
    catch (e) { lastErr = e; if (sum) for (const k of Object.keys(sum)) if (sum[k]?.error) delete sum[k]; }
    loading = false; draw();
  };
  const netLabel = () => { const [l, t] = (store.get('netlabel', '') || '').split('@'); return l && Date.now() - Number(t) < 12 * 3600e3 ? l : null; };   // a label older than 12 h is not trusted
  const drawNet = () => { const e = $('#s-net'); if (!e) return; const cur = netLabel(); e.innerHTML = [['wifi', 'Wi-Fi'], ['mobile', 'Mobile data']].map(([k, l]) => `<button type="button" class="btn sm ${cur === k ? 'primary' : ''}" data-net="${k}">${cur === k ? '✓ ' : ''}${l}</button>`).join(''); };
  const timing = () => api('/timing/summary').then((t) => { const e = $('#s-timing'); if (!e) return; const f = (x) => (x ? `${Math.round(x.p50)} / ${Math.round(x.p90)} / ${Math.round(x.max)}` : '–');
    e._text = [`real opens recorded: ${t.total} (cold = first open after ≥ ${t.cold_idle_ms / 60000} min idle) — ms: median / p90 / max`, ...t.groups.map((g) => `${g.key} · n=${g.n}${g.stuck ? ` · ${g.stuck} never finished` : ''} · first byte ${f(g.ttfb)} · app ${f(g.app)} · content ${f(g.content)} (${g.cached} from saved data) · fresh data ${f(g.fresh)} · photo ${f(g.photo)}`),
      ...t.recent.slice(0, 8).map((r) => `${r.at.slice(11, 19)}Z ${r.kind} ${r.origin} ${r.network}/${r.path} idle ${r.idle_ms == null ? '?' : Math.round(r.idle_ms / 1000) + ' s'} sw ${r.sw} ${r.route}: byte ${r.ttfb ?? '–'} app ${r.app ?? '–'} api ${r.api ?? '–'} content ${r.content ?? '–'}${r.cached ? ' (saved)' : ''} fresh ${r.fresh ?? '–'} photo ${r.photo ?? '–'}`)].join('\n');
    e.innerHTML = t.total ? `<b>median / p90 / max, ms since the app was opened</b><br>` + t.groups.map((g) => `${esc(g.key)} · ${g.n}×${g.stuck ? ` · <span style="color:var(--red)">${g.stuck} never finished</span>` : ''}<br>&nbsp;&nbsp;content ${f(g.content)} · fresh data ${f(g.fresh)} · photo ${f(g.photo)}`).join('<br>') : 'no opens recorded yet'; })
    .catch((er) => { const e = $('#s-timing'); if (e) { e.innerHTML = `timings unavailable (${esc(errKind(er))}) <button type="button" class="btn sm" id="tm-retry">Retry</button>`; $('#tm-retry').onclick = () => { e.textContent = 'loading…'; timing(); }; } });
  // one delegated handler: the panels are redrawn, the listener is not
  $('#sett').addEventListener('click', async (ev) => {
    const b = ev.target.closest('button'); if (!b) return;
    if (b.dataset.retry !== undefined) return load(true);
    if (b.dataset.net) { store.set('netlabel', b.dataset.net + '@' + Date.now()); drawNet(); return toast(`Marked as ${b.dataset.net === 'wifi' ? 'Wi-Fi' : 'mobile data'} — change it when you switch`); }
    if (b.id === 'tm-copy') { const t = $('#s-timing')._text || $('#s-timing').innerText; return (navigator.clipboard?.writeText(t) ?? Promise.reject()).then(() => toast('Copied'), () => toast('Copy not available — select the text instead', true)); }
    if (b.id === 'speed-copy') { const t = `OLX Sonar speed report ${new Date().toISOString()}\n${navigator.userAgent}\n` + ($('#speed')._lines || []).join('\n'); return (navigator.clipboard?.writeText(t) ?? Promise.reject()).then(() => toast('Copied'), () => toast('Copy not available — select the text instead', true)); }
    if (b.id === 'exp-all') { b.disabled = true; $('#exp-out').textContent = 'Exporting…'; try { const r = await api('/export', { method: 'POST', body: { zip: true }, timeout: 120000 }); $('#exp-out').innerHTML = `Done: ${r.offers} offers, ${r.photos} photos<br><code>${esc(r.dir)}</code>${r.zip ? '<br><code>' + esc(r.zip) + '</code>' : ''}<br>Open <b>index.html</b> in that folder (works offline, no server).`; } catch (er) { if ($('#exp-out')) $('#exp-out').textContent = er.message; } b.disabled = false; return; }
    if (b.id === 'bak-now') { b.disabled = true; try { const r = await api('/backup', { method: 'POST', body: {}, timeout: 120000 }); toast(r.ok ? `Backup done (${r.files_copied} new files)` : 'Backup failed: ' + r.error, !r.ok); } catch (er) { toast(er.message, true); } return load(true); }
    if (b.id === 'p-on') { b.disabled = true; try { await enablePush(sum.push); toast('Notifications enabled'); } catch (er) { toast(er.message, true); } local = await pushLocal(); return load(true); }
    if (b.id === 'p-test') { b.disabled = true; try { const r = await api('/push/test', { method: 'POST', body: {} }); toast(`Test sent to ${r.sent} device(s)`); } catch (er) { toast(er.message, true); } b.disabled = false; return; }
    if (b.id === 'p-off') { try { const sub = local.sub; await api('/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }); await sub.unsubscribe(); toast('Notifications disabled on this device'); } catch (er) { toast(er.message, true); } local = await pushLocal(); return load(true); }
  });
  draw();
  refreshShell().catch(() => {});                                                           // header status line: independent, never blocks the page
  pushLocal().then((l) => { local = l; draw(); }, () => { local = { k: 'no-sw' }; draw(); });   // device-side push state: no network
  (async () => { try { const keys = await within(window.caches ? caches.keys() : Promise.resolve([]), 3000, 'cache storage'); let n = 0; for (const k of keys) { try { n += (await (await caches.open(k)).keys()).length; } catch {} } cacheInfo = { entries: n, caches: keys.length }; } catch { cacheInfo = { entries: '?', caches: '?' }; } speed(); })();
  drawNet(); timing();
  load();   // not awaited: the route is "done" as soon as the frame is on screen
}

/* ---------- service worker (strictly optional: the app never depends on it) + install hint ---------- */
function setupPWA() {
  try {
    const off = new URLSearchParams(location.search).has('nosw') || store.get('nosw', '0') === '1';
    if ('serviceWorker' in navigator) {
      if (off) { navigator.serviceWorker.getRegistrations().then((rs) => Promise.all(rs.map((r) => r.unregister()))).then(() => caches?.keys()).then((ks) => Promise.all((ks || []).map((k) => caches.delete(k)))).catch(() => {}); }
      else {
        addEventListener('load', () => setTimeout(() => { navigator.serviceWorker.register('/sw.js').then((reg) => { document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); }); }).catch(() => {}); }, 1500));
        const hadController = !!navigator.serviceWorker.controller; let reloaded = false;
        // a new worker = a new, internally consistent set of HTML+JS+CSS: switch to it once (never mid-gesture; deck/forms defer to the next route change)
        navigator.serviceWorker.addEventListener('controllerchange', () => { if (!hadController || reloaded) return; reloaded = true; if (document.querySelector('.deck-live')) addEventListener('hashchange', () => location.reload(), { once: true }); else location.reload(); });
        navigator.serviceWorker.addEventListener('message', (e) => { if (e.data?.type === 'goto') location.href = e.data.url; if (e.data?.type === 'resubscribe') resubscribe(); });
      }
    }
    addEventListener('focus', refreshBadge); document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshBadge(); });
    if (isIOS && !isStandalone() && store.get('hint', '') !== 'x') {
      const h = $('#installhint'); h.innerHTML = '<div class="hint"><span>Install: tap <b>Share ⎙</b> → <b>Add to Home Screen</b> for the app icon, badge and notifications.</span><button type="button" id="hint-x">Dismiss</button></div>';
      $('#hint-x').onclick = () => { store.set('hint', 'x'); h.innerHTML = ''; };
    }
  } catch { /* PWA features are optional */ }
}
setupPWA(); setupPull();
syncHeaderHeight(); addEventListener('resize', syncHeaderHeight);

/* ---------- router ---------- */
let routeSeq = 0, swapWith = null, lastUsed = [];
const refetch = (k) => (k.startsWith('L:') ? apiList(k.slice(2), { live: true, bg: true, raw: true }) : api(k, { live: true, bg: true, raw: true }));
/** The pill that says the screen shows saved data: updating… / couldn't update (Retry) / newer data available (Update). */
function stalePill(state, since, onTap, err) {
  let el = document.getElementById('stalepill');
  if (!state) { el?.remove(); delete app.dataset.stale; stalePillRetry = null; return; }
  if (!el) { el = document.createElement('button'); el.type = 'button'; el.id = 'stalepill'; document.body.append(el); }
  app.dataset.stale = state; el.className = state; el.onclick = onTap || null; el.disabled = !onTap;
  stalePillRetry = state === 'failed' ? onTap : null;   // so a connectivity-recovery signal (ping/online) can tap "Retry" on the owner's behalf
  const age = since ? ago(new Date(since).toISOString()).replace('just now', 'a moment ago') : '';
  el.textContent = state === 'updating' ? 'Updating…' : state === 'newer' ? 'New data — tap to update' : `${err && err.kind !== 'offline' ? `Couldn’t update (${errKind(err)})` : 'No connection to your Mac'} — saved ${age} · Retry`;
}
/** After a view was painted from saved data: fetch the same reads live (in parallel), then redraw only if something changed. */
async function revalidate(used, seq) {
  const since = Math.min(...[...used.values()].map((h) => h.t)), started = Date.now(); let touched = false; const off = new AbortController();
  const touch = (e) => { if (e.type === 'scroll' && Date.now() - started < 300) return; touched = true; off.abort(); };   // (the router's own scroll-to-top is not the user)
  for (const t of ['pointerdown', 'keydown', 'scroll']) addEventListener(t, touch, { capture: true, passive: true, signal: off.signal });
  app.dataset.reval = 'pending';   // (for tests/telemetry: saved data is on screen, live data is on its way)
  const slow = setTimeout(() => { if (seq === routeSeq) stalePill('updating', since); }, 700);   // on a fast link the user never sees the pill
  let fresh;
  try { fresh = new Map(await Promise.all([...used.keys()].map(async (k) => [k, await refetch(k)]))); }
  catch (e) { clearTimeout(slow); off.abort(); if (seq === routeSeq) { app.dataset.reval = 'failed'; rum.mark('fresh_failed'); stalePill('failed', since, () => { stalePill('updating', since); revalidate(used, seq); }, e); } return; }
  clearTimeout(slow); off.abort(); if (seq !== routeSeq) return;
  app.dataset.reval = 'done'; rum.mark('fresh');
  if (DC.dirty > started) return stalePill(null);   // a decision was made meanwhile: these answers may predate it — the views already show the decision
  if (![...fresh].some(([k, t]) => t !== used.get(k).text)) return stalePill(null);
  const swap = () => { stalePill(null); swapWith = { fresh, y: scrollY }; viewRoute(); };
  if (touched) stalePill('newer', since, swap); else swap();
}
/** Keep what a cold open needs fresh after this phone changed something (decisions synced): the next open must not start from a skeleton. */
let warmTimer = null;
function warmCache() { clearTimeout(warmTimer); warmTimer = setTimeout(() => { for (const k of new Set(['/inbox', '/overview?range=' + range, '/status', ...lastUsed])) refetch(k).catch(() => {}); }, 900); }
function runView(a, b, c) {
  if (a === 'new') return viewWizard({ app, api, esc, money, toast, $ });
  if (a === 'item' && b && c === 'edit') return viewWizard({ app, api, esc, money, toast, $ }, +b);
  if (a === 'item' && b) return viewItem(+b, c);
  if (a === 'offer' && b) return viewOffer(b);
  if (a === 'inbox' && b === 'deck' && !/^\d+$/.test(c ?? '')) { location.replace('#/inbox'); return; }   // the old "All categories" deck is gone: back to the category grid
  if (a === 'inbox' && b === 'deck') return viewDeckLazy({ app, api, esc, money, toast, queue, openMoveSheet, openSheet, closeSheet, ctxHtml, setCtx, setPending, getPending: () => lastPending, onLeave, onReconnect, store, ago, refreshBadge, openJump, sorts, openSortSheet }, c || 'all');
  if (a === 'inbox') return viewInbox();
  if (a === 'archive') return viewArchive();
  if (a === 'settings') return viewSettings();
  return viewDashboard();
}
/** Pull-to-refresh for whole screens (Dashboard, Archive, Settings, offer page): wait for queued decisions, check the Mac answers (a failure keeps the page and shows the Retry toast),
 *  then redraw the same route with every read live, in place (no fade, same scroll, same range/order/edit state held by the view). The pull indicator is the only indicator. */
async function liveRefresh() {
  stalePill(null);
  if (queue.state().pending) await queue.drained(2500).catch(() => {});
  forceFresh = true;
  try { await api('/status', { fresh: true, live: true, retry: 0 }); swapWith = { fresh: null, live: true, y: scrollY }; await viewRoute(); }
  finally { forceFresh = false; }
}
async function viewRoute() {
  cleanup(); const tRoute = performance.now(); const seq = ++routeSeq; const swap = swapWith; swapWith = null; if (!swap) { stalePill(null); delete app.dataset.reval; }
  const h = location.hash.replace(/^#\/?/, '');
  const [a, b, c] = h.split('/');
  if (a !== '' && a !== undefined) dropDashScan();   // left the Dashboard: the embedded log (and its connection) goes
  if (!(a === 'item' && b === dashVisit.get())) dashVisit.clear();   // the Dashboard default only lives while this item's pages are open
  document.querySelectorAll('[data-nav]').forEach((n) => n.classList.toggle('on', n.dataset.nav === (a === 'inbox' ? 'inbox' : a === 'settings' ? 'settings' : a === 'archive' ? 'archive' : a === '' || a === 'item' ? 'dash' : '')));
  const paint = async (opts) => { const ph = (phase = { used: new Map(), fresh: null, ...opts }); try { await runView(a, b, c); } finally { if (phase === ph) phase = null; } return ph; };
  let ph = null, offlineErr = null;
  if (swap) app.dataset.swap = '1';   // redraw with fresh data: no fade-in, keep the scroll position
  try { ph = await paint(swap?.live ? { closed: true } : { fresh: swap?.fresh ?? null }); }   // live: no saved data at all, every read goes to the network
  catch (e) {
    if (seq !== routeSeq) return;   // the user already moved on: a late failure of the old view must not replace the new one
    // no connection: fall back to whatever this phone saved, even if it predates the last decision (unsent decisions are merged by the views)
    if (e.offline) { try { cleanup(); const p2 = await paint({ allowDirty: true, offlineOnly: true }); if (p2.used.size && !p2.closed) { ph = p2; offlineErr = e; } else throw e; } catch { ph = null; } }
    if (!ph && seq === routeSeq) {
      app.innerHTML = e.offline
        ? `<div class="empty-state" data-err="${esc(e.kind || 'offline')}"><h2 style="margin-bottom:8px">${e.kind === 'timeout' ? 'Your Mac is not answering' : 'Can’t reach your Mac'}</h2><p>${e.kind === 'timeout' ? esc(e.message) + ' — the connection is very slow or stalled.' : 'Is the Mac awake and online, and is Tailscale connected on this phone?'}</p><button class="btn primary" id="retry">Retry</button> <a class="btn" href="/diag.html" style="margin-left:6px">Network test</a></div>`
        : `<div class="empty-state" data-err="${esc(e.kind || 'error')}"><h2 style="margin-bottom:8px">Something went wrong</h2><p>${esc(e.message)}${e.status ? ` (HTTP ${e.status})` : ''}</p><button class="btn primary" id="retry">Retry</button></div>`;
      $('#retry')?.addEventListener('click', viewRoute);
    }
  }
  if (swap) setTimeout(() => { delete app.dataset.swap; }, 400);
  if (seq !== routeSeq) return;
  if (!refresher && ph && (a === '' || a === 'archive' || a === 'settings' || a === 'offer')) refresher = liveRefresh;   // all main screens pull to refresh the same way
  perfNote({ k: 'route', path: location.hash.slice(1) || '/', ms: Math.round(performance.now() - tRoute), cached: ph?.used.size || 0 });
  const usedSaved = !!ph && ph.used.size > 0 && !swap;
  if (seq === 1) { if (app.querySelector('.empty-state[data-err]')) rum.mark('error'); if (usedSaved) rum.mark('cached'); rum.content(); }   // first view is on screen (or failed visibly)
  if (swap) window.scrollTo({ top: swap.y }); else window.scrollTo({ top: 0 });
  if (ph && a !== 'settings') lastUsed = [...ph.used.keys(), ...(swap?.fresh ? swap.fresh.keys() : [])].slice(0, 8);
  if (offlineErr) { const since = Math.min(...[...ph.used.values()].map((x) => x.t)); stalePill('failed', since, viewRoute, offlineErr); rum.mark('fresh_failed'); }
  else if (usedSaved) revalidate(ph.used, seq);
  else if (ph && seq === 1) rum.mark('fresh');   // painted straight from the network: content and fresh data are the same moment
}
addEventListener('hashchange', viewRoute);
viewRoute();
refreshBadge();
