// Live scan log: a terminal-style panel fed by /api/scan/stream. Closing it never stops a scan; reopening replays the whole run and follows on.
const pad = (n) => String(n).padStart(2, '0');
export const fmtTime = (iso) => { const d = new Date(iso); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
export const fmtLine = (e) => `[${fmtTime(e.at)}] ${e.text}`;
/** "tail -f" rule: keep following only if the reader is already at (or near) the bottom. */
export const atBottom = (top, height, view, slack = 40) => height - view - top <= slack;
export const backoff = (n) => Math.min(8000, 600 * 2 ** Math.max(0, n - 1));
export const MAX_RETRIES = 10, SILENCE_MS = 25_000;

let panel = null;
export function closeScanPanel() { if (panel) { panel.close(); panel = null; } }
export const scanPanelOpen = () => !!panel;

export function openScanPanel({ title = 'Scan log', onEnd } = {}) {
  closeScanPanel();
  const root = document.createElement('div'); root.id = 'scanpanel';
  root.innerHTML = `<div class="sc-bg"></div><div class="sc-box" role="dialog" aria-modal="true" aria-label="${title}">
    <div class="sc-head"><span class="sc-dot" aria-hidden="true"></span><b class="sc-title">${title}</b><span class="sc-state" aria-live="polite">connecting…</span><button type="button" class="btn sm" data-copy>Copy</button><button type="button" class="btn sm" data-x>Close</button></div>
    <div class="sc-body" tabindex="0" role="log" aria-relevant="additions"></div>
    <button type="button" class="btn sm sc-newest" hidden>↓ newest</button>
    <div class="sc-foot">Closing this does not stop the scan: it keeps running on your Mac.</div></div>`;
  document.body.append(root);
  const body = root.querySelector('.sc-body'), state = root.querySelector('.sc-state'), newest = root.querySelector('.sc-newest');
  let es = null, session = null, lastSeq = 0, lastId = '', tries = 0, timer = null, silence = null, ended = false, closed = false, follow = true;
  const lines = [];
  const setState = (text, cls = '') => { state.textContent = text; root.dataset.state = cls; };
  const append = (text, level, local = false) => {
    const d = document.createElement('div'); d.className = `sc-line ${level || 'info'}${local ? ' local' : ''}`; d.textContent = text; body.append(d);
    if (!local) lines.push(text);
    if (follow) body.scrollTop = body.scrollHeight; else newest.hidden = false;
  };
  body.addEventListener('scroll', () => { follow = atBottom(body.scrollTop, body.scrollHeight, body.clientHeight); if (follow) newest.hidden = true; }, { passive: true });
  newest.onclick = () => { follow = true; body.scrollTop = body.scrollHeight; newest.hidden = true; };
  const drop = () => { es?.close(); es = null; clearTimeout(silence); };
  const heard = () => { clearTimeout(silence); silence = setTimeout(() => { if (!closed && !ended) retry('no data for a while'); }, SILENCE_MS); };   // a dead connection must not look like a quiet scan
  const retry = (why) => {
    drop(); if (closed || ended) return;
    if (++tries > MAX_RETRIES) { setState('disconnected', 'bad'); append(`— lost the connection to your Mac (${why}). The scan itself is not affected. —`, 'error', true); const b = document.createElement('button'); b.type = 'button'; b.className = 'btn sm'; b.textContent = 'Reconnect'; b.onclick = () => { b.remove(); tries = 0; connect(); }; body.append(b); return; }
    setState('reconnecting…', 'warn'); if (tries === 1) append(`— connection lost, reconnecting —`, 'warn', true); timer = setTimeout(connect, backoff(tries));
  };
  function connect() {
    drop(); if (closed) return;
    es = new EventSource('/api/scan/stream' + (lastId ? `?last=${encodeURIComponent(lastId)}` : '')); heard();
    es.addEventListener('session', (m) => { const s = JSON.parse(m.data); tries = 0; if (session && s.id !== session) { body.textContent = ''; lines.length = 0; lastSeq = 0; } session = s.id; if (s.dropped) append(`— ${s.dropped} earlier lines not kept —`, 'warn', true); setState(s.active ? 'scanning' : 'finished', s.active ? 'live' : 'done'); heard(); });
    es.addEventListener('line', (m) => { heard(); const e = JSON.parse(m.data); if (e.seq <= lastSeq) return; lastSeq = e.seq; lastId = m.lastEventId || `${session}:${e.seq}`; append(fmtLine(e), e.level); });
    es.addEventListener('ping', heard);
    es.addEventListener('idle', () => { ended = true; drop(); setState('idle', 'done'); append('No scan has run since the app started. Tap “Scan all now” to start one.', 'info', true); });
    es.addEventListener('end', () => { ended = true; drop(); setState('finished', 'done'); onEnd?.(); });
    es.onerror = () => { if (!ended) retry('network error'); };   // we handle reconnecting ourselves (with the last line id, so nothing is repeated or missed)
  }
  const close = () => { closed = true; clearTimeout(timer); drop(); root.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') closeScanPanel(); };
  document.addEventListener('keydown', onKey);
  root.addEventListener('click', async (e) => {
    if (e.target.closest('[data-x]') || e.target.classList.contains('sc-bg')) return closeScanPanel();
    const c = e.target.closest('[data-copy]');
    if (c) { const text = lines.join('\n'); try { await navigator.clipboard.writeText(text); c.textContent = 'Copied ✓'; } catch { const r = document.createRange(); r.selectNodeContents(body); const s = getSelection(); s.removeAllRanges(); s.addRange(r); c.textContent = 'Selected'; } setTimeout(() => { c.textContent = 'Copy'; }, 2000); }
  });
  panel = { close };
  connect();
}
