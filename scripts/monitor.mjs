// Continuous connectivity correlator (launchd agent local.olx-watch.monitor). Every few seconds it writes ONE line with everything that could
// explain "Can't reach your Mac": the app on localhost, the same server through the tailnet URL, what Tailscale says about the phone, the Mac's
// load, the Mac's power state (awake / display off / woke from sleep), and the app's own memory / event-loop numbers. It listens on nothing, changes nothing, and only reads.
//   node scripts/monitor.mjs            run (what launchd does)        node scripts/monitor.mjs --once    one sample to stdout
//   logs: $OLX_WATCH_DATA/monitor/monitor-YYYY-MM-DD.log (every sample, 3 days kept) and events.log (only changes of the warning flags)
//
// What the tailnet probe can and cannot see: it runs ON THE MAC, so it exercises MagicDNS + `tailscale serve` (TLS) + the app, but not the radio
// path to the phone. The phone's side is covered by `tailscale status` (path, handshake age, bytes), a `tailscale ping` while the phone is
// active, and the age of the phone's last request that reached the app.
import { execFile } from 'node:child_process';
import { appendFileSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const LIMITS = { slowMs: 1000, load: 8, lagMs: 1000, timeoutMs: 8000 };
export const KEEP_DAYS = 3, MAX_FILE_BYTES = 20e6, MAX_EVENTS_BYTES = 2e6;
const TS = process.env.TAILSCALE_BIN ?? '/usr/local/bin/tailscale';
// The tailnet probe asks for a path the app's per-request phone log deliberately skips, so these probes never push real phone requests out of
// that bounded log. Any HTTP answer (it is a 404) proves DNS + TLS + serve + app.
export const TAILNET_PATH = '/api/timing';

const pad = (n, w = 2) => String(n).padStart(w, '0');
/** Local time with offset, e.g. 2026-11-26T11:52:03+01:00 — so the owner's "11:52" can be grepped directly. */
export function localStamp(d = new Date()) {
  const off = -d.getTimezoneOffset(), a = Math.abs(off);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${off < 0 ? '-' : '+'}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

/** The phone's peer entry from `tailscale status --json` (the most recently handshaken iOS device). */
export function parsePhone(json, now = Date.now()) {
  const d = typeof json === 'string' ? JSON.parse(json) : json;
  const out = { state: d?.BackendState ?? '?', health: d?.Health ?? [], phone: null };
  const peers = Object.values(d?.Peer ?? {}).filter((p) => p.OS === 'iOS').sort((a, b) => Date.parse(b.LastHandshake || 0) - Date.parse(a.LastHandshake || 0));
  const p = peers[0]; if (!p) return out;
  const hs = Date.parse(p.LastHandshake ?? '');
  out.phone = { ip: p.TailscaleIPs?.[0] ?? null, online: !!p.Online, active: !!p.Active, direct: !!p.CurAddr, addr: p.CurAddr || '', relay: p.Relay || '', hsAgeS: Number.isFinite(hs) && hs > 0 ? Math.round((now - hs) / 1000) : null, rx: p.RxBytes ?? 0, tx: p.TxBytes ?? 0 };
  return out;
}
/** `pong from x (ip) via DERP(fra) in 80ms` -> { ok, ms, via } */
export function parsePing(text) {
  const m = /pong from .* via (DERP\((\w+)\)|\S+) in (\d+(?:\.\d+)?)\s*ms/.exec(text || '');
  return m ? { ok: true, ms: Math.round(Number(m[3])), via: m[2] ? `relay:${m[2]}` : 'direct' } : { ok: false, ms: null, via: null };
}

/** `pmset -g systemstate` -> "full" (display/graphics up), "dark" (display off or DarkWake: CPU and network only), or "?". */
export function parsePower(text) { const m = /Capabilities are:\s*(.+)/.exec(text || ''); return !m ? '?' : /Graphics/.test(m[1]) ? 'full' : 'dark'; }
/** `sysctl -n kern.waketime` -> epoch seconds of the last wake from sleep. */
export const parseWake = (text) => Number(/sec = (\d+)/.exec(text || '')?.[1]) || null;

/** Warning flags for one sample. `prev` = the previous sample (for gaps and restarts). */
export function flagsFor(s, prev, intervalMs, limits = LIMITS) {
  const f = [];
  if (prev && s.at - prev.at > Math.max(intervalMs * 2.5, intervalMs + 8000)) f.push(`GAP:${Math.round((s.at - prev.at) / 1000)}s`);   // the monitor itself did not run: Mac asleep or stalled
  if (prev?.wakeAt && s.wakeAt && s.wakeAt !== prev.wakeAt) f.push('WOKE_FROM_SLEEP');
  if (!s.local.ok) f.push('LOCAL_FAIL'); else if (s.local.ms > limits.slowMs) f.push('LOCAL_SLOW');
  if (s.tailnet) { if (!s.tailnet.ok) f.push(s.local.ok ? 'TAILNET_ONLY_FAIL' : 'TAILNET_FAIL'); else if (s.tailnet.ms > limits.slowMs) f.push('TAILNET_SLOW'); }
  if (s.ts) { if (s.ts.state !== 'Running') f.push('TS_NOT_RUNNING'); if (s.ts.health?.length) f.push('TS_HEALTH'); if (!s.ts.phone) f.push('NO_PHONE_PEER'); else if (!s.ts.phone.online) f.push('PHONE_OFFLINE'); } else f.push('TS_STATUS_FAIL');
  if (s.ping && !s.ping.ok) f.push('PHONE_PING_FAIL'); else if (s.ping && s.ping.ms > limits.slowMs) f.push('PHONE_PING_SLOW');
  if (s.load > limits.load) f.push('LOAD');
  if (s.local.ok && Math.max(s.local.lagNow ?? 0, 0) > limits.lagMs) f.push('LAG');
  if (prev?.local?.pid && s.local.ok && s.local.pid !== prev.local.pid) f.push('APP_RESTARTED');
  return f;
}

const probeStr = (p) => (!p ? '-' : p.ok ? `ok/${p.ms}ms` : `FAIL/${p.ms}ms(${p.error})`);
/** One sample = one line. Lines with warnings start with "!!". */
export function formatLine(s, flags) {
  const t = s.tailnet, ph = s.ts?.phone;
  const parts = [
    `${flags.length ? '!!' : '  '} ${localStamp(new Date(s.at))}`,
    `local=${probeStr(s.local)}`,
    `tailnet=${probeStr(t)}${t?.ok ? `[dns${t.dns ?? '-'} tcp${t.tcp ?? '-'} tls${t.tls ?? '-'}]` : ''}`,
    `ts=${s.ts?.state ?? '?'}`,
    ph ? `phone=${ph.online ? '' : 'OFFLINE,'}${ph.direct ? 'direct' : `relay:${ph.relay}`}${ph.active ? ',active' : ',idle'} hs=${ph.hsAgeS ?? '-'}s rx+${s.dRx ?? '-'} tx+${s.dTx ?? '-'}` : 'phone=-',
    `ping=${s.ping ? (s.ping.ok ? `${s.ping.ms}ms/${s.ping.via}` : 'FAIL') : '-'}`,
    `power=${s.power ?? '?'}`,
    `load=${s.load.toFixed(1)}`,
    `top=${s.top ? `${s.top.name}:${s.top.cpu}%` : '-'}`,
    s.local.ok ? `rss=${s.local.rss}MB lag=${s.local.lagNow}/${s.local.lagP99}/${s.local.lagMax}ms up=${s.local.uptime}s` : 'rss=- lag=- up=-',
    `lastphonereq=${s.lastPhoneReqS == null ? '-' : s.lastPhoneReqS + 's'}`,
  ];
  if (s.ts?.health?.length) parts.push(`health="${s.ts.health.join('; ').replace(/\s+/g, ' ').slice(0, 160)}"`);
  if (flags.length) parts.push(`FLAGS=${flags.join(',')}`);
  return parts.join(' ');
}

/** GET with phase timings on a NEW connection (so DNS and the TLS handshake are measured every time). */
export function timedGet(url, timeoutMs = LIMITS.timeoutMs, wantBody = false) {
  return new Promise((resolve) => {
    const t0 = performance.now(), ms = () => Math.round(performance.now() - t0); const r = {}; let done = false;
    const end = (o) => { if (done) return; done = true; clearTimeout(timer); resolve({ ms: ms(), ...r, ...o }); };
    const req = (url.startsWith('https') ? https : http).get(url, { agent: false }, (res) => {
      let body = ''; res.on('data', (c) => { if (wantBody) body += c; }); res.on('end', () => end({ ok: true, status: res.statusCode, body })); res.on('error', (e) => end({ ok: false, error: e.code || e.message }));
    });
    const timer = setTimeout(() => { end({ ok: false, error: r.tls != null || r.tcp != null ? 'no-response' : r.dns != null ? 'connect-timeout' : 'dns-or-connect-timeout' }); req.destroy(); }, timeoutMs);
    req.on('socket', (sock) => { sock.once('lookup', () => (r.dns = ms())); sock.once('connect', () => (r.tcp = ms())); sock.once('secureConnect', () => (r.tls = ms())); });
    req.on('error', (e) => end({ ok: false, error: e.code || e.message }));
  });
}
const run = (bin, args, timeout = 5000) => new Promise((res) => execFile(bin, args, { timeout, maxBuffer: 4e6 }, (err, stdout) => res({ err, out: String(stdout || '') })));

async function probeLocal(url) {
  const r = await timedGet(url + '/healthz', LIMITS.timeoutMs, true);
  if (!r.ok || r.status !== 200) return { ok: false, ms: r.ms, error: r.error ?? `HTTP ${r.status}` };
  try { const h = JSON.parse(r.body); return { ok: true, ms: r.ms, rss: h.rss_mb, lagNow: h.loop?.now_ms, lagP99: h.loop?.p99_ms, lagMax: h.loop?.max_ms, uptime: h.uptime_s, pid: h.pid }; } catch { return { ok: false, ms: r.ms, error: 'bad-json' }; }
}

/** Delete old daily files and keep any one file bounded. */
export function rotate(dir, now = new Date()) {
  const keep = new Set(Array.from({ length: KEEP_DAYS }, (_, i) => `monitor-${localStamp(new Date(now.getTime() - i * 864e5)).slice(0, 10)}.log`));
  for (const f of readdirSync(dir)) if (/^monitor-\d{4}-\d{2}-\d{2}\.log(\.1)?$/.test(f) && !keep.has(f.replace(/\.1$/, ''))) unlinkSync(join(dir, f));
  for (const f of readdirSync(dir)) { if (!/\.log$/.test(f)) continue; const max = f === 'events.log' ? MAX_EVENTS_BYTES : MAX_FILE_BYTES; if (statSync(join(dir, f)).size > max) renameSync(join(dir, f), join(dir, f + '.1')); }
}

export function config(env = process.env) {
  const data = env.OLX_WATCH_DATA ?? join(os.homedir(), 'olx-watch-data');
  return { data, dir: env.OLX_WATCH_MONITOR_DIR ?? join(data, 'monitor'), local: env.MONITOR_LOCAL_URL ?? `http://127.0.0.1:${env.PORT ?? 4747}`, tailnet: env.MONITOR_TAILNET_URL ?? null, intervalMs: Math.max(2000, Number(env.MONITOR_INTERVAL_MS ?? 10_000)), ping: env.MONITOR_PING !== '0' };
}

async function main() {
  const cfg = config(), once = process.argv.includes('--once');
  mkdirSync(cfg.dir, { recursive: true });
  let tailnetUrl = cfg.tailnet, prev = null, lastPingAt = 0, lastFlags = '', db = null, lastRotate = 0;
  try { const { DatabaseSync } = await import('node:sqlite'); db = new DatabaseSync(join(cfg.data, 'olx-watch.db'), { readOnly: true }); } catch { /* optional */ }
  const sample = async () => {
    const at = Date.now();
    const [local, status, ps, power, wake] = await Promise.all([probeLocal(cfg.local), run(TS, ['status', '--json']), run('/bin/ps', ['-Aceo', 'pcpu=,comm=', '-r']), run('/usr/bin/pmset', ['-g', 'systemstate']), run('/usr/sbin/sysctl', ['-n', 'kern.waketime'])]);
    let ts = null; if (!status.err) { try { ts = parsePhone(status.out, at); if (!tailnetUrl) { const n = JSON.parse(status.out)?.Self?.DNSName?.replace(/\.$/, ''); if (n) tailnetUrl = `https://${n}`; } } catch { /* leave null */ } }
    const tn = tailnetUrl ? await timedGet(tailnetUrl + TAILNET_PATH) : null;
    const m = /^\s*([\d.]+)\s+(.+?)\s*$/.exec(ps.out.split('\n')[0] || '');
    const s = { at, local, tailnet: tn ? { ...tn, ok: tn.ok && tn.status < 500, error: tn.ok ? `HTTP ${tn.status}` : tn.error } : null, ts, load: os.loadavg()[0], power: parsePower(power.out), wakeAt: parseWake(wake.out), top: m ? { cpu: Math.round(Number(m[1])), name: m[2].replace(/\s+/g, '_').slice(0, 30) } : null, ping: null };
    const ph = ts?.phone, before = prev?.ts?.phone;
    if (ph && before) { s.dRx = ph.rx - before.rx; s.dTx = ph.tx - before.tx; }
    // ping the phone only while it is already in use (so an idle phone's radio is not woken by the monitor), at most every 30 s
    if (cfg.ping && ph?.ip && ph.online && (ph.active || (s.dRx ?? 0) > 0) && at - lastPingAt >= 30_000) { lastPingAt = at; const p = await run(TS, ['ping', '--c', '1', '--timeout', '3s', '--until-direct=false', ph.ip], 5000); s.ping = parsePing(p.out); }
    if (db && ph?.ip) { try { const r = db.prepare('SELECT MAX(at) t FROM request_timing WHERE ip=?').get(ph.ip); s.lastPhoneReqS = r?.t ? Math.round((at - r.t) / 1000) : null; } catch { /* table busy or absent */ } }
    return s;
  };
  const tick = async () => {
    try {
      const s = await sample(), flags = flagsFor(s, prev, cfg.intervalMs), line = formatLine(s, flags);
      prev = s;
      if (once) { console.log(line); return; }
      appendFileSync(join(cfg.dir, `monitor-${localStamp(new Date(s.at)).slice(0, 10)}.log`), line + '\n');
      // events.log gets a line only when the set of warnings changes (including back to normal): readable history without a wall of repeats
      const key = flags.map((f) => f.split(':')[0]).sort().join(',');
      if (key !== lastFlags || flags.some((f) => f.startsWith('GAP') || f === 'APP_RESTARTED')) appendFileSync(join(cfg.dir, 'events.log'), `${key ? line : `   ${localStamp(new Date(s.at))} back to normal`}\n`);
      lastFlags = key;
      if (s.at - lastRotate > 3600e3) { lastRotate = s.at; rotate(cfg.dir); }
    } catch (e) { console.error(localStamp(), 'monitor tick failed:', e.message); }
  };
  if (once) return tick();
  console.log(localStamp(), `monitor started: every ${cfg.intervalMs / 1000}s -> ${cfg.dir}`);
  const loop = async () => { const t0 = Date.now(); await tick(); setTimeout(loop, Math.max(500, cfg.intervalMs - (Date.now() - t0))); };
  loop();
}
if (process.argv[1] === fileURLToPath(import.meta.url)) main();
