import { PENDING_SQL } from './alerts.ts';
import type { DB } from '../db.ts';

export const BASE_URL = () => (process.env.BASE_URL ?? `http://localhost:${process.env.PORT ?? 4747}`).replace(/\/+$/, '');

export interface DigestOffer {
  id: string; title: string; price: number | null; currency: string | null; location: string | null;
  status: 'pending' | 'approved' | 'rejected'; auto: boolean; url: string; app_url: string; photo_url: string | null; photo_remote_url: string | null; first_seen: string;
}
export interface DigestChange { offer_id: string; title: string; from: number; to: number; pct: number; at: string; status: string; url: string; app_url: string }
export interface DigestItem {
  id: number; name: string; app_url: string; pending_review: number;
  new_offers: DigestOffer[]; price_changes: DigestChange[]; removed: DigestOffer[];
}
export interface Digest { since: string; generated_at: string; base_url: string; totals: { new_offers: number; price_changes: number; removed: number; pending_review: number }; items: DigestItem[] }

export function parseSince(v: string | undefined | null): string {
  if (!v) return new Date(Date.now() - 864e5).toISOString();
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new Error('invalid "since" (use ISO 8601, e.g. 2026-11-23T08:00:00Z)');
  return new Date(t).toISOString();
}

function offerRows(base: string, db: DB, sql: string, ...args: any[]): DigestOffer[] {
  return (db.prepare(sql).all(...args) as any[]).map((r) => {
    const local: string[] = JSON.parse(r.photos_local || '[]'), remote: string[] = JSON.parse(r.photos_remote || '[]');
    return {
      id: r.id, title: r.title, price: r.price, currency: r.currency, location: r.location, status: r.status, auto: !!r.auto, url: r.url,
      app_url: `${base}/#/offer/${r.id}`, first_seen: r.first_seen,
      photo_url: local[0] ? `${base}/photos/${local[0]}` : null, photo_remote_url: remote[0] ?? null,
    };
  });
}

/** Everything that happened since `since`, per tracked item. Rejected offers are never reported. */
export function buildDigest(db: DB, sinceIso: string, onlyItem?: number, untilIso?: string, baseUrl?: string): Digest {
  const until = untilIso ?? '9999';
  const base = (baseUrl ?? BASE_URL()).replace(/\/+$/, '');
  const items = (db.prepare('SELECT id, name FROM items WHERE (? IS NULL OR id=?) ORDER BY id').all(onlyItem ?? null, onlyItem ?? null) as any[]).map((it): DigestItem => {
    const cols = `o.id,o.title,o.price,o.currency,o.location,o.url,o.photos_local,o.photos_remote,oi.status,oi.auto,oi.first_seen`;
    // new = first seen by this item after `since`, excluding the opening snapshot (baseline) pass
    const new_offers = offerRows(base, db, `SELECT ${cols} FROM offer_items oi JOIN offers o ON o.id=oi.offer_id JOIN items i ON i.id=oi.item_id
       WHERE oi.item_id=? AND oi.out_of_scope=0 AND oi.moved_from IS NULL AND oi.first_seen > ? AND oi.first_seen <= ? AND oi.status!='rejected' AND (i.baseline_at IS NULL OR oi.first_seen > i.baseline_at) ORDER BY oi.first_seen DESC`, it.id, sinceIso, until);
    const removed = offerRows(base, db, `SELECT ${cols} FROM offer_items oi JOIN offers o ON o.id=oi.offer_id WHERE oi.item_id=? AND oi.out_of_scope=0 AND oi.removed_at > ? AND oi.removed_at <= ? AND oi.status!='rejected' ORDER BY oi.removed_at DESC`, it.id, sinceIso, until);
    const ch = db.prepare(`
      WITH seq AS (SELECT offer_id, observed_at, price, LAG(price) OVER (PARTITION BY offer_id ORDER BY observed_at) AS prev FROM price_history)
      SELECT s.offer_id, o.title, o.url, oi.status, s.observed_at AS at, s.prev AS "from", s.price AS "to"
      FROM seq s JOIN offers o ON o.id=s.offer_id JOIN offer_items oi ON oi.offer_id=s.offer_id AND oi.item_id=?
      WHERE oi.out_of_scope=0 AND oi.status!='rejected' AND s.prev IS NOT NULL AND s.price IS NOT NULL AND s.price!=s.prev AND s.observed_at > ? AND s.observed_at <= ? ORDER BY s.observed_at DESC`).all(it.id, sinceIso, until) as any[];
    const pending = (db.prepare(`SELECT COUNT(*) c FROM offer_items oi WHERE oi.item_id=? AND ${PENDING_SQL}`).get(it.id) as any).c;
    return {
      id: it.id, name: it.name, app_url: `${base}/#/item/${it.id}`, pending_review: pending, new_offers, removed,
      price_changes: ch.map((c) => ({ ...c, pct: ((c.to - c.from) / c.from) * 100, app_url: `${base}/#/offer/${c.offer_id}` })),
    };
  });
  const sum = (f: (i: DigestItem) => number) => items.reduce((a, i) => a + f(i), 0);
  return {
    since: sinceIso, generated_at: new Date().toISOString(), base_url: base, items,
    totals: { new_offers: sum((i) => i.new_offers.length), price_changes: sum((i) => i.price_changes.length), removed: sum((i) => i.removed.length), pending_review: sum((i) => i.pending_review) },
  };
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const zl = (v: number | null) => (v == null ? '—' : `${Math.round(v).toLocaleString('pl-PL')} zł`);

/** Email-safe HTML (tables, inline styles, no scripts/external CSS). Photos use OLX CDN URLs so they render outside the tailnet. */
export function renderDigestHtml(d: Digest, opts: { hideEmpty?: boolean; heading?: string } = {}): string {
  const T = d.totals;
  const th = 'font:600 11px Arial,sans-serif;color:#667;text-transform:uppercase;letter-spacing:.06em;padding:14px 0 6px';
  const link = 'color:#0a7ea4;text-decoration:none';
  const offerRow = (o: DigestOffer) => `<tr><td width="76" style="padding:6px 10px 6px 0;vertical-align:top">${o.photo_remote_url ? `<img src="${esc(o.photo_remote_url)}" width="64" height="64" alt="" style="width:64px;height:64px;object-fit:cover;border-radius:6px;display:block">` : ''}</td>
    <td style="padding:6px 0;vertical-align:top;font:14px Arial,sans-serif;color:#111"><a href="${esc(o.app_url)}" style="${link};font-weight:bold">${esc(o.title)}</a><br>${o.auto ? '<span style="font-size:11px;color:#6d28d9;border:1px solid #c4b5fd;border-radius:4px;padding:0 4px">auto-approved</span> ' : ''}<span style="color:#667;font-size:12px">${esc(o.location ?? '')} · <a href="${esc(o.url)}" style="${link}">OLX ↗</a>${o.status === 'approved' ? ' · approved' : ''}</span></td>
    <td align="right" style="padding:6px 0 6px 10px;vertical-align:top;font:bold 15px Arial,sans-serif;color:#111;white-space:nowrap">${esc(zl(o.price))}</td></tr>`;
  const chRow = (c: DigestChange) => `<tr><td style="padding:5px 0;font:14px Arial,sans-serif"><a href="${esc(c.app_url)}" style="${link}">${esc(c.title)}</a></td>
    <td align="right" style="padding:5px 0 5px 10px;font:bold 13px Arial,sans-serif;white-space:nowrap;color:${c.to < c.from ? '#0a8f4e' : '#c0293f'}">${c.to < c.from ? '▼' : '▲'} ${esc(zl(c.from))} → ${esc(zl(c.to))} (${c.pct > 0 ? '+' : ''}${c.pct.toFixed(1)}%)</td></tr>`;
  const sections = d.items.filter((i) => !opts.hideEmpty || i.new_offers.length || i.price_changes.length || i.removed.length).map((i) => {
    const empty = !i.new_offers.length && !i.price_changes.length && !i.removed.length;
    return `<tr><td style="padding:18px 0 4px;border-top:1px solid #dde"><a href="${esc(i.app_url)}" style="font:bold 17px Arial,sans-serif;color:#111;text-decoration:none">${esc(i.name)}</a>
      ${i.pending_review ? ` <span style="font:12px Arial,sans-serif;background:#e6f6fb;color:#0a7ea4;border-radius:10px;padding:2px 8px">${i.pending_review} pending review</span>` : ''}</td></tr>
      ${empty ? '<tr><td style="font:13px Arial,sans-serif;color:#889;padding:2px 0 8px">No changes.</td></tr>' : ''}
      ${i.new_offers.length ? `<tr><td style="${th}">New offers (${i.new_offers.length})</td></tr><tr><td><table width="100%" cellpadding="0" cellspacing="0" role="presentation">${i.new_offers.map(offerRow).join('')}</table></td></tr>` : ''}
      ${i.price_changes.length ? `<tr><td style="${th}">Price changes (${i.price_changes.length})</td></tr><tr><td><table width="100%" cellpadding="0" cellspacing="0" role="presentation">${i.price_changes.map(chRow).join('')}</table></td></tr>` : ''}
      ${i.removed.length ? `<tr><td style="${th}">Gone / sold (${i.removed.length})</td></tr><tr><td><table width="100%" cellpadding="0" cellspacing="0" role="presentation">${i.removed.map(offerRow).join('')}</table></td></tr>` : ''}`;
  }).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>olx·watch digest</title></head>
<body style="margin:0;background:#f3f5f8"><table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="background:#f3f5f8"><tr><td align="center" style="padding:20px 10px">
<table width="600" cellpadding="0" cellspacing="0" role="presentation" style="max-width:600px;width:100%;background:#fff;border-radius:10px;padding:22px 24px">
<tr><td style="font:bold 22px Arial,sans-serif;color:#111">olx·watch</td></tr>
<tr><td style="font:13px Arial,sans-serif;color:#667;padding:4px 0 10px">${opts.heading ? esc(opts.heading) + ' · ' : ''}Since ${esc(d.since.replace('T', ' ').slice(0, 16))} UTC · <b>${T.new_offers}</b> new · <b>${T.price_changes}</b> price changes · <b>${T.removed}</b> gone · <a href="${esc(d.base_url + '/#/inbox')}" style="${link}"><b>${T.pending_review}</b> pending review</a></td></tr>
${sections || '<tr><td style="font:14px Arial,sans-serif;color:#667;padding:20px 0">Nothing new.</td></tr>'}
<tr><td style="font:11px Arial,sans-serif;color:#99a;padding-top:18px;border-top:1px solid #dde">Generated ${esc(d.generated_at)} · <a href="${esc(d.base_url)}" style="${link}">open dashboard</a>. Luxury watches: verify authenticity before buying.</td></tr>
</table></td></tr></table></body></html>`;
}
