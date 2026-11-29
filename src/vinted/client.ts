import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, statSync, existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { CACHE_DIR } from '../db.ts';
import { BlockedError } from '../olx/client.ts';

// Honest identification, same policy as the OLX client (see src/olx/client.ts): a plain UA naming the project,
// no browser impersonation. Vinted's robots.txt (checked against both vinted.pl and vinted.com) does not disallow
// catalog/search pages for a generic user-agent and sets no Crawl-delay, so this client picks its own conservative
// pace rather than relying on one. Override with VINTED_WATCH_UA if ever needed.
export const USER_AGENT = process.env.VINTED_WATCH_UA ?? 'olx-watch/0.1 (personal price tracker; low-rate, local; Vinted module)';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Separate client from OlxClient on purpose: its own rate-limit clock, its own disk cache, its own failure mode.
 *  A Vinted outage or block must never slow down or interrupt OLX scanning. */
export class VintedClient {
  private last = 0;
  private minDelay: number;
  private ttl: number;
  private dir: string;
  private f: typeof fetch;
  requests = 0;

  constructor(o: { minDelayMs?: number; cacheTtlMs?: number; cacheDir?: string; fetchImpl?: typeof fetch } = {}) {
    this.minDelay = o.minDelayMs ?? Number(process.env.VINTED_WATCH_DELAY_MS ?? 4000);
    this.ttl = o.cacheTtlMs ?? Number(process.env.VINTED_WATCH_CACHE_MIN ?? 20) * 60_000;
    this.dir = o.cacheDir ?? `${CACHE_DIR}/vinted`;
    this.f = o.fetchImpl ?? fetch;
  }

  private chain: Promise<unknown> = Promise.resolve();
  private throttle(): Promise<void> {
    const run = this.chain.then(() => this.doThrottle());
    this.chain = run.catch(() => {});
    return run;
  }
  private async doThrottle() {
    const d = this.minDelay;
    const wait = this.last + d + Math.random() * d * 0.4 - Date.now();
    if (wait > 0) await sleep(wait);
    this.last = Date.now();
  }

  private cachePath(url: string) {
    return `${this.dir}/${createHash('sha1').update(url).digest('hex')}.html`;
  }

  async getHtml(url: string, opts: { useCache?: boolean } = {}): Promise<{ html: string; cached: boolean }> {
    const cp = this.cachePath(url);
    if (opts.useCache !== false && this.ttl > 0 && existsSync(cp) && Date.now() - statSync(cp).mtimeMs < this.ttl) {
      return { html: await readFile(cp, 'utf8'), cached: true };
    }
    await this.throttle();
    this.requests++;
    const res = await this.f(url, {
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml', 'accept-language': 'pl-PL,pl;q=0.9,en;q=0.5' },
      redirect: 'follow',
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 403 || res.status === 429 || res.status === 503) throw new BlockedError(res.status, `Vinted answered HTTP ${res.status} (blocked / rate limited)`);
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    const html = await res.text();
    if (/just a moment|checking your browser|captcha/i.test(html.slice(0, 5000))) throw new BlockedError(res.status, 'Vinted served a challenge page instead of results');
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(cp, html);
    return { html, cached: false };
  }

  async getBinary(url: string): Promise<{ data: Buffer; type: string }> {
    await this.throttle();
    this.requests++;
    const res = await this.f(url, { headers: { 'user-agent': USER_AGENT, accept: 'image/*' }, signal: AbortSignal.timeout(30_000) });
    if (res.status === 403 || res.status === 429) throw new BlockedError(res.status, `Vinted image CDN answered ${res.status}`);
    if (!res.ok) throw new Error(`HTTP ${res.status} for image`);
    return { data: Buffer.from(await res.arrayBuffer()), type: res.headers.get('content-type') ?? 'image/jpeg' };
  }
}
