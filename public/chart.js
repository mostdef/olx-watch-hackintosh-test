// Minimal dependency-free SVG time-series chart: gridlines, step/linear lines, area fill, hover crosshair + tooltip.
const NS = 'http://www.w3.org/2000/svg';
const el = (n, a = {}, p) => { const e = document.createElementNS(NS, n); for (const k in a) e.setAttribute(k, a[k]); p && p.appendChild(e); return e; };

export function niceTicks(min, max, n = 4) {
  if (min === max) { const d = Math.abs(min) * 0.1 || 1; min -= d; max += d; }
  const span = max - min, raw = span / n, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
  const out = []; for (let v = lo; v <= hi + step / 2; v += step) out.push(+v.toFixed(6));
  return out;
}

/* ---- compact price axis ------------------------------------------------------------------------------------------------------
   compactPrice: 999 -> "999", 1000 -> "1k", 1250 -> "1.3k", 15000 -> "15k", 1.2e6 -> "1.2M". Rounding rule: HALF UP at the chosen number of
   decimals (1250 -> 1.3k, 1350 -> 1.4k; never banker's rounding). Non-finite -> "", negatives get a leading minus. No currency here ("zł" is shown once). */
const halfUp = (x, d) => { const f = 10 ** d; return Math.floor(x * f + 0.5 + 1e-9) / f; };
export function compactPrice(v, decimals = 1) {
  if (!Number.isFinite(v)) return ''; if (v < 0) { const r = compactPrice(-v, decimals); return r && r !== '0' ? '-' + r : r; }
  const trim = (n, d) => { let t = n.toFixed(d); if (d) t = t.replace(/0+$/, '').replace(/\.$/, ''); return t; };
  const a = halfUp(v, 0); if (a < 1000) return String(a);
  if (v < 1e6) { const k = halfUp(v / 1e3, decimals); if (k < 1000) return trim(k, decimals) + 'k'; }
  return trim(halfUp(v / 1e6, decimals), decimals) + 'M';
}
/** One label per tick, all unique: start at <=1 decimal and add decimals (then fall back to whole numbers) only if two ticks would read the same. */
export function axisLabels(ticks) {
  for (const d of [1, 2, 3]) { const l = ticks.map((t) => compactPrice(t, d)); if (new Set(l).size === l.length) return l; }
  const l = ticks.map((t) => String(Math.round(t))); return l;
}
/** Nice price ticks (0, 2.5k, 5k, 7.5k, 10k ...) inside [min,max] plus their compact labels. */
export function priceAxis(min, max, n = 4) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { ticks: [], labels: [] };
  const ticks = niceTicks(Math.min(min, max), Math.max(min, max), n); return { ticks, labels: axisLabels(ticks) };
}

const dayFmt = new Intl.DateTimeFormat('pl-PL', { day: 'numeric', month: 'short' });
const timeFmt = new Intl.DateTimeFormat('pl-PL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const monFmt = new Intl.DateTimeFormat('pl-PL', { month: 'short', year: '2-digit' });

function timeTicks(t0, t1, n) {
  const span = t1 - t0, out = [];
  const steps = [3600e3, 6 * 3600e3, 12 * 3600e3, 864e5, 2 * 864e5, 7 * 864e5, 14 * 864e5, 30 * 864e5, 91 * 864e5];
  const step = steps.find((s) => span / s <= n) ?? steps.at(-1);
  const off = new Date(t0).getTimezoneOffset() * 60e3;
  for (let t = Math.ceil((t0 - off) / step) * step + off; t <= t1; t += step) out.push(t);
  return { ticks: out, step };
}

/**
 * opts: { series:[{key,label,color,points:[[t,v]],width,dash,step,opacity,area,hoverable,dots}], height, yFmt, compact, yMin0 }
 * Returns {update(opts), destroy()}.
 */
export function lineChart(root, opts) {
  root.classList.add('chart');
  root.innerHTML = '';
  const svg = el('svg', { role: 'img', 'aria-label': opts.aria || 'chart' });
  const tip = document.createElement('div'); tip.className = 'chart-tip';
  root.append(svg, tip);
  let o = opts, W = 0, H = 0, geo = null;

  const draw = () => {
    W = root.clientWidth; H = o.height || 260;
    if (!W) return;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('height', H); svg.innerHTML = '';
    const all = o.series.flatMap((s) => s.points);
    const m = o.compact ? { l: 8, r: 8, t: 8, b: 4 } : { l: 58, r: 14, t: o.yUnit ? 18 : 12, b: 26 };
    if (!all.length) { const t = el('text', { x: W / 2, y: H / 2, class: 'empty', 'text-anchor': 'middle' }, svg); t.textContent = o.empty || 'No data in this range yet'; geo = null; return; }
    let t0 = Math.min(...all.map((p) => p[0])), t1 = Math.max(...all.map((p) => p[0]));
    if (o.tMin != null) t0 = Math.min(t0, o.tMin); if (o.tMax != null) t1 = Math.max(t1, o.tMax);
    if (t0 === t1) { t0 -= 36e5 * 6; t1 += 36e5 * 6; }
    const main = o.series.filter((s) => !s.background);
    const yv = (main.length ? main : o.series).flatMap((s) => s.points.map((p) => p[1]));
    let v0 = Math.min(...yv), v1 = Math.max(...yv);
    if (o.series.some((s) => s.background) && o.includeBackgroundInScale) { const b = o.series.filter((s) => s.background).flatMap((s) => s.points.map((p) => p[1])); v0 = Math.min(v0, ...b); v1 = Math.max(v1, ...b); }
    const pad = (v1 - v0) * 0.12 || v1 * 0.05 || 1; v0 -= pad; v1 += pad; if (o.yMin0) v0 = Math.max(0, v0);
    const yt = niceTicks(v0, v1, o.compact ? 2 : 4);
    v0 = Math.min(v0, yt[0]); v1 = Math.max(v1, yt.at(-1));
    // left gutter = widest label (measured in the real font), so the plot gets every spare pixel
    const yLabels = o.compact ? [] : (o.yCompact ? axisLabels(yt) : yt.map((v) => String(o.yFmt ? o.yFmt(v) : v)));
    if (!o.compact) { const probe = el('text', { class: 'grid', x: -999, y: -999 }, svg); const gg = el('g', { class: 'grid' }, svg); gg.appendChild(probe); let w = 0; for (const l of yLabels) { probe.textContent = l; w = Math.max(w, probe.getComputedTextLength?.() || l.length * 6.6); } gg.remove(); m.l = Math.ceil(w) + 12; }
    const x = (t) => m.l + ((t - t0) / (t1 - t0)) * (W - m.l - m.r);
    const y = (v) => m.t + (1 - (v - v0) / (v1 - v0)) * (H - m.t - m.b);
    geo = { x, y, t0, t1, m };

    const defs = el('defs', {}, svg);
    const glow = el('filter', { id: 'glow' + (o.id || ''), x: '-20%', y: '-20%', width: '140%', height: '140%' }, defs);
    el('feGaussianBlur', { stdDeviation: '2.5', result: 'b' }, glow);
    const mg = el('feMerge', {}, glow); el('feMergeNode', { in: 'b' }, mg); el('feMergeNode', { in: 'SourceGraphic' }, mg);

    if (!o.compact) {
      const g = el('g', { class: 'grid' }, svg);
      yt.forEach((v, i) => { if (v < v0 || v > v1) return; el('line', { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v) }, g); const t = el('text', { x: m.l - 6, y: y(v) + 4, 'text-anchor': 'end' }, g); t.textContent = yLabels[i]; });
      if (o.yUnit) { const u = el('text', { x: m.l - 6, y: 9, 'text-anchor': 'end', class: 'unit' }, g); u.textContent = o.yUnit; }
      const { ticks, step } = timeTicks(t0, t1, Math.max(3, Math.floor(W / 110)));
      for (const t of ticks) { const tx = el('text', { x: x(t), y: H - 6, 'text-anchor': 'middle' }, g); tx.textContent = step >= 91 * 864e5 ? monFmt.format(t) : dayFmt.format(t); el('line', { x1: x(t), x2: x(t), y1: m.t, y2: H - m.b, class: 'v' }, g); }
    }
    for (const mk of o.markers || []) {
      if (mk.t < t0 || mk.t > t1) continue;
      const g = el('g', { class: 'marker' }, svg);
      el('line', { x1: x(mk.t), x2: x(mk.t), y1: m.t, y2: H - m.b, stroke: '#ffc46b', 'stroke-dasharray': '2 4', opacity: .7 }, g);
      const lbl = el('text', { x: Math.min(x(mk.t) + 5, W - 100), y: m.t + 10, fill: '#ffc46b', 'font-size': 10.5, 'font-family': 'ui-monospace,monospace', opacity: .9 }, g); lbl.textContent = mk.label;
    }
    const gl = el('g', {}, svg);
    // draw background (individual offers) first, then main series
    const order = [...o.series.filter((s) => s.background), ...o.series.filter((s) => !s.background)];
    for (const s of order) {
      if (!s.points.length) continue;
      let d = '';
      s.points.forEach((p, i) => {
        const px = x(p[0]), py = y(p[1]);
        if (i === 0) d += `M${px},${py}`;
        else d += s.step ? `H${px}V${py}` : `L${px},${py}`;
      });
      if (s.endAt != null) d += `H${x(s.endAt)}`;
      if (s.area) {
        const gid = `ar${o.id || ''}${s.key}`;
        const lg = el('linearGradient', { id: gid, x1: 0, y1: 0, x2: 0, y2: 1 }, defs);
        el('stop', { offset: '0', 'stop-color': s.color, 'stop-opacity': 0.28 }, lg); el('stop', { offset: '1', 'stop-color': s.color, 'stop-opacity': 0 }, lg);
        const last = s.points.at(-1);
        el('path', { d: `${d}L${x(s.endAt ?? last[0])},${H - m.b}L${x(s.points[0][0])},${H - m.b}Z`, fill: `url(#${gid})`, stroke: 'none' }, gl);
      }
      const path = el('path', { d, fill: 'none', stroke: s.color, 'stroke-width': s.width || 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round', opacity: s.opacity ?? 1, class: 'ln' + (s.background ? ' bg' : ''), 'data-key': s.key }, gl);
      if (s.dash) path.setAttribute('stroke-dasharray', s.dash);
      if (s.glow) path.setAttribute('filter', `url(#glow${o.id || ''})`);
      if (s.dots || s.points.length === 1) for (const p of s.points) el('circle', { cx: x(p[0]), cy: y(p[1]), r: s.points.length === 1 ? 4 : 3, fill: s.color, class: 'dot' }, gl);
    }
    // hover layer
    const hv = el('g', { class: 'hover', style: 'display:none' }, svg);
    const vline = el('line', { y1: m.t, y2: H - m.b, class: 'cross' }, hv);
    const dots = main.map((s) => el('circle', { r: 4.5, fill: s.color, class: 'hdot' }, hv));
    const catcher = el('rect', { x: m.l, y: 0, width: W - m.l - m.r, height: H, fill: 'transparent' }, svg);
    const valueAt = (s, t) => { let v = null; for (const p of s.points) { if (p[0] > t) break; v = p[1]; } return v; };
    const move = (ev) => {
      const r = svg.getBoundingClientRect(); const px = ev.clientX - r.left, py = ev.clientY - r.top;
      const t = t0 + ((px - m.l) / (W - m.l - m.r)) * (t1 - t0);
      // snap to nearest timestamp among main series
      let best = null;
      for (const s of main) for (const p of s.points) if (best == null || Math.abs(p[0] - t) < Math.abs(best - t)) best = p[0];
      if (best == null) return;
      const bx = x(best); vline.setAttribute('x1', bx); vline.setAttribute('x2', bx);
      const rows = [];
      main.forEach((s, i) => { const v = valueAt(s, best); if (v == null || (s.points[0][0] > best)) { dots[i].style.display = 'none'; return; } dots[i].style.display = ''; dots[i].setAttribute('cx', bx); dots[i].setAttribute('cy', y(v)); rows.push(`<div><i style="background:${s.color}"></i>${s.label}<b>${o.yFmt ? o.yFmt(v) : v}</b></div>`); });
      // nearest individual offer line
      let near = null, nd = 14;
      for (const s of o.series.filter((q) => q.background && q.hoverable)) { const v = valueAt(s, best); if (v == null || s.points[0][0] > best) continue; const dd = Math.abs(y(v) - py); if (dd < nd) { nd = dd; near = [s, v]; } }
      svg.querySelectorAll('.ln.bg').forEach((p) => p.classList.toggle('hl', near && p.dataset.key === near[0].key));
      if (near) rows.push(`<div class="off"><i style="background:#fff"></i>${near[0].label}<b>${o.yFmt(near[1])}</b></div>`);
      tip.innerHTML = `<div class="tt">${timeFmt.format(best)}${o.extraTip ? ' · ' + o.extraTip(best) : ''}</div>${rows.join('')}`;
      tip.style.display = 'block';
      const tw = tip.offsetWidth; tip.style.left = Math.min(Math.max(bx + 14, 0), W - tw - 4) + 'px'; tip.style.top = Math.max(0, Math.min(py - 20, H - tip.offsetHeight)) + 'px';
      if (bx + 14 + tw > W) tip.style.left = Math.max(0, bx - tw - 14) + 'px';
      hv.style.display = '';
    };
    const leave = () => { hv.style.display = 'none'; tip.style.display = 'none'; svg.querySelectorAll('.ln.bg.hl').forEach((p) => p.classList.remove('hl')); };
    if (!o.compact) { catcher.addEventListener('pointermove', move); catcher.addEventListener('pointerleave', leave); }
  };
  const ro = new ResizeObserver(() => draw()); ro.observe(root);
  draw();
  return { update(n) { o = n; draw(); }, destroy() { ro.disconnect(); } };
}

/** Horizontal box + strip plot. rows: [{label, color, dist:{prices,min,q1,median,q3,max,count}|null}] */
export function boxPlot(root, rows, fmt) {
  root.classList.add('chart'); root.innerHTML = '';
  const W = root.clientWidth || 600, rowH = 74, H = rows.length * rowH + 30, m = { l: 118, r: 18, t: 6, b: 24 };
  const all = rows.flatMap((r) => r.dist?.prices ?? []);
  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, height: H, role: 'img', 'aria-label': 'price distribution' }); root.append(svg);
  if (!all.length) { const t = el('text', { x: W / 2, y: H / 2, class: 'empty', 'text-anchor': 'middle' }, svg); t.textContent = 'Approve offers to see the price distribution'; return; }
  let a = Math.min(...all), b = Math.max(...all); const pad = (b - a) * 0.06 || b * 0.05 || 1; a -= pad; b += pad;
  const x = (v) => m.l + ((v - a) / (b - a)) * (W - m.l - m.r);
  const g = el('g', { class: 'grid' }, svg);
  const n = Math.max(3, Math.floor(W / 120));
  { const ax = priceAxis(a, b, n); ax.ticks.forEach((v, i) => { if (v < a || v > b) return; el('line', { x1: x(v), x2: x(v), y1: m.t, y2: H - m.b }, g); const t = el('text', { x: x(v), y: H - 6, 'text-anchor': 'middle' }, g); t.textContent = ax.labels[i]; }); const u = el('text', { x: W - 4, y: H - 6, 'text-anchor': 'end', class: 'unit' }, g); u.textContent = 'zł'; }
  rows.forEach((r, i) => {
    const cy = m.t + i * rowH + rowH / 2, d = r.dist;
    const lab = el('text', { x: 8, y: cy - 2, fill: '#e6ecf7', 'font-size': 12.5, 'font-weight': 600 }, svg); lab.textContent = r.label;
    const sub = el('text', { x: 8, y: cy + 14, fill: '#55627a', 'font-size': 11, 'font-family': 'ui-monospace,monospace' }, svg); sub.textContent = d ? `${d.count} offers` : 'no data';
    if (!d) return;
    el('line', { x1: x(d.min), x2: x(d.max), y1: cy, y2: cy, stroke: r.color, opacity: .5, 'stroke-width': 1.5 }, svg);
    for (const v of [d.min, d.max]) el('line', { x1: x(v), x2: x(v), y1: cy - 8, y2: cy + 8, stroke: r.color, opacity: .6, 'stroke-width': 1.5 }, svg);
    el('rect', { x: x(d.q1), y: cy - 15, width: Math.max(2, x(d.q3) - x(d.q1)), height: 30, rx: 5, fill: r.color, 'fill-opacity': .16, stroke: r.color, 'stroke-width': 1.3 }, svg);
    el('line', { x1: x(d.median), x2: x(d.median), y1: cy - 15, y2: cy + 15, stroke: r.color, 'stroke-width': 3, filter: 'drop-shadow(0 0 4px ' + r.color + ')' }, svg);
    d.prices.forEach((v, k) => { const c = el('circle', { cx: x(v), cy: cy + (k % 2 ? -22 : 22) * 0.85, r: 3, fill: r.color, opacity: .85 }, svg); const t = el('title', {}, c); t.textContent = fmt(v); });
    const med = el('text', { x: x(d.median), y: cy - 20, 'text-anchor': 'middle', fill: r.color, 'font-size': 11, 'font-family': 'ui-monospace,monospace' }, svg); med.textContent = fmt(d.median);
  });
}
