/**
 * Authentication layer for Luke API.
 * Manages JWT tokens and user sessions for Fastify + tRPC.
 * JWT secret is derived from the master key via HKDF-SHA256.
 */

import { SESSION_ABSOLUTE_LIFETIME_SECONDS, hasPermission, type Permission, type Role } from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { getTraceId } from './error';
import { JWT_CLOCK_TOLERANCE_SECONDS, signJWT, verifyJWT, type JWTPayload } from './jwt';
import { refusedByRestoreLockdown } from './maintenanceMode';
import { logAccessDenied } from './permissions';
import { sessionsNotBefore } from './sessionsFloor';
import { verifyTokenVersion } from './tokenVersionCache';

import type { FastifyRequest, FastifyReply } from 'fastify';
// Side-effect import: brings in @fastify/cookie's `declare module 'fastify'`
// augmentation (reply.clearCookie) into any TS program that reaches this file,
// even ones that don't also reach server.ts (e.g. apps/web's typecheck graph).
import type {} from '@fastify/cookie';

export type { JWTPayload } from './jwt';

/**
 * Authenticated user session attached to every tRPC context.
 */
export interface UserSession {
  user: {
    id: string;
    email: string;
    username: string;
    role: string;
    tokenVersion?: number;
    /** Unix seconds of the login the session descends from (`createToken`). */
    authTime?: number;
  };
}

const JWT_EXPIRES_IN_SECONDS = 8 * 60 * 60; // aligned to NextAuth maxAge

/**
 * Creates a signed JWT token for the given user payload.
 *
 * @param authTime - Unix seconds of the login the token descends from: now for a login, the
 *   bearer's own for a refresh. Required, so that no caller starts a fresh 12 h by accident.
 * @returns Signed JWT string valid for 8 hours, and never past `SESSION_ABSOLUTE_LIFETIME_SECONDS`
 *   from `authTime`.
 */
export function createToken(
  user: {
    id: string;
    email: string;
    username: string;
    role: string;
    tokenVersion?: number;
  },
  authTime: number
): string {
  const now = Math.floor(Date.now() / 1000);
  return signJWT(
    {
      userId: user.id,
      email: user.email,
      username: user.username,
      role: user.role,
      tokenVersion: user.tokenVersion ?? 0,
      authTime,
    },
    {
      expiresIn: Math.min(JWT_EXPIRES_IN_SECONDS, authTime + SESSION_ABSOLUTE_LIFETIME_SECONDS - now),
    }
  );
}

/**
 * Verifies and decodes a JWT token.
 *
 * @returns Decoded payload, or `null` if the token is refused (invalid or expired).
 * @throws On a server fault while verifying it (`verifyJWT`).
 */
export function verifyToken(token: string): JWTPayload | null {
  return verifyJWT(token);
}

/**
 * Extracts the JWT token from the request Authorization header.
 * Only Bearer tokens are accepted; cookie-based auth has been removed.
 *
 * @returns Token string, or `null` if the header is absent or malformed.
 */
export function extractTokenFromRequest(
  request: FastifyRequest
): string | null {
  // Authorization header only (the cookie API was removed)
  const authHeader = request.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.substring(7);
  }

  return null;
}

/**
 * `true` while a session that logged in at `authTime` may be used: a finite time, ahead of the clock
 * by no more than the JWT tolerance, less than `SESSION_ABSOLUTE_LIFETIME_SECONDS` ago, and after the
 * last restore (`sessionsNotBefore`; a login in its very second is refused). Checked where a bearer
 * becomes a session, by `authMiddleware`, and on every check of an SSE stream (`isSseSessionLive`).
 */
export function isWithinSessionLifetime(authTime: number | undefined): authTime is number {
  const now = Math.floor(Date.now() / 1000);
  const floor = sessionsNotBefore();
  return (
    // A claim is whatever JSON decoded: `null` for a NaN, `Infinity` for an overflowing number.
    typeof authTime === 'number' &&
    Number.isFinite(authTime) &&
    authTime <= now + JWT_CLOCK_TOLERANCE_SECONDS &&
    now < authTime + SESSION_ABSOLUTE_LIFETIME_SECONDS &&
    (floor === null || authTime > floor)
  );
}

/**
 * Builds a `UserSession` from a raw JWT token. The one place a bearer becomes a session
 * (`authenticateRequest`), so the absolute lifetime is enforced here, whatever `exp` says.
 *
 * @returns Session object, or `null` if the token is refused, carries no valid `authTime`, or is
 *   past `SESSION_ABSOLUTE_LIFETIME_SECONDS` from it.
 * @throws On a server fault while verifying the token (`verifyJWT`): the request fails, it does not
 *   read as an ended session.
 */
export function createUserSession(token: string): UserSession | null {
  const payload = verifyToken(token);
  if (!payload || !isWithinSessionLifetime(payload.authTime)) {
    return null;
  }

  return {
    user: {
      id: payload.userId,
      email: payload.email,
      username: payload.username,
      role: payload.role,
      tokenVersion: payload.tokenVersion,
      authTime: payload.authTime,
    },
  };
}

/**
 * Rate limiter key of the four upload routes: `u:<user id>` if the bearer's signature and expiry
 * hold, otherwise `ip:<address>`.
 *
 * **Not an authentication check.** It's only the bucket key: an expired,
 * missing, or tampered token falls back to the IP, and rejecting the request
 * is the handler's job. Verifying the signature here costs one HMAC and no query;
 * a revoked token that has not expired still keys its user's upload bucket (accepted:
 * the handler refuses it). The global limiter keys on `requestSession` instead.
 *
 * Needed because the four upload routes had a `keyGenerator` that read
 * `req.session?.user?.id` — which **nobody ever assigns**: the limiter is an
 * `onRequest` hook, auth happens inside the handler. That branch was dead in
 * all four, so the limit ended up being per-IP: an office behind NAT shared
 * 30 uploads a minute among everyone, and anyone rotating addresses multiplied it.
 */
export function rateLimitKeyFromRequest(request: FastifyRequest): string {
  const token = extractTokenFromRequest(request);
  let userId: string | undefined;
  try {
    userId = token ? verifyToken(token)?.userId : undefined;
  } catch {
    // A server fault while verifying: key by address; the handler's own authentication fails the
    // request, and its error handler logs the fault.
  }
  // Prefixed so a user id and an address can never name the same bucket.
  return userId ? `u:${userId}` : `ip:${request.ip}`;
}

/**
 * The session a bearer stands for, or `null`: signature, expiry and absolute lifetime
 * (`createUserSession`), a running restore (only maintenance roles stay signed in,
 * `refusedByRestoreLockdown`), then revocation (`verifyTokenVersion`, cached).
 */
async function sessionFromBearer(token: string, prisma: PrismaClient): Promise<UserSession | null> {
  const session = createUserSession(token);
  if (!session || refusedByRestoreLockdown(session.user.role)) return null;
  const stillValid = await verifyTokenVersion(session.user.id, session.user.tokenVersion, prisma);
  return stillValid ? session : null;
}

const sessionsByRequest = new WeakMap<FastifyRequest, Promise<UserSession | null>>();

/**
 * The session of a request's bearer, checked once per request: the global rate limiter's key
 * (`globalRateLimit.ts`) and `authenticateRequest` share the answer, so a token that cannot
 * authenticate never chooses a user's bucket, and neither the verification nor its log line nor a
 * failing database read happens twice.
 */
export function requestSession(request: FastifyRequest, prisma: PrismaClient): Promise<UserSession | null> {
  let session = sessionsByRequest.get(request);
  if (!session) {
    const token = extractTokenFromRequest(request);
    session = token ? sessionFromBearer(token, prisma) : Promise.resolve(null);
    sessionsByRequest.set(request, session);
  }
  return session;
}

/**
 * Fastify hook that authenticates an incoming request.
 * Extracts the Bearer token, verifies the signature **and the revocation state**,
 * and returns the session. Clears the legacy session cookie if the token is invalid.
 *
 * The revocation check lives here and not one layer up on purpose: it used to
 * live only in the tRPC middleware, so every non-tRPC Fastify route accepted
 * revoked tokens and disabled users. Building a session without going through
 * this check is no longer possible now — it's a property of the function, not
 * something to remember for every new route.
 *
 * @returns Authenticated session, or `null` if the request is unauthenticated,
 *   the token is revoked, or the account is disabled.
 */
export async function authenticateRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  prisma: PrismaClient
): Promise<UserSession | null> {
  if (!extractTokenFromRequest(request)) {
    return null;
  }

  const session = await requestSession(request, prisma);
  if (!session) {
    // Invalid or revoked token, remove the legacy cookie if present
    reply.clearCookie('luke_session');
  }
  return session;
}

/**
 * Authenticates a raw (non-tRPC) Fastify route and checks a permission, or every permission of a
 * list, sending the appropriate 401/403 response itself on failure. For routes like file
 * streaming/download that can't go through tRPC's request/response cycle.
 *
 * @returns The session if authenticated and permitted, or `null` after already sending
 *   the error response — callers should `return` immediately when this is `null`.
 */
export async function requireSessionWithPermission(
  request: FastifyRequest,
  reply: FastifyReply,
  permission: Permission | readonly Permission[],
  prisma: PrismaClient
): Promise<UserSession | null> {
  const session = await authenticateRequest(request, reply, prisma);
  if (!session) {
    reply.code(401).send({ error: 'Unauthorized' });
    return null;
  }
  const required: readonly Permission[] = typeof permission === 'string' ? [permission] : permission;
  const denied = required.filter(p => !hasPermission({ role: session.user.role as Role }, p));
  if (denied.length > 0) {
    logAccessDenied(
      { logger: request.log, traceId: getTraceId(request), session },
      { deniedPermissions: denied, requestedPermissions: [...required] }
    );
    reply.code(403).send({ error: 'Forbidden' });
    return null;
  }
  return session;
}
