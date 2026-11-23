import { openDb } from './db.ts';
import { seedItems } from './seed.ts';
import { OlxClient } from './olx/client.ts';
import { scrapeAll, scrapeItem, backfillPhotos } from './scraper.ts';

const [cmd, arg] = process.argv.slice(2);
const db = openDb();
if (cmd === 'seed') console.log(`Seeded ${seedItems(db)} items`);
else if (cmd === 'scrape') {
  seedItems(db);
  const client = new OlxClient();
  const out = arg ? [await scrapeItem(db, client, Number(arg))] : await scrapeAll(db, client);
  await backfillPhotos(db, client, 200).catch((e) => console.error('photos:', e.message));
  for (const s of out) console.log(JSON.stringify(s));
  const blocked = out.find((s) => s.status === 'blocked');
  if (blocked) { console.error('OLX appears to be blocking us:', blocked.message); process.exitCode = 2; }
} else if (cmd === 'demo') {
  const { buildDemo } = await import('./demo.ts');
  buildDemo(db);
} else console.log('usage: cli.ts seed | scrape [itemId] | demo');
