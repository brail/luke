/**
 * In-memory tokenVersion cache with TTL, shared by `trpc.ts` (per-request verification) and
 * `sessionRevocation.ts`, which drops a revoked user's entry after the commit. Split into its own
 * module so revocation code doesn't need to import `trpc.ts` itself — `trpc.ts` imports
 * `isMaintenanceActive` from `maintenanceMode.ts`, which revokes in bulk, so the cache can't live
 * inside `trpc.ts` without a circular import.
 */

import type { PrismaClient } from '@luke/db';

import { getTokenVersionCacheTTL } from './configManager';


export const tokenVersionCache = new Map<
  string,
  { version: number; isActive: boolean; timestamp: number }
>();

// Bumped by every invalidation. A fill whose read began under an older value is not stored: an
// invalidation that lands while the row is being read must not be undone by the write that follows.
// One counter for every user: a fill that loses a race against someone else's invalidation only
// skips one cache write.
let generation = 0;

// Cache for dynamic TTL from AppConfig
let cachedTTLValue: number | null = null;
let cachedTTLTimestamp = 0;
const TTL_REFRESH_INTERVAL = 5 * 60 * 1000; // Refresh config every 5min

async function getCacheTTL(prisma: PrismaClient): Promise<number> {
  const now = Date.now();

  if (
    cachedTTLValue === null ||
    now - cachedTTLTimestamp > TTL_REFRESH_INTERVAL
  ) {
    cachedTTLValue = await getTokenVersionCacheTTL(prisma);
    cachedTTLTimestamp = now;
  }

  return cachedTTLValue;
}

/**
 * `true` if the token is still valid: `tokenVersion` matches the user row and
 * the user is active.
 *
 * Lives here, and not inside `trpc.ts`, because it needs to be callable from
 * `authenticateRequest` — i.e. from the point where the session is *built*.
 * As long as the check lived only in the tRPC middleware, every non-tRPC Fastify
 * route (logo upload, calendar export, **backup restore**) obtained a valid
 * session from a revoked token: `createUserSession` derives it purely from the
 * JWT claims, and nothing compared `tokenVersion` against the database. Session
 * revocation and account deactivation could be bypassed for the entire JWT
 * lifetime (7 days).
 *
 * `isActive` is cached alongside the version: without it, a deactivated user
 * stayed operational until the TTL expired, because the cache branch returned
 * before re-reading the row.
 */
export async function verifyTokenVersion(
  userId: string,
  tokenVersion: number | undefined,
  prisma: PrismaClient
): Promise<boolean> {
  // Reject JWTs issued before tokenVersion was introduced
  if (tokenVersion === undefined || tokenVersion === null) {
    return false;
  }

  const cacheTTL = await getCacheTTL(prisma);
  // Read after the await, so an invalidation during it is seen.
  const cached = tokenVersionCache.get(userId);
  const now = Date.now();

  if (cached && now - cached.timestamp < cacheTTL) {
    return cached.isActive && cached.version === tokenVersion;
  }

  const readGeneration = generation;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { tokenVersion: true, isActive: true },
  });

  if (!user) return false;

  // This call still answers from its own read: it started before the invalidation, like a request
  // that arrived a moment earlier. Only the cache is protected; the next request reads again.
  if (readGeneration === generation) {
    tokenVersionCache.set(userId, {
      version: user.tokenVersion,
      isActive: user.isActive,
      timestamp: now,
    });
  }

  return user.isActive && user.tokenVersion === tokenVersion;
}

/** Removes the cached tokenVersion for a specific user; `revokingTransaction` calls it after the commit. */
export function invalidateTokenVersionCache(userId: string): void {
  generation++;
  tokenVersionCache.delete(userId);
}

/**
 * Clears every cached entry, and the cached TTL setting. Only for a wholesale rewrite of the users
 * table and the settings — a backup restore — which no revocation records; every revocation goes
 * through `revokingTransaction`.
 */
export function clearTokenVersionCache(): void {
  generation++;
  tokenVersionCache.clear();
  cachedTTLValue = null;
}
