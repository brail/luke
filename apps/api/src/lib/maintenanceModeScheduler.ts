/**
 * Maintenance-mode warning ladder + auto-activation.
 *
 * Self-rescheduling tick (`setTimeout` chain, not a fixed `setInterval`): the delay until the
 * next tick is recomputed after every run, from the current urgency tier
 * (`getMaintenanceUrgencyTier`, shared with the frontend banner). Far out (days away) it barely
 * ticks at all; as the countdown enters its last 15 minutes it tightens to 10s, since at that
 * point the tick's own timing IS the user-visible precision of both the warning countdown and
 * the actual lockout moment — any coarser and there's visible drift between what the client's
 * live countdown shows and when things actually happen.
 *
 * While `SCHEDULED`: for each `warningLeadMinutes` threshold not yet in `warningsSent`, once
 * the countdown crosses it, broadcasts an in-app notification (all users) —
 * every state write already pushes the SSE state update, so clients with the
 * banner open update live regardless of the notification. Once the countdown reaches zero,
 * transitions to `ACTIVE` and force-logs-out non-admins if configured. `ACTIVE` never ends
 * on its own — an admin must call `maintenance.mode.end` explicitly.
 */

import { getMaintenanceUrgencyTier } from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { restoreRefusal, tryClaimWork } from './backup/exclusion';
import { forceLogoutNonAdmins, getMaintenanceState, markActivated, recordWarningsSent } from './maintenanceMode';
import { notifyAllUsers } from './notifications';
import { withSchedulerLock } from './schedulerLock';

import type { FastifyInstance } from 'fastify';

/** Tick delay while `INACTIVE`/`ACTIVE` — nothing time-sensitive to track, just a heartbeat. */
const IDLE_DELAY_MS = 5 * 60 * 1000;

const TIER_DELAY_MS = {
  far: 10 * 60 * 1000,
  normal: 60 * 1000,
  approaching: 30 * 1000,
  imminent: 10 * 1000,
} as const;

/**
 * Runs one tick and returns the delay to wait before the next one. Exported for its tests, which
 * drive one tick against a stale cache. The whole tick, its first read included, holds a claim as
 * `maintenance-mode`: a restore and the shutdown wait for it (#347).
 */
export async function runTick(prisma: PrismaClient, log: FastifyInstance['log']): Promise<number> {
  const claim = tryClaimWork('maintenance-mode');
  // A restore keeps the tick out: look again soon, the countdown may be imminent and the restore refused (#311).
  if (typeof claim === 'string') return TIER_DELAY_MS.imminent;
  try {
    return await runClaimedTick(prisma, log);
  } finally {
    claim();
  }
}

async function runClaimedTick(prisma: PrismaClient, log: FastifyInstance['log']): Promise<number> {
  const state = await getMaintenanceState(prisma);
  if (state.status !== 'SCHEDULED' || !state.scheduledAt) return IDLE_DELAY_MS;

  // Locked around the SCHEDULED-branch body, not this whole function: `state.status !==
  // 'SCHEDULED'` is the common case (idle heartbeat, no countdown active) and needs no
  // cross-instance coordination — taking the lock before this check would spend two DB round
  // trips on every idle tick for nothing.
  const delay = await withSchedulerLock(prisma, 'maintenance-mode', async () => {
    const minutesRemaining = (new Date(state.scheduledAt!).getTime() - Date.now()) / 60_000;

    // `state` was read before the lock, from the cache: each write below re-checks, under the
    // AppConfig write lock, that it is still this schedule (#248), so a cancel or a reschedule that
    // landed meanwhile is never undone, nor announced.
    if (minutesRemaining <= 0) {
      const activated = await markActivated(prisma, state);
      if (!activated) {
        // Cancelled or replaced meanwhile: look again soon, a replacement may be due shortly.
        log.info('Maintenance mode scheduler: the schedule changed before activation, nothing activated');
        return TIER_DELAY_MS.imminent;
      }
      log.info('Maintenance mode scheduler: countdown expired, activated automatically');
      if (activated.forceLogout) await forceLogoutNonAdmins(prisma);
      return IDLE_DELAY_MS;
    }

    const candidates = state.warningLeadMinutes.filter(
      threshold => minutesRemaining <= threshold && !state.warningsSent.includes(threshold)
    );
    const crossed = candidates.length > 0 ? await recordWarningsSent(prisma, state, candidates) : [];
    // Nothing recorded for thresholds this read had crossed: the schedule changed meanwhile (or
    // another tick recorded them). Look again soon rather than at this read's tier.
    if (candidates.length > 0 && crossed.length === 0) return TIER_DELAY_MS.imminent;
    if (crossed.length > 0) {
      // Multiple thresholds can be crossed in the same tick (e.g. after scheduler downtime) —
      // a single notification with the most urgent one (closest), not a burst that would redo
      // the same user query + SSE broadcast once per threshold for the same conceptual event.
      // Recorded first: a warning for a schedule cancelled meanwhile is never sent.
      const mostUrgent = Math.min(...crossed);
      await notifyAllUsers(prisma, {
        category: 'SYSTEM',
        title: 'Manutenzione programmata in arrivo',
        message: state.message
          ? `${state.message} (tra circa ${mostUrgent} minut${mostUrgent === 1 ? 'o' : 'i'})`
          : `Il sistema entrerà in manutenzione tra circa ${mostUrgent} minut${mostUrgent === 1 ? 'o' : 'i'}. Salva il lavoro in corso.`,
        data: { type: 'maintenance_mode_warning', minutesRemaining: mostUrgent },
      }).catch(err => log.error({ err, crossed }, 'Maintenance mode scheduler: threshold notification failed'));
    }

    return TIER_DELAY_MS[getMaintenanceUrgencyTier(minutesRemaining)];
  })();

  // undefined = another instance holds the lock this tick (already handling the same
  // transition) — fall back to the idle delay and just recheck later — or a restore keeps the tick
  // out: look again soon, the countdown may be imminent and the restore refused (#311).
  return delay ?? (restoreRefusal() === null ? IDLE_DELAY_MS : TIER_DELAY_MS.imminent);
}

/**
 * Registers the maintenance-mode scheduler as a Fastify plugin (`onReady`/`preClose`).
 * Unlike the other tick-based schedulers (fixed-interval), this one self-reschedules with a
 * dynamic delay — see module docstring.
 */
export function registerMaintenanceModeScheduler(fastify: FastifyInstance, prisma: PrismaClient): void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const tick = async () => {
    let delay = IDLE_DELAY_MS;
    try {
      delay = await runTick(prisma, fastify.log);
    } catch (err) {
      fastify.log.error({ err }, 'Maintenance mode scheduler: unhandled error');
    }
    // nosemgrep: luke-detached-work -- scheduler tick: its run claims through withSchedulerLock, and the timer stops at preClose
    if (!stopped) timer = setTimeout(() => void tick(), delay);
  };

  fastify.addHook('onReady', async () => {
    fastify.log.info('Maintenance mode scheduler: started (dynamic tick, 10s-10min depending on the countdown)');
    // nosemgrep: luke-detached-work -- scheduler tick: its run claims through withSchedulerLock, and the timer stops at preClose
    void tick();
  });

  fastify.addHook('preClose', async () => {
    stopped = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    fastify.log.info('Maintenance mode scheduler: stopped');
  });
}
