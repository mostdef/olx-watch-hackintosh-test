// Screenshots of the Autopilot toggle, backlog confirmation and the auto-approved view at 390 px (throw-away copy).  node scripts/shots-auto.mjs [outdir]   (runs on a throw-away copy of the data)
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { makeDevData } from './lib/devdata.mjs';
const srcDir = '.', outDir = process.argv[2] ?? 'docs/screenshots';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const dev = makeDevData('olxw-axis-'); const PORT = 4867, BASE = `http://localhost:${PORT}`;
import { execFileSync } from 'node:child_process';
for (const [it, n] of [[5, 30]]) execFileSync('sqlite3', [dev.db, `UPDATE offer_items SET status='pending', decided_at=NULL WHERE rowid IN (SELECT rowid FROM offer_items WHERE status='rejected' AND removed_at IS NULL AND out_of_scope=0 AND item_id=${it} ORDER BY rowid DESC LIMIT ${n})`]);
const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/server.ts'], { cwd: resolve(srcDir), stdio: 'ignore', env: { ...process.env, PORT: String(PORT), OLX_WATCH_DATA: dev.dir, OLX_WATCH_DB: dev.db, OLX_WATCH_SCHEDULE: 'off', OLX_WATCH_NO_ARCHIVE_WORKER: '1', OLX_WATCH_NO_DIAG_LISTENER: '1', OLX_WATCH_BACKUPS: `${dev.dir}/backups`, OLX_WATCH_EXPORTS: `${dev.dir}/exports` } });
for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch {} await sleep(200); }
const cport = 9987; const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${cport}`, `--user-data-dir=${dev.dir}/prof`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
let ws, id = 0; const pend = new Map();
for (let i = 0; i < 40; i++) { try { const t = await (await fetch(`http://127.0.0.1:${cport}/json`)).json(); ws = new WebSocket(t.find((x) => x.type === 'page').webSocketDebuggerUrl); break; } catch { await sleep(300); } }
await new Promise((r) => (ws.onopen = r)); ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } };
const send = (method, params = {}) => new Promise((res) => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (e) => (await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value;
await send('Page.enable'); await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
const touch = (type, x, y) => send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
const shot = async (name) => { const r = await send('Page.captureScreenshot', { format: 'jpeg', quality: 86 }); writeFileSync(`${outDir}/${name}.jpg`, Buffer.from(r.result.data, 'base64')); console.log('saved', name); };
const tap = async (sel) => { const r = await ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({block:'center'}); const b=e.getBoundingClientRect(); return {x:b.left+b.width/2,y:b.top+b.height/2}})()`); await touch('touchStart', r.x, r.y); await touch('touchEnd'); await sleep(900); };
const ITEM = 5;
await send('Page.navigate', { url: `${BASE}/?s=${Date.now()}#/item/${ITEM}/pending` }); await sleep(3500); await ev(`document.getElementById('installhint').innerHTML=''; 1`);
await tap('#ap-toggle'); await sleep(2500); await ev(`document.getElementById('autobar').scrollIntoView({block:'start'}); window.scrollBy(0,-130); 1`); await sleep(600); await shot('auto-1-toggle');
await tap('#ap-bl'); await sleep(700); await shot('auto-2-backlog'); await tap('#sheet #ap-go'); await sleep(2500);
await send('Page.navigate', { url: `${BASE}/?s=${Date.now()}#/item/${ITEM}/auto` }); await sleep(3500); await ev(`document.getElementById('installhint').innerHTML=''; document.getElementById('tabs').scrollIntoView({block:'start'}); window.scrollBy(0,-120); 1`); await sleep(900); await shot('auto-3-approved-view');
await send('Browser.close').catch(() => {}); chrome.kill(); srv.kill(); process.exit(0);
