// Generations are NOT an OLX attribute. They are local presets (a year range per make/model) so the owner can say "Discovery IV" and get the right
// year filter; the item stores the chosen year range (year_min/year_max, the existing filter) plus the label for display.
export interface Generation { label: string; year_min: number; year_max: number | null }
const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '');
const PRESETS: Record<string, Generation[]> = {
  // key: <make category path last segment>/<model value>
  'landrover/discovery': [
    { label: 'Discovery I (1989–1998)', year_min: 1989, year_max: 1998 }, { label: 'Discovery II (1998–2004)', year_min: 1998, year_max: 2004 },
    { label: 'Discovery 3 / LR3 (2004–2009)', year_min: 2004, year_max: 2009 }, { label: 'Discovery 4 / LR4 (2009–2016)', year_min: 2009, year_max: 2016 },
    { label: 'Discovery 5 (2017–)', year_min: 2017, year_max: null },
  ],
  'landrover/defender': [{ label: 'Defender classic (–2016)', year_min: 1983, year_max: 2016 }, { label: 'Defender L663 (2020–)', year_min: 2020, year_max: null }],
};
export function generationsFor(categoryPath: string | null | undefined, model: string | null | undefined): Generation[] {
  const make = (categoryPath ?? '').split('/').filter(Boolean).pop() ?? ''; return PRESETS[`${norm(make)}/${norm(model ?? '')}`] ?? [];
}
