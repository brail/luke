/**
 * The floor a restore sets: a session is valid only if its login (`authTime`) is after the
 * instant the last restore stored in `auth.sessionsNotBefore`. Checked where a bearer becomes a
 * session, in `authMiddleware` for hand-built contexts too, and loaded at start, failing closed.
 * Only the restore's tail writes the key; the generic config writes refuse it and nobody deletes it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PrismaClient } from '@luke/db';

import { createToken, createUserSession } from '../src/lib/auth';
import { getConfig } from '../src/lib/configManager';
import { loadSessionsNotBefore } from '../src/lib/sessionRevocation';
import { sessionsNotBefore, setSessionsNotBefore } from '../src/lib/sessionsFloor';

import { createCallerAs, createCallerWithSession, createTestUser, setupTestDb, withAuthTime } from './helpers';


const KEY = 'auth.sessionsNotBefore';
const T0 = new Date('2030-01-15T09:00:00.000Z');
const T0_SECONDS = T0.getTime() / 1000;
const FLOOR = T0_SECONDS - 30;

let prisma: PrismaClient;

beforeEach(async () => {
  prisma = await setupTestDb();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});


describe('a bearer against the floor', () => {
  it('is refused when its login is not after the floor, and accepted when it is', async () => {
    const { user } = await createTestUser('admin');
    setSessionsNotBefore(FLOOR);

    expect(createUserSession(createToken(user, FLOOR - 30))).toBeNull();
    expect(createUserSession(createToken(user, FLOOR))).toBeNull();
    expect(createUserSession(createToken(user, FLOOR + 1))).not.toBeNull();
  });

  it('changes nothing without a floor', async () => {
    const { user } = await createTestUser('admin');

    expect(createUserSession(createToken(user, FLOOR - 30))).not.toBeNull();
  });
});

describe('a hand-built context against the floor', () => {
  it('is refused before the floor and without a login time, and accepted after it', async () => {
    const { session } = await createTestUser('editor');
    setSessionsNotBefore(FLOOR);

    await expect(createCallerWithSession(withAuthTime(session, FLOOR - 30)).me.get()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(createCallerWithSession(withAuthTime(session, undefined)).me.get()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(createCallerWithSession(withAuthTime(session, FLOOR + 1)).me.get()).resolves.toMatchObject({ id: session.user.id });
  });

  it('cannot refresh or take an SSE ticket from before the floor', async () => {
    const { session } = await createTestUser('editor');
    setSessionsNotBefore(FLOOR);
    const old = createCallerWithSession(withAuthTime(session, FLOOR - 30));

    await expect(old.auth.refreshToken()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(old.notifications.getSseTicket()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
});

describe('the floor at start', () => {
  const log = () => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn() });

  it('is absent when no restore stored one', async () => {
    await prisma.appConfig.deleteMany({ where: { key: KEY } });

    await loadSessionsNotBefore(prisma, log());

    expect(sessionsNotBefore()).toBeNull();
  });

  it('never lowers one the start\'s recovery already set, whose write may have failed', async () => {
    await prisma.appConfig.upsert({ where: { key: KEY }, create: { key: KEY, value: String(FLOOR) }, update: { value: String(FLOOR) } });
    setSessionsNotBefore(T0_SECONDS);

    await loadSessionsNotBefore(prisma, log());

    expect(sessionsNotBefore()).toBe(T0_SECONDS);
  });

  it('is the stored instant', async () => {
    await prisma.appConfig.upsert({ where: { key: KEY }, create: { key: KEY, value: String(FLOOR) }, update: { value: String(FLOOR) } });

    await loadSessionsNotBefore(prisma, log());

    expect(sessionsNotBefore()).toBe(FLOOR);
  });

  it('fails closed on a value it cannot read: every earlier session ends, and it says so', async () => {
    await prisma.appConfig.upsert({ where: { key: KEY }, create: { key: KEY, value: 'yesterday' }, update: { value: 'yesterday' } });
    const logger = log();

    await loadSessionsNotBefore(prisma, logger);

    expect(sessionsNotBefore()).toBe(T0_SECONDS);
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ key: KEY }), expect.any(String));
  });
});

describe('the generic config writes', () => {
  it('config.set and config.update refuse the key, config.delete refuses it, an import reports it', async () => {
    await prisma.appConfig.upsert({ where: { key: KEY }, create: { key: KEY, value: String(FLOOR) }, update: { value: String(FLOOR) } });
    const admin = await createCallerAs('admin');

    await expect(admin.config.set({ key: KEY, value: '0' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(admin.config.update({ key: KEY, value: '0' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(admin.config.delete({ key: KEY })).rejects.toMatchObject({ code: 'CONFLICT' });
    const imported = await admin.config.importJson({ items: [{ key: KEY, value: '0' }] });
    expect(imported.errors.map(e => e.key)).toEqual([KEY]);

    expect(await getConfig(prisma, KEY)).toBe(String(FLOOR));
  });
});
