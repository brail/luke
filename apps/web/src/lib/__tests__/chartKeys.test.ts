import { describe, expect, it } from 'vitest';

import { chartSeriesKeys } from '../chartKeys';

/**
 * A chart series key becomes a CSS variable (`--color-<key>`), so it must be an identifier; a slug
 * of the value merged "PREMIUM+" and "PREMIUM-" into one series (#111).
 */
describe('chartSeriesKeys', () => {
  it('gives each value its own identifier key, in order', () => {
    const keys = chartSeriesKeys(['PREMIUM+', 'PREMIUM-', 'Entry level']);

    expect([...keys.entries()]).toEqual([
      ['PREMIUM+', 'series_0'],
      ['PREMIUM-', 'series_1'],
      ['Entry level', 'series_2'],
    ]);
  });

  it('keeps one key for a repeated value', () => {
    expect([...chartSeriesKeys(['A', 'A', 'B']).values()]).toEqual(['series_0', 'series_1']);
  });
});
