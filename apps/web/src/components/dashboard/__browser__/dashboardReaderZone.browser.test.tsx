import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { DashboardHeader } from '../DashboardGrid';
import { WeeklySalesWidget } from '../widgets/WeeklySalesWidget';

/**
 * The dashboard reads today in the profile zone (ADR-035 (superseded by ADR-036)), whatever zone the browser runs in (Rome
 * locally, UTC in CI): the header's greeting, date and ISO week, and which weekly-sales bar — the
 * business zone's days — is "Oggi". The weekly-sales widget also says when the season's sales are
 * not synced yet or the sync is failing, asking again every minute, or when the season is inactive
 * (#253, #319); served, it shows the last completed sync and, after a failed run, that the data may be
 * partly behind (owner #128 b).
 */

// The business zone's last seven days, ending on Sunday 4 January.
const WEEK = {
  state: 'ready' as const,
  days: ['2025-12-29', '2025-12-30', '2025-12-31', '2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04'].map(date => ({ date, count: 1 })),
  completedAt: null as string | null,
  behind: false,
};
type Weekly = typeof WEEK | { state: 'pending' } | { state: 'failing' } | { state: 'inactive' };
const BEHIND = "L'ultima sincronizzazione non è riuscita: i dati potrebbero essere in parte non aggiornati.";
type WeeklyOptions = { refetchInterval?: (query: { state: { data?: Weekly } }) => number | false };

const h = vi.hoisted(() => ({
  zone: 'Asia/Shanghai',
  weekly: undefined as unknown,
  error: null as unknown,
  // The options the widget's query received.
  options: undefined as unknown,
}));

vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { accessToken: 't' }, status: 'authenticated' }) }));
vi.mock('../../../contexts/AppContextProvider', () => ({ useAppContext: () => ({ brand: { id: 'b' }, season: { id: 's' } }) }));
vi.mock('../../../lib/trpc', () => ({
  trpc: {
    me: { get: { useQuery: () => ({ data: { timezone: h.zone }, error: null }) } },
    dashboard: {
      getWeeklySales: {
        useQuery: (_input: unknown, options: unknown) => {
          h.options = options;
          return { data: h.weekly, error: h.error, isLoading: false };
        },
      },
    },
  },
}));

beforeEach(() => {
  h.weekly = WEEK;
  h.error = null;
  vi.useFakeTimers({ toFake: ['Date'] });
  // Sunday 4 January, 23:00 in Rome; already Monday 5 January, 06:00, in Shanghai.
  vi.setSystemTime(new Date('2026-01-04T22:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
  h.zone = 'Asia/Shanghai';
});

test('today, its week and the greeting are read in the profile zone', async () => {
  const screen = await render(<DashboardHeader firstName="Luca" />);

  await expect.element(screen.getByRole('heading', { name: 'Buongiorno, Luca' })).toBeVisible();
  await expect.element(screen.getByText('lunedì 5 gennaio 2026 · Settimana 2')).toBeVisible();
});

test.each([
  ['Europe/Rome', 1],
  ['Asia/Shanghai', 0],
])("with the profile in %s, %i weekly-sales bar is today's", async (zone, count) => {
  h.zone = zone;
  const screen = await render(<WeeklySalesWidget />);

  await expect.element(screen.getByText('sab')).toBeVisible();
  expect(screen.getByText('Oggi').elements()).toHaveLength(count);
});

test.each([
  ['pending', 'Dati in aggiornamento: la sincronizzazione della stagione non è ancora completa.'],
  ['failing', 'Sincronizzazione non riuscita: contatta un amministratore.'],
  ['inactive', 'La stagione non è attiva: nessun dato di vendita.'],
] as const)('a %s season shows its notice instead of bars', async (state, text) => {
  h.weekly = { state };
  const screen = await render(<WeeklySalesWidget />);

  await expect.element(screen.getByText(text)).toBeVisible();
  expect(screen.getByText('Oggi').elements()).toHaveLength(0);
});

test('a failed read says so, not that there is no data', async () => {
  h.weekly = undefined;
  h.error = { message: 'Internal server error', data: { code: 'INTERNAL_SERVER_ERROR' } };
  const screen = await render(<WeeklySalesWidget />);

  await expect.element(screen.getByText('Impossibile caricare le vendite settimanali')).toBeVisible();
  expect(screen.getByText('Nessun dato disponibile per il contesto corrente.').elements()).toHaveLength(0);
});

test('asks again every minute only while the season is pending or failing, from the query it is given', async () => {
  // Called here as React Query calls it, with the query and no rerender: a form that closed over the
  // call's own result would read it before it exists.
  await render(<WeeklySalesWidget />);
  const { refetchInterval } = h.options as WeeklyOptions;

  expect(refetchInterval?.({ state: { data: { state: 'pending' } } })).toBe(60_000);
  expect(refetchInterval?.({ state: { data: { state: 'failing' } } })).toBe(60_000);
  expect(refetchInterval?.({ state: { data: { state: 'inactive' } } })).toBe(false);
  expect(refetchInterval?.({ state: { data: WEEK } })).toBe(false);
  expect(refetchInterval?.({ state: { data: undefined } })).toBe(false);
});

test('served, shows the last completed sync and, after a failed run, that the data may be behind', async () => {
  h.weekly = { ...WEEK, completedAt: '2026-01-04T08:00:00Z', behind: true };
  const screen = await render(<WeeklySalesWidget />);

  await expect.element(screen.getByText(/^Ultima sincronizzazione completa: /)).toBeVisible();
  await expect.element(screen.getByText(BEHIND, { exact: true })).toBeVisible();
  await expect.element(screen.getByText('sab')).toBeVisible();
});

test('served with no date and nothing behind, adds no line under the bars', async () => {
  const screen = await render(<WeeklySalesWidget />);

  await expect.element(screen.getByText('sab')).toBeVisible();
  expect(screen.getByText(/Ultima sincronizzazione completa/).elements()).toHaveLength(0);
  expect(screen.getByText(BEHIND).elements()).toHaveLength(0);
});
