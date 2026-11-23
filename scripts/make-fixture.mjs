// Trim a saved raw OLX search page down to the part the parser needs (the listing state),
// so fixtures stay small. Usage: node scripts/make-fixture.mjs raw.html test/fixtures/out.html
import { readFileSync, writeFileSync } from 'node:fs';
const [, , src, dst] = process.argv;
const html = readFileSync(src, 'utf8');
const marker = 'window.__PRERENDERED_STATE__';
const i = html.indexOf(marker);
const q = html.indexOf('"', i);
let j = q + 1;
while (html[j] !== '"') j += html[j] === '\\' ? 2 : 1;
const state = JSON.parse(JSON.parse(html.slice(q, j + 1)));
const trimmed = { listing: { listing: { ...state.listing.listing } } };
delete trimmed.listing.listing.metaData; // facets/filters: large and unused
const lit = JSON.stringify(JSON.stringify(trimmed));
writeFileSync(dst, `<!doctype html><html><head><meta charset="utf-8"/></head><body><script>\n window.__PRERENDERED_STATE__= ${lit};\n window.__TAURUS__= [];\n</script></body></html>\n`);
console.log(dst, (lit.length / 1024).toFixed(0) + 'KB', 'ads:', trimmed.listing.listing.ads.length);
