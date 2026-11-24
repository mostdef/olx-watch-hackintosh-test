// The attribute part of an item's scope, ready for scopeReason(): filters, the "also keep unknown" switch and the category's value lists (title fallback).
import { attributesCachedSync, cleanAttrFilters, type AttrFilters, type AttrValue } from '../olx/attributes.ts';
import { categoryNameSync } from '../olx/categories.ts';

export interface AttrScope { attrs: AttrFilters | null; attr_unknown_ok: number; attr_values?: Record<string, AttrValue[]>; make?: string }
export function scopeAttrCtx(item: { attr_filters?: string | null; attr_unknown_ok?: number | null; category_id?: number | null }): AttrScope {
  const attrs = cleanAttrFilters(item.attr_filters ?? null); if (!attrs) return { attrs: null, attr_unknown_ok: 0 };
  const values: Record<string, AttrValue[]> = {}; for (const a of attributesCachedSync(item.category_id)) if (a.key in attrs) values[a.key] = a.values;
  return { attrs, attr_unknown_ok: item.attr_unknown_ok ? 1 : 0, attr_values: values, make: categoryNameSync(item.category_id) };
}
