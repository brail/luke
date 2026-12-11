/**
 * The planning wizard's edit lock: one user holds a `SeasonCalendar` or `CollectionLayout` while the
 * wizard is open, until release or TTL expiry. The frontend heartbeats via `renewLocks` well before
 * the TTL elapses, so expiry only hits a session that's genuinely gone idle/offline.
 *
 * A guarantee, not a courtesy (#305): while another user holds the lock, no write it covers commits.
 * Every guarded write checks it with `assertUnlocked` as the first statement of its own transaction,
 * holding the entity's advisory lock shared until it commits; `acquireLocks` takes it exclusive, by
 * retrying rather than queueing. An acquire therefore waits for the writes in flight, and a write after
 * it sees the lock; a write never waits behind an acquire that is itself waiting.
 * Limits: a lock past its TTL no longer blocks anyone (a write that read it expired may commit after a
 * late renew); the holder's own writes always pass; an acquire is refused, retryable, when a guarded
 * write stays in flight longer than `EDIT_LOCK_TAKE_WAIT_MS`, waiting on another lock included.
 *
 * Coverage (#340): every write on the planning models — `SeasonCalendar`, `PlanningGroup`,
 * `CalendarEvent`, its function and person visibilities, `CollectionGroup`, `CollectionLayoutRow` — runs
 * on a `GuardedTx`, which only `guardedTransaction` (the check) and `exemptTransaction` (a named
 * exemption) produce; `.semgrep/rules/planning-write-guarded.yml` refuses a write on any other client.
 * Exempt by owner decision (#340), besides the `EditLockExemption` values: a user's hard delete and a
 * template or template-item deletion, which reach planning rows only through database cascades (a
 * user's person shares and attributions; an event's template link, provenance only).
 */

import { setTimeout as sleep } from 'node:timers/promises';

import { TRPCError } from '@trpc/server';

import { Prisma, type LockEntityType, type PrismaClient } from '@luke/db';

import { getEditLockTtlMs } from '../lib/configManager';


type LockRef = { entityType: LockEntityType; entityId: string };

/**
 * A transaction client, by type: the root client has `$connect`, a transaction's does not (Prisma's
 * `ITXClientDenyList`), so `ctx.prisma` does not compile where this is asked. It refuses a root-typed
 * client; it cannot prove where a client widened by hand came from.
 */
export type EditLockTx = Prisma.TransactionClient & { $connect?: never };

declare const GUARDED: unique symbol;

/**
 * A transaction whose edit lock was checked (`guardedTransaction`) or that a named exemption runs
 * (`exemptTransaction`): the only client a writer of the planning models accepts. Nothing else mints it.
 */
export type GuardedTx = EditLockTx & { readonly [GUARDED]: true };

/**
 * Writes the edit lock does not cover, by owner decision (#340), each with its reason:
 * - `revision`: a layout revision, automatic or manual, stamps rows as revised — a snapshot that must
 *   not be dropped, and no planning field changes;
 * - `create-if-absent`: a calendar, its default group or a copy's target created where none existed —
 *   no lock can exist yet on what is being created;
 * - `row-completion`: completing or reopening a row without a phase move — the wizard does not read it;
 * - `catalog-purge`: an administrator's brand or season purge wins; the holder's next write then finds
 *   its calendar gone.
 */
export type EditLockExemption = 'revision' | 'create-if-absent' | 'row-completion' | 'catalog-purge';

/** What a guarded write checks: the entities it changes, and who writes. */
export interface EditGuard {
  entityType: LockEntityType;
  entityIds: readonly string[];
  userId: string;
}

/**
 * The advisory-lock namespace of edit locks: the two-`int4` key form, which Postgres keeps apart from
 * the single-`bigint` keys of the other advisory locks (freeze, visibility, stored files…), so an edit
 * key never collides with one of those. Any fixed value; no other lock uses the two-key form.
 */
export const EDIT_LOCK_NAMESPACE = 305;

/** The name an entity's advisory key is hashed from, within `EDIT_LOCK_NAMESPACE`. */
export const editLockKey = (ref: LockRef) => `${ref.entityType}:${ref.entityId}`;

/** How long an acquire retries while guarded writes are in flight on one of its entities. */
export const EDIT_LOCK_TAKE_WAIT_MS = 10_000;
/** The pause between two attempts of an acquire. */
const EDIT_LOCK_RETRY_MS = 50;

/** What an attempt of `withEditLocksExclusive` returns when a write in flight holds one of its keys. */
const BUSY: unique symbol = Symbol('busy');

const WRITES_IN_FLIGHT = 'Salvataggio in corso su questo elemento: riprova tra qualche secondo';

/** The advisory keys of `refs`, as a subquery of column `h` (a key repeated is taken once more by the same transaction, harmlessly). */
const keysOf = (refs: readonly LockRef[]) =>
  Prisma.sql`(SELECT hashtext(n) AS h FROM unnest(${refs.map(editLockKey)}::text[]) AS n) AS keys`;

/**
 * Runs `work` in a transaction that holds every key of `refs` exclusive, so no guarded write of those
 * entities is in flight. Each attempt is a new transaction that tries all the keys without waiting
 * (`pg_try_advisory_xact_lock`); one missing, it ends having written nothing, which releases the keys
 * it took, and the next attempt follows after `EDIT_LOCK_RETRY_MS`. Never sitting in Postgres's lock
 * queue, it never holds up the writes that come after it, and holding no key while it waits, it
 * closes no cycle. Raw SQL exception: transaction-scoped advisory locks.
 * ponytail: a steady stream of writes can starve it for `EDIT_LOCK_TAKE_WAIT_MS`; a queue of its own if
 * that is ever seen.
 *
 * @throws {TRPCError} CONFLICT when writes are still in flight after `EDIT_LOCK_TAKE_WAIT_MS`.
 */
async function withEditLocksExclusive<T>(
  prisma: PrismaClient,
  refs: readonly LockRef[],
  work: (tx: EditLockTx) => Promise<T>
): Promise<T> {
  const deadline = Date.now() + EDIT_LOCK_TAKE_WAIT_MS;
  for (;;) {
    const result = await prisma.$transaction(async tx => {
      const [attempt] = await tx.$queryRaw<{ taken: boolean }[]>`
        SELECT coalesce(bool_and(pg_try_advisory_xact_lock(${EDIT_LOCK_NAMESPACE}::int, h)), true) AS taken FROM ${keysOf(refs)}`;
      return attempt?.taken ? work(tx) : BUSY;
    });
    if (result !== BUSY) return result;
    if (Date.now() >= deadline) throw new TRPCError({ code: 'CONFLICT', message: WRITES_IN_FLIGHT });
    await sleep(EDIT_LOCK_RETRY_MS);
  }
}

/** Without repeats and in one order, so that two transactions never wait on each other's locks. */
function inLockOrder(entities: LockRef[]): LockRef[] {
  const byKey = new Map(entities.map(e => [editLockKey(e), e]));
  return [...byKey].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, e]) => e);
}

/**
 * Acquires locks on multiple entities atomically — if any is held by another user, none are
 * written. Used by the planning wizard, which needs a `SeasonCalendar` + `CollectionLayout` lock
 * together: acquiring them one at a time could leave one lock held and the other rejected, with
 * no rollback of the first.
 *
 * Each write carries its condition: a write waiting on a concurrent one rechecks it against what
 * that one committed. An insert that meets a committed row writes nothing, and the update after it
 * then decides whose row that is: the caller's, from another tab, or someone else's.
 *
 * @throws {TRPCError} CONFLICT if any entity is currently locked by a different user.
 */
export async function acquireLocks(
  entities: LockRef[],
  userId: string,
  prisma: PrismaClient
) {
  const ttlMs = await getEditLockTtlMs(prisma);
  // The guarded writes in flight commit before the lock is taken (#305).
  return withEditLocksExclusive(prisma, entities, async tx => {
    const now = new Date();
    const held = { lockedByUserId: userId, lockedAt: now, expiresAt: new Date(now.getTime() + ttlMs) };
    const locks = [];
    for (const e of inLockOrder(entities)) {
      const take = () => tx.editLock.updateManyAndReturn({
        where: { ...e, OR: [{ lockedByUserId: userId }, { expiresAt: { lte: now } }] },
        data: held,
      });
      let [lock] = await take();
      lock ??= (await tx.editLock.createManyAndReturn({ data: [{ ...e, ...held }], skipDuplicates: true }))[0];
      lock ??= (await take())[0];
      if (!lock) {
        throw new TRPCError({ code: 'CONFLICT', message: 'Elemento in modifica da un altro utente' });
      }
      locks.push(lock);
    }
    return locks;
  });
}

/**
 * Heartbeat: extends the TTL on locks already held by `userId`. Called periodically by the
 * frontend (`useWizardLock`) while the wizard is open, well before the current `expiresAt`,
 * so an active session never hits the hard expiry.
 *
 * @throws {TRPCError} CONFLICT if any entity isn't currently locked by `userId` — either the
 * lock genuinely expired before the heartbeat landed, or another user acquired it in between.
 * Either way, this session is no longer valid and the caller should surface it as such.
 */
export async function renewLocks(
  entities: LockRef[],
  userId: string,
  prisma: PrismaClient
) {
  const ttlMs = await getEditLockTtlMs(prisma);
  // No exclusive key: a renew only extends a live lock the caller holds, which every guarded write of
  // another user already refuses. Waiting for the holder's own writes could only fail the session.
  return prisma.$transaction(async tx => {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs);
    const locks = [];
    for (const e of inLockOrder(entities)) {
      const [lock] = await tx.editLock.updateManyAndReturn({
        where: { ...e, lockedByUserId: userId, expiresAt: { gt: now } },
        data: { expiresAt },
      });
      if (!lock) {
        throw new TRPCError({ code: 'CONFLICT', message: 'Sessione scaduta o elemento ripreso da un altro utente' });
      }
      locks.push(lock);
    }
    return locks;
  });
}

/**
 * Releases locks on one or more entities — no-op for any the caller doesn't hold. One statement per
 * lock, each holding only its own row: a single delete of several could deadlock with an acquire.
 */
export async function releaseLocks(
  entities: LockRef[],
  userId: string,
  prisma: PrismaClient
) {
  for (const e of inLockOrder(entities)) {
    await prisma.editLock.deleteMany({ where: { ...e, lockedByUserId: userId } });
  }
}

/**
 * Refuses a write while another user holds the edit lock of one of `guard`'s entities, and keeps that
 * answer true until the write commits: it holds their advisory keys shared, so an acquire or renew
 * waits for this transaction, and one that holds them already (a few lock-row writes) is waited for,
 * then seen. Writes never wait on each other through it.
 *
 * Call it as the **first statement** of the write's transaction (`guardedTransaction` does), before any
 * other advisory or row lock (`lockLayout`, the calendar visibility and freeze locks, row locks), so that what an acquire
 * holds while a writer waits on it is only its keys and lock rows.
 * Raw SQL exception: transaction-scoped advisory locks.
 *
 * @throws {TRPCError} CONFLICT if another user holds a live lock on one of the entities.
 */
export async function assertUnlocked(tx: EditLockTx, { entityType, entityIds, userId }: EditGuard): Promise<void> {
  const refs = entityIds.map(entityId => ({ entityType, entityId }));
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${EDIT_LOCK_NAMESPACE}::int, h) FROM ${keysOf(refs)}`;
  const held = await tx.editLock.findFirst({
    where: { entityType, entityId: { in: [...entityIds] }, lockedByUserId: { not: userId }, expiresAt: { gt: new Date() } },
    select: { id: true },
  });
  if (held) throw new TRPCError({ code: 'CONFLICT', message: 'Pianificazione in corso da un altro utente — riprova più tardi' });
}

/** The guard of a write on season calendars. */
export const calendarGuard = (calendarIds: readonly string[], userId: string): EditGuard =>
  ({ entityType: 'SEASON_CALENDAR', entityIds: calendarIds, userId });

/** The guard of a write on one collection layout. */
export const layoutGuard = (layoutId: string, userId: string): EditGuard =>
  ({ entityType: 'COLLECTION_LAYOUT', entityIds: [layoutId], userId });

/**
 * The transaction of a write `guard` covers: `assertUnlocked` is its first statement, so the order the
 * check needs holds by construction.
 */
export function guardedTransaction<T>(
  prisma: PrismaClient,
  guard: EditGuard,
  write: (tx: GuardedTx) => Promise<T>,
  options?: { timeout?: number }
): Promise<T> {
  return prisma.$transaction(async tx => {
    await assertUnlocked(tx, guard);
    // The check above is what the brand records; this is one of the two places that mint it.
    return write(tx as GuardedTx);
  }, options);
}

/** The transaction of a write the edit lock does not cover, by `reason` (`EditLockExemption`). */
export function exemptTransaction<T>(
  prisma: PrismaClient,
  _reason: EditLockExemption, // named at the call site, for the reader; nothing to check
  write: (tx: GuardedTx) => Promise<T>,
  options?: { timeout?: number }
): Promise<T> {
  // The named exemption is what the brand records here; the other place that mints it.
  return prisma.$transaction(tx => write(tx as GuardedTx), options);
}

/** `guardedTransaction` with `guard`, or, with nothing to check, `exemptTransaction` for `reason`. */
export function guardedOrExempt<T>(
  prisma: PrismaClient,
  guard: EditGuard | null,
  reason: EditLockExemption,
  write: (tx: GuardedTx) => Promise<T>,
  options?: { timeout?: number }
): Promise<T> {
  return guard ? guardedTransaction(prisma, guard, write, options) : exemptTransaction(prisma, reason, write, options);
}

/** Who writes under `inLayoutTransaction`: a user, whose edit lock is checked, or a named exemption. */
export type LayoutEditor = { userId: string } | { exemption: EditLockExemption };
