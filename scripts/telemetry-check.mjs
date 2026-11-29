// Checks the load telemetry end to end in headless Chrome on a throw-away copy of the data: the page beacon arrives with milestones and the
// service-worker log, a load that never gets its app script is reported as "stuck", the network test page is NOT answered by the worker and
// stores its result, and the per-request log sees requests that come through a forwarding front door.   node scripts/telemetry-check.mjs
import { spawn } from 'node:child_process';
import http from 'node:http';
import { makeDevData } from './lib/devdata.mjs';
const PORT = 4823, BASE = `http://localhost:${PORT}`, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dev = makeDevData(); const tmp = dev.dir;
// the copy of production carries the owner's REAL phone beacons: they would be picked up as "the most recent open". Start from empty telemetry.
{ const { execFileSync } = await import('node:child_process'); execFileSync('sqlite3', [dev.db, 'DELETE FROM client_timing; DELETE FROM request_timing;']); }
const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/server.ts'], { stdio: 'ignore', env: { ...process.env, PORT: String(PORT), OLX_WATCH_DATA: tmp, OLX_WATCH_DB: dev.db, OLX_WATCH_SCHEDULE: 'off', OLX_WATCH_NO_ARCHIVE_WORKER: '1', OLX_WATCH_NO_DIAG_LISTENER: '1', OLX_WATCH_NO_TAILSCALE: '1', BASE_URL: BASE, OLX_WATCH_BACKUPS: `${tmp}/backups`, OLX_WATCH_EXPORTS: `${tmp}/exports` } });
for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch {} await sleep(200); }
// a forwarding front door like the tailnet listener / tailscale serve (adds X-Forwarded-For), optionally withholding the app script
let dropApp = false;
const FPORT = 4824, front = http.createServer((req, res) => {
  if (dropApp && req.url.startsWith('/app.js')) return;   // never answered
  const up = http.request({ host: '127.0.0.1', port: PORT, path: req.url, method: req.method, headers: { ...req.headers, 'x-forwarded-for': '100.96.207.87', 'x-olxw-listener': 'ip', 'x-olxw-conn': `c1.1.${req.socket.remotePort}` } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  up.on('error', () => res.destroy()); req.pipe(up); }).listen(FPORT);
const FBASE = `http://localhost:${FPORT}`;
const cport = 9600 + Math.floor(Math.random() * 90);
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${cport}`, `--user-data-dir=${tmp}/prof`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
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
const until = async (fn, ms) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return null; await sleep(150); } };
await send('Page.enable'); await send('Runtime.enable');
await send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1' });
const recent = async (q = '') => (await fetch(`${BASE}/api/timing/recent?n=20&full${q}`)).json();
const results = []; const step = async (name, fn) => { try { const note = await fn(); results.push([String(note).startsWith('FAIL') ? 'FAIL' : 'PASS', name, note ?? '']); } catch (e) { results.push(['FAIL', name, e.message]); } };

await step('first open (no worker yet): load beacon with milestones, navigation + resource timing', async () => {
  await send('Page.navigate', { url: FBASE + '/#/inbox' });
  const r = await until(async () => (await recent('&kind=load'))[0], 9000); if (!r) return 'FAIL no load beacon';
  const p = r.payload, miss = ['app', 'api', 'content', 'dcl'].filter((k) => !(p.m[k] >= 0));
  if (miss.length) return 'FAIL missing milestones ' + miss.join(',') + ' ' + JSON.stringify(p.m);
  if (!(p.nav && p.nav.ttfb >= 0) || !p.res.some((x) => x[0] === '/app.js') || !p.res.some((x) => x[0].startsWith('/api/'))) return 'FAIL nav/resource timing missing';
  if (r.origin !== 'ip' || r.ip !== '100.96.207.87' || r.sw !== 0 || r.route !== 'inbox') return `FAIL columns ${r.origin} ${r.ip} ${r.sw} ${r.route}`;
  return `app ${p.m.app} ms, first api ${p.m.api} ms, content ${p.m.content} ms, photo ${p.m.photo ?? '–'} ms, ${p.res.length} resources, idle ${p.idle}`; });
await step('second open: worker controls, beacon carries the worker log (cache hits for the shell) and the idle gap', async () => {
  await sleep(2500); const n0 = (await recent('&kind=load')).length;
  await send('Page.navigate', { url: FBASE + '/?x=2#/' });
  const r = await until(async () => { const a = await recent('&kind=load'); return a.length > n0 ? a[0] : null; }, 9000); if (!r) return 'FAIL no second beacon';
  const p = r.payload; if (!r.sw || !p.sw || !Array.isArray(p.sw.log)) return 'FAIL no worker log: ' + JSON.stringify(p.sw).slice(0, 100);
  const hits = p.sw.log.filter((e) => e[3] === 'cache').length, nav = p.sw.log.find((e) => e[2] === 'nav');
  if (!nav || nav[3] !== 'cache' || hits < 3) return `FAIL worker log nav=${JSON.stringify(nav)} hits=${hits}`;
  if (!(p.idle >= 0 && p.idle < 60000)) return 'FAIL idle gap ' + p.idle;
  return `worker: ${hits} cache hits, nav from cache in ${nav[4]} ms; idle gap ${p.idle} ms; content ${p.m.content} ms`; });
await step('network test page under the worker is the real test page (not the app shell) and stores its result', async () => {
  await send('Page.navigate', { url: FBASE + '/diag.html' }); await sleep(800);
  const isTest = await ev(`document.title.includes('network test') && !!document.querySelector('[data-net=mobile]')`); if (!isTest) return 'FAIL /diag.html was answered with: ' + await ev('document.title');
  await ev(`document.querySelector('[data-net=mobile]').click(); 1`);
  const ok = await until(async () => (await recent('&kind=diag'))[0], 20000); if (!ok) return 'FAIL no diag result stored';
  await ev(`document.getElementById('skip').click(); 1`);
  const s = ok.payload.steps; if (!(s.seq?.length === 12 && s.sizes?.length === 8 && s.par?.reqs?.length === 20)) return 'FAIL steps incomplete ' + JSON.stringify(Object.keys(s));
  if (!s.seq.every((x) => x.ok) || !s.sizes.every((x) => x.ok)) return 'FAIL requests failed';
  return `seq first ${s.seq[0].ms} ms, 1 MB ${s.sizes[7].ms} ms, 20 parallel ${s.par.wall} ms; origin ${ok.origin}, network ${ok.network}`; });
await step('a load whose app script never arrives is reported as "stuck" (with the stalled resource)', async () => {
  await send('Page.navigate', { url: FBASE + '/?nosw=1' }); await sleep(2500);   // drop the worker so the script must come from the network
  dropApp = true; await send('Page.navigate', { url: FBASE + '/?z=3&nosw=1' });
  const r = await until(async () => (await recent('&kind=stuck'))[0], 12000); dropApp = false; if (!r) return 'FAIL no stuck beacon';
  return r.app_ms == null && r.payload.m.app == null ? `stuck beacon after ${r.payload.now} ms, app script never ran` : 'FAIL stuck beacon claims the app ran'; });
await step('per-request log: arrival time, handler time, bytes, connection, gap since the previous request', async () => {
  const rows = await (await fetch(`${BASE}/api/timing/requests?since=${Date.now() - 120000}`)).json();
  const app = rows.find((x) => x.path === '/app.js' && x.status === 200), ping = rows.filter((x) => x.path === '/api/diag/ping');
  if (!app || !(app.bytes > 5000) || !(app.ms >= 0) || app.origin !== 'ip' || !/^c1\./.test(app.conn)) return 'FAIL ' + JSON.stringify(app);
  return `${rows.length} requests logged; /app.js ${app.bytes} B in ${app.sent_ms} ms; ${ping.length} pings`; });
await step('summary endpoint groups the recorded opens', async () => {
  const s = await (await fetch(`${BASE}/api/timing/summary`)).json(); return s.total >= 3 && s.groups.length >= 2 ? s.groups.map((g) => `${g.key}: n=${g.n} stuck=${g.stuck}`).join(' ; ') : 'FAIL ' + JSON.stringify(s).slice(0, 200); });
console.log(results.map((r) => `${r[0]}  ${r[1]}${r[2] ? '  — ' + r[2] : ''}`).join('\n'));
const bad = results.filter((r) => r[0] === 'FAIL').length; console.log(bad ? `\n${bad} FAILED` : '\nall passed');
await send('Browser.close').catch(() => {}); chrome.kill(); srv.kill(); front.close(); process.exit(bad ? 1 : 0);
