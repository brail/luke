/**
 * `users.rejectPending` deletes a pending account and records it in one transaction, under the
 * account's row lock — the lock an approval or a change of address takes too.
 */

import { randomUUID } from 'crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PrismaClient } from '@luke/db';

import * as auditLog from '../src/lib/auditLog';

import { createCallerWithSession, createTestUser, lastAudit, setupTestDb } from './helpers';
import { whileHeld } from './helpers/heldTransaction';

let prisma: PrismaClient;

beforeEach(async () => {
  prisma = await setupTestDb();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function pendingApplicant() {
  const { user } = await createTestUser('viewer');
  await prisma.user.update({ where: { id: user.id }, data: { pendingApproval: true } });
  return user;
}

async function adminUsers() {
  const { session } = await createTestUser('admin');
  return createCallerWithSession(session).users;
}

describe('users.rejectPending', () => {
  it('records the account as it was deleted, an address given while the rejection waited included', async () => {
    const applicant = await pendingApplicant();
    const users = await adminUsers();

    // The holder takes the row as a change of address does, and changes it while the rejection waits.
    const outcome = await whileHeld(
      holder => holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [applicant.id]),
      () => users.rejectPending({ id: applicant.id }),
      holder => holder.query('UPDATE users SET email = $2 WHERE id = $1', [applicant.id, 'given@example.com'])
    );

    expect(outcome).toMatchObject({ status: 'fulfilled' });
    expect(await prisma.user.findUnique({ where: { id: applicant.id } })).toBeNull();
    expect(await lastAudit('USER_REJECTED')).toMatchObject({
      targetId: applicant.id,
      metadata: expect.objectContaining({ deletedEmail: 'given@example.com' }),
    });
  });

  it('keeps the account when its audit row cannot be written', async () => {
    const applicant = await pendingApplicant();
    const users = await adminUsers();
    vi.spyOn(auditLog, 'logAudit').mockRejectedValueOnce(new Error('audit store down'));

    await expect(users.rejectPending({ id: applicant.id })).rejects.toThrow('audit store down');

    expect(await prisma.user.findUnique({ where: { id: applicant.id } })).toMatchObject({ pendingApproval: true });
  });

  it('of an approval and a rejection of the same account, one acts and the other answers NOT_FOUND', async () => {
    const applicant = await pendingApplicant();
    const users = await adminUsers();
    const uid = randomUUID().substring(0, 6);
    const fn = await prisma.companyFunction.create({ data: { slug: `reject_${uid}`, name: 'Reject Fn', order: 94, isActive: true } });
    const team = await prisma.companyTeam.create({ data: { functionId: fn.id, name: `Reject ${uid}`, isActive: true } });

    const outcomes = await Promise.allSettled([
      users.approvePending({ id: applicant.id, teamId: team.id }),
      users.rejectPending({ id: applicant.id }),
    ]);

    expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.find(outcome => outcome.status === 'rejected')).toMatchObject({ reason: { code: 'NOT_FOUND' } });
    const left = await prisma.user.findUnique({ where: { id: applicant.id } });
    // Approved and kept, or rejected and gone: never approved and deleted.
    if (outcomes[0].status === 'fulfilled') expect(left).toMatchObject({ pendingApproval: false });
    else expect(left).toBeNull();
  });

  it('answers NOT_FOUND for an account that is not pending', async () => {
    const { user } = await createTestUser('viewer');

    await expect((await adminUsers()).rejectPending({ id: user.id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await prisma.user.findUnique({ where: { id: user.id } })).not.toBeNull();
  });
});
