// Suggest a short list name from an offer title: the first 2-4 meaningful words ("Konsola Ps5 z napędem 825gb + gwarancja" -> "Konsola Ps5").
const FILLER = new Set(['sprzedam', 'sprzedaż', 'sprzedaz', 'okazja', 'nowy', 'nowa', 'nowe', 'używany', 'uzywany', 'używana', 'stan', 'idealny', 'bardzo', 'dobry', 'cena', 'tanio', 'pilnie', 'komplet', 'zestaw', 'oryginalny', 'oryginał', 'super', 'wyprzedaż', 'sale', 'new', 'used', 'for', 'the', 'and']);
const CONNECT = new Set(['z', 'ze', 'w', 'we', 'na', 'do', 'i', 'oraz', 'od', 'za', 'dla', 'po', 'przy', 'bez', 'with', 'of', '+', '-', '–', '—', '/', '|', ',', ';', ':']);
const isYear = (t) => /^(19|20)\d{2}$/.test(t);
const isSpec = (t) => /^\d+([.,]\d+)?\s?(gb|tb|mb|mah|w|kw|km|cm|mm|kg|zł|zl|pln|"|''|cal|hz|v|ah)$/i.test(t);
export function suggestListName(title, maxWords = 4) {
  const raw = String(title ?? '').replace(/[()\[\]{}!?*#"“”„]/g, ' ').replace(/([+/|,;:–—])/g, ' $1 ').split(/\s+/).filter(Boolean);
  const out = [];
  for (const t of raw) {
    const low = t.toLowerCase();
    if (CONNECT.has(low)) { if (out.length >= 2) break; continue; }
    if (isYear(t) || isSpec(t)) { if (out.length >= 2) break; continue; }
    if (FILLER.has(low)) continue;
    if (/^[^\p{L}\p{N}]+$/u.test(t)) continue;
    out.push(t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}'’.]+$/gu, ''));
    if (out.length >= maxWords) break;
  }
  const name = out.filter(Boolean).join(' ').trim();
  return name ? name.charAt(0).toLocaleUpperCase('pl-PL') + name.slice(1) : '';
}
/** Path of an offer's own OLX category given the category tree rows ({id,name,parentId,path}) or null. */
export function categoryOf(tree, id) { const c = id ? tree.find((x) => x.id === id) : null; return c ? { id: c.id, path: c.path, label: (() => { const p = []; let n = c; while (n) { p.unshift(n.name); n = tree.find((x) => x.id === n.parentId); } return p.join(' › '); })() } : null; }
