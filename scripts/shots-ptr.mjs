// Screenshots of the Dashboard pull-to-refresh indicator at 390 px.  node scripts/shots-ptr.mjs [outdir]   (runs on a throw-away copy of the data)
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { makeDevData } from './lib/devdata.mjs';
const srcDir = '.', outDir = process.argv[2] ?? 'docs/screenshots';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const dev = makeDevData('olxw-axis-'); const PORT = 4862, BASE = `http://localhost:${PORT}`;
const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/server.ts'], { cwd: resolve(srcDir), stdio: 'ignore', env: { ...process.env, PORT: String(PORT), OLX_WATCH_DATA: dev.dir, OLX_WATCH_DB: dev.db, OLX_WATCH_SCHEDULE: 'off', OLX_WATCH_NO_ARCHIVE_WORKER: '1', OLX_WATCH_NO_DIAG_LISTENER: '1', OLX_WATCH_BACKUPS: `${dev.dir}/backups`, OLX_WATCH_EXPORTS: `${dev.dir}/exports` } });
for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch {} await sleep(200); }
const cport = 9982; const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${cport}`, `--user-data-dir=${dev.dir}/prof`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
let ws, id = 0; const pend = new Map();
for (let i = 0; i < 40; i++) { try { const t = await (await fetch(`http://127.0.0.1:${cport}/json`)).json(); ws = new WebSocket(t.find((x) => x.type === 'page').webSocketDebuggerUrl); break; } catch { await sleep(300); } }
await new Promise((r) => (ws.onopen = r)); ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } };
const send = (method, params = {}) => new Promise((res) => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (e) => (await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value;
await send('Page.enable'); await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
const touch = (type, x, y) => send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
const shot = async (name) => { const r = await send('Page.captureScreenshot', { format: 'jpeg', quality: 86 }); writeFileSync(`${outDir}/${name}.jpg`, Buffer.from(r.result.data, 'base64')); console.log('saved', name); };
await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
await send('Page.navigate', { url: `${BASE}/?s=${Date.now()}#/` }); await sleep(3500);
await ev(`document.getElementById('installhint').innerHTML=''; window.scrollTo(0,0); 1`); await sleep(600);
const y = await ev(`(()=>{const r=document.querySelector('#app h1').getBoundingClientRect(); return Math.round(r.top + r.height/2)})()`);
await touch('touchStart', 200, y); for (let i = 1; i <= 10; i++) { await touch('touchMove', 200, y + i * 20); await sleep(25); } await sleep(200); await shot('ptr-dashboard-pull');
await touch('touchEnd'); await sleep(1800); await shot('ptr-dashboard-updated');
await send('Browser.close').catch(() => {}); chrome.kill(); srv.kill(); process.exit(0);
