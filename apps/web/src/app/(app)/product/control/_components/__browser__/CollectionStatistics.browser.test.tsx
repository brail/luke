import { afterEach, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { CollectionStatistics } from '../CollectionStatistics';

/** Control › statistics (#129): a layout loading, failed or missing says so instead of an empty tab. */

const h = vi.hoisted(() => ({
  layout: undefined as { groups: { rows: object[] }[] } | null | undefined,
  isError: false,
  parameterSetsFailed: false,
}));

vi.mock('../../_hooks/useControlLayout', () => ({
  useControlLayout: () => ({ layout: h.layout, isError: h.isError, enabled: true, contextLoading: false }),
}));
vi.mock('../../../../../../contexts/AppContextProvider', () => ({
  useAppContext: () => ({ brand: { id: 'brand-1' }, season: { id: 'season-1' } }),
}));
vi.mock('../../../../../../lib/trpc', () => ({
  trpc: { pricing: { parameterSets: { list: { useQuery: () => ({ data: undefined, isLoadingError: h.parameterSetsFailed }) } } } },
}));
// The cards are not under test: one stands for "the statistics are shown".
vi.mock('../RetailPriceDistributionCard', () => ({ RetailPriceDistributionCard: () => <p>statistiche</p> }));
vi.mock('../MarginBreakdownCard', () => ({ MarginBreakdownCard: () => null }));
vi.mock('../VendorEfficiencyCard', () => ({ VendorEfficiencyCard: () => null }));
vi.mock('../DataQualityScoreboard', () => ({ DataQualityScoreboard: () => null }));
vi.mock('../PositioningMarginCrosstab', () => ({ PositioningMarginCrosstab: () => null }));

const LOADED = { groups: [{ rows: [{}] }] };

afterEach(() => Object.assign(h, { layout: undefined, isError: false, parameterSetsFailed: false }));

test.each([
  { state: 'loading', layout: undefined, isError: false, message: 'Caricamento…' },
  { state: 'failed', layout: undefined, isError: true, message: 'Errore nel caricamento del Collection Layout — riprova più tardi' },
  { state: 'missing', layout: null, isError: false, message: 'Nessun Collection Layout per questo brand e stagione' },
])('a $state layout says so', async ({ layout, isError, message }) => {
  Object.assign(h, { layout, isError });
  const screen = await render(<CollectionStatistics />);

  await expect.element(screen.getByText(message)).toBeVisible();
});

test('a failed background refetch keeps the loaded statistics', async () => {
  Object.assign(h, { layout: LOADED, isError: true });
  const screen = await render(<CollectionStatistics />);

  await expect.element(screen.getByText('statistiche')).toBeVisible();
});

test('failed parameter sets are named above the statistics', async () => {
  Object.assign(h, { layout: LOADED, parameterSetsFailed: true });
  const screen = await render(<CollectionStatistics />);

  await expect.element(screen.getByText('Set di parametri non caricati: i margini non sono calcolati. Riprova più tardi.')).toBeVisible();
  await expect.element(screen.getByText('statistiche')).toBeVisible();
});
