// Phone-like load against a (non-production!) instance: pages + thumbnails, plus a scan after 8 s. Reports latency and server-side loop lag.
// Usage: node scripts/loadtest.mjs http://localhost:4760 [seconds]
const BASE = process.argv[2], SECS = Number(process.argv[3] ?? 60);
const j = (p, o) => fetch(BASE + p, o).then((r) => r.json());
const lat = []; let errors = 0, maxHealthLag = 0, maxHealthNow = 0, probeMax = 0, probes = [];
const time = async (p) => { const t = performance.now(); try { const r = await fetch(BASE + p); await r.arrayBuffer(); lat.push([p.split('?')[0].replace(/\/\d+.*/, ''), performance.now() - t]); } catch { errors++; } };
const ov = await j('/api/overview?range=30d');
const items = ov.items.filter((i) => i.counts.pending);
const offers = (await Promise.all(items.slice(0, 4).map((i) => j(`/api/items/${i.id}/offers?view=pending`)))).flat();
const thumbs = offers.filter((o) => o.photos[0]).map((o) => `/thumbs/${o.photos[0].replace(/\.[a-z0-9]+$/i, '')}.jpg`);
const end = Date.now() + SECS * 1000;
let scanned = false;
const probe = (async () => { while (Date.now() < end) { const t = performance.now(); try { await fetch(BASE + '/api/status').then((r) => r.arrayBuffer()); } catch { errors++; } const d = performance.now() - t; probes.push(d); probeMax = Math.max(probeMax, d); await new Promise((r) => setTimeout(r, 200)); } })();
const health = (async () => { while (Date.now() < end) { try { const h = await j('/healthz'); maxHealthLag = Math.max(maxHealthLag, h.loop.max_ms); maxHealthNow = Math.max(maxHealthNow, h.loop.now_ms); } catch {} await new Promise((r) => setTimeout(r, 1000)); } })();
const worker = async () => { while (Date.now() < end) {
  if (!scanned && Date.now() > end - (SECS - 8) * 1000) { scanned = true; fetch(BASE + '/api/scrape', { method: 'POST' }).catch(() => {}); }
  await Promise.all([time('/api/overview?range=30d'), time(`/api/items/${items[0].id}/offers?view=pending`), ...thumbs.slice(0, 40).map((t) => time(t))]);
  await new Promise((r) => setTimeout(r, 300)); } };
await Promise.all([probe, health, worker(), worker()]);
const pct = (a, q) => { const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.floor(s.length * q)] ?? 0); };
const by = {}; for (const [k, v] of lat) (by[k] ??= []).push(v);
console.log('requests:', lat.length, 'errors:', errors);
console.table(Object.entries(by).map(([k, v]) => ({ endpoint: k, n: v.length, p50: pct(v, .5), p95: pct(v, .95), max: Math.round(Math.max(...v)) })));
console.log('light probe (/api/status) ms: p50', pct(probes, .5), 'p99', pct(probes, .99), 'max', Math.round(probeMax));
console.log('server-reported loop lag: max_ms(60s window)', maxHealthLag, ' worst now_ms', maxHealthNow);
