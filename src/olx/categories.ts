// OLX category tree. Source of truth is OLX's own data embedded in every listing page (`state.categories.list`);
// we fetch it once, cache it on disk for a week and fall back to a bundled snapshot if OLX can't be reached.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { DATA_DIR } from '../db.ts';
import { extractState } from './parse.ts';
import type { OlxClient } from './client.ts';

export interface Category { id: number; name: string; parentId: number; path: string; count: number }
export interface CategoryTree { source: 'olx' | 'cache' | 'bundled'; fetched_at: string | null; list: Category[] }

const require = createRequire(import.meta.url);
const CACHE_FILE = `${DATA_DIR}/categories.json`;
const TTL_MS = 7 * 864e5;

export const fromRows = (rows: any[][]): Category[] => rows.map((r) => ({ id: r[0], name: r[1], parentId: r[2], path: r[3], count: r[4] ?? 0 }));
export const bundled = (): Category[] => fromRows(require('./categories.fallback.json'));

export function fromState(state: any): Category[] | null {
  const l = state?.categories?.list, counts = state?.categories?.counts ?? {};
  if (!l || typeof l !== 'object') return null;
  const out = Object.values<any>(l).map((c) => ({ id: c.id, name: c.name, parentId: c.parentId, path: c.path, count: counts[c.id] ?? 0 }));
  return out.length > 100 ? out.sort((a, b) => a.id - b.id) : null;
}

let memo: CategoryTree | null = null;

/** Tree for the UI: cached file (fresh) > fetch from OLX > stale cache > bundled snapshot. */
export async function loadCategories(client?: OlxClient, force = false): Promise<CategoryTree> {
  if (memo && !force && Date.now() - Date.parse(memo.fetched_at ?? '0') < TTL_MS) return memo;
  let cached: CategoryTree | null = null;
  if (existsSync(CACHE_FILE)) {
    try {
      cached = { ...JSON.parse(readFileSync(CACHE_FILE, 'utf8')), source: 'cache' };
      if (!force && Date.now() - statSync(CACHE_FILE).mtimeMs < TTL_MS) return (memo = cached!);
    } catch { cached = null; }
  }
  if (client) {
    try {
      const { html } = await client.getHtml('https://www.olx.pl/oferty/');
      const list = fromState(extractState(html));
      if (list) {
        const tree: CategoryTree = { source: 'olx', fetched_at: new Date().toISOString(), list };
        mkdirSync(DATA_DIR, { recursive: true });
        writeFileSync(CACHE_FILE, JSON.stringify(tree));
        return (memo = tree);
      }
    } catch { /* fall through to stale cache / bundled */ }
  }
  return (memo = cached ?? { source: 'bundled', fetched_at: null, list: bundled() });
}

export class CategoryIndex {
  byId = new Map<number, Category>();
  byPath = new Map<string, Category>();
  constructor(public list: Category[]) {
    for (const c of list) { this.byId.set(c.id, c); this.byPath.set(c.path, c); }
  }
  breadcrumb(id: number | null | undefined): Category[] {
    const out: Category[] = [];
    let c = id ? this.byId.get(id) : undefined;
    while (c) { out.unshift(c); c = c.parentId ? this.byId.get(c.parentId) : undefined; }
    return out;
  }
  /** Longest known category path that is a prefix of the given path segments. */
  matchPrefix(segments: string[]): { category: Category | null; rest: string[] } {
    for (let n = segments.length; n > 0; n--) {
      const c = this.byPath.get(segments.slice(0, n).join('/'));
      if (c) return { category: c, rest: segments.slice(n) };
    }
    return { category: null, rest: segments };
  }
}

/** Category name for an id without any network: memory, cache file or the bundled snapshot ("Land Rover" for 1219). */
export function categoryNameSync(id: number | null | undefined): string {
  if (!id) return '';
  try { const l = memo?.list ?? (existsSync(CACHE_FILE) ? (JSON.parse(readFileSync(CACHE_FILE, 'utf8')) as CategoryTree).list : bundled()); return l.find((c) => c.id === id)?.name ?? bundled().find((c) => c.id === id)?.name ?? ''; } catch { return ''; }
}
