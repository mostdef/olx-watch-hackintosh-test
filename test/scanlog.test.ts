import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, nowIso } from '../src/db.ts';
import { scrapeAll, scrapeItem } from '../src/scraper.ts';
import { scanSession, scanActive, scanStream, holdScan, emit, resetScanLog } from '../src/core/scanlog.ts';
import { createApp } from '../src/api.ts';
import { OlxClient } from '../src/olx/client.ts';
import { getMailConfig } from '../src/mail/config.ts';

const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}.html`, import.meta.url), 'utf8');
/** Scripted OLX: q-fail answers 504; q-half answers 504 from page 2; everything else gets the two real XR600R result pages. */
function fakeClient(gate?: () => Promise<void>) {
  return new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: (async (url: any) => {
    const u = String(url); await gate?.();
    if (u.includes('q-fail') || (u.includes('q-half') && u.includes('page=2'))) return new Response('gateway', { status: 504 });
    return new Response(fx(u.includes('page=2') ? 'xr600r_p2' : 'xr600r_p1'), { status: 200 });
  }) as any });
}
function setup(items: [number, string, string, number][]) {
  resetScanLog(); const db = openDb(':memory:');
  for (const [id, name, query, pages] of items) db.prepare('INSERT INTO items (id, name, query, max_pages, created_at) VALUES (?,?,?,?,?)').run(id, name, query, pages, nowIso());
  return db;
}
const texts = () => scanSession()!.events.map((e) => `${e.type}/${e.level}: ${e.text}`);

test('scan all: start, item, page N of M with running counts, done, partial, failure, summary — in order (items run in a shuffled order, one at a time)', async () => {
  const db = setup([[101, 'Alpha', 'xr600r', 4], [102, 'Many', 'many', 1], [103, 'Broken', 'fail', 4], [104, 'Half', 'half', 4]]);
  await scrapeAll(db, fakeClient(), { photos: false });
  const t = texts(), s = scanSession()!;
  assert.equal(scanActive(), false); assert.deepEqual(s.events.map((e) => e.seq), s.events.map((_, i) => i + 1));
  assert.match(t[0], /^start\/info: Scanning 4 items/);
  const startA = t.findIndex((x) => x === 'item/info: Alpha — scanning…');
  assert.ok(startA > 0);
  assert.match(t[startA + 1], /^page\/info: Alpha — page 1\/\d — \d+ found, \d+ match your filters, \d+ new$/); assert.match(t[startA + 2], /^page\/info: Alpha — page 2\/\d+ — /);
  const doneA = t.find((x) => x.startsWith('item_done') && x.includes('Alpha'))!; assert.match(doneA, /^item_done\/(ok|warn): Alpha — done \((ok|partial)\) — \d+ offers, \d+ new, 0 price changes/);
  assert.ok(t.indexOf(doneA) > startA);
  // items run one at a time, whatever (shuffled) order they land in: each one only starts once the previous is fully done
  const itemLines = t.filter((x) => x.startsWith('item/info:') || x.startsWith('item_done'));
  for (let k = 1; k < itemLines.length; k++) if (itemLines[k].startsWith('item/info:')) assert.ok(itemLines[k - 1].startsWith('item_done'), 'an item only starts once the previous one is done');
  assert.ok(t.some((x) => /^item_done\/warn: Many — done \(partial\) — .*Fetched 1 of \d+ result pages \(max_pages cap\) — removal detection skipped/.test(x)), 'partial says so, in the same words as today');
  assert.ok(t.some((x) => x === 'item_done/error: Broken — FAILED (error): HTTP 504 for ' + x.split('HTTP 504 for ')[1]), 'the 504 is in the log');
  const half = t.findIndex((x) => /^note\/error: Half — page 2 failed: HTTP 504/.test(x)); assert.ok(half > 0, 'a failing page is reported the moment it happens'); assert.match(t[half + 1], /^item_done\/warn: Half — done \(partial\) — .*Stopped after 1 page\(s\): HTTP 504/);
  assert.match(t.at(-1)!, /^summary\/error: Done — 4 items scanned · \d ok · \d partial · 1 failed · \d+ new · 0 price changes · \d+s$/);
});

test('a single item scan uses the same log; concurrent scans share one session with one summary; a blocked OLX says what was skipped', async () => {
  const db = setup([[111, 'One', 'xr600r', 1]]);
  await scrapeItem(db, fakeClient(), 111, { photos: false });
  assert.deepEqual(scanSession()!.events.map((e) => e.type), ['item', 'page', 'item_done', 'summary']);
  const db2 = setup([[121, 'A', 'xr600r', 1], [122, 'B', 'xr600r', 1]]);
  await Promise.all([scrapeItem(db2, fakeClient(), 121, { photos: false }), scrapeItem(db2, fakeClient(), 122, { photos: false })]);
  assert.equal(scanSession()!.events.filter((e) => e.type === 'summary').length, 1); assert.match(scanSession()!.events.at(-1)!.text, /2 items scanned/);
  const db3 = setup([[131, 'Blocked', 'x', 1], [132, 'Never', 'y', 1]]);
  const blocked = new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: (async () => new Response('no', { status: 403 })) as any });
  await scrapeAll(db3, blocked, { photos: false });
  assert.ok(texts().some((x) => /FAILED \(blocked\)/.test(x))); assert.ok(texts().some((x) => /1 item not scanned/.test(x)));
});

/** Read SSE events from a stream until `until` says stop (or it ends). */
async function read(stream: ReadableStream<Uint8Array>, until: (ev: { event: string; id?: string; data: any }) => boolean) {
  const r = stream.getReader(), dec = new TextDecoder(); let buf = ''; const out: { event: string; id?: string; data: any }[] = [];
  for (;;) {
    const { value, done } = await r.read(); if (done) break; buf += dec.decode(value, { stream: true });
    let i; while ((i = buf.indexOf('\n\n')) >= 0) { const block = buf.slice(0, i); buf = buf.slice(i + 2); const f = Object.fromEntries(block.split('\n').map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 2)])); if (!f.event) continue; const e = { event: f.event, id: f.id, data: JSON.parse(f.data) }; out.push(e); if (until(e)) { await r.cancel(); return out; } }
  }
  return out;
}

test('reconnect mid-scan: replays what was missed, no duplicates, then follows live to the end', async () => {
  resetScanLog(); const release = holdScan();
  emit('start', 'one'); emit('item', 'two'); emit('page', 'three');
  const first = await read(scanStream(), (e) => e.data.text === 'two');            // viewer drops after the second line
  const sid = first.find((e) => e.event === 'session')!.data.id, lastId = first.at(-1)!.id!; assert.equal(lastId, `${sid}:2`);
  emit('page', 'four (while away)');
  setTimeout(() => { emit('item_done', 'five (live)'); release(); }, 30);
  const again = await read(scanStream({ session: sid, after: 2 }), (e) => e.event === 'end');
  assert.deepEqual(again.filter((e) => e.event === 'line').map((e) => e.data.text.replace(/^Done.*/, 'Done')), ['three', 'four (while away)', 'five (live)', 'Done']);
  // a viewer with a stale id from an older session gets the whole current one; after the end it still replays everything and closes
  const late = await read(scanStream({ session: 'old', after: 99 }), (e) => e.event === 'end'); assert.equal(late.filter((e) => e.event === 'line').length, 6); assert.equal(late.find((e) => e.event === 'session')!.data.active, false);
  resetScanLog(); const idle = await read(scanStream(), () => false); assert.deepEqual(idle.map((e) => e.event), ['idle']);
});

test('http: SSE headers, Last-Event-ID resume, 409 while a scan is running, heartbeat', async () => {
  const db = setup([[141, 'Slow', 'xr600r', 1]]); let open!: () => void; const gate = new Promise<void>((r) => (open = r));
  const app = createApp(db, fakeClient(() => gate), getMailConfig({}));
  assert.equal((await app.request('/api/scrape', { method: 'POST' })).status, 202);
  assert.equal((await app.request('/api/scrape', { method: 'POST' })).status, 409, 'a second "scan all" does not start another');
  assert.equal(((await (await app.request('/api/scan/status')).json()) as any).active, true);
  const res = await app.request('/api/scan/stream', { headers: { 'accept-encoding': 'br' } });
  assert.match(res.headers.get('content-type')!, /text\/event-stream/); assert.equal(res.headers.get('content-encoding'), null, 'never compressed/buffered'); assert.match(res.headers.get('cache-control')!, /no-store/);
  setTimeout(open, 30);
  const all = (await read(res.body!, (e) => e.event === 'end')).filter((e) => e.event === 'line'); assert.equal(all.at(-1)!.data.type, 'summary');
  const resumed = (await read((await app.request('/api/scan/stream', { headers: { 'last-event-id': all[1].id! } })).body!, (e) => e.event === 'end')).filter((e) => e.event === 'line');
  assert.deepEqual(resumed.map((e) => e.data.seq), all.slice(2).map((e) => e.data.seq));
  resetScanLog(); const r2 = holdScan(); const beats = await read(scanStream({ heartbeatMs: 15 }), (e) => e.event === 'ping'); assert.equal(beats.at(-1)!.event, 'ping'); r2();
});

test('wait mode (the embedded Dashboard log): holds quietly until a scan starts, ignores finished runs, but still delivers lines missed by a drop', async () => {
  const alive = setInterval(() => {}, 1000);   // (the stream's heartbeat is deliberately unref'd; the server process is kept alive by its listener)
  resetScanLog(); const old = holdScan(); emit('item', 'yesterday'); old();   // a finished run must not pop up on the Dashboard
  const events: string[] = [];
  setTimeout(() => events.push('(still waiting)'), 60);
  setTimeout(() => { const r = holdScan(); emit('item', 'fresh scan'); setTimeout(() => r(), 20); }, 90);
  const got = await read(scanStream({ wait: true, heartbeatMs: 25 }), (e) => e.event === 'end');
  assert.equal(got[0].event, 'idle'); assert.ok(got.some((e) => e.event === 'ping'), 'heartbeats while waiting');
  assert.deepEqual(got.filter((e) => e.event === 'line').map((e) => e.data.text.replace(/^Done.*/, 'Done')), ['fresh scan', 'Done']); assert.ok(!JSON.stringify(got).includes('yesterday'));
  const sid = got.find((e) => e.event === 'session')!.data.id;
  const after = await read(scanStream({ wait: true, session: sid, after: 1 }), (e) => e.event === 'end');
  assert.deepEqual(after.filter((e) => e.event === 'line').map((e) => e.data.type), ['summary'], 'the summary missed during a drop is delivered');
  const quiet = await read(scanStream({ wait: true, session: sid, after: 2, heartbeatMs: 15 }), (e) => e.event === 'ping'); assert.deepEqual(quiet.map((e) => e.event), ['idle', 'ping']);
  clearInterval(alive);
});

test('page line counts and the final line agree: offers the item filters out are never reported as new', async () => {
  const db = setup([[141, 'Filtered', 'xr600r', 4]]);
  db.prepare("UPDATE items SET require_terms='xr600 | 600 xr' WHERE id=141").run();
  const scan = async () => {
    resetScanLog(); await scrapeItem(db, fakeClient(), 141, { photos: false });
    const page = texts().filter((x) => x.startsWith('page/')).at(-1)!, done = texts().find((x) => x.startsWith('item_done/'))!;
    const p = /(\d+) found, (\d+) match your filters, (\d+) new$/.exec(page); assert.ok(p, page);
    const d = /— (\d+) offers, (\d+) new,/.exec(done)!;
    return { found: +p[1], match: +p[2], fresh: +p[3], offers: +d[1], new: +d[2] };
  };
  const first = await scan();
  assert.ok(first.match > 0 && first.match < first.found, 'the filter drops some results, as on the real item');
  assert.deepEqual([first.match, first.fresh], [first.offers, first.new]); assert.equal(first.fresh, first.match, 'first scan: everything matching is new');
  const again = await scan();
  assert.deepEqual([again.match, again.fresh, again.new], [again.offers, 0, 0], 'unchanged rescan: nothing new, on the page line and the final line');
  // one offer forgotten and one moved away to another list: exactly the forgotten one counts as new again
  const [a, b] = (db.prepare('SELECT offer_id FROM offer_items WHERE item_id=141 ORDER BY offer_id LIMIT 2').all() as { offer_id: string }[]).map((r) => r.offer_id);
  db.prepare('DELETE FROM offer_items WHERE item_id=141 AND offer_id IN (?,?)').run(a, b); db.prepare('INSERT INTO offer_blocks (item_id, offer_id) VALUES (141, ?)').run(b);
  const third = await scan(); assert.deepEqual([third.fresh, third.new], [1, 1]);
});
