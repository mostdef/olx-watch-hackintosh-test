import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-ignore plain script module
import { parsePhone, parsePing, parsePower, parseWake, flagsFor, formatLine, localStamp, rotate, timedGet, TAILNET_PATH } from '../scripts/monitor.mjs';
// @ts-ignore plain script module
import { parseWhen, inWindow, verdict, collect } from '../scripts/whathappened.mjs';

const status = { BackendState: 'Running', Health: [], Peer: { a: { OS: 'macOS', TailscaleIPs: ['100.1.1.1'] }, b: { OS: 'iOS', TailscaleIPs: ['100.2.2.2'], Online: true, Active: true, CurAddr: '', Relay: 'fra', LastHandshake: '2026-11-26T10:00:00Z', RxBytes: 10, TxBytes: 20 } } };
const NOW = Date.parse('2026-11-26T10:00:35Z');

test('tailscale status, ping, power and wake parsing', () => {
  const p = parsePhone(JSON.stringify(status), NOW).phone; assert.deepEqual([p.ip, p.online, p.direct, p.relay, p.hsAgeS], ['100.2.2.2', true, false, 'fra', 35]);
  assert.equal(parsePhone({ BackendState: 'Stopped', Peer: {} }).phone, null);
  assert.deepEqual(parsePing('pong from iphone (100.2.2.2) via DERP(fra) in 81ms'), { ok: true, ms: 81, via: 'relay:fra' });
  assert.equal(parsePing('pong from x (1.2.3.4) via [2a00::1]:41641 in 55ms').via, 'direct'); assert.equal(parsePing('timeout waiting for ping reply').ok, false);
  assert.equal(parsePower('Current System Capabilities are: CPU Graphics Audio Network'), 'full'); assert.equal(parsePower('Current System Capabilities are: CPU Network '), 'dark'); assert.equal(parsePower(''), '?');
  assert.equal(parseWake('{ sec = 1795674083, usec = 531004 } Thu Nov 26 07:21:23 2026'), 1795674083);
});

const sample = (over: any = {}) => ({ at: NOW, local: { ok: true, ms: 9, rss: 200, lagNow: 1, lagP99: 20, lagMax: 40, uptime: 100, pid: 1 }, tailnet: { ok: true, ms: 50, dns: 3, tcp: 4, tls: 30 }, ts: parsePhone(status, NOW), load: 1.2, power: 'full', wakeAt: 5, top: { name: 'x', cpu: 3 }, ping: null, lastPhoneReqS: 12, ...over });

test('flags: the leading indicators, gaps, wakes, restarts; healthy samples are quiet', () => {
  assert.deepEqual(flagsFor(sample(), sample({ at: NOW - 10_000 }), 10_000), []);
  assert.deepEqual(flagsFor(sample({ tailnet: { ok: false, ms: 8000, error: 'no-response' } }), null, 10_000), ['TAILNET_ONLY_FAIL']);
  assert.deepEqual(flagsFor(sample({ tailnet: { ok: true, ms: 1500 } }), null, 10_000), ['TAILNET_SLOW']);
  assert.ok(flagsFor(sample({ local: { ok: false, ms: 5, error: 'ECONNREFUSED' }, tailnet: { ok: false, ms: 5 } }), null, 10_000).includes('LOCAL_FAIL'));
  assert.deepEqual(flagsFor(sample({ load: 8.1 }), null, 10_000), ['LOAD']); assert.deepEqual(flagsFor(sample({ load: 8 }), null, 10_000), []);
  const off = parsePhone({ ...status, Peer: { b: { ...status.Peer.b, Online: false } } }, NOW); assert.deepEqual(flagsFor(sample({ ts: off }), null, 10_000), ['PHONE_OFFLINE']);
  assert.deepEqual(flagsFor(sample({ ping: { ok: false } }), null, 10_000), ['PHONE_PING_FAIL']); assert.deepEqual(flagsFor(sample({ ts: null }), null, 10_000), ['TS_STATUS_FAIL']);
  const after = flagsFor(sample({ wakeAt: 9, local: { ...sample().local, pid: 2 } }), sample({ at: NOW - 3600_000 }), 10_000); assert.deepEqual(after, ['GAP:3600s', 'WOKE_FROM_SLEEP', 'APP_RESTARTED']);
});

test('one line per sample, greppable by local time, warnings marked', () => {
  const flags = ['TAILNET_ONLY_FAIL']; const l = formatLine(sample({ tailnet: { ok: false, ms: 8000, error: 'no-response' } }), flags);
  assert.ok(l.startsWith('!! ' + localStamp(new Date(NOW)))); assert.ok(!l.includes('\n'));
  for (const part of ['local=ok/9ms', 'tailnet=FAIL/8000ms(no-response)', 'phone=relay:fra,active hs=35s', 'load=1.2', 'power=full', 'top=x:3%', 'rss=200MB lag=1/20/40ms', 'lastphonereq=12s', 'FLAGS=TAILNET_ONLY_FAIL']) assert.ok(l.includes(part), part);
  assert.ok(formatLine(sample(), []).startsWith('   '));
});

test('probe timing, timeout, and the tailnet probe path stays out of the app\'s phone log', async () => {
  const srv = createServer((req, res) => { if (req.url === '/hang') return; res.end('ok'); }); await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${(srv.address() as any).port}`;
  const ok = await timedGet(base + '/', 2000, true); assert.deepEqual([ok.ok, ok.status, ok.body], [true, 200, 'ok']); assert.ok(ok.ms >= 0 && ok.tcp != null);
  const hang = await timedGet(base + '/hang', 300); assert.equal(hang.ok, false); assert.equal(hang.error, 'no-response');
  assert.equal((await timedGet('http://127.0.0.1:1/', 500)).error, 'ECONNREFUSED'); srv.closeAllConnections(); srv.close();
  assert.ok(readFileSync('src/timing.ts', 'utf8').includes(`c.req.path === '${TAILNET_PATH}'`), 'if the app stops skipping this path, change the probe');
  assert.ok(!/createServer|\.listen\(/.test(readFileSync('scripts/monitor.mjs', 'utf8')), 'the monitor opens no port');
});

test('rotation keeps three days and bounds file size', () => {
  const dir = mkdtempSync(join(tmpdir(), 'olxw-mon-'));
  for (const d of ['2026-11-20', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26']) writeFileSync(join(dir, `monitor-${d}.log`), 'x\n');
  writeFileSync(join(dir, 'events.log'), 'y'.repeat(2_100_000));
  rotate(dir, new Date(2026, 10, 26, 12));
  assert.deepEqual(readdirSync(dir).sort(), ['events.log.1', 'monitor-2026-11-24.log', 'monitor-2026-11-25.log', 'monitor-2026-11-26.log']);
});

test('"what happened at HH:MM": window, filtering across sources, plain verdict', () => {
  const w = parseWhen('11:52', { now: new Date(2026, 10, 26, 15), windowMin: 5 }); assert.equal(w.at, new Date(2026, 10, 26, 11, 52).getTime());
  assert.equal(parseWhen('11:52', { date: 'yesterday', now: new Date(2026, 10, 26, 15) }).at, new Date(2026, 10, 25, 11, 52).getTime()); assert.equal(parseWhen('9:05', { date: '2026-11-24' }).at, new Date(2026, 10, 24, 9, 5).getTime());
  for (const bad of ['25:00', 'noon', '', undefined]) assert.throws(() => parseWhen(bad as any));
  const data = mkdtempSync(join(tmpdir(), 'olxw-wh-')); const dir = join(data, 'monitor'); mkdirSync(dir);
  const line = (min: number, extra = '') => `${extra ? '!!' : '  '} ${localStamp(new Date(2026, 10, 26, 11, min))} local=ok/9ms tailnet=ok/40ms power=dark ${extra}`;
  writeFileSync(join(dir, 'monitor-2026-11-26.log'), [line(40), line(50), line(52, 'FLAGS=TAILNET_ONLY_FAIL'), line(53, 'FLAGS=PHONE_OFFLINE,WOKE_FROM_SLEEP'), line(59)].join('\n'));
  writeFileSync(join(data, 'server.log'), [JSON.stringify({ t: new Date(2026, 10, 26, 11, 52).toISOString(), level: 'warn', msg: 'slow request' }), JSON.stringify({ t: new Date(2026, 10, 26, 9, 0).toISOString(), msg: 'old' }), 'mail: off'].join('\n'));
  writeFileSync(join(data, 'watchdog.log'), `${new Date(2026, 10, 26, 11, 54).toISOString()} BAD 1/3: fetch failed\n`);
  const c = collect({ data, dir }, w.from, w.to); assert.equal(c.mon.length, 3); assert.equal(c.server.length, 1); assert.equal(c.watchdog.length, 1);
  const v = verdict(c.mon, [], [], { from: w.from, to: w.to }).join('\n');
  assert.match(v, /TAILSCALE LAYER/); assert.match(v, /PHONE as offline/); assert.match(v, /MAC WAS ASLEEP/); assert.match(v, /NO request from the phone/); assert.match(v, /holes/);
  assert.match(verdict([], [{ status: 200, ms: 3, sent_ms: 4 }], [], { from: 0, to: 1 }).join('\n'), /No monitor samples/);
  // a window that starts before the monitor did is reported as such, not as a hole
  const steady = [0, 10, 20].map((sec) => `   ${localStamp(new Date(2026, 10, 26, 12, 0, sec))} local=ok/9ms power=full`);
  const early = verdict(steady, [], [], { from: new Date(2026, 10, 26, 11, 58).getTime() }).join('\n'); assert.ok(!/holes/.test(early)); assert.match(early, /Samples start only at 12:00:00/);
  assert.equal(inWindow(['no stamp here'], 0, 9e15).length, 0);
});
