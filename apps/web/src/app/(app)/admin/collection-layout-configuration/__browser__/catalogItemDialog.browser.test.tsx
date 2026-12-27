import { expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { TooltipProvider } from '../../../../../components/ui/tooltip';
import CollectionCatalogPage from '../page';

/** The ISO categories of a revision type: the dialog ticks the stored ones and follows the user. */

const h = vi.hoisted(() => ({ update: vi.fn() }));

vi.mock('../../../../../hooks/usePermission', () => ({ usePermission: () => ({ can: () => true }) }));
vi.mock('../../../../../lib/trpc', () => {
  const items = {
    data: [{ id: 'i1', type: 'revisionType', value: 'REV', label: 'Revisione', code: null, order: 0, isActive: true, iso9001Categories: ['RIESAME'] }],
    isLoading: false,
  };
  const idle = { useMutation: () => ({ mutate: vi.fn(), isPending: false }) };
  return {
    trpc: {
      useUtils: () => ({}),
      collectionCatalog: {
        listAll: { useQuery: () => items },
        create: idle,
        update: { useMutation: () => ({ mutate: h.update, isPending: false }) },
        remove: idle,
        restore: idle,
      },
    },
  };
});

test('editing a revision type ticks its categories, follows the ticks, and saves them', async () => {
  const screen = await render(<TooltipProvider><CollectionCatalogPage /></TooltipProvider>);
  await screen.getByRole('tab', { name: 'Tipo revisione' }).click();
  // The row's edit and disable buttons carry an icon only.
  await screen.getByRole('row', { name: /REV/ }).getByRole('button').first().click();

  const stored = screen.getByRole('checkbox', { name: 'RIESAME' });
  const other = screen.getByRole('checkbox', { name: 'VERIFICA' });
  await expect.element(stored).toBeChecked();
  await expect.element(other).not.toBeChecked();

  await other.click();
  await stored.click();
  await expect.element(other).toBeChecked();
  await expect.element(stored).not.toBeChecked();

  await screen.getByRole('button', { name: 'Salva' }).click();
  await vi.waitFor(() => expect(h.update).toHaveBeenCalledWith({
    id: 'i1', data: { value: 'REV', label: 'Revisione', iso9001Categories: ['VERIFICA'] },
  }));
});
