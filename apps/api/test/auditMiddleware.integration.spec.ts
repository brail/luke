/**
 * `withAuditLog` (apps/api/src/lib/auditMiddleware.ts) records a failed mutation as FAILURE.
 *
 * It used to wrap `next()` in `try { ... SUCCESS ... } catch { ... FAILURE ... }`. In tRPC 11 a
 * resolver error reaches a middleware as a resolved `{ ok: false }` result, whatever the adapter
 * (the caller still receives the rejection further up the chain), so the `catch` never ran and
 * every failed mutation of the users routers was logged as SUCCESS — found while testing
 * `users.forceLocalAccess`, kept here as an `it.fails` until the fix. The idempotency middleware
 * had the same blind spot (`idempotencyTrpc.ts`).
 *
 * It also refuses to lose a target in silence: a SUCCESS row with no `targetId` throws outside
 * production, and in production is written and logged as an error.
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import { z } from 'zod';

import type { PrismaClient } from '@luke/db';

import { withAuditLog } from '../src/lib/auditMiddleware';
import { publicProcedure, router } from '../src/lib/trpc';

import { createCallerWithSession, createTestContext, createTestUser, setupTestDb } from './helpers';
import { captureLogger } from './helpers/logger';

describe('withAuditLog — FAILURE detection', () => {
  it(
    'a mutation that throws without its own try/catch is logged as FAILURE',
    async () => {
      const prisma: PrismaClient = await setupTestDb();
      const { session } = await createTestUser('admin');
      const caller = createCallerWithSession(session);

      // `revokeUserSessions` has zero try/catch of its own: `NOT_FOUND` is a single,
      // unconditional, uncaught `throw`. The simplest possible case for this middleware.
      await expect(
        caller.users.revokeUserSessions({ id: '00000000-0000-0000-0000-000000000000' })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });

      const row = await prisma.auditLog.findFirst({
        where: { action: 'USER_REVOKE_SESSIONS' },
        orderBy: { createdAt: 'desc' },
      });

      expect(row?.result).toBe('FAILURE');
    }
  );
});

/** A mutation whose input names its record `userId`, which `withAuditLog` does not read (#129). */
const probe = router({
  noTarget: publicProcedure
    .input(z.object({ userId: z.string() }))
    .use(withAuditLog('AUDIT_TARGET_PROBE', 'User'))
    .mutation(() => ({ success: true })),
  targetInResult: publicProcedure
    .use(withAuditLog('AUDIT_TARGET_PROBE_RESULT', 'User'))
    .mutation(() => ({ id: 'created-id' })),
});

describe('withAuditLog — a SUCCESS row without a target', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('fails outside production, so a test run catches the procedure', async () => {
    await setupTestDb();
    const { session } = await createTestUser('admin');

    await expect(probe.createCaller(createTestContext(session)).noTarget({ userId: 'u1' }))
      .rejects.toThrow(/AUDIT_TARGET_PROBE.*targetId/);
  });

  it('is written and logged in production, where the mutation has already happened', async () => {
    const prisma = await setupTestDb();
    const { session } = await createTestUser('admin');
    const { logger, lines } = captureLogger();
    vi.stubEnv('NODE_ENV', 'production');

    await expect(probe.createCaller({ ...createTestContext(session), logger }).noTarget({ userId: 'u1' }))
      .resolves.toEqual({ success: true });

    expect(await prisma.auditLog.findFirst({ where: { action: 'AUDIT_TARGET_PROBE' } }))
      .toMatchObject({ result: 'SUCCESS', targetId: null });
    expect(JSON.stringify(lines)).toContain('AUDIT_TARGET_PROBE');
    expect(JSON.stringify(lines)).toContain('targetId');
  });

  it('is not reported when the result carries the id', async () => {
    const prisma = await setupTestDb();
    const { session } = await createTestUser('admin');

    await probe.createCaller(createTestContext(session)).targetInResult();

    expect(await prisma.auditLog.findFirst({ where: { action: 'AUDIT_TARGET_PROBE_RESULT' } }))
      .toMatchObject({ result: 'SUCCESS', targetId: 'created-id' });
  });
});
