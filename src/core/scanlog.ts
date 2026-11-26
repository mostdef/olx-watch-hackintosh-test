// Live log of scans: one "session" collects every line from all scans that run while anything is scanning (Scan all, a single item's scan, the
// scheduler), so a viewer who opens (or reopens, or reconnects) the panel sees everything from the start of that session. In memory only.
export type Level = 'info' | 'ok' | 'warn' | 'error';
export interface ScanEvent { seq: number; at: string; type: 'start' | 'item' | 'page' | 'item_done' | 'summary' | 'note'; level: Level; text: string; itemId?: number }
export interface ItemResult { itemId: number; status: string; found: number; newOffers: number; priceChanges: number }
export interface Session { id: string; startedAt: string; endedAt: string | null; events: ScanEvent[]; results: ItemResult[]; dropped: number }

const MAX_EVENTS = 2000;
type Listener = (e: ScanEvent | null, s: Session) => void;   // null = the session ended
let session: Session | null = null, holds = 0, seq = 0, counter = 0;
const listeners = new Set<Listener>();

export const scanSession = (): Session | null => session;
export const scanActive = (): boolean => !!session && !session.endedAt;
export function onScanEvent(l: Listener): () => void { listeners.add(l); return () => listeners.delete(l); }

export function emit(type: ScanEvent['type'], text: string, level: Level = 'info', itemId?: number): void {
  if (!session || session.endedAt) return;
  const e: ScanEvent = { seq: ++seq, at: new Date().toISOString(), type, level, text, ...(itemId ? { itemId } : {}) };
  session.events.push(e); if (session.events.length > MAX_EVENTS) { session.events.shift(); session.dropped++; }
  for (const l of listeners) { try { l(e, session); } catch { /* a viewer must never break a scan */ } }
}
export function recordResult(r: ItemResult): void { session?.results.push(r); }

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
export function summaryText(s: Session, ms: number): { text: string; level: Level } {
  const r = s.results, by = (st: string) => r.filter((x) => x.status === st).length, sum = (f: (x: ItemResult) => number) => r.reduce((a, x) => a + f(x), 0);
  const bad = by('error') + by('blocked'), partial = by('partial');
  const parts = [`${plural(r.length, 'item')} scanned`, `${by('ok')} ok`, ...(partial ? [`${partial} partial`] : []), ...(by('blocked') ? [`${by('blocked')} blocked`] : []), ...(by('error') ? [`${by('error')} failed`] : []), `${sum((x) => x.newOffers)} new`, plural(sum((x) => x.priceChanges), 'price change'), ms < 60e3 ? `${Math.max(1, Math.round(ms / 1000))}s` : `${Math.floor(ms / 60e3)}m ${Math.round((ms % 60e3) / 1000)}s`];
  return { text: `Done — ${parts.join(' · ')}`, level: bad ? 'error' : partial ? 'warn' : 'ok' };
}

/** Hold the session open while something is scanning. The first hold starts a session; releasing the last one writes the summary and ends it. */
export function holdScan(): () => void {
  if (!session || session.endedAt) { session = { id: `${Date.now().toString(36)}-${++counter}`, startedAt: new Date().toISOString(), endedAt: null, events: [], results: [], dropped: 0 }; seq = 0; holds = 0; }
  holds++; let released = false;
  return () => {
    if (released) return; released = true; if (--holds > 0 || !session || session.endedAt) return;
    const s = summaryText(session, Date.now() - Date.parse(session.startedAt)); emit('summary', s.text, s.level);
    session.endedAt = new Date().toISOString(); for (const l of listeners) { try { l(null, session); } catch { /* ignore */ } }
  };
}
export function resetScanLog(): void { session = null; holds = 0; seq = 0; listeners.clear(); }   // tests

/** Server-Sent Events for the current (or the last finished) session. `after` = last seq the client already has (same session only). */
export function scanStream(opts: { session?: string | null; after?: number; heartbeatMs?: number; signal?: AbortSignal; wait?: boolean } = {}): ReadableStream<Uint8Array> {
  const enc = new TextEncoder(); let stop = () => {};
  return new ReadableStream<Uint8Array>({
    start(ctl) {
      let closed = false;
      const send = (chunk: string) => { if (!closed) { try { ctl.enqueue(enc.encode(chunk)); } catch { stop(); } } };
      const close = () => { if (closed) return; closed = true; stop(); try { ctl.close(); } catch { /* already closed */ } };
      const line = (e: ScanEvent, s: Session) => send(`id: ${s.id}:${e.seq}\nevent: line\ndata: ${JSON.stringify(e)}\n\n`);
      send(`retry: 3000\n\n`);
      // wait mode (the Dashboard watching): with nothing running, hold this one request until a scan starts instead of replaying the last run
      // (a viewer that dropped mid-run and comes back after it ended still gets the lines it missed, including the summary)
      const missed = !!session && opts.session === session.id && (opts.after ?? 0) < (session.events.at(-1)?.seq ?? 0);
      if (opts.wait && !scanActive() && !missed) {
        send(`event: idle\ndata: {}\n\n`);
        const beat = setInterval(() => send(`event: ping\ndata: {}\n\n`), opts.heartbeatMs ?? 8000); beat.unref?.();
        const off = onScanEvent((_e, s) => { off(); clearInterval(beat); queueMicrotask(() => follow(s)); });   // (not inside the emit loop: a listener added there would get this same event again)
        stop = () => { off(); clearInterval(beat); };
        opts.signal?.addEventListener('abort', close, { once: true });
        return;
      }
      if (!session) { send(`event: idle\ndata: {}\n\n`); return close(); }
      follow(session);
      function follow(s: Session) {
      const after = opts.session === s.id ? opts.after ?? 0 : 0;
      send(`event: session\ndata: ${JSON.stringify({ id: s.id, startedAt: s.startedAt, active: !s.endedAt, dropped: s.dropped, replaying: s.events.filter((e) => e.seq > after).length })}\n\n`);
      for (const e of s.events) if (e.seq > after) line(e, s);
      const end = () => { send(`event: end\ndata: {}\n\n`); close(); };
      if (s.endedAt) return end();
      const off = onScanEvent((e, cur) => { if (cur.id !== s.id) return; if (e) line(e, cur); else end(); });
      const beat = setInterval(() => send(`event: ping\ndata: {}\n\n`), opts.heartbeatMs ?? 8000); beat.unref?.();
      stop = () => { off(); clearInterval(beat); };
      opts.signal?.addEventListener('abort', close, { once: true });
      }
    },
    cancel() { stop(); },
  });
}
