import { afterEach, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { TooltipProvider } from '../../../../../../components/ui/tooltip';
import { RowCompletionToggle } from '../RowCompletionToggle';

/**
 * A completed row whose phase was retired is reopened onto an active phase, chosen in the dialog
 * (#251): the row cannot stand open on a retired phase. Any other reopening asks for no phase.
 */

const h = vi.hoisted(() => ({
  // UUIDs: the form validates the chosen phase against the endpoint's own schema.
  phases: [
    { id: '00000000-0000-4000-8000-000000000001', label: 'Design', isActive: true },
    { id: '00000000-0000-4000-8000-000000000002', label: 'Prototipo', isActive: true },
    { id: '00000000-0000-4000-8000-000000000003', label: 'Ritirata', isActive: false },
  ],
  mutate: vi.fn(),
  phaseListInput: vi.fn(),
}));
const [DESIGN, PROTO, RETIRED] = h.phases.map(p => p.id);

vi.mock('../../../../../../lib/trpc', () => ({
  trpc: {
    phase: { list: { useQuery: (input: unknown) => { h.phaseListInput(input); return { data: h.phases }; } } },
    useUtils: () => ({ phase: { list: { invalidate: async () => undefined } } }),
    phaseAlert: { completionPreview: { useQuery: () => ({ data: undefined }) } },
    collectionLayout: { rows: { setCompleted: { useMutation: () => ({ mutate: h.mutate, isPending: false }) } } },
  },
}));

afterEach(() => {
  h.mutate.mockReset();
});

async function openReopenDialog(phaseId: string) {
  const screen = await render(
    <TooltipProvider delayDuration={0}>
      <RowCompletionToggle rowId="r1" isCompleted phaseId={phaseId} canUpdate onChanged={() => undefined} />
    </TooltipProvider>
  );
  await screen.getByRole('button', { name: 'Riapri' }).click();
  await screen.getByRole('textbox', { name: 'Motivazione *' }).fill('riapertura di prova');
  return screen;
}

test('on a retired phase: only the active phases are offered, and one must be chosen', async () => {
  const screen = await openReopenDialog(RETIRED);
  const select = screen.getByRole('combobox', { name: 'Fase *' });

  await screen.getByRole('button', { name: 'Riapri riga' }).click();
  await expect.element(select).toHaveAttribute('aria-invalid', 'true');
  expect(h.mutate).not.toHaveBeenCalled();

  await select.click();
  await expect.element(screen.getByRole('option', { name: 'Ritirata' })).not.toBeInTheDocument();
  await screen.getByRole('option', { name: 'Prototipo' }).click();
  await screen.getByRole('button', { name: 'Riapri riga' }).click();

  await vi.waitFor(() => expect(h.mutate).toHaveBeenCalledWith(expect.objectContaining({ rowId: 'r1', completed: false, phaseId: PROTO })));
  // Only a catalog with the retired phases tells the row's phase was retired.
  expect(h.phaseListInput).toHaveBeenCalledWith({ includeInactive: true });
});

test('on an active phase: no phase is asked, and none is sent', async () => {
  const screen = await openReopenDialog(DESIGN);

  await expect.element(screen.getByRole('combobox', { name: 'Fase *' })).not.toBeInTheDocument();
  await screen.getByRole('button', { name: 'Riapri riga' }).click();

  await vi.waitFor(() => expect(h.mutate).toHaveBeenCalledWith(expect.objectContaining({ completed: false, phaseId: undefined })));
});
