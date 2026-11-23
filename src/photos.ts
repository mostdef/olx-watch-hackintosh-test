// Photo storage helpers: validation, thumbnails (what list pages load), repair of corrupt files.
import { closeSync, existsSync, mkdirSync, openSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import sharp from 'sharp';
import { DATA_DIR, PHOTO_DIR, type DB } from './db.ts';

export const THUMB_DIR = process.env.OLX_WATCH_THUMBS ?? `${DATA_DIR}/thumbs`;
export const THUMB_WIDTH = 480;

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
export const thumbFile = (rel: string) => `${THUMB_DIR}/${rel.replace(/\.[a-z0-9]+$/i, '')}.jpg`;

const inflight = new Map<string, Promise<string | null>>();
/** Create (or reuse) the ~480px JPEG thumbnail of a stored photo. Returns its path or null if the source is unusable. */
export function ensureThumb(rel: string): Promise<string | null> {
  const out = thumbFile(rel);
  if (existsSync(out)) return Promise.resolve(out);
  let p = inflight.get(out);
  if (!p) {
    p = (async () => {
      const src = `${PHOTO_DIR}/${rel}`;
      if (!existsSync(src) || !isImageFile(src)) return null;
      try {
        const buf = await sharp(await readFile(src)).rotate().resize({ width: THUMB_WIDTH, withoutEnlargement: true }).jpeg({ quality: 70, mozjpeg: true, progressive: true }).toBuffer();
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, buf);
        return out;
      } catch { return null; }
    })().finally(() => inflight.delete(out));
    inflight.set(out, p);
  }
  return p;
}

/** Drop photo files that are not images (e.g. an error page saved as .jpg) and reset those offers so photos are re-downloaded. */
export function repairPhotos(db: DB, opts: { removeOrphans?: boolean } = {}): { checked: number; offersReset: number; orphansRemoved: number } {
  const rows = db.prepare(`SELECT id, photos_local FROM offers WHERE photos_local != '[]'`).all() as { id: string; photos_local: string }[];
  let checked = 0, offersReset = 0;
  const reset = db.prepare(`UPDATE offers SET photos_local='[]' WHERE id=?`);
  const known = new Set((db.prepare('SELECT id FROM offers').all() as { id: string }[]).map((r) => r.id));
  for (const r of rows) {
    const files: string[] = JSON.parse(r.photos_local);
    let bad = false;
    for (const f of files) { checked++; if (!isImageFile(`${PHOTO_DIR}/${f}`)) { bad = true; break; } }
    if (bad) {
      rmSync(`${PHOTO_DIR}/${r.id}`, { recursive: true, force: true }); rmSync(`${THUMB_DIR}/${r.id}`, { recursive: true, force: true });
      reset.run(r.id); offersReset++;
      if (offersReset > 50 && offersReset > rows.length / 2) throw new Error('repairPhotos: more than half of all offers look corrupt — refusing to continue (check OLX_WATCH_DATA)');
    }
  }
  let orphansRemoved = 0;
  // orphan folders are only removed on explicit request (never automatically: a wrong DB/dir pairing would wipe real photos)
  if (opts.removeOrphans && existsSync(PHOTO_DIR)) for (const d of readdirSync(PHOTO_DIR)) if (!known.has(d)) { rmSync(`${PHOTO_DIR}/${d}`, { recursive: true, force: true }); rmSync(`${THUMB_DIR}/${d}`, { recursive: true, force: true }); orphansRemoved++; }
  return { checked, offersReset, orphansRemoved };
}

let thumbJob: Promise<number> | null = null;
/** Generate thumbnails for every stored photo that lacks one (background, sequential, yields between files). */
export function backfillThumbs(db: DB): Promise<number> {
  if (thumbJob) return thumbJob;
  thumbJob = (async () => {
    let n = 0;
    const rows = db.prepare(`SELECT photos_local FROM offers WHERE photos_local != '[]'`).all() as { photos_local: string }[];
    for (const r of rows) for (const f of JSON.parse(r.photos_local) as string[]) {
      if (!existsSync(thumbFile(f))) { if (await ensureThumb(f)) n++; await new Promise((res) => setImmediate(res)); }
    }
    return n;
  })().finally(() => { thumbJob = null; });
  return thumbJob;
}
export const dirSize = (d: string): number => { let t = 0; if (!existsSync(d)) return 0; for (const e of readdirSync(d, { withFileTypes: true })) t += e.isDirectory() ? dirSize(`${d}/${e.name}`) : statSync(`${d}/${e.name}`).size; return t; };
