// Parses a Vinted.pl catalog (search results) page.
//
// Vinted's frontend is a Next.js (App Router) app: the listing data is not one clean JSON blob like OLX's
// `window.__PRERENDERED_STATE__`, it is streamed to the client as a sequence of
//   self.__next_f.push([1,"<chunk>"])
// calls (React Server Components "flight" data). Each <chunk> is itself a plain JS string literal (standard
// JSON-string escaping), and — verified against a live capture — the chunks concatenate back into text that
// contains an ordinary, singly-escaped JSON object at a stable key path: `"items":{"items":[ ... ]}`. We don't
// implement the full (undocumented, React-internal) flight protocol: we just unescape each chunk's string
// literal with `JSON.parse('"' + chunk + '"')` (safe: that is exactly what the chunk already is syntactically),
// concatenate them in document order, then locate and JSON.parse that one array by hand (bracket/string-aware,
// so a title containing "[" or "]" can't desync it). If Vinted ever changes this layout, parsing fails loudly
// with a ParseError (same contract as OLX's parser) instead of silently returning wrong data.
import type { ParsedOffer } from '../olx/parse.ts';
import { ParseError } from '../olx/parse.ts';
import { parseYear } from '../olx/year.ts';

const ORIGIN = 'https://www.vinted.pl';

/** Concatenate every `self.__next_f.push([n,"..."])` string payload, in document order, each properly unescaped. */
export function extractFlightText(html: string): string {
  const re = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;
  let out = '';
  let m: RegExpExecArray | null;
  let found = false;
  while ((m = re.exec(html))) {
    found = true;
    try { out += JSON.parse(m[1]); } catch { /* a malformed chunk just contributes nothing; the marker search below still catches a real layout change */ }
  }
  if (!found) throw new ParseError('no self.__next_f.push(...) flight data in page');
  return out;
}

/** Extract the balanced `[...]` or `{...}` JSON value starting at `s[start]`, string/escape-aware so brackets
 *  inside string values never desync the bracket count. `s` must be ordinary (singly-escaped) JSON text. */
export function extractJsonValue(s: string, start: number): string {
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') { depth--; if (depth === 0) return s.slice(start, i + 1); }
  }
  throw new ParseError('unterminated JSON value in flight data');
}

interface RawItem {
  id: number;
  productItem: {
    id: number; title: string; url: string; favouriteCount?: number;
    price?: { amount: string; currencyCode: string } | null;
    isPromoted?: boolean;
    user?: { id?: number; isBusiness?: boolean } | null;
    thumbnailUrl?: string | null;
    photos?: { url: string }[];
    itemBox?: { firstLine?: string; secondLine?: string; accessibilityLabel?: string };
  };
}

/** `accessibilityLabel` is a controlled Polish-locale string: "<title>, Marka: <brand>[, Model: <model>], Stan: <condition>, <price> zł[, <total> zł]". */
const LABEL_RE = /Marka:\s*([^,]+?)(?:,\s*Model:\s*([^,]+?))?,\s*Stan:\s*([^,]+?),/;

export function mapItem(raw: RawItem): ParsedOffer {
  const p = raw.productItem;
  const label = p.itemBox?.accessibilityLabel ?? '';
  const lm = LABEL_RE.exec(label);
  const brand = lm?.[1]?.trim() || null, model = lm?.[2]?.trim() || null, condition = lm?.[3]?.trim() || null;
  const params: Record<string, string> = {};
  if (condition) params['Stan'] = condition;      // same key OLX's own condition detection (src/olx/search.ts condOf) reads
  if (brand) params['Marka'] = brand;
  if (model) params['Model'] = model;
  const description = [brand && model ? `Marka: ${brand}, Model: ${model}` : brand ? `Marka: ${brand}` : null, condition ? `Stan: ${condition}` : null].filter(Boolean).join('. ');
  const photos = (p.photos?.length ? p.photos.map((x) => x.url) : p.thumbnailUrl ? [p.thumbnailUrl] : []).filter(Boolean);
  const title = p.title ?? '';
  const yr = parseYear({ params, title, description });
  const amount = p.price?.amount != null ? Number(p.price.amount) : null;
  return {
    id: `vinted-${p.id}`,
    url: `${ORIGIN}${p.url}`,
    title,
    description,
    price: Number.isFinite(amount) ? amount : null,
    currency: p.price?.currencyCode ?? null,
    negotiable: false,
    priceLabel: null,
    location: null,
    sellerType: p.user?.isBusiness ? 'business' : p.user ? 'private' : null,
    sellerName: null,
    photos,
    params,
    createdAt: null,
    refreshedAt: null,
    validTo: null,
    promoted: !!p.isPromoted,
    categoryId: null,
    year: yr.year,
    yearSource: yr.source,
    source: 'vinted',
  };
}

/** Does the page's pagination nav have a next page? (Vinted shows a vague "500+ wyników" count, no exact total,
 *  so completeness is tracked via this flag rather than an exact page count like OLX's.) */
export function hasNextPage(html: string): boolean {
  const m = /data-testid="catalog-pagination--next-page"[^>]*aria-disabled="(true|false)"/.exec(html);
  return !!m && m[1] === 'false';
}

export interface VintedParsedPage { offers: ParsedOffer[]; hasNext: boolean }

export function parseListingPage(html: string): VintedParsedPage {
  const flight = extractFlightText(html);
  const marker = '"items":{"items":[';
  const i = flight.indexOf(marker);
  if (i < 0) throw new ParseError('listing items array missing in flight data');  // zero results still has this key, with an empty array
  const arrStart = i + marker.length - 1; // position of the opening '['
  let raw: RawItem[];
  try { raw = JSON.parse(extractJsonValue(flight, arrStart)); } catch (e) { throw new ParseError('items JSON invalid: ' + (e as Error).message); }
  const seen = new Set<string>();
  const offers: ParsedOffer[] = [];
  for (const r of raw) {
    if (!r?.productItem?.id || !r.productItem.url) continue;
    const id = String(r.productItem.id);
    if (seen.has(id)) continue;
    seen.add(id);
    offers.push(mapItem(r));
  }
  return { offers, hasNext: hasNextPage(html) };
}
