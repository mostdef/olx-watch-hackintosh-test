import type { MailConfig } from './config.ts';
import { redact } from './config.ts';

export class MailError extends Error {
  constructor(message: string, public retryable: boolean) { super(message); }
}

/** POST https://api.resend.com/emails. `idempotencyKey` makes an ambiguous retry safe (Resend dedupes for 24 h). */
export async function sendResend(cfg: MailConfig, mail: { subject: string; html: string; text?: string }, idempotencyKey: string, fetchImpl: typeof fetch = fetch): Promise<{ id: string }> {
  if (!cfg.configured) throw new MailError('mail not configured', false);
  let res: Response;
  try {
    res = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.apiKey}`, 'content-type': 'application/json', 'idempotency-key': idempotencyKey, 'user-agent': 'olx-watch/0.1' },
      body: JSON.stringify({ from: cfg.from, to: cfg.to, subject: mail.subject, html: mail.html, text: mail.text }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    throw new MailError('network error: ' + redact((e as Error).message, cfg), true);
  }
  const body: any = await res.json().catch(() => ({}));
  if (res.ok && body.id) return { id: String(body.id) };
  const msg = redact(`Resend HTTP ${res.status}${body?.message ? ': ' + body.message : ''}`, cfg);
  throw new MailError(msg, res.status === 429 || res.status >= 500);
}
