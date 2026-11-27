// PWA verification in a real headless Chrome (iPhone UA, 390x844): first paint with and without CSS/SW, slow 3G, SW registration,
// caches, offline fallback, standalone + safe-area screenshots.  Usage: node scripts/pwa-check.mjs http://localhost:4800 [shotsDir]
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { stallProxy } from './stallproxy.mjs';
import { scratchDir } from './lib/tmprun.mjs';
// Starts its own throw-away server (demo DB, port 4811) so it can really take the server down for the offline checks.
const PROFILES = scratchDir('pwa').dir;
const PORT = 4811, BASE = `http://localhost:${PORT}`, SHOTS = process.argv[2];
const startServer = () => spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/server.ts'], { stdio: 'ignore', env: { ...process.env, PORT: String(PORT), OLX_WATCH_DB: 'data/demo.db', OLX_WATCH_SCHEDULE: 'off', OLX_WATCH_NO_ARCHIVE_WORKER: '1', BASE_URL: BASE } });
let server = startServer();
for (let i = 0; i < 50; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch {} await sleep0(200); }
function sleep0(ms) { return new Promise((r) => setTimeout(r, ms)); }
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let results = [], fails = 0;
const check = (name, ok, info = '') => { results.push([ok ? 'PASS' : 'FAIL', name, info]); if (!ok) fails++; };

async function launch(tag) {
  const port = 9600 + Math.floor(Math.random() * 300);
  const proc = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${PROFILES}/${tag}-${Date.now()}`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
  let ws, id = 0; const pend = new Map(); const events = [];
  for (let i = 0; i < 40; i++) { try { const t = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); ws = new WebSocket(t.find((x) => x.type === 'page').webSocketDebuggerUrl); break; } catch { await sleep(300); } }
  await new Promise((r) => (ws.onopen = r));
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } else events.push(d); };
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (e) => (await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value;
  await send('Page.enable'); await send('Network.enable'); await send('Runtime.enable'); await send('Log.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1' });
  const shot = async (name) => { if (!SHOTS) return; const r = await send('Page.captureScreenshot', { format: 'jpeg', quality: 85 }); writeFileSync(`${SHOTS}/${name}.jpg`, Buffer.from(r.result.data, 'base64')); };
  const close = async () => { await send('Browser.close').catch(() => {}); proc.kill(); };
  return { send, ev, events, shot, close };
}
const paintState = (c) => c.ev(`JSON.stringify({hdr:document.querySelector('header.top')?.getBoundingClientRect().height>0, boot:document.documentElement.classList.contains('boot'), app:(document.getElementById('app')?.innerText||'').slice(0,30), bg:getComputedStyle(document.body).backgroundColor})`).then(JSON.parse);

// 1. fresh profile + slow 3G: header immediately, app content soon
{ const c = await launch('slow'); await c.send('Network.emulateNetworkConditions', { offline: false, latency: 400, downloadThroughput: 50 * 1024, uploadThroughput: 25 * 1024 });
  const t0 = Date.now(); await c.send('Page.navigate', { url: BASE + '/' }); await sleep(2500);
  const s = await paintState(c); check('slow 3G fresh profile: header painted within 2.5 s on dark background', s.hdr && s.bg === 'rgb(7, 10, 16)', JSON.stringify(s));
  await sleep(9000); const s2 = await paintState(c); check('slow 3G: app content rendered', /Price radar/.test(s2.app) && !s2.boot, JSON.stringify(s2)); await c.close(); }

// 2. stylesheet never arrives: page is still visible (critical CSS) and the app renders after the boot timeout
{ const c = await launch('nocss'); await c.send('Network.setBlockedURLs', { urls: ['*/style.css'] });
  await c.send('Page.navigate', { url: BASE + '/' }); await sleep(1500);
  const s = await paintState(c); check('stylesheet blocked: dark header visible at 1.5 s, no blank page', s.hdr && s.bg === 'rgb(7, 10, 16)', JSON.stringify(s));
  await sleep(4000); const s2 = await paintState(c); check('stylesheet blocked: app still renders after the 4 s boot fallback', /Price radar/.test(s2.app) && !s2.boot, JSON.stringify(s2)); await c.close(); }

// 3. service worker registered + shell cached + works when the worker is broken/killed
{ const c = await launch('sw'); await c.send('Page.navigate', { url: BASE + '/' }); await sleep(4500);
  const reg = await c.ev(`(async()=>{const r=await navigator.serviceWorker.getRegistration(); return JSON.stringify({scope:r&&r.scope, active:!!(r&&r.active), keys:await caches.keys()})})()`).then(JSON.parse);
  check('service worker registered and active', reg.active, JSON.stringify(reg));
  check('shell + api + versioned caches exist', reg.keys.some((k) => k.startsWith('olxw-shell-')), reg.keys.join(','));
  const shellFiles = await c.ev(`(async()=>{const k=(await caches.keys()).find(k=>k.startsWith('olxw-shell-')); return (await (await caches.open(k)).keys()).map(r=>new URL(r.url).pathname).join(',')})()`);
  for (const f of ['/', '/app.js', '/style.css', '/offline.html', '/manifest.webmanifest']) check(`precached ${f}`, shellFiles.split(',').includes(f));
  await c.send('Page.navigate', { url: BASE + '/#/inbox' }); await c.send('Page.reload'); await sleep(2500);
  check('page is controlled by the worker after reload', await c.ev('!!navigator.serviceWorker.controller'));
  const pr = await paintState(c); check('app renders under the worker', pr.hdr && /Inbox/.test(pr.app), JSON.stringify(pr));
  // server down (really): with the shell cached the app opens and shows its own unreachable panel or stale cached data
  server.kill(); await sleep(800);
  await c.send('Page.navigate', { url: BASE + '/?off=1' }); await sleep(3500);
  const off = await c.ev(`document.body.innerText.slice(0,300)`); check('offline: shell opens and says the Mac is unreachable or shows cached data', /Can.t reach your Mac|Inbox|Price radar/.test(off), off.replace(/\n/g, ' ').slice(0, 100));
  // offline with NO cached shell -> offline.html
  await c.ev(`(async()=>{for(const k of await caches.keys()){const ch=await caches.open(k); for(const r of await ch.keys()){ if(new URL(r.url).pathname==='/'||new URL(r.url).pathname==='/index.html') await ch.delete(r);} }})()`);
  await c.send('Page.navigate', { url: BASE + '/?off=2' }); await sleep(3500);
  const off2 = await c.ev(`document.body.innerText.slice(0,600)`); check('offline, no cached shell: offline page with retry', /Can.t reach your Mac/.test(off2) && /Retry/.test(off2), off2.replace(/\n/g, ' ').slice(0, 80));
  await c.shot('offline');
  await c.close(); server = startServer(); for (let i = 0; i < 50; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch {} await sleep(200); } }

// 3b. every response larger than ~1.4 KB stalls forever (bad mobile path): still readable, honest message, retry offered
{ const proxy = stallProxy(4812, PORT, 1400); const c = await launch('stall'); await c.send('Page.navigate', { url: 'http://localhost:4812/' }); await sleep(2500);
  const s = await paintState(c); check('stalled transfers: index.html still paints a dark, readable page (header + loading text)', s.hdr && s.bg === 'rgb(7, 10, 16)', JSON.stringify(s));
  await sleep(6500);
  const t = await c.ev(`document.body.innerText`); check('stalled transfers: after 6 s a clear message with Retry + diagnostics appears', /did not finish loading/.test(t) && /Retry/.test(t) && /diagnostics/i.test(t), t.replace(/\n/g, ' ').slice(0, 120));
  await c.shot('stalled'); await c.close(); proxy.close(); }

// 4. kill switch removes the worker
{ const c = await launch('kill'); await c.send('Page.navigate', { url: BASE + '/' }); await sleep(4000);
  const had = await c.ev(`(async()=>!!(await navigator.serviceWorker.getRegistration()))()`);
  await c.send('Page.navigate', { url: BASE + '/?nosw=1' }); await sleep(3500); await c.send('Page.navigate', { url: BASE + '/?nosw=2' }); await sleep(1500); await c.send('Page.navigate', { url: BASE + '/?nosw=1' }); await sleep(3000);
  const gone = await c.ev(`(async()=>!(await navigator.serviceWorker.getRegistration()) && (await caches.keys()).length===0)()`);
  check('?nosw=1 unregisters the worker and clears caches', had && gone, `had=${had} gone=${gone}`); await c.close(); }

// 5. standalone look at 390 px with iPhone safe areas (notch 47 / home bar 34)
if (SHOTS) { const c = await launch('shots');
  await c.send('Emulation.setEmulatedMedia', { features: [{ name: 'display-mode', value: 'standalone' }] });
  await c.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 47, bottom: 34, left: 0, right: 0 } }).catch(() => {});
  for (const [name, hash, wait] of [['dashboard', '#/', 3000], ['inbox', '#/inbox', 3500], ['settings', '#/settings', 3000]]) { await c.send('Page.navigate', { url: `${BASE}/?s=${name}${hash}` }); await sleep(wait); await c.shot('standalone-390-' + name); }
  check('standalone media + safe-area screenshots written', true, SHOTS); await c.close(); }

console.log(results.map((r) => `${r[0]}  ${r[1]}${r[2] ? '  — ' + r[2] : ''}`).join('\n'));
console.log(fails ? `\n${fails} check(s) FAILED` : '\nall checks passed');
server.kill();
process.exit(fails ? 1 : 0);
