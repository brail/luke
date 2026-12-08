/**
 * `auth.requestPasswordReset` answers at once and issues the link in the background, so neither its
 * answer nor its time depends on whether the address has an account; a per-address bucket limits
 * how often one address is asked for, from any IP. A reset, or a password change from the profile,
 * makes the account's other reset links stop working.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PrismaClient } from '@luke/db';

import * as auditLog from '../src/lib/auditLog';
import { backgroundWorkIdle } from '../src/lib/backgroundWork';
import { issueUserToken } from '../src/lib/emailHelpers';
import * as mailer from '../src/lib/mailer';
import { rateLimitStore } from '../src/lib/ratelimit';
import { appRouter } from '../src/routers/index';

import {
  createCallerWithSession,
  createTestContext,
  createTestUser,
  lastAudit,
  setupTestDb,
  TEST_USER_PASSWORD,
} from './helpers';
import { holdUserRow, whileHeld } from './helpers/heldTransaction';
import { createSilentLogger } from './helpers/logger';

const GENERIC = { success: true };
const NEW_PASSWORD = 'Changed-Passw0rd!';

let prisma: PrismaClient;
let ip = 0;

beforeEach(async () => {
  prisma = await setupTestDb();
  rateLimitStore.clear();
  vi.spyOn(mailer, 'sendPasswordResetEmail').mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A public caller from a new IP, so the per-IP bucket never interferes. */
function publicCaller(logger = createSilentLogger()) {
  const base = createTestContext(null);
  return appRouter.createCaller({ ...base, logger, req: { ...base.req, ip: `10.33.0.${++ip}` } });
}

const request = (email: string) => publicCaller().auth.requestPasswordReset({ email });
const resetLinks = (userId: string) => prisma.userToken.count({ where: { userId, type: 'RESET' } });

describe('the answer does not wait for the link', () => {
  it('answers while the issue is still blocked, and the link follows', async () => {
    const { user } = await createTestUser('editor');
    let answered = false;

    const outcome = await whileHeld(
      holdUserRow(user.id),
      async () => {
        const answer = await request(user.email);
        answered = true;
        return answer;
      },
      // The background issue waits on the held row: the answer is already out, no link yet.
      async () => {
        expect(answered).toBe(true);
        expect(await resetLinks(user.id)).toBe(0);
      }
    );

    expect(outcome).toMatchObject({ status: 'fulfilled', value: GENERIC });
    await backgroundWorkIdle();
    expect(await resetLinks(user.id)).toBe(1);
  });

  it('answers an address with an account and one without alike', async () => {
    const { user } = await createTestUser('editor');

    expect(await request(user.email)).toEqual(await request('nobody@example.com'));
  });
});

describe('a failure in the background is logged, not lost', () => {
  const failed = (error: ReturnType<typeof vi.fn>, message: string) =>
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.objectContaining({ message }) }),
      'Password reset request failed'
    );

  it('the account lookup', async () => {
    const error = vi.fn();
    vi.spyOn(prisma.user, 'findFirst').mockRejectedValueOnce(new Error('database down'));

    await expect(
      publicCaller({ ...createSilentLogger(), error }).auth.requestPasswordReset({ email: 'nobody@example.com' })
    ).resolves.toMatchObject(GENERIC);
    await backgroundWorkIdle();

    failed(error, 'database down');
  });

  it('the audit row of an address without an account', async () => {
    const error = vi.fn();
    vi.spyOn(auditLog, 'logAudit').mockRejectedValueOnce(new Error('audit store down'));

    await expect(
      publicCaller({ ...createSilentLogger(), error }).auth.requestPasswordReset({ email: 'nobody@example.com' })
    ).resolves.toMatchObject(GENERIC);
    await backgroundWorkIdle();

    failed(error, 'audit store down');
  });
});

describe('the per-address bucket', () => {
  it.each([
    ['an address with an account', true],
    ['an address without one', false],
  ] as const)('refuses the fourth request for %s, from any IP and in any case', async (_label, exists) => {
    const email = exists ? (await createTestUser('editor')).user.email : 'nobody@example.com';

    await request(email);
    await request(email.toUpperCase());
    await request(` ${email} `);
    await expect(request(email)).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });

    // Refused before any lookup: the row names no account.
    expect(await lastAudit('PASSWORD_RESET_REQUESTED')).toMatchObject({
      result: 'FAILURE',
      targetId: null,
      metadata: expect.objectContaining({ reason: 'rate_limited' }),
    });
  });
});

describe('a password change from the profile', () => {
  const change = (session: Parameters<typeof createCallerWithSession>[0], currentPassword: string) =>
    createCallerWithSession(session).me.changePassword({
      currentPassword,
      newPassword: NEW_PASSWORD,
      confirmNewPassword: NEW_PASSWORD,
    });
  const tokenTypes = async (userId: string) =>
    (await prisma.userToken.findMany({ where: { userId }, select: { type: true } })).map(t => t.type).sort();

  it('ends the pending reset links, and leaves the verification links', async () => {
    const { user, session } = await createTestUser('editor');
    await prisma.$transaction(tx => issueUserToken(tx, user.id, 'RESET', { revokePrevious: false }));
    await prisma.$transaction(tx => issueUserToken(tx, user.id, 'VERIFY', { revokePrevious: false }));

    await change(session, TEST_USER_PASSWORD);

    expect(await tokenTypes(user.id)).toEqual(['VERIFY']);
  });

  it('keeps them when it fails', async () => {
    const { user, session } = await createTestUser('editor');
    await prisma.$transaction(tx => issueUserToken(tx, user.id, 'RESET', { revokePrevious: false }));

    await expect(change(session, 'Wrong-Passw0rd!')).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    expect(await tokenTypes(user.id)).toEqual(['RESET']);
  });
});
