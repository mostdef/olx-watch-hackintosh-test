// Search URL construction + per-item title filters.
// Only public HTML listing paths are used (robots.txt allows them; it disallows `?q=` and /api/ except
// /api/v1/offers/, which in practice answers 403 to non-browser clients).

export interface SearchConfig {
  query: string;
  category_path?: string | null; // e.g. "motoryzacja/motocykle-skutery"
  search_url?: string | null; // full OLX search URL override
  price_min?: number | null;
  price_max?: number | null;
  extra_params?: string | null; // raw query string appended, e.g. "search[filter_enum_state][0]=used"
}

const ORIGIN = 'https://www.olx.pl';

export function slugify(q: string): string {
  return q
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ł/g, 'l')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Build the URL of result page `page` (0-based) for an item's search. Newest first, so a page cap keeps the freshest offers. */
export function buildSearchUrl(cfg: SearchConfig, page = 0): string {
  let u: URL;
  if (cfg.search_url && cfg.search_url.trim()) {
    u = new URL(cfg.search_url.trim(), ORIGIN);
    if (u.hostname !== 'www.olx.pl' && u.hostname !== 'olx.pl') throw new Error('search_url must be on olx.pl');
  } else {
    const cat = (cfg.category_path ?? '').replace(/^\/+|\/+$/g, '') || 'oferty';
    u = new URL(`${ORIGIN}/${cat}/q-${slugify(cfg.query)}/`);
  }
  const sp = u.searchParams;
  if (!sp.has('search[order]')) sp.set('search[order]', 'created_at:desc');
  if (cfg.price_min != null) sp.set('search[filter_float_price:from]', String(cfg.price_min));
  if (cfg.price_max != null) sp.set('search[filter_float_price:to]', String(cfg.price_max));
  if (cfg.extra_params) {
    for (const [k, v] of new URLSearchParams(cfg.extra_params.replace(/^\?/, ''))) sp.set(k, v);
  }
  if (page > 0) sp.set('page', String(page + 1));
  else sp.delete('page');
  // OLX expects literal brackets; URLSearchParams encodes them (also accepted), keep it readable
  return u.toString().replace(/%5B/gi, '[').replace(/%5D/gi, ']').replace(/%3A/gi, ':');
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
