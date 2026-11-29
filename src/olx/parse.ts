import { ATTR_KEYS } from './attributes.ts';
// Parses an OLX.PL search results page. OLX server-renders the listing as JSON in
// `window.__PRERENDERED_STATE__`, which carries everything we need (price, photos,
// full description, location, seller type) without opening each offer page.

export interface ParsedOffer {
  id: string;
  url: string;
  title: string;
  description: string;
  price: number | null;
  currency: string | null;
  negotiable: boolean;
  priceLabel: string | null; // e.g. "1 400 zł", "Zamienię", "Za darmo" when no numeric price
  location: string | null;
  sellerType: 'private' | 'business' | null;
  sellerName: string | null;
  photos: string[];
  params: Record<string, string>;
  createdAt: string | null;
  refreshedAt: string | null;
  validTo: string | null;
  promoted: boolean;
  categoryId?: number | null;
  year?: number | null;
  yearSource?: 'attr' | 'title' | 'desc' | null;
  source?: 'olx' | 'vinted';   // which marketplace this came from; omitted (or 'olx') for every OLX offer, 'vinted' for src/vinted/parse.ts
}

export interface ParsedPage {
  offers: ParsedOffer[];
  page: number;
  totalPages: number;
  totalElements: number;
  noListing?: boolean; // OLX served a page without a result list (zero results / unsupported filter)
}

import { parseYear } from './year.ts';

export class ParseError extends Error {}

export function extractState(html: string): any {
  const marker = 'window.__PRERENDERED_STATE__';
  const i = html.indexOf(marker);
  if (i < 0) throw new ParseError('no __PRERENDERED_STATE__ in page');
  const q = html.indexOf('"', i);
  if (q < 0) throw new ParseError('malformed state literal');
  let j = q + 1;
  while (j < html.length && html[j] !== '"') j += html[j] === '\\' ? 2 : 1;
  try {
    return JSON.parse(JSON.parse(html.slice(q, j + 1)));
  } catch (e) {
    throw new ParseError('state JSON invalid: ' + (e as Error).message);
  }
}

export function htmlToText(s: string): string {
  return s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function mapAd(ad: any): ParsedOffer {
  const rp = ad.price?.regularPrice ?? null;
  const loc = ad.location ?? {};
  const params: Record<string, string> = {};
  for (const p of ad.params ?? []) if (p?.name && p.value != null) params[p.name] = String(p.value);
  // OLX's own machine-readable value of the filterable enum attributes (model=discovery, mark=honda ...), kept as "@key" so offers can be checked against attribute filters locally
  for (const p of ad.params ?? []) if (p?.key && p.normalizedValue != null && p.key in ATTR_KEYS && p.type === 'select') params['@' + p.key] = String(p.normalizedValue);
  const sellerType = typeof ad.isBusiness === 'boolean' ? (ad.isBusiness ? 'business' : 'private') : null;
  const description = htmlToText(String(ad.description ?? ''));
  const yr = parseYear({ params, title: String(ad.title ?? ''), description });
  return {
    year: yr.year, yearSource: yr.source, categoryId: Number.isFinite(Number(ad.category?.id)) ? Number(ad.category.id) : null,
    id: String(ad.id),
    url: ad.url,
    title: String(ad.title ?? '').trim(),
    description,
    price: rp && typeof rp.value === 'number' ? rp.value : null,
    currency: rp?.currencyCode ?? null,
    negotiable: !!rp?.negotiable,
    priceLabel: ad.price?.displayValue ?? null,
    location: loc.pathName ?? ([loc.cityName, loc.regionName].filter(Boolean).join(', ') || null),
    sellerType,
    sellerName: ad.user?.name ?? null,
    photos: Array.isArray(ad.photos) ? ad.photos : [],
    params,
    createdAt: ad.createdTime ?? null,
    refreshedAt: ad.lastRefreshTime ?? null,
    validTo: ad.validToTime ?? null,
    promoted: !!(ad.isPromoted || ad.isHighlighted || ad.searchReason === 'promoted'),
  };
}

export function parseListingPage(html: string): ParsedPage {
  const state = extractState(html);
  const l = state?.listing?.listing;
  if ((!l || !Array.isArray(l.ads)) && state?.categories && !state.listing) return { offers: [], page: 0, totalPages: 0, totalElements: 0, noListing: true };
  if (!l || !Array.isArray(l.ads)) throw new ParseError('listing.ads missing in state');
  const seen = new Set<string>();
  const offers: ParsedOffer[] = [];
  for (const ad of l.ads) {
    if (!ad?.id || !ad.url) continue;
    const id = String(ad.id);
    if (seen.has(id)) continue;
    seen.add(id);
    offers.push(mapAd(ad));
  }
  return { offers, page: l.pageNumber ?? 0, totalPages: l.totalPages ?? 1, totalElements: l.totalElements ?? offers.length };
}

/** OLX CDN serves resized variants via `;s=WxH`; list views never need the 864x1152 original. */
export const smallPhotoUrl = (u: string | null | undefined, w = 480, h = 360) => (u ? u.replace(/;s=\d+x\d+/, `;s=${w}x${h}`) : null);
