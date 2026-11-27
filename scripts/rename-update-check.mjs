// Does an already-installed client move to the new UI by itself (atomic service-worker update + one reload)?  Starts a server from a worktree of
// the OLD release, lets the service worker install, swaps in the new public/ files, asks the worker to update and checks what the page shows.
//   node scripts/rename-update-check.mjs <old-ref>
import { spawn, execFileSync } from 'node:child_process';
import { symlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { makeDevData } from './lib/devdata.mjs';
import { onCleanup } from './lib/tmprun.mjs';
const OLD = process.argv[2] ?? 'release', sleep = (ms) => new Promise((r) => setTimeout(r, ms)), PORT = 4871, BASE = `http://localhost:${PORT}`;
const NEW = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const dev = makeDevData();
const WT = `${dev.dir}/wt`; onCleanup(() => execFileSync('git', ['worktree', 'remove', '--force', WT], { stdio: 'ignore' }));
execFileSync('git', ['worktree', 'add', '-f', '--detach', WT, OLD], { stdio: 'ignore' }); symlinkSync(resolve('node_modules'), `${WT}/node_modules`);
const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/server.ts'], { cwd: WT, stdio: 'ignore', env: { ...process.env, PORT: String(PORT), OLX_WATCH_DATA: dev.dir, OLX_WATCH_DB: dev.db, OLX_WATCH_SCHEDULE: 'off', OLX_WATCH_NO_ARCHIVE_WORKER: '1', OLX_WATCH_NO_DIAG_LISTENER: '1', OLX_WATCH_BACKUPS: `${dev.dir}/b`, OLX_WATCH_EXPORTS: `${dev.dir}/e` } });
let chrome, ok = false;
try {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch {} await sleep(200); }
  const cport = 9991; chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${cport}`, `--user-data-dir=${dev.dir}/prof`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
  let ws, id = 0; const pend = new Map();
  for (let i = 0; i < 40; i++) { try { const t = await (await fetch(`http://127.0.0.1:${cport}/json`)).json(); ws = new WebSocket(t.find((x) => x.type === 'page').webSocketDebuggerUrl); break; } catch { await sleep(300); } }
  await new Promise((r) => (ws.onopen = r)); ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } };
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (e) => (await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value;
  const look = () => ev(`(async()=>JSON.stringify({ title: document.title, brand: document.querySelector('.brand span')?.innerText, controlled: !!navigator.serviceWorker.controller, caches: (await caches.keys()).filter(k=>k.startsWith('olxw-shell')).length, manifest: (await (await fetch('/manifest.webmanifest')).json()).name }))()`);
  await send('Page.enable'); await send('Runtime.enable'); await send('Page.navigate', { url: BASE + '/' }); await sleep(7000); await send('Page.navigate', { url: BASE + '/?second=1' }); await sleep(4000);
  const before = await look(); console.log('before:', before);
  execFileSync('git', ['checkout', '-q', NEW, '--', 'public'], { cwd: WT }); await sleep(3500);
  await ev(`navigator.serviceWorker.getRegistration().then(r=>r.update()).then(()=>1)`); await sleep(8000);
  const after = await look(); console.log('after update (no manual reload):', after);
  const a = JSON.parse(after); ok = /OLX Sonar/.test(a.title) && /OLX\s*Sonar/.test(a.brand) && a.controlled && a.caches === 1 && a.manifest === 'OLX Sonar';
  console.log(ok ? 'PASS: the installed client reloaded itself onto the new name; one shell cache left' : 'FAIL');
} finally { chrome?.kill(); srv.kill(); await sleep(500); }
process.exit(ok ? 0 : 1);
