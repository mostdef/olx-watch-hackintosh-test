// Year of production: from OLX's structured attribute first, then from the title, then (only with an explicit keyword) the description.
export type YearSource = 'attr' | 'title' | 'desc';
export interface YearInfo { year: number | null; source: YearSource | null }

const MIN = 1920;
const thisYear = () => new Date().getFullYear();
const plausible = (y: number) => y >= MIN && y <= thisYear() + 1;

/** 2-digit year: 75..99 => 19xx, 00..current => 20xx. Anything else is rejected (e.g. "50r" must not become 1950/2050). */
function twoDigit(n: number): number | null {
  const y = n >= 75 ? 1900 + n : 2000 + n;
  return n >= 75 || y <= thisYear() ? y : null;
}

const UNIT_AFTER = /^\s*(km|kms|cm3|cm|cc|ccm|kw|kg|zł|zl|pln|tys|mil|mph|kmh|rpm|obr|ah|w\b|v\b)/i;
const KEY_BEFORE = /(rocznik|rok produkcji|rok prod\.?|rok|prod\.?|produkcji|model|r\.|z roku|year)\s*[:\-–]?\s*$/i;

/** Year from a title (or any short free text). Returns null when nothing unambiguous is found. */
export function yearFromTitle(text: string): number | null {
  const t = text.replace(/ /g, ' ');
  type Cand = { y: number; score: number; at: number };
  const cands: Cand[] = [];
  // 4-digit: standalone token, optional "r"/"r."/"rok" suffix; never glued to letters/digits; not a mileage/price/cc
  const re4 = /(?<![\p{L}\d.,/-])((?:19[2-9]\d|20[0-3]\d))(?:\s?(?:r\.?|rok))?(?![\p{L}\d])/giu;
  for (let m; (m = re4.exec(t)); ) {
    const y = Number(m[1]); if (!plausible(y)) continue;
    const after = t.slice(m.index + m[0].length), before = t.slice(0, m.index);
    if (UNIT_AFTER.test(after) && !/r\.?$|rok$/i.test(m[0])) continue;
    if (/^\s*(cm|cc|ccm)/i.test(after)) continue;
    cands.push({ y, score: (KEY_BEFORE.test(before) ? 3 : 0) + (/(?:r\.?|rok)$/i.test(m[0].trim()) ? 2 : 0), at: m.index });
  }
  // 2-digit: apostrophe form, "rocznik 96", or "96r"/"96 r." (only 75-99 / 00-current)
  const reApos = /(?<![\p{L}\d])['’´`](\d{2})(?![\d\p{L}])/gu;
  for (let m; (m = reApos.exec(t)); ) { const y = twoDigit(Number(m[1])); if (y && plausible(y)) cands.push({ y, score: 2, at: m.index }); }
  const reKey = /(?:rocznik|rok produkcji|rok prod\.?|rok|r\.)\s*[:\-–]?\s*(\d{2})(?![\d\p{L}])/giu;
  for (let m; (m = reKey.exec(t)); ) { const y = twoDigit(Number(m[1])); if (y && plausible(y)) cands.push({ y, score: 3, at: m.index }); }
  const reR = /(?<![\p{L}\d'’.,/-])(\d{2})\s?r\.?(?![\p{L}\d])/giu;
  for (let m; (m = reR.exec(t)); ) { const n = Number(m[1]); if (n < 75 && n > thisYear() - 2000) continue; const y = twoDigit(n); if (y && plausible(y)) cands.push({ y, score: 1, at: m.index }); }
  if (!cands.length) return null;
  cands.sort((a, b) => b.score - a.score || a.at - b.at);
  return cands[0].y;
}

/** Description: only an explicit "rok produkcji / rocznik YYYY" statement counts (descriptions mention many other years). */
export function yearFromDescription(text: string): number | null {
  const m = /(?:rok produkcji|rok prod\.?|rocznik|produkcja|year of production)\s*[:\-–]?\s*((?:19[2-9]\d|20[0-3]\d))(?![\d])/iu.exec(text.replace(/ /g, ' '));
  return m && plausible(Number(m[1])) ? Number(m[1]) : null;
}

export function parseYear(o: { params?: Record<string, string>; title: string; description?: string }): YearInfo {
  const raw = o.params?.['Rok produkcji'] ?? o.params?.['Rok'] ?? o.params?.['Year'];
  if (raw != null) { const y = Number(String(raw).match(/\d{4}/)?.[0]); if (plausible(y)) return { year: y, source: 'attr' }; }
  const t = yearFromTitle(o.title); if (t) return { year: t, source: 'title' };
  const d = yearFromDescription(o.description ?? ''); if (d) return { year: d, source: 'desc' };
  return { year: null, source: null };
}
