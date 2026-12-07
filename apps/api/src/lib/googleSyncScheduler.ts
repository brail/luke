import type { PrismaClient } from '@luke/db';

import { sweepGoogle } from '../services/googleCalendarSync.service';

import { GOOGLE_SYNC_RUNNING, tryClaimBackupWork } from './backup/exclusion';
import { guardMaintenance } from './maintenanceMode';
import { withSchedulerLock } from './schedulerLock';

import type { FastifyInstance } from 'fastify';

/** The sweep's pace: what a change's own sync missed reaches Google within it (owner D4, #110). */
const TICK_INTERVAL_MS = 10 * 60 * 1000;

/** First sweep soon after start-up: changes whose sync a restart cut off do not wait a whole tick. */
const FIRST_RUN_DELAY_MS = 30_000;

/**
 * Registers the Google Calendar sweep (`sweepGoogle`: the calendar GC, then a pass over every season
 * calendar) as a Fastify plugin: once shortly after start-up, then every 10 minutes. Skipped during
 * maintenance and while a restore runs; holds the restore claim for the whole sweep, so a restore
 * asked for meanwhile is refused with `GOOGLE_SYNC_RUNNING` (ADR-054). Without Google credentials it
 * does nothing; with event sync off, only the GC runs.
 */
export function registerGoogleSyncScheduler(fastify: FastifyInstance, prisma: PrismaClient): void {
  let firstRun: ReturnType<typeof setTimeout> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const sweep = withSchedulerLock(prisma, 'google-sync', () => sweepGoogle(prisma, fastify.log));
  const guardedTick = guardMaintenance(prisma, async () => {
    // Taken before the lock, as the backup tick: a restore must not start while the sweep reads.
    const claim = tryClaimBackupWork(undefined, GOOGLE_SYNC_RUNNING);
    if (typeof claim === 'string') return;
    try {
      await sweep();
    } finally {
      claim();
    }
  });
  const run = () => guardedTick().catch(err => fastify.log.error({ err }, 'Google Calendar sweep failed'));

  fastify.addHook('onReady', async () => {
    fastify.log.info({ intervalMs: TICK_INTERVAL_MS }, 'Google Calendar sweep scheduler: started');
    firstRun = setTimeout(() => void run(), FIRST_RUN_DELAY_MS);
    timer = setInterval(() => void run(), TICK_INTERVAL_MS);
  });

  fastify.addHook('onClose', async () => {
    if (firstRun !== null) clearTimeout(firstRun);
    if (timer !== null) clearInterval(timer);
    firstRun = null;
    timer = null;
    fastify.log.info('Google Calendar sweep scheduler: stopped');
  });
}
