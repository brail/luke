/**
 * Postgres-row-based leader lock for tick-based schedulers, so a second API instance
 * (horizontal scale-out) skips a tick instead of running it concurrently with another
 * instance's — prod runs a single API replica today, but nothing stops someone from setting
 * `replicas: 2` in Portainer. Within one process the wrapper also skips a tick while the previous
 * one for the same name is still running (`runningHere`).
 *
 * Same idiom as `EditLock` (row + `expiresAt`, no session/connection pinning needed — unlike a
 * Postgres advisory lock, which would require pinning one physical connection for the whole tick
 * duration, incompatible with tick internals that call `prisma.$transaction()` themselves).
 * Acquisition is one atomic `INSERT ... ON CONFLICT DO UPDATE ... WHERE` — a conditional upsert
 * isn't expressible via Prisma's `upsert()` (no WHERE on the update branch), hence the raw SQL
 * per CLAUDE.md's ORM policy exception for query shapes Prisma can't express.
 *
 * `expiresAt` is a crash-safety ceiling only: the normal path releases the lock explicitly in a
 * `finally` right after the tick completes (deleting the row, see `release`), so a slow tick never
 * blocks the next one — the TTL only matters if a process dies mid-tick without running that
 * `finally` (OOM, kill -9). While the tick runs, the holder renews it every third of the TTL, so a
 * job longer than the TTL (a full NAV replica re-read) keeps its exclusion (#107). A wrapped job must
 * therefore bound its own I/O (the NAV requests carry their `requestTimeout`): a job that hangs
 * keeps its lease for as long as its process lives — as it already kept `runningHere` before.
 */

import { randomUUID } from 'crypto';

import { Prisma } from '@luke/db';
import type { PrismaClient } from '@luke/db';

import { assertNoRestore, tryClaimWork } from './backup/exclusion';
import { rootLogger } from './logger';

import type { Entity } from './navSyncScheduler';

/** Crash-safety ceiling — see module docstring. Generous since normal-path release doesn't wait on it. */
const LOCK_TTL_MS = 15 * 60 * 1000;

/** How often a running holder pushes its `expiresAt` forward: three chances before the TTL lapses. */
export const LOCK_RENEW_EVERY_MS = LOCK_TTL_MS / 3;

const log = rootLogger.child({ module: 'scheduler-lock' });

/** One random id per process — identifies which instance holds each lock (informational + safe release). */
const INSTANCE_ID = randomUUID();

/**
 * Names this process is running a tick for. Most schedulers fire from a bare `setInterval`, so a tick
 * that outlives the TTL would otherwise start a second one here, which would re-acquire the expired
 * row under the same `INSTANCE_ID` — and the first tick's `release` would then delete its
 * successor's lock. With one tick per name per process, the instance id identifies the acquisition.
 */
const runningHere = new Set<SchedulerName>();

/**
 * One entry per tick-based scheduler in this directory that mutates shared state (not just a
 * local buffer flush). `nav-sync` has one lock per entity (vendor/brand/season sync independently
 * and can run concurrently with each other — a single shared name would serialize them even
 * within one process) — derived from `navSyncScheduler.ts`'s own `Entity` type rather than
 * listed out by hand, so a future entity added there can't silently miss a lock name here.
 * `google-sync` is the Google Calendar sweep; `google-sync:<seasonCalendarId>` is one calendar's
 * pass, taken by the sweep and by a change's own sync alike (#110). The bare `nav-sync` is only the
 * NAV tick's claim (`guardMaintenance`, #347): it takes no lock row.
 */
export type SchedulerName =
  | 'asset-derivatives'
  | 'backup'
  | 'calendar-digest'
  | 'feedback-sync'
  | 'google-readers'
  | 'google-sync'
  | `google-sync:${string}`
  | 'kimo-sync'
  | 'maintenance-mode'
  | 'milestone-deadline'
  | 'nav-sync'
  | `nav-sync:${Entity}`
  | 'portafoglio-sync'
  | 'retention-sweep';

/** Names whose skip this process already logged: once each, not at every tick. */
const skipLogged = new Set<SchedulerName>();

/**
 * Logs, once per name, a tick skipped because another holder has the lock — after a restart, the
 * row the previous process left until its TTL lapses (#347). The holder is read only then.
 */
async function logSkip(prisma: PrismaClient, name: SchedulerName): Promise<void> {
  if (skipLogged.has(name)) return;
  skipLogged.add(name);
  const holder = await prisma.schedulerLock.findUnique({ where: { name } }).catch(() => null);
  log.warn(
    { name, heldBy: holder?.heldBy, expiresAt: holder?.expiresAt },
    'Scheduler tick skipped: another instance holds its lock; further skips of this name are not logged'
  );
}

async function tryAcquire(prisma: PrismaClient, name: SchedulerName): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ name: string }[]>(Prisma.sql`
    INSERT INTO scheduler_locks (name, "heldBy", "expiresAt")
    VALUES (${name}, ${INSTANCE_ID}, now() + ${LOCK_TTL_MS} * interval '1 millisecond')
    ON CONFLICT (name) DO UPDATE
      SET "heldBy" = EXCLUDED."heldBy", "expiresAt" = EXCLUDED."expiresAt"
      WHERE scheduler_locks."expiresAt" < now()
    RETURNING name
  `);
  return rows.length > 0;
}

/**
 * Pushes the lease forward if this instance still holds it. Also revives a lease that lapsed with
 * nobody taking it (`heldBy` is still ours); a lease another instance took is left alone.
 */
async function renew(prisma: PrismaClient, name: SchedulerName): Promise<void> {
  // Raw SQL to stay on the database clock (`now()`) that `tryAcquire` compares `expiresAt` with.
  const renewed = await prisma.$executeRaw(Prisma.sql`
    UPDATE scheduler_locks
    SET "expiresAt" = now() + ${LOCK_TTL_MS} * interval '1 millisecond'
    WHERE name = ${name} AND "heldBy" = ${INSTANCE_ID}
  `);
  // The job cannot be interrupted safely, so it goes on — without exclusion from now on.
  if (renewed === 0) log.error({ name }, 'Scheduler lock lost to another holder; the running job is no longer exclusive');
}

async function release(prisma: PrismaClient, name: SchedulerName): Promise<void> {
  // Deletes the row instead of expiring it. Writing `expiresAt = now()` seemed equivalent but
  // isn't: the column is `TIMESTAMP(3)`, so Postgres rounds to the millisecond — including
  // rounding up — while reacquisition requires `expiresAt < now()`. A tick restarting within
  // half a millisecond of the release would find the lock still held and get silently skipped.
  //
  // Only release if still ours — if our TTL already lapsed and another instance re-acquired it
  // in the meantime, this must not clobber their fresh lock.
  await prisma.$executeRaw(Prisma.sql`
    DELETE FROM scheduler_locks
    WHERE name = ${name} AND "heldBy" = ${INSTANCE_ID}
  `);
}

/**
 * Wraps a scheduler tick so it only runs if no restore keeps it out (its claim, as `name`, held until
 * the tick ends: `exclusion.ts`) and this instance acquires the named lock. Non-blocking:
 * if another instance already holds it, resolves immediately without running `tick` at all —
 * same "skip this tick" semantics as the existing in-memory `isRunning` guards, just cross-instance.
 *
 * **Wrap the actual awaited work, not a fire-and-forget dispatcher.** If your scheduler's tick
 * kicks off work via `void doWork()` instead of `await doWork()` (the pattern in
 * `kimoSyncScheduler.ts`/`portafoglioSyncScheduler.ts`/`navSyncScheduler.ts`, needed there because
 * a sync can outlive the tick interval), wrap `doWork` itself — `withSchedulerLock(prisma, name,
 * doWork)()` — not the outer tick. Wrapping the outer tick in that case is a no-op: the tick
 * returns (and the lock releases) as soon as it fires off `doWork`, before any real work has
 * happened, so two instances can still run the same sync concurrently. Where the tick itself is
 * the awaited unit of work (`backupScheduler.ts`, `calendarDigestScheduler.ts`,
 * `milestoneDeadlineScheduler.ts`, `maintenanceModeScheduler.ts`), wrap it directly.
 *
 * Also put any cheap in-memory/config early-return checks *before* calling this — e.g. compose
 * with `guardMaintenance` as the outer layer, or hoist a tick's own "nothing to do" guard above
 * the call — so a no-op tick (the common case for most of these) doesn't spend two DB round
 * trips taking and releasing a lock it never needed.
 */
export function withSchedulerLock<T>(
  prisma: PrismaClient,
  name: SchedulerName,
  tick: () => Promise<T>,
): () => Promise<T | undefined> {
  return async () => {
    if (runningHere.has(name)) return undefined;
    // Before the row: a tick a restore keeps out touches no `scheduler_locks` row, which the restore
    // replaces (#311).
    const claim = tryClaimWork(name);
    if (typeof claim === 'string') return undefined;
    runningHere.add(name);
    try {
      if (!(await tryAcquire(prisma, name))) {
        await logSkip(prisma, name);
        return undefined;
      }
      // A failed renewal is logged and retried at the next interval, well before the TTL lapses.
      let renewing: Promise<void> | undefined;
      const renewal = setInterval(() => {
        renewing = renew(prisma, name).catch(err => log.error({ err, name }, 'Scheduler lock renewal failed'));
      }, LOCK_RENEW_EVERY_MS);
      renewal.unref();
      try {
        return await tick();
      } finally {
        clearInterval(renewal);
        // A renewal still in flight would otherwise find the row released and report it lost.
        await renewing;
        await release(prisma, name);
      }
    } finally {
      runningHere.delete(name);
      claim();
    }
  };
}

/**
 * Runs a job on demand under its scheduler's lock, so a manual run never overlaps a scheduled one
 * here or on another instance. Refused with the restore's `CONFLICT` while a restore waits, runs or
 * is still closing the instance (#311). `'busy'` while the lock is held; a lock that cannot be taken or
 * released (the database is down) is logged and answered `null`, like a job that could not start.
 * The job's own error is thrown to the caller once the lock is released.
 */
export async function runManually<T>(
  prisma: PrismaClient,
  name: SchedulerName,
  job: () => Promise<T | null>,
): Promise<T | null | 'busy'> {
  assertNoRestore();
  let failure: { error: unknown } | undefined;
  const result = await withSchedulerLock(prisma, name, () =>
    job().catch((error: unknown) => {
      failure = { error };
      return null;
    }),
  )().catch((err: unknown) => {
    log.error({ err, name }, 'Manual run could not take or release its scheduler lock');
    return null;
  });
  if (failure) throw failure.error;
  return result === undefined ? 'busy' : result;
}

/**
 * Deletes the lock rows of the names this process is not running, after a restore brought back the
 * backup's: a row the backup caught — taken by its own dump's tick, by this process or another — would
 * hold its name until it expires, up to `LOCK_TTL_MS` (#311). No tick runs here during a restore, and no
 * other instance holds one: the API runs as one instance (ADR-011).
 */
export async function releaseRestoredSchedulerLocks(prisma: PrismaClient): Promise<void> {
  await prisma.schedulerLock.deleteMany({ where: { name: { notIn: [...runningHere] } } });
}
