/**
 * Test Helpers for Luke API
 * Utilities for mock context, caller factory and isolated DB management
 */

import { randomUUID } from 'crypto';

import helmet from '@fastify/helmet';
import Fastify from 'fastify';
import { expect, onTestFinished } from 'vitest';

import { hasPermission, ROLE_PERMISSIONS, type Permission } from '@luke/core';
import { PrismaClient } from '@luke/db';

import { buildHelmetConfig } from '../src/lib/helmet';
import { hashPassword } from '../src/lib/password';
import { sessionsNotBefore } from '../src/lib/sessionsFloor';
import { type Context } from '../src/lib/trpc';
import { appRouter } from '../src/routers/index';
import { registerHealthRoutes } from '../src/routes/health';

import { setupTestDb as setupSharedTestDb } from './helpers/database';
import { createSilentLogger } from './helpers/logger';

import type { UserSession } from '../src/lib/auth';

/**
 * Isolated test database
 */
let testPrisma: PrismaClient;

/**
 * Initializes the test database.
 * Delegates to `helpers/database.ts`, the single source for the URL and schema reset.
 */
export async function setupTestDb(): Promise<PrismaClient> {
  testPrisma = await setupSharedTestDb();
  return testPrisma;
}

/**
 * Stores `strategy` as the sign-in strategy (`setupTestDb` starts every test at `local-first`), as
 * a restore or a script would: not through `saveAuthConfig`, whose checks a test sets up on purpose.
 */
export async function setAuthStrategy(prisma: PrismaClient, strategy: string): Promise<void> {
  await prisma.appConfig.upsert({
    where: { key: 'auth.strategy' },
    create: { key: 'auth.strategy', value: strategy, isEncrypted: false },
    update: { value: strategy },
  });
}

/**
 * Password for test users. Needed by tests that exercise `me.changePassword`:
 * without a local credential the router responds FORBIDDEN ("password change
 * not allowed for external providers") instead of UNAUTHORIZED, and the test
 * ends up measuring the wrong branch.
 */
export const TEST_USER_PASSWORD = 'TestPassw0rd!23';

/**
 * Hash of the test password, computed once per file.
 *
 * `ARGON2_OPTIONS` is tuned for production (64 MB, 3 iterations): ~90ms per
 * hash. The password is a constant, so redoing the hash on every
 * `createTestUser` meant ~3s per integration run to produce the same result
 * dozens of times over. Memoizes the promise, not the string: concurrent
 * calls share the same computation instead of each starting their own.
 */
let testPasswordHash: Promise<string> | null = null;

function getTestPasswordHash(): Promise<string> {
  testPasswordHash ??= hashPassword(TEST_USER_PASSWORD);
  return testPasswordHash;
}

/**
 * Creates a test user with the specified role, complete with local identity
 * and credential — i.e. a real local user, not a shell.
 */
export async function createTestUser(
  role: 'admin' | 'editor' | 'viewer'
): Promise<{
  user: any;
  session: UserSession;
}> {
  // Generates unique identifiers using timestamp + random
  const timestamp = Date.now();
  const random = Math.random().toString(36).substring(2, 8);
  const uniqueId = `${timestamp}-${random}`;
  
  const user = await testPrisma.user.create({
    data: {
      timezone: 'Europe/Rome',
      email: `${role}-${uniqueId}@test.com`,
      username: `${role}-${uniqueId}`,
      firstName: role.charAt(0).toUpperCase() + role.slice(1),
      lastName: 'User',
      role,
      isActive: true,
      emailVerifiedAt: new Date(), // Field required for tests
    },
  });

  // Creates local identity + credential for the user
  const identity = await testPrisma.identity.create({
    data: {
      userId: user.id,
      provider: 'LOCAL',
      providerId: `${role}-${uniqueId}`, // Ensures uniqueness
    },
  });

  await testPrisma.localCredential.create({
    data: {
      identityId: identity.id,
      passwordHash: await getTestPasswordHash(),
    },
  });

  const session: UserSession = {
    user: {
      id: user.id,
      email: user.email,
      username: user.username,
      role: user.role,
      tokenVersion: 0,
      authTime: Math.floor(Date.now() / 1000),
    },
  };

  return { user, session };
}

/**
 * Creates a test context with an optional session
 */
export function createTestContext(session: UserSession | null = null): Context {
  return {
    prisma: testPrisma,
    session,
    logger: createSilentLogger(),
    req: {
      headers: { 'x-luke-trace-id': randomUUID() },
      ip: '127.0.0.1',
      log: createSilentLogger(),
    } as any,
    res: {} as any,
    traceId: randomUUID(),
  };
}

/**
 * Creates a tRPC caller for a specific role
 */
export async function createCallerAs(
  role: 'admin' | 'editor' | 'viewer' | null
) {
  if (role === null) {
    // No session (unauthenticated)
    const ctx = createTestContext(null);
    return appRouter.createCaller(ctx);
  }

  // Creates user and session for the role
  const { session } = await createTestUser(role);
  const ctx = createTestContext(session);
  return appRouter.createCaller(ctx);
}

/**
 * Grants the editor `permission` until the current test ends. For a guard that must refuse a
 * holder of `permission` without `*:*`, a caller no built-in non-admin role is any more.
 */
export function grantEditor(permission: Permission) {
  ROLE_PERMISSIONS.editor.push(permission);
  // The API's permission checks call this same `hasPermission`: a grant it stopped seeing (a frozen
  // or precomputed table) would leave every refusal test green.
  expect(hasPermission({ role: 'editor' }, permission)).toBe(true);
  onTestFinished(() => {
    // The entry pushed above is the last one; an earlier copy of the same grant stays.
    const index = ROLE_PERMISSIONS.editor.lastIndexOf(permission);
    if (index !== -1) ROLE_PERMISSIONS.editor.splice(index, 1);
  });
}

/**
 * `grantEditor`'s opposite: the built-in `viewer` loses `permission` for the current test, so a
 * route can be shown to refuse a caller lacking it — role permissions are static, and no
 * configuration makes such a role.
 */
export function revokeViewer(permission: Permission) {
  const index = ROLE_PERMISSIONS.viewer.indexOf(permission);
  expect(index).not.toBe(-1);
  ROLE_PERMISSIONS.viewer.splice(index, 1);
  expect(hasPermission({ role: 'viewer' }, permission)).toBe(false);
  onTestFinished(() => {
    ROLE_PERMISSIONS.viewer.push(permission);
  });
}

/**
 * Creates a tRPC caller with a specific session
 */
export function createCallerWithSession(session: UserSession) {
  const ctx = createTestContext(session);
  return appRouter.createCaller(ctx);
}

/** `session` as if its login had been at `authTime` (Unix seconds). */
export function withAuthTime(session: UserSession, authTime: number | undefined): UserSession {
  return { user: { ...session.user, authTime } };
}

/**
 * `session` signed in again after a restore ended every session: its login one second past the
 * floor, within the clock tolerance, so a test need not wait for the next second.
 */
export function signedInAfterRestore(session: UserSession): UserSession {
  return withAuthTime(session, (sessionsNotBefore() ?? Math.floor(Date.now() / 1000)) + 1);
}

/**
 * Creates a tRPC caller without authentication
 */
export function createAnonymousCaller() {
  return createCallerAs(null);
}

/**
 * Creates a tRPC caller with a specific idempotency-key
 */
export async function createCallerWithIdempotency(
  idempotencyKey: string,
  role: 'admin' | 'editor' | 'viewer' | null = null
) {
  const base = role
    ? createTestContext((await createTestUser(role)).session)
    : createTestContext(null);
  const ctx: Context = {
    ...base,
    req: {
      ...base.req,
      headers: { ...base.req.headers, 'idempotency-key': idempotencyKey },
    },
  };
  return appRouter.createCaller(ctx);
}

/**
 * Creates a tRPC caller with a specific IP (for rate-limit tests)
 */
export async function createCallerWithIP(
  ip: string,
  role: 'admin' | 'editor' | 'viewer' | null = null
) {
  const base = role
    ? createTestContext((await createTestUser(role)).session)
    : createTestContext(null);
  const ctx: Context = { ...base, req: { ...base.req, ip } };
  return appRouter.createCaller(ctx);
}

/** The newest audit row with `action`, or null. */
export function lastAudit(action: string) {
  return testPrisma.auditLog.findFirst({ where: { action }, orderBy: { createdAt: 'desc' } });
}

/**
 * Helper to wait for a promise to resolve or reject
 */
export async function expectToThrow<T>(
  promise: Promise<T>,
  expectedError?: { code?: string; message?: string }
): Promise<void> {
  // The "didn't throw" case must be distinguished BEFORE entering the catch:
  // the previous version threw inside the `try`, its own `catch` intercepted
  // that Error (which has no `.code`) and reported "Expected error code 'X',
  // got 'undefined'" — i.e. an error-code failure instead of "the promise
  // resolved". Wrong diagnosis on every test of this kind.
  let caught: any;
  let threw = false;

  try {
    await promise;
  } catch (error) {
    threw = true;
    caught = error;
  }

  if (!threw) {
    throw new Error('Expected promise to throw, but it resolved');
  }

  if (expectedError) {
    if (expectedError.code && caught.code !== expectedError.code) {
      throw new Error(
        `Expected error code '${expectedError.code}', got '${caught.code}'`
      );
    }
    if (
      expectedError.message &&
      !caught.message.includes(expectedError.message)
    ) {
      throw new Error(
        `Expected error message to contain '${expectedError.message}', got '${caught.message}'`
      );
    }
  }
}

/**
 * Helper to verify that an operation is denied
 */
export async function expectUnauthorized(
  operation: () => Promise<any>,
  expectedCode: 'UNAUTHORIZED' | 'FORBIDDEN' = 'FORBIDDEN'
): Promise<void> {
  try {
    await operation();
    throw new Error('Expected operation to be unauthorized, but it succeeded');
  } catch (error: any) {
    if (error.code !== expectedCode) {
      throw new Error(
        `Expected error code '${expectedCode}', got '${error.code}': ${error.message}`,
        { cause: error }
      );
    }
  }
}

/**
 * Creates an isolated Fastify server for HTTP tests: Helmet with the test configuration and the
 * API's own health routes (`registerHealthRoutes`), so a test reads what production answers. Only
 * `/readyz` touches the database.
 */
export async function buildTestServer() {
  const fastify = Fastify({
    logger: false, // Disables logging for tests
  });

  await fastify.register(helmet, buildHelmetConfig('test'));
  registerHealthRoutes(fastify, testPrisma);

  await fastify.ready();
  return fastify;
}

/**
 * Re-exports of the modules under `helpers/`, which make this file the
 * single barrel for the test surface.
 *
 * **They are load-bearing even if no spec imports from here.** They aren't
 * for convenience: they're there to make name collisions collide. Two
 * same-named helpers in different files become a compile error here,
 * instead of two imports that look interchangeable and aren't. This already
 * happened — `createTestContext` existed synchronously in this file (takes
 * a `UserSession`, doesn't touch the database) and asynchronously in
 * `helpers/testContext.ts` (creates a real user and truncates data), and
 * the choice between the two depended on which path you'd imported.
 *
 * Explicit, not `export *`: `export *` collisions fall under TS2308, which
 * has edge cases in ambiguity resolution; a duplicate explicit re-export is
 * a clean, immediate error.
 *
 * When adding an export to a `helpers/` module, add it here too — that's
 * what keeps the check active.
 */
export {
  asLegacy,
  createBrandAndSeason,
  createCalendarFixture,
  createTestEvent,
  createTestFunction,
  createTestTemplate,
  defaultPlanningGroupOf,
  expectedOf,
  grantBrandAccess,
  shareEvent,
  type CalendarFixture,
  type CalendarFixtureOptions,
  type BrandAccessGrant,
} from './helpers/calendarFixture';
export { createContextForRole } from './helpers/testContext';
export { createSilentLogger } from './helpers/logger';
export {
  getTestDatabaseUrl,
  createTestPrismaClient,
  getTestPrismaClient,
  ensureTestSchema,
  resetTestData,
  disconnectTestDb,
} from './helpers/database';
export {
  MockStorageProvider,
  createTestFile,
  createValidPngBuffer,
  createValidJpegBuffer,
  createValidWebpBuffer,
  createInvalidImageBuffer,
  seedLocalStorageConfig,
} from './helpers/storageTestHelper';
