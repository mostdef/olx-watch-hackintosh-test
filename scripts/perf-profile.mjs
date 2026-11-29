// Client-side profile on an iPhone-class setup: headless Chrome, iPhone UA, CPU 4x slowdown, throttled network, service worker installed.
// Runs against a throw-away server on a COPY of the production DB.   node scripts/perf-profile.mjs [--check] [--net 4g|3g] [--db copy.db]
import { spawn } from 'node:child_process';
import { makeDevData } from './lib/devdata.mjs';
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const CHECK = process.argv.includes('--check'), NET = arg('--net', '3g'), PORT = 4815, BASE = `http://localhost:${PORT}`, PBASE = 'http://localhost:4816';
const NETS = { '4g': { latency: 170, down: 9e6 / 8, up: 4e6 / 8 }, '3g': { latency: 150, down: 1.6e6 / 8, up: 0.75e6 / 8 }, 'lte100': { latency: 100, down: 5e6 / 8, up: 2e6 / 8 }, 'mobile': { latency: 60, down: 3e6 / 8, up: 1e6 / 8 } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
import { slowProxy } from './slowproxy.mjs';
import { copyFileSync, mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
const dev = makeDevData(); const tmp = dev.dir;
// production may have no pending offers left (the owner cleared the inbox); the profile needs cards to render: re-open some rejected ones in the THROW-AWAY copy only
import { execFileSync } from 'node:child_process';
for (const [it, n] of [[5, 30], [4, 12]]) execFileSync('sqlite3', [dev.db, `UPDATE offer_items SET status='pending', decided_at=NULL WHERE rowid IN (SELECT rowid FROM offer_items WHERE status='rejected' AND removed_at IS NULL AND out_of_scope=0 AND item_id=${it} ORDER BY rowid DESC LIMIT ${n})`]);
const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/server.ts'], { stdio: 'ignore', env: { ...process.env, PORT: String(PORT), OLX_WATCH_DATA: tmp, OLX_WATCH_DB: dev.db, OLX_WATCH_SCHEDULE: 'off', OLX_WATCH_NO_ARCHIVE_WORKER: '1', BASE_URL: BASE, OLX_WATCH_BACKUPS: `${tmp}/backups`, OLX_WATCH_EXPORTS: `${tmp}/exports` } });
for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch {} await sleep(200); }
const proxy = slowProxy(4816, PORT, { rttMs: NETS[NET].latency, downBps: NETS[NET].down });
const port = 9800 + Math.floor(Math.random() * 100);
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${tmp}/prof`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
let ws, id = 0, wsDead = null; const pend = new Map(); let events = [];
for (let i = 0; i < 40; i++) { try { const t = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); ws = new WebSocket(t.find((x) => x.type === 'page').webSocketDebuggerUrl); break; } catch { await sleep(300); } }
await new Promise((r) => (ws.onopen = r));
// a dead/crashed Chrome must fail fast, not hang every pending and future CDP call forever (no onclose/onerror handling here used to mean a lost connection just sat waiting)
ws.onclose = ws.onerror = () => { wsDead ??= new Error('Chrome DevTools connection closed or crashed'); for (const p of pend.values()) { clearTimeout(p.timer); p.reject(wsDead); } pend.clear(); };
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { const p = pend.get(d.id); pend.delete(d.id); clearTimeout(p.timer); p.resolve(d); } else events.push(d); };
const send = (method, params = {}) => new Promise((resolve, reject) => {
  if (wsDead) return reject(wsDead);
  const i = ++id, timer = setTimeout(() => { pend.delete(i); reject(new Error(`CDP ${method} timed out after 15s (Chrome unresponsive)`)); }, 15000);
  pend.set(i, { resolve, reject, timer }); ws.send(JSON.stringify({ id: i, method, params }));
});
const ev = async (e) => (await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value;
await send('Page.enable'); await send('Network.enable'); await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
await send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1' });
await send('Page.addScriptToEvaluateOnNewDocument', { source: `
  window.__p = { long: [], t0: performance.now(), content: null, lt: 0 };
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) { window.__p.long.push([Math.round(e.startTime), Math.round(e.duration)]); window.__p.lt = performance.now(); } }).observe({ entryTypes: ['longtask'] }); } catch {}
  const check = () => { const a = document.getElementById('app'); if (a && !window.__p.content && a.innerText.length > 30 && !a.querySelector('.skeleton')) window.__p.content = Math.round(performance.now()); };
  new MutationObserver(check).observe(document, { childList: true, subtree: true, characterData: true });` });
const throttle = async () => { await send('Emulation.setCPUThrottlingRate', { rate: 4 }); };
const rows = [];
async function scenario(name, hash, { warm = false, settle = 1800, pre = null } = {}) {
  if (pre) await ev(pre);
  events = []; const w0 = proxy.stats();
  await send('Page.navigate', { url: `${PBASE}/?p=${Date.now()}${hash}` });
  const t0 = Date.now();
  for (let i = 0; i < 100; i++) { await sleep(100); if (await ev('window.__p && window.__p.content')) break; }
  await sleep(settle);
  const m = await ev(`JSON.stringify((()=>{ const p = window.__p; const lt = p.long.reduce((a, l) => a + Math.max(0, l[1] - 50), 0); const tti = Math.max(p.content || 0, p.long.length ? p.long[p.long.length - 1][0] + p.long[p.long.length - 1][1] : 0);
    const api = performance.getEntriesByType('resource').filter((r) => r.name.includes('/api/')).map((r) => ({ u: r.name.replace(/^.*\\/api/, '').slice(0, 40), ms: Math.round(r.duration), kb: Math.round((r.encodedBodySize || 0) / 102.4) / 10, sw: r.workerStart > 0 }));
    return { content: p.content, tti, tbt: Math.round(lt), longs: p.long.length, nodes: document.getElementsByTagName('*').length, api, res: performance.getEntriesByType('resource').length, sw: !!navigator.serviceWorker.controller } })())`);
  const j = JSON.parse(m);
  if (process.argv.includes('--verbose')) console.log('   toasts:', await ev(`[...document.querySelectorAll('.toast')].map(t=>t.innerText).join(' | ')`), '| app:', await ev(`document.getElementById('app').innerText.slice(0,90).replace(/\\n/g,' ')`));
  const w1 = proxy.stats(), bytes = w1.bytes - w0.bytes, wreqs = w1.reqs - w0.reqs;
  const apiMs = j.api.reduce((a, x) => a + x.ms, 0), apiKB = j.api.reduce((a, x) => a + x.kb, 0);
  if (process.argv.includes('--verbose')) for (const e of events.filter((x) => x.method === 'Runtime.exceptionThrown' || (x.method === 'Runtime.consoleAPICalled' && x.params.type === 'error'))) console.log('   !! ', (e.params.exceptionDetails?.exception?.description ?? e.params.args?.map((a) => a.value ?? a.description).join(' ') ?? '').slice(0, 200));
  if (process.argv.includes('--verbose')) console.log(`  ${name}: ` + j.api.map((x) => `${x.u} ${x.ms}ms ${x.kb}KB${x.sw ? ' sw' : ''}`).join(' | '));
  rows.push({ scenario: name, 'first content ms': j.content, 'interactive ms': j.tti, 'TBT ms': j.tbt, 'long tasks': j.longs, nodes: j.nodes, requests: wreqs, 'wire KB': Math.round(bytes / 1024), 'api calls': j.api.length, 'api KB': +apiKB.toFixed(1), 'slowest api ms': Math.max(0, ...j.api.map((x) => x.ms)), sw: j.sw ? 'yes' : 'no' });
  return j;
}
// COLD first visit (no service worker, empty caches) on the throttled network: what the owner sees on the very first open over mobile data
if (process.argv.includes('--cold')) {
  await send('Network.clearBrowserCache').catch(() => {}); await send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const ovc = await (await fetch(BASE + '/api/overview?range=30d')).json(); const fi = ovc.items.filter((i) => i.counts.pending).sort((a, b) => b.counts.pending - a.counts.pending)[0];
  await scenario('COLD inbox grid', '#/inbox', { settle: 2500 });
  await send('Network.clearBrowserCache').catch(() => {}); await ev("navigator.serviceWorker.getRegistrations().then(r=>r.forEach(x=>x.unregister())); caches.keys().then(k=>k.forEach(c=>caches.delete(c))); 1"); await sleep(500);
  await scenario('COLD deck (first card)', `#/inbox/deck/${fi.id}`, { settle: 2500 });
  await send('Network.clearBrowserCache').catch(() => {}); await ev("navigator.serviceWorker.getRegistrations().then(r=>r.forEach(x=>x.unregister())); caches.keys().then(k=>k.forEach(c=>caches.delete(c))); 1"); await sleep(500);
  await scenario('COLD item pending tab', `#/item/${fi.id}/pending`, { settle: 2500 });
  await send('Emulation.setCPUThrottlingRate', { rate: 1 });
}
// install the service worker first (unthrottled), then profile on the throttled profile like a returning user
await send('Page.navigate', { url: PBASE + '/' }); await sleep(9000); // install the service worker via the same origin we will profile (fast: proxy still on, so allow time)
const ov = await (await fetch(BASE + '/api/overview?range=30d')).json();
const firstItem = ov.items.filter((i) => i.counts.pending).sort((a, b) => b.counts.pending - a.counts.pending)[0];
const firstOffer = (await (await fetch(`${BASE}/api/items/${firstItem.id}/offers?view=pending`)).json())[0];
await throttle();
await scenario('dashboard (warm)', '#/');
const LEGACY = process.argv.includes('--legacy'); // old builds without grid/deck: profile the single Inbox page
if (LEGACY) await scenario('inbox (list)', '#/inbox');
else {
  await scenario('inbox grid (warm)', '#/inbox');
  await scenario('inbox list view', '#/inbox', { pre: "localStorage.setItem('olxw.inbox','list')" });
  await send('Runtime.evaluate', { expression: "localStorage.removeItem('olxw.inbox')" });
  await scenario('deck (first card)', `#/inbox/deck/${firstItem.id}`);
}
await scenario(`item #${firstItem.id} pending tab`, `#/item/${firstItem.id}/pending`);
await scenario('offer page', `#/offer/${firstOffer.id}`);
await scenario('settings', '#/settings');
await scenario('wizard step 1', '#/new', { settle: 800 });
// action latency: approve the first inbox card (list view): time until it is gone from the DOM + requests it triggered
if (!LEGACY) await ev("localStorage.setItem('olxw.inbox','list')");
await send('Page.navigate', { url: `${PBASE}/?a=${Date.now()}#/inbox` }); for (let i = 0; i < 100; i++) { await sleep(100); if (await ev('window.__p && window.__p.content')) break; } await sleep(1500);
const act = await ev(`(async()=>{ const b=document.querySelector('.offer [data-d=approved]'); if(!b) return null; const oid=b.closest('[data-oid]').dataset.oid; const t=performance.now(); const r0=performance.getEntriesByType('resource').length; b.click(); for(let i=0;i<200;i++){ await new Promise(r=>setTimeout(r,16)); if(!document.querySelector('.offer[data-oid="'+oid+'"]') ) break; } const ms=Math.round(performance.now()-t); await new Promise(r=>setTimeout(r,1500)); return JSON.stringify({ ui_ms: ms, requests: performance.getEntriesByType('resource').length-r0 }); })()`);
console.log(`\nprofile: iPhone UA 390x844, CPU 4x, network ${NET} via slow proxy (${NETS[NET].latency} ms RTT, ${(NETS[NET].down * 8 / 1e6).toFixed(1)} Mbit), service worker active, copy of production DB\n`);
console.table(rows);
console.log('approve in inbox:', act);
// budgets (throttled profile)
const B = { 'dashboard (warm)': { 'interactive ms': 1500 }, 'inbox grid (warm)': { 'first content ms': 1000 }, 'inbox (list)': { 'first content ms': 1000 }, 'deck (first card)': { 'first content ms': 1500 }, settings: { 'first content ms': 1000, 'api calls': 4 } };
let bad = 0; for (const r of rows) for (const [k, v] of Object.entries(B[r.scenario] ?? {})) if (r[k] > v) { bad++; console.log(`OVER BUDGET: ${r.scenario} ${k} = ${r[k]} > ${v}`); }
const a = JSON.parse(act || '{}'); if (a.ui_ms > 250) { bad++; console.log(`OVER BUDGET: approve UI latency ${a.ui_ms} ms > 300`); }
await send('Browser.close').catch(() => {}); chrome.kill(); srv.kill(); proxy.close();
process.exit(CHECK && bad ? 1 : 0);
