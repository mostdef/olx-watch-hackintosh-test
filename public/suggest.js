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

/* ---- "tune this item": exclude-term suggestions from what the owner just rejected ---- */
const STOP = new Set(['sprzedam', 'sprzedaje', 'sprzedaż', 'stan', 'stanie', 'bdb', 'idealny', 'idealnym', 'nowy', 'nowa', 'nowe', 'używany', 'uzywany', 'używana', 'oraz', 'komplet', 'zestaw', 'okazja', 'tanio', 'polecam', 'gwarancja', 'gwarancją', 'faktura', 'vat', 'zł', 'cena', 'cene', 'ceny', 'jak', 'dla', 'bez', 'lub', 'the', 'and', 'with', 'for', 'pilne', 'wysyłka', 'wysylka', 'olx', 'szt', 'zamiana', 'zamienie']);
const wordsOf = (t) => (String(t || '').toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}+'’-]*/gu) || []);
const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ł/g, 'l').replace(/[^a-z0-9]+/g, '');
/** Candidate exclude words from rejected titles. A word is offered only if it is not part of the item's own name/query/required words, not already excluded,
 *  not filler, not a bare number, and NOT present in an offer the owner approved in the same session (excluding it would drop good offers).
 *  Returns one group per rejected title (newest first, at most `maxGroups`) with its candidate words, and `top` = words seen in several rejected titles first. */
export function suggestExcludeWords(rejected, { approved = [], query = '', name = '', require = '', exclude = '', maxGroups = 5, maxWords = 6 } = {}) {
  const own = new Set([...wordsOf(query), ...wordsOf(name), ...wordsOf(require), ...String(exclude || '').split(/[,|]/)].map(fold).filter(Boolean));
  const kept = new Set(approved.flatMap(wordsOf).map(fold));
  const ok = (w) => { const f = fold(w); return f.length >= 3 && !/^\d+$/.test(f) && !STOP.has(w) && !own.has(f) && !kept.has(f); };
  const titles = [...new Set((rejected || []).map((t) => String(t || '').trim()).filter(Boolean))].reverse();
  const freq = new Map(); for (const t of titles) for (const w of new Set(wordsOf(t).filter(ok))) freq.set(w, (freq.get(w) || 0) + 1);
  const groups = titles.slice(0, maxGroups).map((title) => ({ title, words: [...new Set(wordsOf(title).filter(ok))].sort((a, b) => (freq.get(b) - freq.get(a)) || 0).slice(0, maxWords) })).filter((g) => g.words.length);
  const top = [...freq.entries()].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1]).map(([w]) => w).slice(0, 6);
  return { groups, top };
}
