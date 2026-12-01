// E2E: real touch taps (Input.dispatchTouchEvent) on every Reject/Approve control, iPhone UA, service worker installed, copy of the DB.
// Asserts server state and UI after each tap and reports console errors / failed requests.   node scripts/e2e-reject.mjs [--db file]
import { spawn } from 'node:child_process';
import { makeDevData, seedBackupMirror } from './lib/devdata.mjs';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const PORT = 4817, BASE = `http://localhost:${PORT}`, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dev = makeDevData(); const tmp = dev.dir;
seedBackupMirror(tmp, `${tmp}/backups`);
// the make/model options of Land Rover (OLX data captured from a live page): no OLX request during the gates
{ const { mkdirSync, copyFileSync } = await import('node:fs'); mkdirSync(`${tmp}/attrs`, { recursive: true }); copyFileSync('test/fixtures/attrs_1219.json', `${tmp}/attrs/1219.json`); }
// Production may have almost no pending offers left; the suite needs a pool to decide on. Re-open some rejected ones in the THROW-AWAY copy only.
execFileSync('sqlite3', [dev.db, `UPDATE offer_items SET status='pending', decided_at=NULL WHERE rowid IN (SELECT rowid FROM offer_items WHERE status='rejected' AND removed_at IS NULL AND out_of_scope=0 AND item_id=5 ORDER BY rowid DESC LIMIT 40)`]);
for (const [it, n] of [[4, 16], [3, 16], [1, 12]]) execFileSync('sqlite3', [dev.db, `UPDATE offer_items SET status='pending', decided_at=NULL WHERE rowid IN (SELECT rowid FROM offer_items WHERE status='rejected' AND removed_at IS NULL AND out_of_scope=0 AND item_id=${it} ORDER BY rowid DESC LIMIT ${n})`]);
const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/server.ts'], { stdio: 'ignore', env: { ...process.env, PORT: String(PORT), OLX_WATCH_DATA: tmp, OLX_WATCH_DB: dev.db, OLX_WATCH_SCHEDULE: 'off', OLX_WATCH_NO_ARCHIVE_WORKER: '1', BASE_URL: BASE, OLX_WATCH_BACKUPS: `${tmp}/backups`, OLX_WATCH_EXPORTS: `${tmp}/exports` } });
for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch {} await sleep(200); }
const cport = 9900 + Math.floor(Math.random() * 90);
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${cport}`, `--user-data-dir=${tmp}/prof`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
let ws, id = 0, wsDead = null; const pend = new Map(); const errors = [], failed = [];
for (let i = 0; i < 40; i++) { try { const t = await (await fetch(`http://127.0.0.1:${cport}/json`)).json(); ws = new WebSocket(t.find((x) => x.type === 'page').webSocketDebuggerUrl); break; } catch { await sleep(300); } }
await new Promise((r) => (ws.onopen = r));
// a dead/crashed Chrome must fail fast, not hang every pending and future CDP call forever (no onclose/onerror handling here used to mean a lost connection just sat waiting)
ws.onclose = ws.onerror = () => { wsDead ??= new Error('Chrome DevTools connection closed or crashed'); for (const p of pend.values()) { clearTimeout(p.timer); p.reject(wsDead); } pend.clear(); };
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { const p = pend.get(d.id); pend.delete(d.id); clearTimeout(p.timer); p.resolve(d); }
  else if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text);
  else if (d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') errors.push('console.error: ' + d.params.args.map((a) => a.value ?? a.description).join(' '));
  else if (d.method === 'Network.responseReceived' && d.params.response.status >= 400) failed.push(`${d.params.response.status} ${d.params.response.url.replace(BASE, '')}`); };
const send = (method, params = {}) => new Promise((resolve, reject) => {
  if (wsDead) return reject(wsDead);
  const i = ++id, timer = setTimeout(() => { pend.delete(i); reject(new Error(`CDP ${method} timed out after 15s (Chrome unresponsive)`)); }, 15000);
  pend.set(i, { resolve, reject, timer }); ws.send(JSON.stringify({ id: i, method, params }));
});
const ev = async (e) => { const r = (await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result; if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval failed'); return r.result?.value; };
await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
await send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1' });
await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
const api = async (p, o) => (await fetch(BASE + '/api' + p, o)).json();
const goto = async (hash) => { await send('Page.navigate', { url: `${BASE}/?e=${Date.now()}${hash}` }); await sleep(2200); await ev('window.confirm=()=>true; document.getElementById("installhint").innerHTML=""; 1'); };
/** Tap the element's center with a real touch; fails if another element would receive the tap (overlay). */
async function tap(selector, nth = 0) {
  const r = await ev(`(()=>{ const el=[...document.querySelectorAll(${JSON.stringify(selector)})][${nth}]; if(!el) return null; el.scrollIntoView({block:'center',behavior:'instant'}); const b=el.getBoundingClientRect(); const x=b.left+b.width/2, y=b.top+b.height/2; const top=document.elementFromPoint(x,y); return {x,y,hit: top===el||el.contains(top)||top?.closest?.(${JSON.stringify(selector)})===el, topEl: top? top.tagName+'.'+top.className : null}; })()`);
  if (!r) throw new Error('not found: ' + selector);
  if (!r.hit) throw new Error(`tap on ${selector} would hit ${r.topEl} (overlay!) at ${Math.round(r.x)},${Math.round(r.y)} ${await ev('JSON.stringify([innerWidth,innerHeight,scrollX,scrollY,document.documentElement.scrollWidth])')} rows=${await ev(`JSON.stringify([...document.querySelectorAll("[data-item]")].map(g=>[g.getBoundingClientRect().left|0,g.getBoundingClientRect().right|0,g.parentElement.getBoundingClientRect().right|0,[...g.querySelectorAll("button")].map(b=>b.innerText.trim()+":"+(b.getBoundingClientRect().right|0)).join(",")]))`)}`);
  await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: r.x, y: r.y }] }); await sleep(40);
  await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}
/** Poll until `selector` exists (or `timeoutMs` elapses) instead of a fixed sleep — the move sheet fills its body
 *  from an async `/move-targets` fetch, so a tap right after opening it can race that network round trip
 *  (observed in CI: the "Moved chip" tests occasionally find the sheet still showing its loading skeleton). */
async function waitFor(selector, timeoutMs = 4000, interval = 80) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) { if (await ev(`!!document.querySelector(${JSON.stringify(selector)})`)) return true; await sleep(interval); }
  return false;
}
const results = [];
const step = async (name, fn) => { const e0 = errors.length, f0 = failed.length; try { const note = await fn(); results.push([note?.startsWith?.('FAIL') ? 'FAIL' : 'PASS', name, note ?? '', errors.slice(e0).concat(failed.slice(f0)).join(' | ')]); } catch (e) { results.push(['FAIL', name, e.message, errors.slice(e0).concat(failed.slice(f0)).join(' | ')]); } };
const status = async (item, oid) => (await api(`/items/${item}/offers?view=${'pending'}`)).find((o) => o.id === oid) ? 'pending' : (await api(`/items/${item}/offers?view=rejected`)).find((o) => o.id === oid) ? 'rejected' : (await api(`/items/${item}/offers?view=approved`)).find((o) => o.id === oid) ? 'approved' : 'other';
const ov = await api('/overview?range=24h');
const items = ov.items.filter((i) => i.counts.pending > 6).sort((a, b) => a.counts.pending - b.counts.pending);
const A = items[0], B = items[1] ?? items[0];
await goto('#/'); await ev("localStorage.setItem('olxw.inbox','list')"); await sleep(5000); // let the service worker install and take control
await step('service worker controls the page', async () => ((await ev('!!navigator.serviceWorker.controller')) ? 'ok' : 'FAIL no controller'));

await step('Inbox: tap Reject on the first card', async () => {
  await goto('#/inbox'); const oid = await ev(`document.querySelector('.offer').dataset.oid`); const item = await ev(`document.querySelector('.offers[data-item]').dataset.item`);
  const n0 = await ev(`document.querySelectorAll('.offer').length`); await tap('.offer [data-d=rejected]'); await sleep(1200);
  const s = await status(item, oid), still = await ev(`!!document.querySelector('.offer[data-oid="${oid}"]')`);
  return s === 'rejected' && !still ? `server=rejected, card removed (${n0} cards before)` : `FAIL server=${s} cardStillShown=${still}`; });
await step('Inbox: rapid taps on consecutive cards (race with the leaving animation / redraw)', async () => {
  const oids = await ev(`(()=>{const c=document.querySelectorAll('.offer'); return c[0].dataset.oid+','+c[1].dataset.oid})()`);
  const item = await ev(`document.querySelector('.offers[data-item]').dataset.item`); const [o1, o2] = oids.split(','); const same = (await api(`/items/${item}/offers?view=pending`)).some((o) => o.id === o2);
  await tap(`.offer[data-oid="${o1}"] [data-d=rejected]`); await sleep(60); await tap(`.offer[data-oid="${o2}"] [data-d=rejected]`); await sleep(1500);   // by id: the list reflows while the first card leaves
  const s1 = await status(item, o1), s2 = await status(item, o2);
  return s1 === 'rejected' && s2 === 'rejected' ? 'both rejected' : `FAIL ${o1}=${s1} ${o2}=${s2}`; });
await step(`Item #${B.id} Pending tab: tap Reject`, async () => {
  await goto(`#/item/${B.id}/pending`); const oid = await ev(`document.querySelector('.offer').dataset.oid`);
  await tap('.offer [data-d=rejected]'); await sleep(1500); const s = await status(B.id, oid); return s === 'rejected' ? 'server=rejected' : `FAIL server=${s}`; });
await step(`Item #${B.id} Approved tab: approve then reject`, async () => {
  await goto(`#/item/${B.id}/pending`); const oid = await ev(`document.querySelector('.offer').dataset.oid`); await tap('.offer [data-d=approved]'); await sleep(1500);
  const s1 = await status(B.id, oid); await goto(`#/item/${B.id}/approved`); await tap(`.offer[data-oid="${oid}"] [data-d=rejected]`); await sleep(1500);
  const s2 = await status(B.id, oid); return s1 === 'approved' && s2 === 'rejected' ? 'approved -> rejected' : `FAIL ${s1} -> ${s2}`; });
await step('Offer page: Tracked-as Reject', async () => {
  const l = (await api(`/items/${A.id}/offers?view=pending`))[0]; await goto(`#/offer/${l.id}`); await sleep(1500); await tap(`[data-item="${A.id}"] [data-d=rejected]`); await sleep(2500);
  const s = await status(A.id, l.id); return s === 'rejected' ? 'server=rejected' : `FAIL server=${s}`; });
await step('Move, then reject in the target (inbox)', async () => {
  const src = items[0], dst = (await api(`/items/${src.id}/move-targets`))[0]; const l = (await api(`/items/${src.id}/offers?view=pending`))[0];
  await goto('#/inbox'); await send('Runtime.evaluate', { expression: 'void 0' });
  const mv = await api(`/items/${src.id}/offers/${l.id}/move`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to_item: dst.id, mode: 'keep' }) });
  await goto(`#/item/${dst.id}/pending`); await tap(`.offer[data-oid="${l.id}"] [data-d=rejected]`); await sleep(1500);
  const s = await status(dst.id, l.id); return mv.ok && s === 'rejected' ? `moved to #${dst.id} then rejected` : `FAIL move=${mv.ok} server=${s}`; });
await step('Out of scope tab: reject', async () => {
  const it = items[0]; const l = (await api(`/items/${it.id}/offers?view=pending`))[0]; if (!l) return 'skip (nothing pending)';
  await api(`/items/${it.id}`).then(() => 0);
  // flag via a stricter filter then reject from the Out of scope tab
  await fetch(`${BASE}/api/items/${it.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ require_terms: 'zzzznomatch' }) }); await sleep(400);
  await goto(`#/item/${it.id}/scope`); const oid = await ev(`document.querySelector('.offer')?.dataset.oid`); if (!oid) return 'FAIL no out-of-scope cards';
  await tap('.offer [data-d=rejected]'); await sleep(1500); const s = (await api(`/items/${it.id}/offers?view=rejected`)).find((o) => o.id === oid) ? 'rejected' : 'not rejected'; return s === 'rejected' ? 'server=rejected' : 'FAIL ' + s; });
await step('Reject all pending (item tab)', async () => {
  await goto(`#/item/${A.id}/pending`); const n = (await api(`/items/${A.id}/offers?view=pending`)).length; if (n < 2) return 'skip';
  await tap('#rejall'); await sleep(2000); const left = (await api(`/items/${A.id}/offers?view=pending`)).length; return left === 0 ? `rejected ${n}` : `FAIL ${left} left`; });
await step('Move sheet open does not leave an overlay that blocks the next reject', async () => {
  await goto(`#/item/${B.id}/pending`); await tap('.offer [data-move]'); await sleep(900); await ev(`document.querySelector('#sheet [data-close]').click(); 1`); await sleep(400);
  const gone = await ev(`!document.getElementById('sheet')`); const oid = await ev(`document.querySelector('.offer').dataset.oid`);
  await tap('.offer [data-d=rejected]'); await sleep(1500); const s = await status(B.id, oid); return gone && s === 'rejected' ? 'ok' : `FAIL sheetGone=${gone} server=${s}`; });

/** Real touch drag: touchStart -> touchMove steps -> touchEnd (CDP). */
async function swipe(x0, y0, x1, y1, ms = 220, steps = 8) {
  await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y: y0 }] });
  for (let i = 1; i <= steps; i++) { await sleep(ms / steps); await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x0 + ((x1 - x0) * i) / steps, y: y0 + ((y1 - y0) * i) / steps }] }); }
  await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}
const geo = async (sel) => ev(`(()=>{const r=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return {x:r.left,y:r.top,w:r.width,h:r.height}})()`);
const D = items.find((i) => i.counts.pending > 12) ?? B;
await step('Inbox opens as a category grid with counts; tapping a category opens the deck', async () => {
  await ev("localStorage.removeItem('olxw.inbox')"); await goto('#/inbox'); await sleep(800);
  const cards = await ev(`document.querySelectorAll('.catcard').length`); const n = await ev(`document.querySelectorAll('.offer').length`);
  const sumI = await api('/inbox'); const noAll = await ev(`!document.querySelector('.catcard[href="#/inbox/deck/all"]') && !/All categories/.test(document.getElementById('app').innerText)`);
  if (!noAll || cards !== sumI.categories.length) return `FAIL tiles=${cards} categories=${sumI.categories.length} noAllTile=${noAll}`;
  const hdr = await ev(`(document.querySelector('#app .muted')||{}).innerText`); if (!new RegExp('^' + sumI.total + ' waiting').test(hdr || '')) return `FAIL header "${hdr}" vs total ${sumI.total}`;
  await goto('#/inbox/deck/all'); await sleep(900); const back = await ev('location.hash'); if (back !== '#/inbox') return `FAIL old all-deck URL -> ${back}`; await sleep(500);
  await tap(`.catcard[href="#/inbox/deck/${D.id}"]`); await sleep(2500);
  const live = await ev(`!!document.querySelector('.deck-live .dcard.d0')`); const dom = await ev(`document.querySelectorAll('.dcard').length`);
  return cards > 1 && n === 0 && live && dom <= 3 ? `${cards} category cards, deck shows ${dom} cards in the DOM` : `FAIL cards=${cards} offerCards=${n} live=${live} dom=${dom}`; });
await step('Deck: button approve / reject / undo hit the server', async () => {
  const o1 = await ev(`document.querySelector('.dcard.d0').dataset.oid`); await tap('[data-act=approve]'); await sleep(900);
  const o2 = await ev(`document.querySelector('.dcard.d0').dataset.oid`); await tap('[data-act=reject]'); await sleep(900);
  await sleep(1200); const s1 = await status(D.id, o1), s2 = await status(D.id, o2);
  await tap('[data-act=undo]'); await sleep(1500); const s3 = await status(D.id, o2);
  return s1 === 'approved' && s2 === 'rejected' && s3 === 'pending' ? 'approved, rejected, undo restored pending' : `FAIL ${s1}/${s2}/${s3}`; });
await step('Deck: cart button adds the card on screen to the shopping list without deciding or advancing it, and it shows up in the Shopping list tab', async () => {
  const oid = await ev(`document.querySelector('.dcard.d0').dataset.oid`);
  const before = await ev(`document.querySelector('[data-act=shortlist]').classList.contains('on')`);
  await tap('[data-act=shortlist]'); await sleep(900);
  const sameCard = (await ev(`document.querySelector('.dcard.d0').dataset.oid`)) === oid;
  const on = await ev(`document.querySelector('[data-act=shortlist]').classList.contains('on')`);
  const label = await ev(`document.querySelector('[data-act=shortlist]').getAttribute('aria-label')`);
  const inList = (await api(`/items/${D.id}/offers?view=shortlist`)).some((o) => o.id === oid);
  const stillPending1 = (await status(D.id, oid)) === 'pending';
  await tap('[data-act=shortlist]'); await sleep(900);   // toggle back off, leaving the deck/list as found
  const off = await ev(`document.querySelector('[data-act=shortlist]').classList.contains('on')`);
  const outOfList = !(await api(`/items/${D.id}/offers?view=shortlist`)).some((o) => o.id === oid);
  const stillPending2 = (await status(D.id, oid)) === 'pending';
  return !before && sameCard && on && /Remove from shopping list/.test(label || '') && inList && stillPending1 && !off && outOfList && stillPending2
    ? 'added to the shopping list (found in the Shopping list tab) without deciding the card; removed again on second tap'
    : `FAIL before=${before} sameCard=${sameCard} on=${on} label="${label}" inList=${inList} pending1=${stillPending1} off=${off} outOfList=${outOfList} pending2=${stillPending2}`; });
await step('Deck: swipe on the INFO area right = approve, left = reject; a photo drag never decides', async () => {
  const cur = () => ev(`document.querySelector('.dcard.d0').dataset.oid`);
  let g = await geo('.dcard.d0 .din'); const a = await cur(); await swipe(g.x + 60, g.y + 40, g.x + 320, g.y + 50); await sleep(1500);
  g = await geo('.dcard.d0 .din'); const b = await cur(); await swipe(g.x + 320, g.y + 40, g.x + 40, g.y + 40); await sleep(1500);
  const sa = await status(D.id, a), sb = await status(D.id, b);
  const photo = await geo('.dcard.d0 .dph'); const c = await cur(); const had = await ev(`document.querySelectorAll('.dcard.d0 .ddots i').length`);
  await swipe(photo.x + 320, photo.y + 100, photo.x + 40, photo.y + 100); await sleep(700);
  const sc = await status(D.id, c), same = (await cur()) === c;
  return sa === 'approved' && sb === 'rejected' && sc === 'pending' && same ? `info swipes decided; photo drag kept the card (${had} photos)` : `FAIL ${sa}/${sb}/${sc} sameCard=${same}`; });
await step('Deck: keyboard arrows decide; tapping the photo opens the viewer; edge-start drags are ignored', async () => {
  const c0 = await ev(`document.querySelector('.dcard.d0').dataset.oid`); await ev(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft'}))`); await sleep(1200);
  const s0 = await status(D.id, c0);
  const c1 = await ev(`document.querySelector('.dcard.d0').dataset.oid`); const g = await geo('.dcard.d0 .din'); await swipe(5, g.y + 40, 300, g.y + 40); await sleep(900); const c1b = await ev(`document.querySelector('.dcard.d0').dataset.oid`);
  const p = await geo('.dcard.d0 .dph'); await tap('.dcard.d0 .dph'); await sleep(600); const viewer = await ev(`!!document.getElementById('viewer')`); if (viewer) await ev(`document.querySelector('#viewer [data-x]').click(); 1`);
  return s0 === 'rejected' && c1 === c1b && (viewer || (await ev(`!document.querySelector('.dcard.d0 .dimg')`))) ? 'ok' : `FAIL left=${s0} edgeIgnored=${c1 === c1b} viewer=${viewer}`; });
await step('Deck: bulk reject by price — confirm actually rejects server-side, and undo restores all of them', async () => {
  // this is the exact path that used to vanish silently: deck.js enqueues {kind:'bulk',...} but nothing dispatched that kind, so the
  // POST went to .../offers/undefined/decision -> 404 -> treated as "offer gone" -> dropped, never applied, never surfaced. The sheet
  // still said "Rejected N" and closed, so a quick smoke test (open sheet, click filter, read the preview text) never caught it.
  // "pricier than 1 zł" matches virtually every real, priced pending offer — unlike "no price" / "year unknown", which depend on the fixture.
  const pv = await api(`/items/${D.id}/bulk-preview?price_gt=1`);
  await ev(`document.getElementById('dtools').click()`); await sleep(500);
  const n = await ev(`(()=>{const inp=document.getElementById('b-gt'); const b=document.querySelector('[data-bulk="gt"]'); if(!inp||!b) return -1; inp.value='1'; inp.dispatchEvent(new Event('input',{bubbles:true})); b.click(); return 1})()`); await sleep(900);
  const txt = await ev(`document.getElementById('bconfirm')?.innerText||''`);
  if (n !== 1) { await ev(`document.querySelector('#sheet [data-close]')?.click(); 1`); return `FAIL ${n} ${txt}`; }
  if (!pv.count) { await ev(`document.querySelector('#sheet [data-close]')?.click(); 1`); await sleep(300); return `skip: nothing matched (${txt.replace(/\n/g, ' ')})`; }
  await ev(`document.querySelector('#bconfirm [data-go]')?.click(); 1`);
  let rejected = false; for (let i = 0; i < 20 && !rejected; i++) { await sleep(300); rejected = (await Promise.all(pv.ids.map((id) => status(D.id, id)))).every((s) => s === 'rejected'); }
  if (!rejected) return `FAIL not all ${pv.count} offers were rejected server-side after confirming`;
  await tap('[data-act=undo]');
  let pending = false; for (let i = 0; i < 20 && !pending; i++) { await sleep(300); pending = (await Promise.all(pv.ids.map((id) => status(D.id, id)))).every((s) => s === 'pending'); }
  return pending ? `${pv.count} rejected and undone, confirmed server-side` : `FAIL undo did not restore all ${pv.count} offers to pending`; });

await step('Pull-to-refresh: a downward drag at the top of the Inbox refetches in place (no reload); not inside the deck', async () => {
  await goto('#/inbox'); await sleep(900); await ev(`window.__marker = 1; window.__fetches = 0; const f = window.fetch; window.fetch = (...a) => { if (String(a[0]).includes('/api/inbox')) window.__fetches++; return f(...a); }; 1`);
  await swipe(200, 150, 200, 460, 400, 12); await sleep(1500);
  const n = await ev('window.__fetches'), alive = await ev('window.__marker === 1'), txt = await ev(`document.querySelector('#ptr .txt')?.textContent`);
  await goto(`#/inbox/deck/${D.id}`); await sleep(1500); await ev(`window.__fetches = 0; const f = window.fetch; window.fetch = (...a) => { if (String(a[0]).includes('/api/inbox')) window.__fetches++; return f(...a); }; 1`);
  await swipe(200, 150, 200, 460, 400, 12); await sleep(1200); const dn = await ev('window.__fetches');
  return n >= 1 && alive && /Updated/.test(txt || '') && dn === 0 ? `refetched (${n}x), page not reloaded, indicator "${txt}"; deck ignored the pull` : `FAIL fetches=${n} alive=${alive} txt=${txt} deckFetches=${dn}`; });
await step('Sticky item header: compact bar slides in after scrolling, never covers or blocks the controls under it', async () => {
  await goto(`#/item/${B.id}/pending`); await sleep(1000); const before = await ev(`document.getElementById('ctx').classList.contains('on')`);
  await ev('window.scrollTo(0, 900)'); await sleep(500); const on = await ev(`document.getElementById('ctx').classList.contains('on')`);
  const oid = await ev(`document.querySelector('.offer').dataset.oid`);
  await ev(`document.querySelector('.offer').scrollIntoView({block:'start',behavior:'instant'})`); await sleep(200);
  const hit = await ev(`(()=>{const b=document.querySelector('.offer [data-d=rejected]').getBoundingClientRect(); const bar=document.getElementById('ctx').getBoundingClientRect(); const top=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2); return {clear: b.top >= bar.bottom - 1, hit: !!top && !top.closest('#ctx, header.top, .tabbar, #sheet'), dbg: JSON.stringify([Math.round(b.top), Math.round(b.bottom), Math.round(bar.bottom), top ? top.tagName + '.' + top.className : null, innerHeight])}})()`);
  await tap('.offer [data-d=rejected]'); await sleep(1500); const s = await status(B.id, oid);
  const jump = await ev(`document.getElementById('ctx-b').click(); 1`); await sleep(500); const sheet = await ev(`!!document.querySelector('#sheet .jrow')`); await ev(`document.querySelector('#sheet [data-close]')?.click(); 1`);
  return !before && on && hit.clear && hit.hit && s === 'rejected' && sheet ? 'bar hidden at top, visible when scrolled, controls reachable below it, jump menu opens' : `FAIL hiddenAtTop=${!before} onWhenScrolled=${on} clear=${hit.clear} hit=${hit.hit} ${hit.dbg} server=${s} jump=${sheet}`; });
await step('Archive page renders cards and filters; offer page shows the saved-copy panel', async () => {
  await goto('#/archive'); await sleep(1200); const n = await ev(`document.querySelectorAll('#arc-grid .offer').length`);
  await ev(`(()=>{const i=document.getElementById('arc-q'); i.value='zzzznomatchzzzz'; i.dispatchEvent(new Event('input',{bubbles:true})); return 1})()`); await sleep(900); const none = await ev(`document.querySelectorAll('#arc-grid .offer').length`);
  await ev(`(()=>{const i=document.getElementById('arc-q'); i.value=''; i.dispatchEvent(new Event('input',{bubbles:true})); return 1})()`); await sleep(900);
  if (!n) return 'skip (nothing approved in this copy)';
  const href = await ev(`document.querySelector('#arc-grid .offer').getAttribute('href')`); await goto(href); await sleep(1200);
  const panel = await ev(`/Saved copy|Archive incomplete/.test(document.body.innerText)`);
  return n > 0 && none === 0 && panel ? `${n} archive cards, search filters to 0, offer page has the saved-copy panel` : `FAIL cards=${n} afterSearch=${none} panel=${panel}`; });

await step('Move sheet: "+ New list…" creates a list from the offer and moves it in (prefilled name, one tap), with Undo', async () => {
  await ev("localStorage.setItem('olxw.inbox','list')"); await goto('#/inbox'); await sleep(900);
  const oid = await ev(`document.querySelector('.offer').dataset.oid`); const srcItem = await ev(`document.querySelector('.offers[data-item]').dataset.item`);
  await tap('.offer [data-move]'); await sleep(900);
  const pinned = await ev(`!!document.querySelector('#sheet [data-newlist]')`); await tap('#sheet [data-newlist]'); await sleep(900);
  const prefill = await ev(`document.getElementById('nl-name').value`), q = await ev(`document.getElementById('nl-query').value`);
  const name = 'E2E New List ' + Date.now() % 100000;
  await ev(`(()=>{const i=document.getElementById('nl-name'); i.value=${JSON.stringify(name)}; i.dispatchEvent(new Event('input',{bubbles:true})); return 1})()`);
  await tap('#sheet [data-go=keep]'); await sleep(2500);
  const items = await api('/items-lite'); const created = items.find((i) => i.name === name);
  const inNew = created ? (await api(`/items/${created.id}/offers?view=pending`)).some((o) => o.id === oid) : false; const inOld = (await api(`/items/${srcItem}/offers?view=pending`)).some((o) => o.id === oid);
  const toast = await ev(`document.querySelector('.toast')?.innerText.replace(/\\n/g,' ')`);
  return pinned && prefill.length > 1 && q === prefill && created && inNew && !inOld && /Undo/.test(toast || '') && /Open list/.test(toast || '') ? `prefilled "${prefill}", created "${name}", offer moved; toast: ${toast}` : `FAIL pinned=${pinned} prefill="${prefill}" created=${!!created} inNew=${inNew} inOld=${inOld} toast=${toast}`; });
await step('New list: duplicate name and empty name show an error and keep the sheet open (nothing created)', async () => {
  await goto('#/inbox'); await sleep(900); const n0 = (await api('/items-lite')).length; await tap('.offer [data-move]'); await sleep(800); await tap('#sheet [data-newlist]'); await sleep(700);
  const dup = (await api('/items-lite'))[0].name;
  await ev(`(()=>{const i=document.getElementById('nl-name'); i.value=${JSON.stringify(dup)}; i.dispatchEvent(new Event('input',{bubbles:true})); return 1})()`); await tap('#sheet [data-go=keep]'); await sleep(900);
  const err = await ev(`(()=>{const e=document.getElementById('nl-err'); return e && !e.hidden ? e.innerText : ''})()`), open = await ev(`!!document.getElementById('sheet')`);
  await ev(`(()=>{const i=document.getElementById('nl-name'); i.value=''; i.dispatchEvent(new Event('input',{bubbles:true})); return 1})()`); await tap('#sheet [data-go=keep]'); await sleep(500);
  const err2 = await ev(`document.getElementById('nl-err').innerText`); const n1 = (await api('/items-lite')).length;
  await ev(`document.querySelector('#sheet [data-close]')?.click(); 1`);
  return /already exists/.test(err) && open && /name/i.test(err2) && n1 === n0 ? 'duplicate + empty rejected, sheet stayed open, no item created' : `FAIL err="${err}" open=${open} err2="${err2}" items ${n0}->${n1}`; });
await step('Sorting: tap the sort control, order changes server-side, persists across reload, survives pull-to-refresh, reset works', async () => {
  const it = (await api('/overview?range=24h')).items.filter((i) => i.counts.pending > 8).sort((a, b) => b.counts.pending - a.counts.pending)[0]; await goto(`#/item/${it.id}/pending`); await sleep(900);
  const prices = () => ev(`[...document.querySelectorAll('.offer .pr')].map(e=>parseFloat(e.innerText.replace(/\\s/g,'').replace(',','.'))).filter(n=>!isNaN(n))`);
  const asc = (a) => a.every((v, i) => i === 0 || v >= a[i - 1]);
  const label0 = await ev(`document.getElementById('sort-b').innerText`);
  await tap('#sort-b'); await sleep(500); await tap('#sheet [data-k=price_asc]'); await sleep(1200);
  const p1 = await prices(), label1 = await ev(`document.getElementById('sort-b').innerText`);
  await goto(`#/item/${it.id}/pending`); await sleep(900); const p2 = await prices();
  await ev('window.scrollTo(0,0)'); await swipe(200, 150, 200, 470, 400, 12); await sleep(1500); const p3 = await prices();
  await tap('#sort-b'); await sleep(500); await tap('#sheet [data-reset]'); await sleep(1200); const label2 = await ev(`document.getElementById('sort-b').innerText`);
  return p1.length > 3 && asc(p1) && asc(p2) && asc(p3) && /Price/.test(label1) && /Newest/.test(label0) && /Newest/.test(label2) ? `${p1.length} cards ascending (${p1.slice(0, 4).join(', ')}…), same after reload and pull-to-refresh, reset -> ${label2}` : `FAIL asc=${asc(p1)}/${asc(p2)}/${asc(p3)} labels=${label0}|${label1}|${label2} n=${p1.length}`; });
await step('Pending numbers agree everywhere on the phone: deck decisions -> dashboard tile, tab badge, item chip, Inbox grid, Settings check; also after pull-to-refresh and a reload', async () => {
  const srv = async () => (await api('/counts-check')); const num = (t) => parseInt(String(t).replace(/\D/g, ''), 10);
  const shown = async () => ({ tile: num(await ev(`document.querySelector('.kpi.accent .v')?.innerText`)), tab: num(await ev(`document.getElementById('tab-pending')?.textContent || document.getElementById('nav-pending')?.textContent || '0'`)) });
  const before = await srv(); const cat0 = (await api('/inbox')).categories[0]; await goto(`#/inbox/deck/${cat0.id}`); await sleep(1500);
  for (let i = 0; i < 3; i++) { await tap('[data-act=reject]'); await sleep(500); }
  await tap('[data-act=approve]'); await sleep(2500);               // 4 decisions, still syncing or just landed
  await goto('#/'); await sleep(1800); const a = await shown(), s1 = await srv();
  await ev('window.scrollTo(0,0)'); await swipe(200, 150, 200, 470, 400, 12); await sleep(1800); const b = await shown();
  await goto('#/'); await sleep(1500); const c = await shown(), s2 = await srv();
  const chips = await ev(`[...document.querySelectorAll('.card-h .chip.pending')].reduce((n,e)=>n+parseInt(e.textContent)||n,0)`);
  await goto('#/inbox'); await sleep(1200); const grid = await ev(`[...document.querySelectorAll('.catgrid .cnt, .catgrid .n, .catgrid b')].length`);
  await goto('#/settings'); await sleep(1500); const note = await ev(`(document.getElementById('speed')?.innerText||'').split('\\n').find(l=>/^counts:/.test(l))||''`);
  return s1.consistent && s2.consistent && s1.pending === before.pending - 4 && a.tile === s1.pending && b.tile === s1.pending && c.tile === s1.pending && a.tab === Math.min(s1.pending, 99) && /consistent: yes/.test(note) ? `server ${before.pending} -> ${s1.pending}; dashboard tile ${a.tile}, after pull-to-refresh ${b.tile}, after reload ${c.tile}, tab badge ${a.tab}; Settings: ${note.slice(0, 60)}` : `FAIL server ${before.pending}->${s1.pending} consistent=${s1.consistent}/${s2.consistent} tile=${a.tile}/${b.tile}/${c.tile} tab=${a.tab} note="${note}"`; });
await step('Settings: all panels fill from one request; real tap on "Back up now" works and the panel refreshes', async () => {
  await goto('#/settings'); await sleep(800);
  const filled = await ev(`/saved copies/.test(document.getElementById('s-arch')?.innerText||'') && !document.querySelector('#sett [data-retry]') && !document.querySelector('#sett .swait') && /consistent: yes/.test(document.getElementById('speed').innerText)`);
  if (!filled) return 'FAIL panels not filled: ' + await ev(`document.getElementById('sett')?.innerText.slice(0,300)`);
  const calls = await ev(`performance.getEntriesByType('resource').filter(r=>/\\/api\\/(status|badge|archive\\/status|push\\/status|counts-check)(\\?|$)/.test(r.name)).length`);
  await tap('#bak-now'); let ok = false; for (let i = 0; i < 60 && !ok; i++) { await sleep(250); ok = await ev(`/Backup done/.test(document.getElementById('toasts').innerText) && /Last backup just now/.test(document.getElementById('s-arch').innerText)`); }
  return ok ? `filled; backup tapped and shown (old per-part calls on this page: ${calls})` : 'FAIL backup tap: ' + await ev(`document.getElementById('toasts').innerText + ' / ' + document.getElementById('s-arch').innerText.slice(0,200)`); });

// ---- Dashboard: reorder the tracked items (long-press drag, scroll safety, edit-mode arrows, persistence) ----
const dashIds = () => ev(`[...document.querySelectorAll('#cards [data-id]')].map(c=>+c.dataset.id)`);
const centerOf = (sel, nth = 0) => ev(`(()=>{const e=document.querySelectorAll(${JSON.stringify(sel)})[${nth}]; e.scrollIntoView({block:'center'}); const b=e.getBoundingClientRect(); return {x:b.left+b.width/2,y:b.top+b.height/2}})()`);
const serverOrder = async () => (await api('/overview?range=30d')).items.map((i) => i.id);
const settle = async () => { await ev('1'); for (let i = 0; i < 20; i++) { if (!(await ev(`!!document.getElementById('syncpill')`))) break; await sleep(300); } };
await step('Dashboard order: vertical scroll never lifts a card or opens an item', async () => {
  await ev("localStorage.removeItem('olxw.inbox')"); await goto('#/'); await sleep(1200);
  const before = await ev('location.hash'); const c = await centerOf('#cards [data-id] .big', 0); const y0 = await ev('scrollY');
  await swipe(c.x, c.y, c.x, c.y - 140, 160, 8); await sleep(500);
  const lifted = await ev(`!!document.querySelector('.ord-lift')`), hash = await ev('location.hash'), y1 = await ev('scrollY');
  return !lifted && hash === before && y1 > y0 ? `scrolled ${y1 - y0}px, no card lifted, still ${hash}` : `FAIL lifted=${lifted} hash=${hash} scroll ${y0}->${y1}`; });
await step('Dashboard order: long-press then drag a card to another place, drop does not open the item, order persists after reload', async () => {
  await goto('#/'); await sleep(1200); const ids0 = await dashIds(); if (ids0.length < 3) return 'skip (needs 3 items)';
  const c0 = await centerOf('#cards [data-id] .big', 0); await ev('window.scrollTo(0,0)'); const a = await centerOf('#cards [data-id] .big', 0);
  await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: a.x, y: a.y }] }); await sleep(450);
  const armed = await ev(`!!document.querySelector('.ord-card.ord-armed')`); await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: a.x, y: a.y + 12 }] }); await sleep(120);
  const lifted = armed && await ev(`!!document.querySelector('.ord-lift') && !!document.querySelector('.ord-ph')`);
  const t = await centerOf('#cards [data-id]', 2); await ev('1'); const a2 = await ev(`(()=>{const e=document.querySelector('.ord-lift').getBoundingClientRect(); return {x:e.left+e.width/2,y:e.top+60}})()`);
  const dy = t.y - a.y; for (let i = 1; i <= 10; i++) { await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: a.x, y: Math.min(800, Math.max(60, a.y + (dy * i) / 10)) }] }); await sleep(30); }
  await sleep(250); const mid = await ev(`document.querySelectorAll('#cards .ord-card').length`);
  await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await sleep(900);
  const ids1 = await dashIds(), hash = await ev('location.hash'); await settle(); await sleep(600);
  const srv = await serverOrder(); await goto('#/'); await sleep(1200); const ids2 = await dashIds();
  const moved = ids1[0] !== ids0[0] && ids1.length === ids0.length, same = JSON.stringify(ids1) === JSON.stringify(srv) && JSON.stringify(ids2) === JSON.stringify(srv);
  void c0; void a2; void mid;
  return lifted && moved && same && /^#\/?$/.test(hash) ? `lifted after 450 ms, order ${ids0.join(',')} -> ${ids1.join(',')}, no navigation, server+reload agree` : `FAIL lifted=${lifted} moved=${moved} same=${same} hash=${hash} ids0=${ids0} ids1=${ids1} srv=${srv} ids2=${ids2}`; });
await step('Dashboard order: Edit order mode with arrow buttons, Reset order restores the standard order', async () => {
  await goto('#/'); await sleep(1200); const ids0 = await dashIds(); await tap('#ord-edit'); await sleep(300);
  const handles = await ev(`[...document.querySelectorAll('.ord-ctl')].every(e=>getComputedStyle(e).display!=='none')`);
  await tap('#cards [data-id] .ord-dn', 0); await sleep(500); const ids1 = await dashIds(); await tap('#cards [data-id] .ord-up', 1); await sleep(500); const ids2 = await dashIds();
  await tap('#ord-edit'); await sleep(300); const done = await ev(`document.getElementById('ord-edit').textContent`); await settle(); await sleep(500); const srv = await serverOrder();
  const resetVisible = await ev(`!document.getElementById('ord-reset').hidden`); await tap('#ord-reset'); await sleep(1500); const idsR = await dashIds(), srvR = await serverOrder();
  const down = ids1[1] === ids0[0] && ids1[0] === ids0[1], back = JSON.stringify(ids2) === JSON.stringify(ids0), std = JSON.stringify(idsR) === JSON.stringify([...idsR].sort((x, y) => x - y)) && JSON.stringify(srvR) === JSON.stringify(idsR);
  return handles && down && back && done === 'Edit order' && JSON.stringify(srv) === JSON.stringify(ids2) && resetVisible && std ? `arrows moved ${ids0.slice(0, 2)} -> ${ids1.slice(0, 2)} -> ${ids2.slice(0, 2)}, Done leaves edit mode, reset -> ${idsR.join(',')}` : `FAIL handles=${handles} down=${down} back=${back} done=${done} resetVisible=${resetVisible} std=${std} srv=${srv} ids2=${ids2}`; });
await step('Order does not disturb counts: counts-check stays consistent', async () => { const cc = await api('/counts-check'); return cc.consistent ? 'consistent' : 'FAIL ' + JSON.stringify(cc.parts); });

// ---- Dashboard pull-to-refresh ----
const hookFetch = `window.__marker = 1; window.__ov = 0; window.__bg = 0; if (!window.__hooked) { window.__hooked = 1; const f = window.fetch; window.fetch = (...a) => { const u = String(a[0]); if (u.includes('/api/overview')) { window.__ov++; if (a[1]?.cache === 'no-cache') window.__bg++; } return f(...a); }; } 1`;
const pullY = () => ev(`(()=>{const r=document.querySelector('#app h1').getBoundingClientRect(); return Math.round(r.top + r.height / 2)})()`);   // the page title: not a pill, chart or control
const tileN = async () => parseInt(await ev(`document.querySelector('.kpi.accent .v')?.innerText`), 10);
await step('Dashboard pull-to-refresh: a pull at the top refetches live (a changed count appears), in place, keeps scroll/order/range', async () => {
  const cand = (await api('/overview?range=30d')).items.find((i) => i.counts.pending > 2); const offers = await api(`/items/${cand.id}/offers?view=pending`);
  await ev(`localStorage.setItem('olxw.range','7d')`); await goto('#/'); await sleep(1500); await ev(hookFetch);
  const t0 = await tileN(), ids0 = await dashIds(), range0 = await ev(`document.querySelector('#range .on')?.dataset.r`);
  await fetch(`${BASE}/api/items/${cand.id}/offers/${offers[0].id}/decision`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'rejected' }) });   // changed on the Mac, not through this phone
  await swipe(200, await pullY(), 200, (await pullY()) + 320, 400, 12); await sleep(300); const mid = await ev(`document.querySelector('#ptr .txt')?.textContent`); await sleep(1700);
  const t1 = await tileN(), ids1 = await dashIds(), n = await ev('window.__ov'), live = await ev('window.__bg'), alive = await ev('window.__marker === 1'), txt = await ev(`document.querySelector('#ptr .txt')?.textContent`), range1 = await ev(`document.querySelector('#range .on')?.dataset.r`);
  const pills = await ev(`document.querySelectorAll('#stalepill').length`), sc = await ev('scrollY');
  return t1 === t0 - 1 && alive && n >= 1 && live >= 1 && /Updated/.test(txt || '') && JSON.stringify(ids0) === JSON.stringify(ids1) && range1 === range0 && pills === 0 && sc === 0 ? `pending ${t0} -> ${t1}, ${n} live overview read(s), indicator "${mid}" then "${txt}", order and range ${range1} kept, no reload, no second pill` : `FAIL tile ${t0}->${t1} reads=${n}/${live} alive=${alive} txt=${txt} order=${JSON.stringify(ids0) === JSON.stringify(ids1)} range ${range0}->${range1} pills=${pills} scroll=${sc}`; });
await step('Dashboard pull-to-refresh: nothing happens when scrolled, in Edit order mode, or when the pull starts on a chart or range pill', async () => {
  await goto('#/'); await sleep(1500); await ev(hookFetch); const res = [];
  await ev('window.scrollTo(0, 500)'); await sleep(300); await swipe(200, 200, 200, 520, 300, 10); await sleep(1200); res.push(['scrolled', await ev('window.__ov')]);
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 1800, deviceScaleFactor: 3, mobile: true }); await ev('window.scrollTo(0,0)'); await sleep(500); const chartY = await ev(`(()=>{const r=document.querySelector('#idx .chart, #idx')?.getBoundingClientRect(); return r && r.top > 100 && r.bottom < innerHeight - 60 ? r.top + r.height / 2 : null})()`);
  if (chartY) { await swipe(200, chartY, 200, chartY + 320, 400, 12); await sleep(1200); res.push(['chart', await ev('window.__ov')]); }
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true }); await sleep(300);
  const pillY = await ev(`(()=>{const r=document.querySelector('#range')?.getBoundingClientRect(); return r && r.top > 60 && r.bottom < innerHeight ? r.top + r.height / 2 : null})()`);
  if (pillY) { await swipe(60, pillY, 60, pillY + 300, 400, 12); await sleep(1200); res.push(['pill', await ev('window.__ov')]); }
  await ev(`document.getElementById('ord-edit').click(); window.scrollTo(0,0); 1`); await sleep(400); await swipe(200, await pullY(), 200, (await pullY()) + 320, 400, 12); await sleep(1200); res.push(['edit mode', await ev('window.__ov')]);
  await ev(`document.getElementById('ord-edit').click(); 1`);
  const bad = res.filter(([, n]) => n !== 0); return bad.length === 0 ? `no refetch for: ${res.map(([k]) => k).join(', ')}${chartY ? '' : ' (chart below the fold: skipped)'}` : `FAIL refetched on ${JSON.stringify(bad)}`; });
await step('Dashboard pull-to-refresh: a pull that starts on a card never lifts it; long-press still lifts; scrolling still works', async () => {
  await goto('#/'); await sleep(1500); await ev(hookFetch); await ev('window.scrollTo(0,0)');
  const c = await centerOf('#cards [data-id] .big', 0); const y0 = await ev('scrollY'); await ev('window.scrollTo(0,0)');
  const lifted = []; await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 200, y: 200 }] });
  for (let i = 1; i <= 8; i++) { await sleep(25); await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 200, y: 200 + i * 22 }] }); lifted.push(await ev(`!!document.querySelector('.ord-lift')`)); }
  await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await sleep(1500);
  const a = await centerOf('#cards [data-id] .big', 0); await ev('window.scrollTo(0,0)'); const a2 = await centerOf('#cards [data-id] .big', 0); void c; void y0; void a;
  await ev(`document.getElementById('ptr')?.classList.remove('armed'); 1`); await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: a2.x, y: a2.y }] }); await sleep(450); const lifted2 = await ev(`!!document.querySelector('.ord-card.ord-armed')`);
  const mvPulled = await ev(`document.getElementById('ptr')?.classList.contains('armed') && !document.querySelector('.ord-lift')`); await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await sleep(900);
  const ov = await ev('window.__ov');
  return !lifted.some(Boolean) && lifted2 && !mvPulled ? `pulling from a card: never lifted; held 450 ms: armed for drag (no pull armed); ${ov} overview reads during these` : `FAIL liftedDuringPull=${lifted.some(Boolean)} liftedAfterHold=${lifted2} armed=${mvPulled}`; });
await step('Archive, Settings and the offer page pull to refresh too', async () => {
  const out = [];
  for (const [name, hash, sel] of [['archive', '#/archive', '/api/archive'], ['settings', '#/settings', '/api/status'], ['offer', `#/offer/${(await api('/archive?limit=1'))[0]?.id ?? (await api(`/items/${B.id}/offers?view=approved`))[0]?.id}`, '/api/offers/']]) {
    await goto(hash); await sleep(1800); await ev(`window.__n = 0; if (!window.__h2) { window.__h2 = 1; const f = window.fetch; window.fetch = (...a) => { if (String(a[0]).includes(${JSON.stringify(sel)})) window.__n++; return f(...a); }; } 1`);
    await ev('window.scrollTo(0,0)'); await swipe(200, await pullY(), 200, (await pullY()) + 320, 400, 12); await sleep(2200); const n = await ev('window.__n'), txt = await ev(`document.querySelector('#ptr .txt')?.textContent`); out.push(`${name}: ${n} refetch, "${txt}"`);
    if (!(n >= 1) || !/Updated/.test(txt || '')) return 'FAIL ' + out.join(' | ');
  }
  return out.join(' | '); });
await step('Dashboard pull-to-refresh: offline shows the retry toast and keeps the page', async () => {
  await goto('#/'); await sleep(1500); await send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  const before = await ev(`document.querySelectorAll('#cards [data-id]').length`); await swipe(200, await pullY(), 200, (await pullY()) + 320, 400, 12); await sleep(2500);
  const toast = await ev(`[...document.querySelectorAll('.toast')].map(t=>t.innerText).join(' | ')`), after = await ev(`document.querySelectorAll('#cards [data-id]').length`);
  await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }); await sleep(500);
  return after === before && /Retry/.test(toast) ? `page kept (${after} cards), toast: ${toast.replace(/\n/g, ' ')}` : `FAIL cards ${before}->${after} toast="${toast}"`; });

// ---- moved chip: tap it to move the offer back to where it came from (or elsewhere) ----
const postJ = (path, body) => fetch(BASE + '/api' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
const where = async (oid) => (await api(`/offers/${oid}`)).links.map((l) => `${l.item_id}:${l.status}${l.moved_from ? '<' + l.moved_from : ''}`).join(',');
const movedSetup = async (_from, to, n = 1) => { const ov = (await api('/overview?range=30d')).items.filter((x) => x.id !== to && x.counts.pending > 0).sort((a, b) => b.counts.pending - a.counts.pending)[0]; const offs = (await api(`/items/${ov.id}/offers?view=pending`)).slice(0, n); const out = []; for (const o of offs) { const r = await postJ(`/items/${ov.id}/offers/${o.id}/move`, { to_item: to, mode: 'keep' }); out.push({ oid: o.id, move: r.move_id, from: ov.id, fromName: ov.name }); } return out; };
const E1 = items.find((i) => i.id !== D.id && i.id !== A.id) ?? B;
await step('Moved chip, destination item tab: tap chip -> "Move back" -> offer is back in the origin item; toast Undo moves it here again', async () => {
  const [m] = await movedSetup(D.id, E1.id); await goto(`#/item/${E1.id}/pending`); await sleep(1300);
  const hasChip = await ev(`!!document.querySelector('.offer[data-oid="${m.oid}"] [data-unmove]')`); const label = await ev(`document.querySelector('.offer[data-oid="${m.oid}"] [data-unmove]')?.textContent`);
  await tap(`.offer[data-oid="${m.oid}"] [data-unmove]`); await waitFor('#sheet .mrow, #sheet .muted');
  const origin = await ev(`document.querySelector('#sheet .mrow.origin .mn')?.innerText`);
  await tap('#sheet .mrow.origin [data-back]'); await sleep(1500);
  const w1 = await where(m.oid), toast = await ev(`document.querySelector('.toast')?.innerText.replace(/\\n/g,' ')`);
  await tap('.toast .btn:not(a)'); await sleep(1500); const w2 = await where(m.oid);
  return hasChip && /moved from/i.test(label) && /↩/.test(origin) && w1 === `${m.from}:pending` && /Moved back/.test(toast) && w2 === `${E1.id}:pending<${m.from}` ? `chip "${label}", sheet origin "${origin.replace(/\n/g, ' ')}", back -> ${w1}, Undo -> ${w2}` : `FAIL chip=${hasChip} label=${label} origin=${origin} w1=${w1} toast=${toast} w2=${w2}`; });
await step('Moved chip, Inbox list view: same one-tap move back', async () => {
  const [m] = await movedSetup(D.id, E1.id); await ev("localStorage.setItem('olxw.inbox','list')"); await goto('#/inbox'); await sleep(1500);
  const has = await ev(`!!document.querySelector('.offer[data-oid="${m.oid}"] [data-unmove]')`); if (!has) return `FAIL no chip in the Inbox list for ${m.oid}`;
  await tap(`.offer[data-oid="${m.oid}"] [data-unmove]`); await waitFor('#sheet .mrow, #sheet .muted'); await tap('#sheet .mrow.origin [data-back]'); await sleep(1500);
  const w = await where(m.oid); await ev("localStorage.removeItem('olxw.inbox')");
  return w === `${m.from}:pending` ? `moved back from the Inbox list -> ${w}` : `FAIL ${w}`; });
await step('Moved chip, swipe deck: chip on the card, tap it, move back, deck advances (no new swipe direction)', async () => {
  const [m] = await movedSetup(D.id, E1.id); await goto(`#/inbox/deck/${E1.id}`); await sleep(1800);
  const top = await ev(`document.querySelector('.dcard.d0')?.dataset.oid`); const ids = (await api(`/items/${E1.id}/deck?sort=new&limit=24`)).offers.map((o) => o.id);
  if (!ids.includes(m.oid)) return `skip (moved offer not in the first deck page: ${ids.length})`;
  // bring the moved card to the top by deciding the ones above it through the API-free path: use the deck sort that puts newest first and just walk with approve until our card is on top
  for (let i = 0; i < 40 && (await ev(`document.querySelector('.dcard.d0')?.dataset.oid`)) !== m.oid; i++) { await tap('[data-act=reject]'); await sleep(450); }
  const onTop = (await ev(`document.querySelector('.dcard.d0')?.dataset.oid`)) === m.oid; if (!onTop) return 'FAIL moved card never reached the top';
  const chip = await ev(`document.querySelector('.dcard.d0 [data-unmove]')?.innerText`); await tap('.dcard.d0 [data-unmove]'); await waitFor('#sheet .mrow, #sheet .muted');
  const origin = await ev(`document.querySelector('#sheet .mrow.origin .mn')?.innerText`); await tap('#sheet .mrow.origin [data-back]'); await sleep(1500);
  const w = await where(m.oid), next = await ev(`document.querySelector('.dcard.d0')?.dataset.oid`);
  void top; return /moved from/i.test(chip) && /↩/.test(origin) && w === `${m.from}:pending` && next !== m.oid ? `deck chip "${chip}", moved back -> ${w}, deck advanced` : `FAIL chip=${chip} origin=${origin} w=${w} next=${next}`; });
await step('Moved chip: "move elsewhere" still lists the other items and the counts stay consistent', async () => {
  const [m] = await movedSetup(D.id, E1.id); await goto(`#/item/${E1.id}/pending`); await sleep(1300); await tap(`.offer[data-oid="${m.oid}"] [data-unmove]`); await waitFor('#sheet .mrow, #sheet .muted');
  const rows = await ev(`document.querySelectorAll('#sheet .mrow:not(.origin)').length`), dupOrigin = await ev(`[...document.querySelectorAll('#sheet .mrow:not(.origin) .mn')].some(e=>e.innerText.trim()===${JSON.stringify(m.fromName)})`);
  await ev(`document.querySelector('#sheet [data-close]')?.click(); 1`); const cc = await api('/counts-check');
  return rows >= 1 && !dupOrigin && cc.consistent ? `${rows} other targets, origin not repeated, counts consistent` : `FAIL rows=${rows} dupOrigin=${dupOrigin} consistent=${cc.consistent}`; });

// ---- wizard: OLX make/model attributes (cascading: make = category, then model, then local generation preset) ----
await step('Wizard: Land Rover item shows OLX models, a model + generation chip sets the filters, saving stores them and flags non-matching offers out of scope (nothing deleted)', async () => {
  const lr = (await api('/overview?range=30d')).items.find((i) => /discovery/i.test(i.name)); if (!lr) return 'skip (no Discovery item in this copy)';
  await goto(`#/item/${lr.id}/edit`); await sleep(2000);
  const chipsN = await ev(`document.querySelectorAll('#w-attrs [data-attr-pick="model"]').length`), label = await ev(`document.querySelector('#w-attrs [data-attr="model"] b')?.innerText`);
  const noSport = await ev(`[...document.querySelectorAll('#w-attrs [data-attr-pick="model"]')].some(c=>/Discovery Sport/.test(c.innerText))`);
  if (!(await ev(`!!document.querySelector('#w-attrs [data-attr-pick="model"][data-v="discovery"].on')`))) { await tap('#w-attrs [data-attr-pick="model"][data-v="discovery"]'); await sleep(400); }   // (the real item may already have the filter)
  const gens = await ev(`document.querySelectorAll('#w-attrs [data-gen]').length`); await tap('#w-attrs [data-gen="3"]'); await sleep(500);
  const yr = await ev(`document.getElementById('w-ymin').value + '-' + document.getElementById('w-ymax').value`), picked = await ev(`document.querySelector('#w-attrs [data-gen].on')?.innerText`);
  await tap('#w-save'); await sleep(2500);
  const it = (await api(`/items/${lr.id}`)).item; const af = JSON.parse(it.attr_filters || 'null');
  const counts = await api('/counts-check');
  return chipsN >= 8 && label === 'Model' && noSport && gens === 5 && yr === '2009-2016' && /LR4/.test(picked) && af?.model?.[0] === 'discovery' && it.generation && it.year_min === 2009 && it.year_max === 2016 && counts.consistent
    ? `${chipsN} OLX model chips, generation preset ${picked.trim()} -> years ${yr}, stored ${it.attr_filters}, counts consistent` : `FAIL chips=${chipsN} label=${label} sport=${noSport} gens=${gens} yr=${yr} picked=${picked} stored=${it.attr_filters} gen=${it.generation} ${it.year_min}-${it.year_max} cc=${counts.consistent}`; });

// ---- regression (owner: "tap to open the item does not work"): a stationary press of ANY duration is a tap, a real drag is not ----
await step('Dashboard tile: a stationary touch of 0-600 ms always opens the item (click never swallowed); Edit order is not sticky', async () => {
  const X = (await api('/overview?range=30d')).items[0]; const out = [];
  for (const hold of [0, 150, 250, 300, 350, 500, 600]) {
    await goto('#/'); await sleep(1100); const c = await centerOf(`#cards [data-id="${X.id}"] a.t`); const st = await ev('1');
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: c.x, y: c.y }] }); if (hold) await sleep(hold); await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await sleep(900);
    const hash = await ev('location.hash'), lifted = await ev(`!!document.querySelector('.ord-lift')`); out.push(`${hold}ms:${/^#\/item\/\d+/.test(hash) && !lifted ? 'opens' : 'FAIL ' + hash}`); void st;
  }
  await goto('#/'); await sleep(1100); const editOn = await ev(`document.getElementById('cards').classList.contains('ord-edit')`), done = await ev(`document.getElementById('ord-edit').textContent`);
  const bad = out.filter((x) => !x.endsWith('opens'));
  return !bad.length && !editOn && done === 'Edit order' ? out.join(' ') + '; Edit order off after reload' : `FAIL ${out.join(' ')} editOn=${editOn} btn=${done}`; });
await step('Dashboard tile: a stationary hold in Edit order mode does not open anything or break taps; the handle drags at once; Done leaves the mode', async () => {
  await goto('#/'); await sleep(1100); await tap('#ord-edit'); await sleep(300); const lab = await ev(`document.getElementById('ord-edit').textContent`);
  const X = (await api('/overview?range=30d')).items[0]; const c = await centerOf(`#cards [data-id="${X.id}"] .ord-h`);
  await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: c.x, y: c.y }] }); await sleep(120); const liftedNow = await ev(`!!document.querySelector('.ord-lift')`);
  await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await sleep(600); const stuck = await ev(`!!document.querySelector('.ord-lift') || document.body.classList.contains('ord-dragging')`);
  await tap('#ord-edit'); await sleep(300); const back = await ev(`document.getElementById('ord-edit').textContent`), editOff = await ev(`!document.getElementById('cards').classList.contains('ord-edit')`);
  await tap(`#cards [data-id="${X.id}"] a.t`); await sleep(900); const hash = await ev('location.hash');
  return lab === 'Done' && liftedNow && !stuck && back === 'Edit order' && editOff && /^#\/item\//.test(hash) ? 'Done visible, handle lifts at once, release without moving leaves no drag state, Done exits, tile opens again' : `FAIL lab=${lab} liftedNow=${liftedNow} stuck=${stuck} back=${back} editOff=${editOff} hash=${hash}`; });
// ---- item opened from its Dashboard tile: price high to low by default, never over an owner-chosen sort ----
await step('Dashboard tile -> item page opens sorted by price high to low (fresh item); owner-chosen sort wins; other entry points keep the usual default', async () => {
  const cands = (await api('/overview?range=30d')).items.filter((i) => i.counts.pending > 1).sort((a, b) => b.counts.pending - a.counts.pending); if (cands.length < 2) return 'skip (needs 2 items with pending offers)';
  const [X, Y] = cands; const prices = () => ev(`[...document.querySelectorAll('.offer .pr')].map(e=>parseFloat(e.textContent.replace(/\\s/g,'').replace(',','.'))).filter(n=>!isNaN(n))`);
  const desc = (a) => a.length >= 2 && a.every((v, i) => i === 0 || v <= a[i - 1]), asc = (a) => a.length >= 2 && a.every((v, i) => i === 0 || v >= a[i - 1]);
  const stored = (id) => ev(`Object.keys(localStorage).filter(k=>k.startsWith('olxw.sort.item.${id}.'))`);
  await goto('#/'); await ev(`for (const id of [${X.id}, ${Y.id}]) for (const t of ['pending','approved','rejected','removed','scope']) localStorage.removeItem('olxw.sort.item.' + id + '.' + t); sessionStorage.clear(); 1`); await goto('#/'); await sleep(1200);
  await tap(`#cards [data-id="${X.id}"] a.t`); await sleep(1800);
  const l1 = await ev(`document.getElementById('sort-b')?.innerText`), p1 = await prices(), st1 = await stored(X.id);
  // the default lives for the whole visit: other tabs of the same item (bigger lists) show it too
  const big = (await api('/overview?range=30d')).items.sort((a, b) => b.counts.active_approved - a.counts.active_approved)[0]; await ev(`for (const t of ['approved']) localStorage.removeItem('olxw.sort.item.${big.id}.' + t); sessionStorage.clear(); 1`); await goto('#/'); await sleep(1200);
  await tap(`#cards [data-id="${big.id}"] a.t`); await sleep(1500); await ev(`location.hash = '#/item/${big.id}/approved'; 1`); await sleep(1800);
  const lb = await ev(`document.getElementById('sort-b')?.innerText`), pb = await prices();
  // owner-chosen sort (stored) beats the tile default, from the tile as well
  await ev(`localStorage.setItem('olxw.sort.item.${Y.id}.pending', 'price_asc'); 1`); await goto('#/'); await sleep(1200); await tap(`#cards [data-id="${Y.id}"] a.t`); await sleep(1800);
  const l2 = await ev(`document.getElementById('sort-b')?.innerText`), p2 = await prices();
  // other entry points: jump to the item (hash change, like the jump menu / Open list / back-forward) without tapping its tile -> usual default (Newest)
  await ev(`localStorage.removeItem('olxw.sort.item.${Y.id}.pending'); sessionStorage.clear(); location.hash = '#/item/${X.id}/pending'; 1`); await goto('#/'); await ev(`location.hash = '#/item/${X.id}/pending'; 1`); await sleep(1800);
  const l3 = await ev(`document.getElementById('sort-b')?.innerText`);
  // picking a sort explicitly persists and wins afterwards, tile or not
  await tap('#sort-b'); await sleep(500); await tap('#sheet [data-k=price_desc]'); await sleep(1000); const st4 = await stored(X.id);
  await goto('#/'); await sleep(1200); await tap(`#cards [data-id="${X.id}"] a.t`); await sleep(1800); const l4 = await ev(`document.getElementById('sort-b')?.innerText`);
  return /Price ↓/.test(lb) && desc(pb) && pb.length >= 8 && /Price ↓/.test(l1) && desc(p1) && st1.length === 0 && /Price ↑/.test(l2) && asc(p2) && /Newest/.test(l3) && st4.length === 1 && /Price ↓/.test(l4) ? `tile default "${l1.trim()}" (${p1.length} cards descending, nothing stored); same visit, approved tab: ${pb.length} cards descending; stored sort won: "${l2.trim()}"; other entry: "${l3.trim()}"; explicit pick persisted (${st4}); tile again: "${l4.trim()}"` : `FAIL approved=${lb} ${pb.length} ${desc(pb)} p1=${JSON.stringify(p1.slice(0, 8))} p2=${JSON.stringify(p2.slice(0, 8))} l1=${l1} desc=${desc(p1)} stored1=${st1} l2=${l2} asc=${asc(p2)} l3=${l3} st4=${st4} l4=${l4}`; });

// ---- deck end screen: "Tune this item" -> Edit search on Filters with Exclude focused, suggestions from this session's rejects, back to the deck after saving ----
await step('Deck end screen: Tune this item opens Filters with Exclude focused and suggests words from the session rejects; saving applies scope-change rules and returns to the deck', async () => {
  const cands = (await api('/overview?range=30d')).items.filter((i) => i.counts.pending >= 2 && i.counts.pending <= 8).sort((a, b) => a.counts.pending - b.counts.pending); if (!cands.length) return 'skip (no small item with pending offers)';
  const T = cands[0]; const titles = (await api(`/items/${T.id}/offers?view=pending&limit=50`)).map((o) => o.title);
  await goto(`#/inbox/deck/${T.id}`); await sleep(1800);
  for (let i = 0; i < 20 && !(await ev(`!!document.querySelector('.dend')`)); i++) { await tap('[data-act=reject]'); await sleep(450); }
  const end = await ev(`!!document.querySelector('.dend [data-tune]')`), stats = await ev(`document.querySelector('.dend .muted')?.innerText`);
  const deckHash = await ev('location.hash'); await tap('.dend [data-tune]'); await sleep(2200);
  const hash = await ev('location.hash'), activeId = await ev(`document.activeElement?.id`), h2 = await ev(`document.querySelector('.wizbody h2')?.innerText`), stepOn = await ev(`document.querySelector('.steps .on')?.innerText.replace(/\\s+/g,' ')`);
  const chips = await ev(`[...document.querySelectorAll('#w-sugg [data-sugg]')].map(b=>b.dataset.sugg)`), groups = await ev(`[...document.querySelectorAll('#w-sugg .sg-t')].map(e=>e.innerText)`), hasCat = await ev(`!!document.querySelector('[data-step="2"]')`);
  const squeeze = (x) => x.replace(/\s+/g, ' ').trim();   // the screen collapses repeated spaces
  const fromSession = groups.length > 0 && groups.every((g) => titles.some((t) => squeeze(t).startsWith(squeeze(g.replace(/…$/, '')))));
  if (!chips.length) return `FAIL no suggestions (end=${end}, groups=${groups.length}, active=${activeId})`;
  const word = chips[0]; await tap(`#w-sugg [data-sugg="${word}"]`); await sleep(300); const field = await ev(`document.getElementById('w-exc').value`), on = await ev(`!!document.querySelector('#w-sugg [data-sugg="${word}"].on')`);
  await tap('#w-save'); await sleep(2800); const back = await ev('location.hash'), after = (await api(`/items/${T.id}`)).item, dend = await ev(`!!document.querySelector('.dend')`), kept = await ev(`document.querySelector('.dend .muted')?.innerText`);
  const cc = await api('/counts-check');
  return end && /rejected/.test(stats) && hash === `#/item/${T.id}/edit` && activeId === 'w-exc' && /Filters/.test(stepOn) && /Tune/.test(h2) && hasCat && fromSession && field.split(',').includes(word) && on && (after.exclude_terms || '').split(',').includes(word) && back === deckHash && dend && /rejected/.test(kept) && cc.consistent
    ? `end screen button -> ${hash} on "${stepOn}", Exclude focused, ${chips.length} suggestion chips from ${groups.length} rejected title(s), tapped "${word}" -> stored exclude "${after.exclude_terms}", back on ${back} showing "${kept.replace(/\n/g, ' ')}"` : `FAIL end=${end} hash=${hash} active=${activeId} step=${stepOn} h2=${h2} cat=${hasCat} fromSession=${fromSession} field=${field} on=${on} stored=${after.exclude_terms} back=${back}/${deckHash} dend=${dend} kept=${kept} cc=${cc.consistent}`; });
await step('Deck tools sheet and the item page both have an Edit search entry; the category step is one tap from Tune', async () => {
  const T = (await api('/overview?range=30d')).items.find((i) => i.counts.pending > 1); if (!T) return 'skip';
  await goto(`#/inbox/deck/${T.id}`); await sleep(1800); await ev(`document.querySelector('[data-hint-x]')?.click(); 1`); await sleep(300); await tap('#dtools'); await sleep(600); const sheet = await ev(`!!document.querySelector('#sheet [data-tunego]')`); await tap('#sheet [data-tunego]'); await sleep(2200);
  const onEdit = await ev('location.hash'), focus = await ev(`document.activeElement?.id`); await tap('[data-step="2"]'); await sleep(700); const cat = await ev(`!!document.getElementById('w-catq')`);
  await goto(`#/item/${T.id}`); await sleep(1500); const itemEdit = await ev(`!![...document.querySelectorAll('a,button')].some(e=>/Edit search/.test(e.innerText))`);
  return sheet && onEdit === `#/item/${T.id}/edit` && focus === 'w-exc' && cat && itemEdit ? 'deck tools sheet -> Edit search on Filters (Exclude focused) -> category step in one tap; item page has Edit search' : `FAIL sheet=${sheet} hash=${onEdit} focus=${focus} cat=${cat} itemEdit=${itemEdit}`; });

// ---- autopilot: off by default, explicit toggle, explicit one-time backlog action with undo, auto-approved view and marker, log ----
await step('Autopilot: off by default; turning it on changes nothing; backlog action approves only after confirmation, with Undo, marker, view, Inbox count and log', async () => {
  const items0 = (await api('/overview?range=30d')).items; if ((await Promise.all(items0.map(async (i) => (await api(`/items/${i.id}`)).item.autopilot))).some(Boolean)) console.log('   (note: some item already has autopilot on in this copy)');
  let T = null, n = 0; for (const i of items0.filter((x) => x.counts.pending > 0).sort((a, b) => b.counts.pending - a.counts.pending)) { if ((await api(`/items/${i.id}`)).item.autopilot) continue; const b = await api(`/items/${i.id}/autopilot/backlog`); if (b.count > n) { T = i; n = b.count; } } if (!T) return 'skip (no pending offer qualifies in this copy)';
  const stat = async () => (await api(`/items/${T.id}`)).counts;
  await goto(`#/item/${T.id}/pending`); await sleep(1500); const label0 = await ev(`document.getElementById('ap-toggle')?.innerText`); const c0 = await stat();
  await tap('#ap-toggle'); await sleep(2500); const label1 = await ev(`document.getElementById('ap-toggle')?.innerText`), c1 = await stat(), btn = await ev(`document.getElementById('ap-bl')?.innerText`);
  await tap('#ap-bl'); await sleep(900); const listed = await ev(`document.querySelectorAll('#sheet .aplog').length`), c2 = await stat(); await tap('#sheet #ap-go'); await sleep(2500);
  const c3 = await stat(), toast = await ev(`document.querySelector('.toast')?.innerText.replace(/\\n/g,' ')`);
  await goto(`#/item/${T.id}/auto`); await sleep(1800); const chips = await ev(`document.querySelectorAll('.offer .tag.auto').length`), tab = await ev(`document.querySelector('#tabs [data-t=auto]')?.innerText.replace(/\\s+/g,' ')`);
  await ev("localStorage.removeItem('olxw.inbox')"); await goto('#/inbox'); await sleep(1500); const row = await ev(`[...document.querySelectorAll('.autorow')].find(a=>a.getAttribute('href')==='#/item/${T.id}/auto')?.innerText.replace(/\\n/g,' ')`);
  await goto(`#/item/${T.id}/auto`); await sleep(1800);
  const first = await ev(`document.querySelector('.offer')?.dataset.oid`); await tap(`.offer[data-oid="${first}"] [data-d=pending]`); await sleep(1500); const back = (await api(`/offers/${first}`)).links.find((l) => l.item_id === T.id);
  await goto(`#/item/${T.id}/auto`); await sleep(1500); await tap('#ap-log'); await sleep(1500); const logRows = await ev(`document.querySelectorAll('#sheet .aplog').length`), csv = await ev(`!!document.querySelector('#sheet a[href$="format=csv"]')`);
  const cc = await api('/counts-check'); await postJ(`/items/${T.id}/autopilot/log`, {}).catch(() => {});
  await fetch(`${BASE}/api/items/${T.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ autopilot: 0 }) });
  const ok = label0 === 'Off' && label1 === 'On' && c1.pending === c0.pending && c1.auto === 0 && /Also auto-approve/.test(btn || '') && listed > 0 && c2.auto === 0 && c3.auto > 0 && c3.pending === c0.pending - c3.auto && /Undo/.test(toast) && chips > 0 && /Auto-approved/.test(tab) && back.status === 'pending' && back.auto === 0 && !!row && logRows > 0 && csv && cc.consistent;
  return ok ? `${T.name}: Off -> On (pending unchanged ${c1.pending}), "${btn}", confirmed -> ${c3.auto} auto-approved (toast with Undo), ${chips} marked cards, tab "${tab}", Inbox row "${row}", card Back to pending works, log ${logRows} entries + CSV, counts consistent` : `FAIL l0=${label0} l1=${label1} c0=${JSON.stringify(c0)} c1=${JSON.stringify(c1)} btn=${btn} listed=${listed} c3=${JSON.stringify(c3)} toast=${toast} chips=${chips} tab=${tab} back=${JSON.stringify(back)} row=${row} log=${logRows} csv=${csv} cc=${cc.consistent}`; });
await step('Autopilot: the edit form has the same toggle, off by default for a new item', async () => {
  await goto('#/new'); await sleep(1500); await ev(`(()=>{const n=document.getElementById('w-name'); n.value='zzz auto test'; n.dispatchEvent(new Event('input',{bubbles:true})); return 1})()`); await tap('[data-step="3"]'); await sleep(900);
  const has = await ev(`!!document.getElementById('w-auto')`), on = await ev(`document.getElementById('w-auto')?.checked`); return has && on === false ? 'present and unchecked' : `FAIL has=${has} checked=${on}`; });

// ---- bottom sheet: grab handle, drag to dismiss, list scrolling wins, taps intact, keyboard, reduced motion ----
const box = (sel) => ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)}); if(!e) return null; const r=e.getBoundingClientRect(); return {x:r.left+r.width/2, y:r.top+r.height/2, top:r.top, h:r.height}})()`);
const drag = async (x, y, dist, { ms = 450, steps = 10, release = true } = {}) => { await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] }); for (let i = 1; i <= steps; i++) { await sleep(ms / steps); await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + (dist * i) / steps }] }); } if (release) { await sleep(160); await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); } };
const open = () => ev(`!!document.getElementById('sheet')`);
const openMove = async () => { await goto(`#/item/${B.id}/approved`); await sleep(1500); await tap('.offer [data-move]'); await sleep(1100); };
await step('Sheet: grab handle; a short drag springs back, a long drag dismisses; X and backdrop still close', async () => {
  await openMove(); const grab = await box('#sheet .sheet-grab i'), sh = await box('#sheet .sheet'); const vh = await ev('innerHeight');
  const h = await box('#sheet .sheet-h .sheet-t'); await drag(h.x, h.y, 60); await sleep(500); const kept = await open(), back = await ev(`getComputedStyle(document.querySelector('#sheet .sheet')).transform`);
  await drag(h.x, h.y, 150, { release: false }); const mid = await box('#sheet .sheet'); const shot = await send('Page.captureScreenshot', { format: 'jpeg', quality: 86 }); (await import('node:fs')).writeFileSync(`${process.env.OLX_WATCH_SHOTS ?? tmp}/sheet-2-mid-drag.jpg`, Buffer.from(shot.result.data, 'base64'));
  await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await sleep(600); const gone = !(await open());
  await openMove(); const s0 = await send('Page.captureScreenshot', { format: 'jpeg', quality: 86 }); (await import('node:fs')).writeFileSync(`${process.env.OLX_WATCH_SHOTS ?? tmp}/sheet-1-handle.jpg`, Buffer.from(s0.result.data, 'base64'));
  await tap('#sheet .sheet-h [data-close]'); await sleep(300); const xClosed = !(await open()); await openMove(); await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 195, y: 25 }] }); await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await sleep(400); const bgClosed = !(await open());
  const ok = grab && sh.h <= vh * 0.89 && kept && /none|matrix\(1, 0, 0, 1, 0, 0\)/.test(back) && mid.top - sh.top > 100 && gone && xClosed && bgClosed;
  return ok ? `handle shown, sheet ${Math.round(sh.h)}px of ${vh}; 60px springs back, drag follows the finger (+${Math.round(mid.top - sh.top)}px) and dismisses; X and backdrop close` : `FAIL grab=${!!grab} h=${sh.h}/${vh} kept=${kept} back=${back} mid=${mid.top - sh.top} gone=${gone} x=${xClosed} bg=${bgClosed}`; });
await step('Sheet: a drag inside the list scrolls it first; only a list already at its top drags the sheet; taps still work', async () => {
  await openMove(); const scroller = `document.querySelector('#sheet .sheet-b')`; const can = await ev(`${scroller}.scrollHeight - ${scroller}.clientHeight`); if (can < 80) return `FAIL list not scrollable (${can})`;
  await ev(`${scroller}.scrollTop = 200; 1`); await sleep(200); const b = await box('#sheet .sheet-b'); await drag(b.x, b.y - 40, 130); await sleep(600);
  const stillOpen = await open(), after = await ev(`${scroller}?.scrollTop`);
  await ev(`${scroller}.scrollTop = 0; 1`); await sleep(200); await drag(b.x, b.y - 60, 260); await sleep(700); const dismissed = !(await open());
  await openMove(); await tap('#sheet [data-newlist]'); await sleep(900); const step2 = await ev(`!!document.getElementById('nl-name')`);
  return stillOpen && after < 200 && dismissed && step2 ? `scrolled list: stays open and scrolls (200 -> ${Math.round(after)}); at the top: dismisses; "+ New list" tap still opens the inline step` : `FAIL open=${stillOpen} after=${after} dismissed=${dismissed} newlist=${step2}`; });
await step('Sheet with a focused text field: content drags are ignored, the handle still drags (and puts the keyboard away)', async () => {
  await openMove(); await tap('#sheet [data-newlist]'); await sleep(900); await tap('#nl-name'); await sleep(400); const focused = await ev(`document.activeElement?.id`);
  const b = await box('#sheet .sheet-b'); await ev(`document.querySelector('#sheet .sheet-b').scrollTop = 0; 1`); await drag(b.x, b.y + 120, 220); await sleep(600); const stays = await open(), still = await ev(`document.activeElement?.id`);
  const g = await box('#sheet .sheet-grab'); await drag(g.x, g.y, 280); await sleep(700); const gone = !(await open());
  return focused === 'nl-name' && stays && still === 'nl-name' && gone ? 'content drag ignored with the field focused; handle drag dismisses' : `FAIL focused=${focused} stays=${stays} still=${still} gone=${gone}`; });
await step('Sheet: reduced motion closes at once without animation; sort sheet and jump menu have the same handle', async () => {
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await openMove(); const h = await box('#sheet .sheet-grab'); await drag(h.x, h.y, 300, { release: false }); await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await sleep(40); const instant = !(await open());
  await send('Emulation.setEmulatedMedia', { features: [] });
  await goto(`#/item/${B.id}/approved`); await sleep(1500); await tap('#sort-b'); await sleep(600); const sortGrab = await ev(`!!document.querySelector('#sheet .sheet-grab')`); const g2 = await box('#sheet .sheet-grab'); await drag(g2.x, g2.y, 300); await sleep(600); const sortGone = !(await open());
  await goto(`#/item/${B.id}/approved`); await sleep(1500); await ev('window.scrollTo(0, 700); 1'); await sleep(900); await tap('#ctx-b'); await sleep(900); const jumpGrab = await ev(`!!document.querySelector('#sheet .sheet-grab')`); await ev(`document.querySelector('#sheet [data-close]')?.click(); 1`);
  return instant && sortGrab && sortGone && jumpGrab ? 'reduced motion: gone within 40 ms; sort sheet drags away; jump menu has the handle' : `FAIL instant=${instant} sortGrab=${sortGrab} sortGone=${sortGone} jumpGrab=${jumpGrab}`; });

// ---- the WHOLE tile is the tap target (owner: "tapping on tile does not work"), with the embedded scan log present but idle ----
await step('Dashboard tile: a tap anywhere on it opens the item (title, price, chart, footer, empty area), with the idle scan log mounted and nothing re-rendering', async () => {
  await send('Emulation.setEmulatedMedia', { features: [] }); await goto('#/'); await sleep(1500);
  const panel = await ev(`(()=>{const e=document.querySelector('.sc-inline'); return e ? {hidden: e.hidden, h: e.getBoundingClientRect().height, display: getComputedStyle(e).display} : null})()`);
  const X = (await api('/overview?range=30d')).items[0];
  await ev(`window.__mut = 0; new MutationObserver((m)=>{window.__mut += m.length}).observe(document.getElementById('cards'), {childList: true}); 1`); await sleep(11000); const rerenders = await ev('window.__mut');
  const spots = [['title', 'a.t'], ['median', '.big'], ['chart', `#c${X.id}`], ['footer', ':scope > div:last-child'], ['delta', '.delta'], ['empty corner', null]], out = [];
  for (const [name, sel] of spots) {
    await goto('#/'); await sleep(900);
    const pt = await ev(`(()=>{const c=document.querySelector('#cards [data-id="${X.id}"]'); const e=${sel ? `c.querySelector(${JSON.stringify(sel)})` : 'c'}; if(!e) return null; c.scrollIntoView({block:'center'}); const r=e.getBoundingClientRect(); return ${sel ? '{x:r.left+Math.min(r.width/2,r.width-2),y:r.top+r.height/2}' : '{x:r.right-6,y:r.bottom-4}'}})()`);
    if (!pt) { out.push(`${name}:absent`); continue; }
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [pt] }); await sleep(name === 'median' ? 450 : 60); await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await sleep(900);
    const hash = await ev('location.hash'); out.push(`${name}:${hash.startsWith(`#/item/${X.id}`) ? 'opens' : 'FAIL ' + hash}`);
  }
  const bad = out.filter((x) => /FAIL/.test(x));
  return panel && panel.hidden && panel.display === 'none' && panel.h === 0 && rerenders === 0 && !bad.length ? `${out.join(' ')}; hidden log takes no space; tiles not re-rendered in 11 s` : `FAIL ${out.join(' ')} panel=${JSON.stringify(panel)} rerenders=${rerenders}`; });
await step('Dashboard tile: after the app goes to the background and returns, a tap still opens; scrolling over a tile and Edit order mode do not navigate', async () => {
  const X = (await api('/overview?range=30d')).items[0]; await goto('#/'); await sleep(1200);
  await ev(`(()=>{const set=(v)=>Object.defineProperty(document,'hidden',{configurable:true,get:()=>v}); set(true); document.dispatchEvent(new Event('visibilitychange')); set(false); document.dispatchEvent(new Event('visibilitychange')); return 1})()`); await sleep(500);
  const mid = async () => centerOf(`#cards [data-id="${X.id}"] .big`);
  let c = await mid(); await swipe(c.x, c.y, c.x, c.y - 150, 160, 8); await sleep(600); const afterScroll = await ev('location.hash');
  await goto('#/'); await sleep(1000); await ev(`document.getElementById('ord-edit').click(); 1`); c = await mid(); await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [c] }); await sleep(60); await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await sleep(600); const inEdit = await ev('location.hash'); await ev(`document.getElementById('ord-edit').click(); 1`);
  await goto('#/'); await sleep(1000); await ev(`(()=>{const set=(v)=>Object.defineProperty(document,'hidden',{configurable:true,get:()=>v}); set(true); document.dispatchEvent(new Event('visibilitychange')); set(false); document.dispatchEvent(new Event('visibilitychange')); return 1})()`); c = await mid(); await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [c] }); await sleep(60); await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await sleep(900); const resumed = await ev('location.hash');
  return /^#?\/?$/.test(afterScroll) && /^#\/?$/.test(inEdit) && resumed === `#/item/${X.id}` ? 'resume then tap opens; a scroll starting on a tile and a tap in Edit order mode stay on the Dashboard' : `FAIL afterScroll=${afterScroll} inEdit=${inEdit} resumed=${resumed}`; });
await step('No control is pushed off-screen (horizontal clipping) on any page', async () => {
  const bad = [];
  for (const h of ['#/', '#/inbox', `#/item/${A.id}/pending`, `#/item/${A.id}/approved`, `#/offer/${(await api(`/items/${B.id}/offers?view=pending`))[0]?.id ?? ''}`, '#/settings', '#/new']) {
    await goto(h); await sleep(1200);
    const off = await ev(`[...document.querySelectorAll('button,a,input,select')].filter(e=>{const r=e.getBoundingClientRect(); return r.width>0 && r.height>0 && !e.closest('.tabs,.seg,.thumbs,.steps,.catlist,table,.chart') && (r.right>innerWidth+1 || r.left<-1)}).map(e=>(e.innerText||e.id||e.tagName).trim().slice(0,20)+'@'+Math.round(e.getBoundingClientRect().right)).slice(0,4)`);
    if (off.length) bad.push(h + ': ' + off.join(', '));
  }
  return bad.length ? 'FAIL ' + bad.join(' | ') : 'ok'; });
console.log(results.map((r) => `${r[0]}  ${r[1]}${r[2] ? '  — ' + r[2] : ''}${r[3] ? '\n      errors: ' + r[3] : ''}`).join('\n'));
const bad = results.filter((r) => r[0] === 'FAIL').length; console.log(bad ? `\n${bad} FAILED` : '\nall passed');
await send('Browser.close').catch(() => {}); chrome.kill(); srv.kill(); process.exit(bad ? 1 : 0);
