import { expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';

import { TooltipProvider } from '../../../../../components/ui/tooltip';
import { CollectionRowDrawer } from '../_components/CollectionRowDrawer';

import type { ComponentProps } from 'react';

/**
 * What the row editor derives from the phase, group and vendor in its form, saved or not: the phase
 * dialog reopens on the phase just picked, and proposes one only while phase and group are the saved
 * ones; a quotation is offered the parameter sets enabled for the picked vendor.
 */

const h = vi.hoisted(() => {
  const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  return { GROUP_A: id(1), GROUP_B: id(2), VENDOR: id(3), SET_A: id(4), SET_B: id(5) };
});

vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { accessToken: 't' }, status: 'authenticated' }) }));
vi.mock('../../../../../lib/trpc', () => {
  const answers: Record<string, unknown> = {
    'phase.list': [
      { id: 'design', label: 'Design', color: 'teal', isActive: true },
      { id: 'proto', label: 'Prototipo', color: 'blue', isActive: true },
      { id: 'prod', label: 'Produzione', color: 'gray', isActive: true },
    ],
    'collectionCatalog.listAll': [],
    'planningGroup.list': [
      { id: h.GROUP_A, name: 'Gruppo A', isDefault: false },
      { id: h.GROUP_B, name: 'Gruppo B', isDefault: false },
    ],
    'phaseAlert.criticalityForRow': { rowId: 'r1', state: 'active', phaseId: 'design', nextPhase: { phaseId: 'proto' }, band: { minDaysToDeadline: 0, maxDaysToDeadline: null, color: '#B91C1C', label: 'In ritardo', emphasis: 'outline' }, daysToDeadline: 1, reached: true, deadlineDay: null, eventTitle: null },
    'vendors.list': { items: [{ id: h.VENDOR, name: 'Conceria', nickname: null, enabledParameterSets: [{ id: h.SET_B }] }], nextCursor: null, hasMore: false },
  };
  const procedure = (path: string): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => {
        if (key === 'useQuery') return () => ({ data: answers[path], isPending: false, isLoading: false, isError: false, isFetching: false });
        if (key === 'useMutation') return () => ({ mutate: vi.fn(), isPending: false });
        if (key === 'useUtils') return () => procedure('utils');
        return procedure(path ? `${path}.${String(key)}` : String(key));
      },
    });
  return { trpc: procedure('') };
});

type DrawerProps = ComponentProps<typeof CollectionRowDrawer>;

// The fields the drawer reads; the rest of the router output is irrelevant here.
const row = {
  id: 'r1', groupId: 'g1', planningGroupId: h.GROUP_A, gender: 'MAN', vendorId: null, vendor: null, line: 'Alpha', article: null,
  status: 'NEW', skuForecast: 10, qtyForecast: 100, productCategory: 'BOOT', strategy: null, styleStatus: null,
  pricePositioning: null, phaseId: 'design', designer: null, pictureKey: null, pictureUrl: null, styleNotes: null,
  materialNotes: null, colorNotes: null, toolingNotes: null, toolingQuotation: null, completedAt: null,
  quotations: [{ id: 'q1', rowId: 'r1', order: 0, pricingParameterSetId: null, retailPrice: null, supplierQuotation: null, notes: null, sku: null }],
} as unknown as NonNullable<DrawerProps['row']>;
const parameterSet = (id: string, name: string) => ({ id, name, purchaseCurrency: 'USD', sellingCurrency: 'EUR' });
const parameterSets = [parameterSet(h.SET_A, 'Pelle'), parameterSet(h.SET_B, 'Tessuto')] as unknown as DrawerProps['parameterSets'];

const renderDrawer = () => render(
  <TooltipProvider>
    <CollectionRowDrawer
      open mode="edit" row={row} groups={[{ id: 'g1', name: 'Scarpe' }] as unknown as DrawerProps['groups']}
      parameterSets={parameterSets} availableGenders={['MAN']} brandId="brand-1" seasonId="season-1"
      onNavigate={vi.fn()} onSubmit={vi.fn()} onOpenChange={vi.fn()} onCompletionChanged={vi.fn()}
    />
  </TooltipProvider>
);

test('the phase dialog proposes the next phase, then reopens on the one picked', async () => {
  const screen = await renderDrawer();
  const phase = screen.getByRole('combobox', { name: 'Nuova fase' });

  await screen.getByRole('button', { name: 'Cambia fase' }).click();
  await expect.element(phase).toHaveTextContent('Prototipo');
  await phase.click();
  await screen.getByRole('option', { name: 'Produzione' }).click();
  await screen.getByRole('button', { name: 'Conferma cambio fase' }).click();

  await screen.getByRole('button', { name: 'Cambia fase' }).click();
  await expect.element(phase).toHaveTextContent('Produzione');
});

test('with another planning group picked, the phase dialog stays on the row\'s phase', async () => {
  const screen = await renderDrawer();
  await screen.getByRole('button', { name: 'Cambia gruppo' }).click();
  await screen.getByRole('dialog', { name: 'Cambia gruppo di pianificazione' }).getByRole('combobox').click();
  await screen.getByRole('option', { name: 'Gruppo B' }).click();
  await screen.getByRole('button', { name: 'Assegna' }).click();

  await screen.getByRole('button', { name: 'Cambia fase' }).click();
  await expect.element(screen.getByRole('combobox', { name: 'Nuova fase' })).toHaveTextContent('Design');
});

test('a quotation is offered the parameter sets of the picked vendor', async () => {
  const screen = await renderDrawer();
  const sets = async () => {
    await screen.getByRole('row').getByRole('combobox').click();
    await expect.element(screen.getByRole('option', { name: /Tessuto/ })).toBeVisible();
    const names = screen.getByRole('option').elements().map(o => o.textContent);
    await userEvent.keyboard('{Escape}');
    return names;
  };
  expect(await sets()).toEqual(['— Nessuno —', 'Pelle (USD/EUR)', 'Tessuto (USD/EUR)']);

  await screen.getByRole('combobox', { name: 'Fornitore' }).click();
  await screen.getByRole('option', { name: 'Conceria' }).click();
  expect(await sets()).toEqual(['— Nessuno —', 'Tessuto (USD/EUR)']);
});

test('a click on the label of the vendor opens its list', async () => {
  const screen = await renderDrawer();
  await screen.getByText('Fornitore', { exact: true }).click();
  await expect.element(screen.getByPlaceholder('Cerca fornitore…')).toHaveFocus();
});
