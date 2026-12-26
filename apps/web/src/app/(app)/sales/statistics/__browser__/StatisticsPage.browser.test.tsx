import { beforeEach, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import StatisticsPage from '../page';

/**
 * The statistics page while the replica cannot serve the season (#253): each tab shows the server's
 * text and keeps its download off, asks again every minute while the season is pending or failing,
 * never for an inactive season, and turns available when the answer does, without navigation. Served,
 * it shows the last completed sync of each half and, after a failed run, a notice that leaves the
 * download on (#319, owner #128 b).
 */

type Unavailable = { reason: 'pending' | 'failing' | 'inactive'; message: string } | null;
type Freshness = { source: 'orders' | 'basket'; completedAt: string | null; behind: boolean }[];
type FiltersOptions = { refetchInterval?: (query: { state: { data?: { unavailable: Unavailable } } }) => number | false };

const PENDING = { reason: 'pending', message: 'I dati di Estate 26 non sono ancora sincronizzati.' } as const;
const INACTIVE = { reason: 'inactive', message: 'La stagione Estate 26 non è attiva.' } as const;
const FAILING = { reason: 'failing', message: 'La sincronizzazione non si sta completando.' } as const;
const BEHIND = "L'ultima sincronizzazione non è riuscita: i dati potrebbero essere in parte non aggiornati.";
const COMPLETED = '2026-12-01T10:00:00Z';

const h = vi.hoisted(() => ({
  // Each sub-router's answer, so a tab reading the other's would show.
  unavailable: {} as Record<string, unknown>,
  // Each sub-router's last completions, when served.
  freshness: {} as Record<string, Freshness>,
  // Each sub-router's failed read, if any.
  error: {} as Record<string, unknown>,
  // The options each `getFilters` query received, by sub-router.
  options: {} as Record<string, unknown>,
}));

vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { accessToken: 't' }, status: 'authenticated' }) }));
vi.mock('../../../../../contexts/AppContextProvider', () => ({
  useAppContext: () => ({
    brand: { id: 'b', code: 'BR', name: 'Brand' },
    season: { id: 's', code: 'E26', name: 'Estate 26' },
    isLoading: false,
  }),
}));
vi.mock('../../../../../lib/trpc', () => {
  const download = { useMutation: () => ({ mutate: vi.fn(), isPending: false }) };
  const getFilters = (name: string) => ({
    useQuery: (_input: unknown, options: unknown) => {
      h.options[name] = options;
      if (h.error[name]) return { data: undefined, isLoading: false, error: h.error[name] };
      return {
        data: { salespersons: [], unavailable: h.unavailable[name] ?? null, freshness: h.freshness[name] ?? [] },
        isLoading: false,
        error: null,
      };
    },
  });
  const getSyncState = {
    useQuery: () => ({
      data: {
        isRunning: false,
        schedule: null,
        nextSyncAt: null,
        tables: ['nav_pf_sales_header', 'nav_kimo_sales_header'].map(tableName => ({ tableName, lastSyncedAt: '2026-12-01T10:00:00Z' })),
      },
    }),
  };
  return {
    trpc: {
      useUtils: () => ({ sales: { statistics: { portafoglio: { getFilters: { invalidate: vi.fn() } }, kimo: { getFilters: { invalidate: vi.fn() } } } } }),
      me: { get: { useQuery: () => ({ data: { timezone: 'Europe/Rome' }, error: null }) } },
      sales: {
        statistics: {
          portafoglio: { getFilters: getFilters('portafoglio'), getSyncState, download },
          kimo: { getFilters: getFilters('kimo'), getSyncState, download },
        },
      },
    },
  };
});

beforeEach(() => {
  h.unavailable = {};
  h.freshness = {};
  h.error = {};
  h.options = {};
});

const downloadButton = (screen: Awaited<ReturnType<typeof render>>) => screen.getByRole('button', { name: 'Scarica Excel' });

test.each([
  ['Portafoglio Ordini', 'portafoglio', PENDING],
  ['Vendite + Bidone Kimo', 'kimo', INACTIVE],
  ['Vendite + Bidone Kimo', 'kimo', FAILING],
])('the %s tab shows why the season is unavailable, download off, then turns available', async (tab, name, unavailable) => {
  h.unavailable = { [name]: unavailable };
  const screen = await render(<StatisticsPage />);
  await screen.getByRole('tab', { name: tab }).click();

  await expect.element(screen.getByText(unavailable.message)).toBeVisible();
  await expect.element(downloadButton(screen)).toBeDisabled();

  h.unavailable = {};
  await screen.rerender(<StatisticsPage />);

  await expect.element(screen.getByText(unavailable.message)).not.toBeInTheDocument();
  await expect.element(screen.getByText('Sync non disponibile')).not.toBeInTheDocument();
  await expect.element(downloadButton(screen)).toBeEnabled();
});

test.each(['portafoglio', 'kimo'])('the %s filters ask again every minute only while the season is pending', async name => {
  await render(<StatisticsPage />);
  // Called here as React Query calls it, with the query and no rerender: a form that closed over the
  // call's own result would read it before it exists.
  const { refetchInterval } = h.options[name] as FiltersOptions;

  expect(refetchInterval?.({ state: { data: { unavailable: PENDING } } })).toBe(60_000);
  expect(refetchInterval?.({ state: { data: { unavailable: FAILING } } })).toBe(60_000);
  expect(refetchInterval?.({ state: { data: { unavailable: INACTIVE } } })).toBe(false);
  expect(refetchInterval?.({ state: { data: { unavailable: null } } })).toBe(false);
  expect(refetchInterval?.({ state: { data: undefined } })).toBe(false);
});

test('a season covered before completions were dated downloads, with no date and no false alert', async () => {
  h.freshness = { portafoglio: [{ source: 'orders', completedAt: null, behind: false }] };
  const screen = await render(<StatisticsPage />);

  await expect.element(downloadButton(screen)).toBeEnabled();
  await expect.element(screen.getByText('Sync non disponibile')).not.toBeInTheDocument();
  await expect.element(screen.getByText(/Ultima sincronizzazione completa/)).not.toBeInTheDocument();
});

test('the portfolio tab shows its last completion and, behind, a notice that leaves the download on', async () => {
  h.freshness = { portafoglio: [{ source: 'orders', completedAt: COMPLETED, behind: true }] };
  const screen = await render(<StatisticsPage />);

  await expect.element(screen.getByText(/^Ultima sincronizzazione completa: /)).toBeVisible();
  await expect.element(screen.getByText(/Ordini:/)).not.toBeInTheDocument();
  await expect.element(screen.getByText(BEHIND, { exact: true })).toBeVisible();
  await expect.element(downloadButton(screen)).toBeEnabled();
});

test('the KIMO tab names each half, with a notice only for the half behind', async () => {
  h.freshness = {
    kimo: [
      { source: 'orders', completedAt: COMPLETED, behind: false },
      { source: 'basket', completedAt: '2026-12-02T10:00:00Z', behind: true },
    ],
  };
  const screen = await render(<StatisticsPage />);
  await screen.getByRole('tab', { name: 'Vendite + Bidone Kimo' }).click();

  await expect.element(screen.getByText(/Ultima sincronizzazione completa: Ordini: .* · Carrelli: /)).toBeVisible();
  await expect.element(screen.getByText(`Carrelli: ${BEHIND}`, { exact: true })).toBeVisible();
  await expect.element(screen.getByText(`Ordini: ${BEHIND}`, { exact: true })).not.toBeInTheDocument();
  await expect.element(downloadButton(screen)).toBeEnabled();
});

test('a failed availability read keeps the download off and says so, not that the season is available', async () => {
  h.error = { portafoglio: { message: 'Internal server error', data: { code: 'INTERNAL_SERVER_ERROR' } } };
  const screen = await render(<StatisticsPage />);

  await expect.element(screen.getByText('Sync non disponibile')).toBeVisible();
  await expect.element(downloadButton(screen)).toBeDisabled();
});

test('each tab keeps its own filters while the other is open', async () => {
  const screen = await render(<StatisticsPage />);
  const customer = screen.getByLabelText('Cliente (Sell-to)');
  await customer.fill('C1');

  await screen.getByRole('tab', { name: 'Vendite + Bidone Kimo' }).click();
  await expect.element(customer).toHaveValue('');
  await customer.fill('C2');

  await screen.getByRole('tab', { name: 'Portafoglio Ordini' }).click();
  await expect.element(customer).toHaveValue('C1');
});
