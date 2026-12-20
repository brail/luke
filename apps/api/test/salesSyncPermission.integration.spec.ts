/**
 * The manual portafoglio and KIMO syncs start a NAV replica, so they take `sales:sync`, which only
 * admin holds: they used to take `sales:read`, and any viewer could start one. A refusal must come
 * before the scheduler is called, so the spies prove no sync started; admin's call reaches it.
 * A sync the scheduler attempted leaves an audit row, as the NAV master-data sync does: SUCCESS or
 * FAILURE; one turned away as busy leaves none. They used to leave none at all. With NAV not
 * configured no sync starts (#362): the answer says so, and the attempt is audited as a failure.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PrismaClient } from '@luke/db';
import * as nav from '@luke/nav';

import * as kimoScheduler from '../src/lib/kimoSyncScheduler';
import * as portafoglioScheduler from '../src/lib/portafoglioSyncScheduler';

import { createCallerAs, expectUnauthorized, setupTestDb } from './helpers';

type Caller = Awaited<ReturnType<typeof createCallerAs>>;

let prisma: PrismaClient;

beforeEach(async () => {
  prisma = await setupTestDb();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const SYNCED_TABLES = [
  { table: 'header', rowsUpserted: 3, durationMs: 4 },
  { table: 'line', rowsUpserted: 2, durationMs: 3 },
];

/** NAV configured, as `readNavConfig` checks before a manual sync starts. */
function navConfigured() {
  // An empty object: these tests stub the trigger, so nothing reads the connection it would hold.
  vi.spyOn(nav, 'getNavDbConfig').mockResolvedValue({} as nav.NavDbConfig);
}

const TRIGGERS = [
  {
    name: 'portafoglio',
    action: 'PORTAFOGLIO_SYNC_RUN',
    spy: (value: null | 'busy' = null) => vi.spyOn(portafoglioScheduler, 'triggerPortafoglioSyncNow').mockResolvedValue(value),
    failingSpy: () => vi.spyOn(portafoglioScheduler, 'triggerPortafoglioSyncNow')
      .mockResolvedValue({ stats: [], totalDurationMs: 1, seasonCodes: [], error: 'a table failed' }),
    succeedingSpy: () => vi.spyOn(portafoglioScheduler, 'triggerPortafoglioSyncNow')
      .mockResolvedValue({ stats: SYNCED_TABLES, totalDurationMs: 7, seasonCodes: ['S1'] }),
    trigger: (c: Caller) => c.sales.statistics.portafoglio.triggerSync(),
  },
  {
    name: 'kimo',
    action: 'KIMO_SYNC_RUN',
    spy: (value: null | 'busy' = null) => vi.spyOn(kimoScheduler, 'triggerKimoSyncNow').mockResolvedValue(value),
    failingSpy: () => vi.spyOn(kimoScheduler, 'triggerKimoSyncNow')
      .mockResolvedValue({ stats: [], totalDurationMs: 1, error: 'a table failed' }),
    succeedingSpy: () => vi.spyOn(kimoScheduler, 'triggerKimoSyncNow')
      .mockResolvedValue({ stats: SYNCED_TABLES, totalDurationMs: 7 }),
    trigger: (c: Caller) => c.sales.statistics.kimo.triggerSync(),
  },
];

describe.each(TRIGGERS)('sales.statistics.$name: triggerSync', t => {
  const auditRows = () => prisma.auditLog.findMany({ where: { action: t.action } });

  it.each(['editor', 'viewer'] as const)('refuses %s and starts no sync', async role => {
    const sync = t.spy();

    await expectUnauthorized(async () => t.trigger(await createCallerAs(role)));

    expect(sync).not.toHaveBeenCalled();
  });

  // #362: it used to start the run, which recorded a replica failure and told the admins, as the
  // scheduled tick never does; the attempt is still audited as a failure, with no figures.
  it('refuses while NAV is not configured, before starting a sync', async () => {
    const sync = t.spy();

    await expect(t.trigger(await createCallerAs('admin'))).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: expect.stringContaining('Configurazione NAV incompleta'),
    });
    expect(sync).not.toHaveBeenCalled();
    const rows = await auditRows();
    expect(rows).toMatchObject([{ targetType: 'NavSync', result: 'FAILURE' }]);
    expect(rows[0]?.metadata ?? {}).not.toHaveProperty('durationMs');
  });

  // #362: a sync whose scheduler lock was unavailable used to answer "NAV non configurato"; still a
  // PRECONDITION_FAILED, not a bare 500 (#107), now for what it is.
  it('answers a sync it could not run as unavailable, not as unconfigured', async () => {
    navConfigured();
    const sync = t.spy();

    await expect(t.trigger(await createCallerAs('admin'))).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: expect.stringMatching(/^Sync \S+ non disponibile/),
    });
    expect(sync).toHaveBeenCalledTimes(1);
    const rows = await auditRows();
    expect(rows).toMatchObject([{ targetType: 'NavSync', result: 'FAILURE' }]);
    expect(rows[0]?.metadata ?? {}).not.toHaveProperty('durationMs');
  });

  it('answers CONFLICT while a sync runs, and records nothing', async () => {
    navConfigured();
    t.spy('busy');

    await expect(t.trigger(await createCallerAs('admin'))).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringContaining('già in corso'),
    });
    expect(await auditRows()).toEqual([]);
  });

  it('records a sync that ran, with its duration and the rows it wrote', async () => {
    navConfigured();
    t.succeedingSpy();

    await t.trigger(await createCallerAs('admin'));

    expect(await auditRows()).toMatchObject([{ targetType: 'NavSync', result: 'SUCCESS', metadata: { durationMs: 7, upserted: 5 } }]);
  });

  // A sync that ran and failed (#147), a thrown one included since #362: the page shows an error
  // toast, never "Sync completato".
  it('answers a sync that returned an error with an error', async () => {
    navConfigured();
    t.failingSpy();

    await expect(t.trigger(await createCallerAs('admin'))).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: expect.stringContaining('non riuscito'),
    });
    expect(await auditRows()).toMatchObject([{ targetType: 'NavSync', result: 'FAILURE', metadata: { durationMs: 1 } }]);
  });
});

// The statistics page shows when the next automatic sync is due. Its schedule comes with the sync
// state (`sales:read`), not from the NAV sync configuration (`config:read`), which editors do not hold.
describe('getSyncState carries the replica schedule', () => {
  it('to an editor, each replica its own', async () => {
    await prisma.navSyncFilter.create({
      data: { entity: 'portafoglio', mode: 'all', navNos: [], autoSyncEnabled: true, intervalMinutes: 45 },
    });
    const caller = await createCallerAs('editor');

    const portafoglio = await caller.sales.statistics.portafoglio.getSyncState();
    const kimo = await caller.sales.statistics.kimo.getSyncState();

    expect(portafoglio.schedule).toEqual({ autoSyncEnabled: true, intervalMinutes: 45 });
    expect(kimo.schedule).toBeNull();
    await expectUnauthorized(() => caller.integrations.nav.sync.getFilter({ entity: 'portafoglio' }));
  });
});

// Both replicas record their tables in the same sync-state table, told apart by prefix.
it('each replica reports only its own tables', async () => {
  await prisma.navPfSyncState.createMany({
    // Synced tables: a row that never synced is not listed (#319).
    data: ['nav_pf_sales_header', 'nav_kimo_sales_header'].map(tableName => ({ tableName, lastSyncedAt: new Date() })),
  });
  const statistics = (await createCallerAs('editor')).sales.statistics;

  const portafoglio = await statistics.portafoglio.getSyncState();
  const kimo = await statistics.kimo.getSyncState();

  expect(portafoglio.tables.map(t => t.tableName)).toEqual(['nav_pf_sales_header']);
  expect(kimo.tables.map(t => t.tableName)).toEqual(['nav_kimo_sales_header']);
});

// Viewers read no sales figures (#217), whatever their section access: the permission is the boundary.
describe('a viewer reads no sales data', () => {
  const brandSeason = { brandId: 'brand', seasonId: 'season' };

  it.each([
    ['dashboard.getWeeklySales', (c: Caller) => c.dashboard.getWeeklySales(brandSeason)],
    ['sales.statistics.portafoglio.getSyncState', (c: Caller) => c.sales.statistics.portafoglio.getSyncState()],
    ['sales.statistics.kimo.getSyncState', (c: Caller) => c.sales.statistics.kimo.getSyncState()],
  ])('%s is refused for the permission', async (_name, read) => {
    const viewer = await createCallerAs('viewer');
    // The permission's refusal, not the brand scope's (`Accesso al brand non consentito`), which a
    // viewer in no team would also meet on `getWeeklySales`.
    await expect(read(viewer)).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Accesso negato' });
  });
});
