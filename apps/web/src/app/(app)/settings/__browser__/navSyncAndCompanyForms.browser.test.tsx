import { beforeEach, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { TooltipProvider } from '../../../../components/ui/tooltip';
import { BusinessTimeZoneCard } from '../company/_components/BusinessTimeZoneCard';
import { ProfileTab } from '../company/_components/ProfileTab';
import NavSyncPage from '../nav-sync/page';

/**
 * These forms keep what they read in local state and save all of it: after a failed read they
 * offered their placeholders, and saving turned the automatic NAV sync off, emptied a selection or
 * blanked the company profile. They now show the error and a retry until the stored values are read.
 * The NAV sync controls are also disabled without the permission their procedure checks, instead of
 * failing with FORBIDDEN after the click.
 */

interface QueryState {
  data?: unknown;
  isPending: boolean;
  isSuccess: boolean;
  error: unknown;
  refetch: () => void;
}

const h = vi.hoisted(() => {
  const state: Record<'filter' | 'profile' | 'zone', QueryState> = {
    filter: { isPending: true, isSuccess: false, error: null, refetch: () => {} },
    profile: { isPending: true, isSuccess: false, error: null, refetch: () => {} },
    zone: { isPending: true, isSuccess: false, error: null, refetch: () => {} },
  };
  return {
    state,
    getFilter: vi.fn((_input: { entity: string }) => state.filter),
    saveSchedule: vi.fn(),
    saveFilter: vi.fn(),
    syncState: vi.fn((_input: undefined, _opts: { enabled: boolean }) => ({
      data: { isRunning: false, tables: [] },
      refetch: () => {},
    })),
    can: (_permission: string): boolean => true,
    preview: {} as { data?: unknown[] },
    // What the manual sync answers: its result, or the error it failed with.
    run: {} as { result?: unknown; error?: unknown },
    // What the portfolio's manual sync answers, and the toasts it shows.
    portfolioRun: undefined as unknown,
    toastSuccess: vi.fn(),
  };
});

vi.mock('sonner', async importOriginal => ({
  ...(await importOriginal<typeof import('sonner')>()),
  toast: { success: h.toastSuccess, error: vi.fn() },
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { accessToken: 't' }, status: 'authenticated' }) }));
vi.mock('../../../../hooks/usePermission', () => ({ usePermission: () => ({ can: (p: string) => h.can(p) }) }));
vi.mock('../../../../hooks/useStorageUpload', () => ({
  useStorageUpload: () => ({ upload: vi.fn(), isUploading: false, progress: 0 }),
}));
vi.mock('../../../../lib/trpc', () => {
  const mutation = { useMutation: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, isError: false }) };
  const syncState = { useQuery: h.syncState };
  const utils = { company: { profile: { get: { invalidate: vi.fn() } } }, config: { getMultiple: { invalidate: vi.fn() } } };
  return {
    trpc: {
      useUtils: () => utils,
      me: { get: { useQuery: () => ({ data: { timezone: 'Europe/Rome' }, error: null }) } },
      sales: {
        statistics: {
          portafoglio: {
            getSyncState: syncState,
            triggerSync: {
              useMutation: (opts?: { onSuccess?: (data: unknown) => void }) => ({
                mutate: () => opts?.onSuccess?.(h.portfolioRun),
                isPending: false,
              }),
            },
          },
          kimo: { getSyncState: syncState, triggerSync: mutation },
        },
      },
      integrations: {
        nav: {
          sync: {
            getFilter: { useQuery: h.getFilter },
            preview: { useQuery: () => ({ ...h.preview, isFetching: false, isLoading: false, isError: false, refetch: vi.fn() }) },
            // Calls `onSuccess`, so the entity tab's schedule save that follows the filter runs too.
            saveFilter: {
              useMutation: () => ({
                mutate: (input: unknown, opts?: { onSuccess?: () => void }) => {
                  h.saveFilter(input);
                  opts?.onSuccess?.();
                },
                isPending: false,
              }),
            },
            saveSyncSchedule: { useMutation: () => ({ mutate: h.saveSchedule, isPending: false }) },
            run: {
              useMutation: () => ({
                mutate: (_input: unknown, opts?: { onSuccess?: (data: unknown) => void }) => {
                  if (h.run.result) opts?.onSuccess?.(h.run.result);
                },
                isPending: false,
                isError: !!h.run.error,
                error: h.run.error,
              }),
            },
          },
        },
      },
      company: { profile: { get: { useQuery: () => h.state.profile }, update: mutation } },
      config: { getMultiple: { useQuery: () => h.state.zone }, set: mutation },
    },
  };
});

const failed = (refetch = vi.fn()): QueryState => ({ isPending: false, isSuccess: false, error: new Error('rete'), refetch });
const read = (data: unknown): QueryState => ({ data, isPending: false, isSuccess: true, error: null, refetch: vi.fn() });

beforeEach(() => {
  h.can = () => true;
  h.preview = {};
  h.run = {};
  h.toastSuccess.mockClear();
  h.getFilter.mockClear();
  h.saveSchedule.mockClear();
  h.saveFilter.mockClear();
  h.syncState.mockClear();
  h.state.filter = read({ entity: 'x', mode: 'all', navNos: [], autoSyncEnabled: true, intervalMinutes: 15, updatedAt: new Date() });
  h.state.profile = read({ legalName: 'Febos S.r.l.', displayName: 'Febos', updatedAt: new Date() });
  h.state.zone = read([{ key: 'app.defaultTimezone', value: 'Asia/Shanghai', found: true }]);
});

// The app mounts TooltipProvider once (components/Providers.tsx); PermissionButton needs it.
const navSync = () => <TooltipProvider delayDuration={0}><NavSyncPage /></TooltipProvider>;

const NAV_TABS = ['Fornitori', 'Portafoglio Vendite', 'KIMO-FASHION'] as const;
const SYNC_BUTTON = { Fornitori: 'Sync Fornitori ora', 'Portafoglio Vendite': 'Aggiorna ora', 'KIMO-FASHION': 'Aggiorna ora' };

test.each(NAV_TABS)('NAV sync "%s": a failed read shows the error and a retry, and no form to save', async tab => {
  const refetch = vi.fn();
  h.state.filter = failed(refetch);
  const screen = await render(navSync());
  await screen.getByRole('tab', { name: tab }).click();

  await expect.element(screen.getByText('Errore nel caricamento')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Salva Configurazione' }).elements()).toHaveLength(0);
  await screen.getByRole('button', { name: 'Riprova' }).click();
  expect(refetch).toHaveBeenCalledOnce();
});

test.each(NAV_TABS)('NAV sync "%s": the stored schedule fills the form, every action enabled', async tab => {
  const screen = await render(navSync());
  await screen.getByRole('tab', { name: tab }).click();

  await expect.element(screen.getByText('Ogni 15 min')).toBeVisible();
  await expect.element(screen.getByRole('switch', { name: 'Automatica' })).toBeEnabled();
  await expect.element(screen.getByRole('button', { name: 'Salva Configurazione' })).toBeEnabled();
  await expect.element(screen.getByRole('button', { name: SYNC_BUTTON[tab] })).toBeEnabled();
});

test.each(NAV_TABS)('NAV sync "%s": a filter never configured still shows the form', async tab => {
  h.state.filter = read(null);
  const screen = await render(navSync());
  await screen.getByRole('tab', { name: tab }).click();

  await expect.element(screen.getByRole('button', { name: 'Salva Configurazione' })).toBeVisible();
});

test.each(NAV_TABS)('NAV sync "%s": an edit survives a failed refetch that recovers', async tab => {
  const screen = await render(navSync());
  await screen.getByRole('tab', { name: tab }).click();
  await screen.getByRole('switch', { name: 'Automatica' }).click();
  await expect.element(screen.getByText('Solo manuale')).toBeVisible();

  // The failed refetch keeps the data, and structural sharing returns the same reference on recovery.
  const { data } = h.state.filter;
  h.state.filter = { ...failed(), data };
  await screen.rerender(navSync());
  h.state.filter = read(data);
  await screen.rerender(navSync());

  await expect.element(screen.getByText('Solo manuale')).toBeVisible();
});

test.each([
  ['Portafoglio Vendite', 'portafoglio'],
  ['KIMO-FASHION', 'kimo'],
])('NAV sync "%s" reads and saves its own schedule', async (tab, entity) => {
  const screen = await render(navSync());
  await screen.getByRole('tab', { name: tab }).click();
  await screen.getByRole('button', { name: 'Salva Configurazione' }).click();

  expect(h.getFilter).toHaveBeenCalledWith({ entity });
  expect(h.saveSchedule).toHaveBeenCalledWith({ entity, autoSyncEnabled: true, intervalMinutes: 15 });
});

test.each(NAV_TABS)('NAV sync "%s": without config:update the schedule cannot be changed or saved', async tab => {
  h.can = p => p !== 'config:update';
  const screen = await render(navSync());
  await screen.getByRole('tab', { name: tab }).click();

  await expect.element(screen.getByRole('switch', { name: 'Automatica' })).toBeDisabled();
  await expect.element(screen.getByRole('button', { name: 'Salva Configurazione' })).toBeDisabled();
});

test('NAV sync "Fornitori": without config:update the criterion and the manual sync are disabled', async () => {
  h.can = p => p !== 'config:update';
  const screen = await render(navSync());

  await expect.element(screen.getByRole('radio', { name: 'Sincronizza tutti' })).toBeDisabled();
  await expect.element(screen.getByRole('button', { name: 'Sync Fornitori ora' })).toBeDisabled();
  // The disabled button says why: its wrapper takes the focus and opens the tooltip.
  (screen.container.querySelector('span[tabindex="0"]') as HTMLElement).focus();
  await expect.element(screen.getByText('Non hai i permessi per avviare la sincronizzazione').first()).toBeVisible();
});

test('NAV sync "Fornitori": without config:update the selection cannot be changed', async () => {
  h.can = p => p !== 'config:update';
  h.state.filter = read({ entity: 'vendor', mode: 'whitelist', navNos: [], autoSyncEnabled: false, intervalMinutes: 30, updatedAt: new Date() });
  h.preview = { data: [{ navNo: 'V1', name: 'Fornitore Uno', city: null, countryCode: null, blocked: 0 }] };
  const screen = await render(navSync());

  const row = screen.getByRole('checkbox', { name: 'Seleziona V1' });
  await expect.element(row).toBeDisabled();
  await screen.getByText('Fornitore Uno').click();
  await expect.element(row).not.toBeChecked();
});

test('NAV sync "Fornitori": a search starts from the first page, another criterion from a clean list', async () => {
  h.state.filter = read({ entity: 'vendor', mode: 'whitelist', navNos: ['V1'], autoSyncEnabled: false, intervalMinutes: 30, updatedAt: new Date() });
  h.preview = {
    data: Array.from({ length: 60 }, (_, i) => ({ navNo: `V${i + 1}`, name: `Fornitore ${i + 1}`, city: null, countryCode: null, blocked: 0 })),
  };
  const screen = await render(navSync());
  await screen.getByRole('button', { name: 'Pagina successiva' }).click();
  await expect.element(screen.getByText('2 / 3')).toBeVisible();

  const search = screen.getByPlaceholder('Cerca per nome…');
  await search.fill('Fornitore');
  await expect.element(screen.getByText('1 / 3')).toBeVisible();

  await screen.getByRole('button', { name: 'Pagina successiva' }).click();
  await screen.getByRole('radio', { name: 'Escludi selezionati' }).click();
  await expect.element(screen.getByText('1 / 3')).toBeVisible();
  await expect.element(search).toHaveValue('');

  await screen.getByRole('button', { name: 'Mostra selezionati (1)' }).click();
  await expect.element(screen.getByText('1 di 60 (filtrati)')).toBeVisible();
  await screen.getByRole('radio', { name: 'Solo selezionati' }).click();
  await expect.element(screen.getByText('60 record totali da NAV')).toBeVisible();
});

test('NAV sync "Fornitori": a changed filter read again replaces the criterion and the schedule', async () => {
  const saved = { entity: 'vendor', mode: 'whitelist', navNos: ['V1'], autoSyncEnabled: false, intervalMinutes: 30, updatedAt: new Date() };
  h.state.filter = read(saved);
  const screen = await render(navSync());
  await expect.element(screen.getByText(/^1 fornitori selezionati/)).toBeVisible();

  h.state.filter = read({ ...saved, mode: 'all', navNos: [], autoSyncEnabled: true, intervalMinutes: 45 });
  await screen.rerender(navSync());
  await expect.element(screen.getByRole('radio', { name: 'Sincronizza tutti' })).toBeChecked();
  await expect.element(screen.getByText('Ogni 45 min')).toBeVisible();
});

test('NAV sync "Stagioni": the preview shows the season days, a blank one as a dash', async () => {
  h.state.filter = read({ entity: 'season', mode: 'whitelist', navNos: [], autoSyncEnabled: false, intervalMinutes: 30, updatedAt: new Date() });
  h.preview = { data: [{ navNo: 'S26', name: 'Estate 2026', city: null, countryCode: null, blocked: 0, startingDate: '2026-02-01', endingDate: null }] };
  const screen = await render(navSync());
  await screen.getByRole('tab', { name: 'Stagioni' }).click();

  const row = screen.getByRole('row', { name: /S26/ });
  await expect.element(row.getByText('01/02/2026')).toBeVisible();
  await expect.element(row.getByText('—')).toBeVisible();
});

test.each(['Portafoglio Vendite', 'KIMO-FASHION'])('NAV sync "%s": without config:update the manual sync still follows sales:sync', async tab => {
  h.can = p => p !== 'config:update';
  const screen = await render(navSync());
  await screen.getByRole('tab', { name: tab }).click();

  await expect.element(screen.getByRole('button', { name: 'Aggiorna ora' })).toBeEnabled();
});

test.each(['Portafoglio Vendite', 'KIMO-FASHION'])('NAV sync "%s": sales:read shows the replica state, without sales:sync the manual sync is disabled', async tab => {
  h.can = p => p !== 'sales:sync';
  const screen = await render(navSync());
  await screen.getByRole('tab', { name: tab }).click();

  await expect.element(screen.getByRole('button', { name: 'Aggiorna ora' })).toBeDisabled();
  expect(h.syncState).toHaveBeenLastCalledWith(undefined, expect.objectContaining({ enabled: true }));
});

test.each(['Portafoglio Vendite', 'KIMO-FASHION'])('NAV sync "%s": a replica never synced says so, with no table', async tab => {
  const screen = await render(navSync());
  await screen.getByRole('tab', { name: tab }).click();

  await expect.element(screen.getByText('Nessun dato di sync disponibile. Avvia il primo sync manualmente.')).toBeVisible();
  await expect.element(screen.getByText('Righe ultimo sync')).not.toBeInTheDocument();
});

test.each(NAV_TABS)('NAV sync "%s": an emptied or out-of-range interval is refused with a message', async tab => {
  // `parseInt('') || default` put the default back while typing; 2000 reached the server's refusal.
  const screen = await render(navSync());
  await screen.getByRole('tab', { name: tab }).click();
  for (const typed of ['', '2000', '1.5']) {
    await screen.getByRole('spinbutton', { name: 'Ogni' }).fill(typed);
    await expect.element(screen.getByText('Inserisci un numero intero di minuti tra 1 e 1440')).toBeVisible();
    await expect.element(screen.getByText('Intervallo non valido')).toBeVisible();
    await expect.element(screen.getByRole('button', { name: 'Salva Configurazione' })).toBeDisabled();
    expect(screen.getByText(/NaN/).elements(), typed).toHaveLength(0);
  }
});

test.each([
  ['Fornitori', 'vendor'],
  ['Portafoglio Vendite', 'portafoglio'],
  ['KIMO-FASHION', 'kimo'],
])('NAV sync "%s": with automatic sync off, an emptied interval saves the stored one', async (tab, entity) => {
  // The field is hidden once the switch is off: the save must not stay blocked without a visible fix.
  const screen = await render(navSync());
  await screen.getByRole('tab', { name: tab }).click();
  await screen.getByRole('spinbutton', { name: 'Ogni' }).fill('');
  await screen.getByRole('switch', { name: 'Automatica' }).click();
  await screen.getByRole('button', { name: 'Salva Configurazione' }).click();

  expect(h.saveSchedule).toHaveBeenCalledWith({ entity, autoSyncEnabled: false, intervalMinutes: 15 });
});

test('NAV sync: with automatic sync off and a stored interval out of range, the default is saved', async () => {
  h.state.filter = read({ entity: 'portafoglio', mode: 'all', navNos: [], autoSyncEnabled: false, intervalMinutes: 2000, updatedAt: new Date() });
  const screen = await render(navSync());
  await screen.getByRole('tab', { name: 'Portafoglio Vendite' }).click();
  await screen.getByRole('button', { name: 'Salva Configurazione' }).click();

  expect(h.saveSchedule).toHaveBeenCalledWith({ entity: 'portafoglio', autoSyncEnabled: false, intervalMinutes: 5 });
});

test('company profile: a failed read shows the error and a retry, and no form to save', async () => {
  const refetch = vi.fn();
  h.state.profile = failed(refetch);
  const screen = await render(<ProfileTab />);

  await expect.element(screen.getByText('Errore nel caricamento')).toBeVisible();
  expect(screen.getByLabelText('Ragione sociale *').elements()).toHaveLength(0);
  await screen.getByRole('button', { name: 'Riprova' }).click();
  expect(refetch).toHaveBeenCalledOnce();
});

test('company profile: the stored profile fills the form', async () => {
  const screen = await render(<ProfileTab />);

  await expect.element(screen.getByLabelText('Ragione sociale *')).toHaveValue('Febos S.r.l.');
});

test('company profile: the same profile read again keeps the edits, a changed one replaces them', async () => {
  const updatedAt = '2026-12-01T10:00:00.000Z';
  const stored = { legalName: 'Febos S.r.l.', displayName: 'Febos', updatedAt };
  h.state.profile = read(stored);
  const screen = await render(<ProfileTab />);
  const legalName = screen.getByLabelText('Ragione sociale *');
  await legalName.fill('In modifica');

  h.state.profile = read({ ...stored });
  await screen.rerender(<ProfileTab />);
  await expect.element(legalName).toHaveValue('In modifica');

  h.state.profile = read({ ...stored, legalName: 'Febos S.p.A.', updatedAt: '2026-12-02T10:00:00.000Z' });
  await screen.rerender(<ProfileTab />);
  await expect.element(legalName).toHaveValue('Febos S.p.A.');
});

test('business time zone: a failed read shows the error, not the default as if it were stored', async () => {
  h.state.zone = failed();
  const screen = await render(<BusinessTimeZoneCard />);

  await expect.element(screen.getByText('Errore nel caricamento')).toBeVisible();
  expect(screen.getByRole('combobox', { name: 'Fuso orario' }).elements()).toHaveLength(0);
});

test('business time zone: a zone stored encrypted is not shown as the default, and must be chosen to save', async () => {
  h.state.zone = read([{ key: 'app.defaultTimezone', value: null, found: true, isEncrypted: true }]);
  const screen = await render(<BusinessTimeZoneCard />);

  await expect.element(screen.getByText(/Il fuso salvato è cifrato/)).toBeVisible();
  await expect.element(screen.getByRole('combobox', { name: 'Fuso orario' })).not.toHaveTextContent('Europe/Rome');
  await expect.element(screen.getByRole('button', { name: /Salva/ })).toBeDisabled();
});

test('business time zone: the stored zone is selected', async () => {
  const screen = await render(<BusinessTimeZoneCard />);

  await expect.element(screen.getByRole('combobox', { name: 'Fuso orario' })).toHaveTextContent('Asia/Shanghai (CST)');
});

test('NAV sync "Fornitori": rows that failed are shown next to the synced ones', async () => {
  h.run = { result: { results: [{ entity: 'vendor', upserted: 8, unlinked: 0, errors: 2, skipped: false, filterMode: 'all', durationMs: 1200 }] } };
  const screen = await render(navSync());
  await screen.getByRole('button', { name: 'Sync Fornitori ora' }).click();

  await expect.element(screen.getByText('✓ 8 record sincronizzati in 1.2s')).toBeVisible();
  await expect.element(screen.getByText('⚠️ 2 record non sincronizzati per errore (dettagli nel log del server)')).toBeVisible();
});

test('NAV sync "Fornitori": no failed-rows line when every row synced', async () => {
  h.run = { result: { results: [{ entity: 'vendor', upserted: 8, unlinked: 0, errors: 0, skipped: false, filterMode: 'all', durationMs: 1200 }] } };
  const screen = await render(navSync());
  await screen.getByRole('button', { name: 'Sync Fornitori ora' }).click();

  await expect.element(screen.getByText('✓ 8 record sincronizzati in 1.2s')).toBeVisible();
  expect(screen.getByText(/non sincronizzati per errore/).elements()).toHaveLength(0);
});

test('NAV sync "Fornitori": a failed sync shows the failure, never a success', async () => {
  const message = 'Sincronizzazione NAV non riuscita: verifica connessione e company';
  h.run = { error: { message, data: { code: 'PRECONDITION_FAILED' } } };
  const screen = await render(navSync());

  await expect.element(screen.getByText(message)).toBeVisible();
  expect(screen.getByText(/record sincronizzati/).elements()).toHaveLength(0);
});

test.each([
  [{ headers: 3, lines: 12, moved: 0, applied: false }, ' · 3 documenti e 12 righe non più in NAV (solo contati, non rimossi)'],
  [{ headers: 1, lines: 2, moved: 0, applied: true }, ' · rimossi 1 documenti e 2 righe non più in NAV'],
  [{ headers: 0, lines: 0, moved: 4, applied: false }, ''],
])('NAV sync "Portafoglio Vendite": the manual sync tells what the reconciliation found (%o)', async (pruned, suffix) => {
  h.portfolioRun = { stats: [{ table: 'nav_pf_sales_header', rowsUpserted: 5, durationMs: 0 }], totalDurationMs: 1500, seasonCodes: [], pruned };
  const screen = await render(navSync());
  await screen.getByRole('tab', { name: 'Portafoglio Vendite' }).click();
  await screen.getByRole('button', { name: 'Aggiorna ora' }).click();

  expect(h.toastSuccess).toHaveBeenCalledWith(`Sync completato — 5 righe in 1.5 s${suffix}`);
});
