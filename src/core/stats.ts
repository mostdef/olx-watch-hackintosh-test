import type { DB } from '../db.ts';

export interface OfferTrack {
  id: string;
  title: string;
  firstSeen: number; // ms
  removedAt: number | null;
  points: { t: number; price: number | null }[]; // sorted by t
}

export interface SeriesPoint { t: number; min: number | null; median: number | null; avg: number | null; count: number }

/** Price of an offer at time t = latest observation <= t, only while the offer is alive (seen, not removed). */
export function priceAt(o: OfferTrack, t: number): number | null {
  if (t < o.firstSeen || (o.removedAt != null && t >= o.removedAt)) return null;
  let p: number | null = null;
  for (const pt of o.points) {
    if (pt.t > t) break;
    p = pt.price;
  }
  return p;
}

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** min/median/avg across *active, priced* offers at each timestamp. Callers pass approved offers only. */
export function computeSeries(offers: OfferTrack[], times: number[]): SeriesPoint[] {
  return times.map((t) => {
    const prices: number[] = [];
    for (const o of offers) {
      const p = priceAt(o, t);
      if (p != null) prices.push(p);
    }
    if (!prices.length) return { t, min: null, median: null, avg: null, count: 0 };
    return {
      t,
      min: Math.min(...prices),
      median: median(prices),
      avg: prices.reduce((a, b) => a + b, 0) / prices.length,
      count: prices.length,
    };
  });
}

const ms = (s: string) => Date.parse(s);

/** Load approved offers of an item (PLN only; other currencies cannot be mixed into one trend) with their histories. */
export function loadApprovedTracks(db: DB, itemId: number): OfferTrack[] {
  const rows = db
    .prepare(`SELECT o.id, o.title, oi.first_seen, oi.removed_at FROM offer_items oi JOIN offers o ON o.id=oi.offer_id
              WHERE oi.item_id=? AND oi.status='approved'`)
    .all(itemId) as any[];
  const hist = db.prepare(`SELECT observed_at, price FROM price_history WHERE offer_id=? AND (currency IS NULL OR currency='PLN') ORDER BY observed_at`);
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    firstSeen: ms(r.first_seen),
    removedAt: r.removed_at ? ms(r.removed_at) : null,
    points: (hist.all(r.id) as any[]).map((h) => ({ t: ms(h.observed_at), price: h.price })),
  }));
}

/** Observation timestamps for an item (when its search ran successfully), de-duplicated. */
export function runTimes(db: DB, itemId: number): number[] {
  const rows = db
    .prepare(`SELECT DISTINCT ph.observed_at FROM price_history ph JOIN offer_items oi ON oi.offer_id=ph.offer_id WHERE oi.item_id=? ORDER BY 1`)
    .all(itemId) as any[];
  return rows.map((r) => ms(r.observed_at));
}

export function itemSeries(db: DB, itemId: number, since: number | null) {
  const tracks = loadApprovedTracks(db, itemId);
  let times = runTimes(db, itemId);
  const all = computeSeries(tracks, times);
  const series = since == null ? all : all.filter((p) => p.t >= since);
  // carry-in: keep one point before the window so the line enters the chart at the left edge
  if (since != null) {
    const before = [...all].reverse().find((p) => p.t < since);
    if (before && series.length) series.unshift(before);
  }
  const lines = tracks.map((o) => ({
    id: o.id,
    title: o.title,
    points: clipToRange(o.points.filter((p) => p.price != null && (o.removedAt == null || p.t < o.removedAt)).map((p) => [p.t, p.price as number]), since),
    removedAt: o.removedAt,
  })).filter((l) => l.points.length && (since == null || l.removedAt == null || l.removedAt >= since));
  return { series, lines };
}

/** Keep points inside the window plus one carry-in point (clamped to the window start) so step lines enter at the left edge. */
export function clipToRange(pts: number[][], since: number | null): number[][] {
  if (since == null) return pts;
  const inside = pts.filter((p) => p[0] >= since);
  const before = pts.filter((p) => p[0] < since).at(-1);
  return before ? [[since, before[1]], ...inside] : inside;
}
