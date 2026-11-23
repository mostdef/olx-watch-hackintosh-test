import type { DB } from '../db.ts';

export interface PriceChange {
  offerId: string; itemId: number; itemName: string; title: string;
  at: string; from: number; to: number; delta: number; pct: number; currency: string | null;
}

/** Price changes of *approved* offers (consecutive observations that differ), newest first. */
export function recentChanges(db: DB, sinceIso: string | null, limit = 50, itemId?: number): PriceChange[] {
  const rows = db
    .prepare(`
    WITH seq AS (
      SELECT offer_id, observed_at, price, currency,
             LAG(price) OVER (PARTITION BY offer_id ORDER BY observed_at) AS prev
      FROM price_history)
    SELECT s.offer_id AS offerId, i.id AS itemId, i.name AS itemName, o.title, s.observed_at AS at,
           s.prev AS "from", s.price AS "to", s.currency
    FROM seq s
    JOIN offers o ON o.id = s.offer_id
    JOIN offer_items oi ON oi.offer_id = s.offer_id AND oi.status = 'approved' AND oi.out_of_scope = 0
    JOIN items i ON i.id = oi.item_id
    WHERE s.prev IS NOT NULL AND s.price IS NOT NULL AND s.price != s.prev
      AND (? IS NULL OR s.observed_at >= ?) AND (? IS NULL OR i.id = ?)
    ORDER BY s.observed_at DESC LIMIT ?`)
    .all(sinceIso, sinceIso, itemId ?? null, itemId ?? null, limit) as any[];
  return rows.map((r) => ({ ...r, delta: r.to - r.from, pct: ((r.to - r.from) / r.from) * 100 }));
}
