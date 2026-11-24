// Plain-HTTP diagnostics listener bound ONLY to the Mac's Tailscale address (100.64.0.0/10), never to the LAN or the internet.
// It serves the same Network test page and the three test endpoints (ping / payload / echo) and nothing else, so the phone can compare
//   https://<mac>.ts.net  (tailscale serve: TLS + HTTP/2)   vs   http://100.x.y.z:4748  (raw tunnel, HTTP/1.1, no TLS)
// and tell whether stalls come from the tunnel itself or from the TLS/HTTP2 proxy layer in front of the app.
import http from 'node:http';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { log } from './log.ts';

export const tailnetAddr = (): string | null => {
  for (const list of Object.values(os.networkInterfaces())) for (const a of list ?? []) {
    if (a.family !== 'IPv4') continue; const [x, y] = a.address.split('.').map(Number); if (x === 100 && y >= 64 && y <= 127) return a.address;
  }
  return null;
};

export function startDiagLite(mainPort: number, port = Number(process.env.OLX_WATCH_DIAG_PORT ?? 4748)): http.Server | null {
  if (!port) return null; const addr = tailnetAddr(); if (!addr) return null;
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x'); const nostore = { 'cache-control': 'no-store' };
    try {
      if (u.pathname === '/api/diag/ping') { res.writeHead(204, nostore).end(); return; }
      if (u.pathname === '/api/diag/payload') { const kb = Math.max(1, Math.min(2048, Number(u.searchParams.get('kb')) || 5)); res.writeHead(200, { ...nostore, 'content-type': 'application/octet-stream' }).end(randomBytes(kb * 1024)); return; }
      if (u.pathname === '/api/diag/echo' && req.method === 'POST') { let n = 0; for await (const ch of req) { n += ch.length; if (n > 1e6) break; } res.writeHead(200, { ...nostore, 'content-type': 'application/json' }).end(JSON.stringify({ bytes: n })); return; }
      if (u.pathname === '/api/diag/sample') { res.writeHead(200, { ...nostore, 'content-type': 'application/json' }).end('{"sample":null}'); return; }
      if (u.pathname === '/api/netlog' && req.method === 'POST') { // forward the result to the app so it lands in the same ring buffer
        const chunks: Buffer[] = []; let n = 0; for await (const ch of req) { n += ch.length; if (n > 8000) break; chunks.push(ch); }
        const r = await fetch(`http://127.0.0.1:${mainPort}/api/netlog`, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': String(req.headers['user-agent'] ?? '') }, body: Buffer.concat(chunks) });
        res.writeHead(r.status, { 'content-type': 'application/json' }).end(await r.text()); return;
      }
      if (u.pathname === '/' || u.pathname === '/diag.html') { res.writeHead(200, { ...nostore, 'content-type': 'text/html; charset=utf-8' }).end(await readFile(resolve('public/diag.html'))); return; }
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
    } catch { try { res.writeHead(500).end(); } catch { /* ignore */ } }
  });
  srv.on('error', (e) => log('warn', 'diag listener failed (non-fatal)', { error: String(e), addr, port }));
  srv.listen(port, addr, () => log('info', 'diag listener (plain HTTP, tailnet address only)', { addr, port }));
  return srv;
}
