// Add / edit tracked item: 4-step flow (basics → OLX category → filters → live preview).
const STEPS = ['Basics', 'Category', 'Filters', 'Preview'];

const CHIP = {
  parts: ['Parts', 'czesci,czesc,silnik,skrzynia,zawieszenie,amortyzator,tarcza,klocki,filtr,uszczelk,wahacz'],
  acc: ['Accessories', 'kufer,gmol,stelaz,pokrowiec,uchwyt,naklejk,owiewk,szyba,sakwy'],
  gear: ['Helmets & clothing', 'kask,kurtka,spodnie,buty,rekawice'],
  broken: ['Damaged', 'uszkodzon,zepsut,powypadk,na czesci,do remontu,niesprawn'],
  want: ['Wanted / swap ads', 'kupie,szukam,poszukuje,wymienie'],
  cases: ['Cases & screen films', 'etui,obudowa,szklo,folia,pokrowiec,case'],
  cables: ['Cables & chargers', 'kabel,ladowarka,zasilacz,przejsciowka'],
  strings: ['Strings, stands, straps', 'struny,statyw,pasek,kostki,futeral'],
  watch: ['Straps & watch parts', 'pasek,bransolet,koperta,etui,szkielko,koronka,tarcza'],
  fake: ['Replicas', 'replika,replica,kopia,imitacja,fake,podrobka,clone,klon'],
};
function chipsFor(path = '') {
  const p = path || '';
  if (p.includes('zegar')) return [CHIP.watch, CHIP.fake, CHIP.broken, CHIP.want];
  if (p.startsWith('motoryzacja')) return [CHIP.parts, CHIP.acc, CHIP.gear, CHIP.broken, CHIP.want];
  if (p.startsWith('elektronika')) return [CHIP.cases, CHIP.cables, CHIP.acc, CHIP.broken, CHIP.want];
  if (p.startsWith('muzyka')) return [CHIP.strings, CHIP.acc, CHIP.broken, CHIP.want];
  return [CHIP.parts, CHIP.acc, CHIP.broken, CHIP.want];
}
import { suggestExcludeWords } from './suggest.js';
const FIELDS = ['name', 'query', 'category_id', 'category_path', 'location', 'radius_km', 'condition', 'price_min', 'price_max', 'year_min', 'year_max', 'year_unknown_ok', 'attr_filters', 'attr_unknown_ok', 'generation', 'require_terms', 'exclude_terms', 'max_pages', 'enabled', 'muted', 'autopilot', 'vinted_enabled', 'extra_params', 'search_url'];
const fold = (s) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ł/g, 'l');
const tokens = (s) => (s || '').split(/[,|]/).map((x) => x.trim()).filter(Boolean);

export async function viewWizard(ctx, itemId) {
  const { app, api, esc, money, toast, $ } = ctx;
  app.innerHTML = '<div class="skeleton" style="height:420px"></div>';
  const [tree, existing] = await Promise.all([api('/categories'), itemId ? api('/items/' + itemId) : null]);
  const byId = new Map(tree.list.map((c) => [c.id, c])), byPath = new Map(tree.list.map((c) => [c.path, c]));
  const kids = new Map(); for (const c of tree.list) { if (!kids.has(c.parentId)) kids.set(c.parentId, []); kids.get(c.parentId).push(c); }
  for (const l of kids.values()) l.sort((a, b) => b.count - a.count);
  const crumb = (id) => { const o = []; let c = byId.get(id); while (c) { o.unshift(c); c = byId.get(c.parentId); } return o; };
  const it = existing?.item;
  const f = it ? Object.fromEntries(FIELDS.map((k) => [k, it[k] ?? null])) : { name: '', query: '', category_id: null, category_path: null, location: '', radius_km: null, condition: null, price_min: null, price_max: null, year_min: null, year_max: null, year_unknown_ok: 1, attr_filters: {}, attr_unknown_ok: 0, generation: null, require_terms: '', exclude_terms: '', max_pages: 4, enabled: 1, autopilot: 0, muted: 0, vinted_enabled: 0, extra_params: null, search_url: null };
  try { f.attr_filters = typeof f.attr_filters === 'string' ? JSON.parse(f.attr_filters) : f.attr_filters || {}; } catch { f.attr_filters = {}; }
  if (it && !f.category_id && f.category_path) f.category_id = byPath.get(f.category_path)?.id ?? null;
  // "Tune this item" from the deck: open on Filters with Exclude focused, suggestions from the session's rejects, and return where the owner was after saving
  let tune = null; try { const t = JSON.parse(sessionStorage.getItem('olxw.tune') || 'null'); if (t && itemId && t.itemId === itemId && Date.now() - t.at < 30 * 60e3) tune = t; sessionStorage.removeItem('olxw.tune'); } catch { /* optional */ }
  const backHash = tune?.back || null; let tuneFocused = false;
  let step = itemId ? 3 : 1, queryTouched = !!it, browse = f.category_id ? (byId.get(f.category_id)?.parentId ?? 0) : 0, catQ = '';
  let preview = null, previewKey = '', previewBusy = false, saving = false;

  const body = () => Object.fromEntries(FIELDS.map((k) => [k, f[k]]));
  const key = () => JSON.stringify(FIELDS.filter((k) => !['name', 'enabled', 'muted', 'max_pages', 'vinted_enabled'].includes(k)).map((k) => f[k]));
  const yearCap = () => { const p = f.category_path || ''; return (tree.caps?.year_prefixes || []).some((x) => p === x || p.startsWith(x + '/')); };
  const clearYearIfUnsupported = () => { if (!yearCap()) { f.year_min = null; f.year_max = null; } };
  /* OLX's own attributes of the chosen category (model, brand, body, fuel ...): the make of a car IS the category; the rest comes from OLX per category */
  let attrs = null, attrsFor = null, attrsBusy = false; const attrQ = {};
  const clearAttrs = () => { f.attr_filters = {}; f.attr_unknown_ok = 0; f.generation = null; attrs = null; attrsFor = null; };
  const chosen = (k) => f.attr_filters[k] || [];
  const loadAttrs = async () => {
    if (!f.category_id || attrsFor === f.category_id || attrsBusy) return; attrsBusy = true; const id = f.category_id; drawAttrs();
    try { attrs = await api(`/categories/${id}/attributes`); } catch { attrs = { attrs: [], generations: {}, source: 'none' }; }
    attrsFor = id; attrsBusy = false; if (step === 3) drawAttrs();
  };
  const attrHtml = () => {
    if (!f.category_id) return '<div class="muted" style="font-size:12.5px">Pick a category in step 2 to see OLX’s make / model options.</div>';
    if (attrsBusy || !attrs) return '<div class="skeleton" style="height:64px"></div><div class="muted" style="font-size:12px">Loading OLX’s options for this category…</div>';
    if (!attrs.attrs.length) return `<div class="muted" style="font-size:12.5px">OLX has no make/model-style filters in <b>${esc(crumb(f.category_id).at(-1)?.name || 'this category')}</b>${attrs.source === 'none' ? ' (or they could not be loaded right now)' : ''}. Use the search words and the exclude list.</div>`;
    const make = crumb(f.category_id).at(-1)?.name || '';
    let h = `<div class="muted" style="font-size:12px;margin-bottom:6px">From OLX’s own data for <b>${esc(make)}</b>${attrs.fetched_at ? ' · ' + new Date(attrs.fetched_at).toLocaleDateString('pl-PL') : ''}. The make of a car is the category (step 2).</div>`;
    for (const a of attrs.attrs) {
      const sel = chosen(a.key), q = (attrQ[a.key] || '').toLowerCase(), more = a.values.length > 12;
      const shown = a.values.filter((v) => !sel.includes(v.value) && (!q || fold(v.label).includes(fold(q)))).slice(0, more ? 24 : 40);
      h += `<div class="attr" data-attr="${a.key}"><div class="row between"><b>${esc(a.olx_label || a.label)}</b>${sel.length ? `<button type="button" class="btn sm" data-attr-clear="${a.key}">Clear</button>` : '<span class="muted" style="font-size:12px">any</span>'}</div>
        ${more ? `<input type="search" class="attr-q" data-attr-q="${a.key}" value="${esc(attrQ[a.key] || '')}" placeholder="Search ${esc((a.olx_label || a.label).toLowerCase())}…" autocomplete="off">` : ''}
        <div class="chips">${a.values.filter((v) => sel.includes(v.value)).map((v) => `<button type="button" class="chip tog on" data-attr-pick="${a.key}" data-v="${esc(v.value)}">✓ ${esc(v.label)}</button>`).join('')}${shown.map((v) => `<button type="button" class="chip tog" data-attr-pick="${a.key}" data-v="${esc(v.value)}">${esc(v.label)}</button>`).join('')}${more && shown.length === 24 ? '<span class="muted" style="font-size:12px">type to search…</span>' : ''}</div></div>`;
    }
    const m = chosen('model'); const gens = m.length === 1 ? attrs.generations?.[m[0]] : null;
    if (gens?.length && yearCap()) h += `<div class="attr"><div class="row between"><b>Generation</b>${f.generation ? '<button type="button" class="btn sm" data-gen-clear>Clear</button>' : ''}</div><div class="muted" style="font-size:12px;margin:2px 0 6px">OLX has no generation filter: this sets the year range (shown below in “Year of production”).</div><div class="chips">${gens.map((g, i) => `<button type="button" class="chip tog ${f.generation === g.label ? 'on' : ''}" data-gen="${i}">${f.generation === g.label ? '✓ ' : ''}${esc(g.label)}</button>`).join('')}</div></div>`;
    if (Object.keys(f.attr_filters).length) h += `<label class="chk" style="margin-top:8px"><input type="checkbox" id="w-aunk" ${f.attr_unknown_ok ? 'checked' : ''}> Also include offers where OLX has no value for these</label><small class="muted">Off (default): OLX filters on its side, so you only get offers that state it (fast, exact). On: the whole category is scanned and filtered here (slower on big categories; works best with a narrow category).</small>`;
    return h;
  };
  const drawAttrs = () => { const e = app.querySelector('#w-attrs'); if (e) e.innerHTML = attrHtml(); };
  const wireAttrs = () => {
    const e = app.querySelector('#w-attrs'); if (!e) return;
    e.onclick = (ev) => {
      const pick = ev.target.closest('[data-attr-pick]'), clr = ev.target.closest('[data-attr-clear]'), gen = ev.target.closest('[data-gen]'), gclr = ev.target.closest('[data-gen-clear]');
      if (pick) { const k = pick.dataset.attrPick, v = pick.dataset.v, cur = chosen(k); f.attr_filters[k] = cur.includes(v) ? cur.filter((x) => x !== v) : [...cur, v].slice(0, 12); if (!f.attr_filters[k].length) delete f.attr_filters[k]; if (k === 'model') f.generation = null; drawAttrs(); }
      else if (clr) { delete f.attr_filters[clr.dataset.attrClear]; if (clr.dataset.attrClear === 'model') f.generation = null; drawAttrs(); }
      else if (gen) { const m = chosen('model')[0], g = attrs.generations[m][+gen.dataset.gen]; f.generation = g.label; f.year_min = g.year_min; f.year_max = g.year_max; render(); }
      else if (gclr) { f.generation = null; f.year_min = null; f.year_max = null; render(); }
    };
    e.oninput = (ev) => { const q = ev.target.closest('[data-attr-q]'); if (!q) return; attrQ[q.dataset.attrQ] = q.value; const pos = q.selectionStart; drawAttrs(); const n = app.querySelector(`[data-attr-q="${q.dataset.attrQ}"]`); n?.focus(); n?.setSelectionRange(pos, pos); };
    e.onchange = (ev) => { if (ev.target.id === 'w-aunk') f.attr_unknown_ok = ev.target.checked ? 1 : 0; };
  };
  const catLabel = () => (f.category_id ? crumb(f.category_id).map((c) => c.name).join(' › ') : f.category_path || 'All of OLX');

  const stepper = () => `<ol class="steps">${STEPS.map((s, i) => `<li><button type="button" class="${i + 1 === step ? 'on' : ''}" data-step="${i + 1}"><span>${i + 1}</span>${s}</button></li>`).join('')}</ol>`;

  const sBasics = () => `
    <h2>What do you want to track?</h2>
    <label class="f"><span>Name</span><input id="w-name" value="${esc(f.name)}" placeholder="e.g. Honda XR600R" autocomplete="off" enterkeyhint="next"></label>
    <label class="f"><span>OLX search words</span><input id="w-query" value="${esc(f.query)}" placeholder="honda xr600r" autocomplete="off"><small>What you would type into the OLX search box. Defaults to the name.</small></label>
    <details class="paste" ${it ? '' : 'open'}><summary>Already have an OLX search? Paste its link</summary>
      <div class="row" style="margin-top:8px;flex-wrap:nowrap"><input id="w-url" placeholder="https://www.olx.pl/motoryzacja/motocykle-skutery/q-honda/" inputmode="url" autocapitalize="off"><button type="button" class="btn" id="w-parse">Fill from link</button></div>
      <small class="muted">Query, category, city, price and condition are read from the link; you can still change everything.</small></details>`;

  const catRow = (c, showPath) => `<div class="catrow ${c.id === f.category_id ? 'sel' : ''}">
      <button type="button" class="main" data-cat-open="${c.id}">${showPath ? `<span class="muted">${esc(crumb(c.parentId).map((x) => x.name).join(' › '))}${c.parentId ? ' › ' : ''}</span>` : ''}<b>${esc(c.name)}</b><span class="dim mono"> ${c.count ? c.count.toLocaleString('pl-PL') : ''}</span>${kids.get(c.id)?.length ? ' <span class="dim">›</span>' : ''}</button>
      <button type="button" class="btn sm ${c.id === f.category_id ? 'primary' : ''}" data-cat-pick="${c.id}">${c.id === f.category_id ? '✓ Selected' : 'Select'}</button></div>`;
  const sCategory = () => {
    const q = fold(catQ.trim());
    const list = q ? tree.list.filter((c) => fold(c.name).includes(q)).sort((a, b) => b.count - a.count).slice(0, 40) : (kids.get(browse) || []);
    const trail = browse ? crumb(browse) : [];
    return `<h2>Where on OLX should it search?</h2>
      <div class="selcat"><div><div class="muted" style="font-size:12px">Selected category</div><b>${esc(catLabel())}</b></div>${f.category_id || f.category_path ? '<button type="button" class="btn sm" data-cat-clear>Any category</button>' : ''}</div>
      <input id="w-catq" type="search" placeholder="Search categories, e.g. motocykle, konsole, instrumenty…" value="${esc(catQ)}" autocomplete="off">
      ${q ? '' : `<div class="trail"><button type="button" data-cat-go="0">All</button>${trail.map((c) => `<span>›</span><button type="button" data-cat-go="${c.id}">${esc(c.name)}</button>`).join('')}</div>`}
      <div class="catlist">${list.length ? list.map((c) => catRow(c, !!q)).join('') : '<div class="muted" style="padding:14px">No category matches.</div>'}</div>
      <small class="muted">Category tree from OLX (${tree.source === 'bundled' ? 'bundled snapshot — OLX was not reachable' : tree.source === 'olx' ? 'fetched just now' : 'cached'}${tree.fetched_at ? ', ' + new Date(tree.fetched_at).toLocaleDateString('pl-PL') : ''}). Narrow categories keep parts and accessories out.</small>`;
  };

  const chipHtml = () => chipsFor(f.category_path || byId.get(f.category_id)?.path).map(([label, terms]) => {
    const on = tokens(terms).every((t) => tokens(f.exclude_terms).includes(t));
    return `<button type="button" class="chip tog ${on ? 'on' : ''}" data-chip="${esc(terms)}" title="${esc(terms)}">${on ? '✓ ' : '+ '}${esc(label)}</button>`;
  }).join('');
  const suggHtml = () => {
    const r = suggestExcludeWords(tune?.rejected || [], { approved: tune?.approved || [], query: f.query, name: f.name, require: f.require_terms, exclude: '' });
    const cur = tokens(f.exclude_terms).map(fold);
    const chip = (w) => `<button type="button" class="chip tog ${cur.includes(fold(w)) ? 'on' : ''}" data-sugg="${esc(w)}">${cur.includes(fold(w)) ? '✓ ' : '+ '}${esc(w)}</button>`;
    if (!r.groups.length) return '<div class="muted" style="font-size:12.5px">' + ((tune?.rejected || []).length ? 'Nothing distinctive to suggest from this session’s rejects.' : 'No rejects in this session yet — type the words to exclude above.') + '</div>';
    return `<div class="sugg"><b style="font-size:13px">From what you just rejected — tap a word to exclude it</b>${r.top.length ? `<div class="chips" style="margin:6px 0">${r.top.map(chip).join('')}<span class="muted" style="font-size:11.5px;align-self:center">in several</span></div>` : ''}${r.groups.map((g) => `<div class="sg"><div class="muted sg-t">${esc(g.title.length > 70 ? g.title.slice(0, 69) + '…' : g.title)}</div><div class="chips">${g.words.map(chip).join('')}</div></div>`).join('')}<small class="muted">Words that also appear in offers you approved this session are not suggested. Offers that stop matching are moved to Out of scope, never deleted.</small></div>`;
  };
  const sFilters = () => `
    <h2>${tune ? 'Tune ' + esc(it?.name || 'this item') : 'Narrow it down'}</h2>${tune ? `<div class="nl-cat" style="margin-bottom:10px"><span class="muted" style="font-size:12.5px">Category: <b>${esc(catLabel())}</b></span><button type="button" class="btn sm" data-step="2">Pick a more precise category →</button></div>` : ''}
    <div class="form">
      <label class="f"><span>Min price (zł)</span><input id="w-pmin" type="number" inputmode="numeric" min="0" value="${f.price_min ?? ''}"></label>
      <label class="f"><span>Max price (zł)</span><input id="w-pmax" type="number" inputmode="numeric" min="0" value="${f.price_max ?? ''}"></label>
      <div class="f full" id="w-attrs-wrap"><span style="display:block;margin-bottom:4px;font-weight:600">Make · model · more (from OLX)</span><div id="w-attrs">${attrHtml()}</div></div>
      ${yearCap() ? `<label class="f"><span>Year of production · from</span><input id="w-ymin" type="number" inputmode="numeric" min="1900" max="2100" value="${f.year_min ?? ''}" placeholder="e.g. 1992"></label>
      <label class="f"><span>Year of production · to</span><input id="w-ymax" type="number" inputmode="numeric" min="1900" max="2100" value="${f.year_max ?? ''}" placeholder="e.g. 2008"></label>
      <div class="f full" style="margin-top:-6px"><label class="chk"><input type="checkbox" id="w-yunk" ${f.year_unknown_ok === 0 ? '' : 'checked'}> Include offers with unknown year</label><small>Year comes from OLX’s “Rok produkcji”, else the title (1996, 96r., ’96). Unknown ones show a “year ?” chip. Either bound is optional.</small></div>` : ''}
      <div class="f full"><span style="display:block;margin-bottom:4px">Condition</span><div class="seg" id="w-cond">${[[null, 'Any'], ['new', 'New'], ['used', 'Used']].map(([v, l]) => `<button type="button" data-cond="${v ?? ''}" class="${(f.condition ?? null) === v ? 'on' : ''}">${l}</button>`).join('')}</div><small>Applied to offers that state their condition; offers that don’t say are kept.</small></div>
      <label class="f"><span>City or region (optional)</span><input id="w-loc" value="${esc(f.location ?? '')}" placeholder="krakow, warszawa, malopolskie" autocapitalize="off"></label>
      <label class="f"><span>Radius</span><select id="w-rad" ${f.location ? '' : 'disabled'}>${[[null, 'Exact city'], 5, 10, 15, 30, 50, 75, 100].map((r) => { const [v, l] = Array.isArray(r) ? r : [r, r + ' km']; return `<option value="${v ?? ''}" ${(f.radius_km ?? null) === v ? 'selected' : ''}>${l}</option>`; }).join('')}</select></label>
      <label class="f full"><span>Must contain (optional)</span><input id="w-req" value="${esc(f.require_terms ?? '')}" placeholder="xr600"><small>OLX search is fuzzy; offers whose title/description lack these words are dropped. Comma = <b>all</b> required, <code>a|b</code> = either. Ignores case, spaces, dashes and Polish letters.</small></label>
      <label class="f full"><span>Exclude if title contains (optional)</span><input id="w-exc" value="${esc(f.exclude_terms ?? '')}" placeholder="czesci,silnik,kufer"><small>Comma-separated, <b>any</b> match drops the offer. One-tap suggestions for this category:</small></label>
      <div class="chips full" id="w-chips">${chipHtml()}</div>
      ${tune ? '<div class="f full" id="w-sugg">' + suggHtml() + '</div>' : ''}
      <label class="f"><span>Result pages per scan (×40)</span><input id="w-pages" type="number" min="1" max="10" value="${f.max_pages ?? 4}"></label>
      <div class="f full"><span style="display:block;margin-bottom:6px">Options</span>
        <label class="chk"><input type="checkbox" id="w-en" ${f.enabled ? 'checked' : ''}> Scan automatically</label>
        <label class="chk"><input type="checkbox" id="w-mute" ${f.muted ? 'checked' : ''}> Mute new-offer email alerts</label>
        <label class="chk"><input type="checkbox" id="w-auto" ${f.autopilot ? 'checked' : ''}> 🤖 Autopilot: approve clear matches automatically</label><small class="muted">Off by default. Only clear matches (search words in the title, sensible price, year/model stated by OLX, no parts/accessory wording); everything uncertain waits for you. Needs a minimum price or 5 offers you approved yourself. Never the opening snapshot; at most 10 per scan, then it pauses.</small>
        <label class="chk" style="margin-top:10px"><input type="checkbox" id="w-vinted" ${f.vinted_enabled ? 'checked' : ''}> Also search Vinted.pl</label><small class="muted">Same search words, price range and must-contain/exclude filters as above; Vinted's offers land in the same Pending/Approved list, tagged “Vinted”. Vinted has no category/make/model or year filters of its own, so those boxes apply to OLX only.</small></div>
    </div>`;

  const sPreview = () => {
    const p = preview;
    let h = '<h2>Preview</h2>';
    if (previewBusy) return h + '<div class="skeleton" style="height:240px"></div><p class="muted">Asking OLX (one page, nothing is saved)…</p>';
    if (!p) return h + '<div class="empty-state">No preview yet.</div>';
    if (p.error) return h + `<div class="warnbox err">⚠ ${esc(p.error)}</div><button type="button" class="btn" data-preview>Try again</button>`;
    const zero = p.total === 0 || p.no_listing;
    h += `<div class="sumline"><div><span class="big">${p.no_listing ? 0 : p.total.toLocaleString('pl-PL')}</span> <span class="muted">results on OLX</span></div>
        <div class="muted">Page 1: ${p.fetched} fetched → <b style="color:var(--mint)">${p.kept} kept</b>${p.dropped ? `, <b style="color:var(--amber)">${p.dropped} dropped</b> by your filters` : ''}</div></div>`;
    if (yearCap() && (f.year_min != null || f.year_max != null) && p.year_unknown) h += `<div class="muted" style="font-size:12.5px">${p.year_unknown} kept offer${p.year_unknown > 1 ? 's' : ''} ha${p.year_unknown > 1 ? 've' : 's'} no detectable year — ${f.year_unknown_ok === 0 ? 'these are dropped' : 'kept and marked “year ?”'}.</div>`;
    if (Object.keys(f.attr_filters).length) h += `<div class="muted" style="font-size:12.5px">${p.attr_server_side ? 'Attribute filters are applied by OLX itself.' : 'Attribute filters are applied here (offers without a value are kept).'}${p.attr_unknown ? ` ${p.attr_unknown} kept offer${p.attr_unknown > 1 ? 's have' : ' has'} no value for them.` : ''}</div>`;
    if (zero) h += '<div class="warnbox">⚠ OLX shows no results for this search (check the category, city spelling or filters). You can still save it — it will start collecting if offers appear.</div>';
    else if (p.kept === 0) h += '<div class="warnbox">⚠ Your filters drop everything on page 1. Loosen “must contain” / “exclude” before saving.</div>';
    h += `<div class="pv">${p.results.map((o) => `<a class="pvc" href="${esc(o.url)}" target="_blank" rel="noopener"><span class="im">${o.photo ? `<img src="${esc(o.photo)}" width="480" height="360" loading="lazy" decoding="async" alt="">` : ''}</span><span class="t">${esc(o.title)}</span><span class="pr">${o.price != null ? money(o.price, o.currency) : '—'}</span><span class="muted lc">${o.year ? `<b class="yr">${o.year}</b> · ` : (yearCap() ? '<b class="yr unk">year ?</b> · ' : '')}${esc(o.location || '')}</span></a>`).join('') || (zero ? '' : '<div class="muted">Nothing to show.</div>')}</div>`;
    if (p.dropped) h += `<details class="paste"><summary>${p.dropped} dropped on this page — see why</summary><ul class="dr">${p.dropped_sample.map((o) => `<li><span>${esc(o.title)}</span><em>${esc(o.reason)}</em></li>`).join('')}${p.dropped > p.dropped_sample.length ? `<li class="muted">…and ${p.dropped - p.dropped_sample.length} more</li>` : ''}</ul></details>`;
    h += `<div class="urlbox"><div class="muted" style="font-size:12px">Exact OLX search</div><code>${esc(p.open_url)}</code>${p.url !== p.open_url ? '<div class="muted" style="font-size:11.5px;margin-top:6px">Condition / year range are applied by OLX Sonar locally where OLX’s own filter would hide offers with unknown values.</div>' : ''}<div class="row" style="margin-top:6px"><a class="btn sm" href="${esc(p.open_url)}" target="_blank" rel="noopener">Open on OLX ↗</a><button type="button" class="btn sm" data-preview>⟳ Refresh preview</button></div></div>`;
    return h;
  };

  const runPreview = async () => {
    previewBusy = true; render();
    try { preview = await api('/preview', { method: 'POST', body: body() }); previewKey = key(); }
    catch (e) { preview = { error: e.message }; previewKey = key(); }
    previewBusy = false; render();
  };

  const nameOk = () => f.name.trim() && (f.query || '').trim();
  const render = () => {
    const content = [sBasics, sCategory, sFilters, sPreview][step - 1]();
    const last = step === 4, canSave = nameOk();
    app.innerHTML = `<div class="wiz fade"><div class="row between"><a class="muted" href="${backHash || (itemId ? '#/item/' + itemId : '#/')}">← ${backHash ? 'Back to review' : itemId ? esc(it.name) : 'Dashboard'}</a>${itemId ? '<button type="button" class="btn sm no" id="w-del">Delete item</button>' : ''}</div>
      <h1 style="margin:6px 0 14px">${itemId ? 'Edit search' : 'Track a new item'}</h1>${stepper()}
      <div class="panel wizbody">${content}</div>
      ${itemId && it.search_url ? '<div class="warnbox">This item uses a raw OLX URL override; query/category/city above are ignored until you clear it. <button type="button" class="btn sm" id="w-clearurl">Clear override</button></div>' : ''}
      <div class="wizbar"><button type="button" class="btn" id="w-back" ${step === 1 ? 'disabled' : ''}>← Back</button><div class="grow"></div>
        ${step < 4 ? '<button type="button" class="btn primary" id="w-next">Next →</button>' : ''}
        ${last || itemId ? `<button type="button" class="btn ok" id="w-save" ${canSave && !saving ? '' : 'disabled'}>${saving ? 'Saving…' : itemId ? 'Save changes' : 'Save & start first scan'}</button>` : ''}</div></div>`;
    wire();
  };

  const go = (n) => {
    if (n > 1 && !nameOk()) { toast('Add a name and search words first', true); step = 1; return render(); }
    step = n; render();
    if (n === 4 && (!preview || previewKey !== key()) && !previewBusy) runPreview();
  };
  const on = (sel, ev, fn) => { const e = app.querySelector(sel); if (e) e.addEventListener(ev, fn); };

  function wire() {
    app.querySelectorAll('[data-step]').forEach((b) => b.onclick = () => go(+b.dataset.step));
    on('#w-back', 'click', () => go(step - 1)); on('#w-next', 'click', () => go(step + 1));
    on('#w-save', 'click', save); on('#w-del', 'click', del);
    on('#w-clearurl', 'click', async () => { f.search_url = null; await api('/items/' + itemId, { method: 'PATCH', body: { search_url: null } }); it.search_url = null; render(); });
    if (step === 1) {
      on('#w-name', 'input', (e) => { f.name = e.target.value; if (!queryTouched) { f.query = f.name; $('#w-query').value = f.name; } });
      on('#w-query', 'input', (e) => { f.query = e.target.value; queryTouched = true; });
      on('#w-parse', 'click', async () => {
        try {
          const r = await api('/parse-url', { method: 'POST', body: { url: $('#w-url').value } });
          const p = r.fields; f.query = p.query || f.query; if (!f.name.trim()) f.name = p.query; queryTouched = true;
          Object.assign(f, { category_id: p.category_id, category_path: p.category_path, location: p.location || '', radius_km: p.radius_km, condition: p.condition, price_min: p.price_min, price_max: p.price_max, year_min: p.year_min, year_max: p.year_max, attr_filters: p.attr_filters || {}, extra_params: p.extra_params }); attrs = null; attrsFor = null;
          browse = f.category_id ? byId.get(f.category_id)?.parentId ?? 0 : 0;
          toast('Filled from link' + (r.category.length ? ' · ' + r.category.join(' › ') : '')); render();
        } catch (e) { toast(e.message, true); }
      });
      app.querySelector('#w-name')?.focus({ preventScroll: true });
    }
    if (step === 2) {
      const q = $('#w-catq'); q.oninput = (e) => { catQ = e.target.value; const pos = e.target.selectionStart; render(); const n = $('#w-catq'); n.focus(); n.setSelectionRange(pos, pos); };
      app.querySelector('.catlist').onclick = (e) => {
        const pick = e.target.closest('[data-cat-pick]'), open = e.target.closest('[data-cat-open]');
        if (pick) { const c = byId.get(+pick.dataset.catPick); f.category_id = c.id; f.category_path = c.path; clearYearIfUnsupported(); clearAttrs(); render(); }
        else if (open) { const id = +open.dataset.catOpen; if (kids.get(id)?.length) { browse = id; catQ = ''; render(); } else { const c = byId.get(id); f.category_id = c.id; f.category_path = c.path; clearYearIfUnsupported(); clearAttrs(); render(); } }
      };
      app.querySelectorAll('[data-cat-go]').forEach((b) => b.onclick = () => { browse = +b.dataset.catGo; render(); });
      on('[data-cat-clear]', 'click', () => { f.category_id = null; f.category_path = null; clearYearIfUnsupported(); clearAttrs(); render(); });
    }
    if (step === 3) {
      const num = (v) => (v === '' ? null : Number(v));
      on('#w-pmin', 'input', (e) => f.price_min = num(e.target.value)); on('#w-pmax', 'input', (e) => f.price_max = num(e.target.value));
      on('#w-ymin', 'input', (e) => { f.year_min = num(e.target.value); f.generation = null; }); on('#w-ymax', 'input', (e) => { f.year_max = num(e.target.value); f.generation = null; });
      wireAttrs(); loadAttrs();
      on('#w-yunk', 'change', (e) => f.year_unknown_ok = e.target.checked ? 1 : 0);
      on('#w-req', 'input', (e) => f.require_terms = e.target.value);
      on('#w-exc', 'input', (e) => { f.exclude_terms = e.target.value; $('#w-chips').innerHTML = chipHtml(); if (tune) $('#w-sugg').innerHTML = suggHtml(); });
      on('#w-loc', 'input', (e) => { f.location = e.target.value; $('#w-rad').disabled = !f.location.trim(); if (!f.location.trim()) f.radius_km = null; });
      on('#w-rad', 'change', (e) => f.radius_km = num(e.target.value));
      on('#w-pages', 'input', (e) => f.max_pages = num(e.target.value) || 4);
      on('#w-en', 'change', (e) => f.enabled = e.target.checked ? 1 : 0); on('#w-mute', 'change', (e) => f.muted = e.target.checked ? 1 : 0); on('#w-auto', 'change', (e) => f.autopilot = e.target.checked ? 1 : 0); on('#w-vinted', 'change', (e) => f.vinted_enabled = e.target.checked ? 1 : 0);
      on('#w-cond', 'click', (e) => { const b = e.target.closest('[data-cond]'); if (!b) return; f.condition = b.dataset.cond || null; app.querySelectorAll('#w-cond button').forEach((x) => x.classList.toggle('on', x === b)); });
      if (tune && !tuneFocused) { tuneFocused = true; if (tune.focus === 'exclude') setTimeout(() => { const x = $('#w-exc'); if (x) { x.scrollIntoView({ block: 'center' }); x.focus({ preventScroll: true }); } }, 60); }
      on('#w-sugg', 'click', (e) => {
        const b = e.target.closest('[data-sugg]'); if (!b) return; const w = b.dataset.sugg, cur = tokens(f.exclude_terms), has = cur.map(fold).includes(fold(w));
        f.exclude_terms = (has ? cur.filter((t) => fold(t) !== fold(w)) : [...cur, w]).join(','); $('#w-exc').value = f.exclude_terms; $('#w-chips').innerHTML = chipHtml(); $('#w-sugg').innerHTML = suggHtml();
      });
      on('#w-chips', 'click', (e) => {
        const b = e.target.closest('[data-chip]'); if (!b) return;
        const add = tokens(b.dataset.chip), cur = tokens(f.exclude_terms), all = add.every((t) => cur.includes(t));
        f.exclude_terms = (all ? cur.filter((t) => !add.includes(t)) : [...cur, ...add.filter((t) => !cur.includes(t))]).join(',');
        $('#w-exc').value = f.exclude_terms; $('#w-chips').innerHTML = chipHtml(); if (tune) $('#w-sugg').innerHTML = suggHtml();
      });
    }
    if (step === 4) app.querySelectorAll('[data-preview]').forEach((b) => b.onclick = runPreview);
  }

  async function save() {
    saving = true; render();
    try {
      if (itemId) {
        const r = await api('/items/' + itemId, { method: 'PATCH', body: body() });
        toast(r.scope_changed ? `Saved. ${r.flagged ? r.flagged + ' stored offers flagged out of scope (kept, not deleted). ' : ''}Re-scanning with the new scope.` : 'Saved');
        location.hash = backHash || `#/item/${itemId}`;
      } else {
        const r = await api('/items', { method: 'POST', body: body() });
        toast('Item created — first scan (opening snapshot) started');
        location.hash = `#/item/${r.id}/pending`;
      }
    } catch (e) { saving = false; toast(e.message, true); if (/name/i.test(e.message)) step = 1; render(); }
  }
  async function del() {
    if (!confirm(`Delete "${it.name}" and its offer links? Price history of its offers is removed with them.`)) return;
    await api('/items/' + itemId, { method: 'DELETE' }); location.hash = '#/';
  }
  render();
}
