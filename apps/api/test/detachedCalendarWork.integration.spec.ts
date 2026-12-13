/**
 * A calendar change's detached work — its change notice and its Google sync — runs through
 * `runInBackground` (#345): `backgroundWorkIdle` waits for each until it settles, so it never lands
 * in the next test (whose TRUNCATE deadlocked with it) or under a disconnected database at shutdown,
 * and a restore's admission sees it. Each operation is held at a gate the test opens; behind the
 * gate the real call runs.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PrismaClient } from '@luke/db';

import { backgroundWorkIdle } from '../src/lib/backgroundWork';
import { claimRestore } from '../src/lib/backup/exclusion';
import * as notifications from '../src/lib/notifications';
import { settledWithin } from '../src/lib/settledWithin';
import * as googleSync from '../src/services/googleCalendarSync.service';

import { createBrandAndSeason, createCalendarFixture, createCallerAs, createTestEvent, expectedOf, setupTestDb } from './helpers';

import type { CalendarFixture } from './helpers/calendarFixture';

/** Holds every call while closed; counts the calls that started and those that settled. */
function gate() {
  let release = () => {};
  let refuse: (err: Error) => void = () => {};
  const g = {
    closed: null as Promise<void> | null,
    started: 0,
    settled: 0,
    close() {
      g.closed = new Promise<void>((resolve, reject) => { release = resolve; refuse = reject; });
      g.closed.catch(() => {}); // a refusal is the held call's, not an unhandled rejection
    },
    open() { release(); g.closed = null; },
    fail(err: Error) { refuse(err); g.closed = null; },
    async pass<T>(run: () => Promise<T>): Promise<T> {
      g.started++;
      try {
        if (g.closed) await g.closed;
        return await run();
      } finally {
        g.settled++;
      }
    },
  };
  return g;
}

type Gate = ReturnType<typeof gate>;

let prisma: PrismaClient;
let place: CalendarFixture;
let asAdmin: Awaited<ReturnType<typeof createCallerAs>>;
let gates: { notice: Gate; sync: Gate };

// Spied on, not mocked: `test/setup.ts` has already loaded the routers, which a `vi.mock` here
// would no longer reach.
const realNotify = notifications.notifyCalendarChange;
const realSync = googleSync.requestGoogleSync;

beforeEach(async () => {
  prisma = await setupTestDb();
  gates = { notice: gate(), sync: gate() };
  vi.spyOn(notifications, 'notifyCalendarChange').mockImplementation((...args) => gates.notice.pass(() => realNotify(...args)));
  vi.spyOn(googleSync, 'requestGoogleSync').mockImplementation((...args) => gates.sync.pass(() => realSync(...args)));
  place = await createCalendarFixture(prisma, { prefix: 'DW' });
  asAdmin = await createCallerAs('admin');
});

// Before `test/setup.ts`'s wait for background work: a gate left closed would hold it.
afterEach(() => {
  gates.notice.open();
  gates.sync.open();
  vi.restoreAllMocks();
});

const newEvent = () => createTestEvent(prisma, place, [], { startAt: new Date('2099-03-02T09:00:00.000Z') });

async function reschedule() {
  const event = await newEvent();
  await asAdmin.seasonCalendar.rescheduleMilestone({
    id: event.id, expected: await expectedOf(prisma, event.id), startAt: '2099-03-09T09:00:00.000Z', reason: 'prova',
  });
}

async function cloneOntoNewTarget() {
  await newEvent();
  const target = await createBrandAndSeason(prisma, 'DWT');
  await asAdmin.seasonCalendar.cloneFromBrandSeason({
    sourceBrandId: place.brandId, sourceSeasonId: place.seasonId, targetBrandId: target.brandId, targetSeasonId: target.seasonId,
    sourcePlanningGroupIds: [place.planningGroupId], dateShiftDays: 0, includeCancelled: false,
  });
}

const rename = () => asAdmin.planningGroup.rename({ id: place.planningGroupId, name: 'Rinominato' });

const operations: [string, keyof typeof gates, () => Promise<unknown>][] = [
  ['a reschedule: its change notice', 'notice', reschedule],
  ['a reschedule: its Google sync', 'sync', reschedule],
  ['a clone: its change notice', 'notice', cloneOntoNewTarget],
  ['a clone: its Google sync', 'sync', cloneOntoNewTarget],
  ['a planning-group rename: its Google sync', 'sync', rename],
];

describe('backgroundWorkIdle waits for a calendar change\'s detached work', () => {
  it.each(operations)('%s', async (_name, operation, change) => {
    const held = gates[operation];
    held.close();
    await change();

    const idle = backgroundWorkIdle();
    expect(await settledWithin(idle, 100)).toBe(false);
    expect(held.settled).toBe(0);

    held.open();
    await idle;
    expect(held.started).toBeGreaterThan(0);
    expect(held.settled).toBe(held.started);
  });
});

describe('a restore sees a calendar change\'s detached work', () => {
  it.each([
    ['succeeds', (held: Gate) => held.open()],
    ['fails', (held: Gate) => held.fail(new Error('notice failed'))],
  ])('waits for a change notice in flight, and is admitted once it %s', async (_outcome, settle) => {
    gates.notice.close();
    await reschedule();

    const admitted = claimRestore();
    try {
      expect(await settledWithin(admitted, 100)).toBe(false);
      settle(gates.notice);
    } finally {
      (await admitted)();
    }
  });

  it('a change made while a restore keeps work out starts no detached work', async () => {
    const release = await claimRestore();
    try {
      await reschedule();
      await backgroundWorkIdle();
    } finally {
      release();
    }

    expect(gates.notice.started).toBe(0);
    expect(gates.sync.started).toBe(0);
  });
});
