import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, statSync, existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { CACHE_DIR } from '../db.ts';

// Honest identification: OLX answers an `olx-watch/x.y` UA with 200 for public listing HTML (verified),
// so no browser impersonation. Override with OLX_WATCH_UA if ever needed.
export const USER_AGENT = process.env.OLX_WATCH_UA ?? 'olx-watch/0.1 (personal price tracker; low-rate, local)';

export class BlockedError extends Error {
  constructor(public status: number, msg: string) { super(msg); }
}

export interface ClientOpts {
  minDelayMs?: number;
  cacheTtlMs?: number;
  cacheDir?: string;
  fetchImpl?: typeof fetch;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class OlxClient {
  private last = 0;
  private minDelay: number;
  private ttl: number;
  private dir: string;
  private f: typeof fetch;
  requests = 0;

  constructor(o: ClientOpts = {}) {
    this.minDelay = o.minDelayMs ?? Number(process.env.OLX_WATCH_DELAY_MS ?? 3000);
    this.ttl = o.cacheTtlMs ?? Number(process.env.OLX_WATCH_CACHE_MIN ?? 20) * 60_000;
    this.dir = o.cacheDir ?? CACHE_DIR;
    this.f = o.fetchImpl ?? fetch;
  }

  /** Serialised, rate-limited (min delay + jitter) request. */
  private lastImg = 0;
  private chain: Promise<unknown> = Promise.resolve();
  /** Serialise throttling across concurrent callers so requests really are spaced. */
  private throttle(img = false): Promise<void> {
    const run = this.chain.then(() => this.doThrottle(img));
    this.chain = run.catch(() => {});
    return run;
  }
  private async doThrottle(img = false) {
    // pages: full delay (+jitter). images come from the CDN host: lighter, but still paced.
    const d = img ? Number(process.env.OLX_WATCH_IMG_DELAY_MS ?? 350) : this.minDelay;
    const prev = img ? this.lastImg : this.last;
    const wait = prev + d + Math.random() * d * 0.4 - Date.now();
    if (wait > 0) await sleep(wait);
    if (img) this.lastImg = Date.now(); else this.last = Date.now();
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
    if (res.status === 403 || res.status === 429 || res.status === 503) throw new BlockedError(res.status, `OLX answered HTTP ${res.status} (blocked / rate limited)`);
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    const html = await res.text();
    if (/captcha|access denied|unusual traffic/i.test(html.slice(0, 5000)) && !html.includes('__PRERENDERED_STATE__'))
      throw new BlockedError(res.status, 'OLX served a challenge page instead of results');
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(cp, html);
    return { html, cached: false };
  }

  async getBinary(url: string): Promise<{ data: Buffer; type: string }> {
    await this.throttle(this.minDelay > 0);
    this.requests++;
    const res = await this.f(url, { headers: { 'user-agent': USER_AGENT, accept: 'image/*' }, signal: AbortSignal.timeout(30_000) });
    if (res.status === 403 || res.status === 429) throw new BlockedError(res.status, `image CDN answered ${res.status}`);
    if (!res.ok) throw new Error(`HTTP ${res.status} for image`);
    return { data: Buffer.from(await res.arrayBuffer()), type: res.headers.get('content-type') ?? 'image/jpeg' };
  }
}
