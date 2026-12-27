import { beforeEach, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import PricingPage from '../page';

/**
 * Which variant the pricing page works on: the one the user picked, also when they come back to its
 * brand and season; else the one shown first, which is the default. A variant just created is picked
 * once the list has it, and another one becoming the default does not move the user.
 */

interface ParameterSet { id: string; name: string; isDefault: boolean }

const h = vi.hoisted(() => ({
  brand: { id: 'b1', name: 'ACME' },
  /** The variants of each brand, one array per answer as the query keeps it. */
  sets: {} as Record<string, unknown[]>,
  onSuccess: {} as Record<string, (data: object, input?: object) => void>,
}));

vi.mock('../../../../../contexts/AppContextProvider', () => ({
  useAppContext: () => ({ brand: h.brand, season: { id: 's1', code: 'FW27', year: 2027 }, isLoading: false }),
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../../../../../lib/trpc', () => {
  const mutation = (name: string) => ({
    useMutation: (options: { onSuccess: (data: object, input?: object) => void }) => {
      h.onSuccess[name] = options.onSuccess;
      return { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false };
    },
  });
  return {
    trpc: {
      useUtils: () => ({ pricing: { parameterSets: { list: { invalidate: vi.fn() } } } }),
      pricing: {
        parameterSets: {
          list: { useQuery: (input: { brandId: string }) => ({ data: h.sets[input.brandId], isLoading: false, error: null }) },
          create: mutation('create'), update: mutation('update'), remove: mutation('remove'), setDefault: mutation('setDefault'),
        },
      },
    },
  };
});
vi.mock('../_components/PricingGrid', () => ({ PricingGrid: () => null }));
vi.mock('../_components/PricingCalculator', () => ({
  PricingCalculator: ({ parameterSet }: { parameterSet: ParameterSet | null }) => <output>{parameterSet?.name}</output>,
}));
vi.mock('../_components/ParameterSetPanel', () => ({
  ParameterSetPanel: ({ sets, selectedSetId, onSelectSet }: { sets: ParameterSet[]; selectedSetId: string | null; onSelectSet: (id: string) => void }) => (
    <>
      {sets.map(set => (
        <button key={set.id} type="button" aria-pressed={set.id === selectedSetId} onClick={() => onSelectSet(set.id)}>{set.name}</button>
      ))}
    </>
  ),
}));

const variant = (id: string, isDefault = false): ParameterSet => ({ id, name: `Variante ${id}`, isDefault });

beforeEach(() => {
  h.brand = { id: 'b1', name: 'ACME' };
  h.sets = { b1: [variant('1'), variant('2', true), variant('3')], b2: [variant('9')] };
});

type Screen = Awaited<ReturnType<typeof render>>;

/** The calculator and the panel agree on the variant. */
async function expectSelected(screen: Screen, name: string) {
  await expect.element(screen.getByRole('status')).toHaveTextContent(name);
  await expect.element(screen.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'true');
}

test('it opens on the default, and keeps the picked one when the list is read again', async () => {
  const screen = await render(<PricingPage />);
  await expectSelected(screen, 'Variante 2');

  await screen.getByRole('button', { name: 'Variante 3' }).click();
  h.sets = { ...h.sets, b1: [variant('1'), variant('2', true), variant('3')] };
  await screen.rerender(<PricingPage />);
  await expectSelected(screen, 'Variante 3');
});

test('another brand opens on its own variant; coming back finds the picked one', async () => {
  const screen = await render(<PricingPage />);
  await screen.getByRole('button', { name: 'Variante 3' }).click();

  h.brand = { id: 'b2', name: 'Beta' };
  await screen.rerender(<PricingPage />);
  await expectSelected(screen, 'Variante 9');

  h.brand = { id: 'b1', name: 'ACME' };
  await screen.rerender(<PricingPage />);
  await expectSelected(screen, 'Variante 3');
});

test('a variant just created is selected once the list has it', async () => {
  const screen = await render(<PricingPage />);
  h.onSuccess.create?.(variant('4'));
  h.sets = { ...h.sets, b1: [...(h.sets.b1 ?? []), variant('4')] };
  await screen.rerender(<PricingPage />);

  await expectSelected(screen, 'Variante 4');
});

// By this user or by another one: the list read again is all the page sees of it.
test('another default in the list does not move the user to it, on any brand', async () => {
  const screen = await render(<PricingPage />);
  await expectSelected(screen, 'Variante 2');

  h.sets = { ...h.sets, b1: [variant('1', true), variant('2'), variant('3')] };
  await screen.rerender(<PricingPage />);

  await expectSelected(screen, 'Variante 2');

  h.brand = { id: 'b2', name: 'Beta' };
  await screen.rerender(<PricingPage />);
  await expectSelected(screen, 'Variante 9');
  h.sets = { ...h.sets, b2: [variant('9'), variant('8', true)] };
  await screen.rerender(<PricingPage />);
  await expectSelected(screen, 'Variante 9');
});

test('deleting the variant shown moves to the default of those left', async () => {
  const screen = await render(<PricingPage />);
  await screen.getByRole('button', { name: 'Variante 3' }).click();

  h.onSuccess.remove?.({ id: '3' }, { id: '3' });
  h.sets = { ...h.sets, b1: [variant('1'), variant('2', true)] };
  await screen.rerender(<PricingPage />);

  await expectSelected(screen, 'Variante 2');
});
