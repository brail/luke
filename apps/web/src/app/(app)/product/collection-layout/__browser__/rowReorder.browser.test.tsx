import { StrictMode } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { TooltipProvider } from '../../../../../components/ui/tooltip';
import { CollectionGroupSection } from '../_components/CollectionGroupSection';

import type { ComponentProps } from 'react';

/**
 * Dragging a row sends one reorder request (#307), under StrictMode too, where React runs a state
 * updater twice: the request is sent next to the state update, never from inside it. A refused
 * reorder puts the rows back in the order they had before the drag, and a drop while a reorder is in
 * flight is ignored: only the latest request's error handling would run. The order dragged stays when
 * the same rows are read again, and gives way to the stored one when a row is added or removed.
 */

const reorder = vi.hoisted(() => ({ mutate: vi.fn(), isPending: false }));

vi.mock('../../../../../lib/trpc', () => {
  const answers: Record<string, unknown> = {
    'collectionCatalog.listAll': [],
    'phase.list': [],
    'phaseAlert.criticalityForLayout': [],
    'phaseAlert.seasonPhaseOrder': [],
  };
  const procedure = (path: string): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => {
        if (key === 'useQuery') return () => ({ data: answers[path], isPending: false, isError: false });
        if (key === 'useMutation') {
          return () => (path === 'collectionLayout.rows.reorder' ? reorder : { mutate: vi.fn(), isPending: false });
        }
        if (key === 'useUtils') return () => ({ collectionLayout: { get: { invalidate: vi.fn() } } });
        return procedure(path ? `${path}.${String(key)}` : String(key));
      },
    });
  return { trpc: procedure('') };
});

const row = (id: string, line: string) => ({
  id, line, productCategory: null, status: null, strategy: null,
  gender: 'MAN', article: null, designer: null, phaseId: null, pictureUrl: null, pricePositioning: null,
  skuForecast: 1, qtyForecast: 1, styleStatus: null, vendor: null, quotations: [],
});

type Props = ComponentProps<typeof CollectionGroupSection>;

const group = {
  id: 'group-1',
  name: 'Scarpe',
  collectionLayoutId: 'layout-1',
  skuBudget: null,
  rows: [row('row-1', 'Alpha'), row('row-2', 'Beta')],
} as unknown as Props['group']; // Only the fields the table reads; the rest of the router output is irrelevant here.

const noop = () => {};

beforeEach(() => {
  reorder.mutate.mockReset();
  reorder.isPending = false;
});

const table = (value: Props['group'] = group) => (
  <StrictMode>
    <TooltipProvider>
      <CollectionGroupSection
        group={value} canUpdate hiddenColumns={[]} parameterSets={[]} criticalityFilter={[]} selectedRowIds={new Set()}
        onAddRow={noop} onEditRow={noop} onDeleteRow={noop} onDuplicateRow={noop} onRenameGroup={noop}
        onDeleteGroup={noop} onToggleRowSelection={noop} onSelectAllRows={noop}
      />
    </TooltipProvider>
  </StrictMode>
);

async function renderTable() {
  const screen = await render(table());
  await expect.element(screen.getByText('Alpha')).toBeInTheDocument();
  return screen;
}

/** The sortable rows' lines, in display order (not the drag overlay's copy, nor the add-row line). */
const lines = (container: HTMLElement) =>
  [...container.querySelectorAll('tbody tr[aria-roledescription="sortable"]')]
    .flatMap(tr => ['Alpha', 'Beta', 'Gamma'].filter(line => tr.textContent?.includes(line)));

const fire = (target: EventTarget, type: string, x: number, y: number) =>
  target.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: y, pointerId: 1, isPrimary: true, button: 0 }));

/** Drags the first row's handle below the second row, past the sensor's 5 px activation distance. */
async function dragFirstBelowSecond(container: HTMLElement) {
  const [first, second] = [...container.querySelectorAll<HTMLElement>('tbody tr')];
  const handle = first!.querySelector<HTMLElement>('.cursor-grab')!;
  const from = handle.getBoundingClientRect();
  const to = second!.getBoundingClientRect();
  const x = from.left + from.width / 2;
  fire(handle, 'pointerdown', x, from.top + from.height / 2);
  fire(document, 'pointermove', x, from.top + from.height / 2 + 10);
  // The drag has started once the dragged row fades (no fixed wait for the sensor).
  await vi.waitFor(() => expect(first!.style.opacity).toBe('0.4'));
  fire(document, 'pointermove', x, to.bottom - 2);
  // The drop target is read from the state the move commits.
  await new Promise(resolve => setTimeout(resolve, 50));
  fire(document, 'pointerup', x, to.bottom - 2);
}

test('one drag sends one reorder request, with the new order', async () => {
  const screen = await renderTable();

  await dragFirstBelowSecond(screen.container);

  await vi.waitFor(() => expect(reorder.mutate).toHaveBeenCalled());
  // StrictMode replays an updater within the same update: a second call would already be here.
  expect(reorder.mutate).toHaveBeenCalledTimes(1);
  expect(reorder.mutate.mock.calls[0]![0]).toEqual({ groupId: 'group-1', orderedIds: ['row-2', 'row-1'] });
  expect(lines(screen.container)).toEqual(['Beta', 'Alpha']);
});

test('a refused reorder puts the rows back in their order before the drag', async () => {
  reorder.mutate.mockImplementation((_input: unknown, opts: { onError: (err: unknown) => void }) => {
    opts.onError(new Error('refused'));
  });
  const screen = await renderTable();

  await dragFirstBelowSecond(screen.container);

  await vi.waitFor(() => expect(reorder.mutate).toHaveBeenCalled());
  await vi.waitFor(() => expect(lines(screen.container)).toEqual(['Alpha', 'Beta']));
});

test('a drop while a reorder is in flight is ignored', async () => {
  reorder.mutate.mockImplementation(() => {
    reorder.isPending = true;
  });
  const screen = await renderTable();

  await dragFirstBelowSecond(screen.container);
  await vi.waitFor(() => expect(lines(screen.container)).toEqual(['Beta', 'Alpha']));
  await dragFirstBelowSecond(screen.container);

  // The second drop changed nothing and sent nothing.
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(reorder.mutate).toHaveBeenCalledTimes(1);
  expect(lines(screen.container)).toEqual(['Beta', 'Alpha']);
});

test('the dragged order stays when the same rows are read again, and yields when one is added', async () => {
  const screen = await renderTable();
  await dragFirstBelowSecond(screen.container);
  await vi.waitFor(() => expect(lines(screen.container)).toEqual(['Beta', 'Alpha']));

  await screen.rerender(table({ ...group, rows: [...group.rows] }));
  expect(lines(screen.container)).toEqual(['Beta', 'Alpha']);

  const gamma = row('row-3', 'Gamma') as unknown as Props['group']['rows'][number]; // as the fixture above
  await screen.rerender(table({ ...group, rows: [...group.rows, gamma] }));
  await vi.waitFor(() => expect(lines(screen.container)).toEqual(['Alpha', 'Beta', 'Gamma']));
});
