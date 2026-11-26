// Web Push (VAPID) delivery: subscriptions in SQLite, payload building, sending with pruning,
// alerts that share the email channel's batching / mute / throttle rules (core/alerts.ts), optional daily digest push.
import { createRequire } from 'node:module';
const webpush = createRequire(import.meta.url)('web-push') as { sendNotification: (sub: any, payload: string, opts: any) => Promise<unknown> };
import type { DB } from '../db.ts';
import { log } from '../log.ts';
import { planAlert, pendingCount, windowEnd } from '../core/alerts.ts';
import { buildDigest } from '../core/digest.ts';
import { getMailConfig, localParts, type MailConfig } from '../mail/config.ts';

export interface PushConfig {
  publicKey: string | null; privateKey: string | null; subject: string; configured: boolean;
  digestEnabled: boolean; mail: MailConfig; // mail config carries the shared alert settings (ALERTS_ENABLED, ALERT_THROTTLE_MIN, DIGEST_TIME, TZ, BASE_URL)
}
export function getPushConfig(env: Record<string, string | undefined> = process.env): PushConfig {
  const mail = getMailConfig(env);
  const publicKey = env.VAPID_PUBLIC_KEY?.trim() || null, privateKey = env.VAPID_PRIVATE_KEY?.trim() || null;
  const subject = env.VAPID_SUBJECT?.trim() || mail.baseUrl;
  return { publicKey, privateKey, subject, configured: !!(publicKey && privateKey && /^(mailto:|https:\/\/)/.test(subject)), digestEnabled: ['1', 'true', 'on', 'yes'].includes((env.PUSH_DIGEST ?? '').toLowerCase()), mail };
}

export interface Sub { endpoint: string; keys: { p256dh: string; auth: string } }
export type Sender = (sub: Sub, payload: string, cfg: PushConfig) => Promise<void>;
export interface PushDeps { cfg: PushConfig; sender?: Sender; now?: () => Date }
const nowOf = (d: PushDeps) => (d.now ? d.now() : new Date());

/** Real sender (web-push). Errors carry `statusCode` so callers can prune dead subscriptions. */
export const webPushSender: Sender = async (sub, payload, cfg) => {
  await webpush.sendNotification(sub, payload, { vapidDetails: { subject: cfg.subject, publicKey: cfg.publicKey!, privateKey: cfg.privateKey! }, TTL: 3600, urgency: 'normal', timeout: 10_000 });
};

/* ---- subscriptions ---- */
// only genuine push services: the server posts to this URL, so it must never be an arbitrary address
const PUSH_HOSTS = [/(^|\.)push\.apple\.com$/, /(^|\.)fcm\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/, /(^|\.)updates\.push\.services\.mozilla\.com$/];
export function validateSubscription(s: any): Sub {
  const endpoint = s?.endpoint, p256dh = s?.keys?.p256dh, auth = s?.keys?.auth;
  if (typeof endpoint !== 'string' || typeof p256dh !== 'string' || typeof auth !== 'string' || !p256dh || !auth) throw new Error('invalid subscription');
  let u: URL; try { u = new URL(endpoint); } catch { throw new Error('invalid subscription endpoint'); }
  if (u.protocol !== 'https:' || !PUSH_HOSTS.some((re) => re.test(u.hostname))) throw new Error('unsupported push service');
  if (endpoint.length > 1000 || p256dh.length > 200 || auth.length > 100) throw new Error('invalid subscription');
  return { endpoint, keys: { p256dh, auth } };
}
export function saveSubscription(db: DB, s: Sub, userAgent = '', at = new Date().toISOString()) {
  db.prepare(`INSERT INTO push_subscriptions (endpoint,p256dh,auth,user_agent,created_at,fail_count) VALUES (?,?,?,?,?,0)
    ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth, user_agent=excluded.user_agent, fail_count=0`).run(s.endpoint, s.keys.p256dh, s.keys.auth, userAgent.slice(0, 200), at);
}
export const removeSubscription = (db: DB, endpoint: string) => Number(db.prepare('DELETE FROM push_subscriptions WHERE endpoint=?').run(endpoint).changes) > 0;
export const listSubscriptions = (db: DB): Sub[] => (db.prepare('SELECT endpoint,p256dh,auth FROM push_subscriptions ORDER BY id').all() as any[]).map((r) => ({ endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } }));
export const subscriptionCount = (db: DB) => (db.prepare('SELECT COUNT(*) c FROM push_subscriptions').get() as any).c as number;
const MAX_FAILS = 10;

/* ---- payload ---- */
export interface PushPayload { title: string; body: string; url: string; count: number; tag?: string }
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const zl = (v: number | null) => (v == null ? '' : ` · ${Math.round(v).toLocaleString('pl-PL')} zł`);
export function alertPayload(item: { id: number; name: string }, offers: { title: string; price: number | null }[], count: number): PushPayload {
  const n = offers.length;
  return {
    title: cut(`${item.name}: ${n} new offer${n > 1 ? 's' : ''}${(offers as any[]).some((o) => o.auto) ? ` (${(offers as any[]).filter((o) => o.auto).length} auto-approved)` : ''}`, 80),
    body: cut(offers.slice(0, 2).map((o) => cut(o.title, 60) + zl(o.price)).join('\n') + (n > 2 ? `\n+${n - 2} more` : ''), 180),
    url: `/#/item/${item.id}/pending`, count, tag: `alert-${item.id}`,
  };
}

/** Deliver to every subscription; dead ones (404/410) are pruned, repeated failures eventually too. */
export async function deliver(db: DB, deps: PushDeps, payload: PushPayload): Promise<{ sent: number; pruned: number; failed: number }> {
  const sender = deps.sender ?? webPushSender; const body = JSON.stringify(payload);
  let sent = 0, pruned = 0, failed = 0;
  for (const sub of listSubscriptions(db)) {
    try { await sender(sub, body, deps.cfg); sent++; db.prepare('UPDATE push_subscriptions SET last_ok_at=?, fail_count=0 WHERE endpoint=?').run(nowOf(deps).toISOString(), sub.endpoint); }
    catch (e: any) {
      const code = e?.statusCode;
      if (code === 404 || code === 410) { removeSubscription(db, sub.endpoint); pruned++; }
      else { failed++; db.prepare('UPDATE push_subscriptions SET fail_count=fail_count+1 WHERE endpoint=?').run(sub.endpoint); const f = (db.prepare('SELECT fail_count f FROM push_subscriptions WHERE endpoint=?').get(sub.endpoint) as any)?.f; if (f >= MAX_FAILS) { removeSubscription(db, sub.endpoint); pruned++; } log('warn', 'push delivery failed', { status: code ?? null }); }
    }
    await new Promise((r) => setImmediate(r));
  }
  return { sent, pruned, failed };
}

/* ---- alerts: same decision as email ---- */
export type PushAlertResult = 'sent' | 'failed' | 'none' | 'muted' | 'disabled' | 'throttled' | 'off' | 'nosubs';
const logRow = (db: DB, r: { kind: string; itemId?: number | null; day?: string | null; since: string; until: string; count: number; status: string; delivered?: number; now: Date }) =>
  db.prepare('INSERT INTO push_log (kind,item_id,day,created_at,since,until,offer_count,status,delivered) VALUES (?,?,?,?,?,?,?,?,?)').run(r.kind, r.itemId ?? null, r.day ?? null, r.now.toISOString(), r.since, r.until, r.count, r.status, r.delivered ?? 0);
const pushCursor = (db: DB, kind: string, itemId: number | null) =>
  ((db.prepare(`SELECT MAX(until) u FROM push_log WHERE kind=? AND (? IS NULL OR item_id=?) AND status IN ('sent','skipped')`).get(kind, itemId, itemId) as any)?.u ?? null) as string | null;

export async function sendPushAlert(db: DB, itemId: number, deps: PushDeps): Promise<PushAlertResult> {
  const { cfg } = deps;
  if (!cfg.configured) return 'off';
  const now = nowOf(deps);
  const last = db.prepare(`SELECT created_at FROM push_log WHERE kind='alert' AND item_id=? AND status='sent' ORDER BY id DESC LIMIT 1`).get(itemId) as any;
  const plan = planAlert(db, itemId, { now, cursor: pushCursor(db, 'alert', itemId), lastAlertAt: last?.created_at ?? null, throttleMin: cfg.mail.alertThrottleMin, enabled: cfg.mail.alertsEnabled, baseUrl: cfg.mail.baseUrl });
  if (plan.state === 'none' || plan.state === 'throttled') return plan.state;
  const skip = (st: string) => { logRow(db, { kind: 'alert', itemId, since: plan.since!, until: plan.until!, count: plan.offers.length, status: 'skipped', now }); return st as PushAlertResult; };
  if (plan.state === 'muted' || plan.state === 'disabled') return skip(plan.state);
  if (subscriptionCount(db) === 0) return skip('nosubs');
  const r = await deliver(db, deps, alertPayload(plan.item!, plan.offers, pendingCount(db)));
  const ok = r.sent > 0;
  logRow(db, { kind: 'alert', itemId, since: plan.since!, until: plan.until!, count: plan.offers.length, status: ok ? 'sent' : 'failed', delivered: r.sent, now });
  return ok ? 'sent' : 'failed';
}

/* ---- optional daily digest push ---- */
export async function runPushDigestIfDue(db: DB, deps: PushDeps): Promise<'sent' | 'skipped' | 'not-due' | 'off' | 'failed'> {
  const { cfg } = deps;
  if (!cfg.configured || !cfg.digestEnabled) return 'off';
  const now = nowOf(deps), lp = localParts(now, cfg.mail.tz);
  if (lp.hm < cfg.mail.digestTime) return 'not-due';
  if (db.prepare(`SELECT 1 FROM push_log WHERE kind='digest' AND day=?`).get(lp.date)) return 'not-due';
  const until = windowEnd(db, now), since = pushCursor(db, 'digest', null) ?? new Date(now.getTime() - 864e5).toISOString();
  const d = buildDigest(db, since, undefined, until, cfg.mail.baseUrl), T = d.totals;
  const total = T.new_offers + T.price_changes + T.removed;
  if (!total || subscriptionCount(db) === 0) { logRow(db, { kind: 'digest', day: lp.date, since, until, count: 0, status: 'skipped', now }); return 'skipped'; }
  const body = [T.new_offers && `${T.new_offers} new`, T.price_changes && `${T.price_changes} price changes`, T.removed && `${T.removed} gone`].filter(Boolean).join(' · ') + ` · ${pendingCount(db)} to review`;
  const r = await deliver(db, deps, { title: 'olx·watch daily digest', body, url: '/#/', count: pendingCount(db), tag: 'digest' });
  logRow(db, { kind: 'digest', day: lp.date, since, until, count: total, status: r.sent ? 'sent' : 'failed', delivered: r.sent, now });
  return r.sent ? 'sent' : 'failed';
}

export async function sendTestPush(db: DB, deps: PushDeps) {
  if (!deps.cfg.configured) return { ok: false, error: 'push is not configured', sent: 0 };
  const count = pendingCount(db);
  const r = await deliver(db, deps, { title: 'olx·watch test', body: `Notifications work. ${count} offer${count === 1 ? '' : 's'} waiting for review.`, url: '/#/inbox', count, tag: 'test' });
  return { ok: r.sent > 0, sent: r.sent, pruned: r.pruned, failed: r.failed, error: r.sent ? null : 'no subscription accepted the message' };
}

export function pushStatus(db: DB, cfg: PushConfig) {
  const last = db.prepare(`SELECT kind, status, created_at, delivered FROM push_log WHERE status!='skipped' ORDER BY id DESC LIMIT 1`).get() as any;
  return { configured: cfg.configured, public_key: cfg.configured ? cfg.publicKey : null, subscriptions: subscriptionCount(db), digest_enabled: cfg.digestEnabled, alerts_enabled: cfg.mail.alertsEnabled, last: last ?? null };
}

export function startPush(db: DB, deps: PushDeps) {
  if (!deps.cfg.configured) { log('info', 'push: off (run npm run push:keys to enable)'); return; }
  log('info', 'push: on', { subscriptions: subscriptionCount(db), digest: deps.cfg.digestEnabled });
  setInterval(() => { runPushDigestIfDue(db, deps).catch((e) => log('error', 'push digest failed', { error: String(e) })); }, 60_000).unref();
}
