import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';

import { TooltipProvider } from '../../../../../components/ui/tooltip';
import { date } from '../../../../../lib/__browser__/zoneFixtures';
import { idempotencyKeyOf } from '../../../../../lib/idempotencyKey';
import { CalendarEventDialog } from '../CalendarEventDialog';

/**
 * The event dialog saves once (#256): the personal shares ticked in "Condivisa con" go with `Crea` or
 * `Salva`, at creation too, as what the user changed (`grantUserIds`, `revokeUserIds`). The picker follows
 * the draft functions, and a person the user ticked stays listed when a function now reaches them. Closing
 * with an unsaved change — a field, a function, a date or a share — asks first. A create confirmed past the
 * "it leaves your calendar" prompt whose answer is lost is sent again under the same key, so it replays.
 */

const HIDDEN_MESSAGE = "Così l'evento non comparirà nel tuo calendario: non fai parte di nessuna delle sue funzioni e non ti è condiviso.";

const h = vi.hoisted(() => {
  const person = (n: number, firstName: string, lastName: string) => ({
    id: `00000000-0000-4000-8000-0000000000a${n}`, firstName, lastName, username: firstName.toLowerCase(),
  });
  return {
    createMock: vi.fn(),
    updateMock: vi.fn(),
    /** What each create answers, in order; an `Error` is a failure. Then a success. */
    createAnswers: [] as unknown[],
    idleMutation: () => ({ mutate: () => undefined, mutateAsync: async () => undefined, isPending: false }),
    emptyList: { data: [], isLoading: false, isError: false },
    noData: { data: undefined, isLoading: false, isError: false },
    me: { data: { timezone: 'Europe/Rome' }, error: null },
    groups: { data: [{ id: 'g1', name: 'Gruppo', isDefault: false }], isLoading: false, isError: false },
    functions: {
      data: [
        { id: '00000000-0000-4000-8000-000000000001', name: 'Prodotto', isActive: true },
        { id: '00000000-0000-4000-8000-000000000002', name: 'Sales', isActive: true },
      ],
      isLoading: false,
      isError: false,
    },
    anna: person(1, 'Anna', 'Rossi'),
    bruno: person(2, 'Bruno', 'Verdi'),
    /** Reached by Sales: not offered once Sales is among the draft functions. */
    carla: person(3, 'Carla', 'Bianchi'),
  };
});

const SALES = h.functions.data[1]!.id;
const PRODOTTO = h.functions.data[0]!.id;

type MutationOptions = { onSuccess?: (data: unknown, variables: unknown) => void; onError?: (err: unknown, variables: unknown) => void };
type PickerInput = { planningGroupId: string; visibilityFunctionIds: string[]; eventId?: string };

vi.mock('../../../../../lib/trpc', async () => {
  const { TRPCClientError } = await import('@trpc/client');
  // `TRPCClientError` keeps the response shape it is given; the prompt reads only `data.code`.
  const refusal = () => TRPCClientError.from({ error: { code: -1, message: HIDDEN_MESSAGE, data: { code: 'PRECONDITION_REQUIRED' } } } as never);
  const answer = (next: unknown) => (next === 'refuse' ? refusal() : next);
  return { trpc: {
    phase: { list: { useQuery: () => h.emptyList } },
    planningGroup: { list: { useQuery: () => h.groups } },
    auditLog: { getLastChange: { useQuery: () => h.noData } },
    me: { get: { useQuery: () => h.me } },
    company: { profile: { get: { useQuery: () => h.noData } }, function: { list: { useQuery: () => h.functions } } },
    seasonCalendar: {
      createMilestone: {
        useMutation: (options: MutationOptions) => ({
          mutateAsync: async (variables: unknown) => {
            h.createMock(variables);
            const result = answer(h.createAnswers.shift() ?? { id: 'new' });
            if (result instanceof Error) {
              options.onError?.(result, variables);
              throw result;
            }
            options.onSuccess?.(result, variables);
            return result;
          },
          isPending: false,
        }),
      },
      updateMilestone: {
        useMutation: () => ({ mutate: (variables: unknown) => h.updateMock(variables), isPending: false }),
      },
      deleteMilestone: { useMutation: h.idleMutation },
      cancelMilestone: { useMutation: h.idleMutation },
      uncancelMilestone: { useMutation: h.idleMutation },
      rescheduleMilestone: { useMutation: h.idleMutation },
      listGrantCandidates: {
        // As the server answers: Bruno is shared with on the edited event; Sales reaches Carla.
        useQuery: (input: PickerInput) => ({
          data: [
            { ...h.anna, alreadyGranted: false },
            ...(input.eventId ? [{ ...h.bruno, alreadyGranted: true }] : []),
            ...(input.visibilityFunctionIds.includes(SALES) ? [] : [{ ...h.carla, alreadyGranted: false }]),
          ],
          isLoading: false,
          error: null,
        }),
      },
    },
    useUtils: () => ({ seasonCalendar: { listGrantCandidates: { invalidate: async () => {} }, listMilestones: { invalidate: async () => {} } } }),
  } };
});
vi.mock('../../../../../hooks/usePermission', () => ({ usePermission: () => ({ can: () => true }) }));
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { accessToken: 'token' }, status: 'authenticated' }) }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }));

afterEach(() => {
  h.createMock.mockReset();
  h.updateMock.mockReset();
  h.createAnswers = [];
});

type DialogEvent = NonNullable<Parameters<typeof CalendarEventDialog>[0]['event']>;

const EVENT: DialogEvent = {
  id: 'e1', title: 'Evento', startAt: '2026-03-10T09:00:00.000Z', allDay: false, publishExternally: true,
  planningGroupId: 'g1', visibilities: [{ functionId: PRODOTTO }],
};

async function renderDialog(event?: DialogEvent, onClose = vi.fn()) {
  const screen = await render(
    <TooltipProvider delayDuration={0}>
      <CalendarEventDialog open onClose={onClose} onSaved={() => undefined} brandId="b1" seasonId="s1" event={event} defaultDate={date('2026-03-10')} />
    </TooltipProvider>,
  );
  return { screen, onClose };
}

/** The `n`-th payload a mock recorded: every one is a `createMilestone` or `updateMilestone` input. */
const sent = (mock: typeof h.createMock, n = 0) => mock.mock.calls[n]?.[0] as Record<string, unknown>;

test('a new event is shared from the start: the people ticked go with Crea', async () => {
  const { screen } = await renderDialog();

  await screen.getByPlaceholder("Nome dell'evento").fill('Lancio');
  await screen.getByRole('checkbox', { name: 'Prodotto' }).click();
  await screen.getByRole('checkbox', { name: /Anna Rossi/ }).click();
  await screen.getByRole('button', { name: 'Crea' }).click();

  await expect.poll(() => h.createMock.mock.calls.length).toBe(1);
  expect(sent(h.createMock)).toMatchObject({ planningGroupId: 'g1', visibilityFunctionIds: [PRODOTTO], grantUserIds: [h.anna.id] });
});

test('an edit sends what the user changed in the shares with the one Salva', async () => {
  const { screen } = await renderDialog(EVENT);

  await screen.getByRole('checkbox', { name: /Anna Rossi/ }).click();
  await screen.getByRole('checkbox', { name: /Bruno Verdi/ }).click();
  await screen.getByRole('button', { name: 'Salva' }).click();

  await expect.poll(() => h.updateMock.mock.calls.length).toBe(1);
  expect(sent(h.updateMock)).toMatchObject({ grantUserIds: [h.anna.id], revokeUserIds: [h.bruno.id] });
  expect(screen.getByRole('button', { name: 'Salva condivisioni' }).query()).toBeNull();
});

test('a person ticked stays listed when a draft function now reaches them, and answers in any order keep the change', async () => {
  const { screen } = await renderDialog(EVENT);

  await screen.getByRole('checkbox', { name: /Carla Bianchi/ }).click();
  // Sales reaches Carla: the picker's answer leaves her out, the pending share keeps her listed.
  await screen.getByRole('checkbox', { name: 'Sales' }).click();
  await expect.element(screen.getByRole('checkbox', { name: /Carla Bianchi/ })).toBeChecked();
  // More answers, each listing other people: the change is the user's, not the latest answer's.
  await screen.getByRole('checkbox', { name: 'Sales' }).click();
  await screen.getByRole('checkbox', { name: 'Sales' }).click();
  await screen.getByRole('button', { name: 'Salva' }).click();

  await expect.poll(() => h.updateMock.mock.calls.length).toBe(1);
  expect(sent(h.updateMock)).toMatchObject({ grantUserIds: [h.carla.id], revokeUserIds: [] });
});

const CHANGES = [
  ['a function', async (screen: Awaited<ReturnType<typeof renderDialog>>['screen']) => screen.getByRole('checkbox', { name: 'Sales' }).click()],
  ['a date', async (screen: Awaited<ReturnType<typeof renderDialog>>['screen']) => screen.getByLabelText('Inizio *').fill('2026-03-12')],
  ['a share', async (screen: Awaited<ReturnType<typeof renderDialog>>['screen']) => screen.getByRole('checkbox', { name: /Anna Rossi/ }).click()],
] as const;

/**
 * The ways out of a dialog besides its own buttons. A click outside reaches the same `onOpenChange(false)`
 * as these, but cannot be produced here: browser tests load no Tailwind, so the overlay has no box.
 */
const CLOSINGS = [
  ['×', async (screen: Awaited<ReturnType<typeof renderDialog>>['screen']) => screen.getByRole('button', { name: 'Close' }).click()],
  ['Esc', async () => userEvent.keyboard('{Escape}')],
] as const;

test.each(CHANGES.flatMap(([change, edit]) => CLOSINGS.map(([way, close]) => [change, way, edit, close] as const)))(
  'with %s changed, closing by %s asks first and closes nothing',
  async (_change, _way, edit, close) => {
    const { screen, onClose } = await renderDialog(EVENT);

    await edit(screen);
    await close(screen);

    await expect.element(screen.getByText('Modifiche non salvate')).toBeVisible();
    expect(onClose).not.toHaveBeenCalled();
  },
);

test.each(CLOSINGS)('an untouched dialog closes at once by %s', async (_way, close) => {
  const { screen, onClose } = await renderDialog(EVENT);
  await expect.element(screen.getByRole('button', { name: 'Salva' })).toBeVisible();

  await close(screen);

  await expect.poll(() => onClose.mock.calls.length).toBe(1);
  expect(screen.getByText('Modifiche non salvate').query()).toBeNull();
});

test('Scarta closes without saving', async () => {
  const { screen, onClose } = await renderDialog(EVENT);

  await screen.getByRole('checkbox', { name: /Anna Rossi/ }).click();
  await screen.getByRole('button', { name: 'Chiudi' }).click();
  await screen.getByRole('button', { name: 'Scarta' }).click();

  await expect.poll(() => onClose.mock.calls.length).toBe(1);
  expect(h.updateMock).not.toHaveBeenCalled();
});

test('a confirmed create whose answer is lost is sent again under the same key, confirmed', async () => {
  h.createAnswers = ['refuse', new Error('Failed to fetch')];
  const { screen } = await renderDialog();

  await screen.getByPlaceholder("Nome dell'evento").fill('Lancio');
  await screen.getByRole('checkbox', { name: 'Prodotto' }).click();
  await screen.getByRole('checkbox', { name: /Anna Rossi/ }).click();
  await screen.getByRole('button', { name: 'Crea' }).click();
  await screen.getByRole('button', { name: 'Salva comunque' }).click();
  await expect.poll(() => h.createMock.mock.calls.length).toBe(2);
  await screen.getByRole('button', { name: 'Crea' }).click();

  await expect.poll(() => h.createMock.mock.calls.length).toBe(3);
  const [, confirmed, retry] = [0, 1, 2].map(n => sent(h.createMock, n));
  expect(retry).toMatchObject({ confirmHidesFromCaller: true, grantUserIds: [h.anna.id] });
  expect(idempotencyKeyOf(retry)).toBeDefined();
  expect(idempotencyKeyOf(retry)).toBe(idempotencyKeyOf(confirmed));
});

test('another event in the same dialog starts with no pending share', async () => {
  const dialog = (event: DialogEvent) => (
    <TooltipProvider delayDuration={0}>
      <CalendarEventDialog open onClose={() => undefined} onSaved={() => undefined} brandId="b1" seasonId="s1" event={event} />
    </TooltipProvider>
  );
  const screen = await render(dialog(EVENT));
  const anna = screen.getByRole('checkbox', { name: /Anna Rossi/ });
  await anna.click();
  await expect.element(anna).toBeChecked();

  await screen.rerender(dialog({ ...EVENT, id: 'e2', title: 'Altro evento' }));
  await expect.element(anna).not.toBeChecked();
});

// The group filled in for the user is not a change of theirs, nor is a share ticked and unticked.
test('a new event closes at once after a person is ticked and unticked', async () => {
  const { screen, onClose } = await renderDialog();
  const anna = screen.getByRole('checkbox', { name: /Anna Rossi/ });

  await anna.click();
  await expect.element(anna).toBeChecked();
  await anna.click();
  await expect.element(anna).not.toBeChecked();
  await screen.getByRole('button', { name: 'Chiudi' }).click();

  await expect.poll(() => onClose.mock.calls.length).toBe(1);
  expect(screen.getByText('Modifiche non salvate').query()).toBeNull();
});

test('the same event read again keeps what is being typed; another event replaces it', async () => {
  const dialog = (event: DialogEvent) => (
    <TooltipProvider delayDuration={0}>
      <CalendarEventDialog open onClose={() => undefined} onSaved={() => undefined} brandId="b1" seasonId="s1" event={event} />
    </TooltipProvider>
  );
  const screen = await render(dialog(EVENT));
  const title = screen.getByPlaceholder("Nome dell'evento");
  await title.fill('In scrittura');

  await screen.rerender(dialog({ ...EVENT }));
  await expect.element(title).toHaveValue('In scrittura');

  await screen.rerender(dialog({ ...EVENT, id: 'e2', title: 'Altro evento' }));
  await expect.element(title).toHaveValue('Altro evento');
});
