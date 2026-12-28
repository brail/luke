/**
 * Boot recovery of an interrupted restore (#311), before the critical configuration is validated: a
 * restart that finds the restore marker comes back closed and tells the administrators what the restore
 * left. It never replays files and never reads the staged directory: what lies beyond the database is
 * the administrator's call. The marker stays until an administrator ends maintenance.
 *
 * - Unreadable marker: closed, storage held, the path logged with its own code.
 * - Otherwise the state is read from the database (`readRestoreState`), unless the marker says the
 *   restore never got past its close or had finished. A pending tail is completed here (the same
 *   transaction as a restore's) only when the schema is the one it was written for; else, and for a
 *   state that cannot be determined, storage is held.
 * - Then the lockdown is written back, and the outcome's audit row and the administrators' notice are
 *   written in one transaction, once per restore: the audit row (`traceId` = the restore's) is the key.
 *   A failure is logged and retried at the next boot.
 */

import type { MaintenanceModeState } from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { APPROVED_ADMIN_WHERE } from '../approvedUsers';
import { logAudit } from '../auditLog';
import { DEFAULT_STATE, holdRestoreLockdown, writeBackRestoreLockdown } from '../maintenanceMode';
import { pingRecipients, recipientsOf, writeNotifications, type NotificationRow } from '../notifications';
import { endEverySessionNow } from '../sessionRevocation';

import {
  holdStorageForRecovery,
  holdStorageForState,
  imageLatestMigration,
  readRestoreMarker,
  restoreMarkerPath,
  storageHoldMessage,
  writeRestoreMarker,
  type RestoreMarker,
} from './restoreMarker';
import { completeRestoreTail, readRestoreState, type RestoreState } from './restorePipeline';

import type { FastifyBaseLogger } from 'fastify';

type RecoveryLogger = Pick<FastifyBaseLogger, 'error' | 'info' | 'warn'>;

/** Where the interrupted restore left the instance once the boot is done with it. */
interface Recovery {
  state: RestoreState;
  /** Storage keys whose rows differed between the backup and this instance, when the boot completed the tail. */
  storageKeysDiffering: string[];
}

/** The state that keeps an instance closed when the marker cannot say which state the restore stored. */
function unreadableMarkerState(): MaintenanceModeState {
  return {
    ...DEFAULT_STATE,
    status: 'ACTIVE',
    activatedAt: new Date().toISOString(),
    message: 'Ripristino database interrotto',
    forceLogout: true,
  };
}

/**
 * Comes back closed after an interrupted restore and tells what it left. Never throws: what cannot be
 * done is logged, and the instance stays closed.
 */
export async function recoverInterruptedRestore(prisma: PrismaClient, log: RecoveryLogger): Promise<void> {
  const read = await readRestoreMarker();
  if (read.kind === 'absent') return;

  if (read.kind === 'unreadable') {
    holdRestoreLockdown(unreadableMarkerState());
    holdStorageForRecovery('unreadable');
    log.error(
      { err: read.cause, path: restoreMarkerPath(), code: 'RESTORE_MARKER_UNREADABLE' },
      'Restore recovery: the restore marker cannot be read; the instance stays closed and storage is held',
    );
    await endEverySessionNow(prisma, log);
    await writeBackRestoreLockdown(prisma, log);
    return;
  }

  const { marker } = read;
  holdRestoreLockdown(marker.maintenance);
  const recovery = await recover(prisma, marker, log);
  holdStorageForState(recovery.state);
  // A completed tail ended them itself; one left pending, or a state nobody can read, may hold the
  // backup's session versions.
  if (recovery.state === 'restored-tail-pending' || recovery.state === 'unknown') {
    await endEverySessionNow(prisma, log);
  }
  log.warn({ restoreId: marker.restoreId, phase: marker.phase, ...recovery }, 'Restore recovery: interrupted restore found');

  await writeBackRestoreLockdown(prisma, log);
  try {
    await recordOutcome(prisma, marker, recovery, log);
  } catch (err) {
    log.error({ err, restoreId: marker.restoreId }, 'Restore recovery: outcome not recorded; retried at the next start');
    return;
  }
  // Its outcome recorded, the marker settles on what the database holds, so that the entrypoint and
  // later starts read it without asking again: `applying` would refuse the next image for nothing.
  const settled = settledPhase(recovery.state);
  if (settled && settled !== marker.phase) {
    await writeRestoreMarker({ ...marker, phase: settled }).catch((err: unknown) => {
      log.error({ err }, 'Restore recovery: marker not settled; the next start reads the state again');
    });
  }
}

/** The phase a marker settles on once the state is known: none while the tail is pending or the state unknown. */
function settledPhase(state: RestoreState): RestoreMarker['phase'] | null {
  if (state === 'unchanged') return 'closed';
  if (state === 'restored') return 'finished';
  return null;
}

async function recover(prisma: PrismaClient, marker: RestoreMarker, log: RecoveryLogger): Promise<Recovery> {
  const none = { storageKeysDiffering: [] };
  if (marker.phase === 'closed') return { state: 'unchanged', ...none };
  if (marker.phase === 'finished') return { state: 'restored', ...none };
  // Past `closed` the snapshot id is always recorded; without it the marker cannot be read against the database.
  if (!marker.safetySnapshotId) return { state: 'unknown', ...none };

  const state = await readRestoreState(prisma, { stashSchema: marker.stashSchema, safetySnapshotId: marker.safetySnapshotId })
    .catch((err: unknown) => {
      log.error({ err }, 'Restore recovery: could not read where the restore left the database');
      return 'unknown' as const;
    });
  if (state !== 'restored-tail-pending') return { state, ...none };

  try {
    // The tail is completed only by the image that wrote it; the entrypoint refuses another one.
    const latest = await imageLatestMigration();
    if (latest !== marker.imageMigrationName) {
      log.error({ latest, expected: marker.imageMigrationName }, 'Restore recovery: another image; the pending tail is not completed');
      return { state, ...none };
    }
    const tail = await completeRestoreTail(prisma, {
      stashSchema: marker.stashSchema,
      preserveAuditLog: marker.preserveAuditLog,
      maintenance: marker.maintenance,
    });
    log.info(tail, 'Restore recovery: pending tail completed');
    return { state: 'restored', storageKeysDiffering: tail.storageKeysDiffering };
  } catch (err) {
    log.error({ err }, 'Restore recovery: the pending tail was not completed; storage stays held until a restart completes it');
    return { state, ...none };
  }
}

/** The administrators' notice of an interrupted restore; none for one that had finished. `marker` is as
 *  the restore left it: `finished` there means before the restart. */
function noticeOf(marker: RestoreMarker, { state, storageKeysDiffering }: Recovery): Pick<NotificationRow, 'title' | 'message'> | null {
  if (marker.phase === 'finished') return null;
  const interrupted = 'Un ripristino del backup è stato interrotto da un riavvio';
  const closedUntilEnded = "L'istanza resta in manutenzione finché un amministratore non la termina.";
  const message = {
    'unchanged': `${interrupted} prima di modificare il database: i dati sono quelli di prima. ${closedUntilEnded}`,
    'restored': `${interrupted} dopo aver ripristinato il database: i dati sono quelli del backup` +
      (marker.restoreFiles ? ', ma i file non sono stati ripristinati: ripeti il ripristino se ti servono' : '') +
      (storageKeysDiffering.length > 0 ? ". Le impostazioni di storage del backup erano diverse: l'istanza ha mantenuto le proprie" : '') +
      `. Controlla i dati. ${closedUntilEnded}`,
    'restored-tail-pending': storageHoldMessage('tail-pending'),
    'unknown': storageHoldMessage('unknown'),
  }[state];
  return { title: 'Ripristino interrotto', message };
}

/** The notice's rows, one per administrator who receives system notices. */
async function noticeRows(prisma: PrismaClient, marker: RestoreMarker, recovery: Recovery): Promise<NotificationRow[]> {
  const notice = noticeOf(marker, recovery);
  if (!notice) return [];
  const admins = await prisma.user.findMany({ where: APPROVED_ADMIN_WHERE, select: { id: true } });
  const recipients = await recipientsOf(prisma, admins.map(a => a.id), 'SYSTEM');
  return recipients.map(userId => ({ userId, category: 'SYSTEM', ...notice, data: { type: 'restore_interrupted', state: recovery.state } }));
}

/** The outcome's audit row and the notice, in one transaction, once per restore. */
async function recordOutcome(prisma: PrismaClient, marker: RestoreMarker, recovery: Recovery, log: RecoveryLogger): Promise<void> {
  const rows = await noticeRows(prisma, marker, recovery);

  const written = await prisma.$transaction(async tx => {
    const audited = await tx.auditLog.findFirst({
      where: { action: 'BACKUP_RESTORE', traceId: marker.restoreId },
      select: { id: true },
    });
    if (audited) return false;
    const completed = marker.phase === 'finished';
    await logAudit({ prisma: tx, traceId: marker.restoreId, logger: log }, {
      action: 'BACKUP_RESTORE',
      targetType: 'BackupRecord',
      targetId: marker.backupId,
      result: completed ? 'SUCCESS' : 'FAILURE',
      metadata: {
        errorCode: completed ? undefined : 'RESTORE_INTERRUPTED',
        restoreOutcome: recovery.state,
        preserveAuditLog: marker.preserveAuditLog,
        restoreFiles: marker.restoreFiles,
        safetySnapshotId: marker.safetySnapshotId ?? undefined,
        username: marker.username,
      },
    }, { tx });
    await writeNotifications(tx, rows);
    return true;
  });
  if (written) pingRecipients(rows);
}
