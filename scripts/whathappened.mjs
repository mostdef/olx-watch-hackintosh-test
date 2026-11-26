#!/usr/bin/env node
// "What happened at HH:MM?" — everything this Mac recorded around a moment, on one screen.
//   node scripts/whathappened.mjs 11:52                       today, ±5 minutes
//   node scripts/whathappened.mjs 11:52 --window 15           ±15 minutes
//   node scripts/whathappened.mjs 11:52 --date 2026-11-25     another day        ("yesterday" works too)
//   --flags-only   only the monitor lines with a warning
// Reads (never writes): monitor/ logs, server.log, watchdog.log, the phone's request + beacon logs in the database, and macOS sleep/wake history.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, localStamp, TAILNET_PATH } from './monitor.mjs';

/** "11:52" (+ optional date, local time) -> { from, to, at } in epoch ms. */
export function parseWhen(time, { date, windowMin = 5, now = new Date() } = {}) {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(time ?? '').trim()); if (!m || +m[1] > 23 || +m[2] > 59) throw new Error('give a time like 11:52');
  let d = new Date(now);
  if (date === 'yesterday') d = new Date(now.getTime() - 864e5);
  else if (date) { const x = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date); if (!x) throw new Error('--date must be YYYY-MM-DD or yesterday'); d = new Date(+x[1], +x[2] - 1, +x[3]); }
  d.setHours(+m[1], +m[2], +(m[3] ?? 0), 0);
  return { at: d.getTime(), from: d.getTime() - windowMin * 60e3, to: d.getTime() + windowMin * 60e3 + 59e3 };
}
const stampOf = (line) => { const m = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/.exec(line); return m ? Date.parse(m[1]) : NaN; };
export const inWindow = (lines, from, to) => lines.filter((l) => { const t = stampOf(l); return t >= from && t <= to; });

/** Plain-language reading of the window. `mon` = monitor lines, `reqs` = requests from the phone that reached the app. */
export function verdict(mon, reqs, sleepLines, { from = 0 } = {}) {
  const out = [], count = (flag) => mon.filter((l) => new RegExp(`FLAGS=[^ ]*${flag}`).test(l)).length;
  // a hole = two consecutive samples far apart (or the monitor's own GAP flag); a window that merely starts before the first sample is not a hole
  const times = mon.map(stampOf), holes = times.filter((t, i) => i > 0 && t - times[i - 1] > 25e3).length;
  if (!mon.length) out.push('No monitor samples in this window: the monitor was not installed/running then, or the log was already rotated (3 days are kept).');
  else {
    if (holes || count('GAP')) out.push(`The monitor has holes here (${Math.max(holes, count('GAP'))} gap(s) between samples): the Mac was asleep or badly stalled.`);
    if (times[0] - from > 25e3) out.push(`Samples start only at ${localStamp(new Date(times[0])).slice(11, 19)}: nothing from the monitor before that (not running yet, or the Mac was asleep).`);
    if (count('LOCAL_FAIL')) out.push(`THE APP did not answer on the Mac itself in ${count('LOCAL_FAIL')} sample(s).`);
    if (count('WOKE_FROM_SLEEP')) out.push('THE MAC WAS ASLEEP and woke up during this window.');
    const dark = mon.filter((l) => / power=dark /.test(l)).length; if (dark) out.push(`The Mac's display was off / it was in DarkWake in ${dark} of ${mon.length} sample(s) (normal when unused, but this MacBook is set to sleep after idle).`);
    if (count('APP_RESTARTED')) out.push('The app restarted during this window.');
    if (count('TAILNET_ONLY_FAIL')) out.push(`TAILSCALE LAYER: the app answered locally but not through the tailnet URL in ${count('TAILNET_ONLY_FAIL')} sample(s) (MagicDNS / tailscale serve / TLS).`);
    if (count('TAILNET_SLOW')) out.push(`The tailnet URL took over 1 s in ${count('TAILNET_SLOW')} sample(s).`);
    if (count('TS_NOT_RUNNING') || count('TS_STATUS_FAIL') || count('TS_HEALTH')) out.push('Tailscale itself reported trouble on the Mac (state / health / status failed).');
    if (count('PHONE_OFFLINE')) out.push(`Tailscale saw the PHONE as offline in ${count('PHONE_OFFLINE')} sample(s): VPN off on the phone, no signal, or iOS suspended it.`);
    if (count('PHONE_PING_FAIL') || count('PHONE_PING_SLOW')) out.push(`The Mac could not reach the phone through the tunnel quickly: ${count('PHONE_PING_FAIL')} failed and ${count('PHONE_PING_SLOW')} slow ping(s).`);
    if (count('LOAD')) out.push(`The Mac was heavily loaded in ${count('LOAD')} sample(s).`);
    if (count('LOCAL_SLOW') || count('LAG')) out.push('The app was slow or its event loop lagged.');
    if (!mon.some((l) => l.startsWith('!!'))) out.push('Mac side looked healthy in every sample: app and tailnet URL answered, no warnings.');
  }
  if (!reqs.length) out.push('NO request from the phone reached the app in this window. If the phone was trying, the failure was before the Mac: phone radio, Tailscale on the phone, DNS on the phone, or the path between.');
  else { const bad = reqs.filter((r) => r.status >= 400).length, slow = reqs.filter((r) => r.ms > 1000 || r.sent_ms > 3000).length; out.push(`${reqs.length} request(s) from the phone reached the app (${bad} error status, ${slow} slow to serve or send).`); }
  if (sleepLines.length) out.push('macOS logged sleep/wake events in this window (below).');
  return out;
}

const readLines = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : []);
export function collect(cfg, from, to) {
  const days = new Set([localStamp(new Date(from)).slice(0, 10), localStamp(new Date(to)).slice(0, 10)]);
  const monFiles = existsSync(cfg.dir) ? readdirSync(cfg.dir).filter((f) => /^monitor-.*\.log(\.1)?$/.test(f) && days.has(f.slice(8, 18))).sort().reverse() : [];
  const mon = inWindow(monFiles.flatMap((f) => readLines(join(cfg.dir, f))), from, to).sort((a, b) => stampOf(a) - stampOf(b));
  const server = inWindow(['server.log'].flatMap((f) => readLines(join(cfg.data, f))), from, to);
  const watchdog = inWindow(readLines(join(cfg.data, 'watchdog.log')), from, to);
  return { mon, server, watchdog };
}
async function dbRows(cfg, from, to) {
  try {
    const { DatabaseSync } = await import('node:sqlite'); const db = new DatabaseSync(join(cfg.data, 'olx-watch.db'), { readOnly: true });
    const reqs = db.prepare(`SELECT at, ip, method, path, status, ms, sent_ms, bytes, link FROM request_timing WHERE at BETWEEN ? AND ? ORDER BY at`).all(from, to)
      .filter((r) => r.path !== TAILNET_PATH && !String(r.link ?? '').includes('"self"'));
    let beacons = []; try { beacons = db.prepare(`SELECT at, kind, origin, network, route, ttfb_ms, content_ms, fresh_ms, idle_ms, sw FROM client_timing WHERE at BETWEEN ? AND ? ORDER BY at`).all(new Date(from).toISOString(), new Date(to).toISOString()); } catch { /* older schema */ }
    return { reqs, beacons };
  } catch (e) { return { reqs: [], beacons: [], error: e.message }; }
}
function sleepHistory(from, to) {
  try {
    const out = execFileSync('/usr/bin/pmset', ['-g', 'log'], { encoding: 'utf8', maxBuffer: 64e6, timeout: 20e3 });
    return out.split('\n').filter((l) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{4}\s+(Sleep|Wake|DarkWake)\s/.test(l)).filter((l) => { const t = Date.parse(l.slice(0, 10) + 'T' + l.slice(11, 19) + l.slice(20, 23) + ':' + l.slice(23, 25)); return t >= from && t <= to; }).map((l) => l.replace(/\s+/g, ' ').slice(0, 170));
  } catch { return []; }
}

async function main(argv) {
  const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  const time = argv.find((a, i) => /^\d{1,2}:\d{2}(:\d{2})?$/.test(a) && argv[i - 1] !== '--date');
  let w; try { w = parseWhen(time, { date: opt('--date'), windowMin: Number(opt('--window', 5)) || 5 }); } catch (e) { console.error(`${e.message}\nusage: node scripts/whathappened.mjs HH:MM [--date YYYY-MM-DD|yesterday] [--window MIN] [--flags-only]`); process.exit(2); }
  const cfg = config(), { mon, server, watchdog } = collect(cfg, w.from, w.to), { reqs, beacons, error } = await dbRows(cfg, w.from, w.to), sleep = sleepHistory(w.from, w.to);
  const hm = (t) => localStamp(new Date(t)).slice(11, 19), section = (title, lines, empty) => { console.log(`\n== ${title} (${lines.length}) ==`); console.log(lines.length ? lines.join('\n') : empty); };
  console.log(`What happened around ${localStamp(new Date(w.at))}  (window ${hm(w.from)} to ${hm(w.to)})\n`);
  for (const v of verdict(mon, reqs, sleep, { from: w.from, to: w.to })) console.log(' * ' + v);
  const shown = argv.includes('--flags-only') ? mon.filter((l) => l.startsWith('!!')) : mon;
  section('monitor samples', shown, argv.includes('--flags-only') ? 'no warnings' : 'none');
  section('requests from the phone that reached the app', reqs.slice(0, 80).map((r) => { let l = ''; try { const k = JSON.parse(r.link || 'null'); if (k) l = ` [${k.cls}${k.relay ? ':' + k.relay : ''}]`; } catch { /* ignore */ } return `${hm(r.at)} ${r.method} ${r.path} -> ${r.status} in ${Math.round(r.ms)} ms (sent ${Math.round(r.sent_ms)} ms, ${r.bytes} B)${l}`; }), 'none');
  section('page-load reports from the phone', beacons.map((b) => `${hm(Date.parse(b.at))} ${b.kind} ${b.route ?? ''} via ${b.origin ?? '?'} net=${b.network ?? '?'} content=${b.content_ms ?? '-'} fresh=${b.fresh_ms ?? '-'} idle=${b.idle_ms ?? '-'} sw=${b.sw}`), 'none');
  section('server.log', server.map((l) => { try { const j = JSON.parse(l); const { t, level, msg, ...rest } = j; return `${hm(Date.parse(t))} ${level} ${msg} ${JSON.stringify(rest).slice(0, 160)}`; } catch { return l.slice(0, 200); } }), 'nothing logged');
  section('watchdog.log', watchdog.map((l) => `${hm(stampOf(l))} ${l.replace(/^\S+\s*/, '')}`), 'nothing logged');
  section('macOS sleep / wake', sleep, 'none');
  if (error) console.log(`\n(database not readable: ${error})`);
}
if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
