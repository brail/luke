/**
 * Removing a user and updating an event's visibility serialize on the calendar visibility lock: the
 * removal (`users.hardDelete`) holds it exclusive while it checks the events the user is shared on, an
 * event update holds it shared. The holder below plays an update in flight.
 */

import { beforeEach, describe, expect, it } from 'vitest';

import { HARD_DELETE_CONFIRM_PHRASE } from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { createCallerAs, createTestUser, setupTestDb } from './helpers';
import { createCalendarFixture, createTestEvent, createTestFunction, shareEvent, type CalendarFixture } from './helpers/calendarFixture';
import { holdCalendarVisibilityLock, whileHeld } from './helpers/heldTransaction';

import type { Client } from 'pg';

let prisma: PrismaClient;
let place: CalendarFixture;

beforeEach(async () => {
  prisma = await setupTestDb();
  place = await createCalendarFixture(prisma, { prefix: 'URV' });
});

const START = new Date('2099-03-01T00:00:00Z');

/** An event update in flight: the visibility lock shared, then the event's row, as `updateMilestone` takes them. */
const updateInFlight = (eventId: string) => async (holder: Client) => {
  await holdCalendarVisibilityLock('shared')(holder);
  await holder.query('SELECT 1 FROM calendar_events WHERE id = $1 FOR NO KEY UPDATE', [eventId]);
};

async function removeAsAdmin(userId: string) {
  return (await createCallerAs('admin')).users.hardDelete({ id: userId, confirmPhrase: HARD_DELETE_CONFIRM_PHRASE });
}

const shares = (eventId: string) =>
  prisma.calendarEventUserVisibility.findMany({ where: { eventId }, select: { userId: true } }).then(rows => rows.map(r => r.userId).sort());

describe('removing a user while an event update is in flight', () => {
  it('waits for the update that leaves them the only person of an event without function, then refuses', async () => {
    const { user: a } = await createTestUser('editor');
    const { user: b } = await createTestUser('editor');
    const event = await createTestEvent(prisma, place, [], { startAt: START, sharedWith: [a.id, b.id] });

    const outcome = await whileHeld(
      updateInFlight(event.id),
      () => removeAsAdmin(a.id),
      holder => holder.query('DELETE FROM calendar_event_user_visibilities WHERE "eventId" = $1 AND "userId" = $2', [event.id, b.id])
    );

    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'PRECONDITION_FAILED' } });
    expect(await prisma.user.count({ where: { id: a.id } })).toBe(1);
    expect(await shares(event.id)).toEqual([a.id]);
  });

  it('waits for the update that makes them the only person of an event without function, then refuses', async () => {
    const { user: a } = await createTestUser('editor');
    const { user: b } = await createTestUser('editor');
    const event = await createTestEvent(prisma, place, [], { startAt: START, sharedWith: [b.id] });

    const outcome = await whileHeld(
      updateInFlight(event.id),
      () => removeAsAdmin(a.id),
      async holder => {
        await holder.query('INSERT INTO calendar_event_user_visibilities ("eventId", "userId") VALUES ($1, $2)', [event.id, a.id]);
        await holder.query('DELETE FROM calendar_event_user_visibilities WHERE "eventId" = $1 AND "userId" = $2', [event.id, b.id]);
      }
    );

    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'PRECONDITION_FAILED' } });
    expect(await prisma.user.count({ where: { id: a.id } })).toBe(1);
    expect(await shares(event.id)).toEqual([a.id]);
  });

  it('an update by the administrator being removed finishes first, and the removal then completes', async () => {
    const { user: a } = await createTestUser('admin');
    const fn = await createTestFunction(prisma, true, 'urv');
    const event = await createTestEvent(prisma, place, [fn.id], { startAt: START, sharedWith: [a.id] });

    // The update writes its audit row as A once the removal already waits: a key-share on A's row, which
    // the removal must not hold at that point.
    const outcome = await whileHeld(
      updateInFlight(event.id),
      () => removeAsAdmin(a.id),
      holder => holder.query(
        `INSERT INTO audit_logs (id, "actorId", action, "targetType", result) VALUES (gen_random_uuid()::text, $1, 'CALENDAR_EVENT_UPDATE', 'CalendarEvent', 'SUCCESS')`,
        [a.id]
      )
    );

    expect(outcome).toMatchObject({ status: 'fulfilled' });
    expect(await prisma.user.count({ where: { id: a.id } })).toBe(0);
  });
});

describe('an event update during a removal', () => {
  it('waits for the removal, then applies', async () => {
    const { user: b } = await createTestUser('editor');
    const fn = await createTestFunction(prisma, true, 'urv');
    const event = await createTestEvent(prisma, place, [fn.id], { startAt: START, sharedWith: [b.id] });
    const caller = await createCallerAs('admin');

    const outcome = await whileHeld(
      holdCalendarVisibilityLock('exclusive'),
      () => shareEvent(caller, prisma, event.id, { revoke: [b.id] })
    );

    expect(outcome).toMatchObject({ status: 'fulfilled' });
    expect(await shares(event.id)).toEqual([]);
  });
});
