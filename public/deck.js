// Swipe review deck: one offer card at a time (current + next 2 in the DOM), photo carousel inside the card, optimistic decisions.
import { normalizeSort, DEFAULT_SORT, sortShort } from './sorts.js';
import { createArbiter, stamp, photoWindow, prefetchIndex, clampIndex, DEFAULTS } from './gesture.js';
import { photoSrc, photoCount } from './photos.js';
import { cartIcon } from './icons.js';

export async function viewDeck(ctx, which) {
  const { app, api, esc, money, toast, queue, openMoveSheet, openSheet, closeSheet, ctxHtml, setCtx, setPending, getPending, onLeave, onReconnect, store, ago, refreshBadge, sorts, openSortSheet } = ctx;
  const itemId = +which;
  const cfg = { ...DEFAULTS, ...(() => { try { return JSON.parse(localStorage.getItem('olxw.deckcfg') || '{}'); } catch { return {}; } })() };
  const sortScope = `item.${which}.pending`;   // same scope as the item's Pending tab: one choice, always in sync
  let sort = normalizeSort(sorts.get(sortScope) ?? 'new', { yearCap: true, itemOnly: true });
  const BACKOFF = [1500, 4000, 10000, 30000];   // same shape as the decision queue's: a blip stays quiet, a real outage does not hammer the Mac with requests + toasts
  const st = { offers: [], seen: new Set(), idx: 0, total: 0, loading: false, exhausted: false, median: null, name: '', yearCap: false, hist: [], sess: { approved: 0, rejected: 0, moved: 0 }, rejTitles: [], apprTitles: [], fails: 0, backoffUntil: 0 };
  try { const r = JSON.parse(sessionStorage.getItem('olxw.decksess') || 'null'); if (r && r.itemId === itemId && Date.now() - r.at < 30 * 60e3) { Object.assign(st.sess, r.sess); st.rejTitles = r.rej || []; st.apprTitles = r.appr || []; } sessionStorage.removeItem('olxw.decksess'); } catch { /* optional */ }   // coming back from "Tune this item": the session counters and titles continue
  let top = null, preload = null, alive = true, viewer = null, retryTimer = null;
  document.body.classList.add('deck-open');
  onLeave(() => { alive = false; document.body.classList.remove('deck-open'); document.removeEventListener('keydown', onKey); clearTimeout(retryTimer); preload && (preload.src = ''); viewer?.close(); });
  onLeave(onReconnect(() => { if (st.fails && !st.loading) { st.backoffUntil = 0; clearTimeout(retryTimer); load().then(render); } }));   // a Tailscale blip clears itself instead of waiting out the backoff

  async function load(reset = false) {
    if (st.loading) return; st.loading = true;
    try {
      if (reset) { st.offers = []; st.seen = new Set(); st.idx = 0; st.exhausted = false; st.fails = 0; st.backoffUntil = 0; }
      const limit = Math.min(500, st.seen.size + (reset ? 40 : 40));
      const d = await api(`/items/${itemId}/deck?sort=${sort}&limit=${limit}`, { fresh: reset });
      st.name = d.item?.name ?? st.name; st.median = d.median; st.yearCap = !!d.item?.year_cap; st.total = d.total;
      const mine = new Set(queue.list().filter((e) => e.kind == null && e.status !== 'pending').map((e) => `${e.itemId}:${e.oid}`));   // only decisions push a card out of the deck — a queued shortlist toggle must not
      const bulkIds = new Set(queue.list().filter((e) => e.kind === 'bulk' && e.status !== 'pending').flatMap((e) => e.ids.map((x) => `${e.itemId}:${x}`)));
      let added = 0;
      for (const o of d.offers) { const k = `${o.item_id ?? itemId}:${o.id}`; if (st.seen.has(k) || mine.has(k) || bulkIds.has(k)) continue; st.seen.add(k); st.offers.push(o); added++; }
      if (!added || d.offers.length >= d.total) st.exhausted = true;
      st.fails = 0; st.backoffUntil = 0;
    } catch (e) {
      st.fails++; st.backoffUntil = Date.now() + BACKOFF[Math.min(st.fails - 1, BACKOFF.length - 1)];
      if (st.fails === 1) toast(e.offline ? 'Can’t reach your Mac — decisions you make are queued' : e.message, true);   // repeated automatic retries must not spam a toast every time
    }
    st.loading = false;
  }
  const left = () => Math.max(0, st.offers.length - st.idx + (st.exhausted ? 0 : Math.max(0, st.total - st.offers.length)));
  const cur = () => st.offers[st.idx];

  /* ---------- card ---------- */
  function cardHtml(o, depth) {
    const n = photoCount(o), pct = o.price != null && st.median ? ((o.price - st.median) / st.median) * 100 : null;
    const yr = o.year ? `<span class="tag yr">${o.year}</span>` : (o.year_cap || st.yearCap ? '<span class="tag yr unk">year ?</span>' : '');
    const first = o.first_seen ? ago(o.first_seen) : '';
    return `<article class="dcard d${depth}" data-oid="${esc(o.id)}">
      <div class="dph" data-region="photo"><div class="dtrack"></div>${n > 1 ? `<span class="dcount">1 / ${n}</span><div class="ddots">${Array.from({ length: Math.min(n, 12) }, (_, i) => `<i class="${i === 0 ? 'on' : ''}"></i>`).join('')}</div>` : ''}${n ? '' : '<div class="dnoimg">no photo</div>'}${o.moved_from ? '<span class="tag moved dchip">moved</span>' : ''}</div>
      <div class="din" data-region="info">
        <div class="dtitle">${esc(o.title)}</div>
        <div class="dprice"><b>${o.price != null ? money(o.price, o.currency) : esc(o.price_label || '—')}</b>${pct != null ? `<span class="delta ${pct < 0 ? 'down' : pct > 0 ? 'up' : 'flat'}">${pct > 0 ? '+' : ''}${pct.toFixed(0)}% vs median</span>` : ''}</div>
        <div class="dmeta">${yr}<span>📍 ${esc(o.location || '—')}</span>${o.seller_type === 'business' ? '<span class="tag business">business</span>' : o.seller_type === 'private' ? '<span class="muted">private</span>' : ''}${o.moved_from ? `<button type="button" class="tag moved" data-unmove title="Moved here from ${esc(o.moved_from_name || 'another item')}">moved${o.moved_from_name ? ' from ' + esc(o.moved_from_name.length > 22 ? o.moved_from_name.slice(0, 21) + '…' : o.moved_from_name) : ''} ↩</button>` : ''}<span class="muted">${first ? 'seen ' + first : ''}</span>${which === 'all' && o.item_name ? `<span class="tag pending">${esc(o.item_name)}</span>` : ''}</div>
        <div class="ddesc">${esc(o.desc || '')}</div>
      </div>
      <div class="dstamp ok">APPROVE</div><div class="dstamp no">REJECT</div><div class="dstamp mv">MOVE</div></article>`;
  }

  /* carousel: 3 slides max (prev/current/next) */
  function mountCarousel(card, o) {
    const n = photoCount(o), track = card.querySelector('.dtrack'); let i = 0; const slides = new Map();
    const dots = [...card.querySelectorAll('.ddots i')], count = card.querySelector('.dcount');
    function ensure(k) {
      if (slides.has(k)) return slides.get(k);
      const img = document.createElement('img'); img.className = 'dimg'; img.draggable = false; img.alt = ''; img.decoding = 'async'; const s = photoSrc(o, k); let stage = 0;
      img.onerror = () => { if (stage === 0 && s.remote) { stage = 1; img.src = s.remote; } else { img.removeAttribute('src'); img.classList.add('broken'); } };
      img.src = s.thumb; img.dataset.k = k; slides.set(k, img); track.append(img); return img;
    }
    function upgrade(k) { const s = photoSrc(o, k), img = slides.get(k); if (!img || img.dataset.up) return; img.dataset.up = '1'; const big = new Image(); big.decoding = 'async'; big.onload = () => { if (slides.get(k) === img && alive) img.src = s.medium; }; big.src = s.medium; }
    function layout(dx = 0, animate = false) {
      const win = photoWindow(i, n);
      for (const [k, img] of [...slides]) if (!win.includes(k)) { img.removeAttribute('src'); img.remove(); slides.delete(k); }   // free decode memory
      for (const k of win) ensure(k);
      for (const [k, img] of slides) { img.style.transition = animate ? 'transform .22s cubic-bezier(.2,.8,.2,1)' : 'none'; img.style.transform = `translate3d(calc(${(k - i) * 100}% + ${dx}px),0,0)`; }
      dots.forEach((d, j) => d.classList.toggle('on', j === (n > 12 ? Math.round((i / (n - 1)) * 11) : i))); if (count) count.textContent = `${i + 1} / ${n}`;
    }
    layout();
    let t; const settle = () => { clearTimeout(t); t = setTimeout(() => { if (!alive) return; upgrade(i); const p = prefetchIndex(i, n, 1); if (p != null) ensure(p); layout(0, false); }, 160); };
    settle();
    return {
      get index() { return i; }, count: n,
      drag: (dx) => layout(dx), snap: () => layout(0, true),
      go(d) { const ni = clampIndex(i + d, n); if (ni === i) { layout(0, true); return false; } i = ni; layout(0, true); settle(); return true; },
      set(k) { i = clampIndex(k, n); layout(0, false); settle(); },
    };
  }

  /* ---------- stack rendering ---------- */
  function render() {
    if (!alive) return;
    const stage = app.querySelector('.dstage'); if (!stage) return;
    preload && (preload.src = ''); preload = null; top?.destroy?.(); top = null;
    const o0 = cur();
    if (!o0) {
      if (st.exhausted) { endState(stage); updateBar(); return; }
      if (st.loading) { stage.innerHTML = '<div class="dempty muted">Loading…</div>'; updateBar(); return; }
      const wait = st.backoffUntil - Date.now();
      if (wait > 0) { stage.innerHTML = '<div class="dempty muted">Waiting for connection…</div>'; clearTimeout(retryTimer); retryTimer = setTimeout(() => alive && render(), Math.min(wait, 5000)); }
      else { load().then(render); stage.innerHTML = '<div class="dempty muted">Loading…</div>'; }
      updateBar(); return;
    }
    const cards = [o0, st.offers[st.idx + 1], st.offers[st.idx + 2]].filter(Boolean);
    stage.innerHTML = cards.map((o, d) => cardHtml(o, d)).reverse().join('');
    const el = stage.querySelector('.dcard.d0'); const car = mountCarousel(el, o0);
    top = { el, car, o: o0, destroy() { /* images are removed with the element */ } };
    // next card: only its first photo is fetched ahead (thumb), never more
    const nxt = st.offers[st.idx + 1]; if (nxt && photoCount(nxt)) { preload = new Image(); preload.src = photoSrc(nxt, 0).thumb; const nel = stage.querySelector('.dcard.d1 .dtrack'); if (nel) { const im = document.createElement('img'); im.className = 'dimg'; im.draggable = false; im.alt = ''; im.src = photoSrc(nxt, 0).thumb; im.style.transform = 'none'; nel.append(im); } }
    updateBar();
    if (st.offers.length - st.idx < 8 && !st.exhausted && !st.loading && Date.now() >= st.backoffUntil) load();
  }
  function updateBar() {
    const n = left(); setCtx(st.name || 'Deck', 'Pending', `${n} left`);
    const done = st.sess.approved + st.sess.rejected + st.sess.moved, pctDone = done + n ? (done / (done + n)) * 100 : 100;
    const bar = app.querySelector('.dprog i'); if (bar) bar.style.width = pctDone + '%';
    const u = app.querySelector('[data-act=undo]'); if (u) { u.disabled = !st.hist.length; u.dataset.n = st.hist.length || ''; }
    for (const b of app.querySelectorAll('[data-act=approve],[data-act=reject],[data-act=move]')) b.disabled = !cur();
    const cb = app.querySelector('[data-act=shortlist]');
    if (cb) { const o = cur(), on = !!o?.shortlisted; cb.disabled = !o; cb.classList.toggle('on', on); cb.setAttribute('aria-label', on ? 'Remove from shopping list' : 'Add to shopping list'); cb.innerHTML = cartIcon(on); }
  }
  async function endState(stage) {
    const s = st.sess; let next = null;
    try { const inbox = await api('/inbox', { fresh: true }); next = inbox.categories.find((c) => c.id !== itemId); } catch { /* offline: no suggestion */ }
    stage.innerHTML = `<div class="dend"><div class="big-emoji">🎯</div><h2>Nothing left in ${esc(st.name || 'this category')}</h2><p class="muted">This session: <b style="color:var(--mint)">${s.approved} approved</b> · <b style="color:var(--red)">${s.rejected} rejected</b>${s.moved ? ` · ${s.moved} moved` : ''}</p>
      ${next ? `<a class="btn primary" href="#/inbox/deck/${next.id}">Next: ${esc(next.name)} (${next.pending}) →</a>` : ''}<button type="button" class="btn" data-tune style="margin-top:8px">⚙ Tune this item — exclusions &amp; category</button><a class="btn" href="#/inbox" style="margin-top:8px">Back to categories</a></div>`;
  }

  /* ---------- decisions ---------- */
  function fly(dir, then) {
    const el = top?.el; if (!el) return then();
    el.style.willChange = 'transform'; el.style.transition = 'transform .22s ease-in, opacity .22s'; el.style.transform = dir === 'up' ? 'translate3d(0,-120%,0) scale(.96)' : `translate3d(${dir * 130}%,0,0) rotate(${dir * 18}deg)`; el.style.opacity = '.2';
    setTimeout(then, 190);
  }
  function decide(status) {
    const o = cur(); if (!o) return; const iid = o.item_id ?? itemId;
    queue.enqueue({ itemId: iid, oid: o.id, status }); st.hist.push({ o, iid, status }); if (st.hist.length > 10) st.hist.shift();
    st.sess[status]++; (status === 'rejected' ? st.rejTitles : st.apprTitles).push(o.title); if (st.rejTitles.length > 30) st.rejTitles.shift(); if (st.apprTitles.length > 30) st.apprTitles.shift(); st.idx++; st.total = Math.max(0, st.total - 1); setPending(Math.max(0, getPending() - 1)); render();
  }
  /** Toggle "shopping list" for the card on screen — orthogonal to the swipe decision: never approves, rejects, or advances the deck.
   *  Posted through the same write queue as every other change here, so it survives a dropped connection and is retried in order. */
  function toggleCart() {
    const o = cur(); if (!o) return; const iid = o.item_id ?? itemId, on = !o.shortlisted;
    o.shortlisted = on;
    queue.enqueue({ kind: 'shortlist', itemId: iid, oid: o.id, on });
    updateBar();
    toast(on ? 'Added to shopping list' : 'Removed from shopping list');
  }
  /** "Tune this item": open the existing Edit-search form on Filters (Exclude focused) with this session's rejects as suggestions; saving returns to this deck. */
  function tune(focus = 'exclude') {
    try { sessionStorage.setItem('olxw.tune', JSON.stringify({ itemId, back: location.hash, focus, rejected: st.rejTitles, approved: st.apprTitles, at: Date.now() })); sessionStorage.setItem('olxw.decksess', JSON.stringify({ itemId, sess: st.sess, rej: st.rejTitles, appr: st.apprTitles, at: Date.now() })); } catch { /* optional */ }
    location.hash = `#/item/${itemId}/edit`;
  }
  const act = (status) => { if (!cur() || top?.busy) return; top.busy = true; fly(status === 'approved' ? 1 : -1, () => decide(status)); };
  function undo() {
    const h = st.hist.pop(); if (!h) return;
    if (h.batch) { queue.enqueue({ kind: 'bulk', itemId: h.iid, ids: h.batch, status: 'pending' }); st.sess.rejected -= h.batch.length; setPending(getPending() + h.batch.length); toast(`Restored ${h.batch.length} offers`); load(true).then(render); return; }
    if (h.moveId) { api(`/moves/${h.moveId}/undo`, { method: 'POST', body: {} }).then(() => { st.sess.moved--; st.idx = Math.max(0, st.idx - 1); st.total++; setPending(getPending() + 1); render(); }).catch((e) => { toast(e.message, true); st.hist.push(h); }); return; }
    queue.enqueue({ itemId: h.iid, oid: h.o.id, status: 'pending' }); { const arr = h.status === 'rejected' ? st.rejTitles : st.apprTitles; const k = arr.lastIndexOf(h.o.title); if (k >= 0) arr.splice(k, 1); } st.sess[h.status]--; st.idx = Math.max(0, st.idx - 1); st.total++; setPending(getPending() + 1); render();
  }
  function startMove(back = false) {
    const o = cur(); if (!o) return; let moved = false;
    openMoveSheet({ itemId: o.item_id ?? itemId, itemName: o.item_name ?? st.name, offer: { id: o.id, title: o.title, status: 'pending' }, origin: back && o.moved_from ? { id: o.moved_from, name: o.moved_from_name } : null,
      onDone: (r) => { if (r?.undone) return; moved = true; st.hist.push({ o, iid: o.item_id ?? itemId, moveId: r.move_id }); if (st.hist.length > 10) st.hist.shift(); st.sess.moved++; st.idx++; st.total = Math.max(0, st.total - 1); setPending(Math.max(0, getPending() - 1)); render(); },
      onCancel: () => { if (!moved && top?.el) { top.el.style.transition = 'transform .25s cubic-bezier(.2,.8,.2,1), opacity .2s'; top.el.style.transform = ''; top.el.style.opacity = ''; top.busy = false; } } });
  }

  /* ---------- gestures ---------- */
  const arb = createArbiter(cfg, innerWidth);
  let drag = null;
  app.addEventListener('pointerdown', (e) => {
    if (!top || !top.el.contains(e.target) || e.button > 0 || document.getElementById('sheet') || viewer || e.target.closest('[data-unmove]')) return;   // (the moved chip is a button: no gesture, no pointer capture)
    const region = e.target.closest('[data-region]')?.dataset.region; if (!region) return;
    let third = 'center'; if (region === 'photo') { const r = top.el.querySelector('.dph').getBoundingClientRect(), f = (e.clientX - r.left) / r.width; third = f < 1 / 3 ? 'left' : f > 2 / 3 ? 'right' : 'center'; }
    if (!arb.start({ region, third, x: e.clientX, y: e.clientY, t: e.timeStamp })) return;
    drag = { id: e.pointerId, mode: 'undecided' }; try { top.el.setPointerCapture(e.pointerId); } catch {}
  });
  app.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id || !top) return;
    const r = arb.move({ x: e.clientX, y: e.clientY, t: e.timeStamp }); const el = top.el;
    if (r.mode !== drag.mode) { drag.mode = r.mode; if (r.mode === 'card' || r.mode === 'up') { el.style.willChange = 'transform'; el.style.transition = 'none'; } }
    if (r.mode === 'photo') top.car.drag(r.dx);
    else if (r.mode === 'card') { el.style.transform = `translate3d(${r.dx}px,${r.dy * 0.15}px,0) rotate(${r.dx * 0.06}deg)`; const s = stamp(r.dx, cfg); el.querySelector('.dstamp.ok').style.opacity = r.dx > 0 ? s : 0; el.querySelector('.dstamp.no').style.opacity = r.dx < 0 ? s : 0; el.querySelector('.dstamp.mv').style.opacity = 0; }
    else if (r.mode === 'up') { el.style.transform = `translate3d(0,${Math.min(0, r.dy)}px,0)`; el.querySelector('.dstamp.mv').style.opacity = Math.min(1, Math.abs(r.dy) / (cfg.upDist * 0.85)); }
  });
  const finish = (e, cancelled) => {
    if (!drag || e.pointerId !== drag.id) return; drag = null; const el = top?.el;
    const res = cancelled ? { action: 'spring' } : arb.end({ x: e.clientX, y: e.clientY, t: e.timeStamp }); if (cancelled) arb.cancel();
    if (!el) return;
    const reset = () => { el.style.transition = 'transform .28s cubic-bezier(.2,.8,.2,1)'; el.style.transform = ''; el.style.willChange = ''; el.querySelectorAll('.dstamp').forEach((s) => (s.style.opacity = 0)); };
    switch (res.action) {
      case 'approve': act('approved'); break; case 'reject': act('rejected'); break;
      case 'move': reset(); startMove(); break;
      case 'photo-next': if (!top.car.go(1)) top.car.snap(); break; case 'photo-prev': if (!top.car.go(-1)) top.car.snap(); break; case 'photo-snap': top.car.snap(); break;
      case 'open-viewer': openViewer(top.o, top.car.index); break; case 'open-details': openDetails(top.o); break;
      default: reset(); top.car.snap();
    }
  };
  app.addEventListener('pointerup', (e) => finish(e, false)); app.addEventListener('pointercancel', (e) => finish(e, true));

  function onKey(e) {
    if (!alive || document.getElementById('sheet') || viewer || /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) return;
    if (e.key === 'ArrowRight') { e.preventDefault(); act('approved'); } else if (e.key === 'ArrowLeft') { e.preventDefault(); act('rejected'); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); startMove(); } else if (e.key === 'Backspace' || e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); top?.car.go(1); } else if (e.key === ',') top?.car.go(-1); else if (e.key === '.') top?.car.go(1);
  }
  document.addEventListener('keydown', onKey);

  /* ---------- details sheet + fullscreen viewer ---------- */
  async function openDetails(o) {
    const sh = openSheet(`${esc(o.title)}`, '<div class="skeleton" style="height:120px"></div>');
    let d; try { d = await api('/offers/' + o.id); } catch (e) { closeSheet(); return toast(e.message, true); }
    sh.querySelector('.sheet-b').innerHTML = `<div class="dprice" style="margin-bottom:8px"><b>${o.price != null ? money(o.price, o.currency) : '—'}</b><span class="muted">${o.location ? '📍 ' + esc(o.location) : ''}</span></div><div class="desc" style="max-height:46vh">${esc(d.offer.description) || '<span class="muted">No description.</span>'}</div>
      <div class="row" style="margin-top:12px"><a class="btn primary" href="${esc(o.url || d.offer.url)}" target="_blank" rel="noopener">Open on OLX ↗</a><a class="btn" href="#/offer/${esc(o.id)}">Full page</a></div>`;
  }
  function openViewer(o, start) {
    const n = photoCount(o); if (!n) return openDetails(o);
    const v = document.createElement('div'); v.id = 'viewer'; v.innerHTML = '<div class="vtop"><span class="vcount"></span><a class="btn sm vorig" target="_blank" rel="noopener">Original ↗</a><button class="btn sm" data-x aria-label="Close">✕</button></div><div class="vstage"></div>';
    document.body.append(v); let i = start, scale = 1, tx = 0, ty = 0; const stage = v.querySelector('.vstage'); const imgs = new Map();
    const apply = () => { for (const [k, im] of imgs) im.style.transform = k === i ? `translate3d(${tx}px,${ty}px,0) scale(${scale})` : `translate3d(${(k - i) * 100}%,0,0)`; v.querySelector('.vcount').textContent = `${i + 1} / ${n}`; v.querySelector('.vorig').href = photoSrc(o, i).full || '#'; };
    const show = () => { const win = photoWindow(i, n); for (const [k, im] of [...imgs]) if (!win.includes(k)) { im.removeAttribute('src'); im.remove(); imgs.delete(k); } for (const k of win) if (!imgs.has(k)) { const im = document.createElement('img'); im.draggable = false; im.alt = ''; const s = photoSrc(o, k); im.src = k === i ? s.medium : s.thumb; im.onerror = () => { if (s.remote && im.src !== s.remote) im.src = s.remote; }; im.dataset.k = k; imgs.set(k, im); stage.append(im); } scale = 1; tx = ty = 0; apply(); const cs = imgs.get(i); if (cs && !cs.src.includes('.m.')) cs.src = photoSrc(o, i).medium; };
    show();
    let pts = new Map(), startDist = 0, startScale = 1, last = 0, g = null;
    stage.addEventListener('pointerdown', (e) => { pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); stage.setPointerCapture(e.pointerId); g = { x0: e.clientX, y0: e.clientY, tx0: tx, ty0: ty, dx: 0, moved: false, t0: e.timeStamp }; if (pts.size === 2) { const [a, b] = [...pts.values()]; startDist = Math.hypot(a.x - b.x, a.y - b.y); startScale = scale; } });
    stage.addEventListener('pointermove', (e) => {
      if (!pts.has(e.pointerId)) return; pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size === 2) { const [a, b] = [...pts.values()]; scale = Math.max(1, Math.min(5, startScale * Math.hypot(a.x - b.x, a.y - b.y) / startDist)); apply(); return; }
      if (!g) return; const dx = e.clientX - g.x0, dy = e.clientY - g.y0; if (Math.hypot(dx, dy) > 8) g.moved = true;
      if (scale > 1) { tx = g.tx0 + dx; ty = g.ty0 + dy; apply(); } else { g.dx = dx; for (const [k, im] of imgs) { im.style.transition = 'none'; im.style.transform = `translate3d(calc(${(k - i) * 100}% + ${dx}px),0,0)`; } }
    });
    const up = (e) => { pts.delete(e.pointerId); if (pts.size || !g) return; const gg = g; g = null; for (const im of imgs.values()) im.style.transition = 'transform .22s';
      if (!gg.moved) { const now = e.timeStamp; if (now - last < 320) { scale = scale > 1 ? 1 : 2.5; tx = ty = 0; apply(); } last = now; return; }
      if (scale === 1) { const d = clampIndex(i + (gg.dx <= -50 ? 1 : gg.dx >= 50 ? -1 : 0), n); if (d !== i) { i = d; show(); } else apply(); } else apply(); };
    stage.addEventListener('pointerup', up); stage.addEventListener('pointercancel', up);
    const kd = (e) => { if (e.key === 'Escape') close(); else if (e.key === 'ArrowRight') { i = clampIndex(i + 1, n); show(); } else if (e.key === 'ArrowLeft') { i = clampIndex(i - 1, n); show(); } };
    const close = () => { document.removeEventListener('keydown', kd); v.remove(); viewer = null; };
    v.querySelector('[data-x]').onclick = close; document.addEventListener('keydown', kd); viewer = { close };
  }

  /* ---------- bulk shortcuts + sort ---------- */
  function openTools() {
    const sh = openSheet(`${esc(st.name)}<small>Sort and quick filters</small>`, '');
    sh.querySelector('.sheet-b').innerHTML = `${itemId ? '<button type="button" class="btn" data-tunego>⚙ Edit search — exclusions &amp; category…</button>' : ''}<div class="mh">Order</div><button type="button" class="btn" data-sortsheet>⇅ ${esc(sortShort(sort))} — change…</button>
      ${itemId ? `<div class="mh">Reject in bulk (undoable)</div><div class="bulk">
        ${st.yearCap ? '<button type="button" class="btn" data-bulk="year_unknown=1">Year unknown</button>' : ''}<button type="button" class="btn" data-bulk="no_price=1">No price</button>
        <div class="bulkrow"><input id="b-lt" type="number" inputmode="numeric" placeholder="below zł"><button type="button" class="btn" data-bulk="lt">Reject cheaper</button></div>
        <div class="bulkrow"><input id="b-gt" type="number" inputmode="numeric" placeholder="above zł"><button type="button" class="btn" data-bulk="gt">Reject pricier</button></div></div><div id="bconfirm"></div>` : ''}`;
    sh.querySelector('.sheet-b').onclick = async (e) => {
      if (e.target.closest('[data-tunego]')) { closeSheet(); tune('exclude'); return; }
      if (e.target.closest('[data-sortsheet]')) { closeSheet(); openSortSheet({ current: sort, ctx: { yearCap: st.yearCap, itemOnly: true }, onPick: async (k) => { sort = k; sorts.set(sortScope, k); await load(true); render(); }, onReset: async () => { sort = DEFAULT_SORT; sorts.reset(sortScope); await load(true); render(); } }); return; }
      const b = e.target.closest('[data-bulk]'); if (b) {
        let q = b.dataset.bulk; if (q === 'lt' || q === 'gt') { const v = +sh.querySelector(q === 'lt' ? '#b-lt' : '#b-gt').value; if (!v) return toast('Enter an amount first', true); q = `price_${q}=${v}`; }
        const pv = await api(`/items/${itemId}/bulk-preview?${q}`, { fresh: true }); const box = sh.querySelector('#bconfirm');
        box.innerHTML = pv.count ? `<div class="warnbox" style="margin-top:12px">${pv.count} pending offer${pv.count > 1 ? 's' : ''} match. <div class="row" style="margin-top:8px"><button class="btn no" data-go>Reject ${pv.count}</button><button class="btn" data-no>Cancel</button></div></div>` : '<div class="muted" style="margin-top:12px">Nothing matches.</div>';
        box.onclick = (ev) => { if (ev.target.closest('[data-no]')) box.innerHTML = ''; if (ev.target.closest('[data-go]')) {
          const ids = pv.ids; const idset = new Set(ids.map(String)); queue.enqueue({ kind: 'bulk', itemId, ids, status: 'rejected' });
          st.offers = st.offers.filter((o, k) => k < st.idx || !idset.has(String(o.id))); st.total = Math.max(0, st.total - pv.count); st.sess.rejected += pv.count; setPending(Math.max(0, getPending() - pv.count));
          st.hist.push({ batch: ids, iid: itemId }); if (st.hist.length > 10) st.hist.shift(); closeSheet(); toast(`Rejected ${pv.count} — use ↺ to undo the whole batch`); render(); } };
      }
    };
  }

  /* ---------- shell ---------- */
  app.innerHTML = `<div class="deck deck-live">
      <div class="ctxbar deckbar" id="ctx"><a class="dback" href="#/inbox" aria-label="Back to categories">‹</a><button type="button" class="ctx" id="ctx-b"><span class="ctx-t"></span></button><button type="button" class="btn sm" id="dtools" aria-label="Sort and quick filters">⋯</button></div>
      <div class="dprog"><i></i></div>
      <div class="dstage"><div class="dempty muted">Loading…</div></div>
      <div class="dctl"><button class="rb no" data-act="reject" aria-label="Reject">✕</button><button class="rb sm" data-act="undo" aria-label="Undo last decision">↺</button><button class="rb sm" data-act="move" aria-label="Move to another item">↑</button><button class="rb ok" data-act="approve" aria-label="Approve">✓</button><button type="button" class="rb cart" data-act="shortlist" aria-label="Add to shopping list">${cartIcon(false)}</button></div>
      <div class="dhint" ${store.get('deckhint', '') === 'x' ? 'hidden' : ''}><span>Drag the <b>info area</b> → approve · ← reject · ↑ move. Drag the <b>photo</b> (or tap its edges) to flip photos; tap the photo to enlarge.</span><button type="button" class="btn sm" data-hint-x>Got it</button></div></div>`;
  app.querySelector('.deck').addEventListener('click', (e) => {
    const a = e.target.closest('[data-act]')?.dataset.act; if (a === 'approve') act('approved'); else if (a === 'reject') act('rejected'); else if (a === 'undo') undo(); else if (a === 'move') startMove(); else if (a === 'shortlist') toggleCart();
    if (e.target.closest('[data-unmove]')) { e.stopPropagation(); startMove(true); }
    if (e.target.closest('[data-hint-x]')) { store.set('deckhint', 'x'); app.querySelector('.dhint').hidden = true; }
    if (e.target.closest('[data-tune]')) tune('exclude');
    if (e.target.closest('#dtools')) openTools();
  });
  app.querySelector('#ctx-b').onclick = () => ctx.openJump({ currentId: itemId, onItem: (i) => { location.hash = `#/inbox/deck/${i}`; } });
  await load(true);
  if (!alive) return;
  st.name = st.name || 'Deck'; render();
}
