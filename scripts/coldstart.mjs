// What the owner feels, measured the same way the real phone reports it (window.__rum milestones), on the phone-path model
// (scripts/lib/netmodel.mjs: TLS + HTTP/2 front like `tailscale serve`, behind a TCP-level tunnel model with idle stall + relay phase).
//   node scripts/coldstart.mjs [--profile mobile-idle] [--check] [--runs 3] [--stall 2000,3000] [--json]
// Scenarios: warm open (tunnel awake) · cold open after idle (tunnel asleep, no connections: the installed app was closed) ·
//            resume after idle (app still in memory, user taps Inbox) · approve tap · first visit without a service worker.
import { spawn } from 'node:child_process';
import { makeDevData } from './lib/devdata.mjs';
import { phonePath, PROFILES } from './lib/netmodel.mjs';
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const CHECK = process.argv.includes('--check'), RUNS = Number(arg('--runs', 3)), PROFILE = arg('--profile', 'mobile-idle'), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const over = {}; if (arg('--stall')) over.idleStallMs = arg('--stall').split(',').map(Number); if (arg('--rtt')) over.rttMs = Number(arg('--rtt')); if (arg('--loss')) over.lossPct = Number(arg('--loss')); if (arg('--relay')) over.relayMs = Number(arg('--relay'));
const PORT = 4831, dev = makeDevData(), tmp = dev.dir;
// production may have no pending offers (inbox cleared); the approve check needs cards: re-open some rejected ones in the THROW-AWAY copy only
{ const { execFileSync } = await import('node:child_process'); for (const [it, n] of [[5, 30], [4, 12]]) execFileSync('sqlite3', [dev.db, `UPDATE offer_items SET status='pending', decided_at=NULL WHERE rowid IN (SELECT rowid FROM offer_items WHERE status='rejected' AND removed_at IS NULL AND out_of_scope=0 AND item_id=${it} ORDER BY rowid DESC LIMIT ${n})`]); }
const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/server.ts'], { stdio: 'ignore', env: { ...process.env, PORT: String(PORT), OLX_WATCH_DATA: tmp, OLX_WATCH_DB: dev.db, OLX_WATCH_SCHEDULE: 'off', OLX_WATCH_NO_ARCHIVE_WORKER: '1', OLX_WATCH_NO_DIAG_LISTENER: '1', OLX_WATCH_NO_TAILSCALE: '1', BASE_URL: `http://localhost:${PORT}`, OLX_WATCH_BACKUPS: `${tmp}/backups`, OLX_WATCH_EXPORTS: `${tmp}/exports` } });
for (let i = 0; i < 60; i++) { try { if ((await fetch(`http://localhost:${PORT}/healthz`)).ok) break; } catch {} await sleep(200); }
const path = phonePath({ appPort: PORT, tunnelPort: 4832, frontPort: 4833, profile: PROFILE, ...over }), BASE = path.url;
const cport = 9500 + Math.floor(Math.random() * 90);
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${cport}`, `--user-data-dir=${tmp}/prof`, '--no-first-run', '--ignore-certificate-errors', '--disable-background-networking', 'about:blank'], { stdio: 'ignore' });
let ws, id = 0, wsDead = null; const pend = new Map();
for (let i = 0; i < 40; i++) { try { const t = await (await fetch(`http://127.0.0.1:${cport}/json`)).json(); ws = new WebSocket(t.find((x) => x.type === 'page').webSocketDebuggerUrl); break; } catch { await sleep(300); } }
await new Promise((r) => (ws.onopen = r));
// a dead/crashed Chrome must fail fast, not hang every pending and future CDP call forever (no onclose/onerror handling here used to mean a lost connection just sat waiting)
ws.onclose = ws.onerror = () => { wsDead ??= new Error('Chrome DevTools connection closed or crashed'); for (const p of pend.values()) { clearTimeout(p.timer); p.reject(wsDead); } pend.clear(); };
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { const p = pend.get(d.id); pend.delete(d.id); clearTimeout(p.timer); p.resolve(d); } };
const send = (method, params = {}) => new Promise((resolve, reject) => {
  if (wsDead) return reject(wsDead);
  const i = ++id, timer = setTimeout(() => { pend.delete(i); reject(new Error(`CDP ${method} timed out after 15s (Chrome unresponsive)`)); }, 15000);
  pend.set(i, { resolve, reject, timer }); ws.send(JSON.stringify({ id: i, method, params }));
});
const ev = async (e) => { const r = (await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result; if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval failed'); return r.result?.value; };
await send('Page.enable'); await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
await send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1' });
await send('Emulation.setCPUThrottlingRate', { rate: 3 });
/** Open the app and wait for the real-content milestone (the same marks the phone reports). */
async function open(hash, { timeout = 30000, q = '' } = {}) {
  await send('Page.navigate', { url: 'about:blank' }); await sleep(150);
  const t0 = Date.now(); await send('Page.navigate', { url: `${BASE}/?c=${t0}${q}${hash}` });
  let m = null; for (;;) { m = await ev('window.__rum ? JSON.stringify({ m: __rum.m, err: !!document.querySelector("#app .empty-state[data-err]") }) : null').catch(() => null); m = m && JSON.parse(m);
    if (m && m.m.content != null && (m.m.fresh != null || m.m.fresh_failed != null || m.err) && (m.m.photo != null || Date.now() - t0 > (m.m.fresh ?? m.m.content) + 2500)) break; if (Date.now() - t0 > timeout) break; await sleep(100); }
  return { ...(m?.m ?? {}), err: m?.err, wall: Date.now() - t0 };
}
const med = (a) => { const v = a.filter((x) => x != null).sort((x, y) => x - y); return v.length ? v[v.length >> 1] : null; }, max = (a) => { const v = a.filter((x) => x != null); return v.length ? Math.max(...v) : null; };
const rows = [], raw = {};
async function scenario(name, hash, prep, opts) {
  const runs = []; for (let i = 0; i < RUNS; i++) { await prep?.(); runs.push(await open(hash, opts)); await sleep(1200); }
  raw[name] = runs;
  rows.push({ scenario: name, 'shell paint': med(runs.map((r) => r.fcp)), 'app js': med(runs.map((r) => r.app)), 'first content (median)': med(runs.map((r) => r.content)), 'first content (worst)': max(runs.map((r) => r.content)), 'from saved data': runs.filter((r) => r.cached).length + '/' + runs.length, 'fresh data (median)': med(runs.map((r) => r.fresh)), 'fresh data (worst)': max(runs.map((r) => r.fresh)), 'first photo': med(runs.map((r) => r.photo)), failed: runs.filter((r) => r.err || r.content == null).length });
}
const cold = async () => { path.tunnel.dropAll(); await sleep(300); path.tunnel.sleep(); };   // app was closed + link silent: tunnel asleep, no connections
const warm = async () => { path.tunnel.awake(); };
// first visit: no worker, nothing cached, tunnel asleep (the very first open on mobile data)
await scenario('FIRST VISIT inbox (no worker, tunnel asleep)', '#/inbox', cold, { q: '&nosw=1' });
await ev(`localStorage.removeItem('olxw.nosw'); 1`).catch(() => {});
await warm(); await send('Page.navigate', { url: BASE + '/#/' }); await sleep(7000);   // let the worker install and take control
for (const h of ['#/', '#/inbox']) { await warm(); await open(h); }                    // one normal use so last-known data exists
await scenario('WARM open: dashboard', '#/', warm);
await scenario('WARM open: inbox', '#/inbox', warm);
await scenario('COLD open after idle: dashboard', '#/', cold);
await scenario('COLD open after idle: inbox', '#/inbox', cold);
// resume: the app stayed in memory, the link went silent, the user taps Inbox. content = something useful on screen; fresh = live data confirmed
{ const runs = []; for (let i = 0; i < RUNS; i++) { await warm(); await open('#/'); await sleep(800); path.tunnel.sleep();
    const r = JSON.parse(await ev(`(async()=>{ const t=performance.now(); let content=null; location.hash='#/inbox'; for(let i=0;i<800;i++){ await new Promise(r=>setTimeout(r,20)); const a=document.getElementById('app'); const ok=a.querySelector('.catgrid, .offers, .empty-state') && !a.querySelector('.skeleton'); if(ok && content==null) content=Math.round(performance.now()-t); if(ok && (a.dataset.reval==='done' || (!a.dataset.reval && performance.now()-t>content+400))) return JSON.stringify({content, fresh: Math.round(performance.now()-t)}); } return JSON.stringify({content, fresh:null}); })()`));
    runs.push(r); await sleep(1500); }
  rows.push({ scenario: 'RESUME after idle: tap Inbox', 'first content (median)': med(runs.map((r) => r.content)), 'first content (worst)': max(runs.map((r) => r.content)), 'fresh data (median)': med(runs.map((r) => r.fresh)), 'fresh data (worst)': max(runs.map((r) => r.fresh)), failed: runs.filter((x) => x.content == null).length }); raw.resume = runs; }
// approve tap on a warm link: time until the card is gone
{ await warm(); await ev("localStorage.setItem('olxw.inbox','list')"); await open('#/inbox'); await sleep(1500);
  const ms = await ev(`(async()=>{ const b=document.querySelector('.offer [data-d=approved]'); if(!b) return null; const oid=b.closest('[data-oid]').dataset.oid; const t=performance.now(); b.click(); for(let i=0;i<300;i++){ await new Promise(r=>setTimeout(r,16)); if(!document.querySelector('.offer[data-oid="'+oid+'"]')) return Math.round(performance.now()-t); } return null; })()`);
  await ev("localStorage.removeItem('olxw.inbox')"); rows.push({ scenario: 'approve tap (card gone)', 'first content (median)': ms, failed: ms == null ? 1 : 0 }); raw.approve = ms; }
const p = { ...PROFILES[PROFILE], ...over };
console.log(`\nphone-path model "${PROFILE}": ${p.rttMs} ms RTT ±${p.jitterMs}, ${p.lossPct}% loss, ${(p.downBps * 8 / 1e6).toFixed(0)} Mbit down; tunnel asleep after ${p.idleAfterMs / 1000} s silence → first packet waits ${p.idleStallMs.join('–')} ms, then ${p.relayMs} ms via relay at ${p.relayRttMs} ms RTT; TLS + HTTP/2 front; CPU 3x; ${RUNS} runs each; ms since navigation start\n`);
console.table(rows); console.log('tunnel:', JSON.stringify(path.tunnel.stats()));
if (process.argv.includes('--json')) console.log(JSON.stringify(raw));
// budgets on the model (the real-phone budgets are checked against /api/timing/summary): warm < 1 s, cold after idle < 4 s, approve < 400 ms
const B = { 'WARM open: dashboard': 1000, 'WARM open: inbox': 1000, 'COLD open after idle: dashboard': 4000, 'COLD open after idle: inbox': 4000, 'approve tap (card gone)': 400 };
let bad = 0; for (const r of rows) { const lim = B[r.scenario]; if (lim == null) continue; const v = r['first content (worst)'] ?? r['first content (median)']; if (v == null || v > lim || r.failed) { bad++; console.log(`OVER BUDGET: ${r.scenario}: ${v} ms > ${lim} ms${r.failed ? ` (${r.failed} failed)` : ''}`); } }
await send('Browser.close').catch(() => {}); chrome.kill(); srv.kill(); path.close();
process.exit(CHECK && bad ? 1 : 0);
