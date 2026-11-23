import { tx, type DB } from '../db.ts';
import type { ParsedOffer } from '../olx/parse.ts';

export interface IngestResult {
  newOffers: string[]; // ids first seen for this item
  newGlobal: string[]; // ids never seen before by any item (photos need downloading)
  priceChanges: { offerId: string; from: number | null; to: number | null }[];
  removed: string[];
  reappeared: string[];
}

/**
 * Record one observation pass for an item.
 * - new offers land as `pending`; known offers keep their status (rejected stay rejected)
 * - every observation appends a price_history row
 * - if `complete` (every result page was fetched), links not seen are marked removed
 */
export function ingestObservation(db: DB, itemId: number, offers: ParsedOffer[], at: string, complete: boolean): IngestResult {
  const res: IngestResult = { newOffers: [], newGlobal: [], priceChanges: [], removed: [], reappeared: [] };
  const getOffer = db.prepare('SELECT price, currency FROM offers WHERE id = ?');
  const insOffer = db.prepare(`INSERT INTO offers (id,url,title,description,price,currency,negotiable,price_label,location,seller_type,seller_name,params,photos_remote,olx_created_at,first_seen,last_seen)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const updOffer = db.prepare(`UPDATE offers SET url=?,title=?,description=?,price=?,currency=?,negotiable=?,price_label=?,location=?,seller_type=?,seller_name=?,params=?,photos_remote=?,last_seen=? WHERE id=?`);
  const getLink = db.prepare('SELECT status, removed_at FROM offer_items WHERE item_id=? AND offer_id=?');
  const insLink = db.prepare('INSERT INTO offer_items (item_id,offer_id,status,first_seen,last_seen) VALUES (?,?,?,?,?)');
  const updLink = db.prepare('UPDATE offer_items SET last_seen=?, removed_at=NULL WHERE item_id=? AND offer_id=?');
  const insPrice = db.prepare('INSERT INTO price_history (offer_id,observed_at,price,currency) VALUES (?,?,?,?)');

  tx(db, () => {
    // the first pass that actually stores offers is the item's opening snapshot
    if (offers.length) db.prepare('UPDATE items SET baseline_at=? WHERE id=? AND baseline_at IS NULL').run(at, itemId);
    for (const o of offers) {
      const prev = getOffer.get(o.id) as { price: number | null; currency: string | null } | undefined;
      const args = [o.url, o.title, o.description, o.price, o.currency, o.negotiable ? 1 : 0, o.priceLabel, o.location, o.sellerType, o.sellerName, JSON.stringify(o.params), JSON.stringify(o.photos)] as const;
      if (!prev) {
        insOffer.run(o.id, o.url, o.title, o.description, o.price, o.currency, o.negotiable ? 1 : 0, o.priceLabel, o.location, o.sellerType, o.sellerName, JSON.stringify(o.params), JSON.stringify(o.photos), o.createdAt, at, at);
        res.newGlobal.push(o.id);
      } else {
        updOffer.run(...args, at, o.id);
        if (prev.price !== o.price) res.priceChanges.push({ offerId: o.id, from: prev.price, to: o.price });
      }
      insPrice.run(o.id, at, o.price, o.currency);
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
      const missing = db
        .prepare('SELECT offer_id FROM offer_items WHERE item_id=? AND removed_at IS NULL AND last_seen < ?')
        .all(itemId, at) as { offer_id: string }[];
      const mark = db.prepare('UPDATE offer_items SET removed_at=? WHERE item_id=? AND offer_id=?');
      for (const m of missing) {
        mark.run(at, itemId, m.offer_id);
        res.removed.push(m.offer_id);
      }
    }
  });
  return res;
}

export type Decision = 'pending' | 'approved' | 'rejected';

/** Approve / reject / reset an offer for one item. Fully reversible. */
export function setDecision(db: DB, itemId: number, offerId: string, status: Decision, at = new Date().toISOString()): boolean {
  const r = db
    .prepare('UPDATE offer_items SET status=?, decided_at=? WHERE item_id=? AND offer_id=?')
    .run(status, status === 'pending' ? null : at, itemId, offerId);
  return Number(r.changes) > 0;
}
