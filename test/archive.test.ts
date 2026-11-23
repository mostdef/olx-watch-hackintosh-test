import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import sharp from 'sharp';
import { openDb, nowIso, ARCHIVE_DIR, PHOTO_DIR } from '../src/db.ts';
import { ingestObservation, setDecision } from '../src/core/ingest.ts';
import { hooks } from '../src/core/hooks.ts';
import { archiveOffer, archiveDir, archivedPhotos, assertDeletable, backfillArchive, enqueueArchive, isProtectedOffer, originalUrl, runArchiveWorker, archiveStats, refreshSnapshots } from '../src/archive.ts';
import { repairPhotos, pruneMedium } from '../src/photos.ts';
import { OlxClient } from '../src/olx/client.ts';
import { createApp } from '../src/api.ts';
import { getMailConfig } from '../src/mail/config.ts';
import { exportArchive } from '../src/export.ts';
import { runBackup, restoreBackup, pruneBackups, backupStatus } from '../src/backup.ts';
import type { ParsedOffer } from '../src/olx/parse.ts';

const jpg = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#a33' } }).jpeg().toBuffer();
const PAGE = '<html><body>offer page ' + 'x'.repeat(5000) + '</body></html>';
let seq = 0;
const offer = (id: string, photos = 3, extra: Partial<ParsedOffer> = {}): ParsedOffer => ({ id, url: `https://www.olx.pl/d/oferta/${id}.html`, title: `Dominator ${id}`, description: 'Opis oferty', price: 9000, currency: 'PLN', negotiable: false, priceLabel: null, location: 'Kraków', sellerType: 'private', sellerName: 'Jan', photos: Array.from({ length: photos }, (_, i) => `https://img.example.olxcdn.com:443/v1/files/${id}-${i}-PL/image;s=864x1152`), params: { 'Rok produkcji': '1999' }, createdAt: null, refreshedAt: null, validTo: null, promoted: false, year: 1999, yearSource: 'attr', ...extra });
function mockClient(opts: { failPhotos?: boolean; pageStatus?: number; calls?: string[] } = {}) {
  const f = (async (u: string) => {
    opts.calls?.push(u);
    if (u.includes('olxcdn')) { if (opts.failPhotos) return new Response('err', { status: 503 }); return new Response(jpg, { status: 200, headers: { 'content-type': 'image/jpeg' } }); }
    return new Response(opts.pageStatus && opts.pageStatus !== 200 ? 'gone' : PAGE, { status: opts.pageStatus ?? 200 });
  }) as any;
  return new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: f });
}
function setup(id: string, photos = 3) {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO items (name, query, created_at) VALUES ('Dominator','d',?),('NX500','n',?)").run(nowIso(), nowIso());
  ingestObservation(db, 1, [offer(id, photos)], new Date(Date.now() - 6 * 3600e3).toISOString(), true);
  ingestObservation(db, 1, [offer(id, photos, { price: 8500 })], nowIso(), true);
  return db;
}
const uid = () => `9${Date.now() % 1e8}${++seq}`;

test('approval archives EVERYTHING: all photos at original size URL, JSON snapshot with history/items, raw page (gzip) — status complete', async () => {
  const id = uid(), db = setup(id, 4), calls: string[] = [];
  enqueueArchive(db, id); const r = await archiveOffer(db, mockClient({ calls }), id);
  assert.equal(r!.complete, true);
  assert.deepEqual(archivedPhotos(id), ['0.jpg', '1.jpg', '2.jpg', '3.jpg']);
  assert.ok(calls.filter((u) => u.includes('olxcdn')).every((u) => u.includes(';s=4000x4000')), 'asks the CDN for the original size, not the 864px variant');
  const snap = JSON.parse(readFileSync(`${archiveDir(id)}/offer.json`, 'utf8'));
  assert.equal(snap.offer.title, `Dominator ${id}`); assert.equal(snap.offer.params['Rok produkcji'], '1999'); assert.equal(snap.price_history.length, 2); assert.equal(snap.items[0].item_name, 'Dominator'); assert.equal(snap.photos_remote.length, 4);
  assert.equal(gunzipSync(readFileSync(`${archiveDir(id)}/page.html.gz`)).toString(), PAGE);
  const row = db.prepare('SELECT * FROM archive WHERE offer_id=?').get(id) as any; assert.deepEqual([row.status, row.photos_saved, row.photos_total, row.json_ok, row.html_state], ['complete', 4, 4, 1, 'saved']); assert.ok(row.bytes > 0);
  assert.equal(originalUrl('https://x/image;s=864x1152'), 'https://x/image;s=4000x4000');
});

test('approving an offer (hook) queues the archive; rejecting does not; backfill covers already-approved offers and is idempotent', async () => {
  const a = uid(), b = String(Number(uid()) + 1), db = openDb(':memory:');
  db.prepare("INSERT INTO items (name, query, created_at) VALUES ('X','x',?)").run(nowIso());
  ingestObservation(db, 1, [offer(a, 1), offer(b, 1)], nowIso(), true);
  const seen: string[] = []; hooks.onApproved = (id) => { seen.push(id); enqueueArchive(db, id); };
  setDecision(db, 1, a, 'approved'); setDecision(db, 1, b, 'rejected'); hooks.onApproved = undefined;
  assert.deepEqual(seen, [a]); assert.equal((db.prepare('SELECT COUNT(*) c FROM archive').get() as any).c, 1);
  // offers approved before the feature existed
  db.prepare("UPDATE offer_items SET status='approved' WHERE offer_id=?").run(b);
  assert.equal(backfillArchive(db), 1); assert.equal(backfillArchive(db), 0);
  assert.equal(archiveStats(db).archived, 2);
});

test('failed downloads leave "incomplete" with backoff; the retry completes it and never re-downloads what is already saved', async () => {
  const id = uid(), db = setup(id, 3); enqueueArchive(db, id); const now = new Date();
  const r1 = await archiveOffer(db, mockClient({ failPhotos: true }), id, now);
  assert.equal(r1!.complete, false); let row = db.prepare('SELECT * FROM archive WHERE offer_id=?').get(id) as any;
  assert.deepEqual([row.status, row.attempts, row.photos_saved, row.photos_total], ['incomplete', 1, 0, 3]); assert.ok(Date.parse(row.next_try) - now.getTime() === 5 * 60_000, 'first retry after 5 min'); assert.match(row.error, /photo 0/);
  // the worker does not retry before next_try, and does after
  const calls: string[] = []; const c = mockClient({ calls });
  await runArchiveWorker(db, c, () => new Date(now.getTime() + 60_000)); assert.equal(calls.length, 0, 'not due yet');
  await runArchiveWorker(db, c, () => new Date(now.getTime() + 6 * 60_000));
  row = db.prepare('SELECT * FROM archive WHERE offer_id=?').get(id) as any; assert.equal(row.status, 'complete'); assert.equal(row.next_try, null);
  const before = calls.length; await archiveOffer(db, c, id); assert.equal(calls.length, before, 'idempotent: nothing is fetched again');
});

test('a listing that is already gone (404) is archived from what we have: page marked gone, local photo copies used as fallback', async () => {
  const id = uid(), db = setup(id, 2);
  mkdirSync(`${PHOTO_DIR}/${id}`, { recursive: true }); writeFileSync(`${PHOTO_DIR}/${id}/0.jpg`, jpg); writeFileSync(`${PHOTO_DIR}/${id}/1.jpg`, jpg);
  enqueueArchive(db, id); const r = await archiveOffer(db, mockClient({ failPhotos: true, pageStatus: 404 }), id);
  assert.equal(r!.complete, true); assert.equal((db.prepare('SELECT html_state h FROM archive WHERE offer_id=?').get(id) as any).h, 'gone'); assert.equal(archivedPhotos(id).length, 2);
});

test('GUARD: repair, orphan cleanup and the delete helper never touch approved/archived offers or the archive folder', async () => {
  const id = uid(), db = setup(id, 1); setDecision(db, 1, id, 'approved'); enqueueArchive(db, id);
  mkdirSync(`${PHOTO_DIR}/${id}`, { recursive: true }); writeFileSync(`${PHOTO_DIR}/${id}/0.jpg`, '<html>corrupt'); db.prepare('UPDATE offers SET photos_local=? WHERE id=?').run(JSON.stringify([`${id}/0.jpg`]), id);
  mkdirSync(`${archiveDir(id)}/photos`, { recursive: true }); writeFileSync(`${archiveDir(id)}/photos/0.jpg`, jpg);
  const orphan = uid() + 'o'; mkdirSync(`${PHOTO_DIR}/${orphan}`, { recursive: true }); writeFileSync(`${PHOTO_DIR}/${orphan}/0.jpg`, 'x');
  db.prepare("INSERT INTO archive (offer_id, status, created_at) VALUES (?, 'complete', ?)").run(orphan, nowIso()); // archived but no longer in the offers table
  const r = await repairPhotos(db, { full: true, removeOrphans: true });
  assert.equal(r.offersReset, 0); assert.ok(existsSync(`${PHOTO_DIR}/${id}/0.jpg`), 'corrupt photo of an approved offer stays'); assert.ok(existsSync(`${PHOTO_DIR}/${orphan}/0.jpg`), 'archived orphan stays');
  assert.ok(existsSync(`${archiveDir(id)}/photos/0.jpg`)); assert.equal(isProtectedOffer(db, id), true);
  assert.throws(() => assertDeletable(db, `${ARCHIVE_DIR}/${id}`), /archive/); assert.throws(() => assertDeletable(db, `${ARCHIVE_DIR}`), /archive/);
  assert.throws(() => assertDeletable(db, `${PHOTO_DIR}/${id}`), /approved|archived/); assert.doesNotThrow(() => assertDeletable(db, `${PHOTO_DIR}/not-protected-offer`));
  assert.equal(pruneMedium(0) >= 0, true); assert.ok(existsSync(`${archiveDir(id)}/photos/0.jpg`), 'medium-cache pruning never reaches the archive');
  // a REJECTED offer keeps the old behaviour (corrupt photos are reset so they are re-downloaded)
  const rid = uid() + 'r'; ingestObservation(db, 2, [offer(rid, 1)], nowIso(), true); setDecision(db, 2, rid, 'rejected');
  mkdirSync(`${PHOTO_DIR}/${rid}`, { recursive: true }); writeFileSync(`${PHOTO_DIR}/${rid}/0.jpg`, '<html>bad'); db.prepare('UPDATE offers SET photos_local=? WHERE id=?').run(JSON.stringify([`${rid}/0.jpg`]), rid);
  assert.equal((await repairPhotos(db, { full: true })).offersReset, 1); assert.ok(!existsSync(`${PHOTO_DIR}/${rid}`));
});

test('snapshot refresh after a scan keeps the JSON current (new price in history)', async () => {
  const id = uid(), db = setup(id, 1); setDecision(db, 1, id, 'approved'); enqueueArchive(db, id); await archiveOffer(db, mockClient(), id);
  ingestObservation(db, 1, [offer(id, 1, { price: 7000 })], nowIso(), true); refreshSnapshots(db, 1);
  assert.equal(JSON.parse(readFileSync(`${archiveDir(id)}/offer.json`, 'utf8')).price_history.length, 3);
});

test('API: Archive lists approved offers incl. gone ones with filters/sort/search; originals + thumbs + offer page served from the archive even if the photo store is empty', async () => {
  const a = uid(), b = String(Number(uid()) + 7), db = openDb(':memory:');
  db.prepare("INSERT INTO items (name, query, created_at) VALUES ('Dominator','d',?),('NX500','n',?)").run(nowIso(), nowIso());
  ingestObservation(db, 1, [offer(a, 2, { title: 'Dominator czerwony', price: 12000 })], new Date(Date.now() - 864e5).toISOString(), true);
  ingestObservation(db, 2, [offer(b, 2, { title: 'NX500 biały', price: 30000 })], new Date(Date.now() - 864e5).toISOString(), true);
  setDecision(db, 1, a, 'approved'); setDecision(db, 2, b, 'approved'); enqueueArchive(db, a); enqueueArchive(db, b);
  const c = mockClient(); await archiveOffer(db, c, a); await archiveOffer(db, c, b);
  ingestObservation(db, 2, [], nowIso(), true); // b disappears from OLX
  const app = createApp(db, c, getMailConfig({}));
  const j = async (p: string) => (await (await app.request(p)).json()) as any[];
  assert.deepEqual((await j('/api/archive')).map((x) => x.id).sort(), [a, b].sort());
  assert.deepEqual((await j('/api/archive?state=gone')).map((x) => x.id), [b]); assert.deepEqual((await j('/api/archive?state=active')).map((x) => x.id), [a]);
  assert.deepEqual((await j('/api/archive?item=1')).map((x) => x.id), [a]); assert.deepEqual((await j('/api/archive?q=biały')).map((x) => x.id), [b]);
  assert.deepEqual((await j('/api/archive?sort=last')).map((x) => x.id), [b, a]); assert.deepEqual((await j('/api/archive?sort=price')).map((x) => x.id), [a, b]);
  const card = (await j('/api/archive?state=gone'))[0]; assert.equal(card.gone, true); assert.ok(card.gone_at); assert.equal(card.astatus, 'complete'); assert.equal(card.last_price, 30000);
  assert.equal((await app.request(`/archive/${a}/photos/0.jpg`)).headers.get('cache-control')!.includes('immutable'), true);
  assert.equal((await app.request(`/photos/${a}/0.jpg`)).status, 200, 'falls back to the archive when the photo store has no file');
  for (const sz of ['', '.s', '.m']) assert.equal((await app.request(`/thumbs/${a}/0${sz}.jpg`)).status, 200, 'thumbnail derived from the archive original: ' + sz);
  const page = await (await app.request(`/api/offers/${b}`)).json() as any; assert.equal(page.archive.status, 'complete'); assert.equal(page.archive.photos.length, 2); assert.ok(page.links.every((l: any) => l.removed_at));
  assert.equal((await app.request(`/archive/../x`)).status, 404);
  const st = await (await app.request('/api/archive/status')).json() as any; assert.equal(st.approved, 2); assert.equal(st.complete, 2);
});

test('export: self-contained folder opens offline (relative refs only, data.js evaluates, photos + csv present), also for per-item and gone offers', async () => {
  const a = uid(), db = setup(a, 2); setDecision(db, 1, a, 'approved'); enqueueArchive(db, a); await archiveOffer(db, mockClient(), a);
  ingestObservation(db, 1, [], nowIso(), true);
  const root = mkdtempSync(join(tmpdir(), 'olxw-exp-')); const r = await exportArchive(db, { outRoot: root, zip: true });
  assert.equal(r.offers, 1); assert.equal(r.photos, 2);
  const html = readFileSync(r.index, 'utf8'); assert.ok(!/(src|href)="https?:/.test(html.replace(/olx\.pl/g, '')), 'viewer has no external dependencies'); assert.ok(html.includes('data.js'));
  const ctx: any = { window: {} }; vm.createContext(ctx); vm.runInContext(readFileSync(join(r.dir, 'data.js'), 'utf8'), ctx);
  const d = ctx.window.OLXW_DATA; assert.equal(d.count, 1); assert.equal(d.offers[0].gone, true); assert.equal(d.offers[0].price_history.length, 2);
  for (const p of d.offers[0].photos) assert.ok(existsSync(join(r.dir, p)), p);
  assert.match(readFileSync(join(r.dir, 'offers.csv'), 'utf8'), /Dominator/); assert.equal(JSON.parse(readFileSync(join(r.dir, 'data.json'), 'utf8')).count, 1);
  assert.ok(r.zip && existsSync(r.zip) && statSync(r.zip).size > 100);
  assert.equal((await exportArchive(db, { outRoot: root, itemId: 2 })).offers, 0, 'per-item export only has that item');
});

const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');
const tree = (d: string, base = d): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? tree(join(d, e.name), base) : [join(d, e.name).slice(base.length)]));

test('backup + restore round trip on temp dirs: DB consistent, archive/photos mirrored incrementally, retention, restore refuses to overwrite', async () => {
  const id = uid(), db = setup(id, 2); setDecision(db, 1, id, 'approved'); enqueueArchive(db, id); await archiveOffer(db, mockClient(), id);
  mkdirSync(`${PHOTO_DIR}/${id}`, { recursive: true }); writeFileSync(`${PHOTO_DIR}/${id}/0.jpg`, jpg);
  const bdir = mkdtempSync(join(tmpdir(), 'olxw-bak-')); const t = new Date('2026-11-23T03:20:00Z');
  const r1 = await runBackup(db, { backupDir: bdir, now: t }); assert.equal(r1.ok, true); assert.ok(r1.files_copied >= 4 && r1.db_bytes > 0);
  const copy = new DatabaseSync(r1.db_file!); assert.equal((copy.prepare('SELECT COUNT(*) c FROM offers').get() as any).c, 1); assert.equal((copy.prepare('SELECT COUNT(*) c FROM archive').get() as any).c, 1); copy.close();
  const r2 = await runBackup(db, { backupDir: bdir, now: t }); assert.equal(r2.files_copied, 0, 'incremental: nothing new, nothing copied');
  writeFileSync(`${ARCHIVE_DIR}/${id}/photos/9.jpg`, jpg); assert.equal((await runBackup(db, { backupDir: bdir, now: t })).files_copied, 1, 'only the new file is copied');
  assert.equal(backupStatus(db).at !== null, true); assert.ok(existsSync(join(bdir, 'status.json')));
  // retention: 14 daily + 8 weekly
  mkdirSync(join(bdir, 'db'), { recursive: true }); for (let i = 1; i <= 20; i++) writeFileSync(join(bdir, 'db', `olx-watch-2026-10-${String(i).padStart(2, '0')}.db`), 'x');
  for (let i = 1; i <= 12; i++) writeFileSync(join(bdir, 'weekly', `olx-watch-2026-W${String(i).padStart(2, '0')}.db`), 'x'); pruneBackups(bdir);
  assert.equal(readdirSync(join(bdir, 'db')).length, 14); assert.equal(readdirSync(join(bdir, 'weekly')).length, 8);
  // restore into a fresh dir and compare every file by checksum
  const target = mkdtempSync(join(tmpdir(), 'olxw-restore-')); const rr = await restoreBackup(bdir, target, { dbFile: r1.db_file! });
  assert.ok(rr.files_restored >= 4); const restored = new DatabaseSync(join(target, 'olx-watch.db')); assert.equal((restored.prepare('SELECT title FROM offers').get() as any).title, `Dominator ${id}`); restored.close();
  for (const f of tree(`${ARCHIVE_DIR}/${id}`)) assert.equal(sha(`${ARCHIVE_DIR}/${id}${f}`), sha(`${target}/archive/${id}${f}`), f);
  await assert.rejects(restoreBackup(bdir, target, { dbFile: r1.db_file! }), /exists/); await restoreBackup(bdir, target, { dbFile: r1.db_file!, force: true });
  assert.ok(readdirSync(target).some((f) => f.includes('pre-restore')), 'old DB kept as .pre-restore');
});
