// Faithful-as-possible model of the phone's path to the Mac, in user space (no root for dnctl/pfctl):
//
//   browser ──TCP──▶ tunnelModel (this file: latency, jitter, loss, bandwidth, IDLE STALL, relay phase) ──▶ h2Front (TLS + HTTP/2, like
//   `tailscale serve`) ──▶ the app on 127.0.0.1
//
// tunnelModel works on raw TCP bytes, so TLS handshakes, HTTP/2 multiplexing and head-of-line blocking behave as on the real link:
//   rttMs / jitterMs    round trip of the direct path (half per direction) + random extra per chunk
//   downBps / upBps     shared across ALL connections (one radio link)
//   lossPct / rtoMs     a lost segment delays everything behind it on that connection by one retransmission timeout
//   idleAfterMs         after this much silence on the whole link the tunnel is "asleep" (WireGuard session/direct path dropped)
//   idleStallMs         [min,max]: the first packet after that waits this long (wake-up: handshake, path discovery)
//   relayMs/relayRttMs  for a while after waking the path runs through the relay with a higher round trip
//   connectRtts         extra round trips charged to the first bytes of every new TCP connection (SYN/SYN-ACK)
import { scratchDir } from './tmprun.mjs';
import net from 'node:net';
import http from 'node:http';
import http2 from 'node:http2';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export const PROFILES = {
  // direct path, phone on mobile data, tunnel already awake
  'mobile-warm': { rttMs: 60, jitterMs: 15, downBps: 20e6 / 8, upBps: 5e6 / 8, lossPct: 1, rtoMs: 300, idleAfterMs: 1e12, idleStallMs: [0, 0], relayMs: 0, relayRttMs: 150 },
  // the same link, but silence > 30 s puts the tunnel to sleep: first packet stalls 2-3 s, then ~4 s through the relay
  'mobile-idle': { rttMs: 60, jitterMs: 15, downBps: 20e6 / 8, upBps: 5e6 / 8, lossPct: 1, rtoMs: 300, idleAfterMs: 30_000, idleStallMs: [2000, 3000], relayMs: 4000, relayRttMs: 150 },
  lan: { rttMs: 4, jitterMs: 2, downBps: 200e6 / 8, upBps: 100e6 / 8, lossPct: 0, rtoMs: 200, idleAfterMs: 1e12, idleStallMs: [0, 0], relayMs: 0, relayRttMs: 4 },
};

export function tunnelModel(listen, targetPort, opts = {}) {
  const o = { ...PROFILES['mobile-idle'], connectRtts: 1, seed: 11, ...opts };
  let rs = o.seed; const rnd = () => { rs = (rs * 1664525 + 1013904223) >>> 0; return rs / 4294967296; };   // deterministic
  let lastActivity = 0, stallUntil = 0, relayUntil = 0; const free = { up: 0, down: 0 };
  const stats = { conns: 0, wakes: 0, stallMs: 0, lost: 0, bytesDown: 0, bytesUp: 0 };
  const touch = (now) => {
    if (lastActivity && now - lastActivity > o.idleAfterMs && now >= stallUntil) { const st = o.idleStallMs[0] + rnd() * (o.idleStallMs[1] - o.idleStallMs[0]); stallUntil = now + st; relayUntil = stallUntil + o.relayMs; stats.wakes++; stats.stallMs += Math.round(st); }
    lastActivity = now;
  };
  const live = new Set();
  const srv = net.createServer((c) => {
    stats.conns++; live.add(c); c.on('close', () => live.delete(c)); const u = net.connect(targetPort, '127.0.0.1'); c.setNoDelay(true); u.setNoDelay(true);
    const pipe = (from, to, dir) => {
      let prev = 0, first = dir === 'up', timer = null; const q = [];   // strict FIFO per direction: bytes must never be reordered
      const drain = () => {
        timer = null; const now = Date.now();
        while (q.length && q[0].at <= now) { const e = q.shift(); if (to.destroyed) continue; if (e.buf) to.write(e.buf); else if (e.end) to.end(); else to.destroy(); }
        if (q.length) timer = setTimeout(drain, Math.max(1, q[0].at - Date.now()));
      };
      const push = (e) => { q.push(e); if (!timer) timer = setTimeout(drain, Math.max(0, e.at - Date.now())); };
      from.on('data', (buf) => {
        const now = Date.now(); touch(now);
        const rtt = now < relayUntil ? o.relayRttMs : o.rttMs;
        let at = Math.max(now, stallUntil) + rtt / 2 + rnd() * o.jitterMs;
        if (first) { at += rtt * o.connectRtts; first = false; }                                         // TCP handshake of a new connection
        const segs = Math.max(1, Math.ceil(buf.length / 1400));
        if (o.lossPct && rnd() < 1 - Math.pow(1 - o.lossPct / 100, segs)) { at += o.rtoMs; stats.lost++; }   // retransmission: this and everything behind it waits
        const bps = dir === 'down' ? o.downBps : o.upBps;
        at = Math.max(at, prev, free[dir]) + (buf.length / bps) * 1000; prev = at; free[dir] = Math.max(free[dir], at - rtt / 2);
        if (dir === 'down') stats.bytesDown += buf.length; else stats.bytesUp += buf.length;
        push({ at, buf });
      });
      from.on('end', () => push({ at: Math.max(prev, Date.now()) + o.rttMs / 2, end: true }));
      from.on('error', () => to.destroy()); from.on('close', () => push({ at: Math.max(prev, Date.now()) + o.rttMs, kill: true }));
    };
    pipe(c, u, 'up'); pipe(u, c, 'down');
  });
  srv.listen(listen, '127.0.0.1');
  srv.stats = () => ({ ...stats }); srv.sleep = () => { lastActivity = Date.now() - o.idleAfterMs - 1; stallUntil = 0; relayUntil = 0; };   // force "the tunnel has been silent" without waiting
  srv.awake = () => { lastActivity = Date.now(); };
  srv.dropAll = () => { for (const c of live) c.destroy(); };   // the browser was closed: every connection has to be set up again
  return srv;
}

let certCache = null;
export function selfSigned() {
  if (certCache) return certCache; const tmp = scratchDir('cert', { killChildren: false }), d = tmp.dir;
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${d}/k.pem`, '-out', `${d}/c.pem`, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
  certCache = { key: readFileSync(`${d}/k.pem`), cert: readFileSync(`${d}/c.pem`) }; tmp.remove(); return certCache;
}
/** TLS + HTTP/2 (HTTP/1.1 fallback) in front of the app, forwarding with X-Forwarded-For: the role `tailscale serve` plays in production. */
export function h2Front(listen, targetPort, { clientIp = '100.96.207.87' } = {}) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 100 });
  const srv = http2.createSecureServer({ ...selfSigned(), allowHTTP1: true }, (req, res) => {
    const headers = {}; for (const [k, v] of Object.entries(req.headers)) if (!k.startsWith(':') && k !== 'connection' && k !== 'host') headers[k] = v;
    headers.host = `127.0.0.1:${targetPort}`; headers['x-forwarded-for'] = clientIp; headers['x-forwarded-proto'] = 'https';
    const up = http.request({ host: '127.0.0.1', port: targetPort, method: req.method, path: req.url, headers, agent }, (r) => {
      const h = { ...r.headers }; for (const k of ['connection', 'keep-alive', 'transfer-encoding', 'upgrade']) delete h[k];
      res.writeHead(r.statusCode, h); r.pipe(res); });
    up.on('error', () => { try { res.writeHead(502); } catch {} res.end(); }); req.pipe(up);
  });
  srv.listen(listen, '127.0.0.1'); return srv;
}
/** The whole production-like chain. Returns { url (https, via the tunnel model), tunnel, front, close }. */
export function phonePath({ appPort, tunnelPort, frontPort, profile = 'mobile-idle', ...over }) {
  const front = h2Front(frontPort, appPort), tunnel = tunnelModel(tunnelPort, frontPort, { ...PROFILES[profile], ...over });
  return { url: `https://localhost:${tunnelPort}`, tunnel, front, close() { tunnel.close(); front.close(); } };
}
