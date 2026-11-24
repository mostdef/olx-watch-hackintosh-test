// Structured attributes OLX exposes per category (verified on live pages, Nov 2026):
//  - the MAKE of a car is a sub-category (motoryzacja/samochody/landrover): it is chosen with the category picker, not here
//  - everything else is a server-side enum filter: `search[filter_enum_<key>][<n>]=<value>` (model, mark = motorcycle make, brand, car_body, petrol, transmission, drive)
//  - the list of values is CATEGORY-SPECIFIC and only present in the page of that category (state.listing.filters.data[...].options[].categories contains its id)
//  - an ad carries its own value as params[{key, normalizedValue}] (e.g. model=discovery), so stored offers can be checked locally
//  - OLX has NO "generation" attribute for cars (only Rok produkcji); generations are a local preset = year range (see generations.ts)
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { DATA_DIR } from '../db.ts';
import { extractState } from './parse.ts';
import type { OlxClient } from './client.ts';

/** Whitelisted enum attributes (key = OLX param key = filter_enum_<key>) with a label and a UI order. */
export const ATTR_KEYS: Record<string, { label: string; order: number }> = {
  mark: { label: 'Brand', order: 1 }, brand: { label: 'Brand', order: 1 }, model: { label: 'Model', order: 2 },
  car_body: { label: 'Body type', order: 3 }, petrol: { label: 'Fuel', order: 4 }, transmission: { label: 'Gearbox', order: 5 }, drive: { label: 'Drive', order: 6 },
};
export interface AttrValue { label: string; value: string }
export interface AttrDef { key: string; label: string; olx_label: string; values: AttrValue[] }
export type AttrFilters = Record<string, string[]>;

const KEY_RE = /^[a-z_]{2,30}$/, VAL_RE = /^[\p{L}\p{N}_:. +-]{1,60}$/u;
/** Validate a user/DB supplied filter object: whitelisted keys, slug-like values, bounded size. Returns the cleaned object or null when empty. */
export function cleanAttrFilters(raw: unknown): AttrFilters | null {
  let o: any = raw; if (typeof raw === 'string') { try { o = JSON.parse(raw); } catch { return null; } }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const out: AttrFilters = {};
  for (const [k, v] of Object.entries(o)) {
    if (!KEY_RE.test(k) || !(k in ATTR_KEYS) || !Array.isArray(v)) continue;
    const vals = [...new Set(v.filter((x): x is string => typeof x === 'string' && VAL_RE.test(x)))].slice(0, 12); if (vals.length) out[k] = vals;
  }
  return Object.keys(out).length ? out : null;
}
/** `search[filter_enum_model][0]=discovery&...` parameters for the filters (stable order). */
export function attrParams(f: AttrFilters | null | undefined): [string, string][] {
  const c = cleanAttrFilters(f); if (!c) return [];
  return Object.keys(c).sort().flatMap((k) => c[k].map((v, i) => [`search[filter_enum_${k}][${i}]`, v] as [string, string]));
}
/** Inverse: pull attribute filters out of a pasted URL's query. */
export function attrFromParams(entries: Iterable<[string, string]>): AttrFilters | null {
  const o: AttrFilters = {};
  for (const [k, v] of entries) { const m = /^search\[filter_enum_([a-z_]+)\]\[\d+\]$/.exec(k); if (m && m[1] in ATTR_KEYS) (o[m[1]] ??= []).push(v); }
  return cleanAttrFilters(o);
}

/** Attribute definitions that apply to `categoryId`, from a listing page's prerendered state. */
export function attributesFromState(state: any, categoryId: number): AttrDef[] {
  const data = state?.listing?.filters?.data; if (!data || typeof data !== 'object') return [];
  const out: AttrDef[] = [];
  for (const [name, variants] of Object.entries<any>(data)) {
    const m = /^filter_enum_([a-z_]+)$/.exec(name); if (!m || !(m[1] in ATTR_KEYS) || !Array.isArray(variants)) continue;
    const v = variants.find((x) => x?.type === 'select' && Array.isArray(x.values) && x.values.length && (x.options ?? []).some((o: any) => (o.categories ?? []).includes(categoryId) && !o.fakeCategory))
      ?? variants.find((x) => x?.type === 'select' && x.values?.length && (x.options ?? []).some((o: any) => (o.categories ?? []).includes(categoryId)));
    if (!v) continue;
    out.push({ key: m[1], label: ATTR_KEYS[m[1]].label, olx_label: String(v.label ?? ATTR_KEYS[m[1]].label), values: v.values.filter((x: any) => x && x.value != null && x.label != null).map((x: any) => ({ label: String(x.label), value: String(x.value) })) });
  }
  // brand/mark are the same thing for different categories: keep one
  return out.sort((a, b) => ATTR_KEYS[a.key].order - ATTR_KEYS[b.key].order || a.key.localeCompare(b.key));
}

const TTL_MS = 14 * 864e5, DIR = () => `${DATA_DIR}/attrs`;
export interface CategoryAttrs { source: 'olx' | 'cache' | 'none'; fetched_at: string | null; attrs: AttrDef[] }
const memo = new Map<number, CategoryAttrs>();
/** Cached like the category tree: fresh file > one polite fetch of the category page > stale file > nothing (the wizard then simply shows no attribute selects). */
export async function loadAttributes(client: OlxClient | undefined, cat: { id: number; path: string }, force = false): Promise<CategoryAttrs> {
  const m = memo.get(cat.id); if (m && !force && Date.now() - Date.parse(m.fetched_at ?? '0') < TTL_MS) return m;
  const file = `${DIR()}/${cat.id}.json`; let cached: CategoryAttrs | null = null;
  if (existsSync(file)) { try { cached = { ...JSON.parse(readFileSync(file, 'utf8')), source: 'cache' }; if (!force && Date.now() - statSync(file).mtimeMs < TTL_MS) { memo.set(cat.id, cached!); return cached!; } } catch { cached = null; } }
  if (client) {
    try {
      const { html } = await client.getHtml(`https://www.olx.pl/${cat.path.replace(/^\/+|\/+$/g, '')}/`);
      const attrs = attributesFromState(extractState(html), cat.id);
      const out: CategoryAttrs = { source: 'olx', fetched_at: new Date().toISOString(), attrs };
      mkdirSync(DIR(), { recursive: true }); writeFileSync(file, JSON.stringify(out)); memo.set(cat.id, out); return out;
    } catch { /* stale cache or nothing */ }
  }
  return cached ?? { source: 'none', fetched_at: null, attrs: [] };
}

/** Synchronous read of what is cached (memory or file), for scope evaluation inside scans/previews. */
export function attributesCachedSync(categoryId: number | null | undefined): AttrDef[] {
  if (!categoryId) return []; const m = memo.get(categoryId); if (m) return m.attrs;
  try { const f = `${DIR()}/${categoryId}.json`; if (existsSync(f)) return (JSON.parse(readFileSync(f, 'utf8')) as CategoryAttrs).attrs ?? []; } catch { /* none */ }
  return [];
}

/* ---------- local matching (fallback when the server-side filter is not used, and to verify what was scanned) ---------- */
const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ł/g, 'l').replace(/[^a-z0-9]+/g, ' ').trim();
export type AttrSource = 'attr' | 'title';
/** Which value of an attribute does a free text (title) name? Longest label wins ("Discovery Sport" beats "Discovery"); bare numbers / 1-2 letter labels
 *  ("75", "GT") only count right after the make name, so "75 000 km" or "GT" in prose never match. `make` = the category name, e.g. "Land Rover". */
export function valueFromTitle(title: string, values: AttrValue[], make = ''): AttrValue | null {
  const t = ' ' + norm(title) + ' ', mk = norm(make); let best: { v: AttrValue; len: number } | null = null;
  for (const v of values) {
    if (/^pozosta|^inn[ae]\b|^other/i.test(v.label.normalize('NFD').replace(/[̀-ͯ]/g, ''))) continue;
    const l = norm(v.label); if (!l) continue;
    const short = /^\d+$/.test(l) || l.length <= 2;
    const hit = short ? (!!mk && [mk, mk.split(' ')[0], mk.split(' ').pop()].some((m) => t.includes(` ${m} ${l} `))) : t.includes(` ${l} `);
    if (hit && (!best || l.length > best.len)) best = { v, len: l.length };
  }
  return best?.v ?? null;
}
/** Why an offer does not satisfy the item's attribute filters, or null. `own` = values OLX gave the offer (params @key), `values` = the category's value lists for title fallback. */
export function attrReason(f: AttrFilters | null | undefined, unknownOk: boolean, o: { title: string; own?: Record<string, string | undefined>; values?: Record<string, AttrValue[]>; make?: string }): { reason: string | null; source: AttrSource | null; unknown: string[] } {
  const c = cleanAttrFilters(f); if (!c) return { reason: null, source: null, unknown: [] };
  let source: AttrSource | null = null; const unknown: string[] = [];
  for (const [k, want] of Object.entries(c)) {
    const own = o.own?.[k]; let got: string | null = own ? norm(own) : null, src: AttrSource | null = own ? 'attr' : null; let label = own ?? '';
    if (!got && o.values?.[k]) { const t = valueFromTitle(o.title, o.values[k], o.make); if (t) { got = norm(t.value); label = t.label; src = 'title'; } }
    if (!got) { if (unknownOk) { unknown.push(k); continue; } return { reason: `${ATTR_KEYS[k].label.toLowerCase()} unknown`, source: null, unknown: [k] }; }
    if (!want.some((w) => norm(w) === got)) return { reason: `${ATTR_KEYS[k].label.toLowerCase()} ${label || got}`, source: src, unknown };
    source = src === 'attr' || !source ? src : source;
  }
  return { reason: null, source, unknown };
}
