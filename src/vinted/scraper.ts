// Vinted scanning: a second, independent source feeding the SAME item/offer model as OLX (src/scraper.ts).
// Deliberately kept separate end to end — its own HTTP client (VintedClient), its own running-item set, its own
// photo queue, its own scrape_runs rows (source='vinted') — so a Vinted-side bug, block, or layout change can
// never slow down, block, or corrupt an OLX scan. The only thing shared with OLX is the data it writes into:
// ingestObservation() and the text/price/year scope filters, so a Vinted offer shows up in the Dashboard exactly
// like an OLX one (Pending/Approved/Rejected/Gone), just carrying source='vinted'.
import { scopeAttrCtx } from '../core/attrscope.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { DB, PHOTO_DIR, nowIso } from '../db.ts';
import { ensureThumb, isImageBuffer } from '../photos.ts';
import { VintedClient } from './client.ts';
import { BlockedError } from '../olx/client.ts';
import { parseListingPage } from './parse.ts';
import type { ParsedOffer } from '../olx/parse.ts';
import { ParseError } from '../olx/parse.ts';
import { buildVintedSearchUrl } from './search.ts';
import { scopeReason } from '../olx/search.ts';
import { ingestObservation } from '../core/ingest.ts';
import { emit, holdScan, recordResult } from '../core/scanlog.ts';
import { shuffled } from '../core/schedule.ts';
import type { ItemRow, RunSummary } from '../scraper.ts';

const yieldLoop = () => new Promise<void>((r) => setImmediate(r));
const running = new Set<number>();
export const isRunningVinted = (id: number) => running.has(id);
export const runningVintedItems = () => [...running];

export async function scrapeItemVinted(db: DB, client: VintedClient, itemId: number, opts: { photos?: boolean } = {}): Promise<RunSummary> {
  const item = db.prepare('SELECT * FROM items WHERE id=?').get(itemId) as ItemRow | undefined;
  if (!item) throw new Error('no such item');
  if (running.has(itemId)) throw new Error('already running');
  running.add(itemId);
  const release = holdScan(), name = item.name;
  emit('item', `${name} — scanning Vinted…`, 'info', itemId);
  const known = db.prepare('SELECT 1 FROM offer_items WHERE item_id=? AND offer_id=? UNION ALL SELECT 1 FROM offer_blocks WHERE item_id=? AND offer_id=?');
  const passes = (o: ParsedOffer) => !scopeReason({ require: item.require_terms, exclude: item.exclude_terms, condition: item.condition, price_min: item.price_min, price_max: item.price_max, year_min: item.year_min, year_max: item.year_max, year_unknown_ok: item.year_unknown_ok, ...scopeAttrCtx(item) }, o);
  const startedAt = nowIso();
  const runId = Number(db.prepare('INSERT INTO scrape_runs (item_id, started_at, source) VALUES (?,?,?)').run(itemId, startedAt, 'vinted').lastInsertRowid);
  const sum: RunSummary = { itemId, status: 'ok', pages: 0, found: 0, newOffers: 0, priceChanges: 0, removed: 0, message: null };
  try {
    const collected = new Map<string, ParsedOffer>();
    let complete = true;
    try {
      for (let p = 0; p < item.max_pages; p++) {
        const url = buildVintedSearchUrl(item, p);
        const { html, cached } = await client.getHtml(url);
        await yieldLoop();
        const page = parseListingPage(html);
        await yieldLoop();
        sum.pages++;
        for (const o of page.offers) collected.set(o.id, o);
        const match = [...collected.values()].filter(passes), fresh = match.filter((o) => !known.get(itemId, o.id, itemId, o.id)).length;
        emit('page', `${name} — Vinted page ${sum.pages}/${Math.min(item.max_pages, sum.pages + (page.hasNext ? 1 : 0))}${cached ? ' (cached)' : ''} — ${collected.size} found, ${match.length} match your filters, ${fresh} new`, 'info', itemId);
        if (!page.offers.length || !page.hasNext) break;
      }
    } catch (e) {
      if (!sum.pages) throw e;
      complete = false;
      sum.status = e instanceof BlockedError ? 'blocked' : 'partial';
      sum.message = `Stopped after ${sum.pages} Vinted page(s): ${(e as Error).message}`;
      emit('note', `${name} — Vinted page ${sum.pages + 1} failed: ${(e as Error).message}`, 'error', itemId);
    }
    const offers = [...collected.values()].filter(passes);
    sum.found = offers.length;
    const at = startedAt;
    await yieldLoop();
    const r = ingestObservation(db, itemId, offers, at, complete);
    await yieldLoop();
    sum.newOffers = r.newOffers.length;
    sum.priceChanges = r.priceChanges.length;
    sum.removed = r.removed.length;
    db.prepare('UPDATE items SET last_run_at=? WHERE id=?').run(startedAt, itemId); // one "last scanned" timestamp, whichever source ran most recently
    if (opts.photos !== false) enqueuePhotosVinted(db, client, r.newGlobal);
  } catch (e) {
    sum.status = e instanceof BlockedError ? 'blocked' : 'error';
    sum.message = e instanceof ParseError ? `Vinted page layout changed? ${e.message}` : (e as Error).message;
  } finally {
    running.delete(itemId);
    db.prepare('UPDATE scrape_runs SET finished_at=?, status=?, pages=?, found=?, new_offers=?, price_changes=?, removed=?, message=? WHERE id=?')
      .run(nowIso(), sum.status, sum.pages, sum.found, sum.newOffers, sum.priceChanges, sum.removed, sum.message, runId);
    const counts = `${sum.found} offer${sum.found === 1 ? '' : 's'}, ${sum.newOffers} new, ${sum.priceChanges} price change${sum.priceChanges === 1 ? '' : 's'}${sum.removed ? `, ${sum.removed} gone` : ''}`;
    const failed = sum.status === 'error' || sum.status === 'blocked';
    emit('item_done', failed ? `${name} — Vinted FAILED (${sum.status}): ${sum.message}` : `${name} — Vinted done (${sum.status}) — ${counts}${sum.message ? ` — ${sum.message}` : ''}`, failed ? 'error' : sum.status === 'partial' ? 'warn' : 'ok', itemId);
    recordResult({ itemId, status: sum.status, found: sum.found, newOffers: sum.newOffers, priceChanges: sum.priceChanges });
    release();
  }
  return sum;
}

const MAX_PHOTOS = 12;

export async function downloadPhotosVinted(db: DB, client: VintedClient, offerIds: string[]) {
  const get = db.prepare('SELECT photos_remote FROM offers WHERE id=?');
  const set = db.prepare('UPDATE offers SET photos_local=? WHERE id=?');
  for (const id of offerIds) {
    const remote: string[] = JSON.parse((get.get(id) as any).photos_remote).slice(0, MAX_PHOTOS);
    const local: string[] = [];
    mkdirSync(`${PHOTO_DIR}/${id}`, { recursive: true });
    for (let i = 0; i < remote.length; i++) {
      try {
        const { data, type } = await client.getBinary(remote[i]);
        if (!type.startsWith('image/') || !isImageBuffer(data)) continue;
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

const queue: string[] = [];
let worker: Promise<void> | null = null;
export const vintedPhotoQueueSize = () => queue.length;

export function enqueuePhotosVinted(db: DB, client: VintedClient, ids: string[]) {
  for (const id of ids) if (!queue.includes(id)) queue.push(id);
  if (!worker && queue.length) {
    worker = (async () => {
      try {
        while (queue.length) {
          const id = queue.shift()!;
          try { await downloadPhotosVinted(db, client, [id]); }
          catch (e) { if (e instanceof BlockedError) { queue.length = 0; break; } }
        }
      } finally { worker = null; }
    })();
  }
  return worker;
}
export const vintedPhotosIdle = async () => { while (worker) await worker; };

export function backfillPhotosVinted(db: DB, client: VintedClient, limit = 5000) {
  const rows = db.prepare(`SELECT id FROM offers WHERE source='vinted' AND photos_local='[]' AND photos_remote!='[]' ORDER BY first_seen DESC LIMIT ?`).all(limit) as { id: string }[];
  return enqueuePhotosVinted(db, client, rows.map((r) => r.id));
}

export async function scrapeAllVinted(db: DB, client: VintedClient, opts: { onlyUnscanned?: boolean; photos?: boolean } = {}): Promise<RunSummary[]> {
  const items = shuffled(db.prepare(`SELECT id, name FROM items WHERE enabled=1 AND vinted_enabled=1 ${opts.onlyUnscanned ? 'AND baseline_at IS NULL' : ''} ORDER BY id`).all() as { id: number; name: string }[]);
  const out: RunSummary[] = [];
  if (!items.length) return out;
  const release = holdScan();
  emit('start', `Scanning ${items.length} item${items.length === 1 ? '' : 's'} on Vinted${opts.onlyUnscanned ? ' that have no opening snapshot yet' : ''}`);
  try {
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (running.has(it.id)) { emit('note', `${it.name} — Vinted skipped, already being scanned`, 'warn', it.id); continue; }
      const s = await scrapeItemVinted(db, client, it.id, { photos: opts.photos });
      out.push(s);
      if (s.status === 'blocked') { const left = items.length - i - 1; if (left) emit('note', `Stopped: Vinted is refusing requests, ${left} item${left === 1 ? '' : 's'} not scanned`, 'error'); break; }
    }
  } finally { release(); }
  return out;
}
