import { serve } from '@hono/node-server';
import { loadDotEnv, getMailConfig } from './mail/config.ts';
loadDotEnv();
import { openDb } from './db.ts';
import { scanHooks } from './scraper.ts';
import { startMail, sendAlertForItem } from './mail/service.ts';
import { hooks } from './core/hooks.ts';
import { enqueueArchive, backfillArchive, runArchiveWorker, refreshSnapshots } from './archive.ts';
import { backupIfDue } from './backup.ts';
import { getPushConfig, startPush, sendPushAlert } from './push/service.ts';
import { repairPhotos, backfillThumbs } from './photos.ts';
import { seedItems } from './seed.ts';
import { OlxClient } from './olx/client.ts';
import { VintedClient } from './vinted/client.ts';
import { createApp } from './api.ts';
import { startScheduler } from './scheduler.ts';
import { startDiagLite } from './diaglite.ts';

import { installCrashHandlers, health, resetLag } from './health.ts';
import { log } from './log.ts';
installCrashHandlers();
const db = openDb();
log('info', 'boot', { pid: process.pid, node: process.version, cwd: process.cwd() });
if ((db.prepare('SELECT COUNT(*) c FROM items').get() as any).c === 0) log('info', 'seeded items', { n: seedItems(db) });
db.prepare("UPDATE scrape_runs SET status='error', finished_at=?, message='interrupted (process stopped)' WHERE status='running'").run(new Date().toISOString());
const client = process.env.OLX_WATCH_FAKE_OLX === '1' ? (await import('./olx/fake.ts')).fakeOlxClient() : new OlxClient();   // fake: test servers only
const vintedClient = new VintedClient();   // no fake double yet: every seeded/demo item has vinted_enabled=0, so this never touches the network in test servers
const mailCfg = getMailConfig();
const pushCfg = getPushConfig();
const app = createApp(db, client, mailCfg, { cfg: pushCfg }, vintedClient);
const archiveNet = process.env.OLX_WATCH_NO_ARCHIVE_WORKER !== '1'; // test servers must not download from OLX (or Vinted)
hooks.onApproved = (offerId) => { try { enqueueArchive(db, offerId); if (archiveNet) setTimeout(() => runArchiveWorker(db, client, undefined, vintedClient).catch(() => {}), 300); } catch (e) { log('error', 'archive enqueue failed', { error: String(e) }); } };
scanHooks.afterScan = async (id) => { try { refreshSnapshots(db, id); } catch { /* never break a scan */ } await Promise.allSettled([sendAlertForItem(db, id, { cfg: mailCfg }), sendPushAlert(db, id, { cfg: pushCfg })]); };
const port = Number(process.env.PORT ?? 4747);
const server = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, () => {
  resetLag(); // lag stats start now: module loading before this point is not request-affecting
  log('info', 'listening', { port, base_url: mailCfg.baseUrl, boot_ms: Math.round(process.uptime() * 1000) });
  startScheduler(db, client, vintedClient);
  // housekeeping runs AFTER the server is already answering, in small yielding batches (never blocks requests)
  setTimeout(async () => {
    health.counters.repairRunning = true; health.counters.bootStep = 'photo-repair';
    try {
      const t0 = Date.now(); const r = await repairPhotos(db);
      log(r.offersReset ? 'warn' : 'info', 'photo repair finished', { ...r, ms: Date.now() - t0 });
      health.counters.bootStep = 'thumb-backfill';
      const t1 = Date.now(); const n = await backfillThumbs(db);
      if (n) log('info', 'thumbnails created', { n, ms: Date.now() - t1 });
    } catch (e) { log('error', 'housekeeping failed', { error: String(e) }); }
    finally { health.counters.repairRunning = false; health.counters.bootStep = 'ready'; }
  }, 3000);
  startDiagLite(port)?.unref();   // diagnosis only: plain-HTTP front door on the tailnet address (self-disabling, see diaglite.ts)
  startMail(db, { cfg: mailCfg });
  startPush(db, { cfg: pushCfg });
  // permanent archive of approved offers: backfill what is missing, then retry anything incomplete every few minutes
  { const n = backfillArchive(db); if (n) log('info', 'archive backfill queued', { offers: n }); }
  if (archiveNet) { setTimeout(() => runArchiveWorker(db, client, undefined, vintedClient).catch(() => {}), 8000); setInterval(() => { runArchiveWorker(db, client, undefined, vintedClient).catch(() => {}); }, 120_000).unref(); }
  let backing = false; // daily backup (03:15), never overlapping, never blocking (copies yield)
  setInterval(() => { if (backing) return; backing = true; backupIfDue(db).catch((e) => log('error', 'backup tick failed', { error: String(e) })).finally(() => { backing = false; }); }, 60_000).unref();
}) as import('node:http').Server;
// keep-alive must outlive the Tailscale/HTTPS proxy's idle timeout, otherwise the proxy reuses a connection we already closed (-> stalled loads)
server.keepAliveTimeout = 120_000; server.headersTimeout = 125_000; server.requestTimeout = 130_000;
server.on('error', (e) => { log('fatal', 'server error', { error: String(e) }); process.exit(1); });
void health;
