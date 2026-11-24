// Real-device load telemetry (diagnosis of "slow on mobile data"). Privacy-light: paths without query strings, timings, sizes, protocol —
// no titles, no offer data, no addresses (the phone's network is stored only as a class: lan / wan / relay).
//   client_timing   one row per beacon from the page (Navigation/Resource Timing, boot milestones, service-worker log)   — bounded
//   request_timing  one row per request that did not come from the Mac itself (arrival time, handler time, flush time, bytes) — bounded
// GET /api/timing/summary  groups real page loads by network x cold/warm x origin;  /api/timing/recent and /api/timing/requests give raw rows.
import { execFile } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type { Hono } from 'hono';
import type { DB } from './db.ts';

const CLIENT_MAX = 800, REQ_MAX = 8000, PAYLOAD_MAX = 40_000;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS client_timing (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, nav TEXT, kind TEXT NOT NULL, origin TEXT, network TEXT, path TEXT, ip TEXT,
  idle_ms INTEGER, sw INTEGER, standalone INTEGER, route TEXT,
  ttfb_ms REAL, fcp_ms REAL, app_ms REAL, api_ms REAL, content_ms REAL, photo_ms REAL, payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS request_timing (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, ip TEXT, origin TEXT, method TEXT, path TEXT, status INTEGER,
  ms REAL, sent_ms REAL, bytes INTEGER, conn TEXT, conn_n INTEGER, gap_ms INTEGER, link TEXT);
CREATE INDEX IF NOT EXISTS request_timing_at ON request_timing(at);
`;

/* ---- which path does the phone use right now? (read-only `tailscale status --json`; never changes any setting) ---- */
export type Link = { cls: 'lan' | 'wan' | 'relay' | 'self' | 'unknown'; v?: 4 | 6; relay?: string; hs_age_ms?: number | null; active?: boolean };
const TS_BIN = process.env.TAILSCALE_BIN ?? '/usr/local/bin/tailscale';
let tsCache: { at: number; peers: Map<string, Link> } | null = null, tsInflight: Promise<Map<string, Link>> | null = null;
export function classifyAddr(cur: string): Pick<Link, 'cls' | 'v'> {
  if (!cur) return { cls: 'relay' };
  const host = cur.startsWith('[') ? cur.slice(1, cur.indexOf(']')) : cur.replace(/:\d+$/, '');
  if (host.includes(':')) return { cls: /^(fe80|fc|fd)/i.test(host) ? 'lan' : 'wan', v: 6 };
  const [a, b] = host.split('.').map(Number);
  const priv = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  return { cls: priv ? 'lan' : 'wan', v: 4 };   // note: a carrier-NAT 10.x/100.64.x address is still "direct"; the label only separates home LAN from away
}
export function parseStatus(json: string, now = Date.now()): Map<string, Link> {
  const out = new Map<string, Link>(); const d = JSON.parse(json);
  for (const ip of d?.Self?.TailscaleIPs ?? []) out.set(ip, { cls: 'self' });
  for (const p of Object.values<any>(d?.Peer ?? {})) {
    const hs = Date.parse(p.LastHandshake ?? ''); const link: Link = { ...classifyAddr(p.CurAddr ?? ''), relay: p.Relay || undefined, hs_age_ms: Number.isFinite(hs) && hs > 0 ? now - hs : null, active: !!p.Active };
    for (const ip of p.TailscaleIPs ?? []) out.set(ip, link);
  }
  return out;
}
function tsPeers(): Promise<Map<string, Link>> {
  if (tsCache && Date.now() - tsCache.at < 2000) return Promise.resolve(tsCache.peers);
  tsInflight ??= new Promise<Map<string, Link>>((res) => {
    execFile(TS_BIN, ['status', '--json'], { timeout: 4000, maxBuffer: 4e6 }, (err, stdout) => {
      let peers = new Map<string, Link>(); if (!err) { try { peers = parseStatus(stdout); } catch { /* ignore */ } }
      tsCache = { at: Date.now(), peers }; tsInflight = null; res(peers);
    });
  });
  return tsInflight;
}
export const linkOf = async (ip: string | null): Promise<Link> => {
  if (!ip || process.env.OLX_WATCH_NO_TAILSCALE === '1') return { cls: 'unknown' };
  if (ip === '127.0.0.1' || ip === '::1') return { cls: 'self' };
  return (await tsPeers()).get(ip) ?? { cls: 'unknown' };
};

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
const str = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : null);
const q = (a: number[], f: number) => (a.length ? a[Math.min(a.length - 1, Math.floor(a.length * f))] : null);

/** Client address as the app sees it: the tailnet listener and `tailscale serve` both put the real peer in X-Forwarded-For. */
export const clientIp = (h: (name: string) => string | undefined, remote?: string | null) => (h('x-forwarded-for') ?? '').split(',')[0].trim() || (remote ?? '').replace(/^::ffff:/, '') || null;
const isLocal = (ip: string | null) => !ip || ip === '127.0.0.1' || ip === '::1';

let sockSeq = 0; const sockId = new WeakMap<Socket, { id: number; n: number }>();
const lastSeen = new Map<string, number>();

export function installTiming(app: Hono, db: DB) {
  db.exec(SCHEMA);
  for (const col of ['fresh_ms REAL', 'cached INTEGER']) { try { db.exec(`ALTER TABLE client_timing ADD COLUMN ${col}`); } catch { /* already there */ } }   // added after the first release of the table
  const insReq = db.prepare('INSERT INTO request_timing (at, ip, origin, method, path, status, ms, sent_ms, bytes, conn, conn_n, gap_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  const setLink = db.prepare('UPDATE request_timing SET link=? WHERE id=?');
  let reqInserts = 0, cliInserts = 0;

  // ---- per-request log for everything that is not the Mac talking to itself ----
  app.use('*', async (c, next) => {
    const env = c.env as { incoming?: IncomingMessage; outgoing?: ServerResponse } | undefined; const inc = env?.incoming, out = env?.outgoing;
    const ip = clientIp((n) => c.req.header(n), inc?.socket?.remoteAddress);
    if (!inc || !out || isLocal(ip) || c.req.path === '/api/timing') return next();
    const at = Date.now(), t0 = performance.now(); const sock = inc.socket;
    let s = sockId.get(sock); if (!s) { s = { id: ++sockSeq, n: 0 }; sockId.set(sock, s); } s.n++;
    const fwdConn = c.req.header('x-olxw-conn');           // set by the tailnet listener: the phone's real TCP connection (id.requestNo.remotePort)
    const w0 = sock.bytesWritten; const prev = lastSeen.get(ip!) ?? 0; lastSeen.set(ip!, at);
    await next();
    const ms = performance.now() - t0, status = c.res?.status ?? 0, path = c.req.path.slice(0, 120), method = c.req.method, origin = originOf((n) => c.req.header(n));
    const done = () => {
      try {
        const r = insReq.run(at, ip, origin, method, path, status, Math.round(ms * 10) / 10, Math.round((performance.now() - t0) * 10) / 10, Math.max(0, sock.bytesWritten - w0), fwdConn ?? `s${s!.id}`, fwdConn ? Number(fwdConn.split('.')[1]) || null : s!.n, prev ? at - prev : null);
        if (!prev || at - prev > 15_000) linkOf(ip).then((l) => { try { setLink.run(JSON.stringify(l), r.lastInsertRowid); } catch { /* diagnostics only */ } });   // first request after a quiet period: note the path the phone is on
        if (++reqInserts % 200 === 0) db.prepare('DELETE FROM request_timing WHERE id <= (SELECT MAX(id) FROM request_timing) - ?').run(REQ_MAX);
      } catch { /* diagnostics must never break a request */ }
    };
    out.once('finish', done);
  });

  // ---- beacons from the page ----
  const insCli = db.prepare('INSERT INTO client_timing (at, nav, kind, origin, network, path, ip, idle_ms, sw, standalone, route, ttfb_ms, fcp_ms, app_ms, api_ms, content_ms, photo_ms, fresh_ms, cached, payload) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  app.post('/api/timing', async (c) => {
    const raw = await c.req.text(); if (raw.length > PAYLOAD_MAX) return c.json({ error: 'too big' }, 413);
    let b: any; try { b = JSON.parse(raw); } catch { return c.json({ error: 'bad json' }, 400); }
    if (!b || typeof b !== 'object' || Array.isArray(b)) return c.json({ error: 'bad payload' }, 400);
    const env = c.env as { incoming?: IncomingMessage } | undefined; const ip = clientIp((n) => c.req.header(n), env?.incoming?.socket?.remoteAddress);
    const link = await linkOf(ip).catch(() => ({ cls: 'unknown' } as Link));
    const m = b.m && typeof b.m === 'object' ? b.m : {}; const nav = b.nav && typeof b.nav === 'object' ? b.nav : {};
    const kind = ['load', 'hide', 'stuck', 'late', 'diag', 'resume'].includes(b.kind) ? b.kind : 'load';
    const network = ['wifi', 'mobile'].includes(b.net) && !(typeof b.net_age === 'number' && b.net_age > 720) ? b.net : 'unknown';   // a label set more than 12 h ago is not trusted
    b.link = link; b.recv = Date.now(); b.ua = String(c.req.header('user-agent') ?? '').slice(0, 160);
    insCli.run(new Date().toISOString(), str(b.id, 16), kind, originOf((n) => c.req.header(n)), network, link.cls + (link.cls === 'wan' && link.v ? link.v : ''), isLocal(ip) ? 'local' : ip, num(kind === 'resume' ? b.resume?.gap : b.idle), b.sw0 ? 1 : 0, b.standalone ? 1 : 0, str(b.route, 40),
      num(nav.ttfb), num(m.fcp), num(m.app), num(m.api), num(m.content), num(m.photo), num(m.fresh), m.cached ? 1 : 0, JSON.stringify(b));
    if (++cliInserts % 50 === 0) db.prepare('DELETE FROM client_timing WHERE id <= (SELECT MAX(id) FROM client_timing) - ?').run(CLIENT_MAX);
    return c.json({ ok: true });
  });

  const rows = (n: number, where = '', ...args: any[]) => db.prepare(`SELECT * FROM client_timing ${where} ORDER BY id DESC LIMIT ?`).all(...args, n) as any[];
  app.get('/api/timing/recent', (c) => {
    const n = Math.max(1, Math.min(CLIENT_MAX, Number(c.req.query('n')) || 30)); const kind = c.req.query('kind');
    const list = kind ? rows(n, 'WHERE kind=?', kind) : rows(n);
    return c.json(list.map((r) => ({ ...r, payload: c.req.query('full') !== undefined ? JSON.parse(r.payload) : undefined })), 200, { 'cache-control': 'no-store' });
  });
  app.get('/api/timing/requests', (c) => {
    const since = Number(c.req.query('since')) || Date.now() - 600_000, until = Number(c.req.query('until')) || Date.now() + 1000;
    return c.json(db.prepare('SELECT * FROM request_timing WHERE at BETWEEN ? AND ? ORDER BY id LIMIT 3000').all(since, until), 200, { 'cache-control': 'no-store' });
  });
  app.get('/api/timing/summary', (c) => c.json(summarize(rows(CLIENT_MAX, "WHERE kind IN ('load','stuck','late')")), 200, { 'cache-control': 'no-store' }));
}

/** Which front door did the request use?  serve = https via `tailscale serve`;  ip / name = the plain-HTTP tailnet listener by address / MagicDNS name. */
export function originOf(h: (name: string) => string | undefined): string {
  const tag = h('x-olxw-listener'); if (tag) return tag.slice(0, 16);
  if (h('tailscale-user-login') || h('x-forwarded-proto') === 'https') return 'serve';
  return 'direct';
}

export const COLD_IDLE_MS = 5 * 60_000;
/** Group real page loads: front door x network x cold (first open after >= 5 min of no activity, or unknown) / warm. Times in ms since navigation start. */
export function summarize(list: any[]) {
  const groups = new Map<string, any[]>();
  for (const r of list) {
    // the Mac knows which path the phone is on (ground truth); the owner's manual label is only used when that is unknown
    const net = r.path?.startsWith('lan') ? 'home LAN' : r.path?.startsWith('wan') ? 'away, direct' : r.path === 'relay' ? 'away, relayed' : r.path === 'self' ? 'this Mac' : r.network !== 'unknown' ? `${r.network} (label)` : 'unknown';
    const temp = r.idle_ms == null || r.idle_ms >= COLD_IDLE_MS ? 'cold' : 'warm';
    const key = `${r.origin ?? '?'} | ${net} | ${temp} | sw ${r.sw ? 'yes' : 'no'}`; (groups.get(key) ?? groups.set(key, []).get(key)!).push(r);
  }
  const stat = (a: any[], k: string) => { const v = a.map((r) => r[k]).filter((x) => typeof x === 'number').sort((x, y) => x - y); return v.length ? { n: v.length, p50: q(v, 0.5), p90: q(v, 0.9), max: v[v.length - 1] } : null; };
  return {
    total: list.length, cold_idle_ms: COLD_IDLE_MS,
    groups: [...groups.entries()].map(([key, a]) => ({ key, n: a.length, stuck: a.filter((r) => r.kind !== 'load' || r.app_ms == null).length, ttfb: stat(a, 'ttfb_ms'), fcp: stat(a, 'fcp_ms'), app: stat(a, 'app_ms'), api: stat(a, 'api_ms'), content: stat(a, 'content_ms'), fresh: stat(a, 'fresh_ms'), photo: stat(a, 'photo_ms'), cached: a.filter((r) => r.cached).length })).sort((x, y) => x.key.localeCompare(y.key)),
    recent: list.slice(0, 25).map((r) => ({ at: r.at, kind: r.kind, origin: r.origin, network: r.network, path: r.path, idle_ms: r.idle_ms, sw: r.sw, route: r.route, ttfb: r.ttfb_ms, fcp: r.fcp_ms, app: r.app_ms, api: r.api_ms, content: r.content_ms, fresh: r.fresh_ms ?? null, cached: r.cached ?? 0, photo: r.photo_ms })),
  };
}
