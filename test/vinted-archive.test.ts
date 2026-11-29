import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { openDb, nowIso } from '../src/db.ts';
import { ingestObservation } from '../src/core/ingest.ts';
import { archiveOffer, archivedPhotos, enqueueArchive } from '../src/archive.ts';
import { OlxClient } from '../src/olx/client.ts';
import { VintedClient } from '../src/vinted/client.ts';
import type { ParsedOffer } from '../src/olx/parse.ts';

const jpg = await sharp({ create: { width: 32, height: 24, channels: 3, background: '#1a1' } }).jpeg().toBuffer();
const PAGE = '<html><body>vinted offer page ' + 'x'.repeat(5000) + '</body></html>';

/** `allowed` decides whether a URL belongs to this client's network; anything else is a test failure, not a real response. */
function clientHitting(allowed: (u: string) => boolean, calls: string[]) {
  return (async (u: string) => {
    calls.push(u);
    if (!allowed(u)) return new Response('wrong host for this client', { status: 500 });
    if (u.includes('images1.vinted.net') || u.includes('olxcdn')) return new Response(jpg, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    return new Response(PAGE, { status: 200 });
  }) as any;
}
const isVintedUrl = (u: string) => u.includes('vinted');
const isOlxUrl = (u: string) => !isVintedUrl(u);

function setup(id: string, source: 'olx' | 'vinted') {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO items (name, query, created_at) VALUES ('A','a',?)").run(nowIso());
  const o: ParsedOffer = {
    id, url: source === 'vinted' ? `https://www.vinted.pl/items/${id}` : `https://www.olx.pl/d/oferta/${id}.html`,
    title: 'T', description: '', price: 10, currency: 'PLN', negotiable: false, priceLabel: null, location: null, sellerType: null, sellerName: null,
    photos: [source === 'vinted' ? 'https://images1.vinted.net/t/x/f800/y.webp' : 'https://img.example.olxcdn.com:443/v1/files/x-PL/image;s=864x1152'],
    params: {}, createdAt: null, refreshedAt: null, validTo: null, promoted: false, source,
  };
  ingestObservation(db, 1, [o], nowIso(), true);
  return db;
}

test('a Vinted offer is archived through the Vinted client, never the OLX one', async () => {
  const id = 'vinted-501', db = setup(id, 'vinted'), olxCalls: string[] = [], vintedCalls: string[] = [];
  const olx = new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: clientHitting(isOlxUrl, olxCalls) });
  const vinted = new VintedClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'vintedw-')), fetchImpl: clientHitting(isVintedUrl, vintedCalls) });
  enqueueArchive(db, id);
  const r = await archiveOffer(db, olx, id, new Date(), vinted);
  assert.equal(r!.complete, true);
  assert.equal(olxCalls.length, 0, 'the OLX client is never called for a Vinted offer');
  assert.ok(vintedCalls.length > 0);
  assert.deepEqual(archivedPhotos(id), ['0.jpg']);
});

test('an OLX offer still archives through the OLX client when a vinted client is also passed', async () => {
  const id = `${Date.now()}1`, db = setup(id, 'olx'), olxCalls: string[] = [], vintedCalls: string[] = [];
  const olx = new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: clientHitting(isOlxUrl, olxCalls) });
  const vinted = new VintedClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'vintedw-')), fetchImpl: clientHitting(isVintedUrl, vintedCalls) });
  enqueueArchive(db, id);
  const r = await archiveOffer(db, olx, id, new Date(), vinted);
  assert.equal(r!.complete, true);
  assert.equal(vintedCalls.length, 0, 'the Vinted client is never called for an OLX offer');
  assert.ok(olxCalls.length > 0);
});

test('without a vinted client (old call shape, pre-existing callers), a Vinted offer falls back to the given client', async () => {
  const id = 'vinted-502', db = setup(id, 'vinted'), calls: string[] = [];
  // olxcdn/olx.pl host check is irrelevant here: this client accepts anything, simulating a caller that never learned about Vinted
  const anyHost = (async (u: string) => { calls.push(String(u)); return new Response(String(u).includes('images1.vinted.net') ? jpg : PAGE, { status: 200, headers: { 'content-type': 'image/jpeg' } }); }) as any;
  const client = new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: anyHost });
  enqueueArchive(db, id);
  const r = await archiveOffer(db, client, id);
  assert.equal(r!.complete, true);
  assert.ok(calls.length > 0);
});
