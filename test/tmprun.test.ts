import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const lib = new URL('../scripts/lib/tmprun.mjs', import.meta.url).href;
const root = () => mkdtempSync(join(tmpdir(), 'olxw-tmprun-'));
const code = (r: string, body: string) => `import { scratchDir } from ${JSON.stringify(lib)};\nimport { writeFileSync } from 'node:fs';\nimport { spawn } from 'node:child_process';\nconst d = scratchDir('x', { root: ${JSON.stringify(r)} }); writeFileSync(d.dir + '/data', '1'); console.log(d.dir);\n${body}`;
const run = (r: string, body: string) => spawnSync(process.execPath, ['--input-type=module', '-e', code(r, body)], { encoding: 'utf8' });
const start = (r: string, body: string) => new Promise<{ p: ReturnType<typeof spawn>; out: string[]; done: Promise<unknown> }>((res) => {
  const p = spawn(process.execPath, ['--input-type=module', '-e', code(r, body)], { stdio: ['ignore', 'pipe', 'ignore'] });
  const done = new Promise((d) => p.on('exit', d)); p.stdout!.once('data', (b) => setTimeout(() => res({ p, out: String(b).trim().split('\n'), done }), 100));
});
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

for (const [name, body] of [['normal end', ''], ['process.exit(1)', 'process.exit(1);'], ['a thrown error', "throw new Error('boom');"], ['a rejected await', "await Promise.reject(new Error('boom'));"]]) {
  test(`temp dir is removed after ${name}`, () => { const r = root(); const res = run(r, body); assert.match(res.stdout, /olxw-run-x/); assert.deepEqual(readdirSync(r), []); });
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  test(`temp dir and child processes are gone after ${sig}`, async () => {
    const r = root(); const { p, out, done } = await start(r, "const c = spawn('sleep', ['60'], { stdio: 'ignore' }); console.log(c.pid); setInterval(() => {}, 1000);");
    await new Promise((x) => setTimeout(x, 200)); p.kill(sig); await done;
    assert.deepEqual(readdirSync(r), []);
    if (out[1]) assert.equal(alive(Number(out[1])), false);
  });
}
test('after SIGKILL at most one copy stays, and the next run clears it', async () => {
  const r = root();
  for (let i = 0; i < 3; i++) { const { p, done } = await start(r, 'setInterval(() => {}, 1000);'); p.kill('SIGKILL'); await done; }
  assert.deepEqual(readdirSync(r), ['olxw-run-x']);
  run(r, ''); assert.deepEqual(readdirSync(r), []);
});
test('a second concurrent run does not delete the first one’s data', async () => {
  const r = root(); const a = await start(r, 'setInterval(() => {}, 1000);');
  const b = run(r, '');
  assert.match(b.stdout.trim(), /olxw-run-x-[A-Za-z0-9]{6}$/);
  assert.ok(existsSync(join(r, 'olxw-run-x', 'data')));
  a.p.kill('SIGTERM'); await a.done; assert.deepEqual(readdirSync(r), []);
});
test('removing a copy keeps the originals of hard links and symlinks', () => {
  const r = root(), orig = root(); writeFileSync(join(orig, 'photo'), 'jpg'); mkdirSync(join(orig, 'modules')); writeFileSync(join(orig, 'modules', 'm'), 'm');
  run(r, `import { linkSync, symlinkSync } from 'node:fs'; linkSync(${JSON.stringify(join(orig, 'photo'))}, d.dir + '/photo'); symlinkSync(${JSON.stringify(join(orig, 'modules'))}, d.dir + '/modules');`);
  assert.deepEqual(readdirSync(r), []);
  assert.equal(readFileSync(join(orig, 'photo'), 'utf8'), 'jpg'); assert.equal(readFileSync(join(orig, 'modules', 'm'), 'utf8'), 'm');
});
