/**
 * Periodic flush of the in-memory calendar-notification aggregation buffer.
 *
 * `notifyCalendarChange` (in `./notifications`) enqueues instead of sending immediately;
 * this scheduler flushes entries whose buffer window has elapsed, collapsing bursts of
 * calendar mutations by the same actor into a single aggregated notification.
 *
 * Design mirrors the other schedulers in this directory: global tick via `setInterval`,
 * started on `onReady`, cleared on `preClose`. The shutdown force-flushes the buffer itself, after
 * the work that produces notices drained (`closeAll` in `./gracefulShutdown`).
 */

import type { PrismaClient } from '@luke/db';

import { tryClaimWork } from './backup/exclusion';
import { flushDueCalendarNotifications } from './notifications';

import type { FastifyInstance } from 'fastify';

const TICK_INTERVAL_MS = 30 * 1000;

/**
 * Registers the calendar-notification buffer flusher as a Fastify plugin.
 * Starts a 30-second tick on `onReady`; stops it on `preClose`.
 */
export function registerCalendarNotificationBuffer(
  fastify: FastifyInstance,
  prisma: PrismaClient,
): void {
  let timer: ReturnType<typeof setInterval> | null = null;

  const tick = async () => {
    // Skipped while a restore keeps work out: the buffer waits for the next tick (#311).
    const claim = tryClaimWork('calendar-notifications');
    if (typeof claim === 'string') return;
    try {
      await flushDueCalendarNotifications(prisma, fastify.log);
    } catch (err) {
      fastify.log.error({ err }, 'Calendar notification buffer: unhandled error');
    } finally {
      claim();
    }
  };

  fastify.addHook('onReady', async () => {
    fastify.log.info('Calendar notification buffer: started (tick every 30s, 3 min window)');
    // nosemgrep: luke-detached-work -- scheduler tick: its run claims through tryClaimWork, and the timer stops at preClose
    timer = setInterval(() => void tick(), TICK_INTERVAL_MS);
  });

  fastify.addHook('preClose', async () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  });
}
