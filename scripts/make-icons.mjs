// Generates the PWA icons from one SVG design (run: npm run icons). Original artwork (a sonar sweep with a contact), no third-party branding.
import sharp from 'sharp';
import { writeFileSync } from 'node:fs';
const C = 256, R = 172;
const pt = (deg, r = R) => `${(C + r * Math.cos((deg - 90) * Math.PI / 180)).toFixed(1)} ${(C + r * Math.sin((deg - 90) * Math.PI / 180)).toFixed(1)}`;   // 0 deg = up, clockwise
// the sweep: thin slices behind the leading edge, fading out (SVG has no conic gradient)
const SWEEP = Array.from({ length: 24 }, (_, i) => { const a = 48 - (i + 1) * 4; return `<path d="M${C} ${C}L${pt(a)}A${R} ${R} 0 0 1 ${pt(a + 4.12)}Z" fill="#5ee0ff" opacity="${(0.46 * Math.pow(1 - i / 24, 1.7)).toFixed(3)}"/>`; }).join('');
const svg = (size, { pad = 0, round = 0 } = {}) => `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 512 512">
<defs>
  <radialGradient id="bg" cx="70%" cy="0%" r="95%"><stop offset="0" stop-color="#12304a"/><stop offset=".55" stop-color="#0a1220"/><stop offset="1" stop-color="#070a10"/></radialGradient>
  <filter id="g" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="8" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
</defs>
<rect width="512" height="512" rx="${round}" fill="url(#bg)"/>
<g transform="translate(256 256) scale(${1 - pad * 2 / 512}) translate(-256 -256)">
  ${SWEEP}
  <g fill="none" stroke="#5ee0ff"><circle cx="${C}" cy="${C}" r="${R}" stroke-width="13" opacity=".95"/><circle cx="${C}" cy="${C}" r="112" stroke-width="9" opacity=".5"/><circle cx="${C}" cy="${C}" r="54" stroke-width="9" opacity=".34"/></g>
  <path d="M${C} ${C}L${pt(48)}" stroke="#a6f4ff" stroke-width="15" stroke-linecap="round" filter="url(#g)"/>
  <circle cx="${C}" cy="${C}" r="17" fill="#a6f4ff"/>
  <circle cx="${pt(312, 106).split(' ')[0]}" cy="${pt(312, 106).split(' ')[1]}" r="27" fill="#e9fbff" filter="url(#g)"/>
</g></svg>`;
const out = async (name, size, opts) => writeFileSync(`public/icons/${name}`, await sharp(Buffer.from(svg(size, opts))).png().toBuffer());
await out('apple-touch-icon.png', 180);            // iOS rounds the corners itself: full-bleed square
await out('icon-192.png', 192, { round: 96 });
await out('icon-512.png', 512, { round: 112 });
await out('maskable-512.png', 512, { pad: 70 });     // artwork inside the safe zone, full-bleed background
writeFileSync('public/icons/icon.svg', svg(512, { round: 112 }));
console.log('icons written');
