/**
 * The periodic NAV → Postgres sync of one sales replica: the order portfolio
 * (`portafoglioSyncScheduler.ts`) and KIMO-FASHION (`kimoSyncScheduler.ts`) are its two instances.
 *
 * - One tick a minute, from Fastify's `onReady` to its `preClose`.
 * - Every tick reads `autoSyncEnabled` and `intervalMinutes` from the replica's NavSyncFilter row, so a
 *   change takes effect within a minute without a restart, and the last attempt from its header state
 *   row. With no configuration row the automatic sync is off.
 * - A failed sync is logged, recorded and notified; it never stops the server.
 */

import { NAV_SYNC_DEFAULT_INTERVAL_MINUTES } from '@luke/core';
import type { PrismaClient } from '@luke/db';
import { getNavDbConfig, getPool } from '@luke/nav';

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

type Pool = Awaited<ReturnType<typeof getPool>>;

interface ReplicaSyncConfig<TResult extends { error?: string }> {
  entity: 'portafoglio' | 'kimo';
  /** The replica's name in log lines and in the admins' notice. */
  logName: string;
  noticeName: string;
  /** The header table's state row, which holds the replica's last attempt and failure. */
  stateTable: Parameters<typeof recordReplicaFailure>[1];
  sync: (pool: Pool, company: string, prisma: PrismaClient, log: typeof navLogger) => Promise<TResult>;
  /** The result of a run that threw. */
  failedResult: (outcome: { totalDurationMs: number; error: string }) => TResult;
}

const TICK_INTERVAL_MS = 60 * 1000;

/** One replica's scheduler: its state (the running flag, the client) belongs to the instance. */
export function createReplicaSyncScheduler<TResult extends { error?: string }>(config: ReplicaSyncConfig<TResult>) {
  const { entity, stateTable } = config;
  const lock = `${entity}-sync` as const;
  const name = `${config.logName} sync scheduler`;
  let running = false;
  let client: PrismaClient | null = null;

  /** Logs and records a failed sync, and tells the admins at most once per `SYSTEM_FAILURE_DEDUP_MS`. */
  async function failed(prisma: PrismaClient, logged: object, error: unknown): Promise<void> {
    navLogger.error(logged, `${name}: sync failed`);
    await recordReplicaFailure(prisma, stateTable, navLogger);
    await notifyDeduped(prisma, `${lock}:failure`, SYSTEM_FAILURE_DEDUP_MS, () => notifyAdmins(prisma, {
      category: 'SYSTEM',
      title: `${config.noticeName} sync fallito`,
      message: toErrorMessage(error),
      data: { type: `${entity}_sync_failure` },
    })).catch(e => navLogger.error({ err: e }, 'Failed to notify admins of sync failure'));
  }

  async function runSync(): Promise<TResult | null> {
    if (running || !client) return null;

    running = true;
    const startedAt = Date.now();
    const prisma = client;
    sseStore.pushToAll({ type: 'sync-state', entity, isRunning: true });

    try {
      const navConfig = await getNavDbConfig(prisma, getConfig);
      const pool = await getPool(navConfig);
      const result = await config.sync(pool, navConfig.company, prisma, navLogger);
      // A failed table comes back as a value, not a throw: it is a failed run all the same.
      if (result.error) await failed(prisma, { error: result.error }, result.error);
      return result;
    } catch (err) {
      await failed(prisma, { err }, err);
      // A thrown run (NAV unreachable, a query failed) is a failed run, as a failed table is (#362). Its
      // cause stays in the log and the admins' notice: the result carries a fixed text.
      return config.failedResult({ totalDurationMs: Date.now() - startedAt, error: 'The sync threw: see the log' });
    } finally {
      running = false;
      sseStore.pushToAll({ type: 'sync-state', entity, isRunning: false });
    }
  }

  return {
    /**
     * Runs a sync now, under the same lock as the scheduled one, so a manual run never overlaps a run on
     * another instance (#107). The caller runs it through the NAV pool gate.
     *
     * @returns Sync result, with `error` when the run failed or threw; `'busy'` if a sync holds the lock,
     *   here or on another instance; `null` if the scheduler is not registered or its lock could not be
     *   taken or released. The caller checks the NAV configuration first (#362).
     */
    triggerNow: async (): Promise<TResult | null | 'busy'> => (client ? runManually(client, lock, runSync) : null),

    /** Whether a sync is in progress in this process. */
    isRunning: (): boolean => running,

    /** Starts the tick on `onReady` and stops it on `preClose`. */
    register(fastify: FastifyInstance, prisma: PrismaClient): void {
      client = prisma;
      let timer: ReturnType<typeof setInterval> | null = null;

      const tick = async () => {
        if (running) return;

        const host = await getConfig(prisma, 'integrations.nav.host');
        if (!host) return;

        const schedule = await prisma.navSyncFilter.findUnique({
          where: { entity },
          select: { autoSyncEnabled: true, intervalMinutes: true },
        });
        if (!schedule?.autoSyncEnabled) return;

        // From the stored last attempt, so a restart, a restore or another instance keeps the cadence (#311).
        const interval = schedule.intervalMinutes ?? NAV_SYNC_DEFAULT_INTERVAL_MINUTES[entity];
        if (!isRunDue(await readReplicaAttempt(prisma, stateTable), interval)) return;

        if (!(await navReadyForScheduledRun(prisma, name, fastify.log))) return;

        // Gate, then lock, around runSync (not the outer tick): runSync is fire-and-forget from here,
        // so the tick returns almost instantly — the gate and the lock must span the actual sync work.
        // nosemgrep: luke-detached-work -- the tick's run, claimed by withSchedulerLock (a restore waits for it); the timer stops at preClose
        runOnNavPool(withSchedulerLock(prisma, lock, runSync))
          .catch(err => fastify.log.error({ err }, `${name}: sync could not start`));
      };

      const guardedTick = guardMaintenance(prisma, lock, tick);
      // A tick that fails (the database is down, say) is logged: left unhandled, the rejection would
      // stop the process.
      const run = () => guardedTick().catch(err => fastify.log.error({ err }, `${name}: tick failed`));

      fastify.addHook('onReady', async () => {
        fastify.log.info(`${name}: started (tick every minute, configurable interval)`);

        // nosemgrep: luke-detached-work -- scheduler tick: its run claims through withSchedulerLock, and the timer stops at preClose
        void run();

        timer = setInterval(run, TICK_INTERVAL_MS);
      });

      fastify.addHook('preClose', async () => {
        if (timer !== null) {
          clearInterval(timer);
          timer = null;
        }
        fastify.log.info(`${name}: stopped`);
      });
    },
  };
}
