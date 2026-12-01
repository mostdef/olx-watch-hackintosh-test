import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { OlxClient } from '../src/olx/client.ts';
import { nextDueAt, shuffled, sourceDue } from '../src/core/schedule.ts';
import { runTick, schedulerState } from '../src/scheduler.ts';

const NEXT_DUE_KEY = 'scheduler_next_due_at';
const persistedNextDue = (db: any) => (db.prepare("SELECT value v FROM kv WHERE key=?").get(NEXT_DUE_KEY) as any)?.v as string | undefined;
const mkClient = () => new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: (async () => new Response('', { status: 200 })) as any });

test('nextDueAt: lands in a 2/3x–4/3x window around the base interval (e.g. 40–80 min for a 60-min base)', () => {
  const hour = 3600_000;
  assert.equal(nextDueAt(hour, 0, () => 0), Math.round(hour * 2 / 3));
  assert.equal(nextDueAt(hour, 0, () => 1), Math.round(hour * 4 / 3));
  assert.equal(nextDueAt(hour, 0, () => 0) / 60_000, 40);
  assert.equal(nextDueAt(hour, 0, () => 1) / 60_000, 80);
  for (let i = 0; i <= 50; i++) {
    const r = i / 50;
    const offset = nextDueAt(hour, 0, () => r);
    assert.ok(offset >= hour * 2 / 3 && offset <= hour * 4 / 3, `offset ${offset} out of window for r=${r}`);
  }
  assert.equal(nextDueAt(hour, 1_000_000, () => 0.5), 1_000_000 + Math.round(hour)); // midpoint of the window is the plain interval
});

test('shuffled: same items, order can change, empty/singleton are safe, input is never mutated', () => {
  const a = [1, 2, 3, 4, 5];
  const s = shuffled(a, () => 0);
  assert.deepEqual([...s].sort(), [...a].sort());
  assert.notDeepEqual(s, a);
  assert.deepEqual(a, [1, 2, 3, 4, 5]); // original untouched
  assert.deepEqual(shuffled([], Math.random), []);
  assert.deepEqual(shuffled([7], Math.random), [7]);
});

test('sourceDue: a block\'s backoff always wins, whatever the base interval, and unscanned items force a run but never override backoff', () => {
  const now = 1_000_000, backoffMs = 3 * 3600_000;
  assert.equal(sourceDue(now, now - 60_000, backoffMs, true, false), false); // due, but still inside backoff
  assert.equal(sourceDue(now, now - backoffMs - 1, backoffMs, true, false), true); // backoff window has passed
  assert.equal(sourceDue(now, 0, backoffMs, true, false), true); // never blocked
  assert.equal(sourceDue(now, 0, backoffMs, false, false), false); // not due, nothing unscanned
  assert.equal(sourceDue(now, now - 60_000, backoffMs, false, true), false); // unscanned alone can't beat an active backoff
  assert.equal(sourceDue(now, 0, backoffMs, false, true), true); // unscanned items trigger a run outside backoff
});

test('scheduler: a due pass picks its own successor and that next-due time survives a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'olxw-sched-'));
  const dbPath = join(dir, 'db.sqlite');
  const client = mkClient();
  let db = openDb(dbPath);
  assert.equal(persistedNextDue(db), undefined); // nothing scheduled yet -> treated as due now
  assert.ok(schedulerState(db).next_scan_at);

  const before = Date.now();
  await runTick(db, client); // no items in the DB: scrapeAll/scrapeAllVinted are no-ops, only the schedule moves
  const persisted = persistedNextDue(db);
  assert.ok(persisted);
  const at = Date.parse(persisted!);
  assert.ok(at >= before + 40 * 60_000 - 5_000 && at <= before + 80 * 60_000 + 5_000, `${at - before}ms from now`);

  db.close();
  const db2 = openDb(dbPath); // simulate a process restart against the same file
  assert.equal(persistedNextDue(db2), persisted); // unchanged by the reopen
  assert.equal(schedulerState(db2).next_scan_at, new Date(at).toISOString());
  db2.close();
});

test('scheduler: a second tick before the next-due time does not reschedule or re-run', async () => {
  const db = openDb(':memory:');
  const client = mkClient();
  await runTick(db, client);
  const first = persistedNextDue(db);
  await runTick(db, client); // called again immediately — still well inside the just-picked window
  assert.equal(persistedNextDue(db), first);
});
