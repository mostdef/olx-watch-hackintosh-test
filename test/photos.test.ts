import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync, statSync } from 'node:fs';
import sharp from 'sharp';
import { tmpdir } from 'node:os';
import { openDb, nowIso, PHOTO_DIR } from '../src/db.ts';
import { ingestObservation } from '../src/core/ingest.ts';
import { ensureThumb, isImageBuffer, repairPhotos, thumbFile, THUMB_WIDTH } from '../src/photos.ts';
import { downloadPhotos } from '../src/scraper.ts';
import { OlxClient } from '../src/olx/client.ts';
import { createApp } from '../src/api.ts';
import { getMailConfig } from '../src/mail/config.ts';
import { smallPhotoUrl, type ParsedOffer } from '../src/olx/parse.ts';

test('safety: tests never touch the real ./data directory', () => { assert.ok(PHOTO_DIR.startsWith(tmpdir()) || PHOTO_DIR.includes('olxw-test-data'), PHOTO_DIR); });

const offer = (id: string): ParsedOffer => ({ id, url: 'u', title: 't' + id, description: '', price: 1, currency: 'PLN', negotiable: false, priceLabel: null, location: null, sellerType: null, sellerName: null, photos: ['https://img.example/a;s=864x1152', 'https://img.example/b;s=864x1152'], params: {}, createdAt: null, refreshedAt: null, validTo: null, promoted: false });
async function bigJpeg() { // noisy 1200x1600 image: realistically heavy original
  const raw = Buffer.alloc(1200 * 1600 * 3); for (let i = 0; i < raw.length; i++) raw[i] = (i * 7919 + (i >> 3)) & 255;
  return sharp(raw, { raw: { width: 1200, height: 1600, channels: 3 } }).jpeg({ quality: 92 }).toBuffer();
}
function setup() {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO items (name, query, created_at) VALUES ('A','a',?)").run(nowIso());
  ingestObservation(db, 1, [offer('p1')], new Date().toISOString(), true);
  return db;
}

test('magic-byte validation rejects HTML saved as a photo, accepts jpeg/png/webp', async () => {
  assert.equal(isImageBuffer(Buffer.from('<!doctype html><html>…………')), false);
  assert.equal(isImageBuffer(await bigJpeg()), true);
  assert.equal(isImageBuffer(await sharp({ create: { width: 4, height: 4, channels: 3, background: '#fff' } }).png().toBuffer()), true);
  assert.equal(isImageBuffer(await sharp({ create: { width: 4, height: 4, channels: 3, background: '#fff' } }).webp().toBuffer()), true);
});

test('thumbnail: <=480px wide, far smaller than the original, created once', async () => {
  const db = setup(); const orig = await bigJpeg();
  mkdirSync(`${PHOTO_DIR}/p1`, { recursive: true }); writeFileSync(`${PHOTO_DIR}/p1/0.jpg`, orig);
  const t = await ensureThumb('p1/0.jpg');
  assert.equal(t, thumbFile('p1/0.jpg'));
  const meta = await sharp(t!).metadata();
  assert.ok(meta.width! <= THUMB_WIDTH && meta.width! === 480, `width ${meta.width}`);
  const size = statSync(t!).size;
  assert.ok(size < orig.length / 4, `thumb ${size} vs original ${orig.length}`);
  assert.ok(size < 200_000, 'thumbnail byte budget');
  assert.equal(await ensureThumb('p1/nope.jpg'), null);
  db.close();
});

test('download never stores a non-image (e.g. an HTML error page) as a photo', async () => {
  const db = setup();
  const html = new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, fetchImpl: (async () => new Response('<html>blocked page</html>', { status: 200, headers: { 'content-type': 'text/html' } })) as any });
  await downloadPhotos(db, html, ['p1']);
  assert.equal((db.prepare("SELECT photos_local p FROM offers WHERE id='p1'").get() as any).p, '[]');
  const jpg = await bigJpeg();
  const good = new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, fetchImpl: (async () => new Response(jpg, { status: 200, headers: { 'content-type': 'image/jpeg' } })) as any });
  await downloadPhotos(db, good, ['p1']);
  const local = JSON.parse((db.prepare("SELECT photos_local p FROM offers WHERE id='p1'").get() as any).p);
  assert.deepEqual(local, ['p1/0.jpg', 'p1/1.jpg']);
  assert.ok(existsSync(thumbFile('p1/0.jpg')), 'thumbnail made at download time');
});

test('repair: corrupt stored photos reset the offer for re-download, orphan folders removed', async () => {
  const db = setup();
  mkdirSync(`${PHOTO_DIR}/p1`, { recursive: true }); writeFileSync(`${PHOTO_DIR}/p1/0.jpg`, '<!doctype html>not an image at all');
  db.prepare("UPDATE offers SET photos_local='[\"p1/0.jpg\"]' WHERE id='p1'").run();
  mkdirSync(`${PHOTO_DIR}/ghost`, { recursive: true }); writeFileSync(`${PHOTO_DIR}/ghost/0.jpg`, 'x');
  assert.equal((await repairPhotos(db)).orphansRemoved, 0, 'orphans untouched by default');
  mkdirSync(`${PHOTO_DIR}/p1`, { recursive: true }); writeFileSync(`${PHOTO_DIR}/p1/0.jpg`, '<!doctype html>not an image at all');
  const r = await repairPhotos(db, { removeOrphans: true });
  assert.equal(r.offersReset, 0); assert.ok(r.orphansRemoved >= 1);
  assert.equal((db.prepare("SELECT photos_local p FROM offers WHERE id='p1'").get() as any).p, '[]');
  assert.ok(!existsSync(`${PHOTO_DIR}/ghost`));
});

test('server: thumbs + photos are immutable-cached, list API stays light, bad paths 404', async () => {
  const db = setup(); const orig = await bigJpeg();
  mkdirSync(`${PHOTO_DIR}/p1`, { recursive: true }); writeFileSync(`${PHOTO_DIR}/p1/0.jpg`, orig);
  db.prepare("UPDATE offers SET photos_local='[\"p1/0.jpg\"]' WHERE id='p1'").run();
  const app = createApp(db, new OlxClient({ minDelayMs: 0 }), getMailConfig({}));
  const t = await app.request('/thumbs/p1/0.jpg');
  assert.equal(t.status, 200); assert.match(t.headers.get('cache-control')!, /immutable/); assert.equal(t.headers.get('content-type'), 'image/jpeg');
  assert.ok((await t.arrayBuffer()).byteLength < orig.length / 4);
  const p = await app.request('/photos/p1/0.jpg'); assert.match(p.headers.get('cache-control')!, /immutable/);
  assert.equal((await app.request('/thumbs/p1/9.jpg')).status, 404);
  assert.equal((await app.request('/thumbs/../../etc/passwd')).status, 404);
  assert.equal((await app.request('/thumbs/nope/0.jpg')).status, 404);
  const list = await (await app.request('/api/items/1/offers?view=pending')).json() as any[];
  assert.equal(list[0].remote_photos.length, 1, 'list payload carries one remote photo, not all');
});

test('OLX CDN size variants for previews / remote fallbacks', () => {
  assert.equal(smallPhotoUrl('https://x.olxcdn.com:443/v1/files/abc-PL/image;s=864x1152'), 'https://x.olxcdn.com:443/v1/files/abc-PL/image;s=480x360');
  assert.equal(smallPhotoUrl(null), null);
});
