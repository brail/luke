/**
 * Integration tests for `withSchedulerLock` (apps/api/src/lib/schedulerLock.ts).
 *
 * A real Prisma table is needed (`scheduler_locks`, conditional upsert via raw SQL):
 * mocking `prisma.$queryRaw` would only test that the query gets called, not that
 * mutual exclusion actually works — hence the integration tier, not unit.
 */

import Fastify from 'fastify';
import pino from 'pino';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { closeAll, resetShutdownForTests } from '../src/lib/gracefulShutdown';
import { rootLogger } from '../src/lib/logger';
import { LOCK_RENEW_EVERY_MS, withSchedulerLock } from '../src/lib/schedulerLock';

import { setupTestDb } from './helpers';

describe('withSchedulerLock', () => {
  let testPrisma: Awaited<ReturnType<typeof setupTestDb>>;

  beforeEach(async () => {
    testPrisma = await setupTestDb();
  });

  it('runs the tick when no other lock is present', async () => {
    const tick = vi.fn(async () => 'done');

    const result = await withSchedulerLock(testPrisma, 'backup', tick)();

    expect(result).toBe('done');
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it("skips the tick if another instance already holds the lock (not expired)", async () => {
    await testPrisma.schedulerLock.create({
      data: { name: 'backup', heldBy: 'other-instance', expiresAt: new Date(Date.now() + 60_000) },
    });

    const tick = vi.fn(async () => 'done');
    const result = await withSchedulerLock(testPrisma, 'backup', tick)();

    // undefined distinguishes "skipped" from "the tick returned undefined" — here the only
    // way this can happen is if lock acquisition failed.
    expect(result).toBeUndefined();
    expect(tick).not.toHaveBeenCalled();

    // Also verify against the DB, not just the result: the lock held by 'other-instance'
    // must not have been overwritten by the failed attempt.
    const row = await testPrisma.schedulerLock.findUniqueOrThrow({ where: { name: 'backup' } });
    expect(row.heldBy).toBe('other-instance');
  });

  it("reacquires the lock if the existing one has expired (another instance crashed)", async () => {
    await testPrisma.schedulerLock.create({
      data: { name: 'backup', heldBy: 'crashed-instance', expiresAt: new Date(Date.now() - 1000) },
    });

    const tick = vi.fn(async () => 'done');
    const result = await withSchedulerLock(testPrisma, 'backup', tick)();

    expect(result).toBe('done');
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it('releases the lock right after a successful tick, without waiting for the TTL', async () => {
    await withSchedulerLock(testPrisma, 'backup', vi.fn(async () => 'done'))();

    // If release weren't explicit, this second call would find
    // expiresAt still in the future (TTL 15 min) and would be skipped.
    const tick2 = vi.fn(async () => 'done');
    const result = await withSchedulerLock(testPrisma, 'backup', tick2)();

    expect(result).toBe('done');
    expect(tick2).toHaveBeenCalledTimes(1);
  });

  it('releases the lock even if the tick throws', async () => {
    const failingTick = vi.fn(async () => { throw new Error('boom'); });
    await expect(withSchedulerLock(testPrisma, 'backup', failingTick)()).rejects.toThrow('boom');

    const tick2 = vi.fn(async () => 'done');
    const result = await withSchedulerLock(testPrisma, 'backup', tick2)();

    expect(result).toBe('done');
    expect(tick2).toHaveBeenCalledTimes(1);
  });

  it('skips a tick while this process still runs one that outlived the TTL', async () => {
    let finishFirst!: () => void;
    const first = withSchedulerLock(testPrisma, 'backup', () => new Promise<void>(resolve => { finishFirst = resolve; }))();
    await vi.waitFor(() => expect(finishFirst).toBeDefined());
    await testPrisma.schedulerLock.update({ where: { name: 'backup' }, data: { expiresAt: new Date(Date.now() - 1000) } });

    // Re-acquiring the lapsed row here would put it under the same instance id, and the first
    // tick's release would then delete it while this one still runs.
    const second = vi.fn(async () => 'done');
    expect(await withSchedulerLock(testPrisma, 'backup', second)()).toBeUndefined();
    expect(second).not.toHaveBeenCalled();

    finishFirst();
    await first;
    expect(await withSchedulerLock(testPrisma, 'backup', second)()).toBe('done');
  });

  describe('lease renewal while the tick runs (#107)', () => {
    // Only the renewal interval is faked: Prisma's own timers and `Date` stay real.
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** Starts a tick that runs until `finish` is called, once this process holds the lock. */
    async function startLongTick() {
      let finish!: () => void;
      const running = withSchedulerLock(testPrisma, 'backup', () => new Promise<void>(resolve => { finish = resolve; }))();
      await vi.waitFor(() => expect(finish).toBeDefined());
      return { running, finish: () => finish() };
    }

    /** Fires one renewal and waits for its statement to settle. */
    async function renewOnce() {
      const statements = vi.spyOn(testPrisma, '$executeRaw');
      await vi.advanceTimersByTimeAsync(LOCK_RENEW_EVERY_MS);
      await vi.waitFor(() => expect(statements).toHaveBeenCalled());
      await statements.mock.results[0]?.value;
      statements.mockRestore();
    }

    it('pushes expiresAt forward, then releases the row when the tick ends', async () => {
      const { running, finish } = await startLongTick();
      // As if most of the TTL had already gone by.
      await testPrisma.schedulerLock.update({ where: { name: 'backup' }, data: { expiresAt: new Date(Date.now() + 1000) } });

      await renewOnce();

      const row = await testPrisma.schedulerLock.findUniqueOrThrow({ where: { name: 'backup' } });
      expect(row.expiresAt.getTime()).toBeGreaterThan(Date.now() + 10 * 60_000);
      finish();
      await running;
      expect(await testPrisma.schedulerLock.count()).toBe(0);
    });

    it('neither renews nor deletes a lease another holder took mid-run', async () => {
      const { running, finish } = await startLongTick();
      const theirs = new Date(Date.now() + 60_000);
      await testPrisma.schedulerLock.update({ where: { name: 'backup' }, data: { heldBy: 'other-instance', expiresAt: theirs } });

      await renewOnce();
      finish();
      await running;

      const row = await testPrisma.schedulerLock.findUniqueOrThrow({ where: { name: 'backup' } });
      expect(row).toMatchObject({ heldBy: 'other-instance', expiresAt: theirs });
    });
  });

  it('locks on different names are independent (per-entity nav-sync runs do not serialize each other)', async () => {
    await testPrisma.schedulerLock.create({
      data: { name: 'nav-sync:vendor', heldBy: 'other-instance', expiresAt: new Date(Date.now() + 60_000) },
    });

    // A plausible bug: using a single 'nav-sync' key shared across entities
    // instead of the per-entity name — this test would fail in that case, because
    // 'nav-sync:brand' would be blocked by the lock held on 'nav-sync:vendor'.
    const tick = vi.fn(async () => 'done');
    const result = await withSchedulerLock(testPrisma, 'nav-sync:brand', tick)();

    expect(result).toBe('done');
    expect(tick).toHaveBeenCalledTimes(1);
  });
});

describe('withSchedulerLock at shutdown and on a skip (#347)', () => {
  let testPrisma: Awaited<ReturnType<typeof setupTestDb>>;

  beforeEach(async () => {
    testPrisma = await setupTestDb();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetShutdownForTests();
  });

  it('the shutdown waits for a run still going', async () => {
    let finish!: () => void;
    const running = withSchedulerLock(testPrisma, 'kimo-sync', () => new Promise<void>(resolve => { finish = resolve; }))();
    await vi.waitFor(() => expect(finish).toBeDefined());

    const started = Date.now();
    const closing = closeAll({ fastify: Fastify({ logger: false }), prisma: testPrisma, shutdownTelemetry: async () => {} });
    setTimeout(() => finish(), 300);

    await expect(closing).resolves.toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    await running;
  });

  it('logs a tick skipped for a lock another instance holds, once per name, with the holder', async () => {
    // Every module logs through a child of the root logger, which shares its destination.
    const destination = (rootLogger as unknown as Record<symbol, { write: (line: string) => void }>)[pino.symbols.streamSym]; // pino keeps it under this symbol
    const write = vi.spyOn(destination, 'write');
    await testPrisma.schedulerLock.create({
      data: { name: 'retention-sweep', heldBy: 'other-instance', expiresAt: new Date(Date.now() + 60_000) },
    });

    await withSchedulerLock(testPrisma, 'retention-sweep', vi.fn(async () => 'done'))();
    await withSchedulerLock(testPrisma, 'retention-sweep', vi.fn(async () => 'done'))();

    const skips = write.mock.calls
      .map(([line]) => JSON.parse(line) as { level: number; name?: string; heldBy?: string })
      .filter(line => line.name === 'retention-sweep');
    expect(skips).toHaveLength(1);
    expect(skips[0]).toMatchObject({ level: pino.levels.values.warn, heldBy: 'other-instance' });
  });
});
