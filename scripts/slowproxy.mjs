// Test helper: HTTP proxy emulating a slow mobile link for EVERY client incl. service-worker fetches (CDP network throttling does not reach the worker):
// per-request latency (rtt) + one shared downlink bandwidth bucket (bytes/s), so parallel downloads compete like on a real phone.
import http from 'node:http';
export function slowProxy(listen, target, { rttMs = 150, downBps = 200_000 } = {}) {
  let nextFree = 0; let bytes = 0, reqs = 0;
  const schedule = (len) => { const now = Date.now(); const start = Math.max(now, nextFree); nextFree = start + (len / downBps) * 1000; return nextFree - now; };
  const srv = http.createServer((req, res) => {
    reqs++;
    setTimeout(() => {
      const up = http.request({ host: '127.0.0.1', port: target, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${target}` } }, (r) => {
        setTimeout(() => {
          res.writeHead(r.statusCode, r.headers);
          const q = []; let busy = false, ended = false;
          const pump = () => { if (busy) return; const c = q.shift(); if (!c) { if (ended) res.end(); return; } busy = true; setTimeout(() => { bytes += c.length; res.write(c); busy = false; pump(); }, schedule(c.length)); };
          r.on('data', (ch) => { for (let o = 0; o < ch.length; o += 8192) q.push(ch.subarray(o, o + 8192)); pump(); });
          r.on('end', () => { ended = true; pump(); });
        }, rttMs / 2);
      });
      up.on('error', () => res.destroy()); req.pipe(up);
    }, rttMs / 2);
  });
  srv.listen(listen); srv.stats = () => ({ bytes, reqs }); return srv;
}
