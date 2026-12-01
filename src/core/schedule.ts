// Pure helpers behind the scheduler's irregular timing: picking the next due time and shuffling
// a pass's item order, both without touching the DB or the clock directly, so they're easy to test.

/** The next due time lands somewhere in a ±1/3 window around the base interval (e.g. a 60-minute
 *  base interval lands it 40–80 minutes out), so scans don't fall on a fixed, guessable schedule. */
export const JITTER_LOW = 2 / 3;
export const JITTER_HIGH = 4 / 3;

export function nextDueAt(baseIntervalMs: number, from = Date.now(), rng: () => number = Math.random): number {
  const factor = JITTER_LOW + rng() * (JITTER_HIGH - JITTER_LOW);
  return from + Math.round(baseIntervalMs * factor);
}

/** Fisher-Yates, non-mutating: order of requests within a pass shouldn't be fixed/guessable either. */
export function shuffled<T>(items: T[], rng: () => number = Math.random): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Whether a source (OLX or Vinted) should actually be scraped this tick: a block's own backoff always
 *  wins, however short the base interval is — a shorter interval must never read as "retry sooner". */
export function sourceDue(now: number, blockedAt: number, backoffMs: number, due: boolean, unscanned: boolean): boolean {
  const backingOff = blockedAt > 0 && now - blockedAt < backoffMs;
  return !backingOff && (due || unscanned);
}
