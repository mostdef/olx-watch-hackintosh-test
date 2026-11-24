// DIAGNOSIS ONLY — a second front door for A/B measurements from the phone. Plain HTTP/1.1 bound ONLY to the Mac's Tailscale address
// (100.64.0.0/10; never the LAN, never 0.0.0.0), forwarding everything to the app on 127.0.0.1. The phone can then load the identical app and
// /diag.html through
//   (a) https://<mac>.<tailnet>.ts.net      tailscale serve: TLS + HTTP/2 + MagicDNS          (production path)
//   (b) http://100.x.y.z:4748               no TLS, no HTTP/2, no DNS                         (raw tunnel)
//   (c) http://<mac>:4748                   no TLS, no HTTP/2, MagicDNS                       (adds only the name lookup)
// and the differences point at TLS/H2/serve vs DNS vs the tunnel itself. Service worker and push need HTTPS, so (b)/(c) are for measuring only.
// Guard: on only until DIAG_UNTIL (then it switches itself off), or explicitly with OLX_WATCH_DIAG_LISTENER=1; =0 (or OLX_WATCH_NO_DIAG_LISTENER=1) disables.
import http from 'node:http';
import os from 'node:os';
import type { Socket } from 'node:net';
import { log } from './log.ts';

export const DIAG_UNTIL = '2026-12-08';
export const tailnetAddr = (): string | null => {
  for (const list of Object.values(os.networkInterfaces())) for (const a of list ?? []) {
    if (a.family !== 'IPv4') continue; const [x, y] = a.address.split('.').map(Number); if (x === 100 && y >= 64 && y <= 127) return a.address;
  }
  return null;
};
export const diagPort = () => Number(process.env.OLX_WATCH_DIAG_PORT ?? 4748);
export function diagEnabled(env = process.env, now = new Date()): boolean {
  if (env.OLX_WATCH_NO_DIAG_LISTENER === '1' || env.OLX_WATCH_DIAG_LISTENER === '0') return false;
  if (env.OLX_WATCH_DIAG_LISTENER === '1') return true;
  return now.toISOString().slice(0, 10) < DIAG_UNTIL;
}
/** The addresses the owner can open for the A/B test (empty when the listener is off). */
export function diagDoors(baseUrl: string): string[] {
  const addr = tailnetAddr(); if (!diagEnabled() || !addr || !diagPort() || !/^https:\/\/[^/]+\.ts\.net$/.test(baseUrl)) return [];
  return [baseUrl, `http://${addr}:${diagPort()}`, `http://${new URL(baseUrl).hostname.split('.')[0]}:${diagPort()}`];
}

export function startDiagLite(mainPort: number, port = diagPort(), bind: string | null = tailnetAddr()): http.Server | null {
  if (!port || !bind || !diagEnabled()) return null;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
  let seq = 0; const ids = new WeakMap<Socket, { id: number; n: number }>();
  const srv = http.createServer((req, res) => {
    const sock = req.socket; let s = ids.get(sock); if (!s) { s = { id: ++seq, n: 0 }; ids.set(sock, s); } s.n++;
    const host = String(req.headers.host ?? '');
    const headers: http.OutgoingHttpHeaders = { ...req.headers, 'x-forwarded-for': (sock.remoteAddress ?? '').replace(/^::ffff:/, ''), 'x-olxw-listener': /^\d+\.\d+\.\d+\.\d+(:\d+)?$/.test(host) ? 'ip' : 'name', 'x-olxw-conn': `c${s.id}.${s.n}.${sock.remotePort}` };
    delete headers['tailscale-user-login']; delete headers['x-forwarded-proto']; delete headers.connection;
    const up = http.request({ host: '127.0.0.1', port: mainPort, method: req.method, path: req.url, headers, agent }, (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); });
    up.on('error', () => { if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' }); res.end('upstream error'); });
    res.on('close', () => { if (!res.writableEnded) up.destroy(); });
    req.pipe(up);
  });
  srv.keepAliveTimeout = 120_000; srv.headersTimeout = 125_000;
  srv.on('error', (e) => log('warn', 'diag listener failed (non-fatal)', { error: String(e), addr: bind, port }));
  srv.listen(port, bind, () => log('info', 'diag listener (plain HTTP, tailnet address only, diagnosis)', { addr: bind, port, until: process.env.OLX_WATCH_DIAG_LISTENER === '1' ? 'forced on' : DIAG_UNTIL }));
  return srv;
}
