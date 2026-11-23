import { lineChart, boxPlot } from './chart.js';

const $ = (s, r = document) => r.querySelector(s);
const app = $('#app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const PLN = new Intl.NumberFormat('pl-PL', { maximumFractionDigits: 0 });
const money = (v, cur = 'PLN') => v == null ? '—' : `${PLN.format(Math.round(v))} ${cur === 'PLN' || !cur ? 'zł' : cur}`;
const dt = new Intl.DateTimeFormat('pl-PL', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const d0 = new Intl.DateTimeFormat('pl-PL', { day: 'numeric', month: 'short' });
const ago = (iso) => {
  if (!iso) return 'never';
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 90) return 'just now'; if (s < 3600) return `${Math.round(s / 60)} min ago`; if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 14) return `${Math.round(s / 86400)} d ago`; return d0.format(Date.parse(iso));
};
const COLORS = ['#5ee0ff', '#a78bfa', '#7dffb2', '#ffc46b', '#f472b6', '#fb923c', '#60a5fa', '#c4f13b'];
const RANGES = [['24h', '24h'], ['7d', '7d'], ['30d', '30d'], ['90d', '90d'], ['1y', '1y'], ['all', 'All']];

const store = {
  get(k, d) { try { return localStorage.getItem('olxw.' + k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('olxw.' + k, v); } catch {} },
};
let range = store.get('range', '30d');

async function api(path, opts) {
  const r = await fetch('/api' + path, opts && opts.body ? { method: 'POST', headers: { 'content-type': 'application/json' }, ...opts, body: JSON.stringify(opts.body) } : opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok && r.status !== 202) throw Object.assign(new Error(j.error || j.reason || r.statusText), { status: r.status, body: j });
  return j;
}
function toast(msg, err) { const t = document.createElement('div'); t.className = 'toast' + (err ? ' err' : ''); t.textContent = msg; $('#toasts').append(t); setTimeout(() => t.remove(), 4500); }

let charts = [], poll = null;
const cleanup = () => { charts.forEach((c) => c.destroy()); charts = []; clearTimeout(poll); poll = null; };

/* ---------- shell: status + banner ---------- */
async function refreshShell(overview) {
  const st = overview?.scheduler ?? await api('/status');
  const anyRun = overview?.items?.some((i) => i.running) || st.running;
  const dot = st.blocked ? 'bad' : anyRun ? 'run' : '';
  $('#status').innerHTML = `<span class="dotlive ${dot}"></span><span>${anyRun ? 'Scraping…' : st.last_ok_at ? 'Last scan ' + ago(st.last_ok_at) : 'No scan yet'}${st.photos_pending ? ` · ${st.photos_pending} photo sets downloading` : ''}${st.schedule ? ` · auto every ${st.interval_hours}h` : ' · auto-scan off'}${mailBit(st.mail)}</span>`;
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
function setPending(n) { const p = $('#nav-pending'); p.hidden = !n; p.textContent = n; }

/* ---------- views ---------- */
async function viewDashboard() {
  app.innerHTML = '<div class="stack"><div class="skeleton" style="height:90px"></div><div class="skeleton" style="height:320px"></div></div>';
  const load = async () => {
    const o = await api('/overview?range=' + range);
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
      <div class="kpis">
        <div class="panel kpi"><div class="l">Tracked items</div><div class="v">${o.stats.items}</div><div class="s">${o.stats.active_approved} approved live offers</div></div>
        <a class="panel kpi accent hover" href="#/inbox" style="color:inherit;text-decoration:none"><div class="l">Pending review</div><div class="v">${o.stats.pending}</div><div class="s">awaiting your decision →</div></a>
        <div class="panel kpi"><div class="l">Price drops</div><div class="v" style="color:var(--mint)">${o.stats.drops}</div><div class="s">in selected range</div></div>
        <div class="panel kpi"><div class="l">Price rises</div><div class="v" style="color:var(--red)">${o.stats.rises}</div><div class="s">in selected range</div></div>
      </div>
      <div class="panel"><div class="card-h"><h2>All items · median price change since start of range</h2><div class="legend">${idxSeries.map((s) => `<span><i style="background:${s.color}"></i> ${esc(s.label)}</span>`).join('')}</div></div><div id="idx"></div></div>
      <div class="layout">
        <div class="grid2" id="cards">${o.items.map((it, n) => card(it, n)).join('')}</div>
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
    $('#range').onclick = (e) => { const r = e.target.dataset.r; if (!r) return; range = r; store.set('range', r); load(); };
    $('#runall').onclick = async (e) => { e.target.disabled = true; try { await api('/scrape', { method: 'POST', body: {} }); toast('Scan started — polite pace, ~4 requests per item'); } catch (er) { toast(er.message, true); } load(); };
    $('#add').onclick = () => itemDialog();
  };
  await load();
}

const feedItem = (c) => `<a class="fi" href="#/offer/${c.offerId}"><div class="ti">${esc(c.title)}</div><div class="r delta ${c.delta < 0 ? 'down' : 'up'}">${c.delta < 0 ? '▼' : '▲'} ${Math.abs(c.pct).toFixed(1)}%</div><div class="sub">${esc(c.itemName)} · ${ago(c.at)}</div><div class="r sub mono">${PLN.format(c.from)} → ${PLN.format(c.to)} zł</div></a>`;

function card(it, n) {
  const c = it.counts, now = it.now, ch = it.median_change_pct;
  return `<div class="panel hover" style="animation:rise .4s both;animation-delay:${n * 40}ms">
    <div class="card-h"><a class="t" href="#/item/${it.id}">${esc(it.name)}</a>${c.pending ? `<a class="chip pending" href="#/item/${it.id}/pending">${c.pending} pending</a>` : '<span class="chip">0 pending</span>'}</div>
    <div class="row between" style="margin-bottom:6px"><div><span class="big">${now ? money(now.median) : '—'}</span> <span class="muted" style="font-size:12px">median</span></div>
      <div class="delta ${ch == null ? 'flat' : ch < -0.05 ? 'down' : ch > 0.05 ? 'up' : 'flat'}">${ch == null ? '' : (ch > 0 ? '▲ +' : ch < 0 ? '▼ ' : '') + ch.toFixed(1) + '%'}</div></div>
    <div id="c${it.id}"></div>
    <div class="row between muted" style="font-size:12px;margin-top:8px"><span>${now ? `min <b class="mono" style="color:var(--mint)">${money(now.min)}</b> · ${now.count} live` : `${c.approved} approved`}</span><span>${it.running ? 'scanning…' : it.last_run?.status === 'blocked' ? '<span style="color:var(--red)">blocked</span>' : ago(it.last_run_at)}</span></div>
  </div>`;
}

/* ---------- item page ---------- */
async function viewItem(id, tab) {
  tab = tab || store.get('tab', 'pending');
  app.innerHTML = '<div class="skeleton" style="height:420px"></div>';
  let showLines = store.get('lines', '1') === '1', showAvg = true, showMin = true;
  const load = async () => {
    const [d, offers] = await Promise.all([api(`/items/${id}?range=${range}`), api(`/items/${id}/offers?view=${tab}`)]);
    const running = await refreshShell();
    render(d, offers);
    if (running || d.running) poll = setTimeout(() => location.hash.startsWith('#/item/') && load().catch(() => {}), 3000);
  };
  const render = (d, offers) => {
    charts.forEach((c) => c.destroy()); charts = [];
    const it = d.item, c = d.counts;
    const col = COLORS[(it.id - 1) % COLORS.length];
    const pts = (k) => d.series.filter((p) => p[k] != null).map((p) => [p.t, p[k]]);
    const last = d.series.filter((p) => p.count).at(-1);
    const lr = d.runs[0];
    app.innerHTML = `<div class="stack fade">
      <div class="row between"><div><a class="muted" href="#/">← Dashboard</a><h1 style="margin-top:4px">${esc(it.name)}</h1>
        <div class="muted" style="font-size:12.5px">Search: <a href="${esc(d.searchUrl)}" target="_blank" rel="noopener">${esc(it.query)}</a>${it.require_terms ? ` · must match <span class="mono">${esc(it.require_terms)}</span>` : ''}${it.exclude_terms ? ` · exclude <span class="mono">${esc(it.exclude_terms)}</span>` : ''}</div></div>
        <div class="row"><div class="seg" id="range">${RANGES.map(([k, l]) => `<button data-r="${k}" class="${k === range ? 'on' : ''}">${l}</button>`).join('')}</div>
          <button class="btn primary" id="scan" ${d.running ? 'disabled' : ''}>⟳ ${d.running ? 'Scanning…' : 'Scan now'}</button><button class="btn" id="edit">Edit search</button></div></div>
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
      <div class="tabs" id="tabs">${[['pending', 'Pending', c.pending], ['approved', 'Approved', c.active_approved], ['rejected', 'Rejected', c.rejected], ['removed', 'Gone', c.removed]].map(([k, l, n]) => `<button data-t="${k}" class="${k === tab ? 'on' : ''}">${l}<span class="c">${n}</span></button>`).join('')}
        <div class="grow"></div>${tab === 'pending' && offers.length > 1 ? '<button class="btn sm no" id="rejall" style="align-self:center">Reject all pending</button>' : ''}</div>
      <div class="offers" id="offers">${offers.length ? offers.map((o, i) => offerCard(o, tab, i)).join('') : `<div class="empty-state" style="grid-column:1/-1">${{ pending: 'Inbox zero — nothing waiting for review. 🎯', approved: 'No approved offers yet. Approve offers from the Pending tab to feed the charts.', rejected: 'Nothing rejected.', removed: 'No offers have disappeared yet.' }[tab]}</div>`}</div>
      <div class="panel"><div class="card-h"><h2>Recent scans</h2></div><table class="t"><tr><th>When</th><th>Status</th><th class="r">Pages</th><th class="r">Found</th><th class="r">New</th><th class="r">Price Δ</th><th class="r">Gone</th></tr>${d.runs.map((r) => `<tr><td>${ago(r.started_at)}</td><td><span class="tag ${r.status === 'ok' ? 'approved' : r.status === 'running' ? 'pending' : 'gone'}">${r.status}</span></td><td class="r mono">${r.pages}</td><td class="r mono">${r.found}</td><td class="r mono">${r.new_offers}</td><td class="r mono">${r.price_changes}</td><td class="r mono">${r.removed}</td></tr>`).join('') || '<tr><td colspan=7 class="muted">Never scanned.</td></tr>'}</table></div>
    </div>`;
    const series = [];
    if (showLines) for (const l of d.lines) if (l.points.length) series.push({ key: l.id, label: l.title.slice(0, 44), color: '#9fb0d4', width: 1.1, opacity: .3, step: true, background: true, hoverable: true, points: l.points, endAt: l.removedAt ? undefined : undefined });
    if (showMin) series.push({ key: 'min', label: 'Min', color: '#7dffb2', width: 1.6, points: pts('min') });
    if (showAvg) series.push({ key: 'avg', label: 'Average', color: '#ffc46b', width: 1.6, dash: '5 4', points: pts('avg') });
    series.push({ key: 'median', label: 'Median', color: col, width: 2.6, glow: true, area: !showLines, points: pts('median') });
    const cnt = Object.fromEntries(d.series.map((p) => [p.t, p.count]));
    charts.push(lineChart($('#main'), { id: 'main', height: 340, series, yFmt: money, tMax: Date.now(), extraTip: (t) => (cnt[t] ?? '?') + ' offers', empty: 'Approve offers below to build this chart', includeBackgroundInScale: true, markers: it.baseline_at ? [{ t: Date.parse(it.baseline_at), label: 'opening snapshot' }] : [] }));
    boxPlot($('#dist'), [{ label: 'Opening snapshot', color: '#ffc46b', dist: d.distribution.opening }, { label: 'Latest scan', color: col, dist: d.distribution.now }], (v) => money(v));
    $('#range').onclick = (e) => { const r = e.target.dataset.r; if (r) { range = r; store.set('range', r); load(); } };
    $('#tmin').onchange = (e) => { showMin = e.target.checked; render(d, offers); }; $('#tavg').onchange = (e) => { showAvg = e.target.checked; render(d, offers); };
    $('#tlines').onchange = (e) => { showLines = e.target.checked; store.set('lines', showLines ? '1' : '0'); render(d, offers); };
    $('#tabs').onclick = (e) => { const t = e.target.closest('[data-t]')?.dataset.t; if (t) { store.set('tab', t); history.replaceState(null, '', `#/item/${id}/${t}`); viewRoute(); } };
    $('#scan').onclick = async () => { try { await api(`/items/${id}/scrape`, { method: 'POST', body: {} }); toast('Scan started'); } catch (er) { toast(er.message, true); } load(); };
    $('#edit').onclick = () => itemDialog(it, load);
    $('#rejall')?.addEventListener('click', async () => { if (!confirm(`Reject all ${offers.length} pending offers for ${it.name}? You can restore them from the Rejected tab.`)) return; await api(`/items/${id}/decisions`, { method: 'POST', body: { ids: offers.map((o) => o.id), status: 'rejected' } }); toast('Rejected ' + offers.length); load(); });
    $('#offers').onclick = (e) => decisionClick(e, id, load);
  };
  await load();
}

function offerCard(o, tab, i = 0, itemId) {
  const ph = o.photos[0] ? `style="background-image:url('/photos/${esc(o.photos[0])}')"` : (o.remote_photos[0] ? `style="background-image:url('${esc(o.remote_photos[0])}')"` : '');
  const delta = o.first_price && o.price != null && o.first_price !== o.price ? ((o.price - o.first_price) / o.first_price) * 100 : null;
  const btn = { pending: `<button class="btn ok" data-d="approved">✓ Approve</button><button class="btn no" data-d="rejected">✕ Reject</button>`, approved: `<button class="btn" data-d="pending">Back to pending</button><button class="btn no" data-d="rejected">✕ Reject</button>`, rejected: `<button class="btn ok" data-d="approved">✓ Approve</button><button class="btn" data-d="pending">Restore to pending</button>`, removed: `<button class="btn" data-d="pending">Back to pending</button>` };
  return `<article class="panel offer hover" style="--i:${Math.min(i, 14)}" data-oid="${o.id}">
    <a class="ph ${ph ? '' : 'none'}" href="#/offer/${o.id}" ${ph}>${o.photos.length > 1 ? `<span class="ct">${o.photos.length} 📷</span>` : ''}</a>
    <div class="b"><a class="ti" href="#/offer/${o.id}">${esc(o.title)}</a>
      <div class="row between"><span class="pr">${o.price != null ? money(o.price, o.currency) : esc(o.price_label || '—')}</span>${delta != null ? `<span class="delta ${delta < 0 ? 'down' : 'up'}">${delta < 0 ? '▼' : '▲'} ${Math.abs(delta).toFixed(1)}%</span>` : ''}</div>
      <div class="meta"><span>📍 ${esc(o.location || '—')}</span>${o.seller_type === 'business' ? '<span class="tag business">business</span>' : ''}${o.removed_at ? '<span class="tag gone">gone</span>' : ''}<span>seen ${ago(o.item_first_seen || o.first_seen)}</span></div>
      <div class="act">${btn[tab]}</div></div></article>`;
}

async function decisionClick(e, itemId, reload) {
  const b = e.target.closest('[data-d]'); if (!b) return;
  const card = b.closest('[data-oid]');
  b.disabled = true;
  try {
    await api(`/items/${itemId}/offers/${card.dataset.oid}/decision`, { method: 'POST', body: { status: b.dataset.d } });
    card.classList.add('leaving');
    setTimeout(() => reload(), 260);
    toast({ approved: 'Approved — now counts in the charts', rejected: 'Rejected — it won’t come back', pending: 'Moved back to pending' }[b.dataset.d]);
  } catch (er) { toast(er.message, true); b.disabled = false; }
}

/* ---------- inbox (all pending) ---------- */
async function viewInbox() {
  app.innerHTML = '<div class="skeleton" style="height:300px"></div>';
  const o = await api('/overview?range=7d');
  setPending(o.stats.pending); refreshShell(o);
  const lists = await Promise.all(o.items.filter((i) => i.counts.pending).map(async (it) => [it, await api(`/items/${it.id}/offers?view=pending`)]));
  app.innerHTML = `<div class="stack fade"><div><h1>Inbox</h1><div class="muted">${o.stats.pending} offers waiting. Approve to include in price stats, reject to hide for good (reversible).</div></div>
    ${lists.length ? lists.map(([it, offers]) => `<section><div class="card-h" style="margin:8px 0 12px"><h2><a href="#/item/${it.id}/pending" style="color:var(--text)">${esc(it.name)}</a> <span class="chip pending">${offers.length}</span></h2></div><div class="offers" data-item="${it.id}">${offers.map((x, i) => offerCard(x, 'pending', i)).join('')}</div></section>`).join('') : '<div class="empty-state">Inbox zero — nothing waiting for review. 🎯</div>'}</div>`;
  app.querySelectorAll('.offers[data-item]').forEach((g) => g.onclick = (e) => decisionClick(e, g.dataset.item, viewInbox));
}

/* ---------- offer page ---------- */
async function viewOffer(id) {
  app.innerHTML = '<div class="skeleton" style="height:420px"></div>';
  let d; try { d = await api('/offers/' + id); } catch { app.innerHTML = '<div class="empty-state">Offer not found. <a href="#/">Back</a></div>'; return; }
  refreshShell();
  const o = d.offer; const photos = o.photos.length ? o.photos.map((p) => '/photos/' + p) : o.remote_photos;
  let cur = 0;
  const priced = d.history.filter((h) => h.price != null);
  const first = priced[0], lastH = priced.at(-1);
  const gone = d.links.every((l) => l.removed_at);
  app.innerHTML = `<div class="stack fade"><div><a class="muted" href="javascript:history.back()">← Back</a>
    <div class="row between" style="margin-top:4px"><h1 style="max-width:820px">${esc(o.title)}</h1><a class="btn primary" href="${esc(o.url)}" target="_blank" rel="noopener">Open on OLX ↗</a></div></div>
    <div class="offer-grid"><div class="gallery panel">
      ${photos.length ? `<div class="main" id="gm"><button class="nav l" aria-label="Previous photo">‹</button><button class="nav r" aria-label="Next photo">›</button></div><div class="thumbs" id="gt">${photos.map((p, i) => `<button data-i="${i}" style="background-image:url('${esc(p)}')" aria-label="Photo ${i + 1}"></button>`).join('')}</div>` : '<div class="empty-state">No photos</div>'}
    </div>
    <div class="stack">
      <div class="panel"><div class="row between"><div class="big" style="font-size:32px">${o.price != null ? money(o.price, o.currency) : esc(o.price_label || '—')}</div>${gone ? '<span class="tag gone">gone from OLX</span>' : '<span class="tag approved">live</span>'}</div>
        ${first && lastH && first.price !== lastH.price ? `<div class="delta ${lastH.price < first.price ? 'down' : 'up'}" style="margin-top:2px">${lastH.price < first.price ? '▼' : '▲'} ${(((lastH.price - first.price) / first.price) * 100).toFixed(1)}% since first seen (${money(first.price)})</div>` : '<div class="muted" style="font-size:12px">Price unchanged since first seen</div>'}
        <dl class="facts" style="margin-top:14px"><dt>Location</dt><dd>${esc(o.location || '—')}</dd><dt>Seller</dt><dd>${esc(o.seller_name || '—')} ${o.seller_type ? `<span class="tag ${o.seller_type}">${o.seller_type}</span>` : ''}</dd>
        ${Object.entries(o.params).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}
        <dt>Listed on OLX</dt><dd>${o.olx_created_at ? dt.format(Date.parse(o.olx_created_at)) : '—'}</dd><dt>First seen</dt><dd>${dt.format(Date.parse(o.first_seen))}</dd><dt>Last seen</dt><dd>${dt.format(Date.parse(o.last_seen))}</dd><dt>OLX id</dt><dd class="mono">${esc(o.id)}</dd></dl></div>
      <div class="panel"><div class="card-h"><h2>Tracked as</h2></div>${d.links.map((l) => `<div class="row between" style="padding:6px 0" data-oid="${o.id}"><div><a href="#/item/${l.item_id}">${esc(l.item_name)}</a> <span class="tag ${l.status}">${l.status}</span>${l.removed_at ? ' <span class="tag gone">gone</span>' : ''}</div><div class="row" data-item="${l.item_id}" style="gap:6px">${l.status !== 'approved' ? '<button class="btn ok sm" data-d="approved">✓ Approve</button>' : ''}${l.status !== 'rejected' ? '<button class="btn no sm" data-d="rejected">✕ Reject</button>' : ''}${l.status !== 'pending' ? '<button class="btn sm" data-d="pending">Reset</button>' : ''}</div></div>`).join('')}</div>
    </div></div>
    <div class="panel"><div class="card-h"><h2>Price history</h2><span class="muted" style="font-size:12px">${d.history.length} observations</span></div><div id="ph"></div></div>
    <div class="grid2"><div class="panel"><div class="card-h"><h2>Description</h2></div><div class="desc">${esc(o.description) || '<span class="muted">No description.</span>'}</div></div>
      <div class="panel"><div class="card-h"><h2>Observations</h2></div><div style="max-height:360px;overflow:auto"><table class="t"><tr><th>When</th><th class="r">Price</th><th class="r">Δ</th></tr>${[...d.history].reverse().map((h, i, arr) => { const prev = arr[i + 1]; const dl = prev && prev.price != null && h.price != null ? h.price - prev.price : 0; return `<tr><td>${dt.format(Date.parse(h.t))}${d.baselines.includes(h.t) ? ' <span class="tag gone" title="First scan of a tracked item: history starts here">opening snapshot</span>' : ''}</td><td class="r mono">${h.price != null ? money(h.price, h.currency) : '—'}</td><td class="r mono delta ${dl < 0 ? 'down' : dl > 0 ? 'up' : 'flat'}">${dl ? (dl > 0 ? '+' : '') + PLN.format(dl) : '·'}</td></tr>`; }).join('')}</table></div></div></div></div>`;
  const setPhoto = (i) => { cur = (i + photos.length) % photos.length; const gm = $('#gm'); if (!gm) return; gm.style.backgroundImage = `url('${photos[cur]}')`; $('#gt').querySelectorAll('button').forEach((b, k) => b.classList.toggle('on', k === cur)); };
  if (photos.length) { setPhoto(0); $('#gt').onclick = (e) => { const i = e.target.closest('[data-i]')?.dataset.i; if (i != null) setPhoto(+i); }; $('#gm .l').onclick = () => setPhoto(cur - 1); $('#gm .r').onclick = () => setPhoto(cur + 1); }
  const pts = priced.map((h) => [Date.parse(h.t), h.price]);
  charts.push(lineChart($('#ph'), { id: 'ph', height: 260, yFmt: (v) => money(v), tMax: gone ? undefined : Date.now(), markers: d.baselines.map((b) => ({ t: Date.parse(b), label: 'opening snapshot' })), series: [{ key: 'p', label: 'Price', color: '#5ee0ff', width: 2.4, step: true, glow: true, area: true, dots: pts.length < 40, points: pts, endAt: gone ? undefined : Date.now() }], empty: 'No priced observations' }));
  app.querySelectorAll('[data-item]').forEach((g) => g.onclick = (e) => { const b = e.target.closest('[data-d]'); if (!b) return; api(`/items/${g.dataset.item}/offers/${id}/decision`, { method: 'POST', body: { status: b.dataset.d } }).then(() => { toast('Updated'); viewOffer(id); }).catch((er) => toast(er.message, true)); });
}

/* ---------- item dialog ---------- */
function itemDialog(it, done) {
  const dlg = $('#dlg'); const v = (k) => esc(it?.[k] ?? '');
  dlg.innerHTML = `<form method="dialog" class="stack" id="fm"><div class="row between"><h2 style="font-size:18px">${it ? 'Edit search' : 'Track a new item'}</h2><button class="btn sm" value="x" formnovalidate>✕</button></div>
  <div class="form">
    <label class="f full"><span>Name</span><input name="name" required value="${v('name')}" placeholder="e.g. Honda XR600R"></label>
    <label class="f full"><span>OLX search query</span><input name="query" value="${v('query')}" placeholder="honda xr600r"><small>Searched on olx.pl sorted by newest.</small></label>
    <label class="f full"><span>Must contain (optional)</span><input name="require_terms" value="${v('require_terms')}" placeholder="xr600"><small>OLX search is fuzzy. Offers whose title/description lack these never reach your inbox. Comma = AND, | = OR. Ignores spaces, dashes, case.</small></label>
    <label class="f full"><span>Title must NOT contain (optional)</span><input name="exclude_terms" value="${v('exclude_terms')}" placeholder="helixlt|helixrack"></label>
    <label class="f"><span>Category path (optional)</span><input name="category_path" value="${v('category_path')}" placeholder="motoryzacja/motocykle-skutery"></label>
    <label class="f"><span>Max result pages (×40)</span><input name="max_pages" type="number" min="1" max="10" value="${it?.max_pages ?? 4}"></label>
    <label class="f"><span>Min price zł</span><input name="price_min" type="number" min="0" value="${v('price_min')}"></label>
    <label class="f"><span>Max price zł</span><input name="price_max" type="number" min="0" value="${v('price_max')}"></label>
    <label class="f full"><span>…or paste a full OLX search URL (overrides query & category)</span><input name="search_url" value="${v('search_url')}" placeholder="https://www.olx.pl/motoryzacja/motocykle-skutery/q-dominator/"></label>
    <label class="f full"><span>Extra URL params (optional)</span><input name="extra_params" value="${v('extra_params')}" placeholder="search[filter_enum_state][0]=used"></label>
    <label class="f"><span><input type="checkbox" name="enabled" ${it?.enabled === 0 ? '' : 'checked'}> Scan automatically</span></label>
    <label class="f"><span><input type="checkbox" name="muted" ${it?.muted ? 'checked' : ''}> Mute new-offer email alerts for this item</span></label>
  </div>
  <div class="row between"><div>${it ? '<button class="btn no sm" id="del" type="button">Delete item</button>' : ''}</div><div class="row"><button class="btn" value="x" formnovalidate>Cancel</button><button class="btn primary" id="save" type="button">${it ? 'Save' : 'Add & scan'}</button></div></div></form>`;
  dlg.showModal();
  $('#save').onclick = async () => {
    const f = new FormData($('#fm')); const body = Object.fromEntries(f); body.enabled = f.get('enabled') ? 1 : 0; body.muted = f.get('muted') ? 1 : 0;
    if (!body.name?.trim()) return toast('Name required', true);
    try {
      if (it) { await api('/items/' + it.id, { method: 'PATCH', body }); dlg.close(); toast('Saved — applies from next scan'); done?.(); }
      else { const r = await api('/items', { method: 'POST', body }); dlg.close(); await api(`/items/${r.id}/scrape`, { method: 'POST', body: {} }).catch(() => {}); location.hash = `#/item/${r.id}/pending`; }
    } catch (e) { toast(e.message, true); }
  };
  $('#del')?.addEventListener('click', async () => { if (!confirm(`Delete "${it.name}" and its offer links? Price history of its offers is removed with them.`)) return; await fetch('/api/items/' + it.id, { method: 'DELETE' }); dlg.close(); location.hash = '#/'; });
}

/* ---------- router ---------- */
async function viewRoute() {
  cleanup();
  const h = location.hash.replace(/^#\/?/, '');
  const [a, b, c] = h.split('/');
  document.querySelectorAll('[data-nav]').forEach((n) => n.classList.toggle('on', n.dataset.nav === (a === 'inbox' ? 'inbox' : a === '' || a === 'item' ? 'dash' : '')));
  try {
    if (a === 'item' && b) await viewItem(+b, c);
    else if (a === 'offer' && b) await viewOffer(b);
    else if (a === 'inbox') await viewInbox();
    else await viewDashboard();
  } catch (e) { app.innerHTML = `<div class="empty-state">Something went wrong: ${esc(e.message)}</div>`; }
  if (!location.hash.includes('/pending') || true) window.scrollTo({ top: 0 });
}
addEventListener('hashchange', viewRoute);
viewRoute();
api('/status').then(() => api('/overview?range=24h')).then((o) => setPending(o.stats.pending)).catch(() => {});
