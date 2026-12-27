import { expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { TooltipProvider } from '../../../../../components/ui/tooltip';
import { CollectionLayoutTable } from '../_components/CollectionLayoutTable';

import type { ComponentProps } from 'react';

/** A row shows its photo, and the empty-photo icon in its place when the picture cannot be loaded. */

vi.mock('../../../../../lib/trpc', () => {
  const answers: Record<string, unknown> = {
    'phaseAlert.criticalityForLayout': [],
    'phase.list': [],
    'collectionCatalog.listAll': [],
  };
  const procedure = (path: string): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => {
        if (key === 'useQuery') return () => ({ data: answers[path], isPending: false, isError: false });
        if (key === 'useMutation') return () => ({ mutate: vi.fn(), isPending: false });
        if (key === 'useUtils') return () => procedure('utils');
        return procedure(path ? `${path}.${String(key)}` : String(key));
      },
    });
  return { trpc: procedure('') };
});

const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';

const row = (id: string, line: string, pictureUrl: string) => ({
  id, line, productCategory: 'BOOT', status: 'NEW', strategy: null, gender: 'MAN', article: null, designer: null,
  phaseId: null, pictureUrl, pricePositioning: null, skuForecast: 1, qtyForecast: 1, styleStatus: null, vendor: null, quotations: [],
});

type Props = ComponentProps<typeof CollectionLayoutTable>;

const layout = {
  id: 'layout-1',
  hiddenColumns: [],
  groups: [{
    id: 'g1', name: 'Scarpe', collectionLayoutId: 'layout-1', skuBudget: null,
    rows: [row('a', 'Alpha', PIXEL), row('b', 'Beta', 'data:image/gif;base64,broken')],
  }],
} as unknown as Props['layout']; // Only the fields the table reads; the rest of the router output is irrelevant here.

const noop = () => {};

test('a photo that cannot be loaded leaves its place to the icon; the others stay', async () => {
  const screen = await render(
    <TooltipProvider>
      <CollectionLayoutTable
        layout={layout} canUpdate parameterSets={[]} onAddGroup={noop} onAddRow={noop} onEditRow={noop}
        onDuplicateRow={noop} onDeleteRow={noop} onRenameGroup={noop} onDeleteGroup={noop} onUpdateSettings={noop}
      />
    </TooltipProvider>
  );
  await expect.element(screen.getByText('Beta')).toBeVisible();

  await expect.element(screen.getByRole('img', { name: 'Beta' })).not.toBeInTheDocument();
  const beta = [...screen.container.querySelectorAll('tbody tr')].find(tr => tr.textContent?.includes('Beta'));
  expect(beta?.querySelector('svg.lucide-image')).not.toBeNull();
  await expect.element(screen.getByRole('img', { name: 'Alpha' })).toHaveAttribute('src', PIXEL);
});
