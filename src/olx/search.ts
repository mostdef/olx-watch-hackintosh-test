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
  year_min?: number | null; // production year range (categories with the OLX year filter only)
  year_max?: number | null;
  year_unknown_ok?: number | boolean | null; // keep offers whose year can't be determined (default yes)
  attr_filters?: AttrFilters | string | null; // OLX enum attributes (model, brand, body, fuel ...): search[filter_enum_<key>][n]=value
  attr_unknown_ok?: number | boolean | null; // 1 = also keep offers whose attribute OLX does not state (scan without the server-side filter, filter locally)
  extra_params?: string | null; // raw query string appended, e.g. "search[filter_enum_xyz][0]=a"
}

import { supportsYear } from './capabilities.ts';
import { attrParams, attrFromParams, attrReason, cleanAttrFilters, type AttrFilters, type AttrValue } from './attributes.ts';
const ORIGIN = 'https://www.olx.pl';

export function slugify(q: string): string {
  return q
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ł/g, 'l')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Build the URL of result page `page` (0-based) for an item's search. Newest first, so a page cap keeps the freshest offers.
 *  `withCondition` additionally emits OLX's state filter (for display / pasting into OLX; not used when scraping). */
export function buildSearchUrl(cfg: SearchConfig, page = 0, opts: { withCondition?: boolean; withYear?: boolean; withAttr?: boolean } = {}): string {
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
  // OLX's year filter excludes offers without the attribute, so the scan only sends it when unknown-year offers are NOT wanted;
  // otherwise the range is applied locally (and `withYear` shows it in the displayed / 'open on OLX' URL)
  const yearCapable = supportsYear(cfg.category_path ?? (cfg.search_url ? new URL(cfg.search_url, ORIGIN).pathname.replace(/^\/+|\/+$/g, '') : ''));
  if (yearCapable && (opts.withYear || cfg.year_unknown_ok === 0 || cfg.year_unknown_ok === false)) {
    if (cfg.year_min != null) sp.set('search[filter_float_year:from]', String(cfg.year_min));
    if (cfg.year_max != null) sp.set('search[filter_float_year:to]', String(cfg.year_max));
  }
  // attribute filters go to OLX unless the owner wants offers without the attribute too (then they are applied locally); `withAttr` shows them in the 'open on OLX' URL
  if (opts.withAttr || !(cfg.attr_unknown_ok === 1 || cfg.attr_unknown_ok === true)) for (const [k, v] of attrParams(typeof cfg.attr_filters === 'string' ? cleanAttrFilters(cfg.attr_filters) : cfg.attr_filters)) sp.set(k, v);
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
  condition: 'new' | 'used' | null; price_min: number | null; price_max: number | null; year_min: number | null; year_max: number | null; attr_filters: AttrFilters | null; extra_params: string | null;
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
    if (['q', 'page', 'search[order]', 'search[dist]', 'search[filter_float_price:from]', 'search[filter_float_price:to]', 'search[filter_enum_state][0]', 'search[filter_float_year:from]', 'search[filter_float_year:to]'].includes(k)) continue;
    if (k.startsWith('utm_') || k === 'reason' || k === 'view') continue;
    if (/^search\[filter_enum_(model|mark|brand|car_body|petrol|transmission|drive)\]\[\d+\]$/.test(k)) continue;   // structured attributes: stored as attr_filters
    extra.set(k, v);
  }
  return {
    query: query.trim(), category_path: path, category_id: id, location: rest.length ? rest[0] : null, radius_km: num('search[dist]'),
    condition: st === 'new' || st === 'used' ? st : null, price_min: num('search[filter_float_price:from]'), price_max: num('search[filter_float_price:to]'), year_min: num('search[filter_float_year:from]'), year_max: num('search[filter_float_year:to]'),
    attr_filters: attrFromParams(sp as any), extra_params: extra.toString() ? decodeURIComponent(extra.toString()) : null,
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

export interface ScopeConfig extends TextFilter { attrs?: AttrFilters | string | null; attr_unknown_ok?: number | boolean | null; attr_values?: Record<string, AttrValue[]>; make?: string; condition?: 'new' | 'used' | null; price_min?: number | null; price_max?: number | null; year_min?: number | null; year_max?: number | null; year_unknown_ok?: number | boolean | null }
const condOf = (v: string | undefined) => (!v ? null : /now/i.test(v) ? 'new' : /u[żz]ywan/i.test(v) ? 'used' : null);

/** Why an offer falls outside an item's scope, or null if it is in scope. Used when scanning, previewing and re-evaluating after edits. */
export function scopeReason(c: ScopeConfig, o: { title: string; description?: string; price: number | null; year?: number | null; params?: Record<string, string> }): string | null {
  return scopeReasonEx(c, o).reason;
}
/** Same, plus where the attribute value came from (attr = OLX's own, title = read from the title) and which attributes were unknown but allowed. */
export function scopeReasonEx(c: ScopeConfig, o: { title: string; description?: string; price: number | null; year?: number | null; params?: Record<string, string> }): { reason: string | null; attr_source: 'attr' | 'title' | null; attr_unknown: string[] } {
  const reason = scopeReason0(c, o); if (reason) return { reason, attr_source: null, attr_unknown: [] };
  const own: Record<string, string> = {}; for (const [k, v] of Object.entries(o.params ?? {})) if (k.startsWith('@')) own[k.slice(1)] = v;
  const a = attrReason(typeof c.attrs === 'string' ? cleanAttrFilters(c.attrs) : c.attrs, c.attr_unknown_ok === 1 || c.attr_unknown_ok === true, { title: o.title, own, values: c.attr_values, make: c.make });
  return { reason: a.reason, attr_source: a.source, attr_unknown: a.unknown };
}
function scopeReason0(c: ScopeConfig, o: { title: string; description?: string; price: number | null; year?: number | null; params?: Record<string, string> }): string | null {
  const hay = norm(o.title + ' ' + (o.description ?? '')), title = norm(o.title);
  for (const g of groups(c.require)) if (!g.some((t) => hay.includes(t))) return `missing “${g[0]}”`;
  for (const g of groups(c.exclude)) { const hit = g.find((t) => title.includes(t)); if (hit) return `excluded “${hit}”`; }
  if (o.price != null && c.price_min != null && o.price < c.price_min) return 'below min price';
  if (o.price != null && c.price_max != null && o.price > c.price_max) return 'above max price';
  if (c.year_min != null || c.year_max != null) {
    if (o.year == null) { if (c.year_unknown_ok === 0 || c.year_unknown_ok === false) return 'year unknown'; }
    else if (c.year_min != null && o.year < c.year_min) return `year ${o.year} < ${c.year_min}`;
    else if (c.year_max != null && o.year > c.year_max) return `year ${o.year} > ${c.year_max}`;
  }
  if (c.condition) { const oc = condOf(o.params?.['Stan']); if (oc && oc !== c.condition) return oc === 'new' ? 'new, not used' : 'used, not new'; }
  return null;
}
