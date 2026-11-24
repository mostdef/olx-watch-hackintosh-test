// Photo storage helpers: validation, thumbnails (what list pages load), repair of corrupt files.
import { closeSync, existsSync, mkdirSync, openSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { log } from './log.ts';
import sharp from 'sharp';
import { DATA_DIR, PHOTO_DIR, type DB } from './db.ts';
import { assertDeletable, isProtectedOffer } from './archive.ts';

sharp.concurrency(2);            // at most 2 libvips threads: never starve the event loop / other work
sharp.cache({ memory: 48, files: 0, items: 100 }); // bound libvips' cache (RSS)

export const THUMB_DIR = process.env.OLX_WATCH_THUMBS ?? `${DATA_DIR}/thumbs`;
export const THUMB_WIDTH = 480;
export const MEDIUM_WIDTH = 900;
export const SMALL_WIDTH = 160;
export const DECK_WIDTH = 640;
export type ThumbSize = 'thumb' | 'medium' | 'small' | 'deck';
const MEDIUM_CAP_BYTES = Number(process.env.OLX_WATCH_MEDIUM_CAP_MB ?? 300) * 1e6;

/** Magic-byte check: only real JPEG / PNG / WebP / GIF files are accepted as photos. */
export function isImageBuffer(b: Buffer): boolean {
  if (b.length < 12) return false;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true; // jpeg
  if (b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG') return true;
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return true;
  return b.toString('latin1', 0, 3) === 'GIF';
}
export function isImageFile(path: string): boolean {
  try { const fd = openSync(path, 'r'); const b = Buffer.alloc(12); readSync(fd, b, 0, 12, 0); closeSync(fd); return isImageBuffer(b); } catch { return false; }
}

/** `<offer>/<n>.<ext>` (relative to PHOTO_DIR) -> thumbnail path `<offer>/<n>.jpg` under THUMB_DIR */
export const thumbFile = (rel: string, size: ThumbSize | boolean = 'thumb') => { const sz = size === true ? 'medium' : size === false ? 'thumb' : size; const stem = rel.replace(/\.[a-z0-9]+$/i, ''); return sz === 'medium' ? `${THUMB_DIR}/m/${stem}.jpg` : sz === 'small' ? `${THUMB_DIR}/s/${stem}.jpg` : sz === 'deck' ? `${THUMB_DIR}/d/${stem}.jpg` : `${THUMB_DIR}/${stem}.jpg`; };

const inflight = new Map<string, Promise<string | null>>();
// at most 2 thumbnails being generated at once, however many requests ask for them
let active = 0; const waiters: Array<() => void> = [];
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= 2) await new Promise<void>((r) => waiters.push(r));
  active++;
  try { return await fn(); } finally { active--; waiters.shift()?.(); }
}
export const thumbQueueDepth = () => waiters.length + active;
/** Create (or reuse) the ~480px JPEG thumbnail of a stored photo. Returns its path or null if the source is unusable. */
export function ensureThumb(rel: string, size: ThumbSize | boolean = 'thumb', srcAbs?: string): Promise<string | null> {
  const sz: ThumbSize = size === true ? 'medium' : size === false ? 'thumb' : size; const medium = sz === 'medium';
  const out = thumbFile(rel, sz);
  if (existsSync(out)) return Promise.resolve(out);
  let p = inflight.get(out);
  if (!p) {
    p = slot(async () => {
      const src = srcAbs ?? `${PHOTO_DIR}/${rel}`;
      if (!existsSync(src) || !isImageFile(src)) return null;
      try {
        const buf = await sharp(await readFile(src)).rotate()
        .resize({ width: sz === 'medium' ? MEDIUM_WIDTH : sz === 'deck' ? DECK_WIDTH : sz === 'small' ? SMALL_WIDTH : THUMB_WIDTH, withoutEnlargement: true }).jpeg({ quality: medium ? 74 : sz === 'small' ? 62 : 70, mozjpeg: true, progressive: true }).toBuffer();
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, buf);
        if (medium && ++mediumWrites % 40 === 0) setImmediate(pruneMedium);
        return out;
      } catch { return null; }
    }).finally(() => inflight.delete(out));
    inflight.set(out, p);
  }
  return p;
}

const yieldLoop = () => new Promise<void>((r) => setImmediate(r));
/** The ONLY way this module deletes folders: refuses archive paths and anything belonging to an approved/archived offer. */
function guardedRm(db: DB, path: string): boolean {
  try { assertDeletable(db, path); } catch (e) { log('warn', 'delete refused by archive guard', { path, reason: (e as Error).message }); return false; }
  rmSync(path, { recursive: true, force: true }); return true;
}
const kvGet = (db: DB, k: string) => (db.prepare('SELECT value v FROM kv WHERE key=?').get(k) as any)?.v as string | undefined;
const kvSet = (db: DB, k: string, v: string) => db.prepare('INSERT INTO kv (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, v);

/**
 * Drop photo files that are not images (e.g. an error page saved as .jpg) and reset those offers so photos are re-downloaded.
 * Non-blocking (yields every few files) and incremental: after the first full pass only files modified since the previous pass are re-checked,
 * so a restart does not re-read the whole photo store. Never deletes orphan folders unless asked.
 */
export async function repairPhotos(db: DB, opts: { removeOrphans?: boolean; full?: boolean } = {}): Promise<{ checked: number; offersReset: number; orphansRemoved: number }> {
  const since = opts.full ? 0 : Number(kvGet(db, 'photos_repair_at') ?? 0) - 3600_000; // 1 h overlap
  const started = Date.now();
  const rows = db.prepare(`SELECT id, photos_local FROM offers WHERE photos_local != '[]'`).all() as { id: string; photos_local: string }[];
  let checked = 0, offersReset = 0, n = 0;
  const reset = db.prepare(`UPDATE offers SET photos_local='[]' WHERE id=?`);
  for (const r of rows) {
    if (++n % 25 === 0) await yieldLoop();
    const files: string[] = JSON.parse(r.photos_local);
    let bad = false;
    for (const f of files) {
      const path = `${PHOTO_DIR}/${f}`;
      let mtime = 0; try { mtime = statSync(path).mtimeMs; } catch { /* missing file counts as bad below */ }
      if (mtime && mtime < since) continue; // already verified by an earlier pass
      checked++;
      if (!isImageFile(path)) { bad = true; break; }
    }
    if (bad && isProtectedOffer(db, r.id)) { log('warn', 'corrupt photo of an approved offer left in place (archive copy is separate)', { offer: r.id }); continue; }
    if (bad) {
      guardedRm(db, `${PHOTO_DIR}/${r.id}`); rmSync(`${THUMB_DIR}/${r.id}`, { recursive: true, force: true });
      reset.run(r.id); offersReset++;
      if (offersReset > 50 && offersReset > rows.length / 2) throw new Error('repairPhotos: more than half of all offers look corrupt — refusing to continue (check OLX_WATCH_DATA)');
    }
  }
  let orphansRemoved = 0;
  // orphan folders are only removed on explicit request (never automatically: a wrong DB/dir pairing would wipe real photos)
  if (opts.removeOrphans && existsSync(PHOTO_DIR)) {
    const known = new Set((db.prepare('SELECT id FROM offers').all() as { id: string }[]).map((r) => r.id));
    for (const d of readdirSync(PHOTO_DIR)) if (!known.has(d) && !isProtectedOffer(db, d)) { if (guardedRm(db, `${PHOTO_DIR}/${d}`)) { rmSync(`${THUMB_DIR}/${d}`, { recursive: true, force: true }); orphansRemoved++; } }
  }
  kvSet(db, 'photos_repair_at', String(started));
  return { checked, offersReset, orphansRemoved };
}

let mediumWrites = 0;
/** Bounded cache for the on-demand 900 px size: drop least-recently-written files once the folder exceeds the cap. */
export function pruneMedium(cap = MEDIUM_CAP_BYTES) {
  const root = `${THUMB_DIR}/m`; if (!existsSync(root)) return 0;
  const files: { p: string; m: number; s: number }[] = []; let total = 0;
  for (const d of readdirSync(root)) { const dp = `${root}/${d}`; try { for (const f of readdirSync(dp)) { const st = statSync(`${dp}/${f}`); files.push({ p: `${dp}/${f}`, m: st.mtimeMs, s: st.size }); total += st.size; } } catch { /* ignore */ } }
  files.sort((a, b) => a.m - b.m); let removed = 0;
  for (const f of files) { if (total <= cap) break; try { rmSync(f.p); total -= f.s; removed++; } catch { /* ignore */ } }
  return removed;
}

let thumbJob: Promise<number> | null = null;
/** Generate thumbnails for every stored photo that lacks one (background, sequential, yields between files). */
export function backfillThumbs(db: DB): Promise<number> {
  if (thumbJob) return thumbJob;
  thumbJob = (async () => {
    let n = 0;
    const rows = db.prepare(`SELECT photos_local FROM offers WHERE photos_local != '[]'`).all() as { photos_local: string }[];
    for (const r of rows) for (const f of JSON.parse(r.photos_local) as string[]) {
      if (!existsSync(thumbFile(f))) { if (await ensureThumb(f)) n++; await yieldLoop(); }
    }
    return n;
  })().finally(() => { thumbJob = null; });
  return thumbJob;
}
export const dirSize = (d: string): number => { let t = 0; if (!existsSync(d)) return 0; for (const e of readdirSync(d, { withFileTypes: true })) t += e.isDirectory() ? dirSize(`${d}/${e.name}`) : statSync(`${d}/${e.name}`).size; return t; };
