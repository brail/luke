/**
 * The one way to end a user's sessions (ADR-052). Every `tokenVersion` increment goes through
 * `revokingTransaction` (`.semgrep/rules/session-revocation-helper.yml`), which records whose
 * sessions the transaction ends and, only once it has committed, makes it take effect at once:
 * the cached version is dropped (`tokenVersionCache.ts`), each open tab is told (`session-revoked`)
 * and its stream is ended. A rolled-back transaction ends nothing, so it publishes nothing.
 *
 * The push reaches the streams of this process only (the SSE store is per process, ADR-011); a
 * tab without a stream learns at its next call or heartbeat, which the API refuses.
 *
 * A restore ends every session at once instead (`endEverySession`): it rolls `tokenVersion` back
 * to the backup's, so no version can end them; a session is then valid only if its login came after
 * the instant the restore stored (`auth.sessionsNotBefore`, checked by `isWithinSessionLifetime`).
 */

import { parseConfigValue } from '@luke/core';
import type { Prisma, PrismaClient } from '@luke/db';

import { acquireAppConfigWriteLock, getConfig, writeSessionsNotBeforeTx } from './configManager';
import { sessionsNotBefore, setSessionsNotBefore } from './sessionsFloor';
import { sseStore } from './sseStore';
import { invalidateTokenVersionCache } from './tokenVersionCache';

import type { FastifyBaseLogger } from 'fastify';

/** What a revoking transaction can end, handed to its callback with the transaction client. */
export interface SessionRevocation {
  /** Ends every session of `userId`: the value of `tokenVersion` in that user's update. */
  user(userId: string): { increment: 1 };
  /**
   * Records that another write of the transaction ends the sessions of `userId` with no increment
   * (a deactivation, a deletion).
   */
  ended(userId: string): void;
  /** Ends the sessions of every user matching `where`, in one statement; returns how many. */
  where(where: Prisma.UserWhereInput): Promise<number>;
}

/**
 * Runs `fn` in a transaction with a `SessionRevocation`; after the commit, ends at once the
 * sessions it recorded. Returns what `fn` returns; an error of `fn` rolls back and publishes nothing.
 * `options` are the interactive transaction's (`timeout`, `maxWait`), Prisma's defaults when omitted.
 */
export async function revokingTransaction<T>(
  prisma: PrismaClient,
  fn: (tx: Prisma.TransactionClient, revoke: SessionRevocation) => Promise<T>,
  options?: { timeout?: number; maxWait?: number }
): Promise<T> {
  const ended = new Set<string>();
  // A `revoke` kept past the commit would record what nobody is told: refused instead.
  let open = true;
  const record = (userId: string) => {
    if (!open) throw new Error('A session revocation was recorded after its transaction ended');
    ended.add(userId);
  };
  const result = await prisma.$transaction(tx =>
    fn(tx, {
      user: userId => {
        record(userId);
        return { increment: 1 };
      },
      ended: record,
      where: async where => {
        // The ids come from the update itself, so they are exactly the users it revoked.
        const revoked = await tx.user.updateManyAndReturn({
          where,
          data: { tokenVersion: { increment: 1 } },
          select: { id: true },
        });
        for (const { id } of revoked) record(id);
        return revoked.length;
      },
    }),
    options
  ).finally(() => {
    open = false;
  });
  for (const userId of ended) {
    invalidateTokenVersionCache(userId);
    // Neither throws: a write to a closing stream and an `end` that fails are caught per stream.
    sseStore.pushToUser(userId, { type: 'session-revoked' });
    sseStore.endUser(userId);
  }
  return result;
}

/**
 * Ends every session whose login is not after `notBefore` (Unix seconds), once the restore's tail that
 * stored it has committed: each open tab is told (`session-revoked`) and every stream is ended.
 */
export function endEverySession(notBefore: number): void {
  setSessionsNotBefore(notBefore);
  sseStore.pushToAll({ type: 'session-revoked' });
  sseStore.endAll();
}

/**
 * Ends every session now, then stores the instant so that a restart keeps it: when a restore
 * failed after `pg_restore` committed and its tail did not run here (pending, unknown, or committed
 * unseen), and at a start that could not complete such a tail. Ended in this process first, so a
 * failed write still fails closed; the failure is logged, and the next start retries.
 */
export async function endEverySessionNow(prisma: PrismaClient, log: Pick<FastifyBaseLogger, 'error'>): Promise<void> {
  const notBefore = Math.floor(Date.now() / 1000);
  endEverySession(notBefore);
  await prisma.$transaction(async tx => {
    await acquireAppConfigWriteLock(tx);
    await writeSessionsNotBeforeTx(tx, notBefore);
  }).catch((err: unknown) => {
    log.error({ err }, 'Could not store the instant every session ended at; the next start ends them again');
  });
}

/**
 * Loads at start the instant the last restore ended every session at, never below one the start's own
 * recovery already set (`endEverySessionNow`, whose write may have failed). Absent: no floor. A stored
 * value the registry refuses fails closed: every session that began before this start ends, and the
 * log says so. A database error propagates (the start fails).
 */
export async function loadSessionsNotBefore(prisma: PrismaClient, log: Pick<FastifyBaseLogger, 'error'>): Promise<void> {
  const key = 'auth.sessionsNotBefore';
  const raw = await getConfig(prisma, key);
  let stored: number | null;
  try {
    stored = raw === null ? null : parseConfigValue(key, raw);
  } catch (err) {
    stored = Math.floor(Date.now() / 1000);
    log.error({ err, key }, 'Sessions floor unreadable: every session that began before this start has ended');
  }
  const floors = [stored, sessionsNotBefore()].filter((floor): floor is number => floor !== null);
  setSessionsNotBefore(floors.length > 0 ? Math.max(...floors) : null);
}
