import { serve } from '@hono/node-server';
import { loadDotEnv, getMailConfig } from './mail/config.ts';
loadDotEnv();
import { openDb } from './db.ts';
import { scanHooks } from './scraper.ts';
import { startMail, sendAlertForItem } from './mail/service.ts';
import { repairPhotos, backfillThumbs } from './photos.ts';
import { seedItems } from './seed.ts';
import { OlxClient } from './olx/client.ts';
import { createApp } from './api.ts';
import { startScheduler } from './scheduler.ts';

const db = openDb();
if ((db.prepare('SELECT COUNT(*) c FROM items').get() as any).c === 0) console.log(`Seeded ${seedItems(db)} tracked items`);
db.prepare("UPDATE scrape_runs SET status='error', finished_at=?, message='interrupted (process stopped)' WHERE status='running'").run(new Date().toISOString());
const client = new OlxClient();
{ const r = repairPhotos(db); if (r.offersReset || r.orphansRemoved) console.log('photos repaired:', r); backfillThumbs(db).then((n) => n && console.log(`thumbnails created: ${n}`)).catch(() => {}); }
const mailCfg = getMailConfig();
const app = createApp(db, client, mailCfg);
scanHooks.afterScan = (id) => sendAlertForItem(db, id, { cfg: mailCfg });
const port = Number(process.env.PORT ?? 4747);
serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, () => {
  console.log(`olx-watch running at http://localhost:${port}`);
  startScheduler(db, client);
  startMail(db, { cfg: mailCfg });
});
