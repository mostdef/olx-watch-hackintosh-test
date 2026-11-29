import { Hono } from 'hono';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { gzip, brotliCompress, constants } from 'node:zlib';
import { promisify } from 'node:util';
import { readdirSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { type DB, PHOTO_DIR, nowIso } from './db.ts';
import { setDecision, setShortlist, flagOutOfScope, type Decision } from './core/ingest.ts';
import { itemSeries, itemDistribution } from './core/stats.ts';
import { recentChanges } from './core/changes.ts';
import { buildSearchUrl, parseSearchUrl, scopeReason, scopeReasonEx } from './olx/search.ts';
import { cleanAttrFilters, attributesCachedSync, loadAttributes, ATTR_KEYS } from './olx/attributes.ts';
import { generationsFor } from './olx/generations.ts';
import { scopeAttrCtx } from './core/attrscope.ts';
import { backlogCandidates, approveBacklog, logAutopilot } from './core/autopilot.ts';
import { CategoryIndex, loadCategories } from './olx/categories.ts';
import { parseListingPage, smallPhotoUrl } from './olx/parse.ts';
import { supportsYear, YEAR_PREFIXES } from './olx/capabilities.ts';
import { OlxClient } from './olx/client.ts';
import { scrapeItem, scrapeAll, isRunning, photoQueueSize, runningItems } from './scraper.ts';
import { VintedClient } from './vinted/client.ts';
import { scrapeItemVinted, scrapeAllVinted, isRunningVinted, runningVintedItems, vintedPhotoQueueSize } from './vinted/scraper.ts';
import { scanActive, scanSession, scanStream } from './core/scanlog.ts';
import { schedulerState } from './scheduler.ts';
import { ensureThumb, THUMB_DIR } from './photos.ts';
import { health, healthReport } from './health.ts';
import { log } from './log.ts';
import { pendingCount, pendingBreakdown, PENDING_SQL } from './core/alerts.ts';
import { dataVersion, bump } from './core/version.ts';
// @ts-ignore shared plain-JS module (also used by the browser)
import { normalizeSort } from '../public/sorts.js';
import { archiveDir, archivedPhotos, archiveStats, enqueueArchive, runArchiveWorker } from './archive.ts';
import { ARCHIVE_DIR, tx } from './db.ts';
import { backupStatus } from './backup.ts';
import { moveOffer, undoMove, moveTargets, MoveError } from './core/moves.ts';
import { orderBy, customOrder, setItemOrder, resetItemOrder, OrderError } from './core/order.ts';
import { getPushConfig, pushStatus, saveSubscription, removeSubscription, sendTestPush, validateSubscription, type PushDeps } from './push/service.ts';
import { getMailConfig, type MailConfig } from './mail/config.ts';
import { mailStatus } from './mail/service.ts';
import { buildDigest, parseSince, renderDigestHtml } from './core/digest.ts';
import { installTiming } from './timing.ts';
import { diagDoors } from './diaglite.ts';

const RANGES: Record<string, number | null> = { '24h': 864e5, '7d': 7 * 864e5, '30d': 30 * 864e5, '90d': 90 * 864e5, '1y': 365 * 864e5, all: null };
const sinceFor = (r: string | undefined) => {
  const span = RANGES[r ?? '30d'];
  return span == null ? null : Date.now() - span;
};

const ITEM_FIELDS = ['name', 'query', 'category_id', 'category_path', 'location', 'radius_km', 'condition', 'search_url', 'price_min', 'price_max', 'year_min', 'year_max', 'year_unknown_ok', 'attr_filters', 'attr_unknown_ok', 'generation', 'extra_params', 'require_terms', 'exclude_terms', 'max_pages', 'enabled', 'muted', 'autopilot', 'vinted_enabled'] as const;
// edits to these change *which offers belong to the item*
const SCOPE_FIELDS = ['query', 'category_path', 'location', 'radius_km', 'condition', 'search_url', 'price_min', 'price_max', 'year_min', 'year_max', 'year_unknown_ok', 'attr_filters', 'attr_unknown_ok', 'extra_params', 'require_terms', 'exclude_terms'] as const;
const clean = (k: string, v: any) => {
  if (k === 'enabled' || k === 'muted' || k === 'autopilot' || k === 'vinted_enabled') return v === true || v === 1 || v === '1' || (k !== 'autopilot' && k !== 'vinted_enabled' && !!v) ? 1 : 0;
  if (k === 'attr_filters') { const c = cleanAttrFilters(v); return c ? JSON.stringify(c) : null; }
  if (k === 'attr_unknown_ok') return v === 1 || v === true || v === '1' ? 1 : 0;
  if (k === 'generation') return typeof v === 'string' && v.trim() ? v.trim().slice(0, 60) : null;
  if (k === 'year_unknown_ok') return v === 0 || v === false || v === '0' ? 0 : 1;
  if (k === 'year_min' || k === 'year_max') return v === '' || v == null || Number.isNaN(Number(v)) ? null : Math.round(Number(v));
  if (k === 'max_pages') return Math.max(1, Math.min(10, Number(v) || 4));
  if (k === 'price_min' || k === 'price_max' || k === 'radius_km' || k === 'category_id') return v === '' || v == null || Number.isNaN(Number(v)) ? null : Number(v);
  if (k === 'condition') return v === 'new' || v === 'used' ? v : null;
  if (k === 'category_path' && typeof v === 'string') return v.replace(/^\/+|\/+$/g, '').trim() || null;
  if (typeof v === 'string') return v.trim() === '' ? null : v.trim();
  return v ?? null;
};

const offerRow = (r: any) => ({
  ...r,
  photos: JSON.parse(r.photos_local || '[]') as string[],
  remote_photos: (JSON.parse(r.photos_remote || '[]') as string[]),
  params: JSON.parse(r.params || '{}'),
  photos_local: undefined, photos_remote: undefined,
});

export function createApp(db: DB, client: OlxClient, mailCfg: MailConfig = getMailConfig(), push: PushDeps = { cfg: getPushConfig() }, vintedClient: VintedClient = new VintedClient()) {
  const app = new Hono();
  installTiming(app, db);   // real-device load telemetry + per-request log (first, so it sees every request)

  // request timing: log anything slower than 1 s; hard 25 s ceiling so a stuck handler can't hang a client forever
  app.use('*', async (c, next) => {
    const t0 = Date.now(); health.counters.requests++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((r) => { timer = setTimeout(() => r('timeout'), 25_000); });
    const res = await Promise.race([next().then(() => 'done' as const), timeout]);
    clearTimeout(timer);
    const ms = Date.now() - t0;
    if (ms > 1000) { health.counters.slowRequests++; log('warn', 'slow request', { method: c.req.method, path: c.req.path, ms, status: c.res?.status }); }
    if (res === 'timeout') { log('error', 'request timed out', { path: c.req.path }); return c.text('timeout', 503); }
  });

  // compress JSON API responses (lists were 250 KB uncompressed on a slow link)
  app.use('/api/*', async (c, next) => {
    await next();
    const res = c.res; const ae = c.req.header('accept-encoding') ?? '';
    if (!res || res.headers.get('content-encoding') || !/json/.test(res.headers.get('content-type') ?? '') || c.req.path.startsWith('/api/diag') || !/\b(br|gzip)\b/.test(ae)) return;
    const raw = Buffer.from(await res.arrayBuffer());
    if (c.req.method === 'GET' && res.status === 200 && !/^\/api\/(push|digest)/.test(c.req.path)) {          // validators: repeat requests become tiny 304s
      const etag = `"${createHash('sha1').update(raw).digest('hex').slice(0, 16)}"`;
      const h0 = new Headers(res.headers); h0.set('etag', etag); h0.set('cache-control', h0.get('cache-control') ?? 'no-cache');
      if (c.req.header('if-none-match') === etag) { c.res = new Response(null, { status: 304, headers: { etag, 'cache-control': 'no-cache' } }); return; }
      c.res = new Response(raw, { status: 200, headers: h0 });
    }
    if (raw.length < 1024) { if (c.res === res) c.res = new Response(raw, { status: res.status, headers: res.headers }); return; } // body was consumed: always hand back a fresh response
    const useBr = /\bbr\b/.test(ae); const body = useBr ? await br(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }) : await gz(raw);
    const h = new Headers(c.res.headers); h.set('content-encoding', useBr ? 'br' : 'gzip'); h.set('vary', 'Accept-Encoding'); h.delete('content-length');
    c.res = new Response(body as unknown as BodyInit, { status: res.status, headers: h });
  });

  // cheap liveness/health probe: no heavy DB work
  app.get('/healthz', (c) => c.json(healthReport(db, { photoQueue: photoQueueSize(), vintedPhotoQueue: vintedPhotoQueueSize(), mail: mailStatus(db, mailCfg), scanRunning: runningItems(), vintedScanRunning: runningVintedItems(), archive: archiveStats(db), backup: backupStatus(db) })));

  const counts = (itemId: number) => {
    const rows = db.prepare(`SELECT status, removed_at IS NOT NULL AS gone, out_of_scope AS oos, COUNT(*) c FROM offer_items WHERE item_id=? GROUP BY 1,2,3`).all(itemId) as any[];
    const out = { pending: 0, approved: 0, rejected: 0, active_approved: 0, removed: 0, out_of_scope: 0 };
    for (const r of rows) {
      if (r.oos && r.status !== 'rejected') { out.out_of_scope += r.c; continue; }
      (out as any)[r.status] += r.c;
      if (r.status === 'approved' && !r.gone) out.active_approved += r.c;
      if (r.gone) out.removed += r.c;
    }
    (out as any).auto = (db.prepare(`SELECT COUNT(*) c FROM offer_items WHERE item_id=? AND auto=1 AND status='approved' AND out_of_scope=0 AND removed_at IS NULL`).get(itemId) as any).c;
    // shortlisted: "considering buying this one" — orthogonal to status/gone/out-of-scope, so counted on its own
    (out as any).shortlisted = (db.prepare(`SELECT COUNT(*) c FROM offer_items WHERE item_id=? AND shortlisted_at IS NOT NULL`).get(itemId) as any).c;
    return out;
  };
  const lastRun = (itemId: number) => db.prepare('SELECT * FROM scrape_runs WHERE item_id=? ORDER BY id DESC LIMIT 1').get(itemId) as any;
  const itemRow = (id: number) => db.prepare('SELECT * FROM items WHERE id=?').get(id) as any;

  const ovCache = new Map<string, { ver: number; at: number; body: string }>();
  app.get('/api/overview', (c) => {
    const key = c.req.query('range') ?? '30d', hit = ovCache.get(key);
    if (hit && hit.ver === dataVersion() && Date.now() - hit.at < 60_000) return new Response(hit.body, { headers: { 'content-type': 'application/json; charset=UTF-8' } });
    const res = overviewBody(c.req.query('range') ?? '30d');
    ovCache.set(key, { ver: dataVersion(), at: Date.now(), body: res });
    return new Response(res, { headers: { 'content-type': 'application/json; charset=UTF-8' } });
  });
  const overviewBody = (rangeArg: string): string => {
    const c = { req: { query: (k: string) => (k === 'range' ? rangeArg : undefined) } };
    const range = c.req.query('range') ?? '30d';
    const since = sinceFor(range);
    const items = (db.prepare(`SELECT * FROM items ORDER BY ${orderBy(db, 'id')}`).all() as any[]).map((it) => {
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
      pending: pendingCount(db), pending_breakdown: pendingBreakdown(db),
      active_approved: items.reduce((a, i) => a + i.counts.active_approved, 0),
      drops: changes.filter((x) => x.delta < 0).length,
      rises: changes.filter((x) => x.delta > 0).length,
    };
    return JSON.stringify({ range, order_custom: customOrder(db), items, changes, stats, scheduler: { ...schedulerState(db), mail: mailStatus(db, mailCfg) } });
  };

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

  // connection diagnostics: incompressible test payloads of a chosen size (see /diag.html)
  app.get('/api/diag/payload', (c) => {
    const kb = Math.max(1, Math.min(2048, Number(c.req.query('kb')) || 5));
    return new Response(randomBytes(kb * 1024), { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'content-encoding': 'identity' } });
  });

  // ---- network test (see /diag.html): tiny ping, upload sink, a real photo sample, and a ring buffer of client-reported measurements ----
  app.get('/api/diag/doors', (c) => c.json({ doors: diagDoors(mailCfg.baseUrl) }, 200, { 'cache-control': 'no-store' }));   // the A/B addresses for the network test (empty when the diagnosis listener is off)
  app.get('/api/diag/ping', (c) => new Response(null, { status: 204, headers: { 'cache-control': 'no-store', 'server-timing': `app;dur=0` } }));
  app.post('/api/diag/echo', async (c) => { const t0 = performance.now(); const n = (await c.req.arrayBuffer()).byteLength; return c.json({ bytes: n, server_ms: Math.round(performance.now() - t0) }, 200, { 'cache-control': 'no-store' }); });
  app.get('/api/diag/sample', (c) => {  // one real offer with local photos: URLs of each photo size, to time real image fetches
    const r = db.prepare(`SELECT photos_local FROM offers WHERE photos_local != '[]' ORDER BY RANDOM() LIMIT 1`).get() as any;
    const f = r ? (JSON.parse(r.photos_local) as string[])[0] : null; if (!f) return c.json({ sample: null }, 200, { 'cache-control': 'no-store' });
    const stem = f.replace(/\.[a-z0-9]+$/i, '');
    return c.json({ sample: { small: `/thumbs/${stem}.s.jpg`, thumb: `/thumbs/${stem}.jpg`, deck: `/thumbs/${stem}.d.jpg`, medium: `/thumbs/${stem}.m.jpg` } }, 200, { 'cache-control': 'no-store' });
  });
  const NETLOG_KEY = 'netlog', NETLOG_MAX = 200;
  const netlog = (): any[] => { try { return JSON.parse((db.prepare('SELECT value v FROM kv WHERE key=?').get(NETLOG_KEY) as any)?.v ?? '[]'); } catch { return []; } };
  app.get('/api/netlog', (c) => c.json(netlog().slice(-Math.max(1, Math.min(NETLOG_MAX, Number(c.req.query('n')) || 20))).reverse(), 200, { 'cache-control': 'no-store' }));
  app.post('/api/netlog', async (c) => {
    const raw = await c.req.text(); if (raw.length > 8000) return c.json({ error: 'too big' }, 413);
    let b: any; try { b = JSON.parse(raw); } catch { return c.json({ error: 'bad json' }, 400); }
    const num = (v: any) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
    const e: Record<string, any> = { at: nowIso(), kind: b.kind === 'session' ? 'session' : 'test', network: ['wifi', 'mobile', 'unknown'].includes(b.network) ? b.network : 'unknown', ua: String(c.req.header('user-agent') ?? '').slice(0, 120) };
    for (const k of ['rtt_min', 'rtt_med', 'rtt_max', 'rtt_jitter', 'ttfb_med', 'connect_ms', 'tls_ms', 'dl100_mbps', 'dl500_mbps', 'dl2000_mbps', 'ul100_mbps', 'par12_max_ms', 'par12_med_ms', 'thumb_ms', 'medium_ms', 'thumb_kb', 'medium_kb', 'deck_ms', 'deck_kb', 'api_med_ms', 'api_p90_ms', 'api_n', 'img_med_ms', 'img_n', 'nav_ttfb_ms', 'nav_dom_ms', 'nav_load_ms', 'inbox_screen_ms', 'inbox_screen_kb', 'dash_screen_ms', 'dash_screen_kb', 'deck_screen_ms', 'deck_screen_kb', 'ladder_stall_kb', 'fails']) if (num(b[k]) != null) e[k] = num(b[k]);
    if (typeof b.protocol === 'string') e.protocol = b.protocol.slice(0, 12);
    if (typeof b.note === 'string') e.note = b.note.slice(0, 200);
    const all = netlog(); all.push(e); const keep = all.slice(-NETLOG_MAX);
    db.prepare('INSERT INTO kv (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(NETLOG_KEY, JSON.stringify(keep));
    return c.json({ ok: true, n: keep.length });
  });

  // ---- archive: everything approved, kept forever (incl. offers gone from OLX) ----
  app.get('/api/archive/status', (c) => c.json({ ...archiveStats(db), backup: backupStatus(db) }));
  app.get('/api/archive', (c) => {
    const q = (k: string) => c.req.query(k);
    const limit = Math.max(1, Math.min(100, Number(q('limit')) || 24)), offset = Math.max(0, Number(q('offset')) || 0);
    const where: string[] = []; const args: any[] = [];
    if (q('item')) { where.push('EXISTS (SELECT 1 FROM offer_items x WHERE x.offer_id=o.id AND x.status=\'approved\' AND x.item_id=?)'); args.push(Number(q('item'))); }
    if (q('q')) { where.push('(o.title LIKE ? OR o.description LIKE ? OR o.location LIKE ?)'); const l = `%${q('q')!.replace(/[%_]/g, '')}%`; args.push(l, l, l); }
    const having: string[] = [];
    if (q('state') === 'active') having.push('SUM(oi.removed_at IS NULL) > 0'); else if (q('state') === 'gone') having.push('SUM(oi.removed_at IS NULL) = 0');
    const asort = normalizeSort(q('sort'), { yearCap: true, itemOnly: false });   // 'discount' needs a single item median: not offered here
    const order = ({ new: 'MIN(oi.decided_at) DESC', old: 'MIN(oi.decided_at) ASC', price_asc: '(last_price IS NULL), last_price ASC', price_desc: '(last_price IS NULL), last_price DESC', drop: '(chg IS NULL), chg ASC',
      changed: '(chg_at IS NULL), chg_at DESC', year_desc: '(o.year IS NULL), o.year DESC', year_asc: '(o.year IS NULL), o.year ASC', title: 'o.title COLLATE NOCASE ASC' } as Record<string, string>)[asort as string] ?? 'MIN(oi.decided_at) DESC';
    const base = `FROM offers o JOIN offer_items oi ON oi.offer_id=o.id AND oi.status='approved' JOIN items i ON i.id=oi.item_id LEFT JOIN archive a ON a.offer_id=o.id ${where.length ? 'WHERE ' + where.join(' AND ') : ''} GROUP BY o.id ${having.length ? 'HAVING ' + having.join(' AND ') : ''}`;
    const total = (db.prepare(`SELECT COUNT(*) c FROM (SELECT o.id ${base})`).get(...args) as any).c as number;
    const rows = db.prepare(`SELECT o.id, o.title, o.currency, o.location, o.year, o.first_seen, o.last_seen, o.photos_local, o.photos_remote, o.source, a.status AS astatus, a.photos_saved, a.photos_total,
        group_concat(DISTINCT i.name) AS items, MAX(oi.removed_at) AS gone_at, SUM(oi.removed_at IS NULL) AS live_links, MIN(oi.decided_at) AS approved_at,
        (SELECT price FROM price_history WHERE offer_id=o.id AND price IS NOT NULL ORDER BY observed_at DESC LIMIT 1) AS last_price,
        (SELECT price FROM price_history WHERE offer_id=o.id AND price IS NOT NULL ORDER BY observed_at ASC LIMIT 1) AS first_price,
        ((SELECT price FROM price_history WHERE offer_id=o.id AND price IS NOT NULL ORDER BY observed_at DESC LIMIT 1) * 1.0 / NULLIF((SELECT price FROM price_history WHERE offer_id=o.id AND price IS NOT NULL ORDER BY observed_at ASC LIMIT 1), 0) - 1) AS chg,
        ${CHG_AT} AS chg_at
      ${base} ORDER BY ${order}, MIN(oi.decided_at) DESC, o.id DESC LIMIT ${limit} OFFSET ${offset}`).all(...args) as any[];
    const list = rows.map((r) => { const l: string[] = JSON.parse(r.photos_local || '[]'), rm: string[] = JSON.parse(r.photos_remote || '[]'); const ap = archivedPhotos(r.id); const { photos_local, photos_remote, ...rest } = r;
      return { ...rest, gone: r.live_links === 0, items: String(r.items ?? '').split(','), photo: ap[0] ? `${r.id}/${ap[0]}` : l[0] ?? null, remote: rm[0] ? rm[0] : null, photo_count: Math.max(ap.length, l.length, rm.length) }; });
    c.header('x-total-count', String(total));
    return c.json(list);
  });
  app.post('/api/export', async (c) => {
    const b = await c.req.json().catch(() => ({})); const { exportArchive } = await import('./export.ts');
    try { const r = await exportArchive(db, { itemId: b.item ? Number(b.item) : undefined, zip: !!b.zip }); return c.json(r); } catch (e) { return c.json({ error: (e as Error).message }, 500); }
  });
  app.post('/api/backup', async (c) => { const { runBackup } = await import('./backup.ts'); try { return c.json(await runBackup(db)); } catch (e) { return c.json({ error: (e as Error).message }, 500); } });

  /** Create a new tracked item and move the offer into it in ONE transaction: if either step fails nothing is left behind. */
  app.post('/api/items/:id/offers/:oid/move-new', async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const v = await validate(b.item ?? {}, null, null);
    if (!('m' in v)) return c.json({ error: v.error }, v.status);
    const vm = v.m!; const from = Number(c.req.param('id')), oid = c.req.param('oid');
    if (!db.prepare('SELECT 1 FROM offer_items WHERE item_id=? AND offer_id=?').get(from, oid)) return c.json({ error: 'Offer is not linked to the source item.' }, 404);
    const keys = ITEM_FIELDS.filter((k) => k in vm);
    try {
      const out = tx(db, () => {
        const r = db.prepare(`INSERT INTO items (${keys.join(',')}, created_at) VALUES (${keys.map(() => '?').join(',')}, ?)`).run(...(keys.map((k) => vm[k]) as any), nowIso());
        const newId = Number(r.lastInsertRowid);
        const mv = moveOffer(db, { from, to: newId, offerId: oid, mode: b.mode === 'pending' ? 'pending' : 'keep' });
        return { newId, mv };
      });
      bump(); queueScan(out.newId);   // opening-snapshot scan for the new list; the moved offer is already in it
      return c.json({ ok: true, move_id: out.mv.id, status: out.mv.status, item_id: out.newId, item_name: vm.name, to_item: out.newId, to_name: vm.name }, 201);
    } catch (e) { if (e instanceof MoveError) return c.json({ error: e.message }, e.status as 400); throw e; }
  });

  // light item list for jump menus (name + pending count)
  app.get('/api/items-lite', (c) => c.json((db.prepare(`SELECT id, name FROM items ORDER BY ${orderBy(db, 'name')}`).all() as any[]).map((i) => ({ ...i, pending: counts(i.id).pending }))));

  // ---- move an offer to a sibling item (+ undo) ----
  app.get('/api/items/:id/move-targets', (c) => c.json(moveTargets(db, Number(c.req.param('id')))));
  app.post('/api/items/:id/offers/:oid/move', async (c) => {
    const b = await c.req.json().catch(() => ({}));
    try {
      const r = moveOffer(db, { from: Number(c.req.param('id')), to: Number(b.to_item), offerId: c.req.param('oid'), mode: b.mode ?? 'keep' });
      const to = itemRow(Number(b.to_item));
      return c.json({ ok: true, move_id: r.id, status: r.status, to_item: to.id, to_name: to.name });
    } catch (e) { if (e instanceof MoveError) return c.json({ error: e.message }, e.status as 400); throw e; }
  });
  app.post('/api/moves/:id/undo', (c) => {
    try { return c.json({ ok: true, ...undoMove(db, Number(c.req.param('id'))) }); }
    catch (e) { if (e instanceof MoveError) return c.json({ error: e.message }, e.status as 404); throw e; }
  });

  // Consistency check: every endpoint that shows a pending number, compared with a direct SQL count (rule: see PENDING_SQL in core/alerts.ts)
  const countsCheck = async () => {
    const get = async (u: string) => (await app.request(u, { headers: { 'cache-control': 'no-cache' } })).json() as Promise<any>;
    const sql = (db.prepare(`SELECT COUNT(*) c FROM offer_items WHERE status='pending' AND out_of_scope=0`).get() as any).c as number;
    const [ov, badge, inbox, lite] = await Promise.all([get('/api/overview?range=30d'), get('/api/badge'), get('/api/inbox'), get('/api/items-lite')]);
    const perItem = (db.prepare('SELECT id FROM items').all() as any[]).reduce((a, i) => a + counts(i.id).pending, 0);
    const parts = { sql, overview_tile: ov.stats.pending, overview_items: ov.items.reduce((a: number, i: any) => a + i.counts.pending, 0), badge: badge.count, inbox: inbox.total, items_lite: lite.reduce((a: number, i: any) => a + i.pending, 0), per_item: perItem };
    const br = pendingBreakdown(db);
    return { consistent: Object.values(parts).every((v) => v === sql), pending: sql, parts, out_of_scope_not_counted: br.out_of_scope, gone_in_scope: br.gone_in_scope, rule: 'pending = status pending and in scope (out-of-scope offers are not counted; gone offers still are)' };
  };
  app.get('/api/counts-check', async (c) => c.json(await countsCheck()));
  // Settings in ONE request (the page used to need five, and any single stalled one blanked it on a mobile link). Every part is computed
  // independently: a failing part becomes { error } and the others still arrive. Memoised briefly per data version.
  let settingsMemo: { ver: number; at: number; body: any } | null = null;
  app.get('/api/settings/summary', async (c) => {
    if (c.req.query('fresh') === undefined && settingsMemo && settingsMemo.ver === dataVersion() && Date.now() - settingsMemo.at < 5000) return c.json(settingsMemo.body);
    const part = async (fn: () => any) => { try { return await fn(); } catch (e) { log('warn', 'settings summary part failed', { error: String(e) }); return { error: (e as Error).message || 'failed' }; } };
    const ver = dataVersion();
    const body = { at: nowIso(), status: await part(() => ({ mail: mailStatus(db, mailCfg) })), badge: await part(() => ({ count: pendingCount(db) })),
      archive: await part(() => ({ ...archiveStats(db), backup: backupStatus(db) })), push: await part(() => pushStatus(db, push.cfg)), counts: await part(countsCheck) };
    settingsMemo = { ver, at: Date.now(), body };
    return c.json(body);
  });
  // badge / inbox number: pending offers awaiting review (identical to the Inbox count)
  app.get('/api/badge', (c) => c.json({ count: pendingCount(db) }));
  app.get('/api/push/status', (c) => c.json(pushStatus(db, push.cfg)));
  app.post('/api/push/subscribe', async (c) => {
    if (!push.cfg.configured) return c.json({ error: 'push is not configured on the server' }, 503);
    try { saveSubscription(db, validateSubscription((await c.req.json()).subscription), c.req.header('user-agent') ?? ''); return c.json({ ok: true }); }
    catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });
  app.post('/api/push/unsubscribe', async (c) => c.json({ ok: removeSubscription(db, String((await c.req.json().catch(() => ({}))).endpoint ?? '')) }));
  app.post('/api/push/test', async (c) => { const r = await sendTestPush(db, push); return c.json(r, r.ok ? 200 : 502); });

  app.get('/api/status', (c) => c.json({ ...schedulerState(db), mail: mailStatus(db, mailCfg) }));

  /** Shared validation for create/edit. Returns an error response or the cleaned field map. */
  const validate = async (b: any, base: any | null, selfId: number | null) => {
    const m: Record<string, any> = base ? { ...base } : {};
    for (const k of ITEM_FIELDS) if (k in b || !base) m[k] = clean(k, k in b ? b[k] : k === 'enabled' ? 1 : null);
    if (!m.name) return { status: 400 as const, error: 'Give the item a name.' };
    if (!m.query && !m.search_url) return { status: 400 as const, error: 'Enter some search words.' };
    if (!m.query) m.query = m.name;
    const dup = db.prepare('SELECT id FROM items WHERE LOWER(name)=LOWER(?) AND id IS NOT ?').get(m.name, selfId) as any;
    if (dup) return { status: 409 as const, error: `An item named “${m.name}” already exists.` };
    if (m.category_id && !m.category_path) { const idx = new CategoryIndex((await loadCategories(client)).list); m.category_path = idx.byId.get(m.category_id)?.path ?? null; }
    if (!m.location) m.radius_km = null;
    if (!supportsYear(m.category_path)) { m.year_min = null; m.year_max = null; } // the year filter exists only where OLX has it
    if (m.attr_filters) { const known = attributesCachedSync(m.category_id); const f = cleanAttrFilters(m.attr_filters) ?? {}; if (known.length) for (const k of Object.keys(f)) if (!known.some((a) => a.key === k)) delete f[k]; m.attr_filters = Object.keys(f).length ? JSON.stringify(f) : null; }   // attributes exist per category: drop ones this category does not have
    if (!m.attr_filters) { m.attr_unknown_ok = 0; }
    if (m.year_min == null && m.year_max == null) m.generation = null;
    if (m.year_min != null && m.year_max != null && m.year_min > m.year_max) return { status: 400 as const, error: 'Year from is later than year to.' };
    for (const y of [m.year_min, m.year_max]) if (y != null && (y < 1900 || y > new Date().getFullYear() + 1)) return { status: 400 as const, error: 'Year of production must be between 1900 and next year.' };
    if (m.price_min != null && m.price_max != null && m.price_min > m.price_max) return { status: 400 as const, error: 'Min price is higher than max price.' };
    try { buildSearchUrl(m as any); } catch (e) { return { status: 400 as const, error: (e as Error).message }; }
    return { m };
  };

  const queueScan = (id: number) => {
    scrapeItem(db, client, id).catch(() => {});
    if ((itemRow(id) as any)?.vinted_enabled) scrapeItemVinted(db, vintedClient, id).catch(() => {});
  };

  // owner-defined item order (Dashboard drag & drop): replace the whole order / go back to the standard order
  app.post('/api/items/order', async (c) => {
    const b = await c.req.json().catch(() => null);
    try { return c.json({ ok: true, n: setItemOrder(db, b?.ids) }); } catch (e) { if (e instanceof OrderError) return c.json({ error: e.message }, e.status as 400); throw e; }
  });
  app.post('/api/items/order/reset', (c) => { resetItemOrder(db); return c.json({ ok: true }); });
  app.post('/api/items', async (c) => {
    const v = await validate(await c.req.json(), null, null);
    if (!('m' in v)) return c.json({ error: v.error }, v.status);
    const vm = v.m!;
    const keys = ITEM_FIELDS.filter((k) => k in vm);
    const r = db.prepare(`INSERT INTO items (${keys.join(',')}, created_at) VALUES (${keys.map(() => '?').join(',')}, ?)`).run(...(keys.map((k) => vm[k]) as any), nowIso());
    const id = Number(r.lastInsertRowid);
    bump(); queueScan(id); // baseline (opening snapshot) scan right away; photos follow in the background
    return c.json({ id, scanning: true }, 201);
  });

  app.patch('/api/items/:id', async (c) => {
    const id = Number(c.req.param('id'));
    const old = itemRow(id);
    if (!old) return c.json({ error: 'not found' }, 404);
    const b = await c.req.json();
    const v = await validate(b, old, id);
    if (!('m' in v)) return c.json({ error: v.error }, v.status);
    const vm = (v as any).m as Record<string, any>;
    const keys = ITEM_FIELDS.filter((k) => k in b || (k === 'category_path' && 'category_id' in b) || (k === 'radius_km' && 'location' in b));
    bump();
    if (keys.length) db.prepare(`UPDATE items SET ${keys.map((k) => k + '=?').join(',')} WHERE id=?`).run(...(keys.map((k) => vm[k]) as any), id);
    if (keys.includes('autopilot') && vm.autopilot !== old.autopilot) { db.prepare('UPDATE items SET autopilot_paused_at=NULL, autopilot_note=NULL WHERE id=?').run(id); logAutopilot(db, id, null, vm.autopilot ? 'enabled' : 'disabled', null); }
    const changed = SCOPE_FIELDS.some((k) => (old[k] ?? null) !== (vm[k] ?? null));
    let flagged = 0;
    if (changed) { flagged = flagOutOfScope(db, id, nowIso(), scopeReason); queueScan(id); }
    // turning Vinted on for an already-tracked item: its own opening pass, same as a freshly created item would get
    else if (keys.includes('vinted_enabled') && vm.vinted_enabled && !old.vinted_enabled) scrapeItemVinted(db, vintedClient, id).catch(() => {});
    return c.json({ ok: true, scope_changed: changed, flagged });
  });

  app.get('/api/categories', async (c) => {
    const t = await loadCategories(client, c.req.query('refresh') === '1');
    c.header('cache-control', 'private, max-age=3600');
    return c.json({ ...t, caps: { year_prefixes: YEAR_PREFIXES } });
  });

  /** Parse a pasted OLX search URL into form fields. */
  app.post('/api/parse-url', async (c) => {
    const { url } = await c.req.json();
    try {
      const idx = new CategoryIndex((await loadCategories(client)).list);
      const p = parseSearchUrl(String(url ?? ''), (segs) => { const r = idx.matchPrefix(segs); return { path: r.category?.path ?? null, id: r.category?.id ?? null, rest: r.rest }; });
      return c.json({ fields: p, category: idx.breadcrumb(p.category_id).map((x) => x.name) });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  /** Structured attributes of a category (model, brand, body, fuel ...) from OLX's own data, cached like the category tree; plus local generation presets per model. */
  app.get('/api/categories/:id/attributes', async (c) => {
    const id = Number(c.req.param('id')); const idx = new CategoryIndex((await loadCategories(client)).list); const cat = idx.byId.get(id);
    if (!cat) return c.json({ error: 'unknown category' }, 404);
    const r = await loadAttributes(client, cat, c.req.query('refresh') === '1');
    const generations: Record<string, any[]> = {}; const model = r.attrs.find((a) => a.key === 'model');
    for (const v of model?.values ?? []) { const g = generationsFor(cat.path, v.value); if (g.length) generations[v.value] = g; }
    return c.json({ category: { id: cat.id, name: cat.name, path: cat.path }, source: r.source, fetched_at: r.fetched_at, attrs: r.attrs, generations, keys: Object.keys(ATTR_KEYS) });
  });

  // ---- autopilot: resume after the flood rail, the explicit one-time backlog action, and the decision log (viewable and exportable) ----
  app.post('/api/items/:id/autopilot/resume', (c) => {
    const id = Number(c.req.param('id')); if (!itemRow(id)) return c.json({ error: 'not found' }, 404);
    db.prepare('UPDATE items SET autopilot_paused_at=NULL, autopilot_note=NULL WHERE id=?').run(id); logAutopilot(db, id, null, 'resumed', null); bump(); return c.json({ ok: true });
  });
  app.get('/api/items/:id/autopilot/backlog', (c) => { const id = Number(c.req.param('id')); if (!itemRow(id)) return c.json({ error: 'not found' }, 404); const l = backlogCandidates(db, id); return c.json({ count: l.length, offers: l }); });
  app.post('/api/items/:id/autopilot/backlog', async (c) => {
    const id = Number(c.req.param('id')); const it = itemRow(id); if (!it) return c.json({ error: 'not found' }, 404);
    if (!it.autopilot) return c.json({ error: 'Turn autopilot on for this item first.' }, 409);
    const b = await c.req.json().catch(() => null); if (!Array.isArray(b?.ids) || b.ids.length > 1000) return c.json({ error: 'ids required' }, 400);
    return c.json({ ok: true, ids: approveBacklog(db, id, b.ids.map(String)) });
  });
  app.get('/api/items/:id/autopilot/log', (c) => {
    const id = Number(c.req.param('id')); const it = itemRow(id); if (!it) return c.json({ error: 'not found' }, 404);
    const rows = db.prepare(`SELECT a.at, a.item_id, a.offer_id, a.action, a.detail, o.title, o.price FROM autopilot_log a LEFT JOIN offers o ON o.id=a.offer_id WHERE a.item_id=? ORDER BY a.id DESC LIMIT ?`).all(id, c.req.query('format') === 'csv' ? 100000 : Math.max(1, Math.min(500, Number(c.req.query('limit')) || 100))) as any[];
    const list = rows.map((r) => ({ ...r, detail: JSON.parse(r.detail || 'null') }));
    if (c.req.query('format') !== 'csv') return c.json(list);
    const cell = (v: unknown) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; };   // (offer titles are untrusted: no spreadsheet formulas)
    const csv = ['at,item_id,offer_id,action,title,price,detail', ...list.map((r) => [r.at, r.item_id, r.offer_id, r.action, r.title, r.price, JSON.stringify(r.detail)].map(cell).join(','))].join('\n');
    return new Response(csv, { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="autopilot-item-${id}.csv"`, 'cache-control': 'no-store' } });
  });

  /** Live preview: one result page, nothing is stored. */
  app.post('/api/preview', async (c) => {
    const b = await c.req.json();
    const cfg = Object.fromEntries(ITEM_FIELDS.map((k) => [k, clean(k, b[k])])) as any;
    if (!cfg.query) return c.json({ error: 'Enter some search words first.' }, 400);
    if (!cfg.location) cfg.radius_km = null;
    if (!supportsYear(cfg.category_path)) { cfg.year_min = null; cfg.year_max = null; }
    const actx = scopeAttrCtx(cfg);
    let url: string;
    try { url = buildSearchUrl(cfg); } catch (e) { return c.json({ error: (e as Error).message }, 400); }
    try {
      const { html, cached } = await client.getHtml(url);
      const page = parseListingPage(html);
      const kept: any[] = [], dropped: any[] = [];
      for (const o of page.offers) {
        const sr = scopeReasonEx({ require: cfg.require_terms, exclude: cfg.exclude_terms, condition: cfg.condition, price_min: cfg.price_min, price_max: cfg.price_max, year_min: cfg.year_min, year_max: cfg.year_max, year_unknown_ok: cfg.year_unknown_ok, ...actx }, o); const why = sr.reason;
        const row = { attr_source: sr.attr_source, attr_unknown: sr.attr_unknown, id: o.id, title: o.title, year: o.year ?? null, year_source: o.yearSource ?? null, price: o.price, currency: o.currency, location: o.location, photo: smallPhotoUrl(o.photos[0]), url: o.url, seller_type: o.sellerType };
        (why ? dropped : kept).push(why ? { ...row, reason: why } : row);
      }
      return c.json({ url, open_url: buildSearchUrl(cfg, 0, { withCondition: true, withYear: true, withAttr: true }), attr_server_side: !!actx.attrs && !actx.attr_unknown_ok, attr_unknown: kept.filter((o) => o.attr_unknown?.length).length, year_unknown: kept.filter((o) => o.year == null).length, cached, total: page.totalElements, pages: page.totalPages, fetched: page.offers.length,
        kept: kept.length, dropped: dropped.length, results: kept.slice(0, 12), dropped_sample: dropped.slice(0, 8), no_listing: !!page.noListing });
    } catch (e) {
      const msg = (e as Error).message;
      return c.json({ error: /HTTP 404/.test(msg) ? 'OLX does not know that address (404). Check the category and city spelling.' : msg, url }, /blocked|403|429/i.test(msg) ? 429 : 502);
    }
  });

  app.delete('/api/items/:id', (c) => {
    bump();
    db.prepare('DELETE FROM items WHERE id=?').run(Number(c.req.param('id')));
    return c.json({ ok: true });
  });

  app.get('/api/items/:id', async (c) => {
    const id = Number(c.req.param('id'));
    const it = itemRow(id);
    if (!it) return c.json({ error: 'not found' }, 404);
    const range = c.req.query('range') ?? '30d';
    const { series, lines } = itemSeries(db, id, sinceFor(range));
    const runs = db.prepare('SELECT * FROM scrape_runs WHERE item_id=? ORDER BY id DESC LIMIT 8').all(id);
    return c.json({
      item: it, searchUrl: buildSearchUrl(it), openUrl: buildSearchUrl(it, 0, { withCondition: true, withYear: true, withAttr: true }), yearSupported: supportsYear(it.category_path), category: await (async () => { const ix = new CategoryIndex((await loadCategories(client)).list); return ix.breadcrumb(it.category_id ?? ix.byPath.get(it.category_path ?? '')?.id).map((x) => x.name); })(), counts: counts(id), series, lines, runs, running: isRunning(id),
      changes: recentChanges(db, null, 15, id), distribution: itemDistribution(db, id),
    });
  });

  // ORDER BY fragments, keyed by the whitelisted sort keys (public/sorts.js). Unknown/invalid values never reach SQL: they normalise to the default.
  // NULLs (no price / no year / no change) always sort last; every order ends with the unique tie-break (first_seen DESC, id DESC) so pages are stable.
  const ORDER: Record<string, string> = {
    new: 'oi.first_seen DESC', old: 'oi.first_seen ASC',
    price_asc: '(o.price IS NULL), o.price ASC', price_desc: '(o.price IS NULL), o.price DESC',
    drop: '(chg IS NULL), chg ASC', changed: '(chg_at IS NULL), chg_at DESC', discount: '(disc IS NULL), disc ASC',
    year_desc: '(o.year IS NULL), o.year DESC', year_asc: '(o.year IS NULL), o.year ASC', title: 'o.title COLLATE NOCASE ASC',
  };
  const CHG_AT = `(SELECT MAX(observed_at) FROM (SELECT observed_at, price, LAG(price) OVER (ORDER BY observed_at) AS prev FROM price_history WHERE offer_id=o.id) WHERE prev IS NOT NULL AND price IS NOT NULL AND price != prev)`;
  /** Slim card rows (lists), optionally the deck variant with description snippet + all photo names. Paginated: limit/offset, total in x-total-count. */
  const offerList = (id: number, q: (k: string) => string | undefined, deck = false) => {
    const view = q('view') ?? 'pending';
    const where = view === 'removed' ? `oi.removed_at IS NOT NULL AND oi.status != 'rejected' AND oi.out_of_scope=0`
      : view === 'scope' ? `oi.out_of_scope=1 AND oi.status != 'rejected'`
      : view === 'auto' ? `oi.auto=1 AND oi.status='approved' AND oi.removed_at IS NULL AND oi.out_of_scope=0`
      // shortlist: everything the owner saved for buying, in any status/gone/out-of-scope state
      : view === 'shortlist' ? `oi.shortlisted_at IS NOT NULL`
      : `oi.status = ?` + (view === 'approved' ? ' AND oi.removed_at IS NULL' : '') + (view === 'rejected' ? '' : ' AND oi.out_of_scope=0');
    const args: any[] = [...(id ? [id] : []), ...(['removed', 'scope', 'auto', 'shortlist'].includes(view) ? [] : [view])];
    const itemCond = id ? 'oi.item_id=? AND' : '';
    const limit = Math.max(1, Math.min(500, Number(q('limit')) || 500)), offset = Math.max(0, Number(q('offset')) || 0);
    const yc = supportsYear((itemRow(id) as any)?.category_path);
    const sort = normalizeSort(q('sort'), { yearCap: yc, itemOnly: id !== 0 });                 // whitelist: anything else -> default
    const median = sort === 'discount' ? itemSeries(db, id, Date.now() - 30 * 864e5).series.filter((p) => p.median != null).at(-1)?.median ?? null : null;
    const extra = sort === 'changed' ? `${CHG_AT} AS chg_at,` : sort === 'discount' ? (median ? `CASE WHEN o.price IS NOT NULL THEN (o.price - ${Number(median)}) * 1.0 / ${Number(median)} END AS disc,` : 'NULL AS disc,') : '';
    const total = (db.prepare(`SELECT COUNT(*) c FROM offer_items oi WHERE ${itemCond} ${where}`).get(...args) as any).c as number;
    const sql = `SELECT o.id, o.title, o.price, o.currency, o.price_label, o.location, o.seller_type, o.year, o.year_source, o.category_id, o.url, o.photos_local, o.photos_remote, o.olx_created_at, o.first_seen, o.source,
        ${extra}
        ${deck ? 'substr(o.description,1,260) AS desc,' : ''}
        oi.item_id, (SELECT name FROM items WHERE id=oi.item_id) AS item_name, oi.status, oi.auto, oi.removed_at, oi.out_of_scope, oi.moved_from, oi.shortlisted_at, (SELECT name FROM items WHERE id=oi.moved_from) AS moved_from_name, oi.first_seen AS item_first_seen,
        (SELECT price FROM price_history WHERE offer_id=o.id ORDER BY observed_at ASC LIMIT 1) AS first_price,
        CASE WHEN o.price IS NOT NULL AND (SELECT price FROM price_history WHERE offer_id=o.id ORDER BY observed_at ASC LIMIT 1) > 0
             THEN (o.price - (SELECT price FROM price_history WHERE offer_id=o.id ORDER BY observed_at ASC LIMIT 1)) * 1.0 / (SELECT price FROM price_history WHERE offer_id=o.id ORDER BY observed_at ASC LIMIT 1) END AS chg
      FROM offer_items oi JOIN offers o ON o.id=oi.offer_id WHERE ${itemCond} ${where}
      ORDER BY ${ORDER[sort]}, oi.first_seen DESC, o.id DESC LIMIT ${limit} OFFSET ${offset}`;
    const rows = db.prepare(sql).all(...args) as any[];
    const maxPhotos = deck ? 40 : 5;
    const list = rows.map((r) => {
      const local: string[] = JSON.parse(r.photos_local || '[]'), remote: string[] = JSON.parse(r.photos_remote || '[]');
      const { photos_local, photos_remote, shortlisted_at, ...rest } = r;
      return { ...rest, photos: local.slice(0, maxPhotos), photo_total: Math.max(local.length, remote.length), remote_photos: remote.slice(0, deck ? maxPhotos : 1), year_cap: yc, shortlisted: !!shortlisted_at };
    });
    return { list, total };
  };
  app.get('/api/items/:id/offers', (c) => {
    const { list, total } = offerList(Number(c.req.param('id')), (k) => c.req.query(k));
    c.header('x-total-count', String(total)); c.header('access-control-expose-headers', 'x-total-count'); c.header('x-sort', normalizeSort(c.req.query('sort'), { yearCap: supportsYear((itemRow(Number(c.req.param('id'))) as any)?.category_path) }));
    return c.json(list);
  });
  // deck: one request = item context + the page of cards the swipe deck needs
  app.get('/api/items/:id/deck', (c) => {
    const id = Number(c.req.param('id')); const it = id ? itemRow(id) : { id: 0, name: 'All categories', category_path: null }; if (!it) return c.json({ error: 'not found' }, 404);
    const { list, total } = offerList(id, (k) => c.req.query(k), true);
    const med = id ? itemSeries(db, id, Date.now() - 30 * 864e5).series.filter((p) => p.median != null).at(-1) : null;
    return c.json({ item: { id: it.id, name: it.name, category_path: it.category_path, year_cap: supportsYear(it.category_path) }, median: med?.median ?? null, total, offers: list });
  });
  // light summary for the Inbox landing: one request, no lists
  app.get('/api/inbox', (c) => {
    const rows = db.prepare(`SELECT i.id, i.name, COUNT(*) AS pending, MIN(oi.first_seen) AS oldest, MAX(oi.first_seen) AS newest FROM items i JOIN offer_items oi ON oi.item_id=i.id AND oi.status='pending' AND oi.out_of_scope=0 GROUP BY i.id ORDER BY ${customOrder(db) ? orderBy(db, '', 'i.') : 'pending DESC, i.name'}`).all() as any[];
    const top = db.prepare(`SELECT o.id, o.photos_local, o.photos_remote, o.title FROM offer_items oi JOIN offers o ON o.id=oi.offer_id WHERE oi.item_id=? AND oi.status='pending' AND oi.out_of_scope=0 ORDER BY oi.first_seen DESC LIMIT 3`);
    const cats = rows.map((r) => ({ ...r, stack: (top.all(r.id) as any[]).map((t) => { const l = JSON.parse(t.photos_local || '[]'); const rm = JSON.parse(t.photos_remote || '[]'); return { id: t.id, photo: l[0] ?? null, remote: l[0] ? null : rm[0] ?? null }; }) }));
    // autopilot approvals are listed next to the pending categories, never mixed into the pending numbers
    const auto = db.prepare(`SELECT i.id, i.name, COUNT(*) AS auto, i.autopilot_paused_at AS paused FROM items i JOIN offer_items oi ON oi.item_id=i.id AND oi.auto=1 AND oi.status='approved' AND oi.out_of_scope=0 AND oi.removed_at IS NULL GROUP BY i.id ORDER BY ${customOrder(db) ? orderBy(db, '', 'i.') : 'auto DESC, i.name'}`).all();
    return c.json({ total: cats.reduce((a, x) => a + x.pending, 0), categories: cats, auto });
  });
  // bulk shortcuts: preview which pending offers a quick filter would touch (the decision itself is a normal bulk decision)
  app.get('/api/items/:id/bulk-preview', (c) => {
    const id = Number(c.req.param('id')); const cond: string[] = []; const a: any[] = [id];
    if (c.req.query('year_unknown') === '1') cond.push('o.year IS NULL');
    if (c.req.query('price_lt')) { cond.push('o.price IS NOT NULL AND o.price < ?'); a.push(Number(c.req.query('price_lt'))); }
    if (c.req.query('price_gt')) { cond.push('o.price IS NOT NULL AND o.price > ?'); a.push(Number(c.req.query('price_gt'))); }
    if (c.req.query('no_price') === '1') cond.push('o.price IS NULL');
    if (!cond.length) return c.json({ count: 0, ids: [] });
    const ids = (db.prepare(`SELECT o.id FROM offer_items oi JOIN offers o ON o.id=oi.offer_id WHERE oi.item_id=? AND oi.status='pending' AND oi.out_of_scope=0 AND (${cond.join(' OR ')})`).all(...a) as any[]).map((r) => r.id);
    return c.json({ count: ids.length, ids: ids.slice(0, 2000) });
  });

  app.post('/api/items/:id/offers/:oid/decision', async (c) => {
    const { status } = await c.req.json();
    if (!['pending', 'approved', 'rejected'].includes(status)) return c.json({ error: 'bad status' }, 400);
    const ok = setDecision(db, Number(c.req.param('id')), c.req.param('oid'), status as Decision);
    return ok ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
  });

  // shortlist for buying: orthogonal to the decision (pending/approved/rejected) and to gone/out-of-scope
  app.post('/api/items/:id/offers/:oid/shortlist', async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const ok = setShortlist(db, Number(c.req.param('id')), c.req.param('oid'), !!b.on);
    return ok ? c.json({ ok: true, on: !!b.on }) : c.json({ error: 'not found' }, 404);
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
    const links = (db.prepare(`SELECT oi.item_id, i.name AS item_name, oi.status, oi.auto, oi.decided_at, oi.first_seen, oi.last_seen, oi.removed_at, oi.out_of_scope, oi.moved_from, oi.shortlisted_at
      FROM offer_items oi JOIN items i ON i.id=oi.item_id WHERE oi.offer_id=?`).all(row.id) as any[]).map((l) => ({ ...l, shortlisted: !!l.shortlisted_at }));
    const moves = db.prepare(`SELECT m.id, m.at, m.mode, m.undone_at, m.from_item, m.to_item, fi.name AS from_name, ti.name AS to_name FROM offer_moves m LEFT JOIN items fi ON fi.id=m.from_item LEFT JOIN items ti ON ti.id=m.to_item WHERE m.offer_id=? ORDER BY m.id DESC`).all(row.id);
    const arow = db.prepare('SELECT status, photos_saved, photos_total, html_state, bytes, attempts, error, completed_at FROM archive WHERE offer_id=?').get(row.id) as any;
    return c.json({ offer: offerRow(row), history, links, baselines, moves, archive: arow ? { ...arow, photos: archivedPhotos(row.id) } : null });
  });

  let bg: Promise<unknown> | null = null;
  app.post('/api/scrape', (c) => {
    if (bg || scanActive()) return c.json({ started: false, reason: 'a scrape is already running' }, 409);
    bg = Promise.all([scrapeAll(db, client), scrapeAllVinted(db, vintedClient)]).catch(() => {}).finally(() => { bg = null; });
    return c.json({ started: true }, 202);
  });
  app.post('/api/items/:id/scrape', (c) => {
    const id = Number(c.req.param('id'));
    const it = itemRow(id); if (!it) return c.json({ error: 'not found' }, 404);
    if (isRunning(id) || isRunningVinted(id)) return c.json({ started: false, reason: 'already running' }, 409);
    scrapeItem(db, client, id).catch(() => {});
    if (it.vinted_enabled) scrapeItemVinted(db, vintedClient, id).catch(() => {});
    return c.json({ started: true }, 202);
  });

  // live scan log (Server-Sent Events): replays the current session, then follows it; reconnects resume after Last-Event-ID
  app.get('/api/scan/status', (c) => { const s = scanSession(); return c.json({ active: scanActive(), session: s?.id ?? null, startedAt: s?.startedAt ?? null, events: s?.events.length ?? 0, running: runningItems() }, 200, { 'cache-control': 'no-store' }); });
  app.get('/api/scan/stream', (c) => {
    const [sid, seq] = String(c.req.header('last-event-id') ?? c.req.query('last') ?? '').split(':');
    return new Response(scanStream({ session: sid || null, after: Number(seq) || 0, signal: c.req.raw.signal, wait: c.req.query('wait') === '1' }), { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no' } });
  });

  // local photos
  app.get('/photos/*', async (c) => {
    const rel = normalize(decodeURIComponent(c.req.path.replace(/^\/photos\//, '')));
    const abs = resolve(join(PHOTO_DIR, rel));
    if (!abs.startsWith(PHOTO_DIR + '/')) return c.text('forbidden', 403);
    try {
      const data = await readFile(abs);
      return new Response(data, { headers: { 'content-type': MIME[extname(abs)] ?? 'image/jpeg', 'cache-control': 'public, max-age=31536000, immutable' } });
    } catch {
      const m = /^([\w-]+)\/(\d+)\./.exec(rel); const af = m && archivedPhotos(m[1]).find((f) => parseInt(f) === Number(m[2]));
      if (af) return new Response(await readFile(`${archiveDir(m![1])}/photos/${af}`), { headers: { 'content-type': MIME[extname(af)] ?? 'image/jpeg', 'cache-control': 'public, max-age=31536000, immutable' } });
      return c.text('not found', 404);
    }
  });
  // the permanent archive: originals saved for every approved offer
  app.get('/archive/*', async (c) => {
    const rel = normalize(decodeURIComponent(c.req.path.replace(/^\/archive\//, '')));
    if (rel.startsWith('..') || !/^[\w-]+\/photos\/\d+\.(jpg|png|webp)$/.test(rel)) return c.text('not found', 404);
    try { return new Response(await readFile(`${ARCHIVE_DIR}/${rel}`), { headers: { 'content-type': MIME[extname(rel)] ?? 'image/jpeg', 'cache-control': 'public, max-age=31536000, immutable' } }); } catch { return c.text('not found', 404); }
  });

  // small thumbnails for list pages (generated on first request if missing); immutable like the originals
  app.get('/thumbs/*', async (c) => {
    const rel = normalize(decodeURIComponent(c.req.path.replace(/^\/thumbs\//, '')));
    if (rel.startsWith('..') || !/^[\w-]+\/\d+(\.[msd])?\.jpg$/.test(rel)) return c.text('not found', 404);
    const size = /\.m\.jpg$/.test(rel) ? 'medium' : /\.s\.jpg$/.test(rel) ? 'small' : /\.d\.jpg$/.test(rel) ? 'deck' : 'thumb';
    // the stored original may have any extension; find it via the offer's local list
    const row = db.prepare('SELECT photos_local FROM offers WHERE id=?').get(rel.split('/')[0]) as any;
    const stem = rel.replace(/(\.[msd])?\.jpg$/, '');
    const orig = row ? (JSON.parse(row.photos_local) as string[]).find((f) => f.replace(/\.[a-z0-9]+$/i, '') === stem) : null;
    let out = orig ? await ensureThumb(orig, size) : null;
    if (!out) { // the photo store lost it (or never had it): derive from the permanent archive copy
      const [oid, n] = stem.split('/'); const af = archivedPhotos(oid).find((f) => parseInt(f) === Number(n));
      if (af) out = await ensureThumb(`${oid}/${af}`, size, `${archiveDir(oid)}/photos/${af}`);
    }
    if (!out) return c.text('not found', 404);
    return new Response(await readFile(out), { headers: { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=31536000, immutable' } });
  });

  // service worker: version = hash of the shipped UI files, so any change installs a new worker and drops old caches
  const KILL_SW = `self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',(e)=>e.waitUntil((async()=>{for(const k of await caches.keys())await caches.delete(k);await self.registration.unregister();for(const c of await self.clients.matchAll({type:'window'}))c.navigate(c.url);})()));`;
  app.get('/sw.js', async (c) => {
    // kill switch: SW_KILL=1 in the environment (or /sw.js?kill) serves a worker that deletes all caches and unregisters itself
    if (process.env.SW_KILL === '1' || c.req.query('kill') !== undefined) return new Response(KILL_SW, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache, max-age=0' } });
    const body = (await readFile(resolve('public/sw.js'), 'utf8')).replaceAll('__VERSION__', uiVersion());
    return new Response(body, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache, max-age=0', 'service-worker-allowed': '/' } });
  });

  // static UI: compressed + validated (ETag) so a revisit over a slow link costs a few 304s instead of ~100 KB of source
  const PUB = resolve('public');
  app.get('*', async (c) => {
    const p = c.req.path === '/' ? '/index.html' : c.req.path;
    const abs = resolve(join(PUB, normalize(p)));
    if (!abs.startsWith(PUB + '/')) return c.text('forbidden', 403);
    return serveStatic(abs, c.req.header('accept-encoding') ?? '', c.req.header('if-none-match') ?? '');
  });
  return app;
}

void THUMB_DIR; void enqueueArchive; void runArchiveWorker;
const gz = promisify(gzip), br = promisify(brotliCompress);
const COMPRESSIBLE = /\.(html|js|css|svg|webmanifest|json)$/;
const staticCache = new Map<string, { sig: string; raw: Buffer; gz?: Buffer; br?: Buffer }>();
async function serveStatic(abs: string, acceptEnc: string, inm: string): Promise<Response> {
  let st; try { st = statSync(abs); if (!st.isFile()) throw new Error('x'); } catch { return new Response('not found', { status: 404 }); }
  const sig = `${st.size}-${Math.round(st.mtimeMs)}`, etag = `"${sig}"`;
  const headers: Record<string, string> = { 'content-type': MIME[extname(abs)] ?? 'application/octet-stream', 'cache-control': 'no-cache', etag, vary: 'Accept-Encoding' };
  if (inm === etag || inm === `W/${etag}`) return new Response(null, { status: 304, headers });
  let e = staticCache.get(abs);
  if (!e || e.sig !== sig) { e = { sig, raw: await readFile(abs) }; staticCache.set(abs, e); }
  let body = e.raw;
  if (COMPRESSIBLE.test(abs) && e.raw.length > 512) {
    if (/\bbr\b/.test(acceptEnc)) { e.br ??= await br(e.raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }); body = e.br; headers['content-encoding'] = 'br'; }
    else if (/\bgzip\b/.test(acceptEnc)) { e.gz ??= await gz(e.raw); body = e.gz; headers['content-encoding'] = 'gzip'; }
  }
  return new Response(body as unknown as BodyInit, { headers });
}

let verCache: { at: number; v: string } | null = null;
function uiVersion(): string {
  if (verCache && Date.now() - verCache.at < 3000) return verCache.v;
  const h = createHash('sha1');
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const p = `${d}/${e.name}`; if (e.isDirectory()) walk(p); else if (e.name !== 'sw.js') { const st = statSync(p); h.update(`${p}:${st.size}:${Math.round(st.mtimeMs)}`); } } };
  walk(resolve('public'));
  verCache = { at: Date.now(), v: h.digest('hex').slice(0, 10) };
  return verCache.v;
}
const MIME: Record<string, string> = { '.webmanifest': 'application/manifest+json', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.woff2': 'font/woff2' };
