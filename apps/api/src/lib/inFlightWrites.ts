/**
 * Writes in flight (#311): every signed-in tRPC mutation and raw upload handler counted while it
 * runs, so a restore can wait for those another request started before it closes the instance. A
 * count ends when the handler settles, whatever happened to its client's connection. The restore
 * itself is not counted (it is alone in its request), nor the backup import, which holds its
 * backup-work claim.
 *
 * In memory, per process (ADR-011), as the restore's other guards.
 */

import { settledWithin } from './settledWithin';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

/** Writes running now. */
let running = 0;
/** Wakes a waiting restore once the last write ends. */
let allSettled: (() => void) | null = null;

/** Runs `write` counted as a write in flight until it settles. */
export async function trackWrite<T>(write: () => Promise<T>): Promise<T> {
  running++;
  try {
    return await write();
  } finally {
    running--;
    if (running === 0) allSettled?.();
  }
}

/**
 * Whether every write in flight settled within `timeoutMs`. One caller at a time: the restore, alone
 * under its claim.
 */
export async function writesSettled(timeoutMs: number): Promise<boolean> {
  if (running === 0) return true;
  try {
    return await settledWithin(new Promise<void>(resolve => { allSettled = resolve; }), timeoutMs);
  } finally {
    allSettled = null;
  }
}

/** Raw non-GET routes that are not counted: the backup import holds its backup-work claim instead. */
const UNCOUNTED_RAW_ROUTES: readonly string[] = ['/upload/backup-import'];

/**
 * Counts every raw non-GET route registered after this call as a write in flight until its handler
 * settles: the one registration point, so a new upload route cannot be missed. tRPC calls are
 * counted in its base procedure (`trpc.ts`).
 */
export function countRawWrites(fastify: FastifyInstance): void {
  fastify.addHook('onRoute', route => {
    const methods = [route.method].flat();
    if (methods.every(method => method === 'GET' || method === 'HEAD' || method === 'OPTIONS')) return;
    if (route.url.startsWith('/trpc') || UNCOUNTED_RAW_ROUTES.includes(route.url)) return;
    const handler = route.handler;
    route.handler = function countedHandler(this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      return trackWrite(async () => handler.call(this, request, reply));
    };
  });
}
