// Owner-defined order of the tracked items (Dashboard drag & drop). Stored as items.sort_order (0..n-1) plus a kv flag, so every device sees the same order.
//  - no custom order set (flag off): every view keeps its own default (Dashboard: creation order, menus/filters: A–Z, Inbox: most pending first)
//  - custom order set: Dashboard, Inbox grid, jump menu, Archive chips and the Move sheet (after "siblings first") follow it
//  - items created later have sort_order NULL and are appended at the end (by id); deleting/disabling items leaves gaps, which is harmless
//  - concurrent edits: last write wins (the whole list is replaced atomically)
import { tx, type DB } from '../db.ts';
import { bump } from './version.ts';

export class OrderError extends Error { constructor(msg: string, public status = 400) { super(msg); } }
export const MAX_ITEMS = 500;
const FLAG = 'item_order_custom';
export const customOrder = (db: DB): boolean => (db.prepare('SELECT value v FROM kv WHERE key=?').get(FLAG) as any)?.v === '1';
/** SQL ORDER BY expression: custom order first (unlisted items last, by id), otherwise the view's default. `alias` is the items table alias, e.g. 'i.' */
export const orderBy = (db: DB, dflt: string, alias = ''): string => (customOrder(db) ? `COALESCE(${alias}sort_order, 1000000), ${alias}id` : dflt);

/** Replace the order. `ids` = the owner's list top to bottom. Every id must exist and appear once; items not listed (created meanwhile on another device) are appended by id. */
export function setItemOrder(db: DB, ids: unknown): number {
  if (!Array.isArray(ids)) throw new OrderError('ids must be an array');
  if (ids.length > MAX_ITEMS) throw new OrderError('too many ids');
  const list = ids.map((x) => (typeof x === 'number' && Number.isInteger(x) ? x : typeof x === 'string' && /^\d{1,9}$/.test(x) ? Number(x) : NaN));
  if (list.some((x) => !Number.isInteger(x))) throw new OrderError('ids must be integers');
  if (new Set(list).size !== list.length) throw new OrderError('duplicate ids');
  const all = (db.prepare('SELECT id FROM items ORDER BY id').all() as { id: number }[]).map((r) => r.id), known = new Set(all);
  const missing = list.filter((x) => !known.has(x)); if (missing.length) throw new OrderError(`unknown item id ${missing[0]}`, 404);
  const full = [...list, ...all.filter((x) => !list.includes(x))];
  tx(db, () => {
    const up = db.prepare('UPDATE items SET sort_order=? WHERE id=?'); full.forEach((id, i) => up.run(i, id));
    db.prepare('INSERT INTO kv (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(FLAG, '1');
  });
  bump(); return full.length;
}
export function resetItemOrder(db: DB): void {
  tx(db, () => { db.exec('UPDATE items SET sort_order=NULL'); db.prepare('INSERT INTO kv (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(FLAG, '0'); });
  bump();
}
