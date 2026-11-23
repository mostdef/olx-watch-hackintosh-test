import type { DB } from '../db.ts';
import { buildDigest, renderDigestHtml, type Digest } from '../core/digest.ts';
import { type MailConfig, localParts, redact } from './config.ts';
import { MailError, sendResend } from './resend.ts';

export interface MailDeps { cfg: MailConfig; fetchImpl?: typeof fetch; now?: () => Date }
const nowOf = (d: MailDeps) => (d.now ? d.now() : new Date());

const BACKOFF_MIN = [1, 5, 30, 120]; // after attempt 1..4; attempt 5 failing = final
export const MAX_ATTEMPTS = BACKOFF_MIN.length + 1;
const locks = new Set<number>();

const toText = (html: string) =>
  html.replace(/<(style|script)[\s\S]*?<\/\1>/gi, '').replace(/<\/(tr|p|div|h\d)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();

/** Upper bound of a mail window: now, but never later than a scan that is still ingesting (so its offers are not skipped). */
function windowEnd(db: DB, now: Date): string {
  const running = db.prepare(`SELECT MIN(started_at) t FROM scrape_runs WHERE status='running'`).get() as any;
  const n = now.toISOString();
  return running?.t && running.t < n ? running.t : n;
}

/** Cursor: end of the last window already covered (sent, retrying, pending or legitimately skipped) — failed-final rows are re-covered. */
function cursor(db: DB, kind: 'digest' | 'alert', itemId: number | null): string | null {
  const r = db.prepare(`SELECT MAX(until) u FROM mail_log WHERE kind=? AND (? IS NULL OR item_id=?) AND status IN ('sent','retry','pending','skipped')`).get(kind, itemId, itemId) as any;
  return r?.u ?? null;
}

function createRow(db: DB, r: { kind: string; itemId?: number | null; day?: string | null; since: string; until: string; count: number; subject?: string; html?: string; status: string; now: Date }): number {
  const res = db.prepare(`INSERT INTO mail_log (kind,item_id,day,created_at,since,until,offer_count,subject,html,text,status) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(r.kind, r.itemId ?? null, r.day ?? null, r.now.toISOString(), r.since, r.until, r.count, r.subject ?? null, r.html ?? null, r.html ? toText(r.html) : null, r.status);
  return Number(res.lastInsertRowid);
}

/** One delivery attempt for a stored mail. Retryable failures schedule a backoff retry; permanent ones fail immediately. */
export async function attempt(db: DB, id: number, deps: MailDeps): Promise<'sent' | 'retry' | 'failed' | 'busy'> {
  if (locks.has(id)) return 'busy';
  locks.add(id);
  try {
    const row = db.prepare('SELECT * FROM mail_log WHERE id=?').get(id) as any;
    if (!row || !['pending', 'retry'].includes(row.status)) return row?.status;
    const attempts = row.attempts + 1;
    try {
      const { id: rid } = await sendResend(deps.cfg, { subject: row.subject, html: row.html, text: row.text }, `olxw-${row.kind}-${row.id}`, deps.fetchImpl);
      db.prepare(`UPDATE mail_log SET status='sent', attempts=?, sent_at=?, resend_id=?, error=NULL, next_retry_at=NULL, html=CASE WHEN kind='digest' THEN NULL ELSE html END WHERE id=?`).run(attempts, nowOf(deps).toISOString(), rid, id);
      return 'sent';
    } catch (e) {
      const err = e instanceof MailError ? e : new MailError(String((e as Error).message), true);
      const msg = redact(err.message, deps.cfg);
      if (err.retryable && attempts < MAX_ATTEMPTS) {
        const next = new Date(nowOf(deps).getTime() + BACKOFF_MIN[attempts - 1] * 60_000).toISOString();
        db.prepare(`UPDATE mail_log SET status='retry', attempts=?, error=?, next_retry_at=? WHERE id=?`).run(attempts, msg, next, id);
        return 'retry';
      }
      db.prepare(`UPDATE mail_log SET status='failed', attempts=?, error=?, next_retry_at=NULL WHERE id=?`).run(attempts, msg, id);
      return 'failed';
    }
  } finally { locks.delete(id); }
}

/** Re-attempt rows whose backoff has elapsed. Also picks up 'pending' rows left by a crash mid-send. */
export async function processRetries(db: DB, deps: MailDeps) {
  if (!deps.cfg.configured) return 0;
  const now = nowOf(deps).toISOString();
  const rows = db.prepare(`SELECT id FROM mail_log WHERE (status='retry' AND next_retry_at<=?) OR (status='pending' AND created_at<?) ORDER BY id`).all(now, new Date(Date.parse(now) - 120_000).toISOString()) as { id: number }[];
  for (const r of rows) await attempt(db, r.id, deps);
  return rows.length;
}

/* ---------------- daily digest ---------------- */

const hasContent = (d: Digest) => d.totals.new_offers + d.totals.price_changes + d.totals.removed > 0;

export function digestSubject(d: Digest) {
  const T = d.totals;
  return `olx·watch: ${T.new_offers} new, ${T.price_changes} price changes${T.removed ? `, ${T.removed} gone` : ''}`;
}

/** Called every minute. Sends at most one digest per local day, once DIGEST_TIME has passed. Restart-safe via mail_log.day. */
export async function runDigestIfDue(db: DB, deps: MailDeps): Promise<'sent' | 'retry' | 'failed' | 'skipped' | 'not-due' | 'off'> {
  const { cfg } = deps;
  if (!cfg.configured) return 'off';
  const now = nowOf(deps);
  const lp = localParts(now, cfg.tz);
  if (lp.hm < cfg.digestTime) return 'not-due';
  if (db.prepare(`SELECT 1 FROM mail_log WHERE kind='digest' AND day=?`).get(lp.date)) return 'not-due';
  const until = windowEnd(db, now);
  const since = cursor(db, 'digest', null) ?? new Date(now.getTime() - 864e5).toISOString();
  const d = buildDigest(db, since, undefined, until, cfg.baseUrl);
  if (!hasContent(d) && !cfg.digestSendEmpty) {
    createRow(db, { kind: 'digest', day: lp.date, since, until, count: 0, status: 'skipped', now });
    return 'skipped';
  }
  const html = renderDigestHtml(d, { hideEmpty: true, heading: 'Daily digest' });
  const id = createRow(db, { kind: 'digest', day: lp.date, since, until, count: d.totals.new_offers + d.totals.price_changes + d.totals.removed, subject: hasContent(d) ? digestSubject(d) : 'olx·watch: nothing new today', html, status: 'pending', now });
  return (await attempt(db, id, deps)) as 'sent' | 'retry' | 'failed';
}

/* ---------------- new-offer alerts ---------------- */

export type AlertResult = 'sent' | 'retry' | 'failed' | 'none' | 'muted' | 'disabled' | 'throttled' | 'off';

/** After a scan: ONE batched email for the item's new, still-pending offers. Never rejected or opening-snapshot offers. */
export async function sendAlertForItem(db: DB, itemId: number, deps: MailDeps): Promise<AlertResult> {
  const { cfg } = deps;
  if (!cfg.configured) return 'off';
  const now = nowOf(deps);
  const item = db.prepare('SELECT id, name, muted, baseline_at FROM items WHERE id=?').get(itemId) as any;
  if (!item || !item.baseline_at) return 'none';
  const since = cursor(db, 'alert', itemId) ?? item.baseline_at;
  const until = windowEnd(db, now);
  const d = buildDigest(db, since, itemId, until, cfg.baseUrl);
  const offers = d.items[0]?.new_offers.filter((o) => o.status === 'pending') ?? [];
  if (!offers.length) return 'none';
  if (!cfg.alertsEnabled || item.muted) {
    createRow(db, { kind: 'alert', itemId, since, until, count: offers.length, status: 'skipped', now }); // advance cursor: un-muting must not dump a backlog
    return item.muted ? 'muted' : 'disabled';
  }
  const last = db.prepare(`SELECT created_at FROM mail_log WHERE kind='alert' AND item_id=? AND status IN ('sent','retry','pending') ORDER BY id DESC LIMIT 1`).get(itemId) as any;
  if (last && now.getTime() - Date.parse(last.created_at) < cfg.alertThrottleMin * 60_000) return 'throttled'; // offers stay uncovered; next scan after the window picks them up
  const one = { ...d, items: [{ ...d.items[0], price_changes: [], removed: [], new_offers: offers }], totals: { ...d.totals, new_offers: offers.length, price_changes: 0, removed: 0 } };
  const html = renderDigestHtml(one, { hideEmpty: true, heading: 'New offers to review' });
  const subject = `${item.name}: ${offers.length} new offer${offers.length > 1 ? 's' : ''} to review`;
  const id = createRow(db, { kind: 'alert', itemId, since, until, count: offers.length, subject, html, status: 'pending', now });
  return (await attempt(db, id, deps)) as AlertResult;
}

/* ---------------- test + status ---------------- */

export async function sendTestMail(db: DB, deps: MailDeps) {
  const html = `<p style="font:15px Arial,sans-serif">olx·watch test email — if you can read this, Resend delivery works.</p><p style="font:13px Arial,sans-serif;color:#667">${new Date().toISOString()}</p>`;
  const now = nowOf(deps);
  const id = createRow(db, { kind: 'test', since: now.toISOString(), until: now.toISOString(), count: 0, subject: 'olx·watch test email', html, status: 'pending', now });
  const r = await attempt(db, id, deps);
  const row = db.prepare('SELECT error, resend_id FROM mail_log WHERE id=?').get(id) as any;
  return { result: r, error: row?.error as string | null, resend_id: row?.resend_id as string | null };
}

export function mailStatus(db: DB, cfg: MailConfig) {
  const last = db.prepare(`SELECT kind, status, created_at, sent_at, attempts, error, item_id FROM mail_log WHERE kind!='test' AND status!='skipped' ORDER BY id DESC LIMIT 1`).get() as any;
  const lastSent = db.prepare(`SELECT kind, sent_at FROM mail_log WHERE status='sent' AND kind!='test' ORDER BY id DESC LIMIT 1`).get() as any;
  const retrying = (db.prepare(`SELECT COUNT(*) c FROM mail_log WHERE status='retry'`).get() as any).c;
  const failed = (db.prepare(`SELECT COUNT(*) c FROM mail_log WHERE status='failed' AND created_at > ?`).get(new Date(Date.now() - 3 * 864e5).toISOString()) as any).c;
  return { configured: cfg.configured, alerts_enabled: cfg.alertsEnabled, digest_time: cfg.digestTime, tz: cfg.tz, last: last ?? null, last_sent: lastSent ?? null, retrying, failed_recent: failed };
}

/** Wire into the server: per-minute digest + retries; alerts via the scan hook. */
export function startMail(db: DB, deps: MailDeps) {
  if (!deps.cfg.configured) { console.log('mail: off (set RESEND_API_KEY, MAIL_FROM, MAIL_TO in .env to enable)'); return; }
  console.log(`mail: on — daily digest ${deps.cfg.digestTime} ${deps.cfg.tz}, new-offer alerts ${deps.cfg.alertsEnabled ? 'on' : 'off'}`);
  const tick = () => { processRetries(db, deps).catch(() => {}); runDigestIfDue(db, deps).catch(() => {}); };
  setTimeout(tick, 20_000);
  setInterval(tick, 60_000).unref();
}
