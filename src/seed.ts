import type { DB } from './db.ts';
import { nowIso } from './db.ts';

export const SEED_ITEMS = [
  { name: 'Honda XR600R', query: 'honda xr600r', category_path: null, require_terms: 'xr600', exclude_terms: null },
  // The owner wrote "Dominator NSX"; Honda's Dominator is the NX650 (there is no "NSX" Dominator), so search broadly.
  { name: 'Honda Dominator NSX', query: 'honda dominator', category_path: null, require_terms: 'dominator', exclude_terms: null },
  { name: 'Line 6 Helix LT', query: 'line 6 helix lt', category_path: null, require_terms: 'helix', exclude_terms: null },
  { name: 'Line 6 Helix Floor', query: 'line 6 helix floor', category_path: null, require_terms: 'helix', exclude_terms: 'helixlt|helixrack|helixstomp|helixnative|hxstomp' },
  { name: 'Xbox Series X', query: 'xbox series x', category_path: null, require_terms: 'seriesx|seriesxs|xboxx', exclude_terms: null },
  { name: "Fender Princeton Reverb '65", query: 'fender princeton reverb 65', category_path: null, require_terms: 'princeton', exclude_terms: null },
  { name: "Fender Princeton Reverb '68", query: 'fender princeton reverb 68', category_path: null, require_terms: 'princeton', exclude_terms: null },
] as const;

export function seedItems(db: DB): number {
  let n = 0;
  const has = db.prepare('SELECT 1 FROM items WHERE name=?');
  const ins = db.prepare('INSERT INTO items (name,query,category_path,require_terms,exclude_terms,created_at) VALUES (?,?,?,?,?,?)');
  for (const s of SEED_ITEMS) {
    if (has.get(s.name)) continue;
    ins.run(s.name, s.query, s.category_path, s.require_terms, s.exclude_terms, nowIso());
    n++;
  }
  return n;
}
