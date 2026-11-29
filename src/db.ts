import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseYear } from './olx/year.ts';

export type DB = DatabaseSync;

export const DATA_DIR = resolve(process.env.OLX_WATCH_DATA ?? 'data');
export const DB_PATH = resolve(process.env.OLX_WATCH_DB ?? `${DATA_DIR}/olx-watch.db`);
export const PHOTO_DIR = resolve(process.env.OLX_WATCH_PHOTOS ?? `${DATA_DIR}/photos`);
export const CACHE_DIR = resolve(process.env.OLX_WATCH_CACHE ?? `${DATA_DIR}/cache`);
export const ARCHIVE_DIR = resolve(process.env.OLX_WATCH_ARCHIVE ?? `${DATA_DIR}/archive`);
export const BACKUP_DIR = resolve(process.env.OLX_WATCH_BACKUPS ?? `${process.env.HOME ?? '.'}/olx-watch-backups`);
export const EXPORT_DIR = resolve(process.env.OLX_WATCH_EXPORTS ?? `${process.env.HOME ?? '.'}/Documents/olx-watch-exports`);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  query TEXT NOT NULL,
  category_path TEXT,
  search_url TEXT,
  price_min REAL,
  price_max REAL,
  extra_params TEXT,
  require_terms TEXT,
  exclude_terms TEXT,
  max_pages INTEGER NOT NULL DEFAULT 4,
  enabled INTEGER NOT NULL DEFAULT 1,
  muted INTEGER NOT NULL DEFAULT 0,
  category_id INTEGER,
  location TEXT,
  radius_km INTEGER,
  condition TEXT,
  year_min INTEGER,
  year_max INTEGER,
  year_unknown_ok INTEGER NOT NULL DEFAULT 1,
  scope_changed_at TEXT,
  baseline_at TEXT,
  created_at TEXT NOT NULL,
  last_run_at TEXT,
  vinted_enabled INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS offers (
  id TEXT PRIMARY KEY,               -- OLX ad id
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price REAL,                        -- latest observed
  currency TEXT,
  negotiable INTEGER NOT NULL DEFAULT 0,
  price_label TEXT,
  location TEXT,
  seller_type TEXT,
  seller_name TEXT,
  params TEXT NOT NULL DEFAULT '{}',
  photos_remote TEXT NOT NULL DEFAULT '[]',
  photos_local TEXT NOT NULL DEFAULT '[]',
  olx_created_at TEXT,
  category_id INTEGER,
  year INTEGER,
  year_source TEXT,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'olx'       -- which marketplace this offer came from ('olx' | 'vinted')
);
-- an offer can be found by several tracked items; approval is decided per item
CREATE TABLE IF NOT EXISTS offer_items (
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  offer_id TEXT NOT NULL REFERENCES offers(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  decided_at TEXT,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  removed_at TEXT,                   -- set when no longer found in a complete search run
  out_of_scope INTEGER NOT NULL DEFAULT 0, -- kept, but no longer matches the item's (edited) search scope
  moved_from INTEGER,                -- origin item whose search finds this offer, when the owner moved it here
  PRIMARY KEY (item_id, offer_id)
);
-- (item, offer) pairs the owner moved away: that item's search must never re-create the link
CREATE TABLE IF NOT EXISTS offer_blocks (item_id INTEGER NOT NULL, offer_id TEXT NOT NULL, PRIMARY KEY (item_id, offer_id));
CREATE TABLE IF NOT EXISTS autopilot_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, item_id INTEGER NOT NULL, offer_id TEXT, action TEXT NOT NULL, detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_autolog_item ON autopilot_log(item_id, id);
CREATE TABLE IF NOT EXISTS offer_moves (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  offer_id TEXT NOT NULL, from_item INTEGER NOT NULL, to_item INTEGER NOT NULL,
  mode TEXT NOT NULL, at TEXT NOT NULL, prev TEXT NOT NULL, undone_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_moves_offer ON offer_moves(offer_id, id);
CREATE INDEX IF NOT EXISTS idx_oi_pending ON offer_items(status, out_of_scope, item_id);
CREATE INDEX IF NOT EXISTS idx_oi_status ON offer_items(item_id, status);
CREATE TABLE IF NOT EXISTS price_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  offer_id TEXT NOT NULL REFERENCES offers(id) ON DELETE CASCADE,
  observed_at TEXT NOT NULL,
  price REAL,
  currency TEXT
);
CREATE INDEX IF NOT EXISTS idx_ph_offer ON price_history(offer_id, observed_at);
CREATE TABLE IF NOT EXISTS scrape_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL DEFAULT 'running',  -- running | ok | partial | blocked | error
  pages INTEGER NOT NULL DEFAULT 0,
  found INTEGER NOT NULL DEFAULT 0,
  new_offers INTEGER NOT NULL DEFAULT 0,
  price_changes INTEGER NOT NULL DEFAULT 0,
  removed INTEGER NOT NULL DEFAULT 0,
  message TEXT,
  source TEXT NOT NULL DEFAULT 'olx'       -- which marketplace this run scanned ('olx' | 'vinted')
);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
-- permanent local copy of every approved offer: originals, JSON snapshot, raw page; incomplete ones are retried with backoff
CREATE TABLE IF NOT EXISTS archive (
  offer_id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'pending',   -- pending | complete | incomplete
  attempts INTEGER NOT NULL DEFAULT 0, next_try TEXT,
  photos_total INTEGER NOT NULL DEFAULT 0, photos_saved INTEGER NOT NULL DEFAULT 0, json_ok INTEGER NOT NULL DEFAULT 0, html_state TEXT, -- saved | gone
  bytes INTEGER NOT NULL DEFAULT 0, error TEXT, created_at TEXT NOT NULL, updated_at TEXT, completed_at TEXT
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT,
  created_at TEXT NOT NULL,
  last_ok_at TEXT,
  fail_count INTEGER NOT NULL DEFAULT 0
);
-- push channel's own cursor/throttle bookkeeping (email uses mail_log); same rules, separate state
CREATE TABLE IF NOT EXISTS push_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('alert','digest','test')),
  item_id INTEGER, day TEXT,
  created_at TEXT NOT NULL, since TEXT, until TEXT,
  offer_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,            -- sent | failed | skipped
  delivered INTEGER NOT NULL DEFAULT 0, error TEXT
);
CREATE TABLE IF NOT EXISTS mail_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('digest','alert','test')),
  item_id INTEGER,                 -- alerts only
  day TEXT,                        -- digests only: local date this digest belongs to (one per day)
  created_at TEXT NOT NULL,
  since TEXT, until TEXT,          -- cursor window covered by this mail
  offer_count INTEGER NOT NULL DEFAULT 0,
  subject TEXT, html TEXT, text TEXT,
  status TEXT NOT NULL,            -- pending | retry | sent | failed | skipped
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  sent_at TEXT,
  resend_id TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_mail_kind ON mail_log(kind, item_id, id);
CREATE INDEX IF NOT EXISTS idx_runs_item ON scrape_runs(item_id, started_at);
`;

export function openDb(path = DB_PATH): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

export const nowIso = () => new Date().toISOString();

/** Run fn inside a transaction. */
let txDepth = 0;
/** Transaction helper; re-entrant (nested calls become savepoints), so composed operations (create item + move offer) are all-or-nothing. */
export function tx<T>(db: DB, fn: () => T): T {
  const nested = txDepth > 0, name = `sp${txDepth}`;
  db.exec(nested ? `SAVEPOINT ${name}` : 'BEGIN');
  txDepth++;
  try {
    const r = fn();
    db.exec(nested ? `RELEASE ${name}` : 'COMMIT');
    return r;
  } catch (e) {
    db.exec(nested ? `ROLLBACK TO ${name}; RELEASE ${name}` : 'ROLLBACK');
    throw e;
  } finally { txDepth--; }
}

function migrate(db: DB) {
  const cols = (db.prepare('PRAGMA table_info(items)').all() as { name: string }[]).map((c) => c.name);
  for (const [c, t] of [['category_id', 'INTEGER'], ['location', 'TEXT'], ['radius_km', 'INTEGER'], ['condition', 'TEXT'], ['scope_changed_at', 'TEXT']] as const)
    if (!cols.includes(c)) db.exec(`ALTER TABLE items ADD COLUMN ${c} ${t}`);
  for (const [c, t] of [['year_min', 'INTEGER'], ['year_max', 'INTEGER'], ['year_unknown_ok', 'INTEGER NOT NULL DEFAULT 1']] as const)
    if (!cols.includes(c)) db.exec(`ALTER TABLE items ADD COLUMN ${c} ${t}`);
  const ocols = (db.prepare('PRAGMA table_info(offers)').all() as { name: string }[]).map((c) => c.name);
  if (!ocols.includes('category_id')) db.exec('ALTER TABLE offers ADD COLUMN category_id INTEGER');
  if (!ocols.includes('year')) {
    db.exec('ALTER TABLE offers ADD COLUMN year INTEGER'); db.exec('ALTER TABLE offers ADD COLUMN year_source TEXT');
    // backfill from what is already stored (structured attribute, title, explicit description statement)
    const upd = db.prepare('UPDATE offers SET year=?, year_source=? WHERE id=?');
    for (const r of db.prepare('SELECT id, title, description, params FROM offers').all() as any[]) {
      const y = parseYear({ title: r.title, description: r.description, params: JSON.parse(r.params || '{}') });
      if (y.year) upd.run(y.year, y.source, r.id);
    }
  }
  const lcols = (db.prepare('PRAGMA table_info(offer_items)').all() as { name: string }[]).map((c) => c.name);
  if (!lcols.includes('moved_from')) db.exec('ALTER TABLE offer_items ADD COLUMN moved_from INTEGER');
  if (!lcols.includes('auto')) db.exec('ALTER TABLE offer_items ADD COLUMN auto INTEGER NOT NULL DEFAULT 0');   // 1 = approved by autopilot (a manual decision resets it)
  // shortlisted: "considering buying this one", orthogonal to status (pending/approved/rejected) and to gone/out-of-scope
  if (!lcols.includes('shortlisted_at')) db.exec('ALTER TABLE offer_items ADD COLUMN shortlisted_at TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_oi_shortlist ON offer_items(item_id) WHERE shortlisted_at IS NOT NULL');
  for (const [c, t] of [['autopilot', 'INTEGER NOT NULL DEFAULT 0'], ['autopilot_paused_at', 'TEXT'], ['autopilot_note', 'TEXT']] as const) if (!cols.includes(c)) db.exec(`ALTER TABLE items ADD COLUMN ${c} ${t}`);
  if (!lcols.includes('out_of_scope')) db.exec('ALTER TABLE offer_items ADD COLUMN out_of_scope INTEGER NOT NULL DEFAULT 0');
  for (const [c, t] of [['attr_filters', 'TEXT'], ['attr_unknown_ok', 'INTEGER NOT NULL DEFAULT 0'], ['generation', 'TEXT']] as const) if (!cols.includes(c)) db.exec(`ALTER TABLE items ADD COLUMN ${c} ${t}`);
  if (!cols.includes('sort_order')) db.exec('ALTER TABLE items ADD COLUMN sort_order INTEGER');
  if (!cols.includes('muted')) db.exec('ALTER TABLE items ADD COLUMN muted INTEGER NOT NULL DEFAULT 0');
  if (!cols.includes('baseline_at')) {
    // opening snapshot = the item's first successful scan; backfill from run history
    db.exec('ALTER TABLE items ADD COLUMN baseline_at TEXT');
    db.exec(`UPDATE items SET baseline_at = (SELECT MIN(started_at) FROM scrape_runs r WHERE r.item_id = items.id AND r.status IN ('ok','partial') AND r.found > 0)`);
  }
  if (!cols.includes('vinted_enabled')) db.exec('ALTER TABLE items ADD COLUMN vinted_enabled INTEGER NOT NULL DEFAULT 0');
  if (!ocols.includes('source')) db.exec("ALTER TABLE offers ADD COLUMN source TEXT NOT NULL DEFAULT 'olx'");
  const rcols = (db.prepare('PRAGMA table_info(scrape_runs)').all() as { name: string }[]).map((c) => c.name);
  if (!rcols.includes('source')) db.exec("ALTER TABLE scrape_runs ADD COLUMN source TEXT NOT NULL DEFAULT 'olx'");
}
