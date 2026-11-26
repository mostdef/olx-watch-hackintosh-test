// Read-only check of the autopilot rule against the owner's own past decisions: of the offers the owner REJECTED, how many would autopilot have approved?
//   OLX_WATCH_DATA=<copy of the data dir> node --import tsx scripts/autopilot-audit.mjs <copy>/olx-watch.db      (run it on a COPY)
import { DatabaseSync } from 'node:sqlite';
import { clearlyQualifies } from '../src/core/autopilot.ts';
import { scopeAttrCtx } from '../src/core/attrscope.ts';
const db = new DatabaseSync(process.argv[2], { readOnly: true });
let T = { a: 0, aq: 0, r: 0, rq: 0 };
console.log('item | approved by you: autopilot would approve | rejected by you: autopilot would approve');
for (const it of db.prepare('SELECT * FROM items ORDER BY id').all()) {
  const rows = db.prepare(`SELECT oi.status, o.title, o.description, o.price, o.currency, o.year, o.year_source, o.params FROM offer_items oi JOIN offers o ON o.id=oi.offer_id WHERE oi.item_id=? AND oi.status IN ('approved','rejected') AND oi.out_of_scope=0`).all(it.id);
  const prices = rows.filter((r) => r.status === 'approved' && r.price > 0).map((r) => r.price).sort((a, b) => a - b);
  const ctx = { attr: scopeAttrCtx(it), median: prices.length ? prices[Math.floor(prices.length / 2)] : null, approvedCount: prices.length };
  const n = { a: 0, aq: 0, r: 0, rq: 0 }, bad = [];
  for (const r of rows) { const ok = clearlyQualifies(it, { ...r, params: JSON.parse(r.params || '{}') }, ctx).ok; if (r.status === 'approved') { n.a++; n.aq += ok; } else { n.r++; n.rq += ok; if (ok) bad.push(`${r.price} ${r.title.slice(0, 60)}`); } }
  for (const k in T) T[k] += n[k];
  if (n.a + n.r) console.log(`${it.name} | ${n.aq}/${n.a} | ${n.rq}/${n.r}`);
  for (const b of bad.slice(0, 4)) console.log('      rejected but would be approved: ' + b);
}
console.log(`TOTAL | ${T.aq}/${T.a} | ${T.rq}/${T.r}`);
