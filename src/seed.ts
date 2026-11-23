import type { DB } from './db.ts';
import { nowIso } from './db.ts';

const MOTO = 'motoryzacja/motocykle-skutery';
const MOTO_PARTS = 'silnik|czesci|czesc|owiewk|szyba|oslona|kufer|stelaz|gmol|lampa|reflektor|amortyzator|tarcza|klocki|filtr|opona|uszczelk|naprawczy|kierownica|wydech|tlumik|naklejk|plastik|felga|kask|akumulator|gaznik|lusterk|wahacz|sakwy';
// Luxury watch: many fakes/scams. Verify authenticity before buying!
const ROLEX_JUNK = 'pasek|bransolet|koperta|etui|czesci|szkielko|koronka|tarcza|replika|replica|kopia|imitacja|fake|podrobka|clone|klon|aaa|swissmade|inspired|stylizowany|zamiennik|wzor';

export const SEED_ITEMS = [
  { name: 'Honda XR600R', query: 'honda xr600r', category_path: null, require_terms: 'xr600', exclude_terms: null },
  // Bikes only (category = Motocykle i Skutery) so parts/accessories stay out; title exclusions are a second net.
  { name: 'Honda NX650 Dominator', query: 'honda nx650', category_path: MOTO, require_terms: 'nx650|dominator', exclude_terms: MOTO_PARTS },
  { name: 'Honda NX500', query: 'honda nx500', category_path: MOTO, require_terms: 'nx500', exclude_terms: MOTO_PARTS },
  { name: 'Line 6 Helix LT', query: 'line 6 helix lt', category_path: null, require_terms: 'helix', exclude_terms: null },
  { name: 'Line 6 Helix Floor', query: 'line 6 helix floor', category_path: null, require_terms: 'helix', exclude_terms: 'helixlt|helixrack|helixstomp|helixnative|hxstomp' },
  { name: 'Xbox Series X', query: 'xbox series x', category_path: null, require_terms: 'seriesx|seriesxs|xboxx', exclude_terms: null },
  { name: "Fender Princeton Reverb '65", query: 'fender princeton reverb 65', category_path: null, require_terms: 'princeton', exclude_terms: null },
  { name: "Fender Princeton Reverb '68", query: 'fender princeton reverb 68', category_path: null, require_terms: 'princeton', exclude_terms: null },
  { name: 'Rolex Explorer II', query: 'rolex explorer ii', category_path: null, require_terms: 'rolex, explorerii|explorer2|16570|16550|226570|216570', exclude_terms: ROLEX_JUNK, price_min: 10000 },
] as const;

export function seedItems(db: DB): number {
  let n = 0;
  // retired seed entry (replaced by NX650 + NX500): drop it only if the owner never acted on its offers
  const legacy = db.prepare("SELECT id FROM items WHERE name='Honda Dominator NSX'").get() as { id: number } | undefined;
  if (legacy && !db.prepare("SELECT 1 FROM offer_items WHERE item_id=? AND status!='pending'").get(legacy.id))
    db.prepare('DELETE FROM items WHERE id=?').run(legacy.id);
  const has = db.prepare('SELECT 1 FROM items WHERE name=?');
  const ins = db.prepare('INSERT INTO items (name,query,category_path,require_terms,exclude_terms,price_min,created_at) VALUES (?,?,?,?,?,?,?)');
  for (const s of SEED_ITEMS) {
    if (has.get(s.name)) continue;
    ins.run(s.name, s.query, s.category_path, s.require_terms, s.exclude_terms, 'price_min' in s ? s.price_min : null, nowIso());
    n++;
  }
  return n;
}
