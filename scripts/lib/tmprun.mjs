// Throw-away directories for scripts and tests that can't pile up. (Before this, no script removed its copy: 2,060 folders, 46 GB.)
//  - removed on every exit: normal end, process.exit, thrown error / rejected await, Ctrl-C (SIGINT), SIGTERM, SIGHUP;
//    the script's own child processes (test server, headless Chrome) are killed first, so they neither survive nor write back into it;
//  - one fixed name per script (olxw-run-<name>), cleared at the start of each run: after a SIGKILL or power cut at most one stays behind;
//  - a second run of the same script while the first is alive gets its own olxw-run-<name>-XXXXXX instead of deleting the first one's data.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

const OWNER = '.owner';   // pid of the run using the directory
const live = new Map(); const hooks = []; let installed = false, killKids = false;

export function ownerAlive(dir) {
  let pid;
  try { pid = Number(readFileSync(join(dir, OWNER), 'utf8')); }
  catch { try { return Date.now() - statSync(dir).mtimeMs < 10_000; } catch { return false; } }   // just created, owner not written yet
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function remove(dir) {
  if (!basename(dir).startsWith('olxw-')) throw new Error(`refusing to remove ${dir}`);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });   // never follows symlinks; unlinking a hardlink keeps the original
}
const pkill = (args) => { try { execFileSync('pkill', ['-KILL', ...args], { stdio: 'ignore' }); } catch { /* nothing matched */ } };
function cleanup() {
  for (const fn of hooks.splice(0)) { try { fn(); } catch { /* best effort */ } }
  if (!live.size) return;
  if (killKids) { pkill(['-P', String(process.pid)]); for (const dir of live.keys()) pkill(['-f', dir]); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250); }
  for (const dir of live.keys()) { try { remove(dir); } catch (e) { console.error(`could not remove ${dir}: ${e.message}`); } }
  live.clear();
}
function install() {
  if (installed) return; installed = true;
  process.on('exit', cleanup);
  for (const [sig, n] of [['SIGINT', 2], ['SIGTERM', 15], ['SIGHUP', 1]]) process.on(sig, () => process.exit(128 + n));
}
/** Run `fn` (synchronous) on exit, before the directories are removed. */
export function onCleanup(fn) { install(); hooks.push(fn); }

/** unique: always a fresh name (real parallelism, e.g. test files). killChildren: also kill this process's children on exit. */
export function scratchDir(name, { unique = false, killChildren = true, root = tmpdir() } = {}) {
  install(); killKids ||= killChildren;
  const base = join(root, `olxw-run-${name}`);
  for (const e of readdirSync(root)) {   // leftovers of runs that were SIGKILLed
    const p = join(root, e);
    if (e.startsWith(`${basename(base)}-`) && /^[A-Za-z0-9]{6}$/.test(e.slice(basename(base).length + 1)) && dirname(p) === dirname(base) && !ownerAlive(p)) { try { remove(p); } catch { /* next time */ } }
  }
  let dir = null;
  if (!unique) {
    try { mkdirSync(base); dir = base; }
    catch (e) { if (e.code !== 'EEXIST') throw e; if (!ownerAlive(base)) { remove(base); mkdirSync(base); dir = base; } }
  }
  dir ??= mkdtempSync(`${base}-`);
  writeFileSync(join(dir, OWNER), String(process.pid));
  live.set(dir, true);
  return { dir, remove() { if (live.delete(dir)) remove(dir); } };
}
