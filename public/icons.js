// Shared icons, inline SVG (never emoji: iOS substitutes its own emoji glyphs/colors, which breaks the "same on every
// phone" look). `cartIcon(on)` is the shopping-list glyph used everywhere an offer can be shortlisted for buying:
// outline when it isn't on the list, filled/highlighted when it is. Sized in `em` so it follows the font-size of
// whatever button/chip/tag it sits in, same as the emoji glyphs it replaces.
export function cartIcon(on) {
  const basket = `<path d="M5.5 7h15l-1.8 7.2a1.6 1.6 0 0 1-1.55 1.3H8.85a1.6 1.6 0 0 1-1.55-1.3L5.5 7z" fill="${on ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>`;
  const wheel = (cx) => `<circle cx="${cx}" cy="20" r="1.4" fill="${on ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.5"/>`;
  return `<svg class="cart-ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 3h2l.9 3.2" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>${basket}${wheel(9.5)}${wheel(17)}</svg>`;
}
