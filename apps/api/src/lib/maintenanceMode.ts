/**
 * Maintenance-mode state machine: INACTIVE -> SCHEDULED -> ACTIVE -> INACTIVE.
 * State lives in a single AppConfig row (`maintenance.mode.state`, JSON blob — see
 * packages/core/src/schemas/config.ts) rather than one row per field: nothing outside this
 * module ever reads an individual sub-field, so a single row keeps writes atomic for free
 * instead of needing a multi-row `$transaction`.
 *
 * Cached in-memory with a short TTL (same pattern as `tokenVersionCache` in trpc.ts) since
 * `isMaintenanceActive()` is read on every protected tRPC call. The TTL is much shorter than
 * the token-version cache's because this gates a rarely-changing-but-must-propagate-fast state
 * transition (an admin ending maintenance should unblock users within seconds, not a full TTL).
 */

import { hasPermission, MaintenanceModeStateSchema, Roles, type AppConfigKey, type MaintenanceModeState, type Role } from '@luke/core';
import type { Prisma, PrismaClient } from '@luke/db';

import { tryClaimWork } from './backup/exclusion';
import {
  UnreadableStoredConfigError,
  acquireAppConfigWriteLock,
  getConfig,
  saveConfig,
  writeConfigsTx,
} from './configManager';
import { ServiceUnavailableError } from './error';
import { revokingTransaction } from './sessionRevocation';
import { sseStore } from './sseStore';

import type { SchedulerName } from './schedulerLock';
import type { FastifyBaseLogger } from 'fastify';

export type { MaintenanceModeState, MaintenanceModeStatus } from '@luke/core';

/** The AppConfig key holding the state (written by `writeMaintenanceState`, and into a restore's staging copy). */
export const MAINTENANCE_STATE_KEY = 'maintenance.mode.state' satisfies AppConfigKey;

/** The inactive state with nothing scheduled: what a missing row reads as, and what ending or cancelling writes. */
export const DEFAULT_STATE: MaintenanceModeState = {
  status: 'INACTIVE',
  scheduledAt: null,
  activatedAt: null,
  message: null,
  forceLogout: false,
  warningLeadMinutes: [],
  warningsSent: [],
  activatedByUserId: null,
  notifyByEmail: false,
};

const CACHE_TTL_MS = 5_000;
let cached: { state: MaintenanceModeState; timestamp: number } | null = null;

/** The stored state, never cached. Missing or corrupt state fails safe to `DEFAULT_STATE` (INACTIVE). */
async function readStoredState(prisma: Prisma.TransactionClient): Promise<MaintenanceModeState> {
  // A row that does not decrypt is corrupt state too; a database error still propagates.
  const raw = await getConfig(prisma, MAINTENANCE_STATE_KEY).catch((error: unknown) => {
    if (error instanceof UnreadableStoredConfigError) return null;
    throw error;
  });
  if (!raw) return DEFAULT_STATE;
  try {
    return MaintenanceModeStateSchema.parse(JSON.parse(raw));
  } catch {
    return DEFAULT_STATE;
  }
}

/**
 * A running restore's own lockdown (#308), in process memory: `pg_restore` replaces the stored state
 * with the backup's mid-run, so while a restore runs its state answers, not `app_configs`. It ends once
 * the restore has written its state back (`writeBackRestoreLockdown`); until then it holds, retried
 * every `WRITE_BACK_RETRY_MS` if the write fails. A restart ends it with the process (ADR-011).
 */
let restoreLockdown: { state: MaintenanceModeState; writeBackPending: boolean } | null = null;
let writeBackRetry: ReturnType<typeof setTimeout> | null = null;
/** Whether a retry the timer started is still running: the shutdown waits for it (#347). */
let writeBackRetrying = false;

/** How long a failed write-back waits before the next attempt. */
export const WRITE_BACK_RETRY_MS = 30_000;

/** Closes the instance for the restore about to touch the database, whatever the stored state says. */
export function holdRestoreLockdown(state: MaintenanceModeState): void {
  // A write-back still pending keeps its own state: only its success ends it. `claimRestore` refuses a
  // restore then; this keeps the invariant here too.
  if (restoreLockdown?.writeBackPending) return;
  restoreLockdown = { state, writeBackPending: false };
}

/** Ends a lockdown taken before anything was restored; a pending write-back keeps it. */
export function releaseRestoreLockdown(): void {
  if (!restoreLockdown?.writeBackPending) restoreLockdown = null;
}

/** Whether a restore's lockdown is held: from its close until its state is written back. */
export function restoreLockdownHeld(): boolean {
  return restoreLockdown !== null;
}

/** Whether a restore has not yet written its state back: the lockdown holds until it does. */
export function restoreWriteBackPending(): boolean {
  return restoreLockdown?.writeBackPending ?? false;
}

/** Whether a restore's lockdown refuses `role`: while one is held, only roles that bypass maintenance are signed in. */
export function refusedByRestoreLockdown(role: string): boolean {
  return restoreLockdown !== null && !bypassesMaintenance(role);
}

/**
 * Writes the lockdown's state back after `pg_restore` (maintenance ACTIVE, non-admins signed out) and
 * ends the lockdown. On failure the lockdown holds and the write-back is retried every
 * `WRITE_BACK_RETRY_MS` until it succeeds. Never throws.
 *
 * @returns Whether the state was written back.
 */
export async function writeBackRestoreLockdown(prisma: PrismaClient, log: Pick<FastifyBaseLogger, 'error' | 'info'>): Promise<boolean> {
  const lockdown = restoreLockdown;
  if (!lockdown) return true;
  if (writeBackRetry) clearTimeout(writeBackRetry);
  writeBackRetry = null;
  try {
    await writeMaintenanceState(prisma, lockdown.state);
    await forceLogoutNonAdmins(prisma);
  } catch (err) {
    lockdown.writeBackPending = true;
    log.error({ err }, 'Restore: could not write the maintenance state back; the instance stays closed, retrying');
    writeBackRetry = setTimeout(() => {
      writeBackRetrying = true;
      // nosemgrep: luke-detached-work -- a restore's write-back retry: tracked by `writeBackRetrying`, which the shutdown waits for
      void writeBackRestoreLockdown(prisma, log).finally(() => {
        writeBackRetrying = false;
      });
    }, WRITE_BACK_RETRY_MS);
    // A retry not yet started keeps nothing alive; the shutdown clears it (`stopWriteBackRetry`).
    writeBackRetry.unref();
    return false;
  }
  if (lockdown.writeBackPending) log.info('Restore: maintenance state written back; the lockdown ends');
  if (restoreLockdown === lockdown) restoreLockdown = null;
  return true;
}

/** Clears a write-back retry not yet started, at shutdown: the next start closes the instance again (#311). */
export function stopWriteBackRetry(): void {
  if (writeBackRetry) clearTimeout(writeBackRetry);
  writeBackRetry = null;
}

/** Whether a write-back retry is running now. */
export function writeBackRetryRunning(): boolean {
  return writeBackRetrying;
}

/**
 * Reads the current maintenance-mode state: a restore's lockdown while one is held, otherwise the
 * stored state, from cache when fresh enough (`fresh`: never). Missing or corrupt state fails safe to `DEFAULT_STATE` (INACTIVE).
 */
export async function getMaintenanceState(prisma: PrismaClient, { fresh = false } = {}): Promise<MaintenanceModeState> {
  if (restoreLockdown) return restoreLockdown.state;
  const now = Date.now();
  if (!fresh && cached && now - cached.timestamp < CACHE_TTL_MS) return cached.state;
  const state = await readStoredState(prisma);
  cached = { state, timestamp: now };
  return state;
}

/**
 * Whether maintenance is `ACTIVE` right now, past the cache: for a check that must not act on a
 * state up to `CACHE_TTL_MS` old. A database error propagates.
 */
export async function isMaintenanceActiveNow(prisma: PrismaClient): Promise<boolean> {
  return (await getMaintenanceState(prisma, { fresh: true })).status === 'ACTIVE';
}

/** A committed state: the cache takes it directly and every connected client is told over SSE. */
function publish(next: MaintenanceModeState): void {
  cached = { state: next, timestamp: Date.now() };
  sseStore.pushToAll({
    type: 'maintenance-mode',
    status: next.status,
    scheduledAt: next.scheduledAt,
    message: next.message,
  });
}

/** Convenience check for `isBlockedByMaintenance` — avoids exposing the full state shape at call sites that only need a boolean. */
export async function isMaintenanceActive(prisma: PrismaClient): Promise<boolean> {
  const state = await getMaintenanceState(prisma);
  return state.status === 'ACTIVE';
}

/**
 * Whoever bypasses maintenance keeps working through it: `maintenance:update`. Ending it takes
 * `maintenance:mode_manage` as well; today both are `admin`'s alone. A role string that is not a
 * known role holds no permission, so it is blocked.
 */
export function bypassesMaintenance(role: string): boolean {
  // `role` comes from the session or the user row as a plain string; hasPermission answers false
  // for anything outside `Roles`, which is the fail-closed answer wanted here.
  return hasPermission({ role: role as Role }, 'maintenance:update');
}

/**
 * Whether maintenance is `ACTIVE` and `role` cannot bypass it. The one predicate shared by the tRPC
 * guard (`assertNotBlockedByMaintenance`) and the login's post-proof check (`auth.service.ts`),
 * which answers its own `FORBIDDEN 'MAINTENANCE_ACTIVE'` marker.
 */
export async function isBlockedByMaintenance(prisma: PrismaClient, role: string): Promise<boolean> {
  return !bypassesMaintenance(role) && (await isMaintenanceActive(prisma));
}

/**
 * Throws `SERVICE_UNAVAILABLE` if maintenance blocks `role` (`isBlockedByMaintenance`): the tRPC
 * guard (`maintenanceGuard` in trpc.ts) for signed-in traffic.
 */
export async function assertNotBlockedByMaintenance(prisma: PrismaClient, role: string): Promise<void> {
  if (await isBlockedByMaintenance(prisma, role)) throw new ServiceUnavailableError('maintenance');
}

/**
 * Persists the full next state as one AppConfig row, updates the cache directly (no re-read —
 * `next` already *is* the resulting state, encode/decode round-trips exactly), and broadcasts
 * it over SSE so every connected client (and every signed-in poll, on its next tick) picks up the
 * change without waiting out the cache TTL.
 *
 * An unconditional write of the *whole* state: `activateNow`, the restore lockdown and tests. A
 * transition that depends on the current state (`schedule`, `cancelScheduled`, `end`, the scheduler's
 * `markActivated`/`recordWarningsSent`) goes through `transitionMaintenanceState` instead, which
 * re-checks it under the lock (#248).
 */
export async function writeMaintenanceState(prisma: PrismaClient, next: MaintenanceModeState): Promise<MaintenanceModeState> {
  // `saveConfig` takes the AppConfig write lock, so this unconditional write cannot land inside a
  // `transitionMaintenanceState` between its check and its write.
  await saveConfig(prisma, MAINTENANCE_STATE_KEY, JSON.stringify(next), false);
  publish(next);
  return next;
}

/**
 * Writes the whole state on the caller's transaction, which holds the AppConfig write lock. Publishes
 * nothing: the caller does after its commit (`transitionMaintenanceState`), or the restore's own
 * write-back does (`completeRestoreTail`).
 */
export async function writeMaintenanceStateTx(tx: Prisma.TransactionClient, next: MaintenanceModeState): Promise<void> {
  await writeConfigsTx(tx, [{ key: MAINTENANCE_STATE_KEY, value: JSON.stringify(next), encrypt: false }]);
}

/**
 * A conditional transition (#248, rule 3): under the AppConfig write lock, reads the stored state
 * uncached and lets `decide` answer the next state, or `null` when the transition no longer applies
 * (another request or tick got there first). Writes it in the same transaction, then publishes it
 * after the commit. Side effects (emails, notices, sign-outs, audit) belong to the caller, after this
 * returns, and only when it returns a transition.
 *
 * @returns The state before and after, or `null` when nothing was written.
 */
export async function transitionMaintenanceState(
  prisma: PrismaClient,
  decide: (current: MaintenanceModeState) => MaintenanceModeState | null
): Promise<{ previous: MaintenanceModeState; next: MaintenanceModeState } | null> {
  const transition = await prisma.$transaction(async tx => {
    await acquireAppConfigWriteLock(tx);
    const previous = await readStoredState(tx);
    const next = decide(previous);
    if (!next) return null;
    await writeMaintenanceStateTx(tx, next);
    return { previous, next };
  });
  if (transition) publish(transition.next);
  return transition;
}

/** Whether `current` is still the schedule `expected` was read from: a cancel or a reschedule makes it another. */
function isSameSchedule(current: MaintenanceModeState, expected: MaintenanceModeState): boolean {
  return current.status === 'SCHEDULED' && current.scheduledAt === expected.scheduledAt;
}

/**
 * Countdown reached zero: flips the schedule `expected` was read from to `ACTIVE`, leaving
 * message/forceLogout/warningLeadMinutes/activatedByUserId exactly as set at schedule time.
 *
 * @returns The activated state, or `null` when that schedule was cancelled or replaced meanwhile.
 */
export async function markActivated(prisma: PrismaClient, expected: MaintenanceModeState): Promise<MaintenanceModeState | null> {
  const transition = await transitionMaintenanceState(prisma, current =>
    isSameSchedule(current, expected) ? { ...current, status: 'ACTIVE', activatedAt: new Date().toISOString() } : null
  );
  return transition?.next ?? null;
}

/**
 * Records that the warning-ladder thresholds in `crossed` have fired for the schedule `expected` was
 * read from, keeping any another tick already recorded.
 *
 * @returns The thresholds newly recorded (empty when that schedule is gone or they were recorded already).
 */
export async function recordWarningsSent(
  prisma: PrismaClient,
  expected: MaintenanceModeState,
  crossed: number[]
): Promise<number[]> {
  const transition = await transitionMaintenanceState(prisma, current => {
    if (!isSameSchedule(current, expected)) return null;
    const fresh = crossed.filter(threshold => !current.warningsSent.includes(threshold));
    return fresh.length > 0 ? { ...current, warningsSent: [...current.warningsSent, ...fresh] } : null;
  });
  // The thresholds appended by this transition, after the ones it found.
  return transition ? transition.next.warningsSent.slice(transition.previous.warningsSent.length) : [];
}

/**
 * Revokes the session of every role that cannot bypass maintenance (`bypassesMaintenance`) in one
 * bulk update, through the same helper as every single-user revocation: each revoked user's cached
 * version is dropped and their open tabs are told at once.
 */
export async function forceLogoutNonAdmins(prisma: PrismaClient): Promise<void> {
  await revokingTransaction(prisma, (_tx, revoke) =>
    revoke.where({ role: { in: Roles.filter(role => !bypassesMaintenance(role)) } })
  );
}

/**
 * Wraps a scheduler's tick function so it's skipped entirely while maintenance mode is `ACTIVE`.
 * Every pre-existing tick-based scheduler (nav/kimo/portafoglio sync, milestone deadlines,
 * calendar digest) applies this at its `setInterval` call site — a future scheduler that does
 * the same is protected by construction, instead of each one independently re-deriving the same
 * `isMaintenanceActive` check inline.
 *
 * The whole tick, its maintenance read included, holds a claim as `name` (`exclusion.ts`): a
 * restore and the shutdown wait for it (#347), and a tick a restore keeps out does not run.
 */
export function guardMaintenance(prisma: PrismaClient, name: SchedulerName, tick: () => Promise<void>): () => Promise<void> {
  return async () => {
    const claim = tryClaimWork(name);
    if (typeof claim === 'string') return;
    try {
      if (await isMaintenanceActive(prisma)) return;
      await tick();
    } finally {
      claim();
    }
  };
}
