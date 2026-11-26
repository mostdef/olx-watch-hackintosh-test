import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const OLD = /olx[\s·.\-_]*(?:<em>·<\/em>)?watch|olx<em>/i;
/** Technical names that deliberately keep the old spelling (see README): not shown as the product name. */
const TECHNICAL = [/OLX_WATCH[A-Z_]*/g, /olx-watch-(?:data|release|backups|build|exports?)/g, /local\.olx-watch[\w.]*/g, /olx-watch\*?`?\)?/g, /olx-watch-\$\{[^}]+\}[^`'"]*/g, /olx-watch(?:\.db|\/0\.1)/g, /`olx-watch\*?`/g, /"olx-watch"/g];
const strip = (src: string) => { let s = src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1').replace(/<!--[\s\S]*?-->/g, ' '); for (const re of TECHNICAL) s = s.replace(re, ' '); return s; };

test('no owner-facing text still says olx-watch / olx·watch', () => {
  const files = [...readdirSync('public').filter((f) => /\.(html|js|webmanifest|css)$/.test(f)).map((f) => `public/${f}`), 'public/icons/icon.svg', 'src/core/digest.ts', 'src/mail/service.ts', 'src/push/service.ts', 'src/export.ts'];
  for (const f of files) { const hit = strip(readFileSync(f, 'utf8')).split('\n').find((l) => OLD.test(l)); assert.equal(hit, undefined, `${f}: ${hit?.trim().slice(0, 120)}`); }
  const readme = readFileSync('README.md', 'utf8').split('\n').filter((l) => !l.startsWith('> The product is called')).map((l) => { let x = l; for (const re of TECHNICAL) x = x.replace(re, ' '); return x; }).find((l) => OLD.test(l));
  assert.equal(readme, undefined, `README.md: ${readme}`);
});

test('the new name is where the phone reads it', () => {
  const m = JSON.parse(readFileSync('public/manifest.webmanifest', 'utf8')); assert.equal(m.name, 'OLX Sonar'); assert.equal(m.short_name, 'OLX Sonar'); assert.ok(m.short_name.length <= 12, 'fits under a Home Screen icon'); assert.equal(m.id, '/', 'same app identity');
  const html = readFileSync('public/index.html', 'utf8'); assert.match(html, /<title>OLX Sonar<\/title>/); assert.match(html, /apple-mobile-web-app-title" content="OLX Sonar"/); assert.match(html, /OLX <em>Sonar<\/em>/);
  assert.match(readFileSync('public/offline.html', 'utf8'), /OLX Sonar/); assert.match(readFileSync('src/mail/service.ts', 'utf8'), /OLX Sonar/); assert.match(readFileSync('src/push/service.ts', 'utf8'), /OLX Sonar daily digest/);
  assert.equal(JSON.parse(readFileSync('package.json', 'utf8')).name, 'olx-watch', 'technical name unchanged on purpose');
});
