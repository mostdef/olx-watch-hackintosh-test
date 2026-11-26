// Channel-independent alert decision shared by email and web push:
// which new, still-pending offers of an item are due, honouring mute, the global switch and the per-item throttle.
// Each channel keeps its own cursor/throttle history (mail_log / push_log) and passes it in.
import type { DB } from '../db.ts';
import { buildDigest, type Digest, type DigestOffer } from './digest.ts';

/** Upper bound of a window: now, but never later than a scan that is still ingesting (so its offers are not skipped). */
export function windowEnd(db: DB, now: Date): string {
  const running = db.prepare(`SELECT MIN(started_at) t FROM scrape_runs WHERE status='running'`).get() as any;
  const n = now.toISOString();
  return running?.t && running.t < n ? running.t : n;
}

export interface AlertPlan {
  state: 'none' | 'muted' | 'disabled' | 'throttled' | 'send';
  item?: { id: number; name: string; muted: number; baseline_at: string | null };
  since?: string; until?: string; offers: DigestOffer[]; digest?: Digest;
}

export function planAlert(db: DB, itemId: number, o: { now: Date; cursor: string | null; lastAlertAt: string | null; throttleMin: number; enabled: boolean; baseUrl: string }): AlertPlan {
  const item = db.prepare('SELECT id, name, muted, baseline_at FROM items WHERE id=?').get(itemId) as any;
  if (!item || !item.baseline_at) return { state: 'none', offers: [] };
  const since = o.cursor ?? item.baseline_at; // never alert about the opening snapshot
  const until = windowEnd(db, o.now);
  const digest = buildDigest(db, since, itemId, until, o.baseUrl);
  const offers = digest.items[0]?.new_offers.filter((x) => x.status === 'pending' || x.auto) ?? []; // never rejected ones; autopilot approvals are news too (the owner did not see them)
  const base = { item, since, until, offers, digest };
  if (!offers.length) return { state: 'none', offers: [] };
  if (!o.enabled) return { ...base, state: 'disabled' };
  if (item.muted) return { ...base, state: 'muted' };
  if (o.lastAlertAt && o.now.getTime() - Date.parse(o.lastAlertAt) < o.throttleMin * 60_000) return { ...base, state: 'throttled' }; // offers stay uncovered for the next window
  return { ...base, state: 'send' };
}

/**
 * THE pending rule (single definition; every count, list, badge and digest uses it):
 *   pending = offer_items.status = 'pending' AND out_of_scope = 0
 * - out-of-scope offers are NOT counted (they sit in the "Out of scope" tab until the owner approves or the scope changes back);
 * - gone offers (removed_at set) ARE counted: they stay reviewable in the Pending tab until decided;
 * - a moved offer counts once, in the item it now belongs to (the source link is replaced, not duplicated);
 * - opening-snapshot offers count like any other pending offer.
 */
export const PENDING_SQL = `oi.status='pending' AND oi.out_of_scope=0`;
/** The Inbox number = home-screen badge = dashboard tile. */
export function pendingCount(db: DB): number {
  return (db.prepare(`SELECT COUNT(*) c FROM offer_items oi WHERE ${PENDING_SQL}`).get() as any).c;
}
/** For the explanatory caption: what the number includes and what it deliberately leaves out. */
export function pendingBreakdown(db: DB): { in_scope: number; out_of_scope: number; gone_in_scope: number } {
  const r = db.prepare(`SELECT SUM(oi.out_of_scope=0) a, SUM(oi.out_of_scope=1) b, SUM(oi.out_of_scope=0 AND oi.removed_at IS NOT NULL) g FROM offer_items oi WHERE oi.status='pending'`).get() as any;
  return { in_scope: r.a ?? 0, out_of_scope: r.b ?? 0, gone_in_scope: r.g ?? 0 };
}
