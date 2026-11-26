// Live scan log, fed by /api/scan/stream: one view, two places. Full-screen panel (openScanPanel) or embedded on the Dashboard (inlineScanLog).
// Closing / leaving never stops a scan; reopening replays the whole run and follows on.
const pad = (n) => String(n).padStart(2, '0');
export const fmtTime = (iso) => { const d = new Date(iso); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
export const fmtLine = (e) => `[${fmtTime(e.at)}] ${e.text}`;
/** "tail -f" rule: keep following only if the reader is already at (or near) the bottom. */
export const atBottom = (top, height, view, slack = 40) => height - view - top <= slack;
export const backoff = (n) => Math.min(8000, 600 * 2 ** Math.max(0, n - 1));
export const MAX_RETRIES = 10, SILENCE_MS = 25_000;

/** `watch`: keep waiting for the next scan (inline use). onFirstLine/onEnd are callbacks. Returns { el, connect, disconnect, restoreScroll, destroy }. */
function createView(el, { watch = false, onEnd, onSession } = {}) {
  const body = el.querySelector('.sc-body'), state = el.querySelector('.sc-state'), newest = el.querySelector('.sc-newest'), count = el.querySelector('.sc-count');
  let es = null, session = null, lastSeq = 0, lastId = '', tries = 0, timer = null, silence = null, ended = false, closed = false, follow = true, savedTop = 0;
  const lines = [];
  const setState = (text, cls = '') => { state.textContent = text; el.dataset.state = cls; };
  const append = (text, level, local = false) => {
    const d = document.createElement('div'); d.className = `sc-line ${level || 'info'}${local ? ' local' : ''}`; d.textContent = text; body.append(d);
    if (!local) { lines.push(text); if (count) count.textContent = `${lines.length} line${lines.length === 1 ? '' : 's'}`; }
    if (follow) body.scrollTop = body.scrollHeight; else newest.hidden = false;
  };
  body.addEventListener('scroll', () => { follow = atBottom(body.scrollTop, body.scrollHeight, body.clientHeight); savedTop = body.scrollTop; if (follow) newest.hidden = true; }, { passive: true });
  newest.onclick = () => { follow = true; body.scrollTop = body.scrollHeight; newest.hidden = true; };
  const drop = () => { es?.close(); es = null; clearTimeout(silence); clearTimeout(timer); };
  const heard = () => { clearTimeout(silence); silence = setTimeout(() => { if (!closed && !ended) retry('no data for a while'); }, SILENCE_MS); };   // a dead connection must not look like a quiet scan
  const retry = (why) => {
    drop(); if (closed || ended) return;
    const running = el.dataset.state === 'live' || el.dataset.state === 'warn';
    if (++tries > MAX_RETRIES && !watch) { setState('disconnected', 'bad'); append(`— lost the connection to your Mac (${why}). The scan itself is not affected. —`, 'error', true); const b = document.createElement('button'); b.type = 'button'; b.className = 'btn sm'; b.textContent = 'Reconnect'; b.onclick = () => { b.remove(); tries = 0; connect(); }; body.append(b); return; }
    if (running || !watch) { setState('reconnecting…', 'warn'); if (tries === 1) append(`— connection lost, reconnecting —`, 'warn', true); }   // a quiet background watcher reconnects silently
    timer = setTimeout(connect, backoff(Math.min(tries, MAX_RETRIES)));
  };
  function connect() {
    drop(); if (closed) return;
    ended = false;
    const q = new URLSearchParams(); if (watch) q.set('wait', '1'); if (lastId) q.set('last', lastId);
    es = new EventSource('/api/scan/stream' + (String(q) ? '?' + q : '')); heard();
    es.addEventListener('session', (m) => {
      const s = JSON.parse(m.data); tries = 0;
      if (s.id !== session) { body.textContent = ''; lines.length = 0; lastSeq = 0; follow = true; if (count) count.textContent = ''; }
      session = s.id; if (s.dropped) append(`— ${s.dropped} earlier lines not kept —`, 'warn', true); setState(s.active ? 'scanning' : 'finished', s.active ? 'live' : 'done'); heard(); onSession?.(s);
    });
    es.addEventListener('line', (m) => { heard(); const e = JSON.parse(m.data); if (e.seq <= lastSeq) return; lastSeq = e.seq; lastId = m.lastEventId || `${session}:${e.seq}`; append(fmtLine(e), e.level); });
    es.addEventListener('ping', () => { tries = 0; heard(); });
    es.addEventListener('idle', () => {
      if (watch) { tries = 0; heard(); return; }   // nothing running: this connection simply waits for the next scan
      ended = true; drop(); setState('idle', 'done'); append('No scan has run since the app started. Tap “Scan all now” to start one.', 'info', true);
    });
    es.addEventListener('end', () => { ended = true; drop(); setState('finished', 'done'); onEnd?.(); if (watch && !closed) timer = setTimeout(connect, 1500); });   // (the shown log stays; the next session replaces it)
    es.onerror = () => { if (!ended) retry('network error'); };   // we handle reconnecting ourselves (with the last line id, so nothing is repeated or missed)
  }
  el.querySelector('[data-copy]').addEventListener('click', async (ev) => {
    const c = ev.currentTarget, text = lines.join('\n');
    try { await navigator.clipboard.writeText(text); c.textContent = 'Copied ✓'; } catch { const r = document.createRange(); r.selectNodeContents(body); const s = getSelection(); s.removeAllRanges(); s.addRange(r); c.textContent = 'Selected'; }
    setTimeout(() => { c.textContent = 'Copy'; }, 2000);
  });
  return {
    el, connect,
    disconnect: drop,
    /** after the element was moved in the DOM the browser forgets the scroll position */
    restoreScroll: () => { body.scrollTop = follow ? body.scrollHeight : savedTop; },
    destroy: () => { closed = true; drop(); el.remove(); },
  };
}

const parts = (title, extra) => `<div class="sc-head"><span class="sc-dot" aria-hidden="true"></span><b class="sc-title">${title}</b><span class="sc-state" aria-live="polite">connecting…</span><button type="button" class="btn sm" data-copy>Copy</button>${extra}</div>
  <div class="sc-body" tabindex="0" role="log" aria-relevant="additions"></div>
  <button type="button" class="btn sm sc-newest" hidden>↓ newest</button>`;

let panel = null;
export function closeScanPanel() { if (panel) { panel.close(); panel = null; } }
export const scanPanelOpen = () => !!panel;
export function openScanPanel({ title = 'Scan log', onEnd } = {}) {
  closeScanPanel();
  const root = document.createElement('div'); root.id = 'scanpanel';
  root.innerHTML = `<div class="sc-bg"></div><div class="sc-box" role="dialog" aria-modal="true" aria-label="${title}">${parts(title, '<button type="button" class="btn sm" data-x>Close</button>')}
    <div class="sc-foot">Closing this does not stop the scan: it keeps running on your Mac.</div></div>`;
  document.body.append(root);
  const view = createView(root, { onEnd });
  const onKey = (e) => { if (e.key === 'Escape') closeScanPanel(); };
  document.addEventListener('keydown', onKey);
  root.addEventListener('click', (e) => { if (e.target.closest('[data-x]') || e.target.classList.contains('sc-bg')) closeScanPanel(); });
  panel = { close: () => { document.removeEventListener('keydown', onKey); view.destroy(); } };
  view.connect();
}

/** The embedded log: hidden until a scan is running; stays (with its summary) until dismissed, another scan starts, or the page is left. */
export function inlineScanLog({ onEnd } = {}) {
  const el = document.createElement('section'); el.className = 'sc-inline'; el.hidden = true; el.setAttribute('aria-label', 'Scan log');
  el.innerHTML = `${parts('Scan log', '<button type="button" class="btn sm" data-expand aria-label="Open full screen" title="Full screen">⤢</button><button type="button" class="btn sm" data-dismiss aria-label="Hide" title="Hide">✕</button>')}<button type="button" class="sc-count" data-expand></button>`;
  const view = createView(el, { watch: true, onEnd, onSession: () => { el.hidden = false; } });
  el.addEventListener('click', (e) => { if (e.target.closest('[data-expand]')) openScanPanel({ title: 'Scan log' }); else if (e.target.closest('[data-dismiss]')) el.hidden = true; });
  const onVisible = () => { if (document.hidden) view.disconnect(); else view.connect(); };   // no open connection while the app is in the background
  document.addEventListener('visibilitychange', onVisible);
  view.connect();
  return {
    el,
    /** Put the (same, still-connected) panel into a freshly rendered page. */
    mount(slot) { slot.replaceWith(el); view.restoreScroll(); },
    reveal() { el.hidden = false; el.scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); },
    destroy() { document.removeEventListener('visibilitychange', onVisible); view.destroy(); },
  };
}
