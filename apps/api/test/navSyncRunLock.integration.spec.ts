/**
 * A manual NAV sync (`integrations.nav.sync.run`) takes the scheduled sync's lock for its entity.
 *
 * The scheduler wraps each entity's sync in `withSchedulerLock('nav-sync:<entity>')`; the manual
 * run did not, so a click during a scheduled run started a second, concurrent sync of the same
 * entity.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import type { PrismaClient } from '@luke/db';
import * as nav from '@luke/nav';

import * as schedulerLock from '../src/lib/schedulerLock';

import { createCallerAs, setupTestDb } from './helpers';

let prisma: PrismaClient;

beforeEach(async () => {
  prisma = await setupTestDb();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const RESULT = { entity: 'vendor', upserted: 0, unlinked: 0, errors: 0, skipped: false, filterMode: 'all' };
/** What `sync.run` answers for `RESULT`. */
const ANSWER = { results: [{ ...RESULT, durationMs: 0 }] };

/** `runNavSync` spied on the package namespace: `appRouter` is loaded before any `vi.mock`. */
function spyRunNavSync() {
  const now = new Date();
  vi.spyOn(nav, 'getNavDbConfig').mockResolvedValue({} as nav.NavDbConfig); // read before the budget
  return vi.spyOn(nav, 'runNavSync').mockResolvedValue({ startedAt: now, completedAt: now, result: RESULT });
}

describe('integrations.nav.sync.run', () => {
  it('refuses with CONFLICT while the scheduled sync of that entity holds the lock', async () => {
    const runNavSync = spyRunNavSync();
    await prisma.schedulerLock.create({
      data: { name: 'nav-sync:vendor', heldBy: 'another-instance', expiresAt: new Date(Date.now() + 60_000) },
    });
    const caller = await createCallerAs('admin');

    await expect(caller.integrations.nav.sync.run({ entity: 'vendor' })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(runNavSync).not.toHaveBeenCalled();
  });

  it('limits each entity on its own: a vendor sync does not block a brand sync', async () => {
    spyRunNavSync();
    const caller = await createCallerAs('admin');

    await expect(caller.integrations.nav.sync.run({ entity: 'vendor' })).resolves.toEqual(ANSWER);
    await expect(caller.integrations.nav.sync.run({ entity: 'brand' })).resolves.toEqual(ANSWER);
    await expect(caller.integrations.nav.sync.run({ entity: 'vendor' })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
  });

  it('runs and releases the lock when it is free', async () => {
    const runNavSync = spyRunNavSync();
    const caller = await createCallerAs('admin');

    await expect(caller.integrations.nav.sync.run({ entity: 'vendor' })).resolves.toEqual(ANSWER);
    expect(runNavSync).toHaveBeenCalledOnce();
    expect(await prisma.schedulerLock.count()).toBe(0);
  });

  it('leaves the scheduled cadence as it was: a manual run records no attempt (#311)', async () => {
    spyRunNavSync();
    const lastSyncAt = new Date('2026-01-01T00:00:00Z');
    await prisma.navSyncFilter.create({
      data: { entity: 'vendor', mode: 'all', navNos: [], autoSyncEnabled: true, intervalMinutes: 60, lastSyncAt },
    });
    const caller = await createCallerAs('admin');

    await expect(caller.integrations.nav.sync.run({ entity: 'vendor' })).resolves.toEqual(ANSWER);
    expect(await prisma.navSyncFilter.findUnique({ where: { entity: 'vendor' } })).toMatchObject({ lastSyncAt });
  });

  it('audits every per-entity count, none redacted', async () => {
    const now = new Date();
    vi.spyOn(nav, 'getNavDbConfig').mockResolvedValue({} as nav.NavDbConfig);
    vi.spyOn(nav, 'runNavSync').mockResolvedValue({
      startedAt: now,
      completedAt: now,
      result: { entity: 'brand', upserted: 3, unlinked: 2, errors: 4, skipped: 1, filterMode: 'ALL' },
    } as never); // Only the fields the procedure reads.
    const caller = await createCallerAs('admin');

    await caller.integrations.nav.sync.run({ entity: 'brand' });

    const [row] = await prisma.auditLog.findMany({ where: { action: 'NAV_SYNC_RUN' } });
    expect(row?.metadata).toMatchObject({ results: [{ entity: 'brand', upserted: 3, unlinked: 2, errors: 4, skipped: 1 }] });
  });

  it('answers a failed sync as a failure, audits it and releases the lock', async () => {
    vi.spyOn(nav, 'getNavDbConfig').mockResolvedValue({} as nav.NavDbConfig); // read before the budget
    vi.spyOn(nav, 'runNavSync').mockRejectedValue(new Error('ECONNREFUSED'));
    const caller = await createCallerAs('admin');

    await expect(caller.integrations.nav.sync.run({ entity: 'brand' })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Sincronizzazione NAV non riuscita: verifica connessione e company',
    });
    const [row] = await prisma.auditLog.findMany({ where: { action: 'NAV_SYNC_RUN' } });
    expect(row).toMatchObject({ result: 'FAILURE', metadata: { results: [{ entity: 'brand' }] } });
    expect(await prisma.schedulerLock.count()).toBe(0);
  });

  it('answers a lock it could not take as an internal fault, not as a NAV failure', async () => {
    vi.spyOn(nav, 'getNavDbConfig').mockResolvedValue({} as nav.NavDbConfig); // read before the budget
    vi.spyOn(schedulerLock, 'runManually').mockResolvedValue(null);
    const caller = await createCallerAs('admin');

    await expect(caller.integrations.nav.sync.run({ entity: 'brand' })).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
    expect(await prisma.auditLog.count({ where: { action: 'NAV_SYNC_RUN' } })).toBe(0);
  });
});
