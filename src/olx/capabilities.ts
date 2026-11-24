// Per-category capabilities (what filters OLX exposes there). `year`: the category has OLX's "Rok produkcji" filter
// (`search[filter_float_year:from|to]`, verified on motocykle-skutery). Add prefixes here to enable it for other categories (e.g. cars) after verifying.
export const YEAR_PREFIXES = ['motoryzacja/motocykle-skutery', 'motoryzacja/samochody'];   // cars verified live: filter_float_year narrows landrover/discovery 270 -> 83 (2009-2016)
export const supportsYear = (categoryPath: string | null | undefined): boolean =>
  !!categoryPath && YEAR_PREFIXES.some((p) => categoryPath === p || categoryPath.startsWith(p + '/'));
