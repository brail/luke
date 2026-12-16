/**
 * The process's one shutdown path, for SIGTERM and SIGINT and for an uncaught exception or an
 * unhandled rejection (#347).
 *
 * In order, from the start `T0`:
 * 1. `beginShutdown()`: backup work and restores are refused, a pending write-back retry is cleared,
 *    and every response not yet started closes its connection after it;
 * 2. `fastify.close()`: `preClose` hooks stop the scheduler timers and end the SSE streams, before
 *    Fastify's own close waits for the connections; requests drain;
 * 3. what still runs (`stillRunning`) is polled until nothing runs or `T0 + 3.5 s`;
 * 4. drained — the close resolved and nothing runs — or the deadline, logged once with what was left;
 *    then the calendar notices still buffered are sent until `T0 + 4.5 s`, what was not confirmed sent
 *    logged once (owner decision on #347: not persisted); then telemetry within 2 s, and the exit: 0
 *    after a drained signal shutdown whose notice flush ended in time, 1 otherwise.
 * 6.5 s in all, inside the 10 s `docker stop` waits before it kills.
 *
 * It never disconnects Prisma nor closes the NAV pool: work still running at the deadline is cut by
 * the exit like a hard stop, and Postgres rolls back what it left open, while no work can meet a
 * closed client. Accepted residuals, cut the same way with no data at risk: the global rate limiter's
 * detached reads (a configuration refresh, a session check raced against its timeout), and a
 * response already streaming on a keep-alive connection (the deadline exit).
 */

import { setTimeout as delay } from 'timers/promises';

import type { PrismaClient } from '@luke/db';

import { sseChecksRunning } from '../routes/sse';

import { beginShutdownRefusals, claimsSnapshot, resetShutdownRefusalsForTests, tryClaimWork } from './backup/exclusion';
import { closeConnectionsAfterResponses, inFlight, resetConnectionClosingForTests } from './inFlightWrites';
import { stopWriteBackRetry, writeBackRetryRunning } from './maintenanceMode';
import { navPoolUsers } from './navPoolGate';
import { flushAllCalendarNotifications } from './notifications';

import type { FastifyInstance } from 'fastify';

/** How long the shutdown waits, from its start, for the server close and the work still running. */
const DRAIN_MS = 3_500;
/** Until when, from the start of the shutdown, the buffered calendar notices are sent. */
const FLUSH_MS = 4_500;
const POLL_MS = 25;
const TELEMETRY_TIMEOUT_MS = 2_000;

export interface GracefulShutdownDeps {
  fastify: FastifyInstance;
  /** The client the buffered calendar notices are sent with; never disconnected here. */
  prisma: PrismaClient;
  /** Stops the in-memory stores' cleanup intervals before the server closes. */
  stopStores: () => void;
  /** Flushes telemetry; must not throw. */
  shutdownTelemetry: () => Promise<void>;
}

/** The shutdown under way, if one started: a second call joins it. */
let shutdown: Promise<boolean> | null = null;
/** A fatal error seen before or during the shutdown: its exit is 1 whatever drained. */
let fatalSeen = false;

/** Rejects after `ms`, without keeping the process alive. */
function timeout(ms: number, what: string): Promise<never> {
  return delay(ms, undefined, { ref: false }).then(() => {
    throw new Error(`${what} timeout`);
  });
}

/** Refusals and connection closing for the shutdown, before the server closes. */
export function beginShutdown(): void {
  beginShutdownRefusals();
  stopWriteBackRetry();
  closeConnectionsAfterResponses();
}

/** What still runs, read in one synchronous turn, as `kind ×count`; empty once everything ended. */
export function stillRunning(): string[] {
  const { running, backupWork } = claimsSnapshot();
  const { requests, procedures } = inFlight();
  const counts: [string, number][] = [
    ...running,
    ['backup work', backupWork],
    ['HTTP requests', requests],
    ['tRPC procedures', procedures],
    ['NAV pool users', navPoolUsers()],
    ['maintenance write-back retry', writeBackRetryRunning() ? 1 : 0],
    ['SSE heartbeat checks', sseChecksRunning()],
  ];
  return counts.filter(([, count]) => count > 0).map(([what, count]) => `${what} ×${count}`);
}

async function runShutdown({ fastify, prisma, shutdownTelemetry }: Omit<GracefulShutdownDeps, 'stopStores'>): Promise<boolean> {
  const started = Date.now();
  const drainUntil = started + DRAIN_MS;
  beginShutdown();
  let closed = false;
  let closeFailed = false;
  // Not awaited: the close shares the drain budget with the work, and a close past it is cut by the exit.
  // nosemgrep: luke-detached-work -- its outcome is polled below until the drain budget, the shutdown's last work
  void fastify.close().then(
    () => (closed = true),
    (err: unknown) => {
      closeFailed = true;
      fastify.log.error({ err }, 'Error closing the server');
    }
  );
  while (!(closed && stillRunning().length === 0) && Date.now() < drainUntil) await delay(POLL_MS);
  const left = stillRunning();
  const drained = closed && left.length === 0;
  if (!drained) {
    fastify.log.warn(
      { stillRunning: left, closePending: !closed && !closeFailed },
      'Shutdown deadline reached: what still runs is cut by the exit'
    );
  }
  // A notice still being produced at the deadline is named by the warn above (`calendar-notifications`).
  // Refused while a restore runs: its database is not written, and the buffer is reported unsent (#311).
  const claim = tryClaimWork('calendar-notifications');
  const refused = typeof claim === 'string';
  const notices = await flushAllCalendarNotifications(prisma, fastify.log, refused ? 0 : started + FLUSH_MS);
  if (!refused) claim();
  const flushCut = notices.buffered.length + notices.inFlight.length > 0;
  if (flushCut || notices.failed.length > 0) {
    fastify.log.warn({ notices }, 'Shutdown: calendar notices not confirmed sent');
  }
  await Promise.race([shutdownTelemetry(), timeout(TELEMETRY_TIMEOUT_MS, 'telemetry shutdown')])
    .catch(err => fastify.log.error({ err }, 'Error during telemetry shutdown'));
  return drained && !flushCut && !fatalSeen;
}

/**
 * Runs the shutdown once (a second call joins the first), then telemetry; true if it drained in time
 * with no failed close, its notice flush ended in time, and no fatal error.
 */
export function closeAll(deps: Omit<GracefulShutdownDeps, 'stopStores'>): Promise<boolean> {
  shutdown ??= runShutdown(deps);
  return shutdown;
}

/** Forgets a test's shutdown: the next `closeAll` runs again, and refusals and closing end. */
export function resetShutdownForTests(): void {
  shutdown = null;
  fatalSeen = false;
  resetShutdownRefusalsForTests();
  resetConnectionClosingForTests();
}

export function setupGracefulShutdown(deps: GracefulShutdownDeps): void {
  const { fastify, stopStores } = deps;

  const gracefulShutdown = async (signal: string) => {
    fastify.log.info(`Received signal ${signal}, starting graceful shutdown...`);
    stopStores();
    const clean = await closeAll(deps);
    fastify.log.info('Shutdown completed');
    process.exit(clean ? 0 : 1);
  };

  // nosemgrep: luke-detached-work -- process handler: the shutdown it starts is the process's last work
  process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
  // nosemgrep: luke-detached-work -- process handler: the shutdown it starts is the process's last work
  process.on('SIGINT', () => void gracefulShutdown('SIGINT'));

  const onFatal = async (reason: unknown, type: string) => {
    fatalSeen = true;
    fastify.log.fatal({ err: reason }, `${type}: shutting down`);
    await closeAll(deps);
    process.exit(1);
  };

  // nosemgrep: luke-detached-work -- process handler: the shutdown it starts is the process's last work
  process.on('uncaughtException', error => void onFatal(error, 'uncaughtException'));
  // nosemgrep: luke-detached-work -- process handler: the shutdown it starts is the process's last work
  process.on('unhandledRejection', reason => void onFatal(reason, 'unhandledRejection'));
}
