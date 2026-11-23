// Daily local backup into a SECOND folder (BACKUP_DIR): SQLite via VACUUM INTO (consistent online copy, 14 daily + 8 weekly kept),
// archive + photo originals as an append-only incremental mirror (only new/changed files are copied; APFS clones when possible, so cheap).
// Never deletes from the mirror. Restore: `npm run restore -- <backup-dir> [--to <data-dir>]`.
import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync, readFileSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ARCHIVE_DIR, BACKUP_DIR, DATA_DIR, PHOTO_DIR, nowIso, type DB } from './db.ts';
import { log } from './log.ts';

export interface BackupResult { at: string; ok: boolean; db_file: string | null; db_bytes: number; files_copied: number; files_total: number; mirror_bytes: number; error?: string; ms: number }
const yieldLoop = () => new Promise<void>((r) => setImmediate(r));
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const isoWeek = (d: Date) => { const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); const day = t.getUTCDay() || 7; t.setUTCDate(t.getUTCDate() + 4 - day); const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1)); return `${t.getUTCFullYear()}-W${String(Math.ceil(((+t - +y0) / 864e5 + 1) / 7)).padStart(2, '0')}`; };

async function mirror(src: string, dst: string): Promise<{ copied: number; total: number; bytes: number }> {
  let copied = 0, total = 0, bytes = 0, n = 0;
  if (!existsSync(src)) return { copied, total, bytes };
  const walk = async (s: string, d: string) => {
    for (const e of readdirSync(s, { withFileTypes: true })) {
      const sp = join(s, e.name), dp = join(d, e.name);
      if (e.isDirectory()) { await walk(sp, dp); continue; }
      if (!e.isFile() || /\.tmp(-\d+)?$/.test(e.name)) continue;
      total++; const st = statSync(sp); bytes += st.size;
      let need = true; try { const ds = statSync(dp); need = ds.size !== st.size || ds.mtimeMs + 1000 < st.mtimeMs; } catch { /* missing */ }
      if (need) { mkdirSync(dirname(dp), { recursive: true }); await copyFile(sp, dp, constants.COPYFILE_FICLONE); copied++; }
      if (++n % 25 === 0) await yieldLoop();
    }
  };
  await walk(src, dst); return { copied, total, bytes };
}

export function pruneBackups(dir: string, keepDaily = 14, keepWeekly = 8) {
  const prune = (sub: string, keep: number) => { const d = join(dir, sub); if (!existsSync(d)) return; const files = readdirSync(d).filter((f) => f.endsWith('.db')).sort().reverse(); for (const f of files.slice(keep)) rmSync(join(d, f)); };
  prune('db', keepDaily); prune('weekly', keepWeekly);
}

export async function runBackup(db: DB, o: { backupDir?: string; dataDir?: string; archiveDir?: string; photoDir?: string; now?: Date } = {}): Promise<BackupResult> {
  const t0 = Date.now(), now = o.now ?? new Date(), dir = o.backupDir ?? BACKUP_DIR, archiveDir = o.archiveDir ?? ARCHIVE_DIR, photoDir = o.photoDir ?? PHOTO_DIR;
  const res: BackupResult = { at: now.toISOString(), ok: false, db_file: null, db_bytes: 0, files_copied: 0, files_total: 0, mirror_bytes: 0, ms: 0 };
  try {
    mkdirSync(join(dir, 'db'), { recursive: true }); mkdirSync(join(dir, 'weekly'), { recursive: true });
    const file = join(dir, 'db', `olx-watch-${ymd(now)}.db`); rmSync(file, { force: true });
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);   // consistent snapshot while the app keeps running
    res.db_file = file; res.db_bytes = statSync(file).size;
    const wk = join(dir, 'weekly', `olx-watch-${isoWeek(now)}.db`); if (now.getUTCDay() === 0 || !existsSync(wk)) copyFileSync(file, wk);
    pruneBackups(dir);
    for (const [src, dst] of [[archiveDir, join(dir, 'files', 'archive')], [photoDir, join(dir, 'files', 'photos')]] as const) { const m = await mirror(src, dst); res.files_copied += m.copied; res.files_total += m.total; res.mirror_bytes += m.bytes; }
    res.ok = true;
  } catch (e) { res.error = (e as Error).message; log('error', 'backup failed', { error: res.error }); }
  res.ms = Date.now() - t0;
  try { writeFileSync(join(dir, 'status.json'), JSON.stringify(res, null, 1)); } catch { /* ignore */ }
  try { db.prepare("INSERT INTO kv (key,value) VALUES ('backup_last',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(res)); } catch { /* ignore */ }
  log(res.ok ? 'info' : 'error', 'backup finished', { ok: res.ok, files_copied: res.files_copied, db_bytes: res.db_bytes, ms: res.ms });
  return res;
}

export function backupStatus(db: DB): (BackupResult & { dir: string }) | { dir: string; at: null } {
  try { const v = (db.prepare("SELECT value FROM kv WHERE key='backup_last'").get() as any)?.value; if (v) return { ...JSON.parse(v), dir: BACKUP_DIR }; } catch { /* ignore */ }
  return { dir: BACKUP_DIR, at: null };
}

/** Run once per local day, at or after 03:15 (checked every minute by the server; never blocks: copying yields to the event loop). */
export async function backupIfDue(db: DB, now = new Date(), hhmm = '03:15') {
  const local = now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false }); if (local < hhmm) return null;
  const last = backupStatus(db) as any; const today = now.toLocaleDateString('en-CA');
  if (last.at && new Date(last.at).toLocaleDateString('en-CA') === today && last.ok) return null;
  return runBackup(db, { now });
}

/** Restore a backup folder into a data directory (never overwrites a non-empty DB without force). */
export async function restoreBackup(backup: string, target: string, opts: { force?: boolean; dbFile?: string } = {}) {
  const dbs = existsSync(join(backup, 'db')) ? readdirSync(join(backup, 'db')).filter((f) => f.endsWith('.db')).sort() : [];
  const src = opts.dbFile ?? (dbs.length ? join(backup, 'db', dbs[dbs.length - 1]) : null);
  if (!src || !existsSync(src)) throw new Error('no database backup found in ' + backup);
  mkdirSync(target, { recursive: true });
  const dest = join(target, 'olx-watch.db');
  if (existsSync(dest)) { if (!opts.force) throw new Error(`${dest} exists; pass --force to replace it (the old file is kept as .pre-restore)`); copyFileSync(dest, `${dest}.pre-restore-${Date.now()}`); rmSync(`${dest}-wal`, { force: true }); rmSync(`${dest}-shm`, { force: true }); }
  copyFileSync(src, dest);
  let files = 0;
  for (const sub of ['archive', 'photos']) { const m = await mirror(join(backup, 'files', sub), join(target, sub)); files += m.copied; }
  return { db: src, files_restored: files, target };
}
void DATA_DIR; void nowIso; void readFileSync;
