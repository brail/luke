/** A value a table column sorts by; `null` and `''` are the row having none. */
export type SortValue = number | string | null;

/**
 * Ascending order of two column values: empty values first, numbers by value, text in Italian
 * order. Comparing an empty value as '' against numbers mixed numeric and text comparison, so rows
 * with no value landed in an order that changed between sorts (#111).
 */
export function compareSortValues(a: SortValue, b: SortValue): number {
  const aEmpty = a === null || a === '';
  const bEmpty = b === null || b === '';
  if (aEmpty || bEmpty) return Number(bEmpty) - Number(aEmpty);
  return typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), 'it');
}
