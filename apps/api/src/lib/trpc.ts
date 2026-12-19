/**
 * tRPC setup for Luke API.
 * Defines the request context factory, base procedures, and shared middleware.
 */

import { randomUUID } from 'crypto';

import { TRPCError } from '@trpc/server';

import { isSoleRequestProcedure } from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { authenticateRequest, extractTokenFromRequest, isWithinSessionLifetime } from './auth';
import { SessionEndedError } from './error';
import { countProcedure, trackWrite } from './inFlightWrites';
import { assertNotBlockedByMaintenance } from './maintenanceMode';
import { readOnlyQueries } from './readOnlyQuery';
import { t } from './t';
import { verifyTokenVersion } from './tokenVersionCache';

import type { Context } from './context';
import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * Creates a tRPC context for an incoming Fastify request.
 * Authenticates the request, assigns a traceId, and injects dependencies.
 */
export async function createContext({
  prisma,
  req,
  res,
}: {
  prisma: PrismaClient;
  req: FastifyRequest;
  res: FastifyReply;
}): Promise<Context> {
  // Authenticate the request and get the session
  const session = await authenticateRequest(req, res, prisma);

  // Extract or generate traceId
  const traceId = (req.headers['x-luke-trace-id'] as string) || randomUUID();

  return {
    prisma,
    session,
    req,
    res,
    traceId,
    logger: req.log,
  };
}

/**
 * Base tRPC router factory. Use this to create all domain routers.
 */
export const router = t.router;

export { t };

/**
 * Base procedure with no authentication requirement.
 * Use for endpoints that must be accessible without a session (e.g. login, health checks).
 * Every procedure builds on it, so every query runs read-only (`readOnlyQueries`, ADR-056) and
 * every signed-in mutation is counted as a write in flight while it runs (`inFlightWrites.ts`, #311).
 * Every call is also counted for the shutdown until it settles (#347); that count changes no check.
 */
export const publicProcedure = t.procedure.use(readOnlyQueries).use(t.middleware(({ ctx, type, path, next }) =>
  // A signed-in caller's write only: an anonymous one (sign-in, password reset) must not be able to
  // hold a restore off, and sign-in rows during a restore are an accepted residual (#311). Not the
  // restore itself (#311), which is what waits for the writes in flight.
  countProcedure(() => (type === 'mutation' && ctx.session && !isSoleRequestProcedure(path) ? trackWrite(next) : next()))
));

/**
 * Middleware that logs the start and completion of every tRPC call with duration.
 */
export const loggingMiddleware = t.middleware(
  async ({ next, path, type, ctx }) => {
    const start = Date.now();

    ctx.req.log.info({
      traceId: ctx.traceId,
      type,
      path,
      message: `tRPC ${type}: ${path}`,
    });

    const result = await next();

    const duration = Date.now() - start;
    ctx.req.log.info({
      traceId: ctx.traceId,
      type,
      path,
      duration,
      // A failed procedure also resolves here (`ok: false`), so "completed" alone hid it.
      ok: result.ok,
      message: `tRPC ${type}: ${path} completed (${duration}ms)`,
    });

    return result;
  }
);

/**
 * Middleware that enforces authentication and tokenVersion validity.
 * Rejects requests with an `UNAUTHORIZED` error if the session is absent or the token has been revoked.
 * A bearer that no longer authenticates is a `SessionEndedError` (the web signs out); a request
 * with no bearer at all is not — a page still loading its session sends none (ADR-052).
 */
export const authMiddleware = t.middleware(async ({ ctx, next }) => {
  if (!ctx.session) {
    if (extractTokenFromRequest(ctx.req)) throw new SessionEndedError();
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Devi essere autenticato per accedere a questa risorsa',
    });
  }

  // Redundant for real HTTP requests — `authenticateRequest` already rejects
  // revoked tokens and sessions past their lifetime or a restore — but not for
  // hand-built contexts (tests, internal jobs), which don't go through it. The
  // checks stay because the invariant must hold for every context, not just ones
  // born from a request.
  const isSessionValid =
    isWithinSessionLifetime(ctx.session.user.authTime) &&
    (await verifyTokenVersion(ctx.session.user.id, ctx.session.user.tokenVersion, ctx.prisma));

  if (!isSessionValid) {
    throw new SessionEndedError('Sessione scaduta, effettua nuovamente il login');
  }

  return next({
    ctx: {
      ...ctx,
      session: ctx.session, // Type-safe: session is no longer null
    },
  });
});

/**
 * Middleware that blocks traffic while Maintenance Mode is `ACTIVE`, except from whoever bypasses
 * it (`bypassesMaintenance`, `maintenance:update`).
 * Must be chained after `authMiddleware` (already done in `protectedProcedure`) so
 * `ctx.session` is guaranteed. Those are never blocked: they must keep working during the very
 * maintenance they're managing (`maintenance.mode.end`, which also takes `maintenance:mode_manage`).
 */
export const maintenanceGuard = t.middleware(async ({ ctx, next }) => {
  if (!ctx.session) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Devi essere autenticato per accedere a questa risorsa',
    });
  }

  await assertNotBlockedByMaintenance(ctx.prisma, ctx.session.user.role);

  return next({
    ctx: {
      ...ctx,
      session: ctx.session, // Type-safe: session is no longer null
    },
  });
});

/**
 * A valid session and nothing else: no maintenance guard, no permission. Only for a read every
 * signed-in user needs while maintenance refuses everything else — today the window's own state
 * (`maintenance.mode.getStatus`), which the lock screen shows. Each use never writes, carries a
 * reasoned `nosemgrep` and is listed in ADR-042 (superseded by ADR-049); everything else stays on `protectedProcedure`.
 */
export const sessionProcedure = publicProcedure
  .use(loggingMiddleware)
  .use(authMiddleware);

/**
 * Procedure that requires a valid authenticated session, refused during maintenance to whoever
 * cannot bypass it.
 */
export const protectedProcedure = sessionProcedure.use(maintenanceGuard);

/**
 * `protectedProcedure` for an endpoint that works on the caller's own data. It writes only rows the
 * caller owns and takes no target user id; its reads are the caller's rows plus the lookups needed to
 * compute the caller's own view (configuration, public or static content). Declared exception:
 * `me.changeEmail` writes a unique email, so it reveals whether an address is already taken.
 *
 * It carries no permission by design, and it is the only authenticated builder that
 * `luke-procedure-requires-permission` accepts without `requirePermission`. It is a declaration for
 * review: nothing verifies that a handler keeps it.
 */
export const selfProcedure = protectedProcedure;

/** Re-exported so routers and services import `Context` from the same module as the procedure builders. */
export type { Context };
