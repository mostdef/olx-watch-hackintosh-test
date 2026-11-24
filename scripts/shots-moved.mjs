// Screenshots of the The moved chip (list + deck) and its Move-back sheet at 390 px.  node scripts/shots-moved.mjs [outdir]   (runs on a throw-away copy of the data)
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { makeDevData } from './lib/devdata.mjs';
const srcDir = '.', outDir = process.argv[2] ?? 'docs/screenshots';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const dev = makeDevData('olxw-axis-'); const PORT = 4863, BASE = `http://localhost:${PORT}`;
// production may have no pending offers: re-open some rejected ones in the THROW-AWAY copy only
import { execFileSync } from 'node:child_process';
for (const [it, n] of [[5, 30], [4, 12]]) execFileSync('sqlite3', [dev.db, `UPDATE offer_items SET status='pending', decided_at=NULL WHERE rowid IN (SELECT rowid FROM offer_items WHERE status='rejected' AND removed_at IS NULL AND out_of_scope=0 AND item_id=${it} ORDER BY rowid DESC LIMIT ${n})`]);
const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/server.ts'], { cwd: resolve(srcDir), stdio: 'ignore', env: { ...process.env, PORT: String(PORT), OLX_WATCH_DATA: dev.dir, OLX_WATCH_DB: dev.db, OLX_WATCH_SCHEDULE: 'off', OLX_WATCH_NO_ARCHIVE_WORKER: '1', OLX_WATCH_NO_DIAG_LISTENER: '1', OLX_WATCH_BACKUPS: `${dev.dir}/backups`, OLX_WATCH_EXPORTS: `${dev.dir}/exports` } });
for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch {} await sleep(200); }
const cport = 9983; const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${cport}`, `--user-data-dir=${dev.dir}/prof`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
let ws, id = 0; const pend = new Map();
for (let i = 0; i < 40; i++) { try { const t = await (await fetch(`http://127.0.0.1:${cport}/json`)).json(); ws = new WebSocket(t.find((x) => x.type === 'page').webSocketDebuggerUrl); break; } catch { await sleep(300); } }
await new Promise((r) => (ws.onopen = r)); ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } };
const send = (method, params = {}) => new Promise((res) => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (e) => (await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value;
await send('Page.enable'); await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
const touch = (type, x, y) => send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
const shot = async (name) => { const r = await send('Page.captureScreenshot', { format: 'jpeg', quality: 86 }); writeFileSync(`${outDir}/${name}.jpg`, Buffer.from(r.result.data, 'base64')); console.log('saved', name); };
const post = (p, b) => fetch(BASE + '/api' + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then((r) => r.json());
await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
const ov = await (await fetch(BASE + '/api/overview?range=30d')).json(); const items = ov.items.filter((i) => i.counts.pending > 2).sort((a, b) => b.counts.pending - a.counts.pending);
console.log("pending items:", ov.items.map((i) => i.id + ":" + i.counts.pending).join(" "), "total", ov.stats.pending);
const from = items[0], to = ov.items.find((i) => i.id !== from.id && /fender|helix|ps|xbox/i.test(i.name)) ?? ov.items.find((i) => i.id !== from.id);
const offs = await (await fetch(`${BASE}/api/items/${from.id}/offers?view=pending&limit=3`)).json(); await post(`/items/${from.id}/offers/${offs[0].id}/move`, { to_item: to.id, mode: 'keep' });
const tap = async (sel) => { const r = await ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({block:'center'}); const b=e.getBoundingClientRect(); return {x:b.left+b.width/2,y:b.top+b.height/2}})()`); await touch('touchStart', r.x, r.y); await touch('touchEnd'); await sleep(900); };
await send('Page.navigate', { url: `${BASE}/?s=${Date.now()}#/item/${to.id}/pending` }); await sleep(3500); await ev(`document.getElementById('installhint').innerHTML=''; document.querySelector('.offer [data-unmove]').closest('.offer').scrollIntoView({block:'center'}); 1`); await sleep(700); await shot('moved-1-list-chip');
await tap('.offer [data-unmove]'); await sleep(500); await shot('moved-2-move-back-sheet'); await ev(`document.querySelector('#sheet [data-close]').click(); 1`); await sleep(400);
await send('Page.navigate', { url: `${BASE}/?s=${Date.now()}#/inbox/deck/${to.id}` }); await sleep(3000);
for (let i = 0; i < 40 && !(await ev(`!!document.querySelector('.dcard.d0 [data-unmove]')`)); i++) { await ev(`document.querySelector('[data-act=reject]').click(); 1`); await sleep(450); }
await sleep(500); await shot('moved-3-deck-chip');
await send('Browser.close').catch(() => {}); chrome.kill(); srv.kill(); process.exit(0);
