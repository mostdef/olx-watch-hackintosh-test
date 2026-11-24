// Screenshot of the item-page price chart at 390 px.  node scripts/shots-axis.mjs <server-src-dir> <out.jpg>   (runs on a throw-away copy of the data)
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { makeDevData } from './lib/devdata.mjs';
const [srcDir = '.', out = 'docs/screenshots/axis.jpg'] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const dev = makeDevData('olxw-axis-'); const PORT = 4860, BASE = `http://localhost:${PORT}`;
const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/server.ts'], { cwd: resolve(srcDir), stdio: 'ignore', env: { ...process.env, PORT: String(PORT), OLX_WATCH_DATA: dev.dir, OLX_WATCH_DB: dev.db, OLX_WATCH_SCHEDULE: 'off', OLX_WATCH_NO_ARCHIVE_WORKER: '1', OLX_WATCH_NO_DIAG_LISTENER: '1', OLX_WATCH_BACKUPS: `${dev.dir}/backups`, OLX_WATCH_EXPORTS: `${dev.dir}/exports` } });
for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch {} await sleep(200); }
const cport = 9980; const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${cport}`, `--user-data-dir=${dev.dir}/prof`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
let ws, id = 0; const pend = new Map();
for (let i = 0; i < 40; i++) { try { const t = await (await fetch(`http://127.0.0.1:${cport}/json`)).json(); ws = new WebSocket(t.find((x) => x.type === 'page').webSocketDebuggerUrl); break; } catch { await sleep(300); } }
await new Promise((r) => (ws.onopen = r)); ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } };
const send = (method, params = {}) => new Promise((res) => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (e) => (await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value;
await send('Page.enable'); await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
const ov = await (await fetch(BASE + '/api/overview?range=30d')).json(); const it = ov.items.sort((a, b) => b.counts.active_approved - a.counts.active_approved)[0];
await send('Page.navigate', { url: `${BASE}/?s=${Date.now()}#/item/${it.id}` }); await sleep(3500);
await ev(`document.getElementById('installhint').innerHTML=''; document.getElementById('main').scrollIntoView({block:'center'}); 1`); await sleep(600);
const r = await ev(`(()=>{const b=document.getElementById('main').getBoundingClientRect(); return {x:b.left,y:b.top+scrollY,w:b.width,h:b.height}})()`);
const shot = await send('Page.captureScreenshot', { format: 'jpeg', quality: 88, clip: { x: 0, y: Math.max(0, r.y - 6), width: 390, height: r.h + 12, scale: 1 } });
writeFileSync(out, Buffer.from(shot.result.data, 'base64')); console.log('saved', out, JSON.stringify({ item: it.name, gutter: await ev(`(()=>{const t=[...document.querySelectorAll('#main .grid text')].filter(x=>x.getAttribute('text-anchor')==='end').map(x=>x.textContent); return t.join(' ')})()`) }));
await send('Browser.close').catch(() => {}); chrome.kill(); srv.kill(); process.exit(0);
