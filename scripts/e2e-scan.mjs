// E2E of the live scan log with real touches (iPhone size), against a throw-away data copy and a scripted fake OLX (no real requests).
import { spawn, execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { makeDevData } from './lib/devdata.mjs';
const SHOTS = process.argv[2] ?? process.env.OLX_WATCH_SHOTS ?? `${(await import('node:os')).tmpdir()}/olxw-shots-gate`, PORT = 4875, BASE = `http://localhost:${PORT}`, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dev = makeDevData();
// only test items are enabled; one search "fails" with 504, one is capped at 1 page (partial)
const names = ['Alpha XR', 'Bravo XR', 'Broken search', 'Capped search', 'Delta XR', 'Echo XR', 'Foxtrot XR', 'Golf XR'];
execFileSync('sqlite3', [dev.db, `UPDATE items SET enabled=0, autopilot=0; ${names.map((n, i) => `INSERT INTO items (name, query, require_terms, max_pages, enabled, created_at) VALUES ('${n}', '${n === 'Broken search' ? 'fail' : 'xr600r'}', 'zzz-nothing-matches', ${n === 'Capped search' ? 1 : 4}, 1, '2026-01-01T00:00:0${i}Z');`).join(' ')}`]);
const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/server.ts'], { stdio: 'ignore', env: { ...process.env, PORT: String(PORT), OLX_WATCH_DATA: dev.dir, OLX_WATCH_DB: dev.db, OLX_WATCH_SCHEDULE: 'off', OLX_WATCH_NO_ARCHIVE_WORKER: '1', OLX_WATCH_NO_DIAG_LISTENER: '1', OLX_WATCH_FAKE_OLX: '1', OLX_WATCH_FAKE_DELAY_MS: '550', OLX_WATCH_BACKUPS: `${dev.dir}/b`, OLX_WATCH_EXPORTS: `${dev.dir}/e` } });
let failed = 0; let chrome;
try {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch {} await sleep(200); }
  const cport = 9900 + Math.floor(Math.random() * 90);
  chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${cport}`, `--user-data-dir=${dev.dir}/prof`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
  let ws, id = 0, wsDead = null; const pend = new Map(), errors = [];
  for (let i = 0; i < 40; i++) { try { const t = await (await fetch(`http://127.0.0.1:${cport}/json`)).json(); ws = new WebSocket(t.find((x) => x.type === 'page').webSocketDebuggerUrl); break; } catch { await sleep(300); } }
  await new Promise((r) => (ws.onopen = r));
  // a dead/crashed Chrome must fail fast, not hang every pending and future CDP call forever (no onclose/onerror handling here used to mean a lost connection just sat waiting)
  ws.onclose = ws.onerror = () => { wsDead ??= new Error('Chrome DevTools connection closed or crashed'); for (const p of pend.values()) { clearTimeout(p.timer); p.reject(wsDead); } pend.clear(); };
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { const p = pend.get(d.id); pend.delete(d.id); clearTimeout(p.timer); p.resolve(d); } else if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text); };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    if (wsDead) return reject(wsDead);
    const i = ++id, timer = setTimeout(() => { pend.delete(i); reject(new Error(`CDP ${method} timed out after 15s (Chrome unresponsive)`)); }, 15000);
    pend.set(i, { resolve, reject, timer }); ws.send(JSON.stringify({ id: i, method, params }));
  });
  const ev = async (e) => (await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value;
  await send('Page.enable'); await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  await send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1' });
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  const tap = async (sel) => { const r = await ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)}); if(!e) return null; e.scrollIntoView({block:'center'}); const b=e.getBoundingClientRect(); const x=b.left+b.width/2,y=b.top+b.height/2; const hit=document.elementFromPoint(x,y); return {x,y,ok:e===hit||e.contains(hit)}})()`); if (!r) throw new Error('not found ' + sel); if (!r.ok) throw new Error('covered ' + sel); await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: r.x, y: r.y }] }); await sleep(40); await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); };
  const goto = async (hash) => { await send('Page.navigate', { url: `${BASE}/?e=${Date.now()}${hash}` }); await sleep(2500); await ev(`document.getElementById('installhint').innerHTML=''; 1`); };
  const lines = () => ev(`[...document.querySelectorAll('#scanpanel .sc-line:not(.local)')].map(e=>e.textContent)`);
  const status = async () => (await fetch(BASE + '/api/scan/status')).json();
  const waitFor = async (expr, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(expr)) return true; await sleep(150); } return false; };
  const step = async (name, fn) => { try { const r = await fn(); const bad = String(r).startsWith('FAIL'); if (bad) failed++; console.log(`${bad ? 'FAIL' : 'PASS'}  ${name}  — ${r}`); } catch (e) { failed++; console.log(`FAIL  ${name}  — ${e.message}`); } };
  mkdirSync(SHOTS, { recursive: true });
  let sid;
  const inl = () => ev(`(()=>{const e=document.querySelector('.sc-inline'); if(!e) return null; const r=e.getBoundingClientRect(), b=e.querySelector('.sc-body'), btn=document.getElementById('runall').getBoundingClientRect(); return {shown: !e.hidden && r.height>0, h:r.height, bodyH:b.clientHeight, sh:b.scrollHeight, gap:b.scrollHeight-b.clientHeight-b.scrollTop, top:r.top+scrollY, btnBottom:btn.bottom+scrollY, state:e.querySelector('.sc-state').textContent, n:b.querySelectorAll('.sc-line:not(.local)').length, overlay: !!document.querySelector('#scanpanel'), count: e.querySelector('.sc-count').textContent}})()`);
  await step('Dashboard: no log while nothing runs; "Scan all now" shows it INLINE under the button (no overlay), bounded and following', async () => {
    await goto('#/'); const idle = await inl(); await tap('#runall'); await waitFor(`!document.querySelector('.sc-inline').hidden`, 5000);
    await waitFor(`(()=>{const b=document.querySelector('.sc-inline .sc-body'); return b.scrollHeight > b.clientHeight + 40})()`, 20000); await sleep(300); const a = await inl(); await sleep(1500); const b = await inl();
    await ev(`document.getElementById('runall').scrollIntoView({block:'start'}); window.scrollBy(0,-90); 1`); await sleep(300); const shot = await send('Page.captureScreenshot', { format: 'jpeg', quality: 86 }); writeFileSync(`${SHOTS}/scanlog-inline.jpg`, Buffer.from(shot.result.data, 'base64'));
    return idle && !idle.shown && a.shown && !a.overlay && a.top >= a.btnBottom && a.top - a.btnBottom < 60 && a.bodyH <= 330 && a.sh > a.bodyH && b.n > a.n && b.gap < 45 && a.state === 'scanning' && /lines/.test(b.count) ? `hidden when idle; inline ${Math.round(a.top - a.btnBottom)}px under the button, ${a.bodyH}px tall, ${a.n} -> ${b.n} lines and following, no overlay` : `FAIL idle=${JSON.stringify(idle)} a=${JSON.stringify(a)} b=${JSON.stringify(b)}`; });
  await step('Dashboard: leave and come back mid-scan -> the embedded log re-attaches with the whole run', async () => {
    const s0 = await status(); await ev(`location.hash = '#/inbox'; 1`); await sleep(700); const gone = await ev(`!document.querySelector('.sc-inline')`); await ev(`location.hash = '#/'; 1`); await waitFor(`!!document.querySelector('.sc-inline') && !document.querySelector('.sc-inline').hidden`, 6000); await sleep(500);
    const l = await ev(`[...document.querySelectorAll('.sc-inline .sc-line:not(.local)')].map(e=>e.textContent)`), s1 = await status();
    return gone && s0.active && s1.session === s0.session && /Scanning 8 items/.test(l[0]) && new Set(l).size === l.length ? `gone on the Inbox; back on the Dashboard: same run from its first line (${l.length} lines, no duplicates)` : `FAIL gone=${gone} active=${s0.active} l0=${l[0]} n=${l.length}`; });
  await step('Expand opens the full-screen panel with the same run; closing it leaves the inline log', async () => {
    await tap('.sc-inline [data-expand]'); await sleep(900); const full = await ev(`!!document.querySelector('#scanpanel')`), n = (await lines()).length; await tap('#scanpanel [data-x]'); await sleep(400); const a = await inl();
    return full && n > 3 && a.shown && !a.overlay ? `full screen showed ${n} lines; closed back to the inline log` : `FAIL full=${full} n=${n} ${JSON.stringify(a)}`; });
  await step('After the scan the inline log stays with its summary (also through pull-to-refresh style redraws); a scan started elsewhere shows up by itself; X hides it', async () => {
    await waitFor(`document.querySelector('.sc-inline .sc-state').textContent === 'finished'`, 45000); await sleep(2500); const a = await inl(); const last = await ev(`[...document.querySelectorAll('.sc-inline .sc-line')].at(-1).textContent`);
    const it = (await (await fetch(BASE + '/api/items-lite')).json()).find((i) => i.name === 'Echo XR'); await fetch(`${BASE}/api/items/${it.id}/scrape`, { method: 'POST' });   // started "elsewhere"
    const came = await waitFor(`/Echo XR — scanning/.test(document.querySelector('.sc-inline .sc-body').textContent) && !/Scanning 8 items/.test(document.querySelector('.sc-inline .sc-body').textContent)`, 12000);
    await waitFor(`document.querySelector('.sc-inline .sc-state').textContent === 'finished'`, 20000); await tap('.sc-inline [data-dismiss]'); await sleep(200); const hidden = await ev(`document.querySelector('.sc-inline').hidden`);
    return a.shown && a.state === 'finished' && /Done — 8 items scanned/.test(last) && came && hidden ? `summary stays ("${last.slice(11)}"); the next scan replaced it by itself; X hides it` : `FAIL shown=${a.shown} state=${a.state} last=${last} came=${came} hidden=${hidden}`; });

  await step('Dashboard tiles stay tappable right after a scan finishes (summary visible) and right after dismissing it', async () => {
    const out = [];
    for (const when of ['summary visible', 'just dismissed']) {
      await goto('#/'); await tap('#runall'); await waitFor(`!document.querySelector('.sc-inline').hidden`, 5000); const done = await waitFor(`document.querySelector('.sc-inline .sc-state').textContent === 'finished'`, 45000); await sleep(1200);
      if (when === 'just dismissed') { await tap('.sc-inline [data-dismiss]'); await sleep(200); }
      const vis = await ev(`!document.querySelector('.sc-inline').hidden`), id = await ev(`+document.querySelector('#cards [data-id]').dataset.id`);
      await tap(`#cards [data-id="${id}"] .big, #cards [data-id="${id}"] .muted`); await sleep(900); const hash = await ev('location.hash');
      out.push(done && vis === (when === 'summary visible') && hash.startsWith(`#/item/${id}`) ? `${when}: opens` : `FAIL ${when}: done=${done} panel=${vis} hash=${hash}`);
    }
    return out.some((x) => x.startsWith('FAIL')) ? 'FAIL ' + out.join(' | ') : out.join(', '); });

  await step('Full-screen panel: lines stream in while the scan runs', async () => {
    await goto('#/'); await tap('#runall'); await waitFor(`!document.querySelector('.sc-inline').hidden`, 5000); await tap('.sc-inline [data-expand]'); const opened = await waitFor(`!!document.querySelector('#scanpanel')`, 4000); const first = await waitFor(`document.querySelectorAll('#scanpanel .sc-line').length >= 3`, 8000);
    const a = (await lines()).length; await sleep(1800); const b = (await lines()).length, l = await lines(), st = await ev(`document.querySelector('#scanpanel .sc-state').textContent`), s = await status(); sid = s.session;
    return opened && first && b > a && s.active && st === 'scanning' && /^\[\d\d:\d\d:\d\d\] Scanning 8 items/.test(l[0]) && l.some((x) => / — page 1\/\d — \d+ found, \d+ match your filters, \d+ new$/.test(x)) ? `streaming: ${a} -> ${b} lines, state "${st}", e.g. "${l.find((x) => /page 1\//.test(x))}"` : `FAIL opened=${opened} first=${first} ${a}->${b} active=${s.active} state=${st} l0=${l[0]}`; });
  await step('Reading back: scrolled up, new lines do not yank the view; "newest" jumps down again', async () => {
    await waitFor(`(()=>{const b=document.querySelector('#scanpanel .sc-body'); return b.scrollHeight > b.clientHeight + 60})()`, 25000);
    const shot = await send('Page.captureScreenshot', { format: 'jpeg', quality: 86 }); writeFileSync(`${SHOTS}/scanlog-mid-scan.jpg`, Buffer.from(shot.result.data, 'base64'));
    await ev(`(()=>{const b=document.querySelector('#scanpanel .sc-body'); b.scrollTop=0; b.dispatchEvent(new Event('scroll')); return 1})()`); const n0 = (await lines()).length; await sleep(1600);
    const n1 = (await lines()).length, top = await ev(`document.querySelector('#scanpanel .sc-body').scrollTop`), btn = await ev(`!document.querySelector('#scanpanel .sc-newest').hidden`);
    await tap('#scanpanel .sc-newest'); await sleep(300); const down = await ev(`(()=>{const b=document.querySelector('#scanpanel .sc-body'); return b.scrollHeight - b.clientHeight - b.scrollTop})()`);
    return n1 > n0 && top === 0 && btn && down < 45 ? `${n0} -> ${n1} lines while at the top (position kept); "newest" returns to the bottom` : `FAIL ${n0}->${n1} top=${top} newest=${btn} gap=${down}`; });
  await step('Close does not cancel; tapping "Scan all now" again re-attaches to the same run with the whole log (full screen)', async () => {
    await tap('#scanpanel [data-x]'); await sleep(600); const gone = await ev(`!document.querySelector('#scanpanel')`), s1 = await status();
    await tap('#runall'); await waitFor(`!document.querySelector('.sc-inline').hidden`, 4000); await tap('.sc-inline [data-expand]'); await waitFor(`document.querySelectorAll('#scanpanel .sc-line').length >= 3`, 6000); await sleep(400); const l = await lines(), s2 = await status();
    const uniq = new Set(l).size === l.length;
    return gone && s1.active && s2.session === sid && s1.session === sid && /Scanning 8 items/.test(l[0]) && uniq ? `closed while running; re-attached to session ${sid} (${l.length} lines from the start, no duplicates)` : `FAIL gone=${gone} active=${s1.active} sessions ${sid}/${s1.session}/${s2.session} l0=${l[0]} uniq=${uniq}`; });
  await step('Errors are marked, a capped search says partial in plain words, a summary ends the run, Copy works', async () => {
    const done = await waitFor(`document.querySelector('#scanpanel .sc-state').textContent === 'finished'`, 40000); const l = await lines();
    const err = await ev(`[...document.querySelectorAll('#scanpanel .sc-line.error')].map(e=>e.textContent).find(t=>/Broken search/.test(t))`), warn = await ev(`[...document.querySelectorAll('#scanpanel .sc-line.warn')].map(e=>e.textContent).find(t=>/Capped search/.test(t))`);
    await send('Browser.grantPermissions', { permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] }).catch(() => {}); await tap('#scanpanel [data-copy]'); await sleep(400); const copy = await ev(`document.querySelector('#scanpanel [data-copy]').textContent`);
    const shot = await send('Page.captureScreenshot', { format: 'jpeg', quality: 86 }); writeFileSync(`${SHOTS}/scanlog-finished.jpg`, Buffer.from(shot.result.data, 'base64'));
    return done && /FAILED \(error\): HTTP 504/.test(err || '') && /done \(partial\).*Fetched 1 of \d+ result pages/.test(warn || '') && /Done — 8 items scanned/.test(l.at(-1)) && /Copied|Selected/.test(copy) ? `summary "${l.at(-1)}"; error line red; partial line amber; copy -> ${copy}` : `FAIL done=${done} err=${err} warn=${warn} last=${l.at(-1)} copy=${copy}`; });
  await step('A single item\'s "Scan now" uses the same panel with just that item', async () => {
    await tap('#scanpanel [data-x]'); const it = (await (await fetch(BASE + '/api/items-lite')).json()).find((i) => i.name === 'Alpha XR'); await goto(`#/item/${it.id}`); await tap('#scan');
    const done = await waitFor(`document.querySelector('#scanpanel .sc-state')?.textContent === 'finished'`, 20000); const l = await lines(), title = await ev(`document.querySelector('#scanpanel .sc-title').textContent`), s = await status();
    return done && title === 'Scan · Alpha XR' && s.session !== sid && l.every((x) => /Alpha XR|Done —/.test(x)) && /1 item scanned/.test(l.at(-1)) ? `"${title}": ${l.length} lines, ${l.at(-1)}` : `FAIL done=${done} title=${title} lines=${JSON.stringify(l)}`; });
  await step('No page errors', async () => (errors.length ? 'FAIL ' + errors.slice(0, 2).join(' | ') : 'ok'));
} finally { chrome?.kill(); srv.kill(); }
console.log(failed ? `${failed} FAILED` : 'all passed'); process.exit(failed ? 1 : 0);
