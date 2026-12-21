/**
 * Periodic scheduler for NAV → Postgres synchronisation of KIMO-FASHION tables.
 *
 * Design mirrors `portafoglioSyncScheduler`:
 * - Global tick every 1 minute.
 * - Reads `autoSyncEnabled` and `intervalMinutes` from NavSyncFilter (entity = 'kimo') on every tick,
 *   and the last attempt from the header state row.
 * - `triggerKimoSyncNow()` is exposed for manual triggers from the tRPC handler.
 * - Sync errors are logged but do not crash the server.
 */


import { NAV_SYNC_DEFAULT_INTERVAL_MINUTES } from '@luke/core';
import type { PrismaClient } from '@luke/db';
import { getNavDbConfig, getPool, KIMO_STATE_TABLE, syncKimoNow, type KimoSyncResult } from '@luke/nav';

import { getConfig } from './configManager';
import { toErrorMessage } from './error';
import { navLogger } from './logger';
import { guardMaintenance } from './maintenanceMode';
import { navReadyForScheduledRun } from './navConfig';
import { runOnNavPool } from './navPoolGate';
import { isRunDue, readReplicaAttempt } from './navSyncCadence';
import { notifyAdmins, notifyDeduped, SYSTEM_FAILURE_DEDUP_MS } from './notifications';
import { recordReplicaFailure } from './replicaAvailability';
import { runManually, withSchedulerLock } from './schedulerLock';
import { sseStore } from './sseStore';

import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';

export type { KimoSyncResult };

// ─── Module-level state ───────────────────────────────────────────────────────

const TICK_INTERVAL_MS = 60 * 1000;

let _isRunning = false;
let _prisma: PrismaClient | null = null;

// ─── Internal runner ──────────────────────────────────────────────────────────

/** Tells the admins a sync failed, at most once per `SYSTEM_FAILURE_DEDUP_MS`. */
async function notifyFailure(prisma: PrismaClient, log: Logger, error: unknown): Promise<void> {
  await notifyDeduped(prisma, 'kimo-sync:failure', SYSTEM_FAILURE_DEDUP_MS, () => notifyAdmins(prisma, {
    category: 'SYSTEM',
    title: 'KIMO sync fallito',
    message: toErrorMessage(error),
    data: { type: 'kimo_sync_failure' },
  })).catch(e => log.error({ err: e }, 'Failed to notify admins of sync failure'));
}

async function _runSync(): Promise<KimoSyncResult | null> {
  if (_isRunning || !_prisma) return null;

  _isRunning = true;
  const startedAt = Date.now();
  const log = navLogger;
  const prisma = _prisma;
  sseStore.pushToAll({ type: 'sync-state', entity: 'kimo', isRunning: true });

  try {
    const navConfig = await getNavDbConfig(prisma, getConfig);
    const pool = await getPool(navConfig);
    const result = await syncKimoNow(pool, navConfig.company, prisma, log);
    // A failed table comes back as a value, not a throw: it is a failed run all the same.
    if (result.error) {
      log.error({ error: result.error }, 'Kimo sync scheduler: sync failed');
      await recordReplicaFailure(prisma, KIMO_STATE_TABLE, log);
      await notifyFailure(prisma, log, result.error);
    }
    return result;
  } catch (err) {
    log.error({ err }, 'Kimo sync scheduler: sync failed');
    await recordReplicaFailure(prisma, KIMO_STATE_TABLE, log);
    await notifyFailure(prisma, log, err);
    // A thrown run (NAV unreachable, a query failed) is a failed run, as a failed table is (#362). Its
    // cause stays in the log and the admins' notice: the result carries a fixed text.
    return { stats: [], totalDurationMs: Date.now() - startedAt, error: 'The sync threw: see the log' };
  } finally {
    _isRunning = false;
    sseStore.pushToAll({ type: 'sync-state', entity: 'kimo', isRunning: false });
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Triggers an immediate KIMO sync run, under the same lock as the scheduled one, so a manual
 * run never overlaps a run on another instance (#107). The caller runs it through the NAV pool gate.
 *
 * @returns Sync result, with `error` when the run failed or threw; `'busy'` if a sync holds the lock,
 *   here or on another instance; `null` if the scheduler is not registered or its lock could not be
 *   taken or released. The caller checks the NAV configuration first (#362).
 */
export async function triggerKimoSyncNow(): Promise<KimoSyncResult | null | 'busy'> {
  return _prisma ? runManually(_prisma, 'kimo-sync', _runSync) : null;
}

/** Returns `true` if a KIMO sync is currently in progress. */
export function isKimoSyncRunning(): boolean {
  return _isRunning;
}

// ─── Fastify registration ─────────────────────────────────────────────────────

/**
 * Registers the KIMO sync scheduler as a Fastify plugin.
 * Starts the tick interval on `onReady` and clears it on `preClose`.
 */
export function registerKimoSyncScheduler(
  fastify: FastifyInstance,
  prisma: PrismaClient,
): void {
  _prisma = prisma;
  let timer: ReturnType<typeof setInterval> | null = null;

  const tick = async () => {
    if (_isRunning) return;

    const host = await getConfig(prisma, 'integrations.nav.host');
    if (!host) return;

    const config = await prisma.navSyncFilter.findUnique({
      where: { entity: 'kimo' },
      select: { autoSyncEnabled: true, intervalMinutes: true },
    });

    if (!config?.autoSyncEnabled) return;

    // From the stored last attempt, so a restart, a restore or another instance keeps the cadence (#311).
    if (!isRunDue(await readReplicaAttempt(prisma, KIMO_STATE_TABLE), config.intervalMinutes ?? NAV_SYNC_DEFAULT_INTERVAL_MINUTES.kimo)) return;

    if (!(await navReadyForScheduledRun(prisma, 'Kimo sync scheduler', fastify.log))) return;

    // Gate, then lock, around _runSync (not the outer tick): _runSync is fire-and-forget from here,
    // so the tick returns almost instantly — the gate and the lock must span the actual sync work.
    // nosemgrep: luke-detached-work -- the tick's run, claimed by withSchedulerLock (a restore waits for it); the timer stops at preClose
    runOnNavPool(withSchedulerLock(prisma, 'kimo-sync', _runSync))
      .catch(err => fastify.log.error({ err }, 'Kimo sync scheduler: sync could not start'));
  };

  const guardedTick = guardMaintenance(prisma, 'kimo-sync', tick);
  // A tick that fails (the database is down, say) is logged: left unhandled, the rejection would
  // stop the process.
  const run = () => guardedTick().catch(err => fastify.log.error({ err }, 'Kimo sync scheduler: tick failed'));

  fastify.addHook('onReady', async () => {
    fastify.log.info('Kimo sync scheduler: started (tick every minute, configurable interval)');

    // nosemgrep: luke-detached-work -- scheduler tick: its run claims through withSchedulerLock, and the timer stops at preClose
    void run();

    timer = setInterval(run, TICK_INTERVAL_MS);
  });

  fastify.addHook('preClose', async () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    fastify.log.info('Kimo sync scheduler: stopped');
  });
}
