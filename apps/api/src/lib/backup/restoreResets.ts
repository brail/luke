/**
 * What this process forgets once a restore may have rewritten the database (#311): every in-memory
 * copy of restored data, so that the next read serves the restored rows, and the scheduler lock rows
 * the backup caught, the one entry that writes to the database. Each entry runs on its own:
 * one that throws is logged and the others still run. The restore runs them first in its `finally`,
 * whenever it closed the instance, before its maintenance state is written back.
 *
 * Completeness rests on review, not on a scan of the sources: a new in-memory copy of data a restore
 * replaces joins this list, or the exempt list below with its reason.
 *
 * Exempt:
 * - the storage provider: a restore never moves the instance to another store (ADR-059);
 * - copies that refresh themselves within 5 seconds: the rate-limit policies, the global limits, the
 *   maintenance state (also overwritten by the restore's write-back);
 * - the NAV pool and the Google client: compared with the stored settings at each use;
 * - the calendar digest's `settled` memo: decided by luke-lead (#311);
 * - observations, not data: presence, SSE connections and their short-lived tickets (the write-back's
 *   forced sign-out ends other roles' sessions).
 */

import { invalidateRbacCache } from '@luke/core/server';
import type { PrismaClient } from '@luke/db';

import { resetGoogleSyncState } from '../../services/googleCalendarSync.service';
import { idempotencyStore } from '../idempotency';
import { resetLdapBreakers } from '../ldapClient';
import { dropCalendarNotificationBuffer } from '../notifications';
import { releaseRestoredSchedulerLocks } from '../schedulerLock';
import { clearTokenVersionCache } from '../tokenVersionCache';

import { forgetLatestMigrationName } from './dumpPipeline';

import type { FastifyBaseLogger } from 'fastify';

interface RestoreReset {
  name: string;
  reset: (prisma: PrismaClient) => unknown;
}

export const RESTORE_RESETS = [
  { name: 'token versions', reset: clearTokenVersionCache },
  { name: 'RBAC configuration', reset: invalidateRbacCache },
  { name: 'LDAP circuit breakers', reset: resetLdapBreakers },
  { name: 'latest migration name', reset: forgetLatestMigrationName },
  { name: 'Google sync state', reset: resetGoogleSyncState },
  { name: 'calendar notification buffer', reset: dropCalendarNotificationBuffer },
  { name: 'idempotency results', reset: () => idempotencyStore.forgetResults() },
  { name: 'restored scheduler locks', reset: releaseRestoredSchedulerLocks },
] as const satisfies readonly RestoreReset[];

/** Runs every reset; one that throws is logged, the others still run. Never throws. */
export async function runRestoreResets(
  prisma: PrismaClient,
  log: Pick<FastifyBaseLogger, 'error'>,
  resets: readonly RestoreReset[] = RESTORE_RESETS,
): Promise<void> {
  for (const { name, reset } of resets) {
    try {
      await reset(prisma);
    } catch (err) {
      log.error({ err, reset: name }, 'Restore: an in-memory reset failed; that copy may serve pre-restore data');
    }
  }
}
