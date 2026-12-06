/**
 * Whether the NAV replicas can serve the sales reports, from the outcome of their last runs (#253, #319).
 *
 * The two sales-header rows of `nav_pf_sync_state` carry the outcome: `completedScope` and `completedAt`, written
 * together by the portfolio run that completed every step (`@luke/nav`); `completedAt` alone for KIMO, whose
 * baskets have no season; `failedAt`, set here by the schedulers when a run fails and cleared by the next
 * completed run in the same write as its `completedAt`. Runs are serialised by the scheduler lock, so a set
 * `failedAt` means the last run failed, whatever the clocks of the instances that wrote the two dates. The
 * replica keeps serving what the last completed run covered, and says when a later run failed (owner #128 b).
 */

import type { PrismaClient } from '@luke/db';
import { KIMO_STATE_TABLE, PORTAFOGLIO_STATE_TABLE } from '@luke/nav';

import type { Logger } from 'pino';

/** What a replica answers for a report: `ready` with its last completion, or why not. */
export type ReplicaState = 'ready' | 'pending' | 'failing' | 'inactive';

export type ReplicaAvailability =
  | { state: 'ready'; completedAt: Date | null; behind: boolean }
  | { state: Exclude<ReplicaState, 'ready'> };

/**
 * The portfolio replica for a season. Inactive first: the sync covers only active seasons and narrows
 * `completedScope` only when its next run starts. Then covered (`completedScope`) → `ready`, whatever happened
 * since (`behind` says so); not covered → `failing` when the last run failed (`failedAt` set), else `pending`. A
 * completion for other seasons never makes this one ready. A row covered before `completedAt` existed is `ready`
 * with no date.
 */
export async function portafoglioAvailability(
  prisma: PrismaClient,
  season: { code: string; isActive: boolean },
): Promise<ReplicaAvailability> {
  if (!season.isActive) return { state: 'inactive' };
  const row = await prisma.navPfSyncState.findUnique({
    where: { tableName: PORTAFOGLIO_STATE_TABLE },
    select: { completedScope: true, completedAt: true, failedAt: true },
  });
  return availability(row, !!row?.completedScope.includes(season.code));
}

/**
 * The KIMO basket replica: `ready` once a KIMO run completed (`completedAt`), never from the rows or the tables'
 * `lastSyncedAt`, which a partial run also moves; then `failing` or `pending` as the portfolio.
 */
export async function kimoBasketAvailability(prisma: PrismaClient): Promise<ReplicaAvailability> {
  const row = await prisma.navPfSyncState.findUnique({
    where: { tableName: KIMO_STATE_TABLE },
    select: { completedAt: true, failedAt: true },
  });
  return availability(row, !!row?.completedAt);
}

/** `ready` with the last completion, `behind` when a later run failed; else `failing` or `pending` by the same rule. */
function availability(row: { completedAt: Date | null; failedAt: Date | null } | null, ready: boolean): ReplicaAvailability {
  const failed = !!row?.failedAt; // the last run failed: a completed run clears it
  if (row && ready) return { state: 'ready', completedAt: row.completedAt, behind: failed };
  return { state: failed ? 'failing' : 'pending' };
}

/**
 * Records that a replica run failed, for a step's error and a throw alike. A failure to record is logged and
 * leaves the run's own result and the admins' notice as they are. The row may not exist before the first run:
 * created with no sync, it is never shown as synced (`lastSyncedAt` null).
 */
export async function recordReplicaFailure(
  prisma: PrismaClient,
  tableName: typeof PORTAFOGLIO_STATE_TABLE | typeof KIMO_STATE_TABLE,
  log: Logger,
): Promise<void> {
  const failedAt = new Date();
  try {
    await prisma.navPfSyncState.upsert({ where: { tableName }, create: { tableName, failedAt }, update: { failedAt } });
  } catch (err) {
    log.error({ err, tableName }, 'Replica sync failure not recorded');
  }
}
