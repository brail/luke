import { expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { TooltipProvider } from '../../../../../components/ui/tooltip';
import { CollectionGroupSection } from '../_components/CollectionGroupSection';

import type { ComponentProps } from 'react';

/**
 * A row on a retired phase (#251): its cell names the phase marked, and the `Fase` filter offers the
 * retired phase the rows hold, marked and last, so the row can still be found.
 */

vi.mock('../../../../../lib/trpc', () => {
  const answers: Record<string, unknown> = {
    'collectionCatalog.listAll': [],
    'phase.list': [
      { id: 'design', label: 'Design', color: 'teal', isActive: true },
      { id: 'proto', label: 'Prototipo', color: 'blue', isActive: true },
      { id: 'archive', label: 'Archivio', color: 'gray', isActive: false },
      { id: 'unused', label: 'Mai usata', color: 'gray', isActive: false },
    ],
    'phaseAlert.criticalityForLayout': [],
    // The season order, against the catalog's: the filter lists the active phases in it.
    'phaseAlert.seasonPhaseOrder': ['proto', 'design'],
  };
  const procedure = (path: string): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => {
        if (key === 'useQuery') return () => ({ data: answers[path], isPending: false, isError: false });
        if (key === 'useMutation') return () => ({ mutate: vi.fn(), isPending: false });
        return procedure(path ? `${path}.${String(key)}` : String(key));
      },
    });
  return { trpc: procedure('') };
});

const row = (id: string, line: string, phaseId: string) => ({
  id, line, productCategory: null, status: null, strategy: null,
  gender: 'MAN', article: null, designer: null, phaseId, pictureUrl: null, pricePositioning: null,
  skuForecast: 1, qtyForecast: 1, styleStatus: null, vendor: null, quotations: [],
});

type Props = ComponentProps<typeof CollectionGroupSection>;

const group = {
  id: 'group-1',
  name: 'Scarpe',
  collectionLayoutId: 'layout-1',
  skuBudget: null,
  rows: [row('row-1', 'Alpha', 'design'), row('row-2', 'Beta', 'archive')],
} as unknown as Props['group']; // Only the fields the table reads; the rest of the router output is irrelevant here.

const noop = () => {};

async function renderTable() {
  const screen = await render(
    <TooltipProvider>
      <CollectionGroupSection
        group={group} canUpdate hiddenColumns={[]} parameterSets={[]} criticalityFilter={[]} selectedRowIds={new Set()}
        onAddRow={noop} onEditRow={noop} onDeleteRow={noop} onDuplicateRow={noop} onRenameGroup={noop}
        onDeleteGroup={noop} onToggleRowSelection={noop} onSelectAllRows={noop}
      />
    </TooltipProvider>
  );
  await expect.element(screen.getByText('Alpha')).toBeInTheDocument();
  return screen;
}

const bodyRows = (container: HTMLElement) => [...container.querySelectorAll('tbody tr')].map(tr => tr.textContent ?? '');

test('the cell of a row on a retired phase names it marked', async () => {
  const screen = await renderTable();

  const [alpha, beta] = bodyRows(screen.container);
  expect(alpha).toContain('Design');
  expect(alpha).not.toContain('(non attiva)');
  expect(beta).toContain('Archivio (non attiva)');
});

test('the Fase filter offers the active phases in season order, then the retired one the rows hold, marked, and finds its row', async () => {
  const screen = await renderTable();
  const header = [...screen.container.querySelectorAll('th')].find(th => th.textContent?.startsWith('Fase'));
  // The filter icon button has no text: it is the header's last button, after the sort one.
  const filterButton = [...(header?.querySelectorAll('button') ?? [])].at(-1);
  if (!filterButton) throw new Error('no Fase filter button');

  filterButton.click();
  const options = screen.getByRole('option');
  await expect.element(options.first()).toBeVisible();
  const labels = options.elements().map(o => o.textContent);
  // Active phases in season order, then the retired one the rows hold; one no row holds is not offered.
  expect(labels.slice(-3)).toEqual(['Prototipo', 'Design', 'Archivio (non attiva)']);

  // In the test viewport the wide table keeps the option from ever reading as clickable to the
  // locator; a DOM click runs the same select handler.
  options.elements().find((o): o is HTMLElement => o instanceof HTMLElement && o.textContent === 'Archivio (non attiva)')?.click();

  await vi.waitFor(() => expect(bodyRows(screen.container)).toHaveLength(1));
  expect(bodyRows(screen.container)[0]).toContain('Beta');
});
