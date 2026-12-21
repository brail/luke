/**
 * Every catalog-backed field shows its item's label (#245), inactive items included, and a value no
 * item has as itself. A row keeps a deactivated item (#126): the picker lists it under its label,
 * marked, so the row shows what it holds and saves it unchanged; a new row gets no extra option.
 */

import { describe, expect, it } from 'vitest';

import { markedLabel } from '@luke/core';

import { catalogLabeler, offeredPhases, ordered, withHeldOption, type CatalogItem } from '../catalogOptions';
import { functionLabel, offeredFunctions } from '../companyFunction';

const item = (type: string, value: string, label: string, isActive = true): CatalogItem => ({ type, value, label, isActive });

const items = [
  item('productCategory', 'MULE', 'Mule'),
  item('productCategory', 'SANDALO', 'Sandalo', false),
  item('productCategory', 'BOOT', 'Stivale'),
  item('lineStatus', 'NEW', 'Nuovo'),
];
const catalog = catalogLabeler(items);

describe('catalogLabeler', () => {
  it('labels active and inactive items, and a value no item has as itself', () => {
    expect(catalog.label('productCategory', 'BOOT')).toBe('Stivale');
    expect(catalog.label('productCategory', 'SANDALO')).toBe('Sandalo');
    expect(catalog.label('productCategory', 'ZOCCOLO')).toBe('ZOCCOLO');
    // The same value under another type is another item.
    expect(catalog.label('lineStatus', 'BOOT')).toBe('BOOT');
  });

  it('offers active items to pickers and every item to filters, in catalog order', () => {
    expect(catalog.options('productCategory')?.map(i => i.value)).toEqual(['MULE', 'BOOT']);
    expect(catalog.all('productCategory').map(i => i.value)).toEqual(['MULE', 'SANDALO', 'BOOT']);
    expect(catalog.options('strategy')).toEqual([]);
  });

  it('has no options while loading, and labels by value', () => {
    const loading = catalogLabeler(undefined);
    expect(loading.options('productCategory')).toBeUndefined();
    expect(loading.all('productCategory')).toEqual([]);
    expect(loading.label('productCategory', 'BOOT')).toBe('BOOT');
  });

  it('orders the values present by catalog, then the values no item has, alphabetically', () => {
    expect(catalog.order('productCategory', ['ZOCCOLO', 'BOOT', 'SANDALO', 'ANFIBIO', 'BOOT'])).toEqual(['SANDALO', 'BOOT', 'ANFIBIO', 'ZOCCOLO']);
    expect(ordered(['WOMAN', 'MAN'], ['MAN', 'WOMAN'])).toEqual(['MAN', 'WOMAN']);
  });
});

describe('withHeldOption', () => {
  const active = catalog.options('productCategory');

  it('lists a held value no active item has under its label, marked as inactive', () => {
    expect(withHeldOption(catalog, 'productCategory', 'SANDALO')).toEqual([...active!, { value: 'SANDALO', label: 'Sandalo (non attiva)' }]);
    expect(withHeldOption(catalog, 'productCategory', 'ZOCCOLO').at(-1)).toEqual({ value: 'ZOCCOLO', label: 'ZOCCOLO (non attiva)' });
  });

  it('lists a held value unmarked while the catalog is still loading', () => {
    expect(withHeldOption(catalogLabeler(undefined), 'productCategory', 'BOOT')).toEqual([{ value: 'BOOT', label: 'BOOT' }]);
  });

  it('adds nothing for a held active value', () => {
    expect(withHeldOption(catalog, 'productCategory', 'MULE')).toBe(active);
  });

  it('adds nothing for a new row', () => {
    for (const held of ['', null, undefined]) expect(withHeldOption(catalog, 'productCategory', held)).toBe(active);
  });
});

/** Phases (#251): pickers add the record's retired phase, filters every retired phase the records hold. */
describe('offeredPhases', () => {
  const phase = (id: string, label: string, isActive = true) => ({ id, label, isActive });
  const all = [phase('a', 'Design'), phase('b', 'Prototipo'), phase('r1', 'Campionatura', false), phase('r2', 'Archivio', false)];
  const byId = new Map(all.map(p => [p.id, p]));
  const active = all.filter(p => p.isActive);

  it('offers the active phases in their order, then the held retired ones marked, by rank then label', () => {
    const rank = (id: string) => (id === 'r1' ? 0 : 1);
    expect(offeredPhases(active, byId, ['r2', 'r1', 'a'], rank)).toEqual([
      { id: 'a', label: 'Design' },
      { id: 'b', label: 'Prototipo' },
      { id: 'r1', label: 'Campionatura (non attiva)' },
      { id: 'r2', label: 'Archivio (non attiva)' },
    ]);
  });

  it('adds nothing for nothing held, and names an unknown held phase without showing its id', () => {
    expect(offeredPhases(active, byId, [])).toEqual([{ id: 'a', label: 'Design' }, { id: 'b', label: 'Prototipo' }]);
    expect(offeredPhases(active, byId, ['gone']).at(-1)).toEqual({ id: 'gone', label: 'Fase sconosciuta' });
  });

  it('adds nothing while the catalog is still loading, rather than calling a valid phase unknown', () => {
    expect(offeredPhases([], new Map(), ['a'])).toEqual([]);
  });

  it('marks a label only when the phase is retired', () => {
    expect(markedLabel('phase', { label: 'Design', isActive: true })).toBe('Design');
    expect(markedLabel('phase', { label: 'Archivio', isActive: false })).toBe('Archivio (non attiva)');
  });
});

/** Company functions keep their own contract (#237): several held ids, original objects, one marking point. */
describe('functions', () => {
  const fn = (id: string, name: string, isActive = true) => ({ id, name, isActive });
  const all = [fn('s', 'Sales'), fn('o1', 'Vecchia', false), fn('o2', 'Antica', false), fn('o3', 'Altra', false)];

  it('offers every active function and each inactive one a record holds, as the same objects', () => {
    expect(offeredFunctions(all, ['o1', 'o2'])).toEqual([all[0], all[1], all[2]]);
  });

  it('marks an inactive function once, with the same marker as phases and catalog items', () => {
    expect(functionLabel(all[1]!)).toBe('Vecchia (non attiva)');
    expect(functionLabel(all[0]!)).toBe('Sales');
  });
});
