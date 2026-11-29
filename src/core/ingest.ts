import { scopeAttrCtx } from './attrscope.ts';
import { tx, type DB } from '../db.ts';
import { bump } from './version.ts';
import { hooks } from './hooks.ts';
import type { ParsedOffer } from '../olx/parse.ts';

export interface IngestResult {
  newOffers: string[]; // ids first seen for this item
  newGlobal: string[]; // ids never seen before by any item (photos need downloading)
  priceChanges: { offerId: string; from: number | null; to: number | null }[];
  removed: string[];
  outOfScope: string[];
  reappeared: string[];
}

/**
 * Record one observation pass for an item.
 * - new offers land as `pending`; known offers keep their status (rejected stay rejected)
 * - every observation appends a price_history row
 * - if `complete` (every result page was fetched), links not seen are marked removed
 */
export function ingestObservation(db: DB, itemId: number, offers: ParsedOffer[], at: string, complete: boolean): IngestResult {
  bump();
  const res: IngestResult = { newOffers: [], newGlobal: [], priceChanges: [], removed: [], outOfScope: [], reappeared: [] };
  const getOffer = db.prepare('SELECT price, currency FROM offers WHERE id = ?');
  const insOffer = db.prepare(`INSERT INTO offers (id,url,title,description,price,currency,negotiable,price_label,location,seller_type,seller_name,params,photos_remote,olx_created_at,year,year_source,category_id,first_seen,last_seen,source)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const updOffer = db.prepare(`UPDATE offers SET url=?,title=?,description=?,price=?,currency=?,negotiable=?,price_label=?,location=?,seller_type=?,seller_name=?,params=?,photos_remote=?,year=?,year_source=?,category_id=COALESCE(?,category_id),last_seen=? WHERE id=?`);
  const getLink = db.prepare('SELECT status, removed_at FROM offer_items WHERE item_id=? AND offer_id=?');
  const insLink = db.prepare('INSERT INTO offer_items (item_id,offer_id,status,first_seen,last_seen) VALUES (?,?,?,?,?)');
  const updLink = db.prepare('UPDATE offer_items SET last_seen=?, removed_at=NULL, out_of_scope=0 WHERE item_id=? AND offer_id=?');
  const insPrice = db.prepare('INSERT INTO price_history (offer_id,observed_at,price,currency) VALUES (?,?,?,?)');
  const isBlocked = db.prepare('SELECT 1 FROM offer_blocks WHERE item_id=? AND offer_id=?');
  // an offer moved away from this item: its link elsewhere keeps being refreshed by this item's search, but no link is (re)created here
  const follow = db.prepare('UPDATE offer_items SET last_seen=?, removed_at=NULL WHERE offer_id=? AND moved_from=?');

  tx(db, () => {
    // the first pass that actually stores offers is the item's opening snapshot
    if (offers.length) db.prepare('UPDATE items SET baseline_at=? WHERE id=? AND baseline_at IS NULL').run(at, itemId);
    for (const o of offers) {
      const prev = getOffer.get(o.id) as { price: number | null; currency: string | null } | undefined;
      const args = [o.url, o.title, o.description, o.price, o.currency, o.negotiable ? 1 : 0, o.priceLabel, o.location, o.sellerType, o.sellerName, JSON.stringify(o.params), JSON.stringify(o.photos)] as const;
      if (!prev) {
        insOffer.run(o.id, o.url, o.title, o.description, o.price, o.currency, o.negotiable ? 1 : 0, o.priceLabel, o.location, o.sellerType, o.sellerName, JSON.stringify(o.params), JSON.stringify(o.photos), o.createdAt, o.year ?? null, o.yearSource ?? null, o.categoryId ?? null, at, at, o.source ?? 'olx');
        res.newGlobal.push(o.id);
      } else {
        updOffer.run(...args, o.year ?? null, o.yearSource ?? null, o.categoryId ?? null, at, o.id);
        if (prev.price !== o.price) res.priceChanges.push({ offerId: o.id, from: prev.price, to: o.price });
      }
      insPrice.run(o.id, at, o.price, o.currency);
      if (isBlocked.get(itemId, o.id)) { follow.run(at, o.id, itemId); continue; }
      const link = getLink.get(itemId, o.id) as { status: string; removed_at: string | null } | undefined;
      if (!link) {
        insLink.run(itemId, o.id, 'pending', at, at);
        res.newOffers.push(o.id);
      } else {
        if (link.removed_at) res.reappeared.push(o.id);
        updLink.run(at, itemId, o.id);
      }
    }
    if (complete) {
      const scopeAt = (db.prepare('SELECT scope_changed_at s FROM items WHERE id=?').get(itemId) as any)?.s as string | null;
      const missing = db
        .prepare(`SELECT offer_id, last_seen, status, decided_at FROM offer_items WHERE item_id=? AND removed_at IS NULL AND out_of_scope=0 AND moved_from IS NULL AND last_seen < ?`)
        .all(itemId, at) as { offer_id: string; last_seen: string; status: string; decided_at: string | null }[];
      const gone = db.prepare('UPDATE offer_items SET removed_at=? WHERE item_id=? AND offer_id=?');
      const oos = db.prepare('UPDATE offer_items SET out_of_scope=1 WHERE item_id=? AND offer_id=?');
      for (const m of missing) {
        // not seen since the search scope was edited => it fell out of scope (kept, flagged); otherwise it vanished from OLX
        const reapproved = m.status === 'approved' && m.decided_at && scopeAt && m.decided_at > scopeAt;
        if (scopeAt && m.last_seen < scopeAt && !reapproved) { oos.run(itemId, m.offer_id); res.outOfScope.push(m.offer_id); }
        else { gone.run(at, itemId, m.offer_id); res.removed.push(m.offer_id); }
      }
      // moved offers follow their origin item's search: gone from it => gone
      const orphaned = db.prepare(`SELECT oi.item_id, oi.offer_id FROM offer_blocks b JOIN offer_items oi ON oi.offer_id=b.offer_id AND oi.moved_from=b.item_id
        WHERE b.item_id=? AND oi.removed_at IS NULL AND oi.last_seen < ?`).all(itemId, at) as { item_id: number; offer_id: string }[];
      for (const x of orphaned) gone.run(at, x.item_id, x.offer_id);
    }
  });
  return res;
}

export type Decision = 'pending' | 'approved' | 'rejected';

/** Approve / reject / reset an offer for one item. Fully reversible. */
export function setDecision(db: DB, itemId: number, offerId: string, status: Decision, at = new Date().toISOString()): boolean {
  bump();
  const wasAuto = !!(db.prepare('SELECT auto FROM offer_items WHERE item_id=? AND offer_id=?').get(itemId, offerId) as any)?.auto;
  const r = db
    .prepare(`UPDATE offer_items SET status=?, decided_at=?, auto=0, out_of_scope=CASE WHEN ?='approved' THEN 0 ELSE out_of_scope END WHERE item_id=? AND offer_id=?`)
    .run(status, status === 'pending' ? null : at, status, itemId, offerId);
  if (wasAuto) db.prepare('INSERT INTO autopilot_log (at, item_id, offer_id, action, detail) VALUES (?,?,?,?,?)').run(at, itemId, offerId, status === 'approved' ? 'confirmed' : 'undone', JSON.stringify({ status }));
  const ok = Number(r.changes) > 0;
  if (ok && status === 'approved') hooks.onApproved?.(offerId);   // start the permanent archive of this offer right away
  return ok;
}

/** Mark/unmark an offer as shortlisted for buying. Orthogonal to status (pending/approved/rejected): an offer can be
 *  approved AND shortlisted, or still pending AND shortlisted. Never touched by setDecision or a scan. */
export function setShortlist(db: DB, itemId: number, offerId: string, on: boolean, at = new Date().toISOString()): boolean {
  bump();
  const r = db.prepare('UPDATE offer_items SET shortlisted_at=? WHERE item_id=? AND offer_id=?').run(on ? at : null, itemId, offerId);
  return Number(r.changes) > 0;
}

/** After editing an item's search scope: flag stored offers that fail the new local filters (terms / price / condition).
 *  Server-side changes (query, category, location) are resolved by the next complete scan. Nothing is deleted. */
export function flagOutOfScope(db: DB, itemId: number, at = new Date().toISOString(), scopeReason?: (cfg: any, o: any) => string | null): number {
  bump();
  const item = db.prepare('SELECT require_terms, exclude_terms, price_min, price_max, condition, year_min, year_max, year_unknown_ok, attr_filters, attr_unknown_ok, category_id FROM items WHERE id=?').get(itemId) as any;
  db.prepare('UPDATE items SET scope_changed_at=? WHERE id=?').run(at, itemId);
  if (!scopeReason) return 0;
  const rows = db.prepare(`SELECT o.id, o.title, o.description, o.price, o.params, o.year FROM offer_items oi JOIN offers o ON o.id=oi.offer_id WHERE oi.item_id=? AND oi.removed_at IS NULL AND oi.out_of_scope=0`).all(itemId) as any[];
  const flag = db.prepare('UPDATE offer_items SET out_of_scope=1 WHERE item_id=? AND offer_id=?');
  let n = 0;
  for (const r of rows) if (scopeReason({ require: item.require_terms, exclude: item.exclude_terms, price_min: item.price_min, price_max: item.price_max, condition: item.condition, year_min: item.year_min, year_max: item.year_max, year_unknown_ok: item.year_unknown_ok, ...scopeAttrCtx(item) }, { title: r.title, description: r.description, price: r.price, year: r.year, params: JSON.parse(r.params || '{}') })) { flag.run(itemId, r.id); n++; }
  return n;
}
