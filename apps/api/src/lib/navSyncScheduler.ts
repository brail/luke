/**
 * Scheduler for periodic NAV → local DB synchronization.
 *
 * Start: Fastify `onReady` hook (after the server is listening).
 * Stop: Fastify `preClose` hook (stops the timer; the mssql pool stays open until the exit, #347).
 *
 * Design:
 * - Global tick every minute.
 * - On each tick, for every entity (vendor, brand, season): if autoSyncEnabled=true
 *   and at least intervalMinutes have passed since its last attempt (`lastSyncAt`, written by
 *   every scheduled run, a failed one included), start the sync. Stored, not in memory, so a
 *   restart, a restore or another instance keeps the cadence (#311).
 * - The filter is re-read from the DB on every tick: changes to the interval or
 *   the enable flag take effect on the next tick (within 1 minute), with no restart.
 *
 * A sync error doesn't crash the server: it's logged and the next cycle starts
 * normally.
 */


import { NAV_MASTER_DATA_ENTITIES, NAV_SYNC_DEFAULT_INTERVAL_MINUTES, type NavMasterDataEntity } from '@luke/core';
import type { PrismaClient } from '@luke/db';
import { runNavSync } from '@luke/nav';

import { getConfig, getStoredConfigOrDefault, InvalidStoredConfigError } from './configManager';
import { toErrorMessage } from './error';
import { navLogger } from './logger';
import { guardMaintenance } from './maintenanceMode';
import { navReadyForScheduledRun } from './navConfig';
import { runOnNavPool } from './navPoolGate';
import { isRunDue } from './navSyncCadence';
import { notifyAdmins, notifyDeduped, SYSTEM_FAILURE_DEDUP_MS } from './notifications';
import { withSchedulerLock } from './schedulerLock';

import type { FastifyInstance } from 'fastify';

const TICK_INTERVAL_MS = 60 * 1000; // 1 minute

const ENTITIES = NAV_MASTER_DATA_ENTITIES;
export type Entity = NavMasterDataEntity;

// Per-entity flag: avoids concurrent syncs
const isRunning: Partial<Record<Entity, boolean>> = {};

/**
 * Registers the NAV sync scheduler as a Fastify plugin.
 * Starts a global 60-second tick on `onReady`; each tick re-reads per-entity
 * `NavSyncFilter` settings from the database so interval/enable changes take
 * effect within one minute without a restart. Stops the tick on `preClose`; the pool is left open.
 */
export function registerNavSyncScheduler(
  fastify: FastifyInstance,
  prisma: PrismaClient,
): void {
  let timer: ReturnType<typeof setInterval> | null = null;

  const syncEntity = async (entity: Entity) => {
    if (isRunning[entity]) return;

    isRunning[entity] = true;
    fastify.log.info({ entity }, 'NAV sync scheduler: starting entity sync');

    try {
      const report = await runNavSync(prisma, getConfig, navLogger, entity);
      const durationMs = report.completedAt.getTime() - report.startedAt.getTime();

      const r = report.result;
      if (r.skipped) {
        fastify.log.info({ entity }, 'NAV sync scheduler: entity skipped (filter disabled)');
      } else {
        fastify.log.info({ entity, upserted: r.upserted, unlinked: r.unlinked, errors: r.errors, durationMs }, 'NAV sync scheduler: entity completed');
      }

      await prisma.navSyncFilter
        .update({
          where: { entity },
          data: { lastSyncStatus: 'SUCCESS', lastSyncError: null, lastSyncAt: new Date() },
        })
        .catch(e => fastify.log.error({ err: e, entity }, 'Failed to persist NAV sync status'));
    } catch (err) {
      fastify.log.error({ err, entity }, 'NAV sync scheduler: sync failed');
      await prisma.navSyncFilter
        .update({
          where: { entity },
          data: {
            lastSyncStatus: 'FAILURE',
            lastSyncError: toErrorMessage(err).slice(0, 500),
            lastSyncAt: new Date(),
          },
        })
        .catch(e => fastify.log.error({ err: e, entity }, 'Failed to persist NAV sync failure status'));
      await notifyDeduped(prisma, `nav-sync:failure:${entity}`, SYSTEM_FAILURE_DEDUP_MS, () => notifyAdmins(prisma, {
        category: 'SYSTEM',
        title: `NAV sync ${entity} fallito`,
        message: toErrorMessage(err),
        data: { entity, type: 'nav_sync_failure' },
      })).catch(e => fastify.log.error({ err: e }, 'Failed to notify admins of sync failure'));
    } finally {
      isRunning[entity] = false;
    }
  };

  const tick = async () => {
    // Pre-check: if NAV isn't configured yet, avoid noisy errors on every boot
    const host = await getConfig(prisma, 'integrations.nav.host');
    if (!host) {
      fastify.log.debug('NAV sync scheduler: host not configured, tick skipped');
      return;
    }

    // A stored value the registry refuses stops the scheduled sync rather than reading as on.
    const syncEnabled = await getStoredConfigOrDefault(prisma, 'integrations.nav.syncEnabled').catch((error: unknown) => {
      if (!(error instanceof InvalidStoredConfigError)) throw error;
      fastify.log.error({ err: error }, 'NAV sync scheduler: stored integrations.nav.syncEnabled is invalid, tick skipped');
      return false;
    });
    if (!syncEnabled) {
      fastify.log.debug('NAV sync scheduler: sync disabled globally, tick skipped');
      return;
    }

    const due: NavMasterDataEntity[] = [];
    for (const entity of ENTITIES) {
      if (isRunning[entity]) continue;

      const filter = await prisma.navSyncFilter.findUnique({ where: { entity } });
      if (!filter?.autoSyncEnabled) continue;

      if (isRunDue(filter.lastSyncAt, filter.intervalMinutes ?? NAV_SYNC_DEFAULT_INTERVAL_MINUTES[entity])) due.push(entity);
    }
    // The whole configuration only when a run is due: an incomplete one skips it, recording nothing.
    if (due.length === 0 || !(await navReadyForScheduledRun(prisma, 'NAV sync scheduler', fastify.log))) return;

    for (const entity of due) {
      // Through the pool gate, then locked around syncEntity (not the outer tick): syncEntity is
      // fire-and-forget from here, so the tick itself returns almost instantly — the gate and the
      // lock must span the actual sync work. A run the gate, the lock or a restore keeps out
      // records nothing, so it runs at the next tick.
      // nosemgrep: luke-detached-work -- the tick's run, claimed by withSchedulerLock (a restore waits for it); the timer stops at preClose
      runOnNavPool(withSchedulerLock(prisma, `nav-sync:${entity}`, () => syncEntity(entity)))
        .catch(err => fastify.log.error({ err, entity }, 'NAV sync scheduler: sync could not start'));
    }
  };

  const guardedTick = guardMaintenance(prisma, 'nav-sync', tick);
  // A tick that fails (the database is down, say) is logged: left unhandled, the rejection would
  // stop the process.
  const run = () => guardedTick().catch(err => fastify.log.error({ err }, 'NAV sync scheduler: tick failed'));

  fastify.addHook('onReady', async () => {
    fastify.log.info('NAV sync scheduler: started (tick every 60s, per-entity intervals)');

    // First run right after ready
    // nosemgrep: luke-detached-work -- scheduler tick: its run claims through withSchedulerLock, and the timer stops at preClose
    void run();

    timer = setInterval(run, TICK_INTERVAL_MS);
  });

  fastify.addHook('preClose', async () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    // The pool stays open: a run still going uses it, and the exit ends its connections (#347).
    fastify.log.info('NAV sync scheduler: stopped');
  });
}
