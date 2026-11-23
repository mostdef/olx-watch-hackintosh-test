// Screenshots at 390 px: Move sheet with the pinned "+ New list…" row, the inline new-list step, the sort sheet and a sorted list. Runs on a throw-away data copy.
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { makeDevData } from './lib/devdata.mjs';
const OUT = process.argv[2] ?? 'docs/screenshots'; mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const dev = makeDevData('olxw-shots-'); const PORT = 4840, BASE = `http://localhost:${PORT}`;
const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/server.ts'], { stdio: 'ignore', env: { ...process.env, PORT: String(PORT), OLX_WATCH_DATA: dev.dir, OLX_WATCH_DB: dev.db, OLX_WATCH_SCHEDULE: 'off', OLX_WATCH_NO_ARCHIVE_WORKER: '1', BASE_URL: BASE, OLX_WATCH_BACKUPS: `${dev.dir}/b`, OLX_WATCH_EXPORTS: `${dev.dir}/e` } });
for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch {} await sleep(200); }
const cport = 9951; const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${cport}`, `--user-data-dir=${dev.dir}/prof`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
let ws, id = 0; const pend = new Map();
for (let i = 0; i < 40; i++) { try { const t = await (await fetch(`http://127.0.0.1:${cport}/json`)).json(); ws = new WebSocket(t.find((x) => x.type === 'page').webSocketDebuggerUrl); break; } catch { await sleep(300); } }
await new Promise((r) => (ws.onopen = r)); ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } };
const send = (m, p = {}) => new Promise((res) => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params: p })); });
const ev = async (e) => (await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value;
const shot = async (name) => { const r = await send('Page.captureScreenshot', { format: 'jpeg', quality: 86 }); writeFileSync(`${OUT}/${name}.jpg`, Buffer.from(r.result.data, 'base64')); console.log('saved', name); };
const go = async (hash) => { await send('Page.navigate', { url: `${BASE}/?s=${Date.now()}${hash}` }); await sleep(2600); await ev(`document.getElementById('installhint').innerHTML=''; 1`); };
await send('Page.enable'); await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148' });
await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
const api = async (p) => (await fetch(BASE + '/api' + p)).json();
const touch = (type, x, y) => send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
await send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 47, bottom: 34, left: 0, right: 0 } }).catch(() => {});
const tapEl = async (sel) => { const r = await ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)}); if(!e) return null; if (!e.closest('#sheet')) e.scrollIntoView({block:'center'}); const b=e.getBoundingClientRect(); return {x:b.left+b.width/2,y:b.top+b.height/2}})()`); if (!r) throw new Error('no ' + sel); await touch('touchStart', r.x, r.y); await touch('touchEnd', r.x, r.y); await sleep(700); };
const items = (await api('/items-lite')).sort((a, b) => b.pending - a.pending); const it = items[0];
await go('#/'); await ev(`localStorage.setItem('olxw.inbox','list'); 1`); await go('#/inbox'); await sleep(1200);
await tapEl('.offer [data-move]'); await sleep(600); await shot('newlist-1-move-sheet');
await tapEl('#sheet [data-newlist]'); await sleep(600); await shot('newlist-2-inline-step');
await ev(`document.querySelector('#sheet [data-close]')?.click(); 1`); await sleep(300);
await go(`#/item/${it.id}/pending`); await sleep(900); await shot('sort-1-item-default');
await ev(`document.getElementById('sort-b')?.scrollIntoView({block:'center'}); 1`); await sleep(500); await shot('sort-1-item-default'); await tapEl('#sort-b'); await sleep(600); await shot('sort-2-sheet');
await tapEl('#sheet [data-k=price_asc]'); await sleep(1200); await shot('sort-3-price-low-first');
await go('#/settings'); await ev('window.scrollTo(0, document.body.scrollHeight)'); await sleep(900); await shot('counts-consistency-settings');
srv.kill(); chrome.kill(); process.exit(0);
