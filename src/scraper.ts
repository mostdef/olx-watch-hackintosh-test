import { log } from './log.ts';
import { runAutopilot } from './core/autopilot.ts';
import { scopeAttrCtx } from './core/attrscope.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { DB, PHOTO_DIR, nowIso } from './db.ts';
import { ensureThumb, isImageBuffer } from './photos.ts';
import { OlxClient, BlockedError } from './olx/client.ts';
import { parseListingPage, ParseError, type ParsedOffer } from './olx/parse.ts';
import { buildSearchUrl, scopeReason } from './olx/search.ts';
import { ingestObservation } from './core/ingest.ts';
import { bump } from './core/version.ts';
import { emit, holdScan, recordResult } from './core/scanlog.ts';
import { shuffled } from './core/schedule.ts';

export interface ItemRow {
  id: number; name: string; query: string; category_path: string | null; search_url: string | null;
  price_min: number | null; price_max: number | null; extra_params: string | null; attr_filters?: string | null; attr_unknown_ok?: number | null; generation?: string | null;
  location: string | null; radius_km: number | null; year_min: number | null; year_max: number | null; year_unknown_ok: number; condition: 'new' | 'used' | null; category_id: number | null; scope_changed_at: string | null;
  require_terms: string | null; exclude_terms: string | null; max_pages: number; enabled: number;
}

export interface RunSummary { itemId: number; status: 'ok' | 'partial' | 'blocked' | 'error'; pages: number; found: number; newOffers: number; priceChanges: number; removed: number; message: string | null }

/** Hooks so other modules (mail) can react to a finished scan without the scraper knowing about them. */
export const scanHooks: { afterScan?: (itemId: number, summary: RunSummary) => void | Promise<unknown> } = {};

const yieldLoop = () => new Promise<void>((r) => setImmediate(r)); // let pending requests run between heavy synchronous steps
const running = new Set<number>();
export const isRunning = (id: number) => running.has(id);
export const runningItems = () => [...running];

export async function scrapeItem(db: DB, client: OlxClient, itemId: number, opts: { photos?: boolean } = {}): Promise<RunSummary> {
  const item = db.prepare('SELECT * FROM items WHERE id=?').get(itemId) as ItemRow | undefined;
  if (!item) throw new Error('no such item');
  if (running.has(itemId)) throw new Error('already running');
  running.add(itemId);
  const release = holdScan(), name = item.name;
  emit('item', `${name} — scanning…`, 'info', itemId);
  // for the progress lines only: "new" as the final count means it, i.e. passes the item's filters, not linked to the item, not moved away from it
  const known = db.prepare('SELECT 1 FROM offer_items WHERE item_id=? AND offer_id=? UNION ALL SELECT 1 FROM offer_blocks WHERE item_id=? AND offer_id=?');
  const passes = (o: ParsedOffer) => !scopeReason({ require: item.require_terms, exclude: item.exclude_terms, condition: item.condition, price_min: item.price_min, price_max: item.price_max, year_min: item.year_min, year_max: item.year_max, year_unknown_ok: item.year_unknown_ok, ...scopeAttrCtx(item) }, o);
  const startedAt = nowIso();
  const runId = Number(db.prepare('INSERT INTO scrape_runs (item_id, started_at) VALUES (?,?)').run(itemId, startedAt).lastInsertRowid);
  const sum: RunSummary = { itemId, status: 'ok', pages: 0, found: 0, newOffers: 0, priceChanges: 0, removed: 0, message: null };
  try {
    const collected = new Map<string, ParsedOffer>();
    let complete = true;
    let totalPages = 1;
    try {
      for (let p = 0; p < Math.min(item.max_pages, totalPages || 1); p++) {
        const url = buildSearchUrl(item, p);
        const { html, cached } = await client.getHtml(url);
        await yieldLoop();
        const page = parseListingPage(html);
        await yieldLoop();
        if (page.noListing) throw new ParseError('OLX returned no result list for this search (unsupported filter, wrong category/location?) — nothing was changed');
        sum.pages++;
        totalPages = page.totalPages;
        for (const o of page.offers) collected.set(o.id, o);
        // running counts: everything OLX returned so far, what of it passes the item's filters, and how much of that is new
        const match = [...collected.values()].filter(passes), fresh = match.filter((o) => !known.get(itemId, o.id, itemId, o.id)).length;
        emit('page', `${name} — page ${sum.pages}/${Math.max(1, Math.min(item.max_pages, totalPages || 1))}${cached ? ' (cached)' : ''} — ${collected.size} found, ${match.length} match your filters, ${fresh} new`, 'info', itemId);
        if (!page.offers.length) break;
      }
      if (totalPages > item.max_pages) {
        complete = false; // result set larger than our page cap: cannot tell removed from "beyond page cap"
        sum.message = `Fetched ${item.max_pages} of ${totalPages} result pages (max_pages cap) — removal detection skipped. Tighten the search or raise max pages.`;
        sum.status = 'partial';
      }
    } catch (e) {
      if (!sum.pages) throw e;
      complete = false;
      sum.status = e instanceof BlockedError ? 'blocked' : 'partial';
      sum.message = `Stopped after ${sum.pages} page(s): ${(e as Error).message}`;
      emit('note', `${name} — page ${sum.pages + 1} failed: ${(e as Error).message}`, 'error', itemId);
    }
    const offers = [...collected.values()].filter(passes);
    sum.found = offers.length;
    const at = startedAt; // one timestamp per pass so removal detection is exact
    await yieldLoop();
    const r = ingestObservation(db, itemId, offers, at, complete);
    // autopilot looks only at offers that are new for the item; never at the opening snapshot or the first scan after a search edit
    try { const prev = item as any; runAutopilot(db, itemId, r.newOffers, { at, baseline: !prev.baseline_at, afterEdit: !!prev.scope_changed_at && (!prev.last_run_at || prev.scope_changed_at > prev.last_run_at) }); } catch (e) { log('error', 'autopilot failed', { item: itemId, error: String(e) }); }
    await yieldLoop();
    sum.newOffers = r.newOffers.length;
    sum.priceChanges = r.priceChanges.length;
    sum.removed = r.removed.length;
    db.prepare('UPDATE items SET last_run_at=? WHERE id=?').run(startedAt, itemId);
    if (opts.photos !== false) enqueuePhotos(db, client, r.newGlobal); // background: baseline lands first, photos follow
  } catch (e) {
    sum.status = e instanceof BlockedError ? 'blocked' : 'error';
    sum.message = e instanceof ParseError ? `OLX page layout changed? ${e.message}` : (e as Error).message;
  } finally {
    running.delete(itemId);
    db.prepare('UPDATE scrape_runs SET finished_at=?, status=?, pages=?, found=?, new_offers=?, price_changes=?, removed=?, message=? WHERE id=?')
      .run(nowIso(), sum.status, sum.pages, sum.found, sum.newOffers, sum.priceChanges, sum.removed, sum.message, runId);
    const counts = `${sum.found} offer${sum.found === 1 ? '' : 's'}, ${sum.newOffers} new, ${sum.priceChanges} price change${sum.priceChanges === 1 ? '' : 's'}${sum.removed ? `, ${sum.removed} gone` : ''}`;
    const failed = sum.status === 'error' || sum.status === 'blocked';
    emit('item_done', failed ? `${name} — FAILED (${sum.status}): ${sum.message}` : `${name} — done (${sum.status}) — ${counts}${sum.message ? ` — ${sum.message}` : ''}`, failed ? 'error' : sum.status === 'partial' ? 'warn' : 'ok', itemId);
    recordResult({ itemId, status: sum.status, found: sum.found, newOffers: sum.newOffers, priceChanges: sum.priceChanges });
    release();
  }
  if (sum.status === 'ok' || sum.status === 'partial') {
    try { await scanHooks.afterScan?.(itemId, sum); } catch { /* alerts must never break a scan */ }
  }
  return sum;
}

const MAX_PHOTOS = 12;

export async function downloadPhotos(db: DB, client: OlxClient, offerIds: string[]) {
  const get = db.prepare('SELECT photos_remote FROM offers WHERE id=?');
  const set = db.prepare('UPDATE offers SET photos_local=? WHERE id=?');
  for (const id of offerIds) {
    const remote: string[] = JSON.parse((get.get(id) as any).photos_remote).slice(0, MAX_PHOTOS);
    const local: string[] = [];
    mkdirSync(`${PHOTO_DIR}/${id}`, { recursive: true });
    for (let i = 0; i < remote.length; i++) {
      try {
        const { data, type } = await client.getBinary(remote[i]);
        if (!type.startsWith('image/') || !isImageBuffer(data)) continue; // never store an error page as a photo
        const ext = type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : 'jpg';
        writeFileSync(`${PHOTO_DIR}/${id}/${i}.${ext}`, data);
        local.push(`${id}/${i}.${ext}`);
        await ensureThumb(`${id}/${i}.${ext}`);
      } catch (e) {
        if (e instanceof BlockedError) { set.run(JSON.stringify(local), id); throw e; }
      }
    }
    set.run(JSON.stringify(local), id);
  }
}

// --- background photo queue: one worker, never blocks a scan ---
const queue: string[] = [];
let worker: Promise<void> | null = null;
export const photoQueueSize = () => queue.length;

export function enqueuePhotos(db: DB, client: OlxClient, ids: string[]) {
  for (const id of ids) if (!queue.includes(id)) queue.push(id);
  if (!worker && queue.length) {
    worker = (async () => {
      try {
        while (queue.length) {
          const id = queue.shift()!;
          try { await downloadPhotos(db, client, [id]); }
          catch (e) { if (e instanceof BlockedError) { queue.length = 0; break; } }
        }
      } finally { worker = null; }
    })();
  }
  return worker;
}
export const photosIdle = async () => { while (worker) await worker; };

/** Queue photo downloads for offers that still lack them (e.g. after a restart). */
export function backfillPhotos(db: DB, client: OlxClient, limit = 5000) {
  const rows = db.prepare(`SELECT id FROM offers WHERE photos_local='[]' AND photos_remote!='[]' ORDER BY first_seen DESC LIMIT ?`).all(limit) as { id: string }[];
  return enqueuePhotos(db, client, rows.map((r) => r.id));
}

export async function scrapeAll(db: DB, client: OlxClient, opts: { onlyUnscanned?: boolean; photos?: boolean } = {}): Promise<RunSummary[]> {
  // shuffled so a pass doesn't ask OLX for the same items in the same order every time
  const items = shuffled(db.prepare(`SELECT id, name FROM items WHERE enabled=1 ${opts.onlyUnscanned ? 'AND baseline_at IS NULL' : ''} ORDER BY id`).all() as { id: number; name: string }[]);
  const out: RunSummary[] = [];
  if (!items.length) return out;
  const release = holdScan();
  emit('start', `Scanning ${items.length} item${items.length === 1 ? '' : 's'}${opts.onlyUnscanned ? ' that have no opening snapshot yet' : ''} — OLX is asked politely, a few seconds between pages`);
  try {
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (running.has(it.id)) { emit('note', `${it.name} — skipped, already being scanned`, 'warn', it.id); continue; }
      const s = await scrapeItem(db, client, it.id, { photos: opts.photos });
      out.push(s);
      if (s.status === 'blocked') { const left = items.length - i - 1; if (left) emit('note', `Stopped: OLX is refusing requests, ${left} item${left === 1 ? '' : 's'} not scanned`, 'error'); break; } // do not keep hammering a server that said no
    }
  } finally { release(); }
  return out;
}
