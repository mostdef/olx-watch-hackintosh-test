import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { createApp } from '../src/api.ts';
import { OlxClient } from '../src/olx/client.ts';
import { getMailConfig } from '../src/mail/config.ts';

const mk = () => createApp(openDb(':memory:'), new OlxClient({ minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(tmpdir(), 'olxw-')), fetchImpl: (async () => new Response('', { status: 200 })) as any }), getMailConfig({}));
const post = (app: any, b: any) => app.request('/api/netlog', { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof b === 'string' ? b : JSON.stringify(b) });

test('network test endpoints: ping, echo, netlog ring buffer with a whitelist and size limits', async () => {
  const app = mk();
  assert.equal((await app.request('/api/diag/ping')).status, 204);
  const echo = await (await app.request('/api/diag/echo', { method: 'POST', body: new Uint8Array(1000) })).json() as any; assert.equal(echo.bytes, 1000);
  assert.equal((await post(app, { kind: 'test', network: 'mobile', rtt_med: 61.234, dl500_mbps: 2.5, evil: 'x', protocol: 'h2', note: 'n'.repeat(500) })).status, 200);
  assert.equal((await post(app, { kind: 'session', network: 'bogus', api_med_ms: 120, rtt_med: 'DROP TABLE' })).status, 200);
  assert.equal((await post(app, 'not json')).status, 400);
  assert.equal((await post(app, { pad: 'x'.repeat(9000) })).status, 413);
  const rows = await (await app.request('/api/netlog')).json() as any[];
  assert.equal(rows.length, 2); assert.equal(rows[0].kind, 'session'); assert.equal(rows[0].network, 'unknown'); assert.equal(rows[0].rtt_med, undefined);
  assert.equal(rows[1].network, 'mobile'); assert.equal(rows[1].rtt_med, 61.23); assert.equal(rows[1].evil, undefined); assert.equal(rows[1].note.length, 200);
  for (let i = 0; i < 230; i++) await post(app, { kind: 'test', network: 'wifi', rtt_med: i });
  const all = await (await app.request('/api/netlog?n=1000')).json() as any[]; assert.equal(all.length, 200); assert.equal(all[0].rtt_med, 229);
});
