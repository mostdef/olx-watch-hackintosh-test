// Screenshots at 390 px of the new flows (grid, deck mid-swipe, end state, viewer, sticky item bar, pull-to-refresh, archive). Runs on a throw-away data copy.
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { makeDevData } from './lib/devdata.mjs';
const OUT = process.argv[2] ?? 'docs/screenshots'; mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const dev = makeDevData('olxw-shots-'); const PORT = 4830, BASE = `http://localhost:${PORT}`;
const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/server.ts'], { stdio: 'ignore', env: { ...process.env, PORT: String(PORT), OLX_WATCH_DATA: dev.dir, OLX_WATCH_DB: dev.db, OLX_WATCH_SCHEDULE: 'off', OLX_WATCH_NO_ARCHIVE_WORKER: '1', BASE_URL: BASE, OLX_WATCH_BACKUPS: `${dev.dir}/b`, OLX_WATCH_EXPORTS: `${dev.dir}/e` } });
for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch {} await sleep(200); }
const cport = 9950; const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${cport}`, `--user-data-dir=${dev.dir}/prof`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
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
await send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 47, bottom: 34, left: 0, right: 0 } }).catch(() => {});
const api = async (p) => (await fetch(BASE + '/api' + p)).json();
const touch = (type, x, y) => send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
const inbox = await api('/inbox'); const big = inbox.categories[0], small = [...inbox.categories].sort((a, b) => a.pending - b.pending)[0];
await go('#/inbox'); await shot('v3-inbox-grid');
await go(`#/inbox/deck/${big.id}`); await sleep(1200); await shot('v3-deck-card');
// mid-swipe: drag the info area to the right and hold -> APPROVE stamp
const g = await ev(`(()=>{const r=document.querySelector('.dcard.d0 .din').getBoundingClientRect(); return {x:r.left,y:r.top}})()`);
await touch('touchStart', g.x + 70, g.y + 40); for (let i = 1; i <= 8; i++) { await touch('touchMove', g.x + 70 + i * 16, g.y + 40 + i * 2); await sleep(25); } await sleep(150); await shot('v3-deck-swipe-approve');
await touch('touchMove', g.x + 30, g.y + 40); await touch('touchEnd', g.x + 30, g.y + 40); await sleep(500);
// photo carousel: flip once then screenshot with dots, then the fullscreen viewer
const p = await ev(`(()=>{const r=document.querySelector('.dcard.d0 .dph').getBoundingClientRect(); return {x:r.left,y:r.top,w:r.width}})()`);
await touch('touchStart', p.x + p.w - 30, p.y + 120); for (let i = 1; i <= 6; i++) { await touch('touchMove', p.x + p.w - 30 - i * 40, p.y + 122); await sleep(20); } await touch('touchEnd', p.x + 40, p.y + 122); await sleep(700); await shot('v3-deck-photo-dots');
await touch('touchStart', p.x + p.w / 2, p.y + 120); await touch('touchEnd', p.x + p.w / 2, p.y + 120); await sleep(900); await shot('v3-deck-viewer'); await ev(`document.querySelector('#viewer [data-x]')?.click(); 1`);
// end state: approve the whole smallest category via the buttons
await go(`#/inbox/deck/${small.id}`); await sleep(1000); for (let i = 0; i < small.pending + 1; i++) { await ev(`document.querySelector('[data-act=approve]')?.click(); 1`); await sleep(500); } await sleep(1500); await shot('v3-deck-end-state');
// sticky item bar mid-scroll + pull-to-refresh indicator + archive + offer page
await go(`#/item/${big.id}/pending`); await ev('window.scrollTo(0, 1400)'); await sleep(700); await shot('v3-item-sticky-bar');
await go('#/inbox'); await touch('touchStart', 195, 140); for (let i = 1; i <= 8; i++) { await touch('touchMove', 195, 140 + i * 24); await sleep(25); } await sleep(150); await shot('v3-pull-to-refresh'); await touch('touchEnd', 195, 330); await sleep(1500);
await go('#/archive'); await shot('v3-archive');
const aoid = await ev(`document.querySelector('#arc-grid .offer')?.getAttribute('href')`); if (aoid) { await go(aoid); await shot('v3-offer-saved-copy'); }
await go('#/settings'); await ev('window.scrollTo(0, 520)'); await sleep(500); await shot('v3-settings-archive');
await send('Browser.close').catch(() => {}); chrome.kill(); srv.kill(); process.exit(0);
