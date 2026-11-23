// Synthetic demo data (NOT real OLX offers) so the dashboard can be previewed with a populated history.
// Run against a throwaway DB:  OLX_WATCH_DB=data/demo.db npm run seed:demo
import type { DB } from './db.ts';
import { DB_PATH } from './db.ts';
import { seedItems } from './seed.ts';
import { ingestObservation, setDecision } from './core/ingest.ts';
import type { ParsedOffer } from './olx/parse.ts';

let s = 42;
const rnd = () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296);
const BASE: Record<string, [number, string[]]> = {
  'Honda XR600R': [12500, ['Kraków', 'Opole', 'Rzeszów', 'Poznań']],
  'Honda NX650 Dominator': [14500, ['Warszawa', 'Gdańsk', 'Lublin']],
  'Honda NX500': [32000, ['Kraków', 'Łódź']],
  'Rolex Explorer II': [45000, ['Warszawa']],
  'Line 6 Helix LT': [3900, ['Warszawa', 'Wrocław', 'Łódź']],
  'Line 6 Helix Floor': [4300, ['Katowice', 'Poznań']],
  'Xbox Series X': [1950, ['Warszawa', 'Gdynia', 'Szczecin', 'Lublin', 'Kraków']],
  "Fender Princeton Reverb '65": [6200, ['Warszawa', 'Kraków']],
  "Fender Princeton Reverb '68": [7400, ['Wrocław', 'Gdańsk']],
};

export function buildDemo(db: DB) {
  if (DB_PATH.endsWith('olx-watch.db')) throw new Error('Refusing to write demo data into the real DB; set OLX_WATCH_DB=data/demo.db');
  seedItems(db);
  const items = db.prepare('SELECT id, name FROM items').all() as { id: number; name: string }[];
  const DAYS = 100, STEP_H = 6;
  const end = Date.now();
  const start = end - DAYS * 864e5;
  for (const it of items) {
    const [base, cities] = BASE[it.name] ?? [1000, ['Warszawa']];
    // offers with a lifetime window and a drifting price
    const offers = Array.from({ length: 14 }, (_, i) => {
      const born = start + rnd() * DAYS * 0.85 * 864e5;
      const life = (12 + rnd() * 60) * 864e5;
      return { id: `${it.id}${String(i).padStart(3, '0')}`, born, died: i < 9 ? born + life : Infinity, price: Math.round((base * (0.78 + rnd() * 0.5)) / 10) * 10, drift: -0.012 - rnd() * 0.01 };
    });
    for (let t = start; t <= end; t += STEP_H * 3600e3) {
      const alive: ParsedOffer[] = [];
      for (const o of offers) {
        if (t < o.born || t >= o.died) continue;
        if (rnd() < 0.045) o.price = Math.round((o.price * (1 + (rnd() < 0.8 ? o.drift * 2.5 : 0.05))) / 10) * 10;
        alive.push({
          id: o.id, url: `https://www.olx.pl/d/oferta/demo-${o.id}.html`, title: `[DEMO] ${it.name} ${['stan bardzo dobry', 'komplet', 'okazja', 'pilnie', 'jak nowy', 'po serwisie'][Number(o.id.slice(-3)) % 6]}`,
          description: 'Syntetyczne dane demonstracyjne — to nie jest prawdziwa oferta OLX.', price: o.price, currency: 'PLN', negotiable: false, priceLabel: null,
          location: cities[Number(o.id.slice(-3)) % cities.length], sellerType: Number(o.id.slice(-3)) % 3 ? 'private' : 'business', sellerName: 'demo', photos: [], params: {},
          createdAt: null, refreshedAt: null, validTo: null, promoted: false,
        });
      }
      ingestObservation(db, it.id, alive, new Date(t).toISOString(), true);
    }
    // decisions: most approved, a couple rejected, newest few left pending
    const links = db.prepare('SELECT offer_id FROM offer_items WHERE item_id=? ORDER BY first_seen').all(it.id) as { offer_id: string }[];
    links.forEach((l, i) => {
      if (i < links.length - 3) setDecision(db, it.id, l.offer_id, i % 7 === 3 ? 'rejected' : 'approved', new Date(end - 864e5).toISOString());
    });
    db.prepare("INSERT INTO scrape_runs (item_id, started_at, finished_at, status, pages, found) VALUES (?,?,?,?,?,?)").run(it.id, new Date(end).toISOString(), new Date(end).toISOString(), 'ok', 2, 12);
    db.prepare('UPDATE items SET last_run_at=? WHERE id=?').run(new Date(end).toISOString(), it.id);
  }
  console.log('Demo data written to', DB_PATH);
}
