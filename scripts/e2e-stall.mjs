// E2E: a stalled, failing or unreachable API must never leave a view blank or on an endless skeleton.
// For every main view and every failure mode (request hangs forever / HTTP 500 / connection fails) it asserts that the app shell stays,
// the view ends in a visible error state with the failure kind and a Retry control, and that Retry recovers once the network is back.
// Settings additionally must draw its frame at once and fail per panel.   node scripts/e2e-stall.mjs
import { spawn } from 'node:child_process';
import { makeDevData } from './lib/devdata.mjs';
const PORT = 4819, BASE = `http://localhost:${PORT}`, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dev = makeDevData(); const tmp = dev.dir;
// production may have no pending offers (inbox cleared); the checks need cards: re-open some rejected ones in the THROW-AWAY copy only
{ const { execFileSync } = await import('node:child_process'); for (const [it, n] of [[5, 30], [4, 12]]) execFileSync('sqlite3', [dev.db, `UPDATE offer_items SET status='pending', decided_at=NULL WHERE rowid IN (SELECT rowid FROM offer_items WHERE status='rejected' AND removed_at IS NULL AND out_of_scope=0 AND item_id=${it} ORDER BY rowid DESC LIMIT ${n})`]); }
const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/server.ts'], { stdio: 'ignore', env: { ...process.env, PORT: String(PORT), OLX_WATCH_DATA: tmp, OLX_WATCH_DB: dev.db, OLX_WATCH_SCHEDULE: 'off', OLX_WATCH_NO_ARCHIVE_WORKER: '1', OLX_WATCH_NO_DIAG_LISTENER: '1', BASE_URL: BASE, OLX_WATCH_BACKUPS: `${tmp}/backups`, OLX_WATCH_EXPORTS: `${tmp}/exports` } });
for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch {} await sleep(200); }
const cport = 9700 + Math.floor(Math.random() * 90);
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${cport}`, `--user-data-dir=${tmp}/prof`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
let ws, id = 0, wsDead = null; const pend = new Map();
for (let i = 0; i < 40; i++) { try { const t = await (await fetch(`http://127.0.0.1:${cport}/json`)).json(); ws = new WebSocket(t.find((x) => x.type === 'page').webSocketDebuggerUrl); break; } catch { await sleep(300); } }
await new Promise((r) => (ws.onopen = r));
// a dead/crashed Chrome must fail fast, not hang every pending and future CDP call forever (no onclose/onerror handling here used to mean a lost connection just sat waiting)
ws.onclose = ws.onerror = () => { wsDead ??= new Error('Chrome DevTools connection closed or crashed'); for (const p of pend.values()) { clearTimeout(p.timer); p.reject(wsDead); } pend.clear(); };
const send = (method, params = {}) => new Promise((resolve, reject) => {
  if (wsDead) return reject(wsDead);
  const i = ++id, timer = setTimeout(() => { pend.delete(i); reject(new Error(`CDP ${method} timed out after 15s (Chrome unresponsive)`)); }, 15000);
  pend.set(i, { resolve, reject, timer }); ws.send(JSON.stringify({ id: i, method, params }));
});
// failure injection: every /api/ request of the page passes through here
let mode = null, match = /./, held = 0;
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { const p = pend.get(d.id); pend.delete(d.id); clearTimeout(p.timer); p.resolve(d); return; }
  if (d.method !== 'Fetch.requestPaused') return; const requestId = d.params.requestId, hit = mode && match.test(d.params.request.url);
  if (!hit) send('Fetch.continueRequest', { requestId });
  else if (mode === 'slow') setTimeout(() => send('Fetch.continueRequest', { requestId }), 700);                 // answered late
  else if (mode === 'hang') held++;                                                   // never answered
  else if (mode === '500') send('Fetch.fulfillRequest', { requestId, responseCode: 500, responseHeaders: [{ name: 'content-type', value: 'application/json' }], body: Buffer.from('{"error":"boom"}').toString('base64') });
  else send('Fetch.failRequest', { requestId, errorReason: 'ConnectionFailed' }); };
const ev = async (e) => { const r = (await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result; if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval failed'); return r.result?.value; };
const until = async (expr, ms) => { const t0 = Date.now(); for (;;) { const v = await ev(expr).catch(() => null); if (v) return Date.now() - t0; if (Date.now() - t0 > ms) return null; await sleep(50); } };
await send('Page.enable'); await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
await send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1' });
await send('Fetch.enable', { patterns: [{ urlPattern: '*/api/*' }] });
const api = async (p) => (await fetch(BASE + '/api' + p)).json();
const ov = await api('/overview?range=30d'); const item = ov.items.slice().sort((a, b) => b.counts.pending + b.counts.approved - a.counts.pending - a.counts.approved)[0];
const offer = (await api(`/items/${item.id}/offers?view=pending`))[0] ?? (await api(`/items/${item.id}/offers?view=approved`))[0];
// short deadlines so the suite is fast; no service worker (the page-level deadline must work on its own)
await send('Page.navigate', { url: `${BASE}/?nosw=1#/` }); await sleep(1500);
await ev(`localStorage.setItem('olxw.apicfg', JSON.stringify({ read: 1200, write: 2000, retryDelay: 100, slowAfter: 500 })); localStorage.setItem('olxw.nosw','1'); 1`);
const forget = () => ev(`Object.keys(localStorage).filter((k) => k.startsWith('olxw.d')).forEach((k) => localStorage.removeItem(k)); 1`);   // no saved data on this phone
const goto = async (hash) => { await send('Page.navigate', { url: `${BASE}/?nosw=1&e=${Date.now()}${hash}` }); await until('!!window.__olxw', 5000); };
const shell = () => ev(`!!document.querySelector('header.top .brand') && !!document.querySelector('nav.tabbar a[data-nav=settings]')`);
const ONLY = process.env.ONLY ? new RegExp(process.env.ONLY) : null;   // ONLY='saved data: API 500' node scripts/e2e-stall.mjs
const results = []; const step = async (name, fn) => { if (ONLY && !ONLY.test(name)) return; try { const note = await fn(); results.push([String(note).startsWith('FAIL') ? 'FAIL' : 'PASS', name, note ?? '']); } catch (e) { results.push(['FAIL', name, e.message]); } };
const KIND = { hang: 'timeout', 500: 'http', offline: 'offline' }, WORD = { hang: 'timed out', 500: 'HTTP 500', offline: 'no connection' };
const VIEWS = [['dashboard', '#/'], ['inbox', '#/inbox'], ['archive', '#/archive'], [`item #${item.id}`, `#/item/${item.id}/pending`]]; if (offer) VIEWS.push(['offer page', `#/offer/${offer.id}`]);

for (const m of ['hang', '500', 'offline']) {
  for (const [name, hash] of VIEWS) await step(`${name}, nothing saved: API ${m} → error state with Retry, then recovers`, async () => {
    mode = null; await forget(); mode = m; match = /./; await goto(hash);
    const t = await until(`!!document.querySelector('#app .empty-state[data-err] #retry')`, 6000); if (t == null) return `FAIL no error state (app: ${(await ev(`document.getElementById('app').innerText.slice(0,80)`))})`;
    const kind = await ev(`document.querySelector('#app .empty-state').dataset.err`); if (kind !== KIND[m]) return `FAIL kind=${kind}`;
    if (!(await shell())) return 'FAIL shell (header/tab bar) gone';
    mode = null; await ev(`document.getElementById('retry').click(); 1`);
    const ok = await until(`!document.querySelector('#app .empty-state[data-err]') && !document.querySelector('#app .skeleton') && document.getElementById('app').innerText.length > 30`, 6000);
    return ok == null ? 'FAIL Retry did not recover' : `error after ${t} ms (${kind}), recovered ${ok} ms after Retry`; });
  await step(`settings: API ${m} → frame at once, per-panel Retry, then recovers`, async () => {
    mode = null; await goto('#/'); await ev(`localStorage.removeItem('olxw.settings'); 1`);
    mode = m; match = /./; await goto('#/settings');
    const frame = await until(`document.querySelector('#sett h1')?.innerText === 'Settings' && /Add to Home Screen/.test(document.getElementById('sett').innerText) && /Badge API/.test(document.getElementById('sett').innerText)`, 800);
    if (frame == null) return 'FAIL frame (static panels) not drawn immediately';
    const t = await until(`document.querySelectorAll('#sett [data-retry]').length >= 3`, 6000); if (t == null) return `FAIL no per-panel Retry: ${await ev(`document.getElementById('sett').innerText.slice(0,200)`)}`;
    const txt = await ev(`[...document.querySelectorAll('#sett .sfail')].map(e=>e.innerText).join(' | ')`); if (!txt.includes(WORD[m])) return `FAIL failure kind not shown: ${txt}`;
    if (await ev(`!!document.querySelector('#sett .skeleton')`)) return 'FAIL skeleton left';
    mode = null; await ev(`document.querySelector('#sett #s-arch [data-retry]').click(); 1`);
    const ok = await until(`!document.querySelector('#sett [data-retry]') && /saved copies/.test(document.getElementById('s-arch').innerText) && /consistent: yes/.test(document.getElementById('speed').innerText)`, 6000);
    return ok == null ? 'FAIL Retry did not recover' : `frame in ${frame} ms, panel errors after ${t} ms, recovered ${ok} ms after Retry`; });
}
// with saved data: the view is on screen at once, the failed refresh is a pill with Retry — never an error page, never a skeleton
for (const m of ['hang', '500', 'offline']) for (const [name, hash] of VIEWS) await step(`${name}, saved data: API ${m} → content at once + "couldn’t update" pill, Retry recovers`, async () => {
  mode = null; await goto(hash); if ((await until(`!document.querySelector('#app .skeleton') && document.getElementById('app').innerText.length > 30 && document.getElementById('app').dataset.reval !== 'pending'`, 6000)) == null) return 'FAIL baseline load';
  await sleep(150); mode = m; match = /./; await goto(hash);
  const t = await until(`!document.querySelector('#app .skeleton') && !document.querySelector('#app .empty-state[data-err]') && document.getElementById('app').innerText.length > 30`, 700); if (t == null) return 'FAIL saved content not shown at once: ' + await ev(`document.getElementById('app').innerText.slice(0,80)`);
  const p = await until(`document.getElementById('stalepill')?.className === 'failed' && document.getElementById('stalepill').textContent`, 6000); if (p == null) return 'FAIL no pill: ' + await ev(`JSON.stringify([document.getElementById('stalepill')?.outerHTML, document.getElementById('app').dataset, document.getElementById('app').innerText.slice(0, 60)])`);
  const txt = await ev(`document.getElementById('stalepill').textContent`); if (!(m === 'offline' ? /No connection/.test(txt) : txt.includes(WORD[m])) || !/Retry/.test(txt)) return 'FAIL pill text: ' + txt;
  mode = null; await ev(`document.getElementById('stalepill').click(); 1`);
  const ok = await until(`!document.getElementById('stalepill') && !document.querySelector('#app .empty-state[data-err]')`, 6000);
  return ok == null ? 'FAIL Retry did not clear the pill' : `content in ${t} ms, pill "${txt.slice(0, 44)}…", cleared ${ok} ms after Retry`; });
// the owner's actual report: the pill sat for hours ("saved 9h ago") with Retry tapped "repeatedly" and never clearing.
// A single manual tap already worked above; what was missing is that nothing retries on its own once the connection is back —
// so if a tap lands in a dead window (asleep Mac, spotty tailnet) the banner is stuck until the owner notices and tries again.
// Reconnect signals (`online`, coming back to the foreground) must retry the failed read themselves, same as the decision queue already does.
for (const [label, fire] of [['the "online" event', `dispatchEvent(new Event('online'))`], ['coming back to the foreground', `Object.defineProperty(document, 'hidden', { value: false, configurable: true }); document.dispatchEvent(new Event('visibilitychange'))`]]) {
  await step(`inbox, saved data: API hang → pill, then clears itself on ${label} — no tap needed`, async () => {
    mode = null; await goto('#/inbox'); if ((await until(`!document.querySelector('#app .skeleton') && document.getElementById('app').innerText.length > 30 && document.getElementById('app').dataset.reval !== 'pending'`, 6000)) == null) return 'FAIL baseline load';
    await sleep(150); mode = 'hang'; match = /./; await goto('#/inbox');
    const p = await until(`document.getElementById('stalepill')?.className === 'failed'`, 6000); if (p == null) return 'FAIL no pill';
    mode = null; await ev(`(() => { ${fire}; return 1; })()`);   // the owner never touches the pill: connectivity alone must be enough
    const ok = await until(`!document.getElementById('stalepill')`, 6000);
    return ok == null ? 'FAIL pill did not clear on its own' : `pill after ${p} ms, cleared ${ok} ms after ${label} (no tap)`; });
}
await step('saved data is swapped silently when the live answer differs and the page was not touched', async () => {
  mode = null; await goto('#/inbox'); await until(`/waiting/.test(document.getElementById('app').innerText) && document.getElementById('app').dataset.reval !== 'pending'`, 5000);
  const before = await ev(`document.querySelector('#app .muted').innerText`);
  await ev(`(()=>{ const k='olxw.d:/inbox'; const j=JSON.parse(localStorage.getItem(k)); j.total=j.total+7; localStorage.setItem(k, JSON.stringify(j)); return 1 })()`);   // pretend the phone last saw a different number
  await goto('#/inbox'); const stale = await ev(`document.querySelector('#app .muted')?.innerText`);
  const ok = await until(`document.querySelector('#app .muted')?.innerText === ${JSON.stringify(before)} && !document.getElementById('stalepill')`, 5000);
  return ok == null ? `FAIL not swapped: ${await ev(`document.querySelector('#app .muted').innerText`)}` : `saved "${stale}" → live "${before}" without a tap`; });
await step('after a touch the newer data is offered ("New data — tap to update"), not swapped under the finger', async () => {
  mode = null; await goto('#/inbox'); await until(`document.getElementById('app').dataset.reval === 'done' || !document.getElementById('app').dataset.reval`, 5000);
  const before = await ev(`document.querySelector('#app .muted').innerText`);
  await ev(`(()=>{ const k='olxw.d:/inbox'; const j=JSON.parse(localStorage.getItem(k)); j.total=j.total+7; localStorage.setItem(k, JSON.stringify(j)); return 1 })()`);
  mode = 'slow'; match = /\/api\/inbox/; await goto('#/inbox'); await sleep(250);
  await ev(`document.getElementById('app').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); 1`);
  const pill = await until(`document.getElementById('stalepill')?.className === 'newer'`, 5000); mode = null; if (pill == null) return 'FAIL no "New data" pill: ' + await ev(`document.getElementById('stalepill')?.className + ' / ' + document.querySelector('#app .muted').innerText`);
  const still = await ev(`document.querySelector('#app .muted').innerText`); if (still === before) return 'FAIL swapped under the finger';
  await ev(`document.getElementById('stalepill').click(); 1`);
  const ok = await until(`document.querySelector('#app .muted')?.innerText === ${JSON.stringify(before)} && !document.getElementById('stalepill')`, 4000);
  return ok == null ? 'FAIL tap on the pill did not update' : 'pill shown, tap updated the view'; });
await step('a card rejected on this phone never comes back from saved data (saved answers older than the decision are not used)', async () => {
  mode = null; await ev(`localStorage.setItem('olxw.inbox','list'); 1`); await goto('#/inbox'); if ((await until(`!!document.querySelector('.offer [data-d=rejected]') && document.getElementById('app').dataset.reval !== 'pending'`, 6000)) == null) return 'FAIL no cards';
  const oid = await ev(`document.querySelector('.offer').dataset.oid`);
  mode = 'hang'; match = /./;                                                                 // the decision cannot reach the Mac, and nothing can be refetched
  await ev(`document.querySelector('.offer[data-oid="${oid}"] [data-d=rejected]').click(); 1`); await sleep(700);
  await ev(`location.hash = '#/settings'; 1`); await sleep(300); await ev(`location.hash = '#/inbox'; 1`); await sleep(900);
  const back = await ev(`!!document.querySelector('.offer[data-oid="${oid}"]')`);
  mode = null; await sleep(200); await ev(`localStorage.removeItem('olxw.inbox'); 1`);
  return back ? 'FAIL the rejected card is back on screen' : 'not shown again while its decision is still queued and the link is dead'; });
await step('settings: last known data is shown at once while the refresh hangs, with a "couldn’t refresh" note', async () => {
  mode = null; await goto('#/settings'); if ((await until(`/saved copies/.test(document.getElementById('s-arch')?.innerText||'')`, 5000)) == null) return 'FAIL baseline load';
  mode = 'hang'; match = /./; await goto('#/settings');
  const t = await until(`/saved copies/.test(document.getElementById('s-arch')?.innerText||'') && /refreshing/.test(document.getElementById('s-fresh').innerText)`, 800); if (t == null) return 'FAIL cached data not shown immediately';
  const n = await until(`/couldn’t refresh \\(timed out\\)/.test(document.getElementById('s-fresh').innerText)`, 6000);
  return n == null ? 'FAIL no refresh-failed note' : `cached panels in ${t} ms; note after ${n} ms`; });
await step('settings: the one summary request carries all five parts', async () => {
  mode = null; await goto('#/settings'); await until(`/saved copies/.test(document.getElementById('s-arch')?.innerText||'')`, 5000);
  const ok = await ev(`(async()=>{ const s = JSON.parse(localStorage.getItem('olxw.settings')); return ['status','badge','archive','push','counts'].every((k)=>s[k] && !s[k].error); })()`);
  return ok ? 'summary has all five parts' : 'FAIL summary incomplete'; });
await step('dashboard: one unrelated stalled request (badge) does not block the view', async () => {
  mode = 'hang'; match = /\/api\/badge/; await goto('#/');
  const t = await until(`!document.querySelector('#app .skeleton') && !document.querySelector('#app .empty-state[data-err]') && document.getElementById('app').innerText.length > 60`, 5000);
  return t == null ? 'FAIL dashboard blocked by the badge request' : `content in ${t} ms`; });
await step('slow request shows the "Waiting for your Mac…" pill, never a dead screen', async () => {
  mode = 'hang'; match = /./; await goto('#/inbox'); const t = await until(`!!document.getElementById('netwait')`, 2500); mode = null;
  return t == null ? 'FAIL no waiting indicator' : `pill after ${t} ms`; });
console.log(results.map((r) => `${r[0]}  ${r[1]}${r[2] ? '  — ' + r[2] : ''}`).join('\n'));
const bad = results.filter((r) => r[0] === 'FAIL').length; console.log(bad ? `\n${bad} FAILED` : `\nall passed (${held} requests were held forever)`);
await send('Browser.close').catch(() => {}); chrome.kill(); srv.kill(); process.exit(bad ? 1 : 0);
