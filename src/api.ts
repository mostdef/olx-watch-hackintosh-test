import { Hono } from 'hono';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { type DB, PHOTO_DIR, nowIso } from './db.ts';
import { setDecision, type Decision } from './core/ingest.ts';
import { itemSeries, itemDistribution } from './core/stats.ts';
import { recentChanges } from './core/changes.ts';
import { buildSearchUrl } from './olx/search.ts';
import { OlxClient } from './olx/client.ts';
import { scrapeItem, scrapeAll, isRunning } from './scraper.ts';
import { schedulerState } from './scheduler.ts';
import { getMailConfig, type MailConfig } from './mail/config.ts';
import { mailStatus } from './mail/service.ts';
import { buildDigest, parseSince, renderDigestHtml } from './core/digest.ts';

const RANGES: Record<string, number | null> = { '24h': 864e5, '7d': 7 * 864e5, '30d': 30 * 864e5, '90d': 90 * 864e5, '1y': 365 * 864e5, all: null };
const sinceFor = (r: string | undefined) => {
  const span = RANGES[r ?? '30d'];
  return span == null ? null : Date.now() - span;
};

const ITEM_FIELDS = ['name', 'query', 'category_path', 'search_url', 'price_min', 'price_max', 'extra_params', 'require_terms', 'exclude_terms', 'max_pages', 'enabled', 'muted'] as const;
const clean = (k: string, v: any) => {
  if (k === 'enabled' || k === 'muted') return v ? 1 : 0;
  if (k === 'max_pages') return Math.max(1, Math.min(10, Number(v) || 4));
  if (k === 'price_min' || k === 'price_max') return v === '' || v == null ? null : Number(v);
  if (typeof v === 'string') return v.trim() === '' ? null : v.trim();
  return v ?? null;
};

const offerRow = (r: any) => ({
  ...r,
  photos: JSON.parse(r.photos_local || '[]') as string[],
  remote_photos: JSON.parse(r.photos_remote || '[]') as string[],
  params: JSON.parse(r.params || '{}'),
  photos_local: undefined, photos_remote: undefined,
});

export function createApp(db: DB, client: OlxClient, mailCfg: MailConfig = getMailConfig()) {
  const app = new Hono();

  const counts = (itemId: number) => {
    const rows = db.prepare(`SELECT status, removed_at IS NOT NULL AS gone, COUNT(*) c FROM offer_items WHERE item_id=? GROUP BY 1,2`).all(itemId) as any[];
    const out = { pending: 0, approved: 0, rejected: 0, active_approved: 0, removed: 0 };
    for (const r of rows) {
      (out as any)[r.status] += r.c;
      if (r.status === 'approved' && !r.gone) out.active_approved += r.c;
      if (r.gone) out.removed += r.c;
    }
    return out;
  };
  const lastRun = (itemId: number) => db.prepare('SELECT * FROM scrape_runs WHERE item_id=? ORDER BY id DESC LIMIT 1').get(itemId) as any;
  const itemRow = (id: number) => db.prepare('SELECT * FROM items WHERE id=?').get(id) as any;

  app.get('/api/overview', (c) => {
    const range = c.req.query('range') ?? '30d';
    const since = sinceFor(range);
    const items = (db.prepare('SELECT * FROM items ORDER BY id').all() as any[]).map((it) => {
      const { series } = itemSeries(db, it.id, since);
      const withData = series.filter((p) => p.count > 0);
      const first = withData[0], last = withData[withData.length - 1];
      return {
        id: it.id, name: it.name, enabled: !!it.enabled, last_run_at: it.last_run_at,
        counts: counts(it.id), series, running: isRunning(it.id), last_run: lastRun(it.id) ?? null,
        now: last ? { min: last.min, median: last.median, avg: last.avg, count: last.count } : null,
        median_change_pct: first && last && first.median ? ((last.median! - first.median) / first.median) * 100 : null,
      };
    });
    const changes = recentChanges(db, since == null ? null : new Date(since).toISOString(), 40);
    const stats = {
      items: items.length,
      pending: items.reduce((a, i) => a + i.counts.pending, 0),
      active_approved: items.reduce((a, i) => a + i.counts.active_approved, 0),
      drops: changes.filter((x) => x.delta < 0).length,
      rises: changes.filter((x) => x.delta > 0).length,
    };
    return c.json({ range, items, changes, stats, scheduler: { ...schedulerState(db), mail: mailStatus(db, mailCfg) } });
  });

  // --- machine-readable endpoints (the app itself never sends anything) ---
  app.get('/api/digest', (c) => {
    try { return c.json(buildDigest(db, parseSince(c.req.query('since')), c.req.query('item') ? Number(c.req.query('item')) : undefined)); }
    catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });
  app.get('/api/digest.html', (c) => {
    try {
      const d = buildDigest(db, parseSince(c.req.query('since')), c.req.query('item') ? Number(c.req.query('item')) : undefined);
      return c.html(renderDigestHtml(d, { hideEmpty: c.req.query('hide_empty') === '1' }));
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });
  app.get('/api/new', (c) => {
    try {
      const d = buildDigest(db, parseSince(c.req.query('since')));
      return c.json({ since: d.since, generated_at: d.generated_at, count: d.totals.new_offers, offers: d.items.flatMap((i) => i.new_offers.map((o) => ({ ...o, item_id: i.id, item_name: i.name }))) });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.get('/api/status', (c) => c.json({ ...schedulerState(db), mail: mailStatus(db, mailCfg) }));

  app.post('/api/items', async (c) => {
    const b = await c.req.json();
    if (!b.name?.trim() || !(b.query?.trim() || b.search_url?.trim())) return c.json({ error: 'name and query (or search URL) required' }, 400);
    const vals = ITEM_FIELDS.map((k) => clean(k, b[k] ?? (k === 'enabled' ? 1 : null)));
    if (!vals[1]) vals[1] = b.name.trim();
    try { buildSearchUrl({ query: String(vals[1]), search_url: b.search_url }); } catch (e) { return c.json({ error: (e as Error).message }, 400); }
    const r = db.prepare(`INSERT INTO items (${ITEM_FIELDS.join(',')}, created_at) VALUES (${ITEM_FIELDS.map(() => '?').join(',')}, ?)`).run(...(vals as any), nowIso());
    return c.json({ id: Number(r.lastInsertRowid) }, 201);
  });

  app.patch('/api/items/:id', async (c) => {
    const id = Number(c.req.param('id'));
    if (!itemRow(id)) return c.json({ error: 'not found' }, 404);
    const b = await c.req.json();
    const keys = ITEM_FIELDS.filter((k) => k in b);
    const merged = { ...itemRow(id), ...Object.fromEntries(keys.map((k) => [k, clean(k, b[k])])) };
    try { buildSearchUrl(merged); } catch (e) { return c.json({ error: (e as Error).message }, 400); }
    if (keys.length) db.prepare(`UPDATE items SET ${keys.map((k) => k + '=?').join(',')} WHERE id=?`).run(...(keys.map((k) => clean(k, b[k])) as any), id);
    return c.json({ ok: true });
  });

  app.delete('/api/items/:id', (c) => {
    db.prepare('DELETE FROM items WHERE id=?').run(Number(c.req.param('id')));
    return c.json({ ok: true });
  });

  app.get('/api/items/:id', (c) => {
    const id = Number(c.req.param('id'));
    const it = itemRow(id);
    if (!it) return c.json({ error: 'not found' }, 404);
    const range = c.req.query('range') ?? '30d';
    const { series, lines } = itemSeries(db, id, sinceFor(range));
    const runs = db.prepare('SELECT * FROM scrape_runs WHERE item_id=? ORDER BY id DESC LIMIT 8').all(id);
    return c.json({
      item: it, searchUrl: buildSearchUrl(it), counts: counts(id), series, lines, runs, running: isRunning(id),
      changes: recentChanges(db, null, 15, id), distribution: itemDistribution(db, id),
    });
  });

  app.get('/api/items/:id/offers', (c) => {
    const id = Number(c.req.param('id'));
    const view = c.req.query('view') ?? 'pending';
    const where = view === 'removed' ? `oi.removed_at IS NOT NULL AND oi.status != 'rejected'` : `oi.status = ?` + (view === 'approved' ? ' AND oi.removed_at IS NULL' : '');
    const sql = `SELECT o.*, oi.status, oi.decided_at, oi.removed_at, oi.first_seen AS item_first_seen,
        (SELECT price FROM price_history WHERE offer_id=o.id ORDER BY observed_at ASC LIMIT 1) AS first_price,
        (SELECT COUNT(*) FROM price_history WHERE offer_id=o.id) AS observations
      FROM offer_items oi JOIN offers o ON o.id=oi.offer_id WHERE oi.item_id=? AND ${where}
      ORDER BY oi.first_seen DESC, o.id DESC LIMIT 500`;
    const rows = (view === 'removed' ? db.prepare(sql).all(id) : db.prepare(sql).all(id, view)) as any[];
    return c.json(rows.map((r) => { const o = offerRow(r); delete o.description; return o; }));
  });

  app.post('/api/items/:id/offers/:oid/decision', async (c) => {
    const { status } = await c.req.json();
    if (!['pending', 'approved', 'rejected'].includes(status)) return c.json({ error: 'bad status' }, 400);
    const ok = setDecision(db, Number(c.req.param('id')), c.req.param('oid'), status as Decision);
    return ok ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
  });

  // bulk: {ids:[...], status}
  app.post('/api/items/:id/decisions', async (c) => {
    const { ids, status } = await c.req.json();
    if (!Array.isArray(ids) || !['pending', 'approved', 'rejected'].includes(status)) return c.json({ error: 'bad request' }, 400);
    let n = 0;
    for (const oid of ids) if (setDecision(db, Number(c.req.param('id')), String(oid), status)) n++;
    return c.json({ ok: true, n });
  });

  app.get('/api/offers/:id', (c) => {
    const row = db.prepare('SELECT * FROM offers WHERE id=?').get(c.req.param('id')) as any;
    if (!row) return c.json({ error: 'not found' }, 404);
    const history = db.prepare('SELECT observed_at AS t, price, currency FROM price_history WHERE offer_id=? ORDER BY observed_at').all(row.id);
    const baselines = (db.prepare('SELECT DISTINCT i.baseline_at b FROM offer_items oi JOIN items i ON i.id=oi.item_id WHERE oi.offer_id=? AND i.baseline_at IS NOT NULL').all(row.id) as any[]).map((r) => r.b);
    const links = db.prepare(`SELECT oi.item_id, i.name AS item_name, oi.status, oi.decided_at, oi.first_seen, oi.last_seen, oi.removed_at
      FROM offer_items oi JOIN items i ON i.id=oi.item_id WHERE oi.offer_id=?`).all(row.id);
    return c.json({ offer: offerRow(row), history, links, baselines });
  });

  let bg: Promise<unknown> | null = null;
  app.post('/api/scrape', (c) => {
    if (bg) return c.json({ started: false, reason: 'a scrape is already running' }, 409);
    bg = scrapeAll(db, client).catch(() => {}).finally(() => { bg = null; });
    return c.json({ started: true }, 202);
  });
  app.post('/api/items/:id/scrape', (c) => {
    const id = Number(c.req.param('id'));
    if (!itemRow(id)) return c.json({ error: 'not found' }, 404);
    if (isRunning(id)) return c.json({ started: false, reason: 'already running' }, 409);
    scrapeItem(db, client, id).catch(() => {});
    return c.json({ started: true }, 202);
  });

  // local photos
  app.get('/photos/*', async (c) => {
    const rel = normalize(decodeURIComponent(c.req.path.replace(/^\/photos\//, '')));
    const abs = resolve(join(PHOTO_DIR, rel));
    if (!abs.startsWith(PHOTO_DIR + '/')) return c.text('forbidden', 403);
    try {
      const data = await readFile(abs);
      return new Response(data, { headers: { 'content-type': MIME[extname(abs)] ?? 'image/jpeg', 'cache-control': 'public, max-age=31536000, immutable' } });
    } catch { return c.text('not found', 404); }
  });

  // static UI
  const PUB = resolve('public');
  app.get('*', async (c) => {
    const p = c.req.path === '/' ? '/index.html' : c.req.path;
    const abs = resolve(join(PUB, normalize(p)));
    if (!abs.startsWith(PUB)) return c.text('forbidden', 403);
    try {
      return new Response(await readFile(abs), { headers: { 'content-type': MIME[extname(abs)] ?? 'application/octet-stream', 'cache-control': 'no-cache' } });
    } catch { return c.text('not found', 404); }
  });
  return app;
}

const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.woff2': 'font/woff2' };
