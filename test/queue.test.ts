import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore plain browser module
import { createQueue } from '../public/queue.js';

const mem = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m }; };
const timers: Array<() => void> = []; const setTimer = (fn: () => void) => { timers.push(fn); return timers.length; };
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

test('queue: decisions are posted strictly in order, then the queue empties', async () => {
  const sent: string[] = []; const q = createQueue({ post: async (d: any) => { sent.push(`${d.oid}:${d.status}`); }, storage: mem(), setTimer });
  q.enqueue({ itemId: 1, oid: 'a', status: 'approved' }); q.enqueue({ itemId: 1, oid: 'b', status: 'rejected' }); q.enqueue({ itemId: 2, oid: 'c', status: 'approved' });
  await flush(); assert.deepEqual(sent, ['a:approved', 'b:rejected', 'c:approved']); assert.equal(q.state().pending, 0);
});

test('queue: network failure keeps the decision (persisted), retries with backoff, order preserved, nothing lost', async () => {
  const storage = mem(); let online = false; const sent: string[] = [];
  const mk = () => createQueue({ post: async (d: any) => { if (!online) throw new TypeError('Failed to fetch'); sent.push(d.oid); }, storage, setTimer });
  let q = mk(); q.enqueue({ itemId: 1, oid: 'a', status: 'rejected' }); q.enqueue({ itemId: 1, oid: 'b', status: 'rejected' });
  await flush(); assert.equal(q.state().pending, 2); assert.equal(q.state().failing, true); assert.deepEqual(sent, []);
  // app reload while offline: a new queue instance restores the same entries
  q = mk(); assert.equal(q.state().pending, 2);
  online = true; q.retryNow(); await flush(); assert.deepEqual(sent, ['a', 'b']); assert.equal(q.state().pending, 0); assert.equal(storage.m.get('olxw.queue.v1'), '[]');
});

test('queue: a final server error (offer gone / invalid) drops that entry and continues with the next', async () => {
  const sent: string[] = []; const q = createQueue({ post: async (d: any) => { if (d.oid === 'x') throw Object.assign(new Error('not found'), { final: true }); sent.push(d.oid); }, storage: mem(), setTimer });
  q.enqueue({ itemId: 1, oid: 'x', status: 'rejected' }); q.enqueue({ itemId: 1, oid: 'y', status: 'rejected' }); await flush();
  assert.deepEqual(sent, ['y']); assert.equal(q.state().pending, 0); assert.equal(q.dropped().length, 1);
});

test('queue: deciding the same offer again before it is sent replaces the older entry (last decision wins)', async () => {
  let release!: () => void; const gate = new Promise<void>((r) => (release = r)); const sent: string[] = [];
  const q = createQueue({ post: async (d: any) => { await gate; sent.push(`${d.oid}:${d.status}`); }, storage: mem(), setTimer });
  q.enqueue({ itemId: 1, oid: 'a', status: 'approved' });            // in flight (blocked)
  q.enqueue({ itemId: 1, oid: 'b', status: 'rejected' }); q.enqueue({ itemId: 1, oid: 'b', status: 'approved' }); // undo-style flip while waiting
  release(); await flush(); assert.deepEqual(sent, ['a:approved', 'b:approved']);
});

test('queue: a shortlist toggle and a decision for the same offer are independent entries — one never overwrites the other', async () => {
  const sent: string[] = []; const q = createQueue({ post: async (d: any) => { sent.push(d.kind ? `${d.kind}:${d.oid}:${d.on}` : `decision:${d.oid}:${d.status}`); }, storage: mem(), setTimer });
  q.enqueue({ itemId: 1, oid: 'a', status: 'rejected' }); q.enqueue({ kind: 'shortlist', itemId: 1, oid: 'a', on: true });
  await flush(); assert.deepEqual(sent, ['decision:a:rejected', 'shortlist:a:true']);
});

test('queue: re-toggling the same offer\'s shortlist before it is sent replaces the older entry (last toggle wins)', async () => {
  let release!: () => void; const gate = new Promise<void>((r) => (release = r)); const sent: string[] = [];
  const q = createQueue({ post: async (d: any) => { await gate; sent.push(`${d.oid}:${d.on}`); }, storage: mem(), setTimer });
  q.enqueue({ kind: 'shortlist', itemId: 1, oid: 'a', on: true });
  q.enqueue({ kind: 'shortlist', itemId: 1, oid: 'b', on: true }); q.enqueue({ kind: 'shortlist', itemId: 1, oid: 'b', on: false });
  release(); await flush(); assert.deepEqual(sent, ['a:true', 'b:false']);
});

test('queue: drained() resolves once everything is synced', async () => {
  const q = createQueue({ post: async () => {}, storage: mem() });
  q.enqueue({ itemId: 1, oid: 'a', status: 'rejected' }); await q.drained(); assert.equal(q.state().pending, 0);
});
