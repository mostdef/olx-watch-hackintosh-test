import type { DB } from './db.ts';
import { OlxClient } from './olx/client.ts';
import { scrapeAll, backfillPhotos } from './scraper.ts';

const INTERVAL_H = Number(process.env.OLX_WATCH_INTERVAL_HOURS ?? 6);
const BLOCK_BACKOFF_H = 3;
let ticking = false;

export function schedulerState(db: DB) {
  const enabled = process.env.OLX_WATCH_SCHEDULE !== 'off';
  const last = db.prepare(`SELECT r.*, i.name AS item_name FROM scrape_runs r JOIN items i ON i.id=r.item_id ORDER BY r.id DESC LIMIT 1`).get() as any;
  const lastBlocked = db.prepare(`SELECT r.started_at, r.message FROM scrape_runs r WHERE status='blocked' ORDER BY id DESC LIMIT 1`).get() as any;
  const lastOk = db.prepare(`SELECT MAX(started_at) t FROM scrape_runs WHERE status IN ('ok','partial')`).get() as any;
  // "blocked" banner shows while the latest run for any item is blocked and no later successful run exists
  const blocked = lastBlocked && (!lastOk?.t || lastBlocked.started_at > lastOk.t) ? lastBlocked : null;
  return { schedule: enabled, interval_hours: INTERVAL_H, last_run: last ?? null, blocked, last_ok_at: lastOk?.t ?? null, running: ticking, photos_pending: (db.prepare("SELECT COUNT(*) c FROM offers WHERE photos_local='[]' AND photos_remote!='[]'").get() as any).c };
}

/** Every minute: if no successful pass for INTERVAL_H hours (and not backing off after a block), scrape all enabled items. */
export function startScheduler(db: DB, client: OlxClient) {
  if (process.env.OLX_WATCH_SCHEDULE === 'off') return;
  const tick = async () => {
    if (ticking) return;
    const st = schedulerState(db);
    const now = Date.now();
    const lastOk = st.last_ok_at ? Date.parse(st.last_ok_at) : 0;
    const blockedAt = st.blocked ? Date.parse(st.blocked.started_at) : 0;
    if (blockedAt && now - blockedAt < BLOCK_BACKOFF_H * 3600e3) return;
    const unscanned = (db.prepare('SELECT COUNT(*) c FROM items WHERE enabled=1 AND baseline_at IS NULL').get() as any).c;
    const due = now - lastOk >= INTERVAL_H * 3600e3;
    if (!due && !unscanned) return;
    ticking = true;
    try { await scrapeAll(db, client, { onlyUnscanned: !due }); backfillPhotos(db, client); } finally { ticking = false; }
  };
  setTimeout(() => { backfillPhotos(db, client); tick(); }, 15_000);
  setInterval(tick, 60_000).unref();
}
