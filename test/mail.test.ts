import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { ingestObservation, setDecision } from '../src/core/ingest.ts';
import { getMailConfig, localParts, redact } from '../src/mail/config.ts';
import { attempt, processRetries, runDigestIfDue, sendAlertForItem, sendTestMail, mailStatus, MAX_ATTEMPTS } from '../src/mail/service.ts';
import type { ParsedOffer } from '../src/olx/parse.ts';

const ENV = { RESEND_API_KEY: 're_SECRETKEY1234567890', MAIL_FROM: 'Watch <w@example.com>', MAIL_TO: 'owner@example.org', BASE_URL: 'https://x.ts.net/' };
const cfg = (extra: Record<string, string> = {}) => getMailConfig({ ...ENV, ...extra });
const offer = (id: string, price: number, extra: Partial<ParsedOffer> = {}): ParsedOffer => ({
  id, url: `https://www.olx.pl/d/oferta/${id}.html`, title: `Offer ${id}`, description: '', price, currency: 'PLN', negotiable: false, priceLabel: null,
  location: 'Warszawa', sellerType: 'private', sellerName: 'x', photos: ['https://img/' + id + '.jpg'], params: {}, createdAt: null, refreshedAt: null, validTo: null, promoted: false, ...extra,
});
const at = (d: number, h = 0, m = 0) => new Date(Date.UTC(2026, 10, d, h, m));
function mockFetch(responses: Array<{ status: number; body?: any } | 'throw'>) {
  const calls: any[] = [];
  const f = (async (url: string, init: any) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (r === 'throw') throw new Error('socket hang up to ' + ENV.MAIL_TO + ' with ' + ENV.RESEND_API_KEY);
    return new Response(JSON.stringify(r.body ?? { id: 'msg_' + calls.length }), { status: r.status });
  }) as unknown as typeof fetch;
  return { f, calls };
}
function setup() {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO items (name, query, created_at) VALUES ('Alpha','a','x'), ('Beta','b','x')").run();
  return db;
}
const scan = (db: any, item: number, offers: ParsedOffer[], when: Date) => ingestObservation(db, item, offers, when.toISOString(), true);
const rows = (db: any, kind?: string) => db.prepare('SELECT * FROM mail_log' + (kind ? ` WHERE kind='${kind}'` : '') + ' ORDER BY id').all() as any[];

test('config: parsing, defaults, redaction, timezone', () => {
  const c = cfg();
  assert.ok(c.configured); assert.equal(c.baseUrl, 'https://x.ts.net'); assert.equal(c.digestTime, '08:00'); assert.equal(c.alertThrottleMin, 60); assert.equal(c.digestSendEmpty, false);
  assert.ok(!getMailConfig({}).configured);
  assert.equal(cfg({ DIGEST_TIME: '7:05' }).digestTime, '07:05'); assert.equal(cfg({ DIGEST_TIME: 'junk' }).digestTime, '08:00');
  assert.equal(cfg({ ALERTS_ENABLED: '0' }).alertsEnabled, false);
  assert.deepEqual(cfg({ MAIL_TO: 'a@b.pl, c@d.pl' }).to, ['a@b.pl', 'c@d.pl']);
  const r = redact('fail for owner@example.org key re_SECRETKEY1234567890 from w@example.com', c);
  assert.ok(!/owner@|SECRETKEY|w@example/.test(r));
  assert.deepEqual(localParts(new Date('2026-11-23T07:05:00Z'), 'Europe/Warsaw'), { date: '2026-11-23', hm: '08:05' }); // CET = UTC+1
  assert.deepEqual(localParts(new Date('2026-07-01T22:30:00Z'), 'Europe/Warsaw'), { date: '2026-07-02', hm: '00:30' }); // CEST, next day
});

test('resend request shape: bearer auth, idempotency key, recipients', async () => {
  const db = setup(); const m = mockFetch([{ status: 200 }]);
  const r = await sendTestMail(db, { cfg: cfg(), fetchImpl: m.f, now: () => at(23, 9) });
  assert.equal(r.result, 'sent'); assert.equal(r.resend_id, 'msg_1');
  const c = m.calls[0];
  assert.equal(c.url, 'https://api.resend.com/emails');
  assert.equal(c.init.headers.authorization, 'Bearer ' + ENV.RESEND_API_KEY);
  assert.match(c.init.headers['idempotency-key'], /^olxw-test-\d+$/);
  assert.deepEqual(c.body.to, ['owner@example.org']);
});

test('alerts: one batched email per scan, only pending non-baseline offers, link + photo + price', async () => {
  const db = setup(); const m = mockFetch([{ status: 200 }]); const deps = { cfg: cfg(), fetchImpl: m.f, now: () => at(23, 10) };
  scan(db, 1, [offer('old1', 100), offer('old2', 200)], at(22, 6)); // opening snapshot
  assert.equal(await sendAlertForItem(db, 1, deps), 'none', 'baseline offers never alert');
  scan(db, 1, [offer('old1', 100), offer('old2', 200), offer('n1', 300), offer('n2', 400), offer('n3', 500)], at(23, 9));
  setDecision(db, 1, 'n3', 'rejected'); setDecision(db, 1, 'old1', 'approved');
  assert.equal(await sendAlertForItem(db, 1, deps), 'sent');
  assert.equal(m.calls.length, 1);
  const html: string = m.calls[0].body.html;
  assert.match(m.calls[0].body.subject, /Alpha: 2 new offers/);
  assert.ok(html.includes('Offer n1') && html.includes('Offer n2'));
  assert.ok(!html.includes('Offer n3') && !html.includes('Offer old'), 'rejected / baseline excluded');
  assert.ok(html.includes('https://x.ts.net/#/offer/n1') && html.includes('https://img/n1.jpg') && html.includes('300 zł'));
  // nothing new -> no second email
  assert.equal(await sendAlertForItem(db, 1, { ...deps, now: () => at(23, 12) }), 'none');
  assert.equal(m.calls.length, 1);
});

test('alerts: throttle holds new offers back, next scan after the window sends them', async () => {
  const db = setup(); const m = mockFetch([{ status: 200 }]);
  const d = (h: number, mi = 0) => ({ cfg: cfg(), fetchImpl: m.f, now: () => at(23, h, mi) });
  scan(db, 1, [offer('b', 1)], at(22, 6));
  scan(db, 1, [offer('b', 1), offer('a1', 1)], at(23, 9)); assert.equal(await sendAlertForItem(db, 1, d(9, 1)), 'sent');
  scan(db, 1, [offer('b', 1), offer('a1', 1), offer('a2', 1)], at(23, 9, 20)); assert.equal(await sendAlertForItem(db, 1, d(9, 21)), 'throttled');
  assert.equal(m.calls.length, 1);
  scan(db, 1, [offer('b', 1), offer('a1', 1), offer('a2', 1), offer('a3', 1)], at(23, 10, 5));
  assert.equal(await sendAlertForItem(db, 1, d(10, 6)), 'sent');
  const html: string = m.calls[1].body.html;
  assert.ok(html.includes('Offer a2') && html.includes('Offer a3') && !html.includes('Offer a1'), 'second mail covers only what the first did not');
  // another item is not throttled by item 1
  scan(db, 2, [offer('z0', 1)], at(22, 6)); scan(db, 2, [offer('z0', 1), offer('z1', 1)], at(23, 10, 5));
  assert.equal(await sendAlertForItem(db, 2, d(10, 7)), 'sent');
});

test('alerts: mute and global switch skip silently and advance the cursor (no backlog dump later)', async () => {
  const db = setup(); const m = mockFetch([{ status: 200 }]);
  scan(db, 1, [offer('b', 1)], at(22, 6)); scan(db, 1, [offer('b', 1), offer('m1', 1)], at(23, 9));
  db.prepare('UPDATE items SET muted=1 WHERE id=1').run();
  assert.equal(await sendAlertForItem(db, 1, { cfg: cfg(), fetchImpl: m.f, now: () => at(23, 10) }), 'muted');
  db.prepare('UPDATE items SET muted=0 WHERE id=1').run();
  assert.equal(await sendAlertForItem(db, 1, { cfg: cfg(), fetchImpl: m.f, now: () => at(23, 11) }), 'none', 'muted-period offers are not sent after unmuting');
  scan(db, 1, [offer('b', 1), offer('m1', 1), offer('m2', 1)], at(23, 12));
  assert.equal(await sendAlertForItem(db, 1, { cfg: cfg({ ALERTS_ENABLED: '0' }), fetchImpl: m.f, now: () => at(23, 13) }), 'disabled');
  assert.equal(m.calls.length, 0);
  assert.equal(await sendAlertForItem(db, 1, { cfg: getMailConfig({}), fetchImpl: m.f }), 'off');
});

test('digest: sent once per local day at/after DIGEST_TIME, since = last digest, skipped when empty', async () => {
  const db = setup(); const m = mockFetch([{ status: 200 }]);
  const deps = (when: Date, extra = {}) => ({ cfg: cfg(extra), fetchImpl: m.f, now: () => when });
  scan(db, 1, [offer('b', 1)], at(21, 6));
  scan(db, 1, [offer('b', 1), offer('x1', 1)], at(22, 12));
  assert.equal(await runDigestIfDue(db, deps(at(23, 6, 59))), 'not-due'); // 07:59 Warsaw
  assert.equal(await runDigestIfDue(db, deps(at(23, 7, 0))), 'sent');       // 08:00 Warsaw
  assert.equal(await runDigestIfDue(db, deps(at(23, 9))), 'not-due', 'already sent today');
  assert.equal(m.calls.length, 1);
  assert.match(m.calls[0].body.html, /Offer x1/);
  // next day: nothing new -> skipped, no email
  assert.equal(await runDigestIfDue(db, deps(at(24, 8))), 'skipped');
  assert.equal(m.calls.length, 1);
  // day after: x2 appeared on the 24th evening -> in this digest, x1 not repeated
  scan(db, 1, [offer('b', 1), offer('x1', 1), offer('x2', 1)], at(24, 19));
  assert.equal(await runDigestIfDue(db, deps(at(25, 8))), 'sent');
  assert.ok(m.calls[1].body.html.includes('Offer x2') && !m.calls[1].body.html.includes('Offer x1'));
  // restart-safety: a fresh call the same day never re-sends
  assert.equal(await runDigestIfDue(db, deps(at(25, 15))), 'not-due');
  // empty-day opt-in
  assert.equal(await runDigestIfDue(db, deps(at(26, 8), { DIGEST_SEND_EMPTY: '1' })), 'sent');
  assert.match(m.calls[2].body.subject, /nothing new/);
  assert.equal(await runDigestIfDue(db, { cfg: getMailConfig({}) }), 'off');
});

test('digest: a scan still running holds the window end so its offers are not skipped', async () => {
  const db = setup(); const m = mockFetch([{ status: 200 }]);
  scan(db, 1, [offer('b', 1)], at(21, 6));
  db.prepare("INSERT INTO scrape_runs (item_id, started_at, status) VALUES (2, ?, 'running')").run(at(23, 6, 58).toISOString());
  scan(db, 2, [offer('l1', 1)], at(23, 6, 58)); // baseline of item 2... plus
  scan(db, 1, [offer('b', 1), offer('late', 1)], at(23, 6, 59)); // first seen after the running scan started
  await runDigestIfDue(db, { cfg: cfg(), fetchImpl: m.f, now: () => at(23, 7, 1) });
  assert.ok(rows(db, 'digest')[0].until <= at(23, 6, 58).toISOString());
  db.prepare("UPDATE scrape_runs SET status='ok'").run();
  // next day's digest still covers 'late'
  await runDigestIfDue(db, { cfg: cfg(), fetchImpl: m.f, now: () => at(24, 7, 1) });
  assert.ok(m.calls.some((c) => c.body.html.includes('Offer late')));
});

test('delivery: transient failure retries with backoff; success records Resend id; no double send', async () => {
  const db = setup(); const m = mockFetch([{ status: 500, body: { message: 'boom' } }, 'throw', { status: 200 }]);
  let now = at(23, 10); const deps = { cfg: cfg(), fetchImpl: m.f, now: () => now };
  scan(db, 1, [offer('b', 1)], at(22, 6)); scan(db, 1, [offer('b', 1), offer('n', 5)], at(23, 9));
  assert.equal(await sendAlertForItem(db, 1, deps), 'retry');
  let r = rows(db, 'alert')[0];
  assert.equal(r.status, 'retry'); assert.equal(r.attempts, 1); assert.equal(r.next_retry_at, at(23, 10, 1).toISOString());
  assert.equal(await processRetries(db, deps), 0, 'not yet due');
  now = at(23, 10, 2); assert.equal(await processRetries(db, deps), 1);
  r = rows(db, 'alert')[0]; assert.equal(r.attempts, 2); assert.equal(r.next_retry_at, at(23, 10, 7).toISOString());
  assert.ok(!/owner@|SECRETKEY/.test(r.error), 'error text redacted');
  assert.equal(mailStatus(db, deps.cfg).retrying, 1);
  now = at(23, 10, 8); await processRetries(db, deps);
  r = rows(db, 'alert')[0]; assert.equal(r.status, 'sent'); assert.equal(r.resend_id, 'msg_3'); assert.equal(r.attempts, 3);
  now = at(23, 14); assert.equal(await processRetries(db, deps), 0);
  assert.equal(m.calls.length, 3);
  assert.equal(new Set(m.calls.map((c) => c.init.headers['idempotency-key'])).size, 1, 'same idempotency key on every retry');
  const st = mailStatus(db, deps.cfg); assert.equal(st.last_sent!.kind, 'alert'); assert.equal(st.retrying, 0);
});

test('delivery: permanent error (401) fails immediately; exhausted retries fail; failed windows are re-covered next time', async () => {
  const db = setup(); const m = mockFetch([{ status: 401, body: { message: 'API key is invalid' } }]);
  let now = at(23, 10); const deps = { cfg: cfg(), fetchImpl: m.f, now: () => now };
  scan(db, 1, [offer('b', 1)], at(22, 6)); scan(db, 1, [offer('b', 1), offer('n', 5)], at(23, 9));
  assert.equal(await sendAlertForItem(db, 1, deps), 'failed');
  assert.equal(rows(db, 'alert')[0].attempts, 1);
  assert.equal(mailStatus(db, deps.cfg).last!.status, 'failed');
  // key fixed: the next alert covers the same offer again
  const ok = mockFetch([{ status: 200 }]); now = at(23, 12);
  assert.equal(await sendAlertForItem(db, 1, { ...deps, fetchImpl: ok.f }), 'sent');
  assert.ok(ok.calls[0].body.html.includes('Offer n'));
  // exhaustion
  const db2 = setup(); const bad = mockFetch([{ status: 503 }]); let t = at(23, 10);
  const d2 = { cfg: cfg(), fetchImpl: bad.f, now: () => t };
  scan(db2, 1, [offer('b', 1)], at(22, 6)); scan(db2, 1, [offer('b', 1), offer('n', 5)], at(23, 9));
  await sendAlertForItem(db2, 1, d2);
  for (let i = 0; i < MAX_ATTEMPTS; i++) { t = new Date(t.getTime() + 3 * 3600e3); await processRetries(db2, d2); }
  assert.equal(rows(db2, 'alert')[0].status, 'failed'); assert.equal(rows(db2, 'alert')[0].attempts, MAX_ATTEMPTS); assert.equal(bad.calls.length, MAX_ATTEMPTS);
});

test('delivery: a stuck "pending" row (crash mid-send) is retried, but an in-flight attempt is never duplicated', async () => {
  const db = setup(); const m = mockFetch([{ status: 200 }]);
  const now = at(23, 10);
  db.prepare(`INSERT INTO mail_log (kind, created_at, since, until, subject, html, status) VALUES ('alert', ?, 'a', 'b', 's', '<p>x</p>', 'pending')`).run(at(23, 9).toISOString());
  const deps = { cfg: cfg(), fetchImpl: m.f, now: () => now };
  const [a, b] = await Promise.all([attempt(db, 1, deps), attempt(db, 1, deps)]);
  assert.deepEqual([a, b].sort(), ['busy', 'sent']); assert.equal(m.calls.length, 1);
});

test('mail:test without config does nothing; status reports off', async () => {
  const db = setup(); const m = mockFetch([{ status: 200 }]);
  const r = await sendTestMail(db, { cfg: getMailConfig({}), fetchImpl: m.f });
  assert.equal(r.result, 'failed'); assert.equal(m.calls.length, 0);
  assert.equal(mailStatus(db, getMailConfig({})).configured, false);
});
