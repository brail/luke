/**
 * `lastAdminGuard` — real enforcement through the tRPC endpoints, not against
 * a mock. `sectionAccess.spec.ts` only exercises `countRecoveryCapableAdmins`
 * with a fake `PrismaClient`: no test touches `assertNotLastAdminWithSettingsAccess`,
 * `acquireLastAdminLock`, or the real transaction of `users.update`/`softDelete`/
 * `hardDelete`. This suite covers both, including the race that
 * `pg_advisory_xact_lock` exists to close: two concurrent mutations that,
 * read in isolation, would both see "2 admins" and would both pass,
 * driving the system to zero admins.
 */

import { describe, it, expect, beforeEach } from 'vitest';

import { HARD_DELETE_CONFIRM_PHRASE } from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { LAST_ADMIN_LOCK_KEY, acquireLastAdminLock, assertNotLastAdmin } from '../src/lib/lastAdminGuard';

import { createCallerWithSession, createTestUser, setupTestDb } from './helpers';
import { whileHeld } from './helpers/heldTransaction';

import type { UserSession } from '../src/lib/auth';
import type { Client } from 'pg';

let prisma: PrismaClient;

function callerFor(session: UserSession) {
  return createCallerWithSession(session).users;
}

const LAST_ADMIN_MESSAGE =
  "Non puoi rimuovere i privilegi amministrativi dall'ultimo amministratore del sistema";

// `beforeEach`, not `beforeAll`: the admins created by one test remain active in
// the file's shared DB (no truncate between tests) and would add up to the next
// test's global count — the concurrency test below assumes exactly
// two active admins in the world, not "two plus whatever previous tests left behind".
beforeEach(async () => {
  prisma = await setupTestDb();
});

describe('lastAdminGuard — real enforcement', () => {
  // Only an admin manages users, so the caller is one too: what makes the target the last is that the
  // caller cannot reach `settings.users`, the only way back from a wrong RBAC setting.
  it('an admin without settings.users CANNOT deactivate the only admin who has it', async () => {
    const { user: caller, session: callerSession } = await createTestUser('admin');
    await prisma.userSectionAccess.create({ data: { userId: caller.id, section: 'settings.users', enabled: false } });
    const { user: admin } = await createTestUser('admin');

    await expect(
      callerFor(callerSession).update({ id: admin.id, isActive: false })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: LAST_ADMIN_MESSAGE });

    const refreshed = await prisma.user.findUniqueOrThrow({ where: { id: admin.id } });
    expect(refreshed.isActive).toBe(true);
  });

  // No endpoint reaches the role count any more: its caller manages users, so is an active admin itself.
  // The count stays as defence in depth, proven on the guard directly.
  it('the role count alone refuses a change that would leave no active admin', async () => {
    await createTestUser('admin');

    await expect(
      prisma.$transaction(tx => assertNotLastAdmin(tx, LAST_ADMIN_MESSAGE))
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: LAST_ADMIN_MESSAGE });
  });

  it('an admin CAN deactivate another admin while one able to manage users stays active', async () => {
    const { session: callerSession } = await createTestUser('admin');
    const { user: admin1 } = await createTestUser('admin');

    await callerFor(callerSession).update({ id: admin1.id, isActive: false });

    const refreshed = await prisma.user.findUniqueOrThrow({ where: { id: admin1.id } });
    expect(refreshed.isActive).toBe(false);
  });

  /**
   * Regression: the first version of the guard only checked the `settings`
   * section, and removing `settings.users` from the last admin passed without
   * any obstacle. The Users menu entry reads `settings.users` (`useMenuAccess.ts`)
   * and that section maps to `users:read`: whoever loses it can no longer create
   * or promote anyone. Found by testing manually on RC, not by a test.
   *
   * Only `settings.users` is exercised: `settings` is derived from its children (ADR-025 (superseded by ADR-027)), so
   * `set` refuses to switch it at all, and the way to take it from a user is to take its
   * children — `settings.users` among them.
   */
  describe('recovery sections', () => {
    it.each(['settings.users'] as const)(
      "removing '%s' from the only admin is rejected",
      async section => {
        const { user: admin, session } = await createTestUser('admin');

        await expect(
          createCallerWithSession(session).sectionAccess.set({
            userId: admin.id,
            section,
            enabled: false,
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }
    );

    it.each(['settings.users'] as const)(
      "removing '%s' from an admin is allowed if another one remains",
      async section => {
        const { user: target, session } = await createTestUser('admin');
        await createTestUser('admin'); // the way out

        await expect(
          createCallerWithSession(session).sectionAccess.set({
            userId: target.id,
            section,
            enabled: false,
          })
        ).resolves.toBeDefined();
      }
    );
  });

  it(
    'acquireLastAdminLock serialises two concurrent transactions on the same key ' +
      '(pg_advisory_xact_lock, not an in-process mutex — it holds across several API replicas)',
    async () => {
      // Direct test of mutual exclusion on the real primitive used by all three
      // endpoints (`users.update`/`softDelete`/`hardDelete`, see grep in
      // `src/routers/users.core.router.ts` and `src/services/users.service.ts`).
      // An end-to-end test with two concurrent `users.update` calls was dropped after
      // empirical verification: without forcing the overlap window, the two
      // transactions never overlap enough for both to run the SELECT
      // before the first one COMMITs — the test passed identically even with
      // `acquireLastAdminLock` temporarily disabled (false positive). `pg_sleep`
      // inside the transaction holding the lock deterministically forces the
      // overlap, unlike a plain `Promise.allSettled` over two
      // real calls.
      const order: string[] = [];
      let aAcquired!: () => void;
      const acquired = new Promise<void>(resolve => {
        aAcquired = resolve;
      });

      const txA = prisma.$transaction(async tx => {
        await acquireLastAdminLock(tx);
        order.push('A-acquired');
        aAcquired();
        await tx.$executeRaw`SELECT pg_sleep(0.3)`;
        order.push('A-releasing');
      });

      // B starts only once A holds the lock — otherwise the arrival order of the two
      // transactions on the same key isn't guaranteed. A fixed sleep guessed it, and lost on a
      // busy machine. Raced with txA, so a failing A rejects here instead of hanging the test.
      await Promise.race([acquired, txA]);

      const txB = prisma.$transaction(async tx => {
        await acquireLastAdminLock(tx);
        order.push('B-acquired');
      });

      await Promise.all([txA, txB]);

      // B cannot acquire the lock until A's transaction ends (the advisory
      // lock is xact-scoped: it's released only on COMMIT/ROLLBACK) — if the lock
      // didn't serialize, B could interleave before 'A-releasing'.
      expect(order).toEqual(['A-acquired', 'A-releasing', 'B-acquired']);
    }
  );
});

/** The guard's advisory lock, taken by a held transaction as `acquireLastAdminLock` takes it. */
const holdGuardLock = (holder: Client) => holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [LAST_ADMIN_LOCK_KEY]);

/** An admin who cannot reach `settings.users`: removing the only other admin who can is refused. */
async function adminWithoutUsersSection() {
  const { user, session } = await createTestUser('admin');
  await prisma.userSectionAccess.create({ data: { userId: user.id, section: 'settings.users', enabled: false } });
  return session;
}

/** The two deletions the guard covers: name, refusal message, call. */
const DELETIONS: [string, string, (session: UserSession, id: string) => Promise<unknown>][] = [
  ['softDelete', "Non puoi eliminare l'ultimo amministratore del sistema",
    (session, id) => callerFor(session).softDelete({ id })],
  ['hardDelete', "Non puoi eliminare definitivamente l'ultimo amministratore del sistema",
    (session, id) => callerFor(session).hardDelete({ id, confirmPhrase: HARD_DELETE_CONFIRM_PHRASE })],
];

describe('lastAdminGuard — the target is read under the lock', () => {
  it.each(DELETIONS)('%s waits for the lock and judges the role a concurrent change committed', async (_name, message, remove) => {
    const session = await adminWithoutUsersSection();
    const { user: target } = await createTestUser('editor');

    // While the deletion waits on the lock, the target becomes the only admin able to manage users.
    const outcome = await whileHeld(
      holdGuardLock,
      () => remove(session, target.id),
      holder => holder.query(`UPDATE users SET role = 'admin' WHERE id = $1`, [target.id])
    );

    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'FORBIDDEN', message } });
    expect(await prisma.user.findUniqueOrThrow({ where: { id: target.id } })).toMatchObject({ role: 'admin', isActive: true });
  });

  it('an admin still pending approval does not count as one who stays', async () => {
    const session = await adminWithoutUsersSection();
    const { user: target } = await createTestUser('admin');
    const { user: pending } = await createTestUser('admin');
    await prisma.user.update({ where: { id: pending.id }, data: { pendingApproval: true } });

    await expect(callerFor(session).softDelete({ id: target.id }))
      .rejects.toMatchObject({ code: 'FORBIDDEN', message: "Non puoi eliminare l'ultimo amministratore del sistema" });
    expect(await prisma.user.findUniqueOrThrow({ where: { id: target.id } })).toMatchObject({ isActive: true });
  });

  it('an admin still pending approval can be removed by the only approved one', async () => {
    const { session } = await createTestUser('admin');
    const { user: pending } = await createTestUser('admin');
    await prisma.user.update({ where: { id: pending.id }, data: { pendingApproval: true } });

    await callerFor(session).softDelete({ id: pending.id });

    expect(await prisma.user.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({ isActive: false });
  });

  it('an admin already deactivated can be deleted by the only active one', async () => {
    const { session } = await createTestUser('admin');
    const { user: former } = await createTestUser('admin');
    await prisma.user.update({ where: { id: former.id }, data: { isActive: false } });

    await callerFor(session).hardDelete({ id: former.id, confirmPhrase: HARD_DELETE_CONFIRM_PHRASE });

    expect(await prisma.user.findUnique({ where: { id: former.id } })).toBeNull();
  });

  it('a rejection deletes nobody once an approval came first', async () => {
    const { session } = await createTestUser('admin');
    const { user: applicant } = await createTestUser('admin');
    await prisma.user.update({ where: { id: applicant.id }, data: { pendingApproval: true } });

    // The approval holds the applicant's row, as its conditional update does, and commits while the
    // rejection's delete waits on that row.
    const outcome = await whileHeld(
      holder => holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [applicant.id]),
      () => callerFor(session).rejectPending({ id: applicant.id }),
      holder => holder.query(`UPDATE users SET "pendingApproval" = false WHERE id = $1`, [applicant.id])
    );

    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'NOT_FOUND' } });
    expect(await prisma.user.findUnique({ where: { id: applicant.id } })).toMatchObject({ pendingApproval: false });
  });
});
