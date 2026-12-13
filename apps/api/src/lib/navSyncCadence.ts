/**
 * The cadence of the automatic NAV syncs, read from the database rather than kept in memory, so a
 * restart, a restore or another instance sees the same schedule (#311), and the replica cards date
 * the next run as the scheduler does (#320).
 */

import type { PrismaClient } from '@luke/db';
import type { KIMO_STATE_TABLE, PORTAFOGLIO_STATE_TABLE } from '@luke/nav';

/**
 * When the next automatic run is due: one interval after the last attempt. `null` without an
 * attempt (due at once). An attempt in the future, from a restored backup or a clock set back,
 * counts as due now rather than holding the sync off until then.
 */
export function nextRunAt(lastAttempt: Date | null, intervalMinutes: number, now = new Date()): Date | null {
  if (!lastAttempt) return null;
  if (lastAttempt > now) return now;
  return new Date(lastAttempt.getTime() + intervalMinutes * 60_000);
}

/** `true` when the automatic run is due at `now`. */
export function isRunDue(lastAttempt: Date | null, intervalMinutes: number, now = new Date()): boolean {
  const next = nextRunAt(lastAttempt, intervalMinutes, now);
  return !next || next <= now;
}

/**
 * A replica's last attempt, from its header state row: the later of its last write and its last
 * failure, so a run that failed before writing counts too. `null` before any attempt.
 */
export async function readReplicaAttempt(
  prisma: PrismaClient,
  tableName: typeof PORTAFOGLIO_STATE_TABLE | typeof KIMO_STATE_TABLE,
): Promise<Date | null> {
  const header = await prisma.navPfSyncState.findUnique({
    where: { tableName },
    select: { lastSyncedAt: true, failedAt: true },
  });
  const at = Math.max(header?.lastSyncedAt?.getTime() ?? 0, header?.failedAt?.getTime() ?? 0);
  return at ? new Date(at) : null;
}
