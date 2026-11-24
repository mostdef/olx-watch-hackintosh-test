// One list of sort options for every list in the app (item tabs, Inbox list view, deck, Archive). The server whitelists the same keys.
export const DEFAULT_SORT = 'new';
export const SORTS = [
  { key: 'new', label: 'Newest first', short: 'Newest ↓', hint: 'first seen by olx·watch' },
  { key: 'old', label: 'Oldest first', short: 'Oldest ↑', hint: 'first seen by olx·watch' },
  { key: 'price_asc', label: 'Price: low to high', short: 'Price ↑', hint: 'offers without a price last' },
  { key: 'price_desc', label: 'Price: high to low', short: 'Price ↓', hint: 'offers without a price last' },
  { key: 'drop', label: 'Biggest price drop', short: 'Drop %', hint: '% since first seen' },
  { key: 'changed', label: 'Latest price change', short: 'Changed', hint: 'most recent price move first' },
  { key: 'discount', label: 'Biggest discount vs median', short: 'vs median', hint: 'cheapest compared with this item’s approved median', itemOnly: true },
  { key: 'year_desc', label: 'Year: newest first', short: 'Year ↓', hint: 'unknown year last', needsYear: true },
  { key: 'year_asc', label: 'Year: oldest first', short: 'Year ↑', hint: 'unknown year last', needsYear: true },
  { key: 'title', label: 'Title A–Z', short: 'A–Z', hint: '' },
];
export const SORT_KEYS = SORTS.map((s) => s.key);
const LEGACY = { cheap: 'price_asc', price: 'price_asc', last: 'price_desc' };
/** Valid sort key for the given context, else the default (never throws; unknown values never reach SQL). */
export function normalizeSort(v, { yearCap = false, itemOnly = true } = {}) {
  const k = LEGACY[v] ?? v; const s = SORTS.find((x) => x.key === k);
  if (!s || (s.needsYear && !yearCap) || (s.itemOnly && !itemOnly)) return DEFAULT_SORT; return s.key;
}
export const sortsFor = (ctx = {}) => SORTS.filter((s) => (!s.needsYear || ctx.yearCap) && (!s.itemOnly || ctx.itemOnly !== false));
export const sortShort = (k) => (SORTS.find((s) => s.key === k) ?? SORTS[0]).short;
/** Persisted per scope (e.g. item id + tab), on this device only. Falls back to memory when storage is unavailable. */
export function sortStore(storage) {
  const mem = new Map(); const key = (scope) => `olxw.sort.${scope}`;
  const st = () => { try { return storage ?? localStorage; } catch { return null; } };
  return {
    get(scope) { try { const v = st()?.getItem(key(scope)); if (v) return v; } catch { /* fall through */ } return mem.get(scope) ?? null; },
    set(scope, v) { mem.set(scope, v); try { st()?.setItem(key(scope), v); } catch { /* memory only */ } },
    reset(scope) { mem.delete(scope); try { st()?.removeItem(key(scope)); } catch { /* ignore */ } },
  };
}

/** Which sort does an item page open with? A stored (owner-chosen) sort always wins; otherwise a visit that started from the item's Dashboard tile defaults to price high to low;
 *  otherwise the usual default. `visitId` = the item id the Dashboard tile marked for this visit (or null). */
export function entrySort(stored, visitId, itemId, dflt = DEFAULT_SORT) { return stored ?? (visitId != null && String(visitId) === String(itemId) ? 'price_desc' : dflt); }
