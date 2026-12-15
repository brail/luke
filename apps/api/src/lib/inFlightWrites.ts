/**
 * Writes in flight (#311): every signed-in tRPC mutation and raw upload handler counted while it
 * runs, so a restore can wait for those another request started before it closes the instance. A
 * count ends when the handler settles, whatever happened to its client's connection. The restore
 * itself is not counted (it is alone in its request), nor the backup import, which holds its
 * backup-work claim.
 *
 * Separately, for the shutdown (#347), every HTTP request and every tRPC procedure is counted while
 * it runs, queries and anonymous calls included (`countRequests`, `countProcedure`, read by
 * `inFlight`). The restore never waits for those: it would wait for queries, and for itself.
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

/**
 * A request the shutdown waits for: until its lifecycle ended (its route handler settled, or a reply
 * was sent without one: a hook's refusal, an error, a 404) and its response finished or aborted.
 * Fastify still runs the handler of a request whose client left during a hook, so the lifecycle,
 * not the connection, decides.
 */
interface RequestInFlight {
  res: FastifyReply['raw'];
  handlerStarted: boolean;
  lifecycleEnded: boolean;
  responseClosed: boolean;
}

const requests = new Set<RequestInFlight>();
const byRequest = new WeakMap<FastifyRequest, RequestInFlight>();
/** tRPC procedures running now: a streamed batch can outlive its route handler. */
let procedures = 0;
/** Set once the shutdown begins: every response not yet started closes its connection after it. */
let closingConnections = false;

function leaveIfDone(entry: RequestInFlight): void {
  if (entry.lifecycleEnded && entry.responseClosed) requests.delete(entry);
}

function endLifecycle(entry: RequestInFlight): void {
  entry.lifecycleEnded = true;
  leaveIfDone(entry);
}

/**
 * Counts every request from its first hook until it is done (`RequestInFlight`). Call it before any
 * other hook or plugin — the rate limiter's hook can hold a request — and before any route.
 */
export function countRequests(fastify: FastifyInstance): void {
  fastify.addHook('onRequest', (request, reply, done) => {
    const entry: RequestInFlight = { res: reply.raw, handlerStarted: false, lifecycleEnded: false, responseClosed: false };
    requests.add(entry);
    byRequest.set(request, entry);
    if (closingConnections) reply.raw.shouldKeepAlive = false;
    // 'close' comes once the response finished, or once its connection ended first.
    reply.raw.once('close', () => {
      entry.responseClosed = true;
      leaveIfDone(entry);
    });
    done();
  });
  fastify.addHook('onSend', (request, _reply, payload, done) => {
    const entry = byRequest.get(request);
    // A reply sent before any handler ran ends the lifecycle; one a handler sends does not end it.
    if (entry && !entry.handlerStarted) endLifecycle(entry);
    done(null, payload);
  });
  fastify.addHook('onRoute', route => {
    const handler = route.handler;
    route.handler = async function countedRequest(this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const entry = byRequest.get(request);
      if (entry) entry.handlerStarted = true;
      try {
        return await handler.call(this, request, reply);
      } finally {
        if (entry) endLifecycle(entry);
      }
    };
  });
}

/** Runs a tRPC procedure counted until it settles (`trpc.ts`). */
export async function countProcedure<T>(run: () => Promise<T>): Promise<T> {
  procedures++;
  try {
    return await run();
  } finally {
    procedures--;
  }
}

/** The requests and tRPC procedures running now. */
export function inFlight(): { requests: number; procedures: number } {
  return { requests: requests.size, procedures };
}

/**
 * From now on a response not yet started closes its connection once sent, so the server close is not
 * held by keep-alive connections. Only before its headers: a response already streaming keeps its
 * connection, and the shutdown waits for it up to its budget.
 */
export function closeConnectionsAfterResponses(): void {
  closingConnections = true;
  for (const { res } of requests) if (!res.headersSent) res.shouldKeepAlive = false;
}

/** Keeps connections alive again, after a test's shutdown. */
export function resetConnectionClosingForTests(): void {
  closingConnections = false;
}
