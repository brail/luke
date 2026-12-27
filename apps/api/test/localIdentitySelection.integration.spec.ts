/**
 * Every use of local sign-in goes through the LOCAL identity filed under the account's current
 * username (`lib/localIdentity.ts`), whatever other rows the account has and in whatever order.
 */

import { randomUUID } from 'crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import type { PrismaClient, Provider } from '@luke/db';

import { backgroundWorkIdle } from '../src/lib/backgroundWork';
import { issueUserToken } from '../src/lib/emailHelpers';
import { hashPassword } from '../src/lib/password';
import { appRouter } from '../src/routers';
import { authenticateLocal, confirmPasswordReset, countBreakGlassAdmins, requestPasswordReset } from '../src/services/auth.service';
import { grantLocalAccess, inspectLocalAccess } from '../src/services/localAccess.service';

import { createCallerAs, createTestContext, createTestUser, setupTestDb } from './helpers';
import { holdUserRow, whileHeld } from './helpers/heldTransaction';

const OLD = 'Before-Passw0rd!';
const NEW = 'After-Passw0rd!';

let prisma: PrismaClient;
let oldHash: string;

beforeEach(async () => {
  prisma = await setupTestDb();
  oldHash ??= await hashPassword(OLD);
});

type Row = 'own' | 'own without password' | 'other';
const WITH_OWN: Row[][] = [['own'], ['own', 'other'], ['other', 'own'], ['other', 'own without password']];
const WITHOUT_OWN: Row[][] = [['other'], ['other', 'other']];

/** An administrator with these LOCAL identities, created in this order. */
async function account(rows: Row[], { external = true } = {}) {
  const username = `sel-${randomUUID().slice(0, 8)}`;
  const user = await prisma.user.create({
    data: { email: `${username}@test.com`, username, role: 'admin', isActive: true, timezone: 'Europe/Rome', emailVerifiedAt: new Date() },
  });
  const add = (provider: Provider, providerId: string, password: boolean) =>
    prisma.identity.create({
      data: { userId: user.id, provider, providerId, localCredential: password ? { create: { passwordHash: oldHash } } : undefined },
    });
  if (external) await add('LDAP', username, false);
  for (const row of rows) await add('LOCAL', row === 'other' ? `${username}-${randomUUID().slice(0, 4)}` : username, row !== 'own without password');
  return user;
}

const locals = (userId: string) => prisma.identity.findMany({ where: { userId, provider: 'LOCAL' }, include: { localCredential: true } });
const links = (userId: string) => prisma.userToken.count({ where: { userId, type: 'RESET' } });
const signsIn = async (username: string, password: string) => (await authenticateLocal(prisma, username, password)) !== null;
const lastAudit = (action: string) => prisma.auditLog.findFirstOrThrow({ where: { action }, orderBy: { createdAt: 'desc' } });

async function linkFor(userId: string) {
  const issued = await prisma.$transaction(tx => issueUserToken(tx, userId, 'RESET', { revokePrevious: true }));
  return issued!.token; // the account exists: created by the test
}
const consume = (token: string) => confirmPasswordReset(createTestContext(null), { token, newPassword: NEW });

async function requestLink(email: string) {
  await requestPasswordReset(createTestContext(null), email);
  await backgroundWorkIdle();
}

/** The new password signs in, the old one does not, and no other row changed. */
async function expectOwnChanged(user: { id: string; username: string }) {
  expect([await signsIn(user.username, NEW), await signsIn(user.username, OLD)]).toEqual([true, false]);
  const others = (await locals(user.id)).filter(i => i.providerId !== user.username);
  expect(others.every(i => i.localCredential?.passwordHash === oldHash)).toBe(true);
}

describe.each(WITH_OWN.map(rows => ({ rows })))('with $rows', ({ rows }) => {
  it('a link sets its password', async () => {
    const user = await account(rows);

    await consume(await linkFor(user.id));

    await expectOwnChanged(user);
  });

  it('a request issues a link', async () => {
    const user = await account(rows);

    await requestLink(user.email);

    // No test SMTP: the send fails, after the issue.
    expect(await lastAudit('PASSWORD_RESET_REQUESTED')).toMatchObject({ targetId: user.id, metadata: { reason: 'email_send_failed' } });
  });

  it('an administrator sets its password', async () => {
    const user = await account(rows, { external: false });

    await (await createCallerAs('admin')).users.update({ id: user.id, password: NEW });

    await expectOwnChanged(user);
  });

  it('forced access and the command use it', async () => {
    const user = await account(rows);
    const before = (await locals(user.id)).length;

    // No test SMTP: the send fails, after the identity and the link.
    await expect((await createCallerAs('admin')).users.forceLocalAccess({ id: user.id })).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    expect(await inspectLocalAccess(prisma, user.username)).toMatchObject({ identityMissing: false, blockers: [] });
    await consume((await grantLocalAccess(prisma, user, { anyway: false })).token);

    await expectOwnChanged(user);
    expect(await locals(user.id)).toHaveLength(before);
  });

  it('it counts for break-glass sign-in when it has a password', async () => {
    await account(rows);

    expect(await prisma.$transaction(tx => countBreakGlassAdmins(tx))).toBe(rows.includes('own') ? 1 : 0);
  });
});

describe.each(WITHOUT_OWN.map(rows => ({ rows })))('with $rows only', ({ rows }) => {
  it('every use refuses, issues no link and changes no row', async () => {
    const user = await account(rows);
    const localOnly = await account(rows, { external: false });
    const stored = [await locals(user.id), await locals(localOnly.id)];
    const admin = await createCallerAs('admin');

    await requestLink(user.email);
    expect(await lastAudit('PASSWORD_RESET_REQUESTED')).toMatchObject({ actorId: null, targetId: user.id, metadata: { reason: 'user_not_found' } });
    await expect(admin.users.forceLocalAccess({ id: user.id })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(await inspectLocalAccess(prisma, user.username)).toMatchObject({ refusal: expect.any(String) });
    await expect(grantLocalAccess(prisma, user, { anyway: true })).rejects.toThrow();
    expect(await links(user.id)).toBe(0);

    await expect(consume(await linkFor(user.id))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await lastAudit('PASSWORD_CHANGED')).toMatchObject({ actorId: null, targetId: user.id, metadata: { reason: 'invalid_or_expired_token' } });
    await expect(admin.users.update({ id: localOnly.id, password: NEW })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    expect([await locals(user.id), await locals(localOnly.id)]).toEqual(stored);
  });
});

it.each([...WITH_OWN, ...WITHOUT_OWN].map(rows => ({ rows })))('removing local access leaves only the external identity: $rows', async ({ rows }) => {
  const user = await account(rows);

  await (await createCallerAs('admin')).users.revokeLocalAccess({ id: user.id });

  expect(await prisma.identity.findMany({ where: { userId: user.id }, select: { provider: true } })).toEqual([{ provider: 'LDAP' }]);
  expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).tokenVersion).toBe(user.tokenVersion + 1);
  expect(await prisma.auditLog.count({ where: { action: 'USER_LOCAL_ACCESS_REVOKED', targetId: user.id, result: 'SUCCESS' } })).toBe(1);
});

describe('against a change that holds the account', () => {
  const removeLocals = (userId: string) => (holder: { query: (sql: string, values: unknown[]) => Promise<unknown> }) =>
    holder.query(`DELETE FROM identities WHERE "userId" = $1 AND provider = 'LOCAL'`, [userId]);

  it('a request that waited issues no link once the identity is gone', async () => {
    const user = await account(['own']);

    await whileHeld(holdUserRow(user.id), () => requestLink(user.email), removeLocals(user.id));

    expect(await links(user.id)).toBe(0);
    expect(await lastAudit('PASSWORD_RESET_REQUESTED')).toMatchObject({ targetId: user.id, metadata: { reason: 'user_not_found' } });
  });

  it('a forced access that waited prepares the identity again before its link', async () => {
    const user = await account(['own']);
    const caller = appRouter.createCaller(createTestContext((await createTestUser('admin')).session));

    const outcome = await whileHeld(holdUserRow(user.id), () => caller.users.forceLocalAccess({ id: user.id }), removeLocals(user.id));

    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'INTERNAL_SERVER_ERROR' } });
    expect(await locals(user.id)).toMatchObject([{ providerId: user.username, localCredential: null }]);
  });
});
