import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, nowIso } from '../src/db.ts';
import { ingestObservation } from '../src/core/ingest.ts';
import type { ParsedOffer } from '../src/olx/parse.ts';

const olxOffer = (id: string): ParsedOffer => ({
  id, url: `https://www.olx.pl/d/oferta/${id}.html`, title: `OLX ${id}`, description: '', price: 100, currency: 'PLN', negotiable: false,
  priceLabel: null, location: null, sellerType: null, sellerName: null, photos: [], params: {}, createdAt: null, refreshedAt: null, validTo: null, promoted: false,
});
const vintedOffer = (id: string): ParsedOffer => ({
  id, url: `https://www.vinted.pl/items/${id}`, title: `Vinted ${id}`, description: '', price: 50, currency: 'PLN', negotiable: false,
  priceLabel: null, location: null, sellerType: null, sellerName: null, photos: [], params: {}, createdAt: null, refreshedAt: null, validTo: null, promoted: false, source: 'vinted',
});

test('ingestObservation tags each stored offer with its source (default olx, explicit vinted)', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO items (name, query, created_at) VALUES ('A','a',?)").run(nowIso());
  ingestObservation(db, 1, [olxOffer('olx-1'), vintedOffer('vinted-1')], nowIso(), true);
  const rows = Object.fromEntries((db.prepare('SELECT id, source FROM offers').all() as any[]).map((r) => [r.id, r.source]));
  assert.equal(rows['olx-1'], 'olx');
  assert.equal(rows['vinted-1'], 'vinted');
});

test('source is set once on insert and is not disturbed by later re-observations', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO items (name, query, created_at) VALUES ('A','a',?)").run(nowIso());
  ingestObservation(db, 1, [vintedOffer('vinted-2')], nowIso(), true);
  ingestObservation(db, 1, [{ ...vintedOffer('vinted-2'), price: 60 }], nowIso(), true);
  const row = db.prepare('SELECT source, price FROM offers WHERE id=?').get('vinted-2') as any;
  assert.equal(row.source, 'vinted');
  assert.equal(row.price, 60);
});

test('both sources can feed the same item: one offer_items table, each offer carrying its own source', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO items (name, query, vinted_enabled, created_at) VALUES ('A','a',1,?)").run(nowIso());
  ingestObservation(db, 1, [olxOffer('olx-9'), vintedOffer('vinted-9')], nowIso(), true);
  const links = (db.prepare('SELECT offer_id, status FROM offer_items WHERE item_id=1 ORDER BY offer_id').all() as any[]);
  assert.deepEqual(links.map((l) => l.offer_id), ['olx-9', 'vinted-9']);
  assert.ok(links.every((l) => l.status === 'pending'));
});
