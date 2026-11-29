// Re-parent an offer between tracked items. The offer row (photos, price history) is global and untouched; only the item link moves.
// The source item gets a pin (offer_blocks) so its own search never re-creates the link; the target link follows the origin item's
// search for "still listed?" detection and dedupes naturally (offers are keyed by OLX id).
import { orderBy, customOrder } from './order.ts';
import { tx, type DB } from '../db.ts';
import { bump } from './version.ts';

export class MoveError extends Error { constructor(public status: number, msg: string) { super(msg); } }
type Link = { item_id: number; offer_id: string; status: string; decided_at: string | null; first_seen: string; last_seen: string; removed_at: string | null; out_of_scope: number; moved_from: number | null; shortlisted_at: string | null };
const getLink = (db: DB, item: number, offer: string) => db.prepare('SELECT * FROM offer_items WHERE item_id=? AND offer_id=?').get(item, offer) as Link | undefined;

export function moveOffer(db: DB, o: { from: number; to: number; offerId: string; mode: 'keep' | 'pending'; at?: string }) {
  const at = o.at ?? new Date().toISOString();
  if (o.from === o.to) throw new MoveError(400, 'Choose a different item.');
  if (!db.prepare('SELECT 1 FROM items WHERE id=?').get(o.to)) throw new MoveError(400, 'Target item does not exist.');
  if (!['keep', 'pending'].includes(o.mode)) throw new MoveError(400, 'mode must be keep or pending');
  bump();
  const src = getLink(db, o.from, o.offerId);
  if (!src) throw new MoveError(404, 'Offer is not linked to the source item.');
  return tx(db, () => {
    const prevTarget = getLink(db, o.to, o.offerId) ?? null;
    const hadBlockTo = !!db.prepare('SELECT 1 FROM offer_blocks WHERE item_id=? AND offer_id=?').get(o.to, o.offerId);
    const status = o.mode === 'pending' ? 'pending' : src.status;
    const decided = status === 'pending' ? null : src.status === status ? (src.decided_at ?? at) : at;
    const origin = (src.moved_from ?? o.from) === o.to ? null : (src.moved_from ?? o.from);
    db.prepare('DELETE FROM offer_items WHERE item_id=? AND offer_id=?').run(o.from, o.offerId);
    db.prepare('INSERT OR IGNORE INTO offer_blocks (item_id, offer_id) VALUES (?,?)').run(o.from, o.offerId);
    db.prepare('DELETE FROM offer_blocks WHERE item_id=? AND offer_id=?').run(o.to, o.offerId);
    if (prevTarget) {
      db.prepare('UPDATE offer_items SET status=?, decided_at=?, out_of_scope=0, moved_from=?, first_seen=MIN(first_seen, ?), last_seen=MAX(last_seen, ?), shortlisted_at=? WHERE item_id=? AND offer_id=?')
        .run(status, decided, origin, src.first_seen, src.last_seen, src.shortlisted_at, o.to, o.offerId);
    } else {
      // first_seen is carried over, so an opening-snapshot offer stays an opening-snapshot offer and never counts as "new" for the target
      db.prepare('INSERT INTO offer_items (item_id, offer_id, status, decided_at, first_seen, last_seen, removed_at, out_of_scope, moved_from, shortlisted_at) VALUES (?,?,?,?,?,?,?,0,?,?)')
        .run(o.to, o.offerId, status, decided, src.first_seen, src.last_seen, src.removed_at, origin, src.shortlisted_at);
    }
    const id = Number(db.prepare('INSERT INTO offer_moves (offer_id, from_item, to_item, mode, at, prev) VALUES (?,?,?,?,?,?)')
      .run(o.offerId, o.from, o.to, o.mode, at, JSON.stringify({ src, prevTarget, hadBlockTo })).lastInsertRowid);
    return { id, status };
  });
}

export function undoMove(db: DB, moveId: number, at = new Date().toISOString()) {
  bump();
  const m = db.prepare('SELECT * FROM offer_moves WHERE id=?').get(moveId) as any;
  if (!m) throw new MoveError(404, 'Move not found.');
  if (m.undone_at) throw new MoveError(409, 'Already undone.');
  const later = db.prepare('SELECT 1 FROM offer_moves WHERE offer_id=? AND id>? AND undone_at IS NULL').get(m.offer_id, moveId);
  if (later) throw new MoveError(409, 'Undo the more recent move of this offer first.');
  const prev = JSON.parse(m.prev) as { src: Link; prevTarget: Link | null; hadBlockTo: boolean };
  tx(db, () => {
    if (prev.prevTarget) {
      const t = prev.prevTarget;
      db.prepare('UPDATE offer_items SET status=?, decided_at=?, first_seen=?, last_seen=?, removed_at=?, out_of_scope=?, moved_from=?, shortlisted_at=? WHERE item_id=? AND offer_id=?')
        .run(t.status, t.decided_at, t.first_seen, t.last_seen, t.removed_at, t.out_of_scope, t.moved_from, t.shortlisted_at, m.to_item, m.offer_id);
    } else db.prepare('DELETE FROM offer_items WHERE item_id=? AND offer_id=?').run(m.to_item, m.offer_id);
    const s = prev.src;
    db.prepare('INSERT OR REPLACE INTO offer_items (item_id, offer_id, status, decided_at, first_seen, last_seen, removed_at, out_of_scope, moved_from, shortlisted_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(s.item_id, s.offer_id, s.status, s.decided_at, s.first_seen, s.last_seen, s.removed_at, s.out_of_scope, s.moved_from, s.shortlisted_at);
    db.prepare('DELETE FROM offer_blocks WHERE item_id=? AND offer_id=?').run(m.from_item, m.offer_id);
    if (prev.hadBlockTo) db.prepare('INSERT OR IGNORE INTO offer_blocks (item_id, offer_id) VALUES (?,?)').run(m.to_item, m.offer_id);
    db.prepare('UPDATE offer_moves SET undone_at=? WHERE id=?').run(at, moveId);
  });
  return { from: m.from_item as number, to: m.to_item as number, offerId: m.offer_id as string };
}

const toks = (s: string) => new Set(s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((t) => t.length > 0));
/** Other tracked items, likely siblings first (shared name words, same category), then the rest alphabetically. */
export function moveTargets(db: DB, fromItem: number) {
  const items = db.prepare(`SELECT id, name, category_path FROM items ORDER BY ${orderBy(db, 'name')}`).all() as { id: number; name: string; category_path: string | null }[];
  const me = items.find((i) => i.id === fromItem); if (!me) return [];
  const mine = toks(me.name);
  const rows = items.filter((i) => i.id !== fromItem).map((i) => {
    const shared = [...toks(i.name)].filter((t) => mine.has(t)).length;
    const sameCat = !!me.category_path && !!i.category_path && me.category_path === i.category_path;
    return { id: i.id, name: i.name, shared, sameCat, sibling: shared >= 2 || (sameCat && shared >= 1), score: shared * 2 + (sameCat ? 1 : 0) };
  });
  const rank = new Map(items.map((i, n) => [i.id, n])); const custom = customOrder(db);   // custom order: after "siblings first" and score, the owner's order decides
  return rows.sort((a, b) => Number(b.sibling) - Number(a.sibling) || b.score - a.score || (custom ? rank.get(a.id)! - rank.get(b.id)! : a.name.localeCompare(b.name)));
}
