/**
 * Automatic backup scheduling + retention pruning.
 *
 * Hourly tick. Once `backup.schedule.enabled` is on, kicks off a `trigger=SCHEDULED` backup —
 * same engine (`runBackupJob`) as a manual create, just with no `createdById` — at the first tick
 * at or after `backup.schedule.dailyTime` in the business time zone (`app.defaultTimezone`). Read
 * from the database, not from memory: a `SCHEDULED` record created at or after the slot that has not
 * failed (completed, or still running) means the slot has had its run, so a restart never repeats a
 * good one; a failed or interrupted run is tried again at the next tick, up to
 * `MAX_SCHEDULED_ATTEMPTS` per slot (#349). A slot crossed between two ticks (23:30 with
 * ticks at :15) runs at the next tick, after midnight, still counted as that slot's run. The same
 * rule catches up on purpose: enabling the schedule after today's slot, or moving `dailyTime` later
 * on a day whose slot already ran, runs a backup at the next tick, since the most recent slot has
 * none yet.
 *
 * Every tick — independently of whether scheduling is enabled — also:
 * - Reaps the `RUNNING`/`PENDING` backups no backup work in this process owns any more
 *   (`liveBackupRecords`, #349): they are marked `FAILED` whatever their age, while a live one is
 *   never touched however long it runs. The start marks every such record `FAILED` at once
 *   (`failInterruptedBackups` in `server.ts`).
 * - Prunes retention: deletes `COMPLETED` backups (blob + sidecar + record) past their
 *   `expiresAt`, always keeping at least `backup.retentionMinCount` of the most recent ones —
 *   the one category with genuine safety-net value, hence the floor. `FAILED` backups past
 *   their `expiresAt` are deleted too, but with no floor: a failed attempt has no recovery
 *   value once expired, so there's nothing worth keeping N of. `PRE_RESTORE_SAFETY`/
 *   `PRE_MIGRATION_SAFETY` snapshots are never swept here — see `createPendingBackupRecord` in
 *   dumpPipeline.ts, their `expiresAt` is always `null`.
 */

import { addCalendarDays, calendarDateIn, instantAt, UNFINISHED_BACKUP_STATUSES } from '@luke/core';
import type { BackupScope, BackupStatus, PrismaClient } from '@luke/db';

import { getStorageProvider } from '../storage';

import { createPendingBackupRecord, deleteBackupBlob, runBackupJob } from './backup/dumpPipeline';
import { liveBackupRecords, tryClaimBackupWork, type BackupWorkClaim } from './backup/exclusion';
import { getBackupScheduleSettings, getConfigOrDefault } from './configManager';
import { notifyAdmins, notifyDeduped, SYSTEM_FAILURE_DEDUP_MS } from './notifications';
import { withSchedulerLock } from './schedulerLock';

import type { FastifyInstance } from 'fastify';

const TICK_INTERVAL_MS = 60 * 60 * 1000;

/** How many failed scheduled runs a slot gets before the tick stops trying it again (#349). */
const MAX_SCHEDULED_ATTEMPTS = 3;

/**
 * The most recent scheduled instant at or before `now`: today's `dailyTime` in the business zone,
 * or yesterday's while today's is still ahead. Pure.
 */
export function latestBackupSlot(now: Date, dailyTime: string, timeZone: string): Date {
  const today = calendarDateIn(now, timeZone);
  const slot = instantAt(today, dailyTime, timeZone);
  return slot <= now ? slot : instantAt(addCalendarDays(today, -1), dailyTime, timeZone);
}

async function runScheduledBackup(
  prisma: PrismaClient,
  log: FastifyInstance['log'],
  scope: BackupScope,
  notifyOnFailure: boolean,
  owner: BackupWorkClaim,
): Promise<void> {
  const record = await createPendingBackupRecord(prisma, { scope, trigger: 'SCHEDULED' }, owner);
  log.info({ backupId: record.id, scope }, 'Backup scheduler: starting scheduled backup');

  await runBackupJob({ prisma, backupId: record.id, scope, logger: log });

  const result = await prisma.backupRecord.findUnique({
    where: { id: record.id },
    select: { status: true, errorMessage: true },
  });
  if (result?.status === 'COMPLETED' || !notifyOnFailure) return;
  await notifyScheduledFailure(prisma, log, record.id, result?.errorMessage ?? null);
}

/** Tells the administrators a scheduled backup failed, at most once per dedup window. */
async function notifyScheduledFailure(
  prisma: PrismaClient,
  log: FastifyInstance['log'],
  backupId: string,
  errorMessage: string | null,
): Promise<void> {
  await notifyDeduped(prisma, 'backup-schedule:failure', SYSTEM_FAILURE_DEDUP_MS, () => notifyAdmins(prisma, {
    category: 'SYSTEM',
    title: 'Backup pianificato fallito',
    message: errorMessage ?? 'Errore sconosciuto',
    data: { type: 'backup_schedule_failure', backupId },
  })).catch(e => log.error({ err: e }, 'Failed to notify admins of scheduled backup failure'));
}

/**
 * The backup due when the stored scope is invalid: skipped, not run with the default `DB`, which
 * would silently drop the files. Logged, and notified under its own key so that a real failure
 * right after the fix is still reported.
 */
async function skipScheduledBackup(
  prisma: PrismaClient,
  log: FastifyInstance['log'],
  notifyOnFailure: boolean,
): Promise<void> {
  log.error({ key: 'backup.schedule.scope' }, 'Backup scheduler: stored scope is invalid, scheduled backup skipped');
  if (!notifyOnFailure) return;
  await notifyDeduped(prisma, 'backup-schedule:invalid-scope', SYSTEM_FAILURE_DEDUP_MS, () => notifyAdmins(prisma, {
    category: 'SYSTEM',
    title: 'Backup pianificato non eseguito',
    message: 'Il contenuto salvato non è valido: sceglilo in Backup automatici e salva.',
    data: { type: 'backup_schedule_failure' },
  })).catch(e => log.error({ err: e }, 'Failed to notify admins of a skipped scheduled backup'));
}

/**
 * Marks the backup records left in `RUNNING`/`PENDING` as `FAILED` when no backup work in this process
 * owns them (`liveBackupRecords`, #349), and tells the administrators of a scheduled one when its
 * failure notices are on. At the start nothing is owned yet, so every one is failed: one API replica
 * (ADR-011), none of them still runs. The candidates are read first and filtered after the read, so a
 * record created meanwhile, owned before its row exists, is never among them. Never throws: a failure
 * is logged, and the next tick tries again.
 */
export async function failInterruptedBackups(
  prisma: PrismaClient,
  log: FastifyInstance['log'],
  when: 'start' | 'tick' = 'start'
): Promise<void> {
  let scheduled: { id: string; errorMessage: string | null } | undefined;
  try {
    const candidates = await prisma.backupRecord.findMany({
      where: { status: { in: [...UNFINISHED_BACKUP_STATUSES] } },
      select: { id: true },
    });
    const live = liveBackupRecords();
    const unowned = candidates.map(({ id }) => id).filter(id => !live.has(id));
    if (unowned.length === 0) return;
    const failed = await prisma.backupRecord.updateManyAndReturn({
      where: { id: { in: unowned }, status: { in: [...UNFINISHED_BACKUP_STATUSES] } },
      data: {
        status: 'FAILED',
        errorMessage: when === 'start'
          ? 'Job interrotto da un riavvio del server'
          : 'Job interrotto: nessun processo lo stava più eseguendo',
      },
      select: { id: true, trigger: true, errorMessage: true },
    });
    if (failed.length === 0) return;
    log.warn({ count: failed.length, when }, 'Backup records: interrupted jobs marked as failed');
    scheduled = failed.find(({ trigger }) => trigger === 'SCHEDULED');
  } catch (err) {
    log.error({ err }, 'Backup records: interrupted jobs not marked as failed');
    return;
  }
  if (!scheduled) return;
  try {
    if ((await getBackupScheduleSettings(prisma)).notifyOnFailure) {
      await notifyScheduledFailure(prisma, log, scheduled.id, scheduled.errorMessage);
    }
  } catch (err) {
    log.error({ err, backupId: scheduled.id }, 'Backup records: the interrupted scheduled backup could not be notified');
  }
}

/**
 * Retention floor per terminal `BackupStatus` — how many of the most recent expired-eligible
 * backups of that status to always keep; `null` means the status isn't eligible for this
 * expiry-based pruning at all. `PENDING`/`RUNNING` are transient, not terminal — `failInterruptedBackups`
 * handles those. A `Record` over the *full* enum, not just the statuses handled today, so a future
 * `BackupStatus` addition fails to typecheck here until it's given an explicit floor — it can't
 * silently fall through unreaped.
 */
function retentionFloorByStatus(retentionMinCount: number): Record<BackupStatus, number | null> {
  return {
    PENDING: null,
    RUNNING: null,
    COMPLETED: retentionMinCount, // the only category with genuine safety-net value
    FAILED: 0, // nothing worth keeping N of once expired
  };
}

/**
 * Deletes backups past their `expiresAt`, per-status floor from `retentionFloorByStatus`, each with
 * its blob and sidecar: a `FAILED` one too, since the upload precedes the final status write.
 */
async function pruneExpiredBackups(
  prisma: PrismaClient,
  log: FastifyInstance['log'],
  retentionMinCount: number,
): Promise<void> {
  const floors = retentionFloorByStatus(retentionMinCount);
  const eligibleStatuses = (Object.keys(floors) as BackupStatus[]).filter(status => floors[status] !== null);

  const expiredByStatus = await Promise.all(
    eligibleStatuses.map(status =>
      prisma.backupRecord.findMany({
        where: { status, expiresAt: { lt: new Date() } },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
        skip: floors[status]!,
      })
    )
  );

  const toDelete = expiredByStatus.flat();
  if (toDelete.length === 0) return;

  const provider = await getStorageProvider(prisma);
  const results = await Promise.allSettled(toDelete.map(async backup => {
    // Storage delete failures abort this one record (not caught here) — the row survives
    // for a retry next tick, rather than silently orphaning its blob in storage forever.
    await deleteBackupBlob(provider, backup.id);
    await prisma.backupRecord.delete({ where: { id: backup.id } });
  }));

  results.forEach((result, i) => {
    if (result.status === 'rejected') {
      log.error({ err: result.reason, backupId: toDelete[i].id }, 'Backup retention: pruning failed for this backup');
    }
  });
  const deleted = results.filter(r => r.status === 'fulfilled').length;
  log.info({ deleted, retentionMinCount }, 'Backup retention: pruning completed');
}

/**
 * One scheduler tick: the backup due, if any, then reaping and pruning. `owner` is the tick's backup
 * work, which owns the scheduled record it creates. Exported for tests.
 */
export async function runTick(prisma: PrismaClient, log: FastifyInstance['log'], owner: BackupWorkClaim): Promise<void> {
  const now = new Date();
  const [config, timeZone] = await Promise.all([
    getBackupScheduleSettings(prisma),
    getConfigOrDefault(prisma, 'app.defaultTimezone'),
  ]);

  if (config.enabled) {
    const slot = latestBackupSlot(now, config.dailyTime, timeZone);
    const slotRuns = await prisma.backupRecord.findMany({
      where: { trigger: 'SCHEDULED', createdAt: { gte: slot } },
      select: { status: true },
    });
    // Run when every run of the slot so far failed (none at all included), below the attempt cap.
    if (slotRuns.every(({ status }) => status === 'FAILED') && slotRuns.length < MAX_SCHEDULED_ATTEMPTS) {
      if (config.scope === null) await skipScheduledBackup(prisma, log, config.notifyOnFailure);
      else await runScheduledBackup(prisma, log, config.scope, config.notifyOnFailure, owner);
    }
  }
  await failInterruptedBackups(prisma, log, 'tick');
  await pruneExpiredBackups(prisma, log, config.retentionMinCount);
}

/**
 * The scheduled tick as backup work (#308): skipped whole while a restore runs or is still closing the
 * instance, before its scheduler lock, whose row `pg_restore` rewrites. The next tick runs the latest
 * slot's backup if it is still missing, and the pruning. Exported for tests.
 */
export async function runBackupSchedulerTick(prisma: PrismaClient, log: FastifyInstance['log']): Promise<void> {
  const release = tryClaimBackupWork();
  if (typeof release === 'string') {
    log.info({ reason: release }, 'Backup scheduler: a restore keeps backup work out, tick skipped');
    return;
  }
  try {
    await withSchedulerLock(prisma, 'backup', () => runTick(prisma, log, release))();
  } finally {
    release();
  }
}

/**
 * Registers the backup scheduler as a Fastify plugin (`onReady`/`preClose`), same pattern as
 * the other tick-based schedulers (`calendarDigestScheduler`, `milestoneDeadlineScheduler`, ...).
 */
export function registerBackupScheduler(fastify: FastifyInstance, prisma: PrismaClient): void {
  let timer: ReturnType<typeof setInterval> | null = null;

  const run = () =>
    runBackupSchedulerTick(prisma, fastify.log).catch(err =>
      fastify.log.error({ err }, 'Backup scheduler: unhandled error')
    );

  fastify.addHook('onReady', async () => {
    fastify.log.info('Backup scheduler: started (hourly tick, scheduled backup + retention pruning)');
    // nosemgrep: luke-detached-work -- scheduler tick: its run claims through withSchedulerLock, and the timer stops at preClose
    timer = setInterval(() => void run(), TICK_INTERVAL_MS);
  });

  fastify.addHook('preClose', async () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    fastify.log.info('Backup scheduler: stopped');
  });
}
