import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/** Load ./.env (gitignored) into process.env without overriding real environment variables. */
export function loadDotEnv(path = resolve(process.env.OLX_WATCH_ENV ?? '.env')) {
  if (existsSync(path)) {
    try { process.loadEnvFile(path); } catch { /* malformed .env: ignore, mail simply stays off */ }
  }
}

export interface MailConfig {
  apiKey: string | null;
  from: string | null;
  to: string[];
  baseUrl: string;
  digestTime: string; // HH:MM in tz
  tz: string;
  digestSendEmpty: boolean;
  alertsEnabled: boolean;
  alertThrottleMin: number;
  configured: boolean; // key + from + to present
}

const flag = (v: string | undefined, d: boolean) => (v == null || v === '' ? d : !['0', 'false', 'off', 'no'].includes(v.toLowerCase()));

export function getMailConfig(env: Record<string, string | undefined> = process.env): MailConfig {
  const apiKey = env.RESEND_API_KEY?.trim() || null;
  const from = env.MAIL_FROM?.trim() || null;
  const to = (env.MAIL_TO ?? '').split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  const dt = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(env.DIGEST_TIME?.trim() ?? '');
  return {
    apiKey, from, to,
    baseUrl: (env.BASE_URL ?? `http://localhost:${env.PORT ?? 4747}`).replace(/\/+$/, ''),
    digestTime: dt ? `${dt[1].padStart(2, '0')}:${dt[2]}` : '08:00',
    tz: env.DIGEST_TZ?.trim() || 'Europe/Warsaw',
    digestSendEmpty: flag(env.DIGEST_SEND_EMPTY, false),
    alertsEnabled: flag(env.ALERTS_ENABLED, true),
    alertThrottleMin: Number(env.ALERT_THROTTLE_MIN) > 0 ? Number(env.ALERT_THROTTLE_MIN) : 60,
    configured: !!(apiKey && from && to.length),
  };
}

/** Remove secrets / addresses from any text before it is stored or shown. */
export function redact(text: string, cfg: MailConfig): string {
  let t = text;
  for (const secret of [cfg.apiKey, cfg.from, ...cfg.to]) if (secret) t = t.split(secret).join('[redacted]');
  return t.replace(/re_[A-Za-z0-9_]{8,}/g, '[redacted]').replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]').slice(0, 300);
}

/** Local date (YYYY-MM-DD) and HH:MM in a timezone. */
export function localParts(d: Date, tz: string): { date: string; hm: string } {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
}
