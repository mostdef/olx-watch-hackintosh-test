import type { DB } from './db.ts';
import { OlxClient } from './olx/client.ts';
import { scrapeAll, backfillPhotos } from './scraper.ts';
import type { VintedClient } from './vinted/client.ts';
import { scrapeAllVinted, backfillPhotosVinted } from './vinted/scraper.ts';

const INTERVAL_H = Number(process.env.OLX_WATCH_INTERVAL_HOURS ?? 6);
const BLOCK_BACKOFF_H = 3;
let ticking = false;

export function schedulerState(db: DB) {
  const enabled = process.env.OLX_WATCH_SCHEDULE !== 'off';
  const last = db.prepare(`SELECT r.*, i.name AS item_name FROM scrape_runs r JOIN items i ON i.id=r.item_id ORDER BY r.id DESC LIMIT 1`).get() as any;
  // the "blocked" banner is about OLX specifically (it tells the owner OLX itself is refusing requests), so it is
  // computed from OLX runs only — a Vinted-side block must never show up as "OLX is blocking you" or vice versa.
  const lastBlocked = db.prepare(`SELECT r.started_at, r.message FROM scrape_runs r WHERE status='blocked' AND source='olx' ORDER BY id DESC LIMIT 1`).get() as any;
  const lastOk = db.prepare(`SELECT MAX(started_at) t FROM scrape_runs WHERE status IN ('ok','partial') AND source='olx'`).get() as any;
  const blocked = lastBlocked && (!lastOk?.t || lastBlocked.started_at > lastOk.t) ? lastBlocked : null;
  const vLastBlocked = db.prepare(`SELECT r.started_at, r.message FROM scrape_runs r WHERE status='blocked' AND source='vinted' ORDER BY id DESC LIMIT 1`).get() as any;
  const vLastOk = db.prepare(`SELECT MAX(started_at) t FROM scrape_runs WHERE status IN ('ok','partial') AND source='vinted'`).get() as any;
  const vintedBlocked = vLastBlocked && (!vLastOk?.t || vLastBlocked.started_at > vLastOk.t) ? vLastBlocked : null;
  return { schedule: enabled, interval_hours: INTERVAL_H, last_run: last ?? null, blocked, vinted_blocked: vintedBlocked, last_ok_at: lastOk?.t ?? null, running: ticking, photos_pending: (db.prepare("SELECT COUNT(*) c FROM offers WHERE photos_local='[]' AND photos_remote!='[]'").get() as any).c };
}

/** Every minute: if no successful pass for INTERVAL_H hours (and not backing off after a block), scrape all enabled items on OLX,
 *  and (independently — a Vinted problem never postpones OLX, or the reverse) all vinted_enabled items on Vinted. */
export function startScheduler(db: DB, client: OlxClient, vintedClient?: VintedClient) {
  if (process.env.OLX_WATCH_SCHEDULE === 'off') return;
  const tick = async () => {
    if (ticking) return;
    const st = schedulerState(db);
    const now = Date.now();
    const lastOk = st.last_ok_at ? Date.parse(st.last_ok_at) : 0;
    const blockedAt = st.blocked ? Date.parse(st.blocked.started_at) : 0;
    const due = now - lastOk >= INTERVAL_H * 3600e3;
    const unscanned = (db.prepare('SELECT COUNT(*) c FROM items WHERE enabled=1 AND baseline_at IS NULL').get() as any).c;
    const olxDue = !(blockedAt && now - blockedAt < BLOCK_BACKOFF_H * 3600e3) && (due || unscanned);
    ticking = true;
    try {
      if (olxDue) { await scrapeAll(db, client, { onlyUnscanned: !due }); backfillPhotos(db, client); }
      if (vintedClient) {
        const vBlockedAt = st.vinted_blocked ? Date.parse(st.vinted_blocked.started_at) : 0;
        if (!(vBlockedAt && now - vBlockedAt < BLOCK_BACKOFF_H * 3600e3) && (due || unscanned)) {
          await scrapeAllVinted(db, vintedClient, { onlyUnscanned: !due }); backfillPhotosVinted(db, vintedClient);
        }
      }
    } finally { ticking = false; }
  };
  setTimeout(() => { backfillPhotos(db, client); if (vintedClient) backfillPhotosVinted(db, vintedClient); tick(); }, 15_000);
  setInterval(tick, 60_000).unref();
}
