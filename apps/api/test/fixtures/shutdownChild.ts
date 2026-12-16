/**
 * Child process for `gracefulShutdown.spec.ts`: a Fastify instance with the real shutdown path and
 * an `onClose` hook that prints `onClose ran`, started the way the API starts (with `instrument.ts`
 * preloaded). Prints `ready` once it can take a signal.
 *
 * With `SHUTDOWN_CHILD_FATAL_DURING_DRAIN`, it also holds a claim on work from the start: after
 * SIGTERM an uncaught error is thrown at 100 ms, and the work ends (printing `work ended`) at 500 ms.
 */

import Fastify from 'fastify';

import type { PrismaClient } from '@luke/db';

import { shutdownTelemetry } from '../../src/instrument';
import { tryClaimWork } from '../../src/lib/backup/exclusion';
import { setupGracefulShutdown } from '../../src/lib/gracefulShutdown';

const fastify = Fastify();
fastify.addHook('onClose', async () => {
  process.stdout.write('onClose ran\n');
});
// No notice is buffered here: the shutdown's notice flush never reaches the client.
const prisma = {} as unknown as PrismaClient;
setupGracefulShutdown({ fastify, prisma, stopStores: () => {}, shutdownTelemetry });

// nosemgrep: luke-no-direct-env -- test fixture switch, set by the spawning test
if (process.env.SHUTDOWN_CHILD_FATAL_DURING_DRAIN) {
  const release = tryClaimWork('feedback-sync');
  if (typeof release === 'string') throw new Error(release);
  process.on('SIGTERM', () => {
    setTimeout(() => {
      throw new Error('fatal during the drain');
    }, 100);
    setTimeout(() => {
      process.stdout.write('work ended\n');
      release();
    }, 500);
  });
}

// Listening, like the server: it is what keeps the process alive until the signal.
void fastify.listen({ port: 0, host: '127.0.0.1' }).then(() => process.stdout.write('ready\n'));
