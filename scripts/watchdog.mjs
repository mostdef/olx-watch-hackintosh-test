// Run by launchd every minute: probes /healthz and kickstarts the olx-watch agent after 3 consecutive bad checks
// (unreachable, HTTP error, or event-loop lag > 5 s). Every action is logged with a timestamp to data/watchdog.log.
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const LIMITS = { lagMs: 5000, strikes: 3, timeoutMs: 5000, cooldownMs: 120_000 };

/** Pure decision step. state = {bad, lastKick}; probe = {ok, lagMs, reason}. Returns the next state and the action. */
export function decide(state, probe, now = Date.now(), limits = LIMITS) {
  const bad = !probe.ok || probe.lagMs > limits.lagMs;
  const strikes = bad ? (state.bad ?? 0) + 1 : 0;
  if (bad && strikes >= limits.strikes && now - (state.lastKick ?? -Infinity) >= limits.cooldownMs) return { state: { bad: 0, lastKick: now }, action: 'kickstart', strikes };
  return { state: { bad: strikes, lastKick: state.lastKick ?? null }, action: bad ? 'strike' : strikes === 0 && (state.bad ?? 0) > 0 ? 'recovered' : 'ok', strikes };
}

export async function probe(url, timeoutMs = LIMITS.timeoutMs) {
  const t0 = Date.now();
  try {
    const r = await fetch(url + '/healthz', { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return { ok: false, lagMs: 0, reason: `HTTP ${r.status}`, ms: Date.now() - t0 };
    const h = await r.json();
    return { ok: true, lagMs: Math.max(h.loop?.now_ms ?? 0, Date.now() - t0 > timeoutMs - 500 ? timeoutMs : 0), reason: '', ms: Date.now() - t0, uptime: h.uptime_s };
  } catch (e) { return { ok: false, lagMs: 0, reason: String(e.name === 'TimeoutError' ? `no answer in ${timeoutMs} ms` : e.message), ms: Date.now() - t0 }; }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const dataDir = process.env.OLX_WATCH_DATA ?? `${root}/data`;
  mkdirSync(dataDir, { recursive: true });
  const logFile = `${dataDir}/watchdog.log`, stateFile = `${dataDir}/watchdog.state.json`;
  const say = (m) => appendFileSync(logFile, `${new Date().toISOString()} ${m}\n`);
  const url = process.env.WATCHDOG_URL ?? `http://127.0.0.1:${process.env.PORT ?? 4747}`;
  const label = process.env.WATCHDOG_LABEL ?? 'local.olx-watch';
  const prev = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
  const p = await probe(url);
  const { state, action, strikes } = decide(prev, p);
  writeFileSync(stateFile, JSON.stringify(state));
  if (action === 'strike') say(`BAD ${strikes}/${LIMITS.strikes}: ${p.reason || `loop lag ${p.lagMs} ms`} (answered in ${p.ms} ms)`);
  else if (action === 'recovered') say(`recovered (uptime ${p.uptime}s, answered in ${p.ms} ms)`);
  else if (action === 'kickstart') {
    say(`KICKSTART ${label}: ${p.reason || `loop lag ${p.lagMs} ms`} for ${LIMITS.strikes} checks in a row`);
    await new Promise((r) => execFile('/bin/launchctl', ['kickstart', '-k', `gui/${process.getuid()}/${label}`], (err, so, se) => { say(err ? `kickstart failed: ${String(se || err.message).trim()}` : 'kickstart issued'); r(); }));
  }
}
