import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, nowIso } from '../src/db.ts';
import { ingestObservation, setDecision } from '../src/core/ingest.ts';
import { clearlyQualifies, runAutopilot, backlogCandidates, type AutoItem, type AutoOffer } from '../src/core/autopilot.ts';
import { planAlert, pendingCount } from '../src/core/alerts.ts';
import { renderDigestHtml, buildDigest } from '../src/core/digest.ts';
import { scrapeItem } from '../src/scraper.ts';
import { createApp } from '../src/api.ts';
import { OlxClient } from '../src/olx/client.ts';
import { getMailConfig } from '../src/mail/config.ts';

const base: AutoItem = { name: 'Honda XR600R', query: 'honda xr600r', require_terms: 'xr600', exclude_terms: 'czesci,kufer', price_min: 5000, price_max: 20000, year_min: 1990, year_max: 2000, year_unknown_ok: 1 };
const good: AutoOffer = { title: 'Honda XR600 R 1996', description: '', price: 12000, currency: 'PLN', year: 1996, year_source: 'attr', params: {} };
const q = (over: Partial<AutoOffer>, item: Partial<AutoItem> = {}, ctx: any = {}) => clearlyQualifies({ ...base, ...item }, { ...good, ...over }, ctx);
const held = (r: ReturnType<typeof q>, re: RegExp) => { assert.equal(r.ok, false, JSON.stringify(r)); assert.ok(r.held.some((h) => re.test(h)), r.held.join('; ')); };

test('a clear match qualifies and says what matched', () => {
  const r = q({}); assert.deepEqual(r.held, []); assert.equal(r.ok, true); assert.ok(r.matched.includes('year 1996 (attr)') && r.matched.some((m) => /price/.test(m)) && r.matched.includes('must-contain in title'));
});
test('every ambiguity keeps the offer for the owner (never auto-approved)', () => {
  held(q({ price: null }), /no price/); held(q({ price: 0 }), /no price/); held(q({ currency: 'EUR' }), /EUR/);
  held(q({ price: 4999 }), /below min/); held(q({ price: 20001 }), /above max/); assert.equal(q({ price: 5000 }).ok, true); assert.equal(q({ price: 20000 }).ok, true);
  held(q({ price: 5100 }, {}, { median: 16000, approvedCount: 8 }), /usual/); assert.equal(q({ price: 5100 }, {}, { median: 16000, approvedCount: 4 }).ok, true, 'too few approved to judge');
  // year: unknown never passes, even with "include unknown"; a title-read year only when the owner includes unknowns; description never
  held(q({ year: null, year_source: null }), /year unknown/); held(q({ year_source: 'title' }, { year_unknown_ok: 0 }), /guessed from the title/); assert.equal(q({ year_source: 'title' }).ok, true); held(q({ year_source: 'desc' }), /description/); held(q({ year: 2005 }), /year 2005/);
  // terms
  held(q({ title: 'Honda motocykl 1996' }), /not in the title/); held(q({ title: 'Honda motocykl', description: 'xr600 w opisie' }), /not in the title/);
  held(q({ title: 'Honda XR600 części' }), /excluded/); held(q({ title: 'Kufer do XR600' }), /excluded/);
  for (const t of ['Kupię XR600', 'XR600 uszkodzony', 'XR600 zamienię na quada', 'Szukam xr600', 'XR600 na części', 'samo pudełko XR600']) assert.equal(q({ title: t }, { exclude_terms: '' }).ok, false, t);
  // the item's own search words must stand in the title even when the owner's filter is looser (real case from the screenshot review)
  const usual = { median: 1500, approvedCount: 10 };
  const xbox = { name: 'Xbox Series X', query: 'xbox series x', require_terms: 'Xbox|xbox series x', exclude_terms: 'PlayStation|Series S', price_min: null, price_max: null, year_min: null, year_max: null };
  for (const t of ['Xbox seria s tylko gotówka', 'Xbox serie S 512 + 2 pady', 'Xbox one X +Kinect+2 Pady + Gry', 'Konsola xbox S', 'Cyber Punk xbox series x/s', 'Gra FIFA na Xbox Series X', 'Pad Xbox Series X', 'Etui Xbox Series X']) assert.equal(q({ title: t, price: 1500 }, xbox, usual).ok, false, t);
  for (const t of ['Microsoft Xbox Series X 1 TB', 'Xbox Series X idealny stan', 'XBOX SERIES-X używany']) assert.deepEqual(q({ title: t, price: 1500 }, xbox, usual).held, [], t);
  assert.equal(q({ title: 'Pad Xbox Series X', price: 1500 }, { ...xbox, query: 'pad xbox series x', name: 'Pad Xbox Series X' }, usual).ok, true, 'an accessory item may mention its own word');
  // no price reference, an exact-title repeat of a reject, spare parts, and a tighter median window
  held(q({ title: 'Microsoft Xbox Series X 1 TB', price: 1500 }, xbox), /no price reference/);
  held(q({ title: 'Microsoft Xbox Series X 1 TB', price: 1500 }, xbox, { ...usual, rejectedTitles: new Set(['microsoftxboxseriesx1tb']) }), /already rejected/);
  held(q({ title: 'Seagate Storage Expansion Card Xbox Series X', price: 1500 }, xbox, usual), /mentions/);
  held(q({ title: 'Osłona silnika Honda XR600', price: 12000 }), /oslona|silnik/);
  held(q({ title: 'Xbox Series X', price: 700 }, xbox, usual), /usual/); held(q({ title: 'Xbox Series X', price: 3100 }, xbox, usual), /usual/);
  // without must-contain terms every search word has to be in the title
  held(q({ title: 'Honda CB 500' }, { require_terms: '' }), /search word/); assert.equal(q({ title: 'Sprzedam Honda XR600R' }, { require_terms: null, year_min: null, year_max: null }).ok, true);
  held(q({}, { require_terms: '', query: '', name: '' }), /no search words/);
  // condition
  held(q({}, { condition: 'used' }), /condition not stated/); assert.equal(q({ params: { Stan: 'Używane' } }, { condition: 'used' }).ok, true); held(q({ params: { Stan: 'Nowe' } }, { condition: 'used' }), /condition is new/);
});
test('attribute filters: only OLX\'s own value passes; a title guess only with "include unknown"; no value never passes', () => {
  const values = { model: [{ label: 'Discovery', value: 'discovery' }, { label: 'Discovery Sport', value: 'discovery-sport' }] };
  const item = { require_terms: 'discovery', query: 'discovery', exclude_terms: '', year_min: null, year_max: null, price_min: null, price_max: null };
  const attr = (ok: number) => ({ median: 12000, approvedCount: 10, attr: { attrs: { model: ['discovery'] }, attr_unknown_ok: ok, attr_values: values, make: 'Land Rover' } });
  const t = { title: 'Land Rover Discovery HSE' };
  assert.equal(q({ ...t, params: { '@model': 'discovery' } }, item, attr(0)).ok, true);
  held(q({ ...t, params: { '@model': 'discovery-sport' } }, item, attr(0)), /model is/);
  held(q({ ...t, params: {} }, item, attr(0)), /not stated by OLX/, );
  assert.equal(q({ ...t, params: {} }, item, attr(1)).ok, true, 'title-tier value accepted only because include-unknown is on');
  held(q({ title: 'Land Rover Discovery Sport', params: {} }, item, attr(1)), /not stated/); held(q({ title: 'Samochód discovery-podobny terenowy', params: {} }, { ...item, require_terms: 'terenowy' }, { ...attr(1), attr: { ...attr(1).attr, attr_values: { model: [] } } }), /not stated/);
});

const offer = (id: string, extra: any = {}) => ({ id, url: 'u', title: `XR600 offer ${id}`, description: '', price: 100, currency: 'PLN', negotiable: false, priceLabel: null, location: null, sellerType: 'private', sellerName: null, photos: [], params: {}, createdAt: null, refreshedAt: null, validTo: null, promoted: false, year: null, yearSource: null, categoryId: null, ...extra } as any);
function setup() {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO items (name, query, require_terms, price_min, created_at) VALUES ('XR','xr600','xr600',50,?)").run('2026-11-01T00:00:00.000Z');
  const app = createApp(db, new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: (async () => new Response('', { status: 200 })) as any }), getMailConfig({}));
  const req = (path: string, method = 'GET', body?: any) => app.request(path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const row = (id: string) => db.prepare('SELECT status, auto, out_of_scope FROM offer_items WHERE item_id=1 AND offer_id=?').get(id) as any;
  const status = (ids: string[]) => ids.map((i) => `${i}:${row(i).status}${row(i).auto ? '*' : ''}`).join(' ');
  const on = () => db.prepare('UPDATE items SET autopilot=1 WHERE id=1').run();
  ingestObservation(db, 1, [offer('base')], '2026-11-01T10:00:00.000Z', true);   // opening snapshot
  return { db, app, req, row, status, on };
}
const scan = (db: any, offers: any[], at: string, opts: any = {}) => { const r = ingestObservation(db, 1, offers, at, false); return runAutopilot(db, 1, r.newOffers, { at, ...opts }); };

test('off by default; when on: only clear new offers; never the opening snapshot or the first pass after an edit; everything is logged', () => {
  const { db, status, on } = setup();
  assert.equal((db.prepare('SELECT autopilot a FROM items').get() as any).a, 0);
  assert.deepEqual(scan(db, [offer('a')], '2026-11-02T10:00:00.000Z').approved, []); assert.equal(status(['a']), 'a:pending');
  on();
  const r = scan(db, [offer('b'), offer('c', { title: 'XR600 uszkodzony' }), offer('d', { price: null }), offer('a')], '2026-11-03T10:00:00.000Z');
  assert.deepEqual(r.approved, ['b']); assert.equal(status(['a', 'b', 'c', 'd', 'base']), 'a:pending b:approved* c:pending d:pending base:pending', 'existing pending offers are never touched');
  assert.deepEqual(scan(db, [offer('e')], '2026-11-04T10:00:00.000Z', { baseline: true }).approved, []); assert.deepEqual(scan(db, [offer('f')], '2026-11-04T11:00:00.000Z', { afterEdit: true }).skipped, 'first scan after a search edit'); assert.equal(status(['e', 'f']), 'e:pending f:pending');
  const log = db.prepare('SELECT action, offer_id, detail FROM autopilot_log ORDER BY id').all() as any[];
  assert.ok(log.some((l) => l.action === 'approved' && l.offer_id === 'b' && JSON.parse(l.detail).matched.length)); assert.ok(log.some((l) => l.action === 'held' && l.offer_id === 'c' && /uszkodzon/.test(l.detail))); assert.ok(log.some((l) => l.action === 'skipped'));
});

test('flood rail: beyond the limit autopilot pauses itself, the rest stays pending, later scans do nothing until resumed', async () => {
  process.env.OLX_WATCH_AUTOPILOT_MAX = '3';
  try {
    const { db, status, on, req } = setup(); on();
    const r = scan(db, ['f1', 'f2', 'f3', 'f4', 'f5'].map((i) => offer(i)), '2026-11-02T10:00:00.000Z');
    assert.equal(r.approved.length, 3); assert.equal(r.paused, true); assert.equal(status(['f4', 'f5']), 'f4:pending f5:pending');
    const it = db.prepare('SELECT autopilot_paused_at p, autopilot_note n FROM items').get() as any; assert.ok(it.p); assert.match(it.n, /paused itself/);
    assert.equal(scan(db, [offer('g')], '2026-11-02T11:00:00.000Z').skipped, 'paused'); assert.equal(status(['g']), 'g:pending');
    assert.equal((await req('/api/items/1/autopilot/resume', 'POST', {})).status, 200); assert.deepEqual(scan(db, [offer('h')], '2026-11-02T12:00:00.000Z').approved, ['h']);
  } finally { delete process.env.OLX_WATCH_AUTOPILOT_MAX; }
});

test('alerts and digest still report auto-approved offers as new; pending numbers do not include them', () => {
  const { db, on } = setup(); on(); scan(db, [offer('n1'), offer('n2', { title: 'XR600 uszkodzony' })], '2026-11-02T10:00:00.000Z');
  const plan = planAlert(db, 1, { now: new Date('2026-11-02T12:00:00Z'), cursor: null, lastAlertAt: null, throttleMin: 30, enabled: true, baseUrl: 'http://x' });
  assert.equal(plan.state, 'send'); assert.deepEqual(plan.offers.map((o) => `${o.id}:${o.status}:${o.auto}`).sort(), ['n1:approved:true', 'n2:pending:false']);
  assert.match(renderDigestHtml(buildDigest(db, '2026-11-01T12:00:00.000Z', 1, undefined, 'http://x')), /auto-approved/);
  db.prepare('UPDATE items SET muted=1').run(); assert.equal(planAlert(db, 1, { now: new Date('2026-11-02T12:00:00Z'), cursor: null, lastAlertAt: null, throttleMin: 30, enabled: true, baseUrl: 'http://x' }).state, 'muted', 'mute rules still apply');
  assert.equal(pendingCount(db), 2, 'base + n2');
  // a manually approved offer is not "news"
  setDecision(db, 1, 'n2', 'approved'); assert.deepEqual(planAlert(db, 1, { now: new Date('2026-11-02T12:00:00Z'), cursor: null, lastAlertAt: null, throttleMin: 30, enabled: true, baseUrl: 'http://x' }).offers.map((o) => o.id), ['n1']);
});

test('enabling does nothing to the backlog; the explicit action approves only qualifying ones; undo and manual decisions reset the marker', async () => {
  const { db, req, row, status } = setup();
  ingestObservation(db, 1, [offer('p1'), offer('p2', { title: 'XR600 na części' }), offer('p3')], '2026-11-02T10:00:00.000Z', false);
  assert.equal((await req('/api/items/1/autopilot/backlog', 'POST', { ids: ['p1'] })).status, 409, 'not while autopilot is off');
  assert.equal((await req('/api/items/1', 'PATCH', { autopilot: true })).status, 200); assert.equal(status(['p1', 'p2', 'p3', 'base']), 'p1:pending p2:pending p3:pending base:pending', 'turning it on changes nothing');
  const b = await (await req('/api/items/1/autopilot/backlog')).json() as any; assert.equal(b.count, 3); assert.deepEqual(b.offers.map((o: any) => o.id).sort(), ['base', 'p1', 'p3']);
  const done = await (await req('/api/items/1/autopilot/backlog', 'POST', { ids: ['p1', 'p2', 'zzz'] })).json() as any; assert.deepEqual(done.ids, ['p1']); assert.equal(status(['p1', 'p2', 'p3']), 'p1:approved* p2:pending p3:pending');
  assert.equal(((await (await req('/api/items/1/offers?view=auto')).json()) as any[]).map((o) => o.id).join(), 'p1');
  assert.equal((await (await req('/api/items/1')).json() as any).counts.auto, 1); assert.deepEqual((await (await req('/api/inbox')).json() as any).auto.map((a: any) => [a.id, a.auto]), [[1, 1]]);
  await req('/api/items/1/decisions', 'POST', { ids: done.ids, status: 'pending' }); assert.deepEqual([row('p1').status, row('p1').auto], ['pending', 0]);
  const log = await (await req('/api/items/1/autopilot/log')).json() as any[]; assert.deepEqual(log.map((l) => l.action), ['undone', 'backlog', 'enabled']);
  db.prepare("UPDATE offers SET title='=HYPERLINK(1)' WHERE id='p1'").run(); const csv = await (await req('/api/items/1/autopilot/log?format=csv')).text(); assert.match(csv, /^at,item_id,offer_id,action/); assert.ok(csv.includes('"\'=HYPERLINK(1)"'), 'formula injection neutralised');
  // a manual approve is not "auto"
  setDecision(db, 1, 'p3', 'approved'); assert.equal(row('p3').auto, 0);
});

test('scope change: auto-approved offers follow the normal rules (flagged out of scope, never deleted)', async () => {
  const { db, req, row, on } = setup(); on(); scan(db, [offer('s1', { price: 100 }), offer('s2', { price: 900 })], '2026-11-02T10:00:00.000Z');
  assert.equal(row('s2').auto, 1); await req('/api/items/1', 'PATCH', { price_max: 500 });
  assert.deepEqual([row('s2').status, row('s2').auto, row('s2').out_of_scope], ['approved', 1, 1]); assert.equal(row('s1').out_of_scope, 0);
  assert.equal(((await (await req('/api/items/1/offers?view=auto')).json()) as any[]).map((o) => o.id).join(), 's1'); assert.equal((db.prepare('SELECT COUNT(*) c FROM offer_items').get() as any).c, 3);
});

test('a real scan with autopilot on never auto-approves the opening snapshot', async () => {
  const db = openDb(':memory:'); db.prepare("INSERT INTO items (id, name, query, require_terms, price_min, autopilot, created_at) VALUES (99,'XR600','xr600','xr600',1000,1,?)   /* own id: earlier tests may still be scanning item 1 */").run(nowIso());
  const html = readFileSync(new URL('./fixtures/xr600r_p1.html', import.meta.url), 'utf8');
  const client = new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: (async () => new Response(html, { status: 200 })) as any });
  await scrapeItem(db, client, 99, { photos: false });
  const n = db.prepare("SELECT SUM(status='approved') a, COUNT(*) c FROM offer_items").get() as any; assert.ok(n.c > 0); assert.equal(n.a, 0);
  assert.ok(backlogCandidates(db, 99).every((c) => !/silnik|spr[eę]żyn|łożysk|szcz[eę]ki|osłon/i.test(c.title)), 'on real search results, spare parts never qualify');
});
