// Test/dev servers must never run against the production data directory (housekeeping could write or delete there).
// This builds a throw-away data dir: a consistent copy of the production DB plus HARD-LINKED photos/thumbs/archive (instant, no extra disk;
// deleting a link in the copy cannot delete the original file).
import { existsSync, linkSync, mkdirSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { scratchDir } from './tmprun.mjs';

export function prodDataDir() {
  return [process.env.OLX_WATCH_PROD_DATA, join(process.env.HOME ?? '.', 'olx-watch-data'), join(process.cwd(), 'data')].find((d) => d && existsSync(join(d, 'olx-watch.db')));
}
function linkTree(src, dst) {
  if (!existsSync(src)) return; mkdirSync(dst, { recursive: true });
  for (const e of readdirSync(src, { withFileTypes: true })) { const s = join(src, e.name), d = join(dst, e.name); if (e.isDirectory()) linkTree(s, d); else { try { linkSync(s, d); } catch { /* cross-device: skip */ } } }
}
// The copy is removed when the script exits, however it exits (see tmprun.mjs).
export function makeDevData(name = basename(process.argv[1] ?? 'dev', '.mjs')) {
  const prod = prodDataDir(); if (!prod) throw new Error('no production data directory found (set OLX_WATCH_PROD_DATA)');
  const tmp = scratchDir(name).dir;
  execFileSync('sqlite3', [join(prod, 'olx-watch.db'), `.backup '${join(tmp, 'olx-watch.db')}'`]);
  for (const d of ['photos', 'thumbs', 'archive']) linkTree(join(prod, d), join(tmp, d));
  if (existsSync(join(prod, 'categories.json'))) linkSync(join(prod, 'categories.json'), join(tmp, 'categories.json'));
  return { dir: tmp, db: join(tmp, 'olx-watch.db'), prod };
}
/** For tests that tap "Back up now": pre-fill the throw-away backup mirror with hardlinks, so the backup has only the database left to do
 *  (otherwise it clones the whole, ever-growing photo and archive store file by file). Deleting a link never touches the original. */
export function seedBackupMirror(dir, backupDir) { for (const d of ['photos', 'archive']) linkTree(join(dir, d), join(backupDir, 'files', d)); }
