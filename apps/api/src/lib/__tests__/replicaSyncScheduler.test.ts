/**
 * The lifecycle of the two replica schedulers: hooks, start and stop, a manual run without a NAV
 * connection. When a tick syncs, a tick that fails and what a run records are in
 * `test/syncSchedulerTicks.spec.ts`; the lock, against a real table, in the integration specs.
 */

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import type { PrismaClient } from '@luke/db';

import { isKimoSyncRunning, registerKimoSyncScheduler, triggerKimoSyncNow } from '../kimoSyncScheduler';
import { isPortafoglioSyncRunning, registerPortafoglioSyncScheduler, triggerPortafoglioSyncNow } from '../portafoglioSyncScheduler';

import type { FastifyInstance } from 'fastify';

// Here the lock only runs what it wraps.
vi.mock('../schedulerLock', () => ({
  withSchedulerLock: (_prisma: unknown, _name: string, run: () => Promise<unknown>) => () => run(),
  runManually: (_prisma: unknown, _name: string, run: () => Promise<unknown>) => run(),
}));

const fastify = () => {
  const hooks: Record<string, () => Promise<void>> = {};
  const log = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
  const app = { addHook: (name: string, hook: () => Promise<void>) => { hooks[name] = hook; }, log };
  // Only what the scheduler uses: the two hooks and the logger.
  return { app: app as unknown as FastifyInstance, hooks, log };
};

// Only the AppConfig read, which every path below reaches first.
const findConfig = vi.fn();
const prisma = { appConfig: { findUnique: findConfig } } as unknown as PrismaClient;

beforeEach(() => {
  vi.useFakeTimers();
  findConfig.mockReset().mockResolvedValue(null);
});
afterEach(() => vi.useRealTimers());

describe.each([
  { name: 'Portafoglio', register: registerPortafoglioSyncScheduler, trigger: triggerPortafoglioSyncNow, isRunning: isPortafoglioSyncRunning, failed: { stats: [], seasonCodes: [] } },
  { name: 'Kimo', register: registerKimoSyncScheduler, trigger: triggerKimoSyncNow, isRunning: isKimoSyncRunning, failed: { stats: [] } },
])('$name sync scheduler', ({ name, register, trigger, isRunning, failed }) => {
  it('ticks every minute from onReady to preClose', async () => {
    const { app, hooks, log } = fastify();
    register(app, prisma);
    expect(findConfig).not.toHaveBeenCalled();

    await hooks.onReady();
    await vi.advanceTimersByTimeAsync(0);
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining(`${name} sync scheduler: started`));
    const perTick = findConfig.mock.calls.length;
    expect(perTick).toBeGreaterThan(0);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(findConfig).toHaveBeenCalledTimes(perTick * 2);

    await hooks.preClose();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(findConfig).toHaveBeenCalledTimes(perTick * 2);
    expect(log.info).toHaveBeenLastCalledWith(`${name} sync scheduler: stopped`);
  });

  it('closes without having started', async () => {
    const { app, hooks } = fastify();
    register(app, prisma);

    await expect(hooks.preClose()).resolves.toBeUndefined();
  });

  it('a manual run without a NAV connection is a failed run, never a throw nor null (#362)', async () => {
    register(fastify().app, prisma);

    const run = trigger();
    expect(isRunning()).toBe(true);

    expect(await run).toEqual({ ...failed, totalDurationMs: expect.any(Number), error: 'The sync threw: see the log' });
    expect(isRunning()).toBe(false);
  });
});

it('a running sync of one replica does not mark the other as running', async () => {
  registerPortafoglioSyncScheduler(fastify().app, prisma);
  registerKimoSyncScheduler(fastify().app, prisma);

  const run = triggerPortafoglioSyncNow();

  expect([isPortafoglioSyncRunning(), isKimoSyncRunning()]).toEqual([true, false]);
  await run;
});
