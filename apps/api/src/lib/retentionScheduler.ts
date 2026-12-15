/**
 * Age-based retention sweep for `AuditLog` and `Notification`/`NotificationDedupKey` — none of
 * these tables had a purge mechanism before this, so they grew unbounded (see
 * `docs/decisions/` for the AppConfig-driven pattern this mirrors from `backupScheduler.ts`) — and
 * for `CalendarDigestDelivery`, which shipped with its sweep and a fixed 30-day window.
 *
 * Daily tick, single lock (`retention-sweep`) shared by all the sweeps below — unlike
 * `backupScheduler.ts`, none of these need per-row side effects or a keep-N-most-recent floor, so
 * they share the same bounded "collect ids up to a cap → act → delete" shape via
 * `retentionSweep.ts` instead of `backupScheduler.ts`'s per-row prune loop.
 *
 * `sweepAuditLog` archives before deleting (`auditLogArchive.ts`) — audit history has compliance
 * value. `sweepNotifications`/`sweepDedupKeys`/`sweepDigestDeliveries` delete outright — read
 * notifications, expired dedup markers and past digest deliveries have none once past their window.
 */

import { randomUUID } from 'crypto';

import type { Prisma, PrismaClient } from '@luke/db';

import { getStorageProvider } from '../storage';

import { CRITICAL_AUDIT_ACTIONS } from './auditLog';
import { archiveAuditLogRows } from './auditLogArchive';
import {
  getAuditLogCriticalRetentionDays,
  getAuditLogRetentionDays,
  getNotificationDedupRetentionDays,
  getNotificationRetentionDays,
} from './configManager';
import { collectIdsOlderThan, deleteIdsInBatches } from './retentionSweep';
import { withSchedulerLock } from './schedulerLock';

import type { FastifyInstance } from 'fastify';

const TICK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * A digest delivery row only guards its own send day; kept this long after it for diagnosis. Fixed,
 * not configurable: nothing reads the rows once their day is over.
 */
const DIGEST_DELIVERY_RETENTION_DAYS = 30;

/** Hard cap on rows processed per tier per tick — bounds one tick's work; the remainder is picked up on the next tick. */
const MAX_ROWS_PER_TICK = 20000;

function cutoffDaysAgo(days: number): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

/**
 * Archives then deletes expired `AuditLog` rows, one tier at a time. A failed archive upload
 * aborts that tier only — its rows are left untouched for the next tick, while the other tier
 * still proceeds. The two tiers touch disjoint id sets and already isolate their own errors, so
 * they run concurrently rather than paying their latency twice.
 */
async function sweepAuditLog(
  prisma: PrismaClient,
  log: FastifyInstance['log'],
  tickId: string,
  retentionDays: number,
  criticalRetentionDays: number,
): Promise<void> {
  const criticalActions = [...CRITICAL_AUDIT_ACTIONS];

  const tiers: { tier: 'normal' | 'critical'; where: Prisma.AuditLogWhereInput }[] = [
    { tier: 'normal', where: { createdAt: { lt: cutoffDaysAgo(retentionDays) }, action: { notIn: criticalActions } } },
    { tier: 'critical', where: { createdAt: { lt: cutoffDaysAgo(criticalRetentionDays) }, action: { in: criticalActions } } },
  ];

  // Fetched once and shared: `getStorageProvider` memoizes a module-level singleton, and both
  // tiers write to the same bucket — no reason to re-resolve it per tier.
  const provider = await getStorageProvider(prisma);

  await Promise.all(tiers.map(async ({ tier, where }) => {
    const ids = await collectIdsOlderThan(
      (skip, take) => prisma.auditLog.findMany({ where, select: { id: true }, skip, take, orderBy: { createdAt: 'asc' } }),
      MAX_ROWS_PER_TICK,
    );
    if (ids.length === 0) return;

    try {
      const { key } = await archiveAuditLogRows(provider, prisma, ids, tickId, tier);
      const deleted = await deleteIdsInBatches(
        chunk => prisma.auditLog.deleteMany({ where: { id: { in: chunk } } }).then(r => r.count),
        ids,
      );
      log.info({ tier, deleted, archiveKey: key }, 'Retention sweep: audit log archived and removed');
    } catch (err) {
      log.error({ err, tier, candidateRows: ids.length }, 'Retention sweep: audit log archiving failed, rows kept for the next tick');
    }
  }));
}

/** Deletes read notifications past their retention window. Unread notifications are never swept. */
async function sweepNotifications(prisma: PrismaClient, log: FastifyInstance['log'], retentionDays: number): Promise<void> {
  const cutoff = cutoffDaysAgo(retentionDays);

  const ids = await collectIdsOlderThan(
    (skip, take) => prisma.notification.findMany({
      where: { isRead: true, readAt: { lt: cutoff } },
      select: { id: true },
      skip,
      take,
      orderBy: { readAt: 'asc' },
    }),
    MAX_ROWS_PER_TICK,
  );
  if (ids.length === 0) return;

  const deleted = await deleteIdsInBatches(
    chunk => prisma.notification.deleteMany({ where: { id: { in: chunk } } }).then(r => r.count),
    ids,
  );
  log.info({ deleted }, 'Retention sweep: read notifications removed');
}

/**
 * Deletes expired dedup markers. Keys may name an occurrence (`milestoneDeadlineScheduler.ts`), so
 * the table is bounded by the retention window, not by a fixed key set — still small enough for one
 * unbatched delete.
 */
async function sweepDedupKeys(prisma: PrismaClient, log: FastifyInstance['log'], dedupRetentionDays: number): Promise<void> {
  const { count } = await prisma.notificationDedupKey.deleteMany({
    where: { lastSentAt: { lt: cutoffDaysAgo(dedupRetentionDays) } },
  });
  if (count > 0) log.info({ deleted: count }, 'Retention sweep: notification dedup keys removed');
}

/** Deletes digest delivery rows whose send day ended more than the retention window ago. At most one row per user, calendar and day. */
async function sweepDigestDeliveries(prisma: PrismaClient, log: FastifyInstance['log']): Promise<void> {
  const { count } = await prisma.calendarDigestDelivery.deleteMany({
    where: { expiresAt: { lt: cutoffDaysAgo(DIGEST_DELIVERY_RETENTION_DAYS) } },
  });
  if (count > 0) log.info({ deleted: count }, 'Retention sweep: calendar digest deliveries removed');
}

async function runTick(prisma: PrismaClient, log: FastifyInstance['log']): Promise<void> {
  const tickId = randomUUID();

  // The 4 retention windows are independent of each other (same pattern as
  // `getBackupScheduleSettings`) — a single round trip instead of one per sweep.
  const [retentionDays, criticalRetentionDays, notificationRetentionDays, dedupRetentionDays] = await Promise.all([
    getAuditLogRetentionDays(prisma),
    getAuditLogCriticalRetentionDays(prisma),
    getNotificationRetentionDays(prisma),
    getNotificationDedupRetentionDays(prisma),
  ]);

  // The tables are disjoint and each already isolates its own errors (sweepAuditLog per tier, the
  // others via `allSettled` here) — no reason to pay their latency in sequence, nor to skip the
  // remaining sweeps if one fails.
  const results = await Promise.allSettled([
    sweepAuditLog(prisma, log, tickId, retentionDays, criticalRetentionDays),
    sweepNotifications(prisma, log, notificationRetentionDays),
    sweepDedupKeys(prisma, log, dedupRetentionDays),
    sweepDigestDeliveries(prisma, log),
  ]);
  for (const result of results) {
    if (result.status === 'rejected') {
      log.error({ err: result.reason }, 'Retention sweep: one sweep failed, the others went ahead anyway');
    }
  }
}

/**
 * Registers the retention scheduler as a Fastify plugin (`onReady`/`preClose`), same pattern as
 * the other tick-based schedulers (`backupScheduler`, `calendarDigestScheduler`, ...).
 */
export function registerRetentionScheduler(fastify: FastifyInstance, prisma: PrismaClient): void {
  let timer: ReturnType<typeof setInterval> | null = null;

  const lockedTick = withSchedulerLock(prisma, 'retention-sweep', () => runTick(prisma, fastify.log));
  const run = () =>
    lockedTick().catch(err =>
      fastify.log.error({ err }, 'Retention sweep: unhandled error')
    );

  fastify.addHook('onReady', async () => {
    fastify.log.info('Retention sweep: started (tick every 24h, audit log + notifications + dedup keys + digest deliveries)');
    // nosemgrep: luke-detached-work -- scheduler tick: its run claims through withSchedulerLock, and the timer stops at preClose
    timer = setInterval(() => void run(), TICK_INTERVAL_MS);
  });

  fastify.addHook('preClose', async () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    fastify.log.info('Retention sweep: stopped');
  });
}
