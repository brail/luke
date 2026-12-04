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

import { createCallerAs, setupTestDb } from './helpers';

let prisma: PrismaClient;

beforeEach(async () => {
  prisma = await setupTestDb();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** `runNavSync` spied on the package namespace: `appRouter` is loaded before any `vi.mock`. */
function spyRunNavSync() {
  const now = new Date();
  vi.spyOn(nav, 'getNavDbConfig').mockResolvedValue({} as nav.NavDbConfig); // read before the budget
  return vi.spyOn(nav, 'runNavSync').mockResolvedValue({ startedAt: now, completedAt: now, results: [] } as never);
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

    await expect(caller.integrations.nav.sync.run({ entity: 'vendor' })).resolves.toEqual({ results: [] });
    await expect(caller.integrations.nav.sync.run({ entity: 'brand' })).resolves.toEqual({ results: [] });
    await expect(caller.integrations.nav.sync.run({ entity: 'vendor' })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
  });

  it('runs and releases the lock when it is free', async () => {
    const runNavSync = spyRunNavSync();
    const caller = await createCallerAs('admin');

    await expect(caller.integrations.nav.sync.run({ entity: 'vendor' })).resolves.toEqual({ results: [] });
    expect(runNavSync).toHaveBeenCalledOnce();
    expect(await prisma.schedulerLock.count()).toBe(0);
  });

  it('audits every per-entity count, none redacted', async () => {
    const now = new Date();
    vi.spyOn(nav, 'getNavDbConfig').mockResolvedValue({} as nav.NavDbConfig);
    vi.spyOn(nav, 'runNavSync').mockResolvedValue({
      startedAt: now,
      completedAt: now,
      results: [{ entity: 'brand', upserted: 3, unlinked: 2, skipped: 1, filterMode: 'ALL' }],
    } as never); // Only the fields the procedure reads.
    const caller = await createCallerAs('admin');

    await caller.integrations.nav.sync.run({ entity: 'brand' });

    const [row] = await prisma.auditLog.findMany({ where: { action: 'NAV_SYNC_RUN' } });
    expect(row?.metadata).toMatchObject({ results: [{ entity: 'brand', upserted: 3, unlinked: 2, skipped: 1 }] });
  });
});
