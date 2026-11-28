// E2E: the swipeable photo gallery on a Dashboard list card (Pending/Approved/Rejected/Gone tabs). Real touch drags (Input.dispatchTouchEvent),
// iPhone UA, against a throw-away copy of the real data. node scripts/e2e-cardswipe.mjs [--db file]
import { spawn } from 'node:child_process';
import { makeDevData } from './lib/devdata.mjs';
const PORT = 4819, BASE = `http://localhost:${PORT}`, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dev = makeDevData();
const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/server.ts'], { stdio: 'ignore', env: { ...process.env, PORT: String(PORT), OLX_WATCH_DATA: dev.dir, OLX_WATCH_DB: dev.db, OLX_WATCH_SCHEDULE: 'off', OLX_WATCH_NO_ARCHIVE_WORKER: '1', BASE_URL: BASE } });
for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch {} await sleep(200); }
const cport = 9900 + Math.floor(Math.random() * 90);
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${cport}`, `--user-data-dir=${dev.dir}/prof`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
let ws, id = 0; const pend = new Map(); const errors = [], failed = [];
for (let i = 0; i < 40; i++) { try { const t = await (await fetch(`http://127.0.0.1:${cport}/json`)).json(); ws = new WebSocket(t.find((x) => x.type === 'page').webSocketDebuggerUrl); break; } catch { await sleep(300); } }
await new Promise((r) => (ws.onopen = r));
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); }
  else if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text);
  else if (d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') errors.push('console.error: ' + d.params.args.map((a) => a.value ?? a.description).join(' '));
  else if (d.method === 'Network.responseReceived' && d.params.response.status >= 400) failed.push(`${d.params.response.status} ${d.params.response.url.replace(BASE, '')}`); };
const send = (method, params = {}) => new Promise((res) => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (e) => { const r = (await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result; if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval failed'); return r.result?.value; };
await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
await send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1' });
await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
const api = async (p, o) => (await fetch(BASE + '/api' + p, o)).json();
const goto = async (hash) => { await send('Page.navigate', { url: `${BASE}/?e=${Date.now()}${hash}` }); await sleep(2200); await ev('window.confirm=()=>true; document.getElementById("installhint").innerHTML=""; 1'); };
const geo = async (sel) => ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)}); if(!e) return null; e.scrollIntoView({block:'center',behavior:'instant'}); const r=e.getBoundingClientRect(); return {x:r.left,y:r.top,w:r.width,h:r.height}})()`);
/** Real touch drag: touchStart -> touchMove steps -> touchEnd (CDP), same shape as the deck's own e2e. */
async function swipe(x0, y0, x1, y1, ms = 220, steps = 8) {
  await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y: y0 }] });
  for (let i = 1; i <= steps; i++) { await sleep(ms / steps); await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x0 + ((x1 - x0) * i) / steps, y: y0 + ((y1 - y0) * i) / steps }] }); }
  await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}
/** A real tap: touchStart then touchEnd at the same point, no movement — must still open the offer. */
async function tapAt(x, y) { await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] }); await sleep(50); await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); }
const results = [];
const step = async (name, fn) => { const e0 = errors.length, f0 = failed.length; try { const note = await fn(); results.push([note?.startsWith?.('FAIL') ? 'FAIL' : 'PASS', name, note ?? '', errors.slice(e0).concat(failed.slice(f0)).join(' | ')]); } catch (e) { results.push(['FAIL', name, e.message, errors.slice(e0).concat(failed.slice(f0)).join(' | ')]); } };

// item 5 has approved offers with real multi-photo local sets (production data, no fixture needed)
const offers = await api('/items/5/offers?view=approved&limit=50');
const multi = offers.find((o) => o.photos.length > 1);
if (!multi) { console.log('skip: no multi-photo approved offer found in item 5 of this dataset'); await send('Browser.close').catch(() => {}); chrome.kill(); srv.kill(); process.exit(0); }

await goto('#/item/5/approved'); await sleep(1500);

await step('Gallery card: dots match the photo count; only the first photo is in the DOM up front (lazy)', async () => {
  const sel = `.offer[data-oid="${multi.id}"] .ph.gal`;
  const dots = await ev(`document.querySelectorAll('${sel} .gdots i').length`);
  const imgs = await ev(`document.querySelectorAll('${sel} .gtrack img').length`);
  const badge = await ev(`document.querySelector('${sel} .ct')?.textContent || ''`);
  return dots === multi.photos.length && imgs === 1 && badge.includes(String(multi.photos.length))
    ? `${dots} dots, badge "${badge.trim()}", ${imgs} photo fetched up front` : `FAIL dots=${dots} imgs=${imgs} badge="${badge}"`; });

await step('Swiping the thumbnail left flips to the next photo, does not navigate, and lazily fetches only that one photo', async () => {
  const sel = `.offer[data-oid="${multi.id}"] .ph.gal`;
  const g = await geo(sel);
  await swipe(g.x + g.w * 0.75, g.y + g.h / 2, g.x + g.w * 0.2, g.y + g.h / 2); await sleep(400);
  const hash = await ev('location.hash');
  const on = await ev(`[...document.querySelectorAll('${sel} .gdots i')].map(i=>i.classList.contains('on')).indexOf(true)`);
  const imgs = await ev(`document.querySelectorAll('${sel} .gtrack img').length`);
  return hash === '#/item/5/approved' && on === 1 && imgs === 2 ? `moved to photo 2/${multi.photos.length}, still on the list, ${imgs} photos in the DOM` : `FAIL hash=${hash} dotOn=${on} imgs=${imgs}`; });

await step('Swiping back right returns to the first photo', async () => {
  const sel = `.offer[data-oid="${multi.id}"] .ph.gal`;
  const g = await geo(sel);
  await swipe(g.x + g.w * 0.2, g.y + g.h / 2, g.x + g.w * 0.75, g.y + g.h / 2); await sleep(400);
  const on = await ev(`[...document.querySelectorAll('${sel} .gdots i')].map(i=>i.classList.contains('on')).indexOf(true)`);
  return on === 0 ? 'back to photo 1' : `FAIL dotOn=${on}`; });

await step('Other, untouched gallery cards never fetched a second photo (no eager fetch for a whole page of cards)', async () => {
  const n = await ev(`[...document.querySelectorAll('.offer .ph.gal')].filter(el=>!el.closest('[data-oid="${multi.id}"]')).every(el=>el.querySelectorAll('.gtrack img').length === 1)`);
  const total = await ev(`document.querySelectorAll('.offer .ph.gal').length`);
  return n && total > 1 ? `${total} gallery cards on the page, only the touched one has more than one photo loaded` : `FAIL untouchedStillOne=${n} totalGalleryCards=${total}`; });

await step('A plain tap on the thumbnail (no movement) still opens the full offer page', async () => {
  await goto('#/item/5/approved'); await sleep(1200);
  const sel = `.offer[data-oid="${multi.id}"] .ph.gal`;
  const g = await geo(sel);
  await tapAt(g.x + g.w / 2, g.y + g.h / 2); await sleep(900);
  const hash = await ev('location.hash');
  return hash === `#/offer/${multi.id}` ? 'tap opened the offer' : `FAIL hash=${hash}`; });

await step('Approve/Reject on a gallery card still works (the photo swipe never steals the decision buttons)', async () => {
  await goto('#/item/5/approved'); await sleep(1200);
  const sel = `.offer[data-oid="${multi.id}"]`;
  const g = await geo(`${sel} [data-d=rejected]`);
  await tapAt(g.x + g.w / 2, g.y + g.h / 2); await sleep(1500);
  const s = (await api('/items/5/offers?view=rejected')).find((o) => o.id === multi.id) ? 'rejected' : 'not rejected';
  return s === 'rejected' ? 'server=rejected' : `FAIL server=${s}`; });

console.log(results.map((r) => `${r[0]}  ${r[1]}${r[2] ? '  — ' + r[2] : ''}${r[3] ? '\n      errors: ' + r[3] : ''}`).join('\n'));
const bad = results.filter((r) => r[0] === 'FAIL').length; console.log(bad ? `\n${bad} FAILED` : '\nall passed');
await send('Browser.close').catch(() => {}); chrome.kill(); srv.kill(); process.exit(bad ? 1 : 0);
