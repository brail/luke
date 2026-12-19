import { describe, expect, it } from 'vitest';

import { compareSortValues } from '../sortValues';

/**
 * A table column sorts numbers as numbers and text in Italian order. A row with no value used to
 * compare as '' against numbers, so rows without a forecast landed in an order that changed between
 * sorts (#111).
 */
describe('compareSortValues', () => {
  it('puts empty values first, whatever the column type, in a consistent order', () => {
    const values = [5, null, 2, null, 10];
    expect([...values].sort(compareSortValues)).toEqual([null, null, 2, 5, 10]);
    expect([...values].reverse().sort(compareSortValues)).toEqual([null, null, 2, 5, 10]);
    expect(['b', '', 'a', null].sort(compareSortValues)).toEqual(['', null, 'a', 'b']);
  });

  it('compares numbers by value and text in Italian order', () => {
    expect([10, 9, 100].sort(compareSortValues)).toEqual([9, 10, 100]);
    expect(['perla', 'Àmbra', 'oro'].sort(compareSortValues)).toEqual(['Àmbra', 'oro', 'perla']);
  });
});
