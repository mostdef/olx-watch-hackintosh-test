// Generates the PWA icons from one SVG design (run: npm run icons). Original artwork, no third-party branding.
import sharp from 'sharp';
import { writeFileSync } from 'node:fs';
const svg = (size, { pad = 0, round = 0 } = {}) => `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 512 512">
<defs>
  <radialGradient id="bg" cx="70%" cy="0%" r="95%"><stop offset="0" stop-color="#12304a"/><stop offset=".55" stop-color="#0a1220"/><stop offset="1" stop-color="#070a10"/></radialGradient>
  <linearGradient id="ln" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="#5ee0ff"/><stop offset="1" stop-color="#a6f4ff"/></linearGradient>
  <filter id="g" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="9" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
</defs>
<rect width="512" height="512" rx="${round}" fill="url(#bg)"/>
<g transform="translate(256 256) scale(${1 - pad * 2 / 512}) translate(-256 -256)">
  <g stroke="#1c2a40" stroke-width="3" opacity=".9"><path d="M96 176h320M96 256h320M96 336h320"/></g>
  <path d="M104 336 L196 244 L262 304 L408 156" fill="none" stroke="url(#ln)" stroke-width="30" stroke-linecap="round" stroke-linejoin="round" filter="url(#g)"/>
  <circle cx="408" cy="156" r="21" fill="#e9fbff" filter="url(#g)"/>
</g></svg>`;
const out = async (name, size, opts) => writeFileSync(`public/icons/${name}`, await sharp(Buffer.from(svg(size, opts))).png().toBuffer());
await out('apple-touch-icon.png', 180);            // iOS rounds the corners itself: full-bleed square
await out('icon-192.png', 192, { round: 96 });
await out('icon-512.png', 512, { round: 112 });
await out('maskable-512.png', 512, { pad: 70 });     // artwork inside the safe zone, full-bleed background
writeFileSync('public/icons/icon.svg', svg(512, { round: 112 }));
console.log('icons written');
