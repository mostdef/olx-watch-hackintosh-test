import { loadDotEnv, getMailConfig } from './mail/config.ts';
loadDotEnv();
import { openDb } from './db.ts';
import { seedItems } from './seed.ts';
import { OlxClient } from './olx/client.ts';
import { scrapeAll, scrapeItem, backfillPhotos, photosIdle } from './scraper.ts';

const [cmd, arg] = process.argv.slice(2);
const db = cmd === 'restore' ? (null as any) : openDb();
if (cmd === 'seed') console.log(`Seeded ${seedItems(db)} items`);
else if (cmd === 'scrape') {
  seedItems(db);
  const client = new OlxClient();
  const out = arg ? [await scrapeItem(db, client, Number(arg))] : await scrapeAll(db, client);
  backfillPhotos(db, client);
  console.log('scan done; downloading photos (Ctrl-C is safe, the server resumes them)…');
  await photosIdle();
  for (const s of out) console.log(JSON.stringify(s));
  const blocked = out.find((s) => s.status === 'blocked');
  if (blocked) { console.error('OLX appears to be blocking us:', blocked.message); process.exitCode = 2; }
} else if (cmd === 'demo') {
  const { buildDemo } = await import('./demo.ts');
  buildDemo(db);
} else if (cmd === 'photos-repair') {
  const { repairPhotos, backfillThumbs } = await import('./photos.ts');
  console.log('repair:', await repairPhotos(db, { removeOrphans: arg === '--orphans', full: true }));
  console.log('thumbnails created:', await backfillThumbs(db));
} else if (cmd === 'export') {
  const { exportArchive } = await import('./export.ts');
  const r = await exportArchive(db, { itemId: arg && !arg.startsWith('--') ? Number(arg) : undefined, zip: process.argv.includes('--zip') });
  console.log(`Exported ${r.offers} offers, ${r.photos} photos to ${r.dir}${r.zip ? '\nZIP: ' + r.zip : ''}\nOpen ${r.index}`);
} else if (cmd === 'backup') {
  const { runBackup } = await import('./backup.ts'); const r = await runBackup(db);
  console.log(r.ok ? `Backup OK: db ${r.db_file} (${(r.db_bytes / 1e6).toFixed(1)} MB), ${r.files_copied} new files of ${r.files_total}, ${(r.mirror_bytes / 1e6).toFixed(0)} MB mirrored` : 'Backup FAILED: ' + r.error); process.exitCode = r.ok ? 0 : 1;
} else if (cmd === 'restore') {
  const { restoreBackup } = await import('./backup.ts'); const to = process.argv.includes('--to') ? process.argv[process.argv.indexOf('--to') + 1] : undefined;
  if (!arg || arg.startsWith('--') || !to) { console.error('usage: npm run restore -- <backup-dir> --to <empty-data-dir> [--force]'); process.exit(2); }
  console.log(await restoreBackup(arg, to, { force: process.argv.includes('--force') }));
} else if (cmd === 'archive') {
  const { backfillArchive, runArchiveWorker, archiveStats } = await import('./archive.ts'); const n = backfillArchive(db); console.log('queued', n);
  const client = new OlxClient(); await runArchiveWorker(db, client); console.log(archiveStats(db));
} else if (cmd === 'mail-test') {
  const cfg = getMailConfig();
  if (!cfg.configured) { console.error('Mail is not configured: fill RESEND_API_KEY, MAIL_FROM and MAIL_TO in .env (see .env.example).'); process.exit(1); }
  const { sendTestMail } = await import('./mail/service.ts');
  const r = await sendTestMail(db, { cfg });
  if (r.result === 'sent') console.log('Test email sent (Resend id ' + r.resend_id + ').');
  else { console.error('Test email failed:', r.error ?? r.result); process.exit(1); }
} else if (cmd === 'mail-preview') {
  const { buildDigest, parseSince, renderDigestHtml } = await import('./core/digest.ts');
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const { DATA_DIR } = await import('./db.ts');
  const d = buildDigest(db, parseSince(arg));
  mkdirSync(DATA_DIR, { recursive: true });
  const out = `${DATA_DIR}/digest-preview.html`;
  writeFileSync(out, renderDigestHtml(d, { hideEmpty: true, heading: 'Daily digest' }));
  console.log(`Wrote ${out} (${d.totals.new_offers} new, ${d.totals.price_changes} price changes, ${d.totals.removed} gone since ${d.since}). Nothing was sent.`);
} else console.log('usage: cli.ts seed | scrape [itemId] | demo | mail-test | mail-preview [sinceISO]');
