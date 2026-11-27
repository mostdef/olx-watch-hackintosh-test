// Loads UI pages in headless Chrome with iPhone emulation and reports DOM size + image weight.
// Usage: node scripts/measure.mjs [baseUrl] [--check]    (needs Google Chrome; --check exits 1 over budget)
import { spawn } from 'node:child_process';
import { scratchDir } from './lib/tmprun.mjs';
const BASE = process.argv[2]?.startsWith('http') ? process.argv[2] : 'http://localhost:4747';
const CHECK = process.argv.includes('--check');
const BUDGET = { nodes: 4000, imgBytesMB: 6, decodedMB: 120, imgs: 80 }; // per list page
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = 9400 + Math.floor(Math.random() * 400);
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${scratchDir('measure').dir}`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
let ws, id = 0; const pending = new Map(); const events = [];
for (let i = 0; i < 40; i++) { try { const t = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); ws = new WebSocket(t.find((x) => x.type === 'page').webSocketDebuggerUrl); break; } catch { await sleep(300); } }
await new Promise((r) => (ws.onopen = r));
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } else if (d.method) events.push(d); };
const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result?.result?.value;
await send('Page.enable'); await send('Network.enable'); await send('Runtime.enable');
await send('Network.setCacheDisabled', { cacheDisabled: true });
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
await send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148' });

const api = async (p) => (await fetch(BASE + '/api' + p)).json();
const ov = await api('/overview?range=7d');
const firstItem = ov.items.find((i) => i.counts.pending) ?? ov.items[0];
const firstOffer = firstItem ? (await api(`/items/${firstItem.id}/offers?view=pending`))[0] : null;
const pages = [['dashboard', '#/'], ['inbox', '#/inbox'], ...ov.items.slice(0, 3).flatMap((i) => [[`item ${i.id} pending`, `#/item/${i.id}/pending`], [`item ${i.id} approved`, `#/item/${i.id}/approved`]]), ...(firstOffer ? [['offer', `#/offer/${firstOffer.id}`]] : []), ['wizard', '#/new']];
const rows = []; let bad = 0;
for (const [name, hash] of pages) {
  events.length = 0;
  await send('Page.navigate', { url: BASE + '/?m=' + Date.now() + hash }); await sleep(2500);
  // scroll through the page so lazy images that would load on scroll are counted for a "scroll to bottom" worst case
  await ev(`(async()=>{for(let y=0;y<document.body.scrollHeight;y+=600){window.scrollTo(0,y);await new Promise(r=>setTimeout(r,60));} window.scrollTo(0,0);})()`); await sleep(1500);
  const m = await ev(`(()=>{const imgs=[...document.images]; const bg=[...document.querySelectorAll('[style*="background-image"]')]; const resBytes=performance.getEntriesByType('resource').filter(r=>/\\/photos\\/|olxcdn/.test(r.name)).reduce((a,r)=>a+(r.encodedBodySize||r.transferSize||0),0);
    const decoded=imgs.filter(i=>i.complete&&i.naturalWidth).reduce((a,i)=>a+i.naturalWidth*i.naturalHeight*4,0);
    return {nodes:document.getElementsByTagName('*').length, imgs:imgs.length, bgs:bg.length, loaded:imgs.filter(i=>i.complete&&i.naturalWidth).length, resBytes, decoded, cards:document.querySelectorAll('.offer,.pvc').length}})()`);
  const bytes = events.filter((e) => e.method === 'Network.loadingFinished').reduce((a, e) => a + (e.params.encodedDataLength || 0), 0);
  const row = { page: name, nodes: m.nodes, cards: m.cards, imgs: m.imgs + m.bgs, loaded: m.loaded, imgMB: +(m.resBytes / 1e6).toFixed(1), decodedMB: +(m.decoded / 1e6).toFixed(0), totalMB: +(bytes / 1e6).toFixed(1) };
  const over = row.nodes > BUDGET.nodes || row.totalMB > BUDGET.imgBytesMB || row.decodedMB > BUDGET.decodedMB || row.imgs > BUDGET.imgs;
  if (over) bad++;
  rows.push({ ...row, over: over ? 'OVER' : '' });
}
console.table(rows);
console.log('budget per page:', BUDGET);
await send('Browser.close').catch(() => {}); chrome.kill();
if (CHECK && bad) { console.error(bad + ' page(s) over budget'); process.exit(1); }
