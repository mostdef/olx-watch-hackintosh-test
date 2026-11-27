// TEST ONLY (used by scripts/e2e-scan.mjs via OLX_WATCH_FAKE_OLX=1): a scripted, slow OLX so the live scan log can be exercised without the network.
// Search words decide the outcome: "fail" -> HTTP 504, anything else -> the captured XR600R result pages.
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OlxClient } from './client.ts';

// Inside the throw-away data dir when there is one, so it is removed together with it.
const cacheRoot = () => { const d = process.env.OLX_WATCH_DATA; return d?.startsWith(tmpdir()) ? d : tmpdir(); };

export function fakeOlxClient(delayMs = Number(process.env.OLX_WATCH_FAKE_DELAY_MS ?? 700)): OlxClient {
  const fx = (n: string) => readFileSync(new URL(`../../test/fixtures/${n}.html`, import.meta.url), 'utf8');
  return new OlxClient({
    minDelayMs: 0, cacheTtlMs: 0, cacheDir: mkdtempSync(join(cacheRoot(), 'olxw-fake-')),
    fetchImpl: (async (url: any) => { await new Promise((r) => setTimeout(r, delayMs)); const u = String(url); return u.includes('q-fail') ? new Response('gateway', { status: 504 }) : new Response(fx(u.includes('page=2') ? 'xr600r_p2' : 'xr600r_p1'), { status: 200 }); }) as typeof fetch,
  });
}
