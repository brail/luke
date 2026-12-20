/**
 * The manual portafoglio and KIMO syncs start a NAV replica, so they take `sales:sync`, which only
 * admin holds: they used to take `sales:read`, and any viewer could start one. A refusal must come
 * before the scheduler is called, so the spies prove no sync started; admin's call reaches it.
 * A sync the scheduler attempted leaves an audit row, as the NAV master-data sync does: SUCCESS or
 * FAILURE; one turned away as busy leaves none. They used to leave none at all.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PrismaClient } from '@luke/db';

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

const TRIGGERS = [
  {
    name: 'portafoglio',
    action: 'PORTAFOGLIO_SYNC_RUN',
    spy: () => vi.spyOn(portafoglioScheduler, 'triggerPortafoglioSyncNow').mockResolvedValue(null),
    failingSpy: () => vi.spyOn(portafoglioScheduler, 'triggerPortafoglioSyncNow')
      .mockResolvedValue({ stats: [], totalDurationMs: 1, seasonCodes: [], error: 'a table failed' }),
    succeedingSpy: () => vi.spyOn(portafoglioScheduler, 'triggerPortafoglioSyncNow')
      .mockResolvedValue({ stats: SYNCED_TABLES, totalDurationMs: 7, seasonCodes: ['S1'] }),
    trigger: (c: Caller) => c.sales.statistics.portafoglio.triggerSync(),
  },
  {
    name: 'kimo',
    action: 'KIMO_SYNC_RUN',
    spy: () => vi.spyOn(kimoScheduler, 'triggerKimoSyncNow').mockResolvedValue(null),
    failingSpy: () => vi.spyOn(kimoScheduler, 'triggerKimoSyncNow')
      .mockResolvedValue({ stats: [], totalDurationMs: 1, error: 'a table failed' }),
    succeedingSpy: () => vi.spyOn(kimoScheduler, 'triggerKimoSyncNow')
      .mockResolvedValue({ stats: SYNCED_TABLES, totalDurationMs: 7 }),
    trigger: (c: Caller) => c.sales.statistics.kimo.triggerSync(),
  },
];

describe.each(TRIGGERS)('sales.statistics.$name: triggerSync', t => {
  it.each(['editor', 'viewer'] as const)('refuses %s and starts no sync', async role => {
    const sync = t.spy();

    await expectUnauthorized(async () => t.trigger(await createCallerAs(role)));

    expect(sync).not.toHaveBeenCalled();
  });

  it('lets admin start one', async () => {
    const sync = t.spy();

    // The stub reports NAV as unconfigured: past the permission check, the router answers that.
    await expect(t.trigger(await createCallerAs('admin'))).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(sync).toHaveBeenCalledTimes(1);
    // Attempted and not carried out: a failure, with no figures.
    const rows = await prisma.auditLog.findMany({ where: { action: t.action } });
    expect(rows).toMatchObject([{ targetType: 'NavSync', result: 'FAILURE' }]);
    expect(rows[0]?.metadata ?? {}).not.toHaveProperty('durationMs');
  });

  it('records a sync that ran, with its duration and the rows it wrote', async () => {
    t.succeedingSpy();

    await t.trigger(await createCallerAs('admin'));

    const rows = await prisma.auditLog.findMany({ where: { action: t.action } });
    expect(rows).toMatchObject([{ targetType: 'NavSync', result: 'SUCCESS', metadata: { durationMs: 7, upserted: 5 } }]);
  });

  // A sync that ran and failed (#147): the page shows an error toast, never "Sync completato".
  it('answers a sync that returned an error with an error', async () => {
    t.failingSpy();

    await expect(t.trigger(await createCallerAs('admin'))).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
    const rows = await prisma.auditLog.findMany({ where: { action: t.action } });
    expect(rows).toMatchObject([{ targetType: 'NavSync', result: 'FAILURE', metadata: { durationMs: 1 } }]);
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
