// Search URL construction + per-item title filters.
// Only public HTML listing paths are used (robots.txt allows them; it disallows `?q=` and /api/ except
// /api/v1/offers/, which in practice answers 403 to non-browser clients).

export interface SearchConfig {
  query: string;
  category_path?: string | null; // e.g. "motoryzacja/motocykle-skutery"
  location?: string | null; // OLX city/region slug, e.g. "krakow", "malopolskie"
  radius_km?: number | null; // only meaningful with a city
  condition?: 'new' | 'used' | null; // applied locally (OLX's state param differs per category and breaks pages where unsupported)
  search_url?: string | null; // legacy full-URL override
  price_min?: number | null;
  price_max?: number | null;
  extra_params?: string | null; // raw query string appended, e.g. "search[filter_enum_xyz][0]=a"
}

const ORIGIN = 'https://www.olx.pl';

export function slugify(q: string): string {
  return q
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ł/g, 'l')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Build the URL of result page `page` (0-based) for an item's search. Newest first, so a page cap keeps the freshest offers.
 *  `withCondition` additionally emits OLX's state filter (for display / pasting into OLX; not used when scraping). */
export function buildSearchUrl(cfg: SearchConfig, page = 0, opts: { withCondition?: boolean } = {}): string {
  let u: URL;
  if (cfg.search_url && cfg.search_url.trim()) {
    u = new URL(cfg.search_url.trim(), ORIGIN);
    if (u.hostname !== 'www.olx.pl' && u.hostname !== 'olx.pl') throw new Error('search_url must be on olx.pl');
  } else {
    const cat = (cfg.category_path ?? '').replace(/^\/+|\/+$/g, '');
    const loc = slugify(cfg.location ?? '');
    const parts = [cat, loc].filter(Boolean);
    if (!parts.length) parts.push('oferty');
    u = new URL(`${ORIGIN}/${parts.join('/')}/q-${slugify(cfg.query)}/`);
    if (loc && cfg.radius_km) u.searchParams.set('search[dist]', String(cfg.radius_km));
  }
  const sp = u.searchParams;
  if (!sp.has('search[order]')) sp.set('search[order]', 'created_at:desc');
  if (cfg.price_min != null) sp.set('search[filter_float_price:from]', String(cfg.price_min));
  if (cfg.price_max != null) sp.set('search[filter_float_price:to]', String(cfg.price_max));
  if (opts.withCondition && cfg.condition) sp.set('search[filter_enum_state][0]', cfg.condition);
  if (cfg.extra_params) {
    for (const [k, v] of new URLSearchParams(cfg.extra_params.replace(/^\?/, ''))) sp.set(k, v);
  }
  if (page > 0) sp.set('page', String(page + 1));
  else sp.delete('page');
  // OLX expects literal brackets; URLSearchParams encodes them (also accepted), keep it readable
  return u.toString().replace(/%5B/gi, '[').replace(/%5D/gi, ']').replace(/%3A/gi, ':');
}

export interface ParsedSearch {
  query: string; category_path: string | null; category_id: number | null; location: string | null; radius_km: number | null;
  condition: 'new' | 'used' | null; price_min: number | null; price_max: number | null; extra_params: string | null;
}

/** Inverse of buildSearchUrl for a pasted OLX search URL. `resolve` maps path segments to a known category prefix. */
export function parseSearchUrl(raw: string, resolve: (segments: string[]) => { path: string | null; id: number | null; rest: string[] }): ParsedSearch {
  let u: URL;
  let r = raw.trim();
  if (/^(www\.)?olx\.pl\//i.test(r)) r = 'https://' + r;
  if (!/^https?:\/\//i.test(r) && !r.startsWith('/')) throw new Error('That does not look like an OLX search URL');
  try { u = new URL(r, ORIGIN); } catch { throw new Error('That does not look like a URL'); }
  if (u.hostname !== 'www.olx.pl' && u.hostname !== 'olx.pl') throw new Error('Only olx.pl search URLs are supported');
  const segs = u.pathname.split('/').filter(Boolean);
  let query = u.searchParams.get('q') ?? '';
  const qi = segs.findIndex((x) => x.startsWith('q-'));
  if (qi >= 0) { query = query || decodeURIComponent(segs[qi].slice(2)).replace(/-/g, ' '); segs.length = qi; }
  if (segs[0] === 'oferty') segs.shift();
  if (segs[0] === 'd') throw new Error('That is an offer page, not a search. Paste a search results URL.');
  const { path, id, rest } = resolve(segs);
  if (!query.trim() && !path && !rest.length) throw new Error('No search found in that URL');
  const sp = u.searchParams;
  const num = (k: string) => { const v = sp.get(k); return v != null && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : null; };
  const st = sp.get('search[filter_enum_state][0]');
  const extra = new URLSearchParams();
  for (const [k, v] of sp) {
    if (['q', 'page', 'search[order]', 'search[dist]', 'search[filter_float_price:from]', 'search[filter_float_price:to]', 'search[filter_enum_state][0]'].includes(k)) continue;
    if (k.startsWith('utm_') || k === 'reason' || k === 'view') continue;
    extra.set(k, v);
  }
  return {
    query: query.trim(), category_path: path, category_id: id, location: rest.length ? rest[0] : null, radius_km: num('search[dist]'),
    condition: st === 'new' || st === 'used' ? st : null, price_min: num('search[filter_float_price:from]'), price_max: num('search[filter_float_price:to]'),
    extra_params: extra.toString() ? decodeURIComponent(extra.toString()) : null,
  };
}

const norm = (s: string) =>
  s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ł/g, 'l').replace(/[^a-z0-9]+/g, '');

/** "a|b, c" => all comma groups must match; within a group any alternative may match. Matching ignores case, spaces, dashes, diacritics. */
function groups(spec: string | null | undefined): string[][] {
  return (spec ?? '').split(',').map((g) => g.split('|').map(norm).filter(Boolean)).filter((g) => g.length);
}

export interface TextFilter {
  require?: string | null;
  exclude?: string | null;
}

export function matchesFilter(f: TextFilter, title: string, description = ''): boolean {
  const hay = norm(title + ' ' + description);
  const titleOnly = norm(title);
  for (const g of groups(f.require)) if (!g.some((t) => hay.includes(t))) return false;
  for (const g of groups(f.exclude)) if (g.some((t) => titleOnly.includes(t))) return false;
  return true;
}

export interface ScopeConfig extends TextFilter { condition?: 'new' | 'used' | null; price_min?: number | null; price_max?: number | null }
const condOf = (v: string | undefined) => (!v ? null : /now/i.test(v) ? 'new' : /u[żz]ywan/i.test(v) ? 'used' : null);

/** Why an offer falls outside an item's scope, or null if it is in scope. Used when scanning, previewing and re-evaluating after edits. */
export function scopeReason(c: ScopeConfig, o: { title: string; description?: string; price: number | null; params?: Record<string, string> }): string | null {
  const hay = norm(o.title + ' ' + (o.description ?? '')), title = norm(o.title);
  for (const g of groups(c.require)) if (!g.some((t) => hay.includes(t))) return `missing “${g[0]}”`;
  for (const g of groups(c.exclude)) { const hit = g.find((t) => title.includes(t)); if (hit) return `excluded “${hit}”`; }
  if (o.price != null && c.price_min != null && o.price < c.price_min) return 'below min price';
  if (o.price != null && c.price_max != null && o.price > c.price_max) return 'above max price';
  if (c.condition) { const oc = condOf(o.params?.['Stan']); if (oc && oc !== c.condition) return oc === 'new' ? 'new, not used' : 'used, not new'; }
  return null;
}
