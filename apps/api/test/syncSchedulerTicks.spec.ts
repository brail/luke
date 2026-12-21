/**
 * The NAV, KIMO and portafoglio sync schedulers log a tick or a sync that cannot start — the
 * maintenance check or the scheduler lock failing because the database is down — and keep
 * ticking: an unhandled rejection would stop the process (#87). A KIMO or portafoglio sync that
 * returns an error, rather than throwing one, reaches the admins too (#147), and either failure is
 * recorded on the replica's state row for the readers (#319); a completed run and a run that never
 * started record nothing. While a NAV settings change holds the pool gate, a tick starts no sync and
 * takes no lock (#107).
 *
 * Mocked: the maintenance guard and the scheduler lock, each with a check the test can fail;
 * configuration; the NAV package (the sync itself); the admin notification.
 */

import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PrismaClient } from '@luke/db';
import { getPool, runNavSync, syncKimoNow, syncPortafoglioNow } from '@luke/nav';

import { registerKimoSyncScheduler, triggerKimoSyncNow } from '../src/lib/kimoSyncScheduler';
import { resetScheduledNavWarningsForTests } from '../src/lib/navConfig';
import { pauseNavPool, resumeNavPool } from '../src/lib/navPoolGate';
import { registerNavSyncScheduler } from '../src/lib/navSyncScheduler';
import { registerPortafoglioSyncScheduler, triggerPortafoglioSyncNow } from '../src/lib/portafoglioSyncScheduler';

const { maintenanceCheck, lockCheck, notifyAdmins, syncEnabled, InvalidStoredConfigError, navDbConfig, NavConfigIncompleteError } = vi.hoisted(() => ({
  syncEnabled: vi.fn(async (): Promise<boolean> => true),
  InvalidStoredConfigError: class InvalidStoredConfigError extends Error {},
  navDbConfig: vi.fn(async (): Promise<unknown> => ({ company: 'C' })),
  NavConfigIncompleteError: class NavConfigIncompleteError extends Error {
    constructor(readonly invalidKey?: string) {
      super('incomplete');
    }
  },
  maintenanceCheck: vi.fn(async () => false),
  // Resolves `'busy'` for a lock another run holds: the manual trigger then never reaches the run.
  lockCheck: vi.fn(async (): Promise<unknown> => undefined),
  notifyAdmins: vi.fn(async () => {}),
}));

vi.mock('../src/lib/notifications', () => ({
  SYSTEM_FAILURE_DEDUP_MS: 0,
  notifyAdmins,
  notifyDeduped: (_prisma: unknown, _key: string, _ms: number, send: () => Promise<unknown>) => send(),
}));

vi.mock('../src/lib/maintenanceMode', () => ({
  guardMaintenance: (_prisma: unknown, _name: string, tick: () => Promise<void>) => async () => {
    if (await maintenanceCheck()) return;
    await tick();
  },
}));
vi.mock('../src/lib/schedulerLock', () => ({
  // `'busy'` here stands for a lock held elsewhere or a restore's claim: the run does not start.
  withSchedulerLock: (_prisma: unknown, _name: string, run: () => Promise<unknown>) => async () =>
    (await lockCheck()) === 'busy' ? undefined : run(),
  runManually: async (_prisma: unknown, _name: string, run: () => Promise<unknown>) =>
    (await lockCheck()) === 'busy' ? 'busy' : run(),
}));
vi.mock('../src/lib/configManager', () => ({
  getConfig: vi.fn(async () => 'nav.example'),
  // Only `integrations.nav.syncEnabled` is read through it.
  getStoredConfigOrDefault: syncEnabled,
  InvalidStoredConfigError,
}));
vi.mock('@luke/nav', () => ({
  closePool: vi.fn(),
  getNavDbConfig: navDbConfig,
  NavConfigIncompleteError,
  getPool: vi.fn(async () => ({})),
  KIMO_STATE_TABLE: 'nav_kimo_sales_header',
  PORTAFOGLIO_STATE_TABLE: 'nav_pf_sales_header',
  runNavSync: vi.fn(async () => ({ result: { skipped: true }, startedAt: new Date(), completedAt: new Date() })),
  syncKimoNow: vi.fn(async () => ({})),
  syncPortafoglioNow: vi.fn(async () => ({})),
}));

const TICK_MS = 60_000;

const SCHEDULERS = [
  { name: 'NAV', register: registerNavSyncScheduler, sync: runNavSync },
  { name: 'KIMO', register: registerKimoSyncScheduler, sync: syncKimoNow },
  { name: 'portafoglio', register: registerPortafoglioSyncScheduler, sync: syncPortafoglioNow },
] as const;

describe.each(SCHEDULERS)('$name sync scheduler', ({ register, sync }) => {
  let fastify: ReturnType<typeof Fastify>;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    resetScheduledNavWarningsForTests();
    fastify = Fastify();
  });
  afterEach(async () => {
    await fastify.close();
    vi.useRealTimers();
  });

  it('logs a tick and a sync that cannot start, then syncs on the next tick', async () => {
    // Only the calls the schedulers make; `intervalMinutes: 0` makes every tick due.
    const prisma = {
      navSyncFilter: {
        findUnique: async () => ({ autoSyncEnabled: true, intervalMinutes: 0 }),
        update: async () => ({}),
      },
      navPfSyncState: { findUnique: async () => null },
    } as unknown as PrismaClient;
    const logError = vi.spyOn(fastify.log, 'error');
    register(fastify, prisma);

    maintenanceCheck.mockRejectedValueOnce(new Error('database down'));
    await fastify.ready(); // first tick: the maintenance check fails
    await vi.waitFor(() => expect(logError).toHaveBeenCalledTimes(1));

    lockCheck.mockRejectedValue(new Error('database down')); // for every sync of the tick (NAV has several)
    await vi.advanceTimersByTimeAsync(TICK_MS);
    await vi.waitFor(() => expect(logError.mock.calls.length).toBeGreaterThan(1));
    expect(sync).not.toHaveBeenCalled();

    lockCheck.mockResolvedValue(undefined); // the database is back
    await vi.advanceTimersByTimeAsync(TICK_MS);
    await vi.waitFor(() => expect(sync).toHaveBeenCalled());
  });

  // #364: the host is set and another NAV field is missing: a setting to finish, not a failed sync.
  // Every due tick used to record a replica failure and tell the admins the sync failed; now one
  // warning and one notice that the scheduled syncs are suspended (owner, 2026-12-21).
  it('skips a due run while the NAV configuration is incomplete, warning and telling the admins once', async () => {
    const upsert = vi.fn(async () => ({}));
    // Only the calls the schedulers make; `intervalMinutes: 0` makes every tick due.
    const prisma = {
      navSyncFilter: { findUnique: async () => ({ autoSyncEnabled: true, intervalMinutes: 0 }), update: async () => ({}) },
      navPfSyncState: { findUnique: async () => null, upsert },
    } as unknown as PrismaClient;
    navDbConfig.mockRejectedValue(new NavConfigIncompleteError()); // a field missing
    const logWarn = vi.spyOn(fastify.log, 'warn');
    register(fastify, prisma);
    try {
      await fastify.ready(); // first tick
      await vi.advanceTimersByTimeAsync(TICK_MS); // second tick
      await vi.waitFor(() => expect(navDbConfig.mock.calls.length).toBeGreaterThan(1));

      expect(sync).not.toHaveBeenCalled();
      expect(upsert).not.toHaveBeenCalled();
      expect(notifyAdmins).toHaveBeenCalledOnce();
      expect(notifyAdmins).toHaveBeenCalledWith(prisma, expect.objectContaining({ title: 'Sincronizzazioni NAV sospese' }));
      expect(logWarn).toHaveBeenCalledTimes(1);
    } finally {
      navDbConfig.mockResolvedValue({ company: 'C' });
    }
  });

  it('tells the admins at the next skip when the notice could not be sent', async () => {
    const prisma = {
      navSyncFilter: { findUnique: async () => ({ autoSyncEnabled: true, intervalMinutes: 0 }), update: async () => ({}) },
      navPfSyncState: { findUnique: async () => null, upsert: async () => ({}) },
    } as unknown as PrismaClient; // Only the calls the schedulers make.
    navDbConfig.mockRejectedValue(new NavConfigIncompleteError()); // a field missing
    notifyAdmins.mockRejectedValueOnce(new Error('database down'));
    register(fastify, prisma);
    try {
      await fastify.ready(); // first tick: the notice fails
      await vi.advanceTimersByTimeAsync(TICK_MS); // second tick: sent
      await vi.waitFor(() => expect(notifyAdmins).toHaveBeenCalledTimes(2));
    } finally {
      navDbConfig.mockResolvedValue({ company: 'C' });
    }
  });

  // A stored value its schema refuses is a broken setting, not an unfinished one: the run reports it.
  it('still runs, and lets the run report it, when a stored NAV value is invalid', async () => {
    const prisma = {
      navSyncFilter: { findUnique: async () => ({ autoSyncEnabled: true, intervalMinutes: 0 }), update: async () => ({}) },
      navPfSyncState: { findUnique: async () => null, upsert: async () => ({}) },
    } as unknown as PrismaClient; // Only the calls the schedulers make.
    navDbConfig.mockRejectedValueOnce(new NavConfigIncompleteError('integrations.nav.port'));
    register(fastify, prisma);

    await fastify.ready(); // first tick: the check refuses the port, the run starts anyway
    await vi.waitFor(() => expect(lockCheck).toHaveBeenCalled());
  });

  it('runs no sync while a NAV settings change holds the gate, and runs it at the next tick', async () => {
    // Only the calls the schedulers make.
    const prisma = {
      navSyncFilter: {
        findUnique: async () => ({ autoSyncEnabled: true, intervalMinutes: 60 }),
        update: async () => ({}),
      },
      navPfSyncState: { findUnique: async () => null },
    } as unknown as PrismaClient;
    register(fastify, prisma);
    expect(await pauseNavPool()).toBe(true); // nothing running: closes at once
    try {
      await fastify.ready(); // first tick
      await vi.advanceTimersByTimeAsync(0);
      expect(lockCheck).not.toHaveBeenCalled();
      expect(sync).not.toHaveBeenCalled();
    } finally {
      resumeNavPool();
    }

    // The skipped run did not start the hour: it runs at the next tick.
    await vi.advanceTimersByTimeAsync(TICK_MS);
    await vi.waitFor(() => expect(sync).toHaveBeenCalled());
  });
});

describe('NAV sync scheduler with the global switch off', () => {
  afterEach(() => {
    syncEnabled.mockResolvedValue(true);
    vi.useRealTimers();
  });

  it.each([
    ['reads false', () => syncEnabled.mockResolvedValue(false)],
    ['holds an invalid stored value', () => syncEnabled.mockRejectedValue(new InvalidStoredConfigError())],
  ])('syncs nothing while integrations.nav.syncEnabled %s', async (_case, arrange) => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    arrange();
    const fastify = Fastify();
    const prisma = {
      navSyncFilter: { findUnique: async () => ({ autoSyncEnabled: true, intervalMinutes: 0 }), update: async () => ({}) },
    } as unknown as PrismaClient; // Only the calls the scheduler makes.
    const logDebug = vi.spyOn(fastify.log, 'debug');
    registerNavSyncScheduler(fastify, prisma);

    await fastify.ready(); // first tick
    await vi.waitFor(() =>
      expect(logDebug).toHaveBeenCalledWith('NAV sync scheduler: sync disabled globally, tick skipped')
    );

    expect(syncEnabled).toHaveBeenCalledWith(prisma, 'integrations.nav.syncEnabled');
    expect(runNavSync).not.toHaveBeenCalled();
    await fastify.close();
  });
});

describe('a sync that returns an error', () => {
  // No automatic sync: the first tick finds no schedule, so only the manual trigger runs one.
  const upsert = vi.fn(async (_args: unknown) => ({}));
  const prisma = { navSyncFilter: { findUnique: async () => null }, navPfSyncState: { upsert } } as unknown as PrismaClient;
  let fastify: ReturnType<typeof Fastify>;
  beforeEach(() => {
    vi.clearAllMocks();
    fastify = Fastify();
  });
  afterEach(async () => {
    await fastify.close();
  });

  /** The failure recorded on a state row: its table and a `failedAt`, nothing else. */
  const failureRecorded = (tableName: string) =>
    expect(upsert).toHaveBeenCalledWith({
      where: { tableName },
      create: { tableName, failedAt: expect.any(Date) },
      update: { failedAt: expect.any(Date) },
    });

  const REPLICAS = [
    {
      name: 'KIMO', table: 'nav_kimo_sales_header', register: registerKimoSyncScheduler, trigger: triggerKimoSyncNow,
      returnsError: () => vi.mocked(syncKimoNow).mockResolvedValueOnce({ stats: [], totalDurationMs: 1, error: 'a table failed' }),
    },
    {
      name: 'portafoglio', table: 'nav_pf_sales_header', register: registerPortafoglioSyncScheduler, trigger: triggerPortafoglioSyncNow,
      returnsError: () => vi.mocked(syncPortafoglioNow).mockResolvedValueOnce({ stats: [], totalDurationMs: 1, seasonCodes: [], error: 'a table failed' }),
    },
  ] as const;

  describe.each(REPLICAS)('$name run outcome (#319)', ({ table, register, trigger, returnsError }) => {
    beforeEach(async () => {
      register(fastify, prisma);
      await fastify.ready();
    });

    it('records a returned error', async () => {
      returnsError();
      await trigger();
      failureRecorded(table);
    });

    // A thrown run is a failed run, as a failed table is: it used to come back as `null`, which the
    // manual sync answered as "NAV not configured" (#362).
    it('records a throw before the sync (NAV unreachable) and returns it as a failed run', async () => {
      vi.mocked(getPool).mockRejectedValueOnce(new Error('ECONNREFUSED'));
      expect(await trigger()).toMatchObject({ stats: [], error: 'The sync threw: see the log' });
      failureRecorded(table);
      expect(notifyAdmins).toHaveBeenCalledWith(prisma, expect.objectContaining({ message: 'ECONNREFUSED' }));
    });

    it('still notifies the admins when the failure cannot be recorded', async () => {
      upsert.mockRejectedValueOnce(new Error('database down'));
      returnsError();
      expect(await trigger()).toMatchObject({ error: 'a table failed' });
      expect(notifyAdmins).toHaveBeenCalledWith(prisma, expect.objectContaining({ message: 'a table failed' }));
    });

    it('records nothing for a run with no error', async () => {
      await trigger();
      expect(upsert).not.toHaveBeenCalled();
    });

    it('records nothing for a run that never started (lock busy)', async () => {
      lockCheck.mockResolvedValueOnce('busy');
      expect(await trigger()).toBe('busy');
      expect(upsert).not.toHaveBeenCalled();
    });
  });

  it('KIMO notifies the admins', async () => {
    registerKimoSyncScheduler(fastify, prisma);
    await fastify.ready();
    vi.mocked(syncKimoNow).mockResolvedValueOnce({ stats: [], totalDurationMs: 1, error: 'a table failed' });

    await triggerKimoSyncNow();

    expect(notifyAdmins).toHaveBeenCalledWith(prisma, expect.objectContaining({ title: 'KIMO sync fallito', message: 'a table failed' }));
  });

  it('NAV records the failure of an entity that throws and notifies the admins', async () => {
    const update = vi.fn(async () => ({}));
    // Only the calls the scheduler makes; `intervalMinutes: 0` makes every entity due.
    const due = { navSyncFilter: { findUnique: async () => ({ autoSyncEnabled: true, intervalMinutes: 0 }), update } } as unknown as PrismaClient;
    vi.mocked(runNavSync).mockRejectedValueOnce(new Error('ECONNREFUSED'));
    registerNavSyncScheduler(fastify, due);
    await fastify.ready();

    await vi.waitFor(() =>
      expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ lastSyncStatus: 'FAILURE' }) })),
    );
    expect(notifyAdmins).toHaveBeenCalledWith(due, expect.objectContaining({ message: 'ECONNREFUSED' }));
  });

  it('portafoglio notifies the admins', async () => {
    registerPortafoglioSyncScheduler(fastify, prisma);
    await fastify.ready();
    vi.mocked(syncPortafoglioNow).mockResolvedValueOnce({ stats: [], totalDurationMs: 1, seasonCodes: [], error: 'a table failed' });

    await triggerPortafoglioSyncNow();

    expect(notifyAdmins).toHaveBeenCalledWith(prisma, expect.objectContaining({ title: 'Portafoglio sync fallito', message: 'a table failed' }));
  });

  it('portafoglio runs the reconciliation in its default mode, which only counts (#124 b)', async () => {
    registerPortafoglioSyncScheduler(fastify, prisma);
    await fastify.ready();

    await triggerPortafoglioSyncNow();

    expect(vi.mocked(syncPortafoglioNow).mock.calls.at(-1)).toHaveLength(4);
  });
});

describe.each(SCHEDULERS)('$name sync cadence from the stored last attempt (#311)', ({ register, sync }) => {
  /** The last attempt the database holds: a master-data entity's `lastSyncAt`, a replica header's `failedAt`. */
  let lastAttempt: Date | null;
  // Only the calls the schedulers make; an hour-long interval.
  const prisma = {
    navSyncFilter: {
      findUnique: async () => ({ autoSyncEnabled: true, intervalMinutes: 60, lastSyncAt: lastAttempt }),
      update: async () => ({}),
    },
    navPfSyncState: { findUnique: async () => ({ lastSyncedAt: null, failedAt: lastAttempt }) },
  } as unknown as PrismaClient;
  let fastify: ReturnType<typeof Fastify>;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    fastify = Fastify();
    lastAttempt = null;
  });
  afterEach(async () => {
    lockCheck.mockResolvedValue(undefined);
    await fastify.close();
    vi.useRealTimers();
  });

  /** Starts the scheduler: its first tick runs on ready. */
  const start = async () => {
    register(fastify, prisma);
    await fastify.ready();
  };
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

  it('syncs at once without a stored attempt', async () => {
    await start();
    await vi.waitFor(() => expect(sync).toHaveBeenCalled());
  });

  it('starts nothing in a new process inside the interval of a stored failed attempt, then syncs when it ends', async () => {
    lastAttempt = minutesAgo(10);
    await start();
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(sync).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(49 * TICK_MS); // one interval after the attempt
    await vi.waitFor(() => expect(sync).toHaveBeenCalled());
  });

  it('syncs at the next tick when a restore brings back an older attempt', async () => {
    await start();
    await vi.waitFor(() => expect(sync).toHaveBeenCalled());
    lastAttempt = new Date(); // the run recorded itself
    vi.mocked(sync).mockClear();
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(sync).not.toHaveBeenCalled();

    lastAttempt = minutesAgo(365 * 24 * 60); // a backup taken a year ago
    await vi.advanceTimersByTimeAsync(TICK_MS);
    await vi.waitFor(() => expect(sync).toHaveBeenCalled());
  });

  it('counts a stored attempt in the future as due', async () => {
    lastAttempt = minutesAgo(-24 * 60);
    await start();
    await vi.waitFor(() => expect(sync).toHaveBeenCalled());
  });

  it('syncs at the next tick after a tick the lock kept out (a restore)', async () => {
    lockCheck.mockResolvedValue('busy');
    await start();
    await vi.waitFor(() => expect(lockCheck).toHaveBeenCalled());
    expect(sync).not.toHaveBeenCalled();

    lockCheck.mockResolvedValue(undefined);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    await vi.waitFor(() => expect(sync).toHaveBeenCalled());
  });
});
