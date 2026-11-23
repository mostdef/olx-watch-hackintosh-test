// Test helper: HTTP proxy that lets each response through only up to LIMIT body bytes, then stalls it forever
// (simulates a path where larger transfers never complete). Usage: import { stallProxy } and call stallProxy(listenPort, targetPort, limitBytes)
import http from 'node:http';
export function stallProxy(listen, target, limit) {
  const srv = http.createServer((req, res) => {
    const up = http.request({ host: '127.0.0.1', port: target, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${target}` } }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      let sent = 0;
      r.on('data', (chunk) => { if (sent >= limit) return; const part = chunk.subarray(0, limit - sent); sent += part.length; res.write(part); }); // beyond the limit: swallow, never end
      r.on('end', () => { if (sent < limit) res.end(); });
    });
    up.on('error', () => res.destroy()); req.pipe(up);
  });
  srv.listen(listen); return srv;
}
