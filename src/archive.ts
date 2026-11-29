// Permanent local archive of every approved offer: ORIGINAL-resolution photos (all of them), a JSON snapshot of everything we know, and the raw
// offer page. Lives in ARCHIVE_DIR, which nothing else in the app ever deletes from (see guards below). Failed downloads are retried with backoff
// and the offer shows as "archive incomplete" until everything is saved.
import { createReadStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createGzip } from 'node:zlib';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { readFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { ARCHIVE_DIR, PHOTO_DIR, nowIso, type DB } from './db.ts';
import { isImageBuffer, isImageFile } from './photos.ts';
import type { OlxClient } from './olx/client.ts';
import { BlockedError } from './olx/client.ts';
import type { VintedClient } from './vinted/client.ts';
import { log } from './log.ts';

/** Shape both OlxClient and VintedClient satisfy; lets archiveOffer pick the client matching the offer's source. */
interface ArchiveHttpClient { getBinary(url: string): Promise<{ data: Buffer; type: string }>; getHtml(url: string, opts?: { useCache?: boolean }): Promise<{ html: string; cached: boolean }> }

const BACKOFF_MIN = [5, 30, 120, 360, 1440];
export const archiveDir = (offerId: string) => `${ARCHIVE_DIR}/${offerId}`;
/** OLX serves any size up to the real original; asking for more than exists returns the original (never enlarged). */
export const originalUrl = (u: string) => (/;s=\d+x\d+/.test(u) ? u.replace(/;s=\d+x\d+/, ';s=4000x4000') : u);
const extOf = (type: string) => (type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : 'jpg');

/* ---------------- protection: approved offers' files are never deleted ---------------- */
export function isProtectedOffer(db: DB, offerId: string): boolean {
  return !!db.prepare(`SELECT 1 FROM offer_items WHERE offer_id=? AND status='approved' LIMIT 1`).get(offerId) || !!db.prepare('SELECT 1 FROM archive WHERE offer_id=?').get(offerId);
}
/** Hard guard for every delete in the app: refuses anything inside the archive, or inside the photo store of a protected offer. */
export function assertDeletable(db: DB | null, path: string) {
  const abs = resolve(path);
  if (abs === ARCHIVE_DIR || abs.startsWith(ARCHIVE_DIR + sep)) throw new Error(`refusing to delete inside the archive: ${abs}`);
  if (db && PHOTO_DIR && abs.startsWith(PHOTO_DIR + sep)) { const id = abs.slice(PHOTO_DIR.length + 1).split(sep)[0]; if (id && isProtectedOffer(db, id)) throw new Error(`refusing to delete photos of an approved/archived offer: ${id}`); }
}

/* ---------------- queueing ---------------- */
export function enqueueArchive(db: DB, offerId: string) {
  db.prepare(`INSERT INTO archive (offer_id, status, created_at, next_try) VALUES (?, 'pending', ?, NULL) ON CONFLICT(offer_id) DO NOTHING`).run(offerId, nowIso());
}
/** Every approved offer must have an archive row; run at startup and after bulk approvals. Idempotent. */
export function backfillArchive(db: DB): number {
  const rows = db.prepare(`SELECT DISTINCT oi.offer_id FROM offer_items oi LEFT JOIN archive a ON a.offer_id=oi.offer_id WHERE oi.status='approved' AND a.offer_id IS NULL`).all() as { offer_id: string }[];
  for (const r of rows) enqueueArchive(db, r.offer_id);
  return rows.length;
}

/* ---------------- snapshot ---------------- */
export function buildSnapshot(db: DB, offerId: string) {
  const o = db.prepare('SELECT * FROM offers WHERE id=?').get(offerId) as any; if (!o) return null;
  const history = db.prepare('SELECT observed_at AS t, price, currency FROM price_history WHERE offer_id=? ORDER BY observed_at').all(offerId);
  const links = db.prepare(`SELECT oi.item_id, i.name AS item_name, oi.status, oi.decided_at, oi.first_seen, oi.last_seen, oi.removed_at, oi.out_of_scope, oi.moved_from FROM offer_items oi JOIN items i ON i.id=oi.item_id WHERE oi.offer_id=?`).all(offerId);
  const moves = db.prepare(`SELECT m.at, m.mode, m.undone_at, fi.name AS from_item, ti.name AS to_item FROM offer_moves m LEFT JOIN items fi ON fi.id=m.from_item LEFT JOIN items ti ON ti.id=m.to_item WHERE m.offer_id=? ORDER BY m.id`).all(offerId);
  return {
    saved_at: nowIso(), offer: { id: o.id, url: o.url, title: o.title, description: o.description, price: o.price, currency: o.currency, price_label: o.price_label, negotiable: !!o.negotiable, location: o.location,
      seller_type: o.seller_type, seller_name: o.seller_name, params: JSON.parse(o.params || '{}'), year: o.year, year_source: o.year_source, olx_created_at: o.olx_created_at, first_seen: o.first_seen, last_seen: o.last_seen },
    photos_remote: JSON.parse(o.photos_remote || '[]'), price_history: history, items: links, moves,
  };
}
const atomicWrite = (path: string, data: string | Buffer) => { mkdirSync(dirname(path), { recursive: true }); const tmp = `${path}.tmp-${process.pid}`; writeFileSync(tmp, data); renameSync(tmp, path); };
export function writeSnapshot(db: DB, offerId: string): boolean {
  const snap = buildSnapshot(db, offerId); if (!snap) return false;
  atomicWrite(`${archiveDir(offerId)}/offer.json`, JSON.stringify(snap, null, 1)); return true;
}
/** After a scan: refresh the JSON of approved offers that were just seen (price changes etc.). Cheap, synchronous, no network. */
export function refreshSnapshots(db: DB, itemId: number) {
  const ids = db.prepare(`SELECT oi.offer_id FROM offer_items oi JOIN archive a ON a.offer_id=oi.offer_id WHERE oi.item_id=? AND oi.status='approved'`).all(itemId) as { offer_id: string }[];
  for (const r of ids) { try { writeSnapshot(db, r.offer_id); } catch (e) { log('warn', 'snapshot refresh failed', { offer: r.offer_id, error: String(e) }); } }
}

/* ---------------- photos + page ---------------- */
export const archivedPhotos = (offerId: string): string[] => {
  const d = `${archiveDir(offerId)}/photos`; if (!existsSync(d)) return [];
  return readdirSync(d).filter((f) => /^\d+\.(jpg|png|webp)$/.test(f)).sort((a, b) => parseInt(a) - parseInt(b));
};
const findPhoto = (offerId: string, i: number) => archivedPhotos(offerId).find((f) => parseInt(f) === i);

/** One archive pass for one offer. Never throws; returns the resulting row state.
 *  `vinted`, if given, handles offers whose source is 'vinted' (its own client/rate-limit/UA); everything else
 *  (and any Vinted offer when it is omitted) uses `client`, same as before this existed. */
export async function archiveOffer(db: DB, client: OlxClient, offerId: string, now = new Date(), vinted?: VintedClient) {
  const o = db.prepare('SELECT id, url, photos_remote, source FROM offers WHERE id=?').get(offerId) as any;
  const row = db.prepare('SELECT * FROM archive WHERE offer_id=?').get(offerId) as any;
  if (!o || !row) return null;
  const http: ArchiveHttpClient = o.source === 'vinted' && vinted ? vinted : client;
  const errors: string[] = []; let blocked = false;
  const remote: string[] = JSON.parse(o.photos_remote || '[]');
  let jsonOk = 0; try { jsonOk = writeSnapshot(db, offerId) ? 1 : 0; } catch (e) { errors.push('json: ' + (e as Error).message); }
  // photos: every one, at original resolution
  let saved = 0;
  for (let i = 0; i < remote.length; i++) {
    if (findPhoto(offerId, i)) { saved++; continue; }
    if (blocked) continue;
    try {
      const { data, type } = await http.getBinary(originalUrl(remote[i]));
      if (!type.startsWith('image/') || !isImageBuffer(data)) throw new Error('not an image');
      atomicWrite(`${archiveDir(offerId)}/photos/${i}.${extOf(type)}`, data); saved++;
    } catch (e) {
      if (e instanceof BlockedError) blocked = true;
      // listing/CDN gone: fall back to the copy we already hold in the photo store (lower resolution, but better than nothing)
      const local = ['jpg', 'png', 'webp'].map((x) => `${PHOTO_DIR}/${offerId}/${i}.${x}`).find((p) => existsSync(p) && isImageFile(p));
      if (local) { try { atomicWrite(`${archiveDir(offerId)}/photos/${i}.${local.split('.').pop()}`, await readFile(local)); saved++; continue; } catch { /* fall through */ } }
      errors.push(`photo ${i}: ${(e as Error).message}`);
    }
  }
  // raw offer page, once (gzip). A removed listing answers 404/410: remember that instead of retrying forever.
  let html = row.html_state as string | null;
  if (!html && !existsSync(`${archiveDir(offerId)}/page.html.gz`) && !blocked) {
    try {
      const { html: page } = await http.getHtml(o.url, { useCache: false });
      mkdirSync(archiveDir(offerId), { recursive: true });
      const tmp = `${archiveDir(offerId)}/page.html.gz.tmp`; await pipeline(async function* () { yield Buffer.from(page); }, createGzip({ level: 9 }), createWriteStream(tmp)); renameSync(tmp, `${archiveDir(offerId)}/page.html.gz`); html = 'saved';
    } catch (e) { const m = (e as Error).message; if (/HTTP (404|410)/.test(m)) html = 'gone'; else { if (e instanceof BlockedError) blocked = true; errors.push('page: ' + m); } }
  } else if (!html && existsSync(`${archiveDir(offerId)}/page.html.gz`)) html = 'saved';
  const complete = jsonOk === 1 && saved >= remote.length && !!html;
  const attempts = complete ? row.attempts : row.attempts + 1;
  const next = complete ? null : new Date(now.getTime() + BACKOFF_MIN[Math.min(attempts - 1, BACKOFF_MIN.length - 1)] * 60_000).toISOString();
  let bytes = 0; try { for (const f of [...archivedPhotos(offerId).map((x) => `photos/${x}`), 'offer.json', 'page.html.gz']) { const p = `${archiveDir(offerId)}/${f}`; if (existsSync(p)) bytes += statSync(p).size; } } catch { /* ignore */ }
  db.prepare(`UPDATE archive SET status=?, attempts=?, next_try=?, photos_total=?, photos_saved=?, json_ok=?, html_state=?, bytes=?, error=?, updated_at=?, completed_at=? WHERE offer_id=?`)
    .run(complete ? 'complete' : 'incomplete', attempts, next, remote.length, saved, jsonOk, html, bytes, errors.join('; ').slice(0, 400) || null, now.toISOString(), complete ? (row.completed_at ?? now.toISOString()) : null, offerId);
  return { complete, saved, total: remote.length, html, errors, blocked };
}

let worker: Promise<void> | null = null;
/** Process every due, unfinished archive row sequentially (polite pacing comes from the client). */
export function runArchiveWorker(db: DB, client: OlxClient, now = () => new Date(), vinted?: VintedClient) {
  if (worker) return worker;
  worker = (async () => {
    for (let guard = 0; guard < 500; guard++) {
      const t = now().toISOString();
      const due = db.prepare(`SELECT offer_id FROM archive WHERE status!='complete' AND (next_try IS NULL OR next_try<=?) ORDER BY created_at LIMIT 1`).get(t) as any;
      if (!due) break;
      const r = await archiveOffer(db, client, due.offer_id, now(), vinted);
      if (r?.blocked) break;           // do not hammer a server that said no; the backoff schedule retries later
      await new Promise((res) => setImmediate(res));
    }
  })().finally(() => { worker = null; });
  return worker;
}
export const archiveIdle = async () => { while (worker) await worker; };

export function archiveStats(db: DB) {
  const r = db.prepare(`SELECT COUNT(*) total, SUM(status='complete') complete, SUM(status!='complete') incomplete, COALESCE(SUM(bytes),0) bytes FROM archive`).get() as any;
  const approved = (db.prepare(`SELECT COUNT(DISTINCT offer_id) c FROM offer_items WHERE status='approved'`).get() as any).c as number;
  return { approved, archived: r.total, complete: r.complete ?? 0, incomplete: r.incomplete ?? 0, bytes: r.bytes, dir: ARCHIVE_DIR };
}
