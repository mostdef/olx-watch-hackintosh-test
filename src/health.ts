import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { DB } from './db.ts';
import { log } from './log.ts';
import { thumbQueueDepth } from './photos.ts';

// Event-loop lag: histogram (20 ms resolution) reset every minute + a drift probe for "right now".
const hist = monitorEventLoopDelay({ resolution: 20 });
hist.enable();
let nowLag = 0, windowMax = 0, windowP99 = 0, lastReset = Date.now();
const startedAt = Date.now();
const counters = { slowRequests: 0, requests: 0, thumbsQueued: 0, repairRunning: false, bootStep: 'init' as string };
export const health = { counters };

let expected = Date.now() + 250;
setInterval(() => {
  const now = Date.now();
  nowLag = Math.max(0, now - expected); expected = now + 250;
  if (nowLag > 1000) log('warn', 'event loop stalled', { lag_ms: nowLag, step: counters.bootStep });
  if (now - lastReset >= 60_000) { windowMax = hist.max / 1e6; windowP99 = hist.percentile(99) / 1e6; hist.reset(); lastReset = now; }
}, 250).unref();

export const resetLag = () => { hist.reset(); windowMax = 0; windowP99 = 0; nowLag = 0; lastReset = Date.now(); };
export const lagSnapshot = () => ({
  now_ms: Math.round(nowLag),
  p99_ms: Math.round(Math.max(windowP99, hist.percentile(99) / 1e6)),
  max_ms: Math.round(Math.max(windowMax, hist.max / 1e6)),
});

export function healthReport(db: DB, extra: { photoQueue: number; vintedPhotoQueue?: number; mail: unknown; scanRunning: number[]; vintedScanRunning?: number[]; archive?: unknown; backup?: unknown }) {
  const lastRun = db.prepare('SELECT id,item_id,started_at,finished_at,status,message FROM scrape_runs ORDER BY id DESC LIMIT 1').get() as any;
  const mem = process.memoryUsage();
  return {
    ok: true, pid: process.pid, uptime_s: Math.round((Date.now() - startedAt) / 1000), started_at: new Date(startedAt).toISOString(),
    rss_mb: Math.round(mem.rss / 1e6), heap_mb: Math.round(mem.heapUsed / 1e6),
    loop: lagSnapshot(),
    queues: { photos: extra.photoQueue, vinted_photos: extra.vintedPhotoQueue ?? 0, thumbs: thumbQueueDepth(), repair_running: counters.repairRunning, step: counters.bootStep },
    scan: { running_items: extra.scanRunning, running_items_vinted: extra.vintedScanRunning ?? [], last: lastRun ?? null },
    mail: extra.mail, archive: extra.archive, backup: extra.backup,
    requests: { total: counters.requests, slow: counters.slowRequests },
  };
}

/** Last-resort handlers: log, then exit non-zero so launchd (KeepAlive) restarts a clean process. */
export function installCrashHandlers() {
  const die = (kind: string) => (e: unknown) => {
    log('fatal', kind, { error: e instanceof Error ? e.stack ?? e.message : String(e) });
    setTimeout(() => process.exit(1), 100);
  };
  process.on('uncaughtException', die('uncaughtException'));
  process.on('unhandledRejection', die('unhandledRejection'));
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => { log('info', 'shutdown', { signal: sig, uptime_s: Math.round((Date.now() - startedAt) / 1000) }); process.exit(0); });
}
