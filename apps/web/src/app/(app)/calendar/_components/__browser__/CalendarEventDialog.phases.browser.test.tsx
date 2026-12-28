import { expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';

import { TooltipProvider } from '../../../../../components/ui/tooltip';
import { CalendarEventDialog } from '../CalendarEventDialog';

/**
 * An event saved on a phase later retired (#251): the edit form keeps the phase shown, marked,
 * instead of a blank picker, and the read-only view of a cancelled one still names it, marked.
 */

const h = vi.hoisted(() => ({
  idleMutation: () => ({ mutate: () => undefined, isPending: false }),
  emptyList: { data: [], isLoading: false, isError: false },
  planningGroups: {
    data: [
      { id: 'g1', name: 'Gruppo A', isDefault: false },
      { id: 'g2', name: 'Gruppo B', isDefault: false },
    ],
    isLoading: false,
    isError: false,
  },
  noData: { data: undefined, isLoading: false, isError: false },
  me: { data: { timezone: 'Europe/Rome' }, error: null },
  phases: {
    data: [
      { id: 'design', label: 'Design', color: 'teal', isActive: true },
      { id: 'archive', label: 'Archivio', color: 'gray', isActive: false },
      { id: 'unused', label: 'Mai usata', color: 'gray', isActive: false },
    ],
    isLoading: false,
    isError: false,
  },
}));

vi.mock('../../../../../lib/trpc', () => ({
  trpc: {
    phase: { list: { useQuery: () => h.phases } },
    planningGroup: { list: { useQuery: () => h.planningGroups } },
    auditLog: { getLastChange: { useQuery: () => h.noData } },
    me: { get: { useQuery: () => h.me } },
    company: { profile: { get: { useQuery: () => h.noData } }, function: { list: { useQuery: () => h.emptyList } } },
    seasonCalendar: {
      createMilestone: { useMutation: h.idleMutation },
      updateMilestone: { useMutation: h.idleMutation },
      deleteMilestone: { useMutation: h.idleMutation },
      cancelMilestone: { useMutation: h.idleMutation },
      uncancelMilestone: { useMutation: h.idleMutation },
      rescheduleMilestone: { useMutation: h.idleMutation },
      listGrantCandidates: { useQuery: () => h.emptyList },
    },
    useUtils: () => ({}),
  },
}));
vi.mock('../../../../../hooks/usePermission', () => ({ usePermission: () => ({ can: () => true }) }));
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { accessToken: 'token' }, status: 'authenticated' }) }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }));

type DialogEvent = NonNullable<Parameters<typeof CalendarEventDialog>[0]['event']>;

function eventOn(phaseId: string, cancelled = false, frozen = false): DialogEvent {
  return {
    id: 'e1', title: 'Evento', startAt: '2026-03-10T09:00:00.000Z', allDay: false, publishExternally: true,
    visibilities: [], phaseId, cancelledAt: cancelled ? '2026-03-01T09:00:00.000Z' : null,
    planningGroupFrozenAt: frozen ? '2026-02-01T09:00:00.000Z' : null,
  } as DialogEvent; // only the fields the dialog reads
}

const renderDialog = (event: DialogEvent, readOnly = false) => render(
  <TooltipProvider delayDuration={0}>
    <CalendarEventDialog open onClose={() => undefined} onSaved={() => undefined} brandId="b1" seasonId="s1" event={event} readOnly={readOnly} />
  </TooltipProvider>,
);

test('editing an event on a retired phase shows it, marked, and offers no other retired phase', async () => {
  const screen = await renderDialog(eventOn('archive'));
  const picker = screen.getByRole('combobox', { name: 'Fase' });

  await expect.element(picker).toHaveTextContent('Archivio (non attiva)');
  await picker.click();
  await expect.element(screen.getByRole('option', { name: 'Design' })).toBeVisible();
  expect(screen.getByRole('option').elements().map(o => o.textContent)).not.toContain('Mai usata (non attiva)');
});

test('the read-only view of a cancelled event on a retired phase still names it, marked', async () => {
  const screen = await renderDialog(eventOn('archive', true), true);

  await expect.element(screen.getByText('Archivio (non attiva)', { exact: true })).toBeVisible();
});

test('in a frozen group the phase cannot be changed, and the dialog says why (#110)', async () => {
  const screen = await renderDialog(eventOn('archive', false, true));

  await expect.element(screen.getByRole('combobox', { name: 'Fase' })).toBeDisabled();
  await expect.element(screen.getByText('Gruppo congelato: la fase non si può cambiare.', { exact: false })).toBeVisible();
});

test('outside a frozen group the phase stays editable', async () => {
  const screen = await renderDialog(eventOn('archive'));

  await expect.element(screen.getByRole('combobox', { name: 'Fase' })).toBeEnabled();
});

test('a new event is offered the phases still free in the picked planning group', async () => {
  // Only the fields the dialog reads: Design is taken in the first group, the one picked by default.
  const milestones = [{ id: 'm1', planningGroupId: 'g1', phaseId: 'design', cancelledAt: null }] as unknown as Parameters<typeof CalendarEventDialog>[0]['existingMilestones'];
  const screen = await render(
    <TooltipProvider delayDuration={0}>
      <CalendarEventDialog open onClose={() => undefined} onSaved={() => undefined} brandId="b1" seasonId="s1" existingMilestones={milestones} />
    </TooltipProvider>,
  );
  const phase = screen.getByRole('combobox', { name: 'Fase' });
  const group = screen.getByRole('combobox', { name: 'Gruppo di pianificazione *' });

  await expect.element(group).toHaveTextContent('Gruppo A');
  await phase.click();
  await expect.element(screen.getByRole('option').first()).toBeVisible();
  expect(screen.getByRole('option', { name: 'Design' }).elements()).toHaveLength(0);
  await userEvent.keyboard('{Escape}');

  await group.click();
  await screen.getByRole('option', { name: 'Gruppo B' }).click();
  await phase.click();
  await expect.element(screen.getByRole('option', { name: 'Design' })).toBeVisible();
});

test('the deadline count is named by its label', async () => {
  const screen = await renderDialog(eventOn('design'));

  await expect.element(screen.getByRole('combobox', { name: 'Conteggio giorni scadenza' })).toBeVisible();
});
