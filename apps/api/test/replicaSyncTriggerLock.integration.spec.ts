/**
 * A manual replica sync (`sales.statistics.{portafoglio,kimo}.triggerSync`) takes the scheduled
 * sync's lock, so it never overlaps a run on another API instance (#107, owner #123 b).
 *
 * Before, only the scheduler's tick took `withSchedulerLock`; the manual trigger called the
 * runner directly, guarded by an in-process flag alone.
 */

import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PrismaClient } from '@luke/db';
import * as nav from '@luke/nav';

import { registerKimoSyncScheduler } from '../src/lib/kimoSyncScheduler';
import { registerPortafoglioSyncScheduler } from '../src/lib/portafoglioSyncScheduler';

import { createCallerAs, setupTestDb } from './helpers';

let prisma: PrismaClient;

beforeEach(async () => {
  prisma = await setupTestDb();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const REPLICAS = [
  {
    name: 'portafoglio',
    lock: 'portafoglio-sync',
    register: registerPortafoglioSyncScheduler,
    spySync: (hold = Promise.resolve()) =>
      vi.spyOn(nav, 'syncPortafoglioNow').mockImplementation(async () => {
        await hold;
        return { stats: [], totalDurationMs: 0, seasonCodes: [] };
      }),
    trigger: async () => (await createCallerAs('admin')).sales.statistics.portafoglio.triggerSync(),
  },
  {
    name: 'KIMO',
    lock: 'kimo-sync',
    register: registerKimoSyncScheduler,
    spySync: (hold = Promise.resolve()) =>
      vi.spyOn(nav, 'syncKimoNow').mockImplementation(async () => {
        await hold;
        return { stats: [], totalDurationMs: 0 };
      }),
    trigger: async () => (await createCallerAs('admin')).sales.statistics.kimo.triggerSync(),
  },
] as const;

describe.each(REPLICAS)('$name manual sync', ({ lock, register, spySync, trigger }) => {
  let fastify: ReturnType<typeof Fastify>;
  beforeEach(() => {
    // The runner reads its client from registration; the instance is never made ready, so no
    // timer starts.
    fastify = Fastify();
    register(fastify, prisma);
    vi.spyOn(nav, 'getNavDbConfig').mockResolvedValue({ company: 'C' } as nav.NavDbConfig);
    vi.spyOn(nav, 'getPool').mockResolvedValue({} as never); // never queried: the sync is mocked
  });
  afterEach(async () => {
    await fastify.close();
  });

  it('answers CONFLICT and does not sync while another instance holds the lock', async () => {
    const sync = spySync();
    await prisma.schedulerLock.create({
      data: { name: lock, heldBy: 'another-instance', expiresAt: new Date(Date.now() + 60_000) },
    });

    await expect(trigger()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(sync).not.toHaveBeenCalled();
  });

  it('answers CONFLICT to a second manual sync while the first still runs here', async () => {
    let finish!: () => void;
    const sync = spySync(new Promise<void>(resolve => { finish = resolve; }));
    const first = trigger();
    await vi.waitFor(() => expect(sync).toHaveBeenCalled());

    await expect(trigger()).rejects.toMatchObject({ code: 'CONFLICT' });
    finish();
    await first;
    expect(sync).toHaveBeenCalledOnce();
  });

  it('answers PRECONDITION_FAILED, not a bare 500, when the lock cannot be taken', async () => {
    const sync = spySync();
    vi.spyOn(prisma, '$queryRaw').mockRejectedValueOnce(new Error('database unreachable')); // the acquire

    await expect(trigger()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(sync).not.toHaveBeenCalled();
  });

  it('syncs and releases the lock when it is free', async () => {
    const sync = spySync();

    await trigger();

    expect(sync).toHaveBeenCalledOnce();
    expect(await prisma.schedulerLock.count()).toBe(0);
  });
});
