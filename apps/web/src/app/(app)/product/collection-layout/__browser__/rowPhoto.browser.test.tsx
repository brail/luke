import { expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { TooltipProvider } from '../../../../../components/ui/tooltip';
import { CollectionLayoutTable } from '../_components/CollectionLayoutTable';
import { PictureSidePanel } from '../_components/CollectionRowSections';

import type { ComponentProps } from 'react';

/**
 * A row shows its photo, and the empty-photo icon in its place when the picture cannot be loaded, in
 * the table and in the row editor; another picture is then tried afresh.
 */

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

const BROKEN = 'data:image/gif;base64,broken';

const layout = (betaPicture: string) => ({
  id: 'layout-1',
  hiddenColumns: [],
  groups: [{
    id: 'g1', name: 'Scarpe', collectionLayoutId: 'layout-1', skuBudget: null,
    rows: [row('a', 'Alpha', PIXEL), row('b', 'Beta', betaPicture)],
  }],
}) as unknown as Props['layout']; // Only the fields the table reads; the rest of the router output is irrelevant here.

const noop = () => {};

const table = (betaPicture: string) => (
  <TooltipProvider>
    <CollectionLayoutTable
      layout={layout(betaPicture)} canUpdate parameterSets={[]} onAddGroup={noop} onAddRow={noop} onEditRow={noop}
      onDuplicateRow={noop} onDeleteRow={noop} onRenameGroup={noop} onDeleteGroup={noop} onUpdateSettings={noop}
    />
  </TooltipProvider>
);

test('a photo that cannot be loaded leaves its place to the icon; the others stay, and its next one shows', async () => {
  const screen = await render(table(BROKEN));
  await expect.element(screen.getByText('Beta')).toBeVisible();

  await expect.element(screen.getByRole('img', { name: 'Beta' })).not.toBeInTheDocument();
  const beta = [...screen.container.querySelectorAll('tbody tr')].find(tr => tr.textContent?.includes('Beta'));
  expect(beta?.querySelector('svg.lucide-image')).not.toBeNull();
  await expect.element(screen.getByRole('img', { name: 'Alpha' })).toHaveAttribute('src', PIXEL);

  await screen.rerender(table(PIXEL));
  await expect.element(screen.getByRole('img', { name: 'Beta' })).toHaveAttribute('src', PIXEL);
});

test('the row editor tries the next picture after one that could not be loaded', async () => {
  const panel = (pictureUrl: string) => <PictureSidePanel canUpdate pictureUrl={pictureUrl} onRemovePicture={noop} onUploadPicture={noop} />;
  const screen = await render(panel(BROKEN));
  const photo = screen.getByRole('img', { name: 'Foto riga' });
  await expect.element(photo).not.toBeInTheDocument();

  await screen.rerender(panel(PIXEL));
  await expect.element(photo).toHaveAttribute('src', PIXEL);
});
