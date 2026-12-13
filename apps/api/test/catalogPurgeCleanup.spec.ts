/**
 * After a purge commits, its stored files and Google copies go one by one: a failure is logged and
 * never stops the next item or fails the purge. The Google deletes are started, not awaited: what
 * they leave is the calendar GC's and the event audit's (ADR-054).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Context } from '../src/lib/context';

vi.mock('../src/storage', () => ({ deleteObjectByKey: vi.fn() }));
vi.mock('../src/services/googleCalendarSync.service', () => ({
  deleteGoogleCopies: vi.fn(() => Promise.resolve()),
  deleteGoogleCalendars: vi.fn(() => Promise.resolve()),
}));

const { backgroundWorkIdle } = await import('../src/lib/backgroundWork');
const { settledWithin } = await import('../src/lib/settledWithin');
const { deleteObjectByKey } = await import('../src/storage');
const { deleteGoogleCalendars, deleteGoogleCopies } = await import('../src/services/googleCalendarSync.service');
const { cleanUpAfterPurge } = await import('../src/services/catalogDelete.service');

const logger = { warn: vi.fn() };
const ctx = { prisma: {}, logger } as unknown as Context; // only what the clean-up reads

const leftovers = {
  files: [
    { bucket: 'brand-logos' as const, key: 'logo.png' },
    { bucket: 'collection-row-pictures' as const, key: 'row.jpg' },
  ],
  googleCopies: [{ googleCalendarId: 'gcal-1', googleEventId: 'gev-1' }],
  googleCalendarIds: ['gcal-1', 'gcal-2'],
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('cleanUpAfterPurge', () => {
  it('removes every file, the Google copies and the provisioned calendars', async () => {
    await cleanUpAfterPurge(ctx, leftovers);
    await backgroundWorkIdle();

    expect(vi.mocked(deleteObjectByKey).mock.calls.map(([, f]) => f)).toEqual(leftovers.files);
    expect(deleteGoogleCopies).toHaveBeenCalledWith(leftovers.googleCopies, ctx.prisma, logger);
    expect(deleteGoogleCalendars).toHaveBeenCalledWith(leftovers.googleCalendarIds, ctx.prisma, logger);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('logs a failure and goes on with the next item', async () => {
    vi.mocked(deleteObjectByKey).mockRejectedValueOnce(new Error('storage down'));
    vi.mocked(deleteGoogleCopies).mockRejectedValueOnce(new Error('google down'));
    vi.mocked(deleteGoogleCalendars).mockRejectedValueOnce(new Error('google down'));

    await expect(cleanUpAfterPurge(ctx, leftovers)).resolves.toBeUndefined();
    await backgroundWorkIdle();

    expect(deleteObjectByKey).toHaveBeenCalledTimes(2);
    expect(deleteGoogleCalendars).toHaveBeenCalled();
    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledTimes(3));
  });

  it('runs the Google deletes as background work, the copies before the calendars (#345)', async () => {
    let copiesDeleted = () => {};
    vi.mocked(deleteGoogleCopies).mockReturnValueOnce(new Promise<void>(resolve => { copiesDeleted = resolve; }));

    await cleanUpAfterPurge(ctx, leftovers);
    const idle = backgroundWorkIdle();

    expect(await settledWithin(idle, 50)).toBe(false);
    expect(deleteGoogleCalendars).not.toHaveBeenCalled();
    copiesDeleted();
    await idle;
    expect(deleteGoogleCalendars).toHaveBeenCalledWith(leftovers.googleCalendarIds, ctx.prisma, logger);
  });

  it('does not wait for Google', async () => {
    let googleAnswers = () => {};
    vi.mocked(deleteGoogleCopies).mockReturnValueOnce(new Promise<void>(resolve => { googleAnswers = resolve; }));

    await expect(cleanUpAfterPurge(ctx, leftovers)).resolves.toBeUndefined();
    expect(deleteObjectByKey).toHaveBeenCalledTimes(2);
    googleAnswers(); // the background work it left settles before the next test
  });
});
