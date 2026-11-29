// Search URL construction for Vinted's public catalog page. Deliberately minimal next to OLX's: Vinted's own
// category/brand/size/condition taxonomy is unrelated to OLX's, so v1 maps only what both sources share for a
// tracked item — the search words and a price range. Text filters (require/exclude terms) and year/condition
// are applied locally by the same olx/search.ts helpers the OLX scraper uses (they only look at title/description/
// price/year/params, nothing OLX-specific), so one item's scope behaves the same regardless of which source found
// the offer.
const ORIGIN = 'https://www.vinted.pl';

export interface VintedSearchConfig {
  query: string;
  price_min?: number | null;
  price_max?: number | null;
}

/** Build the URL of result page `page` (0-based), newest first. */
export function buildVintedSearchUrl(cfg: VintedSearchConfig, page = 0): string {
  const u = new URL(`${ORIGIN}/catalog`);
  u.searchParams.set('search_text', cfg.query);
  u.searchParams.set('order', 'newest_first');
  if (cfg.price_min != null) u.searchParams.set('price_from', String(cfg.price_min));
  if (cfg.price_max != null) u.searchParams.set('price_to', String(cfg.price_max));
  if (page > 0) u.searchParams.set('page', String(page + 1));
  return u.toString();
}
