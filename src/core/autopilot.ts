// Autopilot (per item, OFF by default): offers that CLEARLY match the item's own filters are approved automatically; everything else waits for the owner.
//
// THE rule ("clear" = nothing guessed, nothing missing):
//  - a price is known, in PLN, inside the item's price range, and between half and twice what the offers YOU approved usually cost (needs 5 of them);
//    an item with neither a minimum price nor 5 own approvals approves nothing yet
//  - not a listing with the exact title of one you already rejected
//  - the item's SEARCH WORDS all stand in the title (as whole words, "x" is not "xbox"; or the whole phrase run together: "XR600 R" = "xr600r"),
//    AND every "must contain" group is in the title. (The owner's own filters can be looser than the item: "Xbox|xbox series x" accepts a Series S.)
//  - no exclude term; no wanted/swap/parts/damaged/box-only wording; no accessory/game wording or "X/S" combos unless the item itself is one
//  - year filter: the year is KNOWN, from OLX's own attribute (a title-read year only if "include unknown year" is on)
//  - attribute filters (model, brand, fuel ...): OLX's own value matches (a title-read value only if "include unknown" is on); unknown never passes
//  - condition filter: the offer states the wanted condition
// Never automatic: the opening snapshot, the first scan after a search edit, offers moved in by the owner, anything already decided, anything out of scope.
// Safety rail: at most MAX per item per scan; beyond that autopilot pauses itself (the rest stays pending) until the owner resumes it.
import { nowIso, type DB } from '../db.ts';
import { bump } from './version.ts';
import { hooks } from './hooks.ts';
import { scopeReason } from '../olx/search.ts';
import { cleanAttrFilters, valueFromTitle } from '../olx/attributes.ts';
import { scopeAttrCtx, type AttrScope } from './attrscope.ts';
import { log } from '../log.ts';

export const AUTOPILOT_MAX = () => Math.max(1, Number(process.env.OLX_WATCH_AUTOPILOT_MAX ?? 10) || 10);
/** Words that make a listing ambiguous whatever the filters say (wanted / swap / parts / damaged / packaging only). Matched on normalised title words. */
export const AMBIGUOUS_WORDS = ['kupie', 'szukam', 'poszukuje', 'zamienie', 'zamiana', 'uszkodzon', 'niesprawn', 'zepsut', 'na czesci', 'czesci do', 'atrapa', 'replika', 'samo pudelko', 'pudelko po', 'pusty karton', 'wynajem', 'wypozycz'];
/** Accessory / game / bundle-part words: ambiguous unless the item's own search is about them. Whole words. */
export const ACCESSORY_WORDS = ['gra', 'gry', 'pad', 'pady', 'kontroler', 'etui', 'pokrowiec', 'obudowa', 'zasilacz', 'ladowarka', 'kabel', 'uchwyt', 'stojak', 'sluchawki', 'sluchawka', 'nakladka', 'naklejka', 'skorka', 'instrukcja', 'katalog', 'plakat', 'model 1',
  // spare parts and add-ons seen among the owner's rejects
  'oslona', 'sprezyny', 'sprezyna', 'lozysko', 'lozyska', 'szczeki', 'klocki', 'uszczelka', 'uszczelki', 'uszczelniacze', 'gaznik', 'silnik', 'wydech', 'tlumik', 'lampa', 'zbiornik', 'siedzenie', 'kanapa', 'kierownica', 'kolo', 'kola', 'felga', 'felgi', 'linka', 'filtr', 'sprzeglo', 'rozrusznik', 'zebatka', 'lancuch', 'lusterko', 'blotnik', 'owiewka', 'cylinder', 'tlok', 'walek', 'karta', 'dysk', 'expansion', 'storage', 'pilot', 'kamera', 'wentylator', 'czesc', 'czesci', 'akcesoria'];
export const MEDIAN_MIN_SAMPLE = 5, MEDIAN_LOW = 0.5, MEDIAN_HIGH = 2;

export interface AutoItem {
  name?: string; query?: string | null; require_terms?: string | null; exclude_terms?: string | null; price_min?: number | null; price_max?: number | null;
  condition?: 'new' | 'used' | null; year_min?: number | null; year_max?: number | null; year_unknown_ok?: number | boolean | null;
}
export interface AutoOffer { title: string; description?: string; price: number | null; currency?: string | null; year?: number | null; year_source?: string | null; params?: Record<string, string> }
export interface AutoCtx { attr?: AttrScope; median?: number | null; approvedCount?: number; rejectedTitles?: Set<string> }
export const titleKey = (t: string) => squash(t);
export interface Verdict { ok: boolean; held: string[]; matched: string[] }

const fold = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ł/g, 'l');
const squash = (s: string) => fold(s).replace(/[^a-z0-9]+/g, '');
const spaced = (s: string) => ' ' + fold(s).replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
const groups = (spec: string | null | undefined) => (spec ?? '').split(',').map((g) => g.split('|').map(squash).filter(Boolean)).filter((g) => g.length);

/** Pure decision: does this offer CLEARLY qualify? `held` says why not (all reasons), `matched` says what was checked and passed. */
export function clearlyQualifies(item: AutoItem, o: AutoOffer, ctx: AutoCtx = {}): Verdict {
  const held: string[] = [], matched: string[] = [];
  const title = squash(o.title), words = spaced(o.title);
  const price = o.price;
  if (price == null || !(price > 0)) held.push('no price');
  else if (o.currency && o.currency !== 'PLN') held.push(`price in ${o.currency}`);
  else {
    if (item.price_min != null && price < item.price_min) held.push('below min price');
    else if (item.price_max != null && price > item.price_max) held.push('above max price');
    else if (item.price_min != null || item.price_max != null) matched.push(`price ${price} in range`);
    const enough = !!ctx.median && (ctx.approvedCount ?? 0) >= MEDIAN_MIN_SAMPLE;
    if (enough && (price < ctx.median! * MEDIAN_LOW || price > ctx.median! * MEDIAN_HIGH)) held.push('price far from this item’s usual');
    // without a minimum price of your own AND without enough of your approvals there is no way to tell a part or a scam from the real thing
    if (!enough && item.price_min == null) held.push(`no price reference yet (set a minimum price, or approve ${MEDIAN_MIN_SAMPLE} offers yourself)`);
  }
  if (ctx.rejectedTitles?.has(title)) held.push('you already rejected a listing with this exact title');
  const q = spaced(item.query || item.name || '').trim().split(' ').filter(Boolean), tokens = new Set(words.trim().split(' '));
  if (!q.length) held.push('no search words to check');
  else if (title.includes(q.join('')) || q.every((w) => tokens.has(w))) matched.push('search words in title');
  else held.push(`search word “${q.find((w) => !tokens.has(w))}” not in the title`);
  const req = groups(item.require_terms);
  if (req.length) { const miss = req.find((g) => !g.some((t) => title.includes(t))); if (miss) held.push(`“${miss[0]}” not in the title`); else matched.push('must-contain in title'); }
  const own = new Set(spaced(`${item.query ?? ''} ${item.name ?? ''} ${item.require_terms ?? ''}`).trim().split(' '));
  const acc = ACCESSORY_WORDS.find((w) => !own.has(w) && words.includes(` ${w} `)); if (acc) held.push(`title mentions “${acc}”`);
  if (/\bx\s*\/\s*s\b|\bs\s*\/\s*x\b/i.test(o.title)) held.push('title lists two variants (X/S)');
  const hit = groups(item.exclude_terms).flat().find((t) => title.includes(t)); if (hit) held.push(`excluded “${hit}”`); else if (item.exclude_terms) matched.push('no excluded words');
  const amb = AMBIGUOUS_WORDS.find((w) => words.includes(' ' + w) ); if (amb) held.push(`title says “${amb}”`);
  if (item.year_min != null || item.year_max != null) {
    const unknownOk = !(item.year_unknown_ok === 0 || item.year_unknown_ok === false);
    if (o.year == null) held.push('year unknown');
    else if (!(o.year_source === 'attr' || (o.year_source === 'title' && unknownOk))) held.push(`year only guessed from the ${o.year_source === 'title' ? 'title' : 'description'}`);
    else if (item.year_min != null && o.year < item.year_min) held.push(`year ${o.year} < ${item.year_min}`);
    else if (item.year_max != null && o.year > item.year_max) held.push(`year ${o.year} > ${item.year_max}`);
    else matched.push(`year ${o.year} (${o.year_source})`);
  }
  if (item.condition) {
    const s = o.params?.['Stan']; const c = !s ? null : /now/i.test(s) ? 'new' : /u[żz]ywan/i.test(s) ? 'used' : null;
    if (c !== item.condition) held.push(c ? `condition is ${c}` : 'condition not stated'); else matched.push(`condition ${c}`);
  }
  const f = cleanAttrFilters(ctx.attr?.attrs ?? null);
  for (const [k, want] of Object.entries(f ?? {})) {
    const own = o.params?.['@' + k];
    if (own) { if (want.some((w) => squash(w) === squash(own))) matched.push(`${k}=${own} (OLX)`); else held.push(`${k} is ${own}`); continue; }
    const t = ctx.attr?.attr_unknown_ok && ctx.attr.attr_values?.[k] ? valueFromTitle(o.title, ctx.attr.attr_values[k], ctx.attr.make) : null;
    if (t && want.some((w) => squash(w) === squash(t.value))) matched.push(`${k}=${t.value} (title)`); else held.push(`${k} not stated by OLX`);
  }
  return { ok: held.length === 0, held, matched };
}

export function logAutopilot(db: DB, itemId: number, offerId: string | null, action: string, detail: unknown, at = nowIso()): void {
  db.prepare('INSERT INTO autopilot_log (at, item_id, offer_id, action, detail) VALUES (?,?,?,?,?)').run(at, itemId, offerId, action, JSON.stringify(detail ?? null));
}

/** Context shared by the live rule and the backlog preview: attribute lists and this item's usual price (from offers the OWNER approved, not autopilot). */
function itemContext(db: DB, item: any): AutoCtx {
  const prices = (db.prepare(`SELECT o.price p FROM offer_items oi JOIN offers o ON o.id=oi.offer_id WHERE oi.item_id=? AND oi.status='approved' AND oi.auto=0 AND oi.out_of_scope=0 AND o.price>0 ORDER BY o.price`).all(item.id) as { p: number }[]).map((r) => r.p);
  const median = prices.length ? prices[Math.floor(prices.length / 2)] : null;
  const rejectedTitles = new Set((db.prepare(`SELECT o.title FROM offer_items oi JOIN offers o ON o.id=oi.offer_id WHERE oi.item_id=? AND oi.status='rejected'`).all(item.id) as { title: string }[]).map((r) => titleKey(r.title)));
  return { attr: scopeAttrCtx(item), median, approvedCount: prices.length, rejectedTitles };
}
const offerOf = (db: DB, id: string): AutoOffer & { id: string } => {
  const r = db.prepare('SELECT id,title,description,price,currency,year,year_source,params FROM offers WHERE id=?').get(id) as any;
  return { ...r, params: JSON.parse(r.params || '{}') };
};
const verdictFor = (item: any, ctx: AutoCtx, o: AutoOffer): Verdict => {
  const v = clearlyQualifies(item, o, ctx);
  const sr = scopeReason({ require: item.require_terms, exclude: item.exclude_terms, condition: item.condition, price_min: item.price_min, price_max: item.price_max, year_min: item.year_min, year_max: item.year_max, year_unknown_ok: item.year_unknown_ok, ...ctx.attr }, o as any);
  return sr ? { ok: false, held: [...v.held, sr], matched: v.matched } : v;
};
const pendingLink = (db: DB, itemId: number, offerId: string) => db.prepare(`SELECT 1 FROM offer_items WHERE item_id=? AND offer_id=? AND status='pending' AND out_of_scope=0 AND removed_at IS NULL`).get(itemId, offerId);

function approve(db: DB, itemId: number, offerId: string, at: string): boolean {
  const r = db.prepare(`UPDATE offer_items SET status='approved', decided_at=?, auto=1 WHERE item_id=? AND offer_id=? AND status='pending' AND out_of_scope=0`).run(at, itemId, offerId);
  if (Number(r.changes) === 0) return false;
  bump(); try { hooks.onApproved?.(offerId); } catch { /* archive is best effort */ }
  return true;
}

export interface AutoRun { approved: string[]; held: number; paused: boolean; skipped: string | null }
/** Called after a scan with the ids of offers that are NEW for the item. `baseline` / `afterEdit` = never automatic for that pass. */
export function runAutopilot(db: DB, itemId: number, newIds: string[], opts: { baseline?: boolean; afterEdit?: boolean; at?: string } = {}): AutoRun {
  const item = db.prepare('SELECT * FROM items WHERE id=?').get(itemId) as any;
  const out: AutoRun = { approved: [], held: 0, paused: false, skipped: null };
  if (!item?.autopilot) return out;
  if (item.autopilot_paused_at) { out.skipped = 'paused'; return out; }
  const at = opts.at ?? nowIso();
  if (opts.baseline || opts.afterEdit) { out.skipped = opts.baseline ? 'opening snapshot' : 'first scan after a search edit'; if (newIds.length) logAutopilot(db, itemId, null, 'skipped', { why: out.skipped, offers: newIds.length }, at); return out; }
  const ctx = itemContext(db, item), max = AUTOPILOT_MAX();
  for (const id of newIds) {
    if (!pendingLink(db, itemId, id) || db.prepare('SELECT 1 FROM offer_items WHERE item_id=? AND offer_id=? AND moved_from IS NOT NULL').get(itemId, id)) continue;
    const v = verdictFor(item, ctx, offerOf(db, id));
    if (!v.ok) { out.held++; logAutopilot(db, itemId, id, 'held', { why: v.held }, at); continue; }
    if (out.approved.length >= max) {
      if (!out.paused) {
        out.paused = true;
        const note = `Autopilot paused itself: more than ${max} offers qualified in one scan. The rest are waiting in Pending. Check the filters, then resume.`;
        db.prepare('UPDATE items SET autopilot_paused_at=?, autopilot_note=? WHERE id=?').run(at, note, itemId); bump(); log('warn', 'autopilot paused (flood)', { item: itemId, max });
      }
      out.held++; logAutopilot(db, itemId, id, 'held_flood', { matched: v.matched }, at); continue;
    }
    if (approve(db, itemId, id, at)) { out.approved.push(id); logAutopilot(db, itemId, id, 'approved', { matched: v.matched }, at); }
  }
  return out;
}

/** Pending offers of the item that would qualify right now (the explicit one-time "also approve the backlog" action; nothing happens by itself). */
export function backlogCandidates(db: DB, itemId: number): { id: string; title: string; price: number | null; matched: string[] }[] {
  const item = db.prepare('SELECT * FROM items WHERE id=?').get(itemId) as any; if (!item) return [];
  const ctx = itemContext(db, item);
  const ids = (db.prepare(`SELECT offer_id FROM offer_items WHERE item_id=? AND status='pending' AND out_of_scope=0 AND removed_at IS NULL ORDER BY first_seen DESC`).all(itemId) as { offer_id: string }[]).map((r) => r.offer_id);
  return ids.map((id) => { const o = offerOf(db, id); return { id, title: o.title, price: o.price, v: verdictFor(item, ctx, o) }; }).filter((x) => x.v.ok).map((x) => ({ id: x.id, title: x.title, price: x.price, matched: x.v.matched }));
}
/** Approve the chosen backlog offers (only those that still qualify). */
export function approveBacklog(db: DB, itemId: number, ids: string[], at = nowIso()): string[] {
  const ok = new Map(backlogCandidates(db, itemId).map((c) => [c.id, c])); const done: string[] = [];
  for (const id of ids) { const c = ok.get(String(id)); if (c && approve(db, itemId, c.id, at)) { done.push(c.id); logAutopilot(db, itemId, c.id, 'backlog', { matched: c.matched }, at); } }
  return done;
}
