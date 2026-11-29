import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, nowIso } from '../src/db.ts';
import { VintedClient } from '../src/vinted/client.ts';
import { scrapeAllVinted, scrapeItemVinted, isRunningVinted } from '../src/vinted/scraper.ts';
import { scrapeItem } from '../src/scraper.ts';
import { OlxClient } from '../src/olx/client.ts';
import { resetScanLog, scanSession } from '../src/core/scanlog.ts';

const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}.html`, import.meta.url), 'utf8');
/** page=2 gets the "last page" fixture (hasNext=false); everything else gets page 1 (hasNext=true, 3 items). */
function fakeVinted(opts: { status?: number; fetchImpl?: (url: string) => Response } = {}) {
  return new VintedClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'vintedw-')), fetchImpl: (async (url: any) => {
    const u = String(url);
    if (opts.fetchImpl) return opts.fetchImpl(u);
    if (opts.status) return new Response('no', { status: opts.status });
    return new Response(fx(u.includes('page=2') ? 'vinted_iphone_lastpage' : 'vinted_iphone_p1'), { status: 200 });
  }) as any });
}
function setup(id: number, name: string, query: string, extra: Partial<{ max_pages: number; exclude_terms: string; require_terms: string; vinted_enabled: number }> = {}) {
  resetScanLog();
  const db = openDb(':memory:');
  db.prepare('INSERT INTO items (id, name, query, max_pages, exclude_terms, require_terms, vinted_enabled, created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, name, query, extra.max_pages ?? 4, extra.exclude_terms ?? null, extra.require_terms ?? null, extra.vinted_enabled ?? 1, nowIso());
  return db;
}

test('scrapeItemVinted ingests Vinted offers into the SAME offer/item model, tagged source=vinted, ids namespaced', async () => {
  const db = setup(1, 'Iphones', 'iphone', { max_pages: 1 });
  const sum = await scrapeItemVinted(db, fakeVinted(), 1, { photos: false });
  assert.equal(sum.status, 'ok');
  assert.equal(sum.pages, 1);
  assert.equal(sum.found, 3);
  assert.equal(sum.newOffers, 3);
  const rows = db.prepare('SELECT id, source, price, title FROM offers ORDER BY id').all() as any[];
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.source === 'vinted'));
  assert.ok(rows.every((r) => r.id.startsWith('vinted-')));
  const links = db.prepare("SELECT status FROM offer_items WHERE item_id=1").all() as any[];
  assert.ok(links.every((l) => l.status === 'pending'));
  const run = db.prepare("SELECT source, status FROM scrape_runs WHERE item_id=1").get() as any;
  assert.equal(run.source, 'vinted');
  assert.equal(run.status, 'ok');
  const it = db.prepare('SELECT last_run_at FROM items WHERE id=1').get() as any;
  assert.ok(it.last_run_at, 'last_run_at is updated by a Vinted scan too');
});

test('text filters apply identically to Vinted offers (same scopeReason as OLX)', async () => {
  const db = setup(2, 'No jackets', 'iphone', { max_pages: 1, exclude_terms: 'kurtka' });
  const sum = await scrapeItemVinted(db, fakeVinted(), 2, { photos: false });
  assert.equal(sum.found, 2, 'the jacket offer (title contains "kurtka") is excluded');
});

test('pagination follows hasNext and stops at max_pages, with no duplicate offers across pages', async () => {
  const db = setup(3, 'Paged', 'iphone', { max_pages: 2 });
  const sum = await scrapeItemVinted(db, fakeVinted(), 3, { photos: false });
  assert.equal(sum.pages, 2, 'page 1 has hasNext=true so a second page is fetched');
  assert.equal(sum.found, 3, 'the same 3 items appear on both pages but are deduped by id');
});

test('a Vinted block (403) is reported as status=blocked, not a hard crash, and never marked complete', async () => {
  const db = setup(4, 'Blocked', 'iphone', { max_pages: 2 });
  const sum = await scrapeItemVinted(db, fakeVinted({ status: 403 }), 4, { photos: false });
  assert.equal(sum.status, 'blocked');
  assert.equal(sum.found, 0);
});

test('a Vinted scan running concurrently for the same item is refused ("already running")', async () => {
  const db = setup(5, 'Dup', 'iphone');
  const client = fakeVinted();
  const p1 = scrapeItemVinted(db, client, 5, { photos: false });
  await assert.rejects(scrapeItemVinted(db, client, 5, { photos: false }), /already running/);
  await p1;
});

test('scrapeAllVinted only scans items with vinted_enabled=1, and the live scan log says "Vinted"', async () => {
  resetScanLog();
  const db = openDb(':memory:');
  db.prepare('INSERT INTO items (id, name, query, vinted_enabled, created_at) VALUES (1,\'On\',\'iphone\',1,?), (2,\'Off\',\'iphone\',0,?)').run(nowIso(), nowIso());
  const out = await scrapeAllVinted(db, fakeVinted(), { photos: false });
  assert.equal(out.length, 1);
  assert.equal(out[0].itemId, 1);
  const texts = scanSession()!.events.map((e) => e.text);
  assert.ok(texts.some((t) => /On — scanning Vinted…/.test(t)));
});

test('OLX and Vinted scans of the same item are independent: a Vinted 403 never touches OLX\'s own running state or data', async () => {
  const db = setup(6, 'Both', 'xr600r', { max_pages: 1 });
  const olx = new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: (async () => new Response(fx('xr600r_p1'), { status: 200 })) as any });
  const [olxSum, vintedSum] = await Promise.all([
    scrapeItem(db, olx, 6, { photos: false }),
    scrapeItemVinted(db, fakeVinted({ status: 403 }), 6, { photos: false }),
  ]);
  assert.equal(vintedSum.status, 'blocked');
  assert.notEqual(olxSum.status, 'blocked');
  assert.ok(olxSum.found > 0, 'OLX still found its own offers despite the simultaneous Vinted block');
  assert.equal(isRunningVinted(6), false);
  const sources = new Set((db.prepare('SELECT DISTINCT source FROM offers').all() as any[]).map((r) => r.source));
  assert.ok(sources.has('olx'));
});
