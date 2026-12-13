/**
 * A restore's admission (#311): its claim stops new work at once, waits up to a bound for the work
 * already running, and is refused (and released) when that work outlives the bound. Scheduled ticks
 * skip, manual runs answer the restore's CONFLICT, detached writers (`runInBackground`) neither start
 * nor queue during it, and backup work keeps refusing a restore at once.
 */

import { setImmediate } from 'timers/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PrismaClient } from '@luke/db';

import { backgroundWorkIdle, runInBackground } from '../src/lib/backgroundWork';
import {
  claimRestore,
  RESTORE_RUNNING,
  tryClaimBackupWork,
  tryClaimWork,
} from '../src/lib/backup/exclusion';
import { NAV_POOL_CLOSED, pauseNavPool, resumeNavPool, runOnNavPool } from '../src/lib/navPoolGate';
import { runManually, withSchedulerLock } from '../src/lib/schedulerLock';

import { createCallerWithIP, createTestUser, setupTestDb } from './helpers';

let prisma: PrismaClient;

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => (open = resolve));
  return { opened, open };
}

/** Whether `promise` has settled after the event loop has had a few turns. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(() => (done = true), () => (done = true));
  for (let i = 0; i < 5; i++) await setImmediate();
  return done;
}

const lockRows = (name: string) => prisma.schedulerLock.count({ where: { name } });

beforeEach(async () => {
  prisma = await setupTestDb();
});

afterEach(async () => {
  vi.useRealTimers();
  await backgroundWorkIdle();
});

describe('a restore and the work it waits for (#311)', () => {
  it('waits for a running pass, and a claim asked while it waits is refused, nested ones too', async () => {
    const held = gate();
    const started = gate();
    const pass = withSchedulerLock(prisma, 'google-readers', async () => {
      started.open();
      await held.opened;
      // A nested claim asked while the restore waits: no inherited admission.
      return tryClaimWork('google-sync:nested');
    })();
    await started.opened;

    const restoring = claimRestore();
    expect(await settled(restoring)).toBe(false);
    expect(tryClaimWork('kimo-sync')).toBe(RESTORE_RUNNING);

    held.open();
    expect(await pass).toBe(RESTORE_RUNNING);
    const release = await restoring;
    release();
  });

  it('is refused after its bound, releases its claim, and a tick runs again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const held = tryClaimWork('retention-sweep');
    if (typeof held === 'string') throw new Error(held);

    const restoring = claimRestore();
    const refused = expect(restoring).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('retention-sweep') });
    await vi.advanceTimersByTimeAsync(60_000);
    await refused;
    held();

    vi.useRealTimers();
    const tick = vi.fn(async () => 'ran');
    expect(await withSchedulerLock(prisma, 'retention-sweep', tick)()).toBe('ran');
  });

  it('backup work still refuses a restore at once', async () => {
    const backup = tryClaimBackupWork();
    if (typeof backup === 'string') throw new Error(backup);
    try {
      await expect(claimRestore()).rejects.toMatchObject({ code: 'CONFLICT' });
    } finally {
      backup();
    }
  });
});

describe('while a restore holds its claim (#311)', () => {
  let release: () => void;
  beforeEach(async () => {
    release = await claimRestore();
  });
  afterEach(() => release());

  it('a scheduled tick skips and touches no scheduler_locks row', async () => {
    const tick = vi.fn(async () => undefined);
    expect(await withSchedulerLock(prisma, 'google-readers', tick)()).toBeUndefined();
    expect(tick).not.toHaveBeenCalled();
    expect(await lockRows('google-readers')).toBe(0);
  });

  it('a manual run answers the restore\'s CONFLICT', async () => {
    const job = vi.fn(async () => 'synced');
    await expect(runManually(prisma, 'kimo-sync', job)).rejects.toMatchObject({ code: 'CONFLICT', message: RESTORE_RUNNING });
    expect(job).not.toHaveBeenCalled();
  });

  it('detached work does not start', async () => {
    const task = vi.fn(async () => undefined);
    runInBackground('asset-derivatives', task);
    await backgroundWorkIdle();
    expect(task).not.toHaveBeenCalled();
  });

  it('a password reset asked meanwhile writes no token and gets the usual answer', async () => {
    const { user } = await createTestUser('editor');
    const caller = await createCallerWithIP('10.31.0.1', null);

    await expect(caller.auth.requestPasswordReset({ email: user.email })).resolves.toBeDefined();
    await backgroundWorkIdle();

    expect(await prisma.userToken.count({ where: { userId: user.id } })).toBe(0);
  });
});

describe('detached work started before a restore (#311)', () => {
  it('delays the restore until it settles', async () => {
    const held = gate();
    runInBackground('asset-derivatives', () => held.opened);
    await setImmediate();

    const restoring = claimRestore();
    expect(await settled(restoring)).toBe(false);
    held.open();
    (await restoring)();
  });
});

describe('a closed NAV gate (#311)', () => {
  it('takes no claim: a restore asked meanwhile is not held', async () => {
    await pauseNavPool();
    try {
      const sync = vi.fn(async () => undefined);
      expect(await runOnNavPool(withSchedulerLock(prisma, 'kimo-sync', sync))).toBe(NAV_POOL_CLOSED);
      const restoring = claimRestore();
      expect(await settled(restoring)).toBe(true);
      (await restoring)();
    } finally {
      resumeNavPool();
    }
  });
});
