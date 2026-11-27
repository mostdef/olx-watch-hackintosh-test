// public/sw.js run against a fake worker environment: which requests it touches. The origin is shared with other apps (/exp-* paths).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import vm from 'node:vm';

const ORIGIN = 'https://mac.example.ts.net';
function load(windows: string[] = []) {
  const on: Record<string, (e: any) => void> = {}, focused: string[] = [], opened: string[] = [];
  const cache = { match: async () => undefined, put: async () => {}, keys: async () => [], add: async () => {} };
  const self = {
    addEventListener: (t: string, f: any) => { on[t] = f; },
    clients: { matchAll: async () => windows.map((p) => ({ url: ORIGIN + p, focus: async () => { focused.push(p); }, navigate: async () => {}, postMessage: () => {} })), openWindow: async (u: string) => { opened.push(u); } },
  };
  vm.runInNewContext(readFileSync('public/sw.js', 'utf8'), { self, location: new URL(ORIGIN), URL, Request, Response, caches: { open: async () => cache, match: async () => undefined }, fetch: async () => new Response('x'), setTimeout: () => 0 });
  const handled = (path: string, mode = 'no-cors', method = 'GET') => { let yes = false; on.fetch({ request: { url: ORIGIN + path, method, mode }, respondWith: (p: Promise<unknown>) => { yes = true; p.catch(() => {}); } }); return yes; };
  const click = async () => { let done: Promise<unknown> = Promise.resolve(); on.notificationclick({ notification: { close() {}, data: {} }, waitUntil: (p: Promise<unknown>) => { done = p; } }); await done; return { focused, opened }; };
  return { handled, click };
}

test('another app on the same origin is never touched: no respondWith for its pages, files or calls', () => {
  const { handled } = load();
  for (const p of ['/exp-a', '/exp-a/', '/exp-b/index.html', '/exp-c?x=1', '/exp-d', '/exp-d/', '/some-future-app', '/healthz']) assert.equal(handled(p, 'navigate'), false, `navigate ${p}`);
  for (const p of ['/exp-d/app.js', '/exp-d/style.css', '/exp-a/icons/icon-192.png', '/exp-b/api/items', '/exp-c/thumbs/1/1.jpg', '/exp-d/data.json', '/other.js']) assert.equal(handled(p), false, p);
  assert.equal(handled('/exp-a/api', 'cors', 'POST'), false);
});

test('the app itself is still served by the worker, every shipped UI file included', () => {
  const { handled } = load();
  assert.ok(handled('/', 'navigate') && handled('/index.html', 'navigate') && handled('/offline.html', 'navigate') && handled('/?nosw=0', 'navigate'));
  assert.ok(handled('/thumbs/1/1.jpg'));
  const files = readdirSync('public', { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => `${e.parentPath}/${e.name}`.replace(/^public/, ''));
  assert.ok(files.length > 15);
  for (const f of files) if (f !== '/sw.js' && f !== '/diag.html') assert.ok(handled(f), `${f} must stay with the worker (add it to CORE or EXTRA)`);
  assert.equal(handled('/sw.js'), false); assert.equal(handled('/diag.html', 'navigate'), false); assert.equal(handled('/api/items'), false, 'data goes straight to the network');
});

test('a tapped notification reuses the app’s own window, never another app’s tab', async () => {
  assert.deepEqual(await load(['/exp-d/', '/']).click(), { focused: ['/'], opened: [] });
  assert.deepEqual(await load(['/exp-d/']).click(), { focused: [], opened: [ORIGIN + '/#/inbox'] });
});
