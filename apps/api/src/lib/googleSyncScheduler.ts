import type { PrismaClient } from '@luke/db';

import { sweepGoogle } from '../services/googleCalendarSync.service';

import { guardMaintenance } from './maintenanceMode';
import { withSchedulerLock } from './schedulerLock';

import type { FastifyInstance } from 'fastify';

/** The sweep's pace: what a change's own sync missed reaches Google within it (ADR-054, #110). */
const TICK_INTERVAL_MS = 10 * 60 * 1000;

/** First sweep soon after start-up: changes whose sync a restart cut off do not wait a whole tick. */
const FIRST_RUN_DELAY_MS = 30_000;

/**
 * Registers the Google Calendar sweep (`sweepGoogle`: the calendar GC, then a pass over every season
 * calendar) as a Fastify plugin: once shortly after start-up, then every 10 minutes. Skipped during
 * maintenance and while a restore waits or runs: its lock holds the restore's claim for the whole
 * sweep, so a restore asked for meanwhile waits for it, and each pass claims on its own, so the sweep
 * ends after the pass it is in (#311, ADR-054). Without Google credentials it does nothing; with
 * event sync off, only the GC runs.
 */
export function registerGoogleSyncScheduler(fastify: FastifyInstance, prisma: PrismaClient): void {
  let firstRun: ReturnType<typeof setTimeout> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const sweep = withSchedulerLock(prisma, 'google-sync', () => sweepGoogle(prisma, fastify.log));
  const guardedTick = guardMaintenance(prisma, 'google-sync', async () => {
    await sweep();
  });
  const run = () => guardedTick().catch(err => fastify.log.error({ err }, 'Google Calendar sweep failed'));

  fastify.addHook('onReady', async () => {
    fastify.log.info({ intervalMs: TICK_INTERVAL_MS }, 'Google Calendar sweep scheduler: started');
    // nosemgrep: luke-detached-work -- scheduler tick: its run claims through withSchedulerLock, and the timer stops at preClose
    firstRun = setTimeout(() => void run(), FIRST_RUN_DELAY_MS);
    // nosemgrep: luke-detached-work -- scheduler tick: its run claims through withSchedulerLock, and the timer stops at preClose
    timer = setInterval(() => void run(), TICK_INTERVAL_MS);
  });

  fastify.addHook('preClose', async () => {
    if (firstRun !== null) clearTimeout(firstRun);
    if (timer !== null) clearInterval(timer);
    firstRun = null;
    timer = null;
    fastify.log.info('Google Calendar sweep scheduler: stopped');
  });
}
