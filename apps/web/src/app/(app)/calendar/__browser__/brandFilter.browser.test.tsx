import { expect, test } from 'vitest';

import { assignBrandColors, keepOffered } from '../utils';

/**
 * A season's brand filter offers retired brands with records in it (#252). The chosen brands keep
 * only what it offers, and colours go to the active brands alone, so they do not move between seasons.
 */

test('a choice keeps only the brands the season offers, and stays whole while the filter loads', () => {
  expect(keepOffered(['a', 'b', 'c'], [{ id: 'a' }, { id: 'c' }])).toEqual(['a', 'c']);
  expect(keepOffered(['a', 'b'], undefined)).toEqual(['a', 'b']);
});

test('a retired brand in the list does not shift the active brands\' colours', () => {
  const active = [{ id: 'a', isActive: true }, { id: 'c', isActive: true }];
  const withRetired = [active[0], { id: 'b', isActive: false }, active[1]];

  expect(assignBrandColors(withRetired)).toEqual(assignBrandColors(active));
  expect(assignBrandColors(withRetired)).not.toHaveProperty('b');
});
