// Runs the phone's Network test page (/diag.html) in headless Chrome against a throw-away copy of the data, optionally through the slow-link proxy.
//   node scripts/diag-run.mjs [--rtt 60 --mbit 3]
import { spawn } from 'node:child_process';
import { makeDevData } from './lib/devdata.mjs';
import { slowProxy } from './slowproxy.mjs';
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? Number(process.argv[i + 1]) : d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const dev = makeDevData('olxw-diag-'); const PORT = 4850;
const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/server.ts'], { stdio: 'ignore', env: { ...process.env, PORT: String(PORT), OLX_WATCH_DATA: dev.dir, OLX_WATCH_DB: dev.db, OLX_WATCH_SCHEDULE: 'off', OLX_WATCH_NO_ARCHIVE_WORKER: '1', OLX_WATCH_BACKUPS: `${dev.dir}/backups`, OLX_WATCH_EXPORTS: `${dev.dir}/exports` } });
for (let i = 0; i < 60; i++) { try { if ((await fetch(`http://localhost:${PORT}/healthz`)).ok) break; } catch {} await sleep(200); }
const rtt = arg('--rtt', 0), mbit = arg('--mbit', 0); const proxy = rtt ? slowProxy(4851, PORT, { rttMs: rtt, downBps: (mbit || 3) * 1e6 / 8 }) : null; const base = `http://localhost:${proxy ? 4851 : PORT}`;
const cport = 9970; const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${cport}`, `--user-data-dir=${dev.dir}/prof`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
let ws, id = 0; const pend = new Map();
for (let i = 0; i < 40; i++) { try { const t = await (await fetch(`http://127.0.0.1:${cport}/json`)).json(); ws = new WebSocket(t.find((x) => x.type === 'page').webSocketDebuggerUrl); break; } catch { await sleep(300); } }
await new Promise((r) => (ws.onopen = r)); ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } };
const send = (method, params = {}) => new Promise((res) => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
await send('Page.enable'); await send('Runtime.enable'); await send('Page.navigate', { url: `${base}/diag.html?auto=mobile` });
let txt = ''; for (let i = 0; i < 120; i++) { await sleep(500); txt = (await send('Runtime.evaluate', { expression: "document.getElementById('info').hidden ? '' : document.getElementById('info').textContent", returnByValue: true })).result?.result?.value || ''; if (/verdict:/.test(txt)) { await sleep(800); txt = (await send('Runtime.evaluate', { expression: "document.getElementById('info').textContent", returnByValue: true })).result.result.value; break; } }
console.log(txt || 'NO RESULT'); console.log('\nnetlog rows:', (await (await fetch(`http://localhost:${PORT}/api/netlog`)).json()).length);
await send('Browser.close').catch(() => {}); chrome.kill(); srv.kill(); proxy?.close(); process.exit(txt ? 0 : 1);
