/**
 * Google sync that converges (#110 K1a2a, ADR-054), against the in-memory Google of
 * `fakeGoogle.ts`. A change asks for a pass over its calendar (`requestGoogleSync`), coalesced while
 * one runs; the sweep (`syncAllCalendars`) passes over every calendar, so whatever a change's own
 * sync missed reaches Google. A pass decides before calling Google, skips a refused event, stops on
 * an outage, and tries last what failed last. Deletions a pass decides go through one choke point
 * that re-reads maintenance past its cache; a restore and a sync exclude each other.
 */

import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { calendarToken, GOOGLE_EVENT_ID_GENERATIONS, googleEventIdFor, setGoogleFetchImplementation } from '@luke/calendar';
import type { PrismaClient } from '@luke/db';

import { claimRestore, RESTORE_RUNNING } from '../src/lib/backup/exclusion';
import { saveConfig, saveConfigs } from '../src/lib/configManager';
import { DEFAULT_STATE, isMaintenanceActive, MAINTENANCE_STATE_KEY, writeMaintenanceState } from '../src/lib/maintenanceMode';
import { appRouter } from '../src/routers/index';
import {
  ensureGoogleOwnerTag,
  GOOGLE_SYNC_MAINTENANCE,
  requestGoogleSync,
  syncAllCalendars,
  collectGoogleCalendars,
  syncCalendarNow,
  sweepGoogle,
} from '../src/services/googleCalendarSync.service';

import { createCallerAs, createTestContext, createTestUser, grantEditor, setupTestDb } from './helpers';
import { createCalendarFixture, createTestEvent, grantBrandAccess, type CalendarFixture } from './helpers/calendarFixture';
import { createFakeGoogle, testServiceAccountKey, type FakeGoogle } from './helpers/fakeGoogle';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

let prisma: PrismaClient;
let google: FakeGoogle;
let place: CalendarFixture;
let fnId: string;

beforeEach(async () => {
  vi.clearAllMocks();
  prisma = await setupTestDb();
  google = createFakeGoogle();
  setGoogleFetchImplementation(google.fetch);
  await saveConfigs(prisma, [
    { key: 'integrations.google.authMode', value: 'service_account' },
    { key: 'integrations.google.domain', value: 'example.com' },
    { key: 'integrations.google.calendarSync.enabled', value: 'true' },
    { key: 'integrations.google.serviceEmail', value: google.identity },
    { key: 'integrations.google.serviceKey', value: testServiceAccountKey(), encrypt: true },
  ]);
  await writeMaintenanceState(prisma, DEFAULT_STATE);
  place = await createCalendarFixture(prisma, { prefix: 'GS' });
  const { user } = await createTestUser('viewer');
  ({ functionId: fnId } = await grantBrandAccess(prisma, { brandIds: [place.brandId], userIds: [user.id as string], label: 'GS' }));
  await ensureGoogleOwnerTag(prisma, logger);
});

afterEach(() => setGoogleFetchImplementation(undefined));

let day = 0;
/** A published event visible to the test function, each one a day later than the previous. */
const newEvent = (functionIds = [fnId]) =>
  createTestEvent(prisma, place, functionIds, { startAt: new Date(Date.UTC(2099, 2, 1 + day++, 9)) });

/** A change's own sync, awaited. */
const kick = (eventIds: string[] | 'all') => requestGoogleSync(prisma, logger, place.calendarId, eventIds);

/** `count` more functions reading the brand, with no Google calendar yet. */
async function moreFunctions(count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 1; i <= count; i++) {
    const { user } = await createTestUser('viewer');
    ids.push((await grantBrandAccess(prisma, { brandIds: [place.brandId], userIds: [user.id as string], label: `GS${i}` })).functionId);
  }
  return ids;
}

const idOf = async (eventId: string, functionId = fnId, generation = 0) =>
  googleEventIdFor(await ensureGoogleOwnerTag(prisma, logger), eventId, functionId, generation);

/** Live (not cancelled) events on the fake Google, by id, across calendars. */
const liveIds = () =>
  [...google.calendars.values()].flatMap(c => [...c.events.values()].filter(e => e.body.status !== 'cancelled').map(e => e.id));

const eventInserts = () => google.apiRequests('POST', /\/events$/).length;

/** Runs `before` once, right before the first Google request matching `method` and `path`. */
function beforeFirst(method: string, path: RegExp, before: () => Promise<void> | void) {
  let done = false;
  setGoogleFetchImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!done && (init?.method ?? 'GET') === method && path.test(url.pathname)) {
      done = true;
      await before();
    }
    return google.fetch(input, init);
  });
}

describe('a change reaches Google', () => {
  it('a planning-group rename rewrites its events\' titles', async () => {
    const event = await newEvent();
    await kick([event.id]);
    const admin = await createCallerAs('admin');

    await admin.planningGroup.rename({ id: place.planningGroupId, name: 'Zeta Omega' });
    await kick([]);

    const [copy] = [...google.calendars.values()].flatMap(c => [...c.events.values()]);
    expect(String(copy.body.summary)).toMatch(/^\[ZO\] /);
  });

  it('the sweep publishes events no change\'s own sync reached (a template, a clone, a crash)', async () => {
    const a = await newEvent();
    const b = await newEvent();

    await syncAllCalendars(prisma, logger);

    expect(liveIds().sort()).toEqual([await idOf(a.id), await idOf(b.id)].sort());
  });

  it('a change arriving while a pass runs gets one more pass', async () => {
    const a = await newEvent();
    const b = await newEvent();
    // The pass over `a` holds its calendar long enough for `b`'s change to meet it.
    beforeFirst('POST', /\/events$/, async () => {
      void kick([b.id]);
      await new Promise(resolve => setTimeout(resolve, 300));
    });

    await kick([a.id]);

    expect(liveIds().sort()).toEqual([await idOf(a.id), await idOf(b.id)].sort());
  });

  it('a change met by the sweep is not held to the sweep\'s calendar budget', async () => {
    // Six functions, one event each: the sweep creates five calendars and leaves the sixth.
    const functionIds = [fnId, ...(await moreFunctions(5))];
    for (const functionId of functionIds) await newEvent([functionId]);
    let change = '';
    beforeFirst('POST', /\/events$/, async () => {
      change = (await newEvent([functionIds[5]])).id;
      void kick([change]);
    });

    await syncAllCalendars(prisma, logger);

    expect(liveIds()).toContain(await idOf(change, functionIds[5]));
  });

  it('an event that needs more calendars than one sweep creates is published by a later one (#112)', async () => {
    const functionIds = [fnId, ...(await moreFunctions(6))];
    const event = await newEvent(functionIds);

    await syncAllCalendars(prisma, logger);
    expect(google.calendars.size).toBe(5);
    expect(liveIds()).toEqual([]);

    await syncAllCalendars(prisma, logger);
    expect(google.calendars.size).toBe(7);
    expect(liveIds().sort()).toEqual((await Promise.all(functionIds.map(id => idOf(event.id, id)))).sort());
  });

  it('a refused calendar costs the sweep that one only: the others are created', async () => {
    const event = await newEvent([fnId, ...(await moreFunctions(6))]);
    google.fail('POST', /\/calendars$/, { status: 400, reason: 'invalid' });

    await syncAllCalendars(prisma, logger);
    expect(google.calendars.size).toBe(4);

    await syncAllCalendars(prisma, logger);
    expect(google.calendars.size).toBe(7);
    expect(liveIds()).toHaveLength(7);
    expect(liveIds()).toContain(await idOf(event.id));
  });

  it('a cancelled event asks for no calendar for the functions that never had it', async () => {
    const event = await newEvent();
    await kick([event.id]);
    await prisma.calendarEvent.update({ where: { id: event.id }, data: { cancelledAt: new Date() } });
    await prisma.calendarEventVisibility.createMany({
      data: (await moreFunctions(6)).map(functionId => ({ eventId: event.id, functionId })),
    });

    await syncAllCalendars(prisma, logger);

    expect(google.calendars.size).toBe(1);
    expect(liveIds()).toEqual([]);
  });
});

describe('a pass that meets failures', () => {
  it('skips an event Google refuses and writes the rest, recording the failure', async () => {
    const a = await newEvent();
    const b = await newEvent();
    google.fail('POST', /\/events$/, { status: 400, reason: 'invalid' });

    expect(await syncCalendarNow(prisma, logger, place.calendarId)).toEqual({ status: 'done', synced: 1, errors: 1, held: 0 });

    expect(liveIds()).toEqual([await idOf(b.id)]);
    expect(await prisma.integrationStatus.findUnique({ where: { integration: 'google-calendar:events' } }))
      .toMatchObject({ lastErrorAt: expect.any(Date) });
    await syncAllCalendars(prisma, logger);
    expect(liveIds().sort()).toEqual([await idOf(a.id), await idOf(b.id)].sort());
  });

  it('stops at an outage, and tries the failed event last in the next pass', async () => {
    const a = await newEvent();
    const b = await newEvent();
    google.fail('POST', /\/events$/, { status: 503, times: 3 });

    expect(await syncCalendarNow(prisma, logger, place.calendarId)).toEqual({ status: 'done', synced: 0, errors: 1, held: 0 });
    // `a`'s three attempts, and nothing for `b`: Google is down.
    expect(eventInserts()).toBe(3);

    await syncCalendarNow(prisma, logger, place.calendarId);
    const calendar = [...google.calendars.values()][0];
    expect([...calendar.events.keys()]).toEqual([await idOf(b.id), await idOf(a.id)]);
  });

  it('skips an event out of id generations, and still deletes what no calendar should show', async () => {
    const hidden = await newEvent();
    await kick([hidden.id]);
    await prisma.calendarEvent.update({ where: { id: hidden.id }, data: { publishExternally: false } });
    const stuck = await newEvent();
    const calendar = [...google.calendars.values()][0];
    for (let n = 0; n < GOOGLE_EVENT_ID_GENERATIONS; n++) google.purgeEvent(calendar.id, await idOf(stuck.id, fnId, n));
    const fresh = await newEvent();

    expect(await syncCalendarNow(prisma, logger, place.calendarId)).toEqual({ status: 'done', synced: 1, errors: 1, held: 0 });

    expect(liveIds()).toEqual([await idOf(fresh.id)]);
  });
});

describe('deletions a pass decides', () => {
  async function publishedThenHidden() {
    const event = await newEvent();
    await kick([event.id]);
    await prisma.calendarEvent.update({ where: { id: event.id }, data: { publishExternally: false } });
    return event;
  }

  it('delete the copy of an unpublished event, its mapping, and audit it as the system', async () => {
    const event = await publishedThenHidden();

    await kick([event.id]);

    expect(liveIds()).toEqual([]);
    expect(await prisma.googleEventMapping.count()).toBe(0);
    const rows = await prisma.auditLog.findMany({ where: { action: 'GOOGLE_EVENTS_AUTO_DELETE' } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorId: null, targetId: place.calendarId, metadata: expect.objectContaining({ count: 1 }) });
  });

  it('keep the mapping of a copy Google does not confirm deleted', async () => {
    const event = await publishedThenHidden();
    google.fail('DELETE', /\/events\//, { status: 403, reason: 'forbidden' });

    await kick([event.id]);

    expect(await prisma.googleEventMapping.count()).toBe(1);
  });

  it('wait while maintenance became active after the pass began, past the 5-second cache', async () => {
    const hidden = await publishedThenHidden();
    const fresh = await newEvent();
    // Fills this process's cache with INACTIVE; the state then changes the way another instance
    // changes it, in the database only: a deletion reading through the cache would go ahead.
    expect(await isMaintenanceActive(prisma)).toBe(false);
    beforeFirst('POST', /\/events$/, async () => {
      const active = { ...DEFAULT_STATE, status: 'ACTIVE' as const, activatedAt: new Date().toISOString() };
      await saveConfig(prisma, MAINTENANCE_STATE_KEY, JSON.stringify(active), false);
    });

    await kick([hidden.id, fresh.id]);

    expect(liveIds()).toContain(await idOf(hidden.id));
    expect(await prisma.googleEventMapping.count({ where: { eventId: hidden.id } })).toBe(1);
  });

  it('wait when the maintenance state cannot be read', async () => {
    const hidden = await publishedThenHidden();
    const fresh = await newEvent();
    beforeFirst('POST', /\/events$/, () => {
      vi.spyOn(prisma.appConfig, 'findUnique').mockRejectedValue(new Error('database unreachable'));
    });

    await kick([hidden.id, fresh.id]);
    vi.restoreAllMocks();

    expect(liveIds()).toContain(await idOf(hidden.id));
  });
});

describe('maintenance and restores', () => {
  it('a change under maintenance waits for a later sweep', async () => {
    const event = await newEvent();
    await writeMaintenanceState(prisma, { ...DEFAULT_STATE, status: 'ACTIVE', activatedAt: new Date().toISOString() });

    await kick([event.id]);
    expect(google.apiRequests()).toHaveLength(0);

    await writeMaintenanceState(prisma, DEFAULT_STATE);
    await syncAllCalendars(prisma, logger);
    expect(liveIds()).toEqual([await idOf(event.id)]);
  });

  it('a restore asked while a pass runs waits for it, and the pass completes (#311)', async () => {
    const event = await newEvent();
    let restoring: Promise<() => void> | undefined;
    beforeFirst('POST', /\/events$/, () => {
      restoring = claimRestore();
    });

    await kick([event.id]);

    expect(liveIds()).toEqual([await idOf(event.id)]);
    (await restoring!)();
  });

  it('a running restore refuses Sincronizza and leaves a change to the sweep', async () => {
    const event = await newEvent();
    const release = await claimRestore();
    try {
      await expect(syncCalendarNow(prisma, logger, place.calendarId)).rejects.toMatchObject({ code: 'CONFLICT', message: RESTORE_RUNNING });
      await kick([event.id]);
      expect(google.apiRequests()).toHaveLength(0);
    } finally {
      release();
    }
  });
});

describe('Sincronizza (triggerSync)', () => {
  it('audits a pass with failed events as a failure', async () => {
    await newEvent();
    google.fail('POST', /\/events$/, { status: 400, reason: 'invalid' });
    const admin = await createCallerAs('admin');

    expect(await admin.seasonCalendar.triggerSync({ calendarId: place.calendarId })).toEqual({ status: 'done', synced: 0, errors: 1, held: 0 });

    const row = await prisma.auditLog.findFirst({ where: { action: 'SEASON_CALENDAR_SYNC_TRIGGERED' } });
    expect(row).toMatchObject({ result: 'FAILURE', metadata: expect.objectContaining({ errors: 1 }) });
  });

  it('answers queued while another instance runs the calendar', async () => {
    await prisma.schedulerLock.create({
      data: { name: `google-sync:${place.calendarId}`, heldBy: 'another-instance', expiresAt: new Date(Date.now() + 60_000) },
    });
    const admin = await createCallerAs('admin');

    expect(await admin.seasonCalendar.triggerSync({ calendarId: place.calendarId })).toEqual({ status: 'queued' });
  });

  it('is refused under maintenance, saying why', async () => {
    await writeMaintenanceState(prisma, { ...DEFAULT_STATE, status: 'ACTIVE', activatedAt: new Date().toISOString() });
    const admin = await createCallerAs('admin');

    await expect(admin.seasonCalendar.triggerSync({ calendarId: place.calendarId }))
      .rejects.toMatchObject({ code: 'CONFLICT', message: GOOGLE_SYNC_MAINTENANCE });
  });
});

describe('the deletion brake (ADR-054, #110)', () => {
  const HELD_TITLE = 'Google Calendar: eliminazioni in attesa di conferma';

  /** `hide + keep` events published, then `hide` of them unpublished: the next pass plans `hide` deletions. */
  async function published(hide: number, keep = 0) {
    const events = [];
    for (let i = 0; i < hide + keep; i++) events.push(await newEvent());
    await kick('all');
    const hidden = events.slice(0, hide).map(e => e.id);
    await prisma.calendarEvent.updateMany({ where: { id: { in: hidden } }, data: { publishExternally: false } });
    return hidden;
  }

  async function adminCaller() {
    const { user, session } = await createTestUser('admin');
    return { admin: appRouter.createCaller(createTestContext(session)), adminId: user.id as string };
  }

  it('holds more than 10 deletions: none deleted, the set listed, the admins told once', async () => {
    const { admin } = await adminCaller();
    await published(11);

    await kick('all');
    await kick('all');

    expect(liveIds()).toHaveLength(11);
    expect(await prisma.googleEventMapping.count()).toBe(11);
    expect(await admin.integrations.google.getHeldDeletions()).toEqual([
      { unit: place.calendarId, label: expect.any(String), count: 11, digest: expect.stringMatching(/^[0-9a-f]{64}$/), heldAt: expect.any(Date) },
    ]);
    expect(await prisma.notification.count({ where: { title: HELD_TITLE } })).toBe(1);
  });

  it('holds 3 deletions out of 10 copies', async () => {
    await published(3, 7);

    await kick('all');

    expect(liveIds()).toHaveLength(10);
  });

  it('deletes 3 out of 20 copies, the share counted over the calendar, not the pass', async () => {
    const hidden = await published(3, 17);

    await kick(hidden);

    expect(liveIds()).toHaveLength(17);
    expect(await prisma.auditLog.count({ where: { action: 'GOOGLE_EVENTS_AUTO_DELETE' } })).toBe(1);
  });

  it('refuses a confirmation of another set, which stays held', async () => {
    const { admin } = await adminCaller();
    await published(11);
    await kick('all');

    await expect(admin.integrations.google.confirmCleanup({ units: [{ unit: place.calendarId, digest: 'f'.repeat(64) }] }))
      .rejects.toMatchObject({ code: 'CONFLICT' });

    await kick('all');
    expect(liveIds()).toHaveLength(11);
    expect(await prisma.auditLog.count({ where: { action: 'GOOGLE_CLEANUP_CONFIRMED' } })).toBe(0);
  });

  it('deletes exactly the confirmed set, once, audited with the administrator', async () => {
    const { admin, adminId } = await adminCaller();
    const hidden = await published(11);
    await kick('all');
    const [held] = await admin.integrations.google.getHeldDeletions();

    expect(await admin.integrations.google.confirmCleanup({ units: [{ unit: held.unit, digest: held.digest }] }))
      .toEqual({ confirmed: 1 });
    expect(await admin.integrations.google.getHeldDeletions()).toEqual([]);
    await kick([]);

    expect(liveIds()).toEqual([]);
    expect(await admin.integrations.google.getHeldDeletions()).toEqual([]);
    expect(await prisma.auditLog.findFirst({ where: { action: 'GOOGLE_CLEANUP_CONFIRMED' } }))
      .toMatchObject({ actorId: adminId, targetId: place.calendarId, metadata: expect.objectContaining({ count: 11 }) });
    expect(await prisma.auditLog.findFirst({ where: { action: 'GOOGLE_EVENTS_AUTO_DELETE' } }))
      .toMatchObject({ actorId: null, metadata: expect.objectContaining({ count: 11 }) });

    // The same copies planned again: the spent confirmation does not release them.
    await prisma.calendarEvent.updateMany({ where: { id: { in: hidden } }, data: { publishExternally: true } });
    await kick('all');
    await prisma.calendarEvent.updateMany({ where: { id: { in: hidden } }, data: { publishExternally: false } });
    await kick('all');
    expect(liveIds()).toHaveLength(11);
  });

  it('holds again a set that changed after its confirmation', async () => {
    const { admin } = await adminCaller();
    const hidden = await published(11, 1);
    await kick('all');
    const [held] = await admin.integrations.google.getHeldDeletions();
    // Another instance runs the calendar: the confirmation's own pass waits for the next one.
    await prisma.schedulerLock.create({
      data: { name: `google-sync:${place.calendarId}`, heldBy: 'another-instance', expiresAt: new Date(Date.now() + 60_000) },
    });
    await admin.integrations.google.confirmCleanup({ units: [{ unit: held.unit, digest: held.digest }] });
    await kick([]);
    // Confirmed, not yet deleted: the set has left the list already.
    expect(await admin.integrations.google.getHeldDeletions()).toEqual([]);
    await prisma.calendarEvent.updateMany({ where: { calendarId: place.calendarId }, data: { publishExternally: false } });
    await prisma.schedulerLock.deleteMany();

    await kick('all');

    expect(liveIds()).toHaveLength(12);
    expect(await admin.integrations.google.getHeldDeletions()).toEqual([expect.objectContaining({ count: 12 })]);

    // Back to the very set once confirmed: that confirmation was spent, it releases nothing.
    await prisma.calendarEvent.updateMany({ where: { id: { notIn: hidden } }, data: { publishExternally: true } });
    await kick('all');
    expect(liveIds()).toHaveLength(12);
  });

  it('drops a held set once a full pass has nothing left to delete', async () => {
    const { admin } = await adminCaller();
    const hidden = await published(11);
    await kick('all');

    await prisma.calendarEvent.updateMany({ where: { id: { in: hidden } }, data: { publishExternally: true } });
    await kick('all');

    expect(await admin.integrations.google.getHeldDeletions()).toEqual([]);
  });

  it('drops a held set once its deletions fall under the brake, deleting them', async () => {
    const { admin } = await adminCaller();
    const hidden = await published(11, 20);
    await kick('all');

    await prisma.calendarEvent.updateMany({ where: { id: { in: hidden.slice(2) } }, data: { publishExternally: true } });
    await kick('all');

    expect(liveIds()).toHaveLength(29);
    expect(await admin.integrations.google.getHeldDeletions()).toEqual([]);
  });

  it('refuses a confirmation that names a calendar twice, and one whose audit row cannot be written', async () => {
    const { admin } = await adminCaller();
    await published(11);
    await kick('all');
    const [held] = await admin.integrations.google.getHeldDeletions();
    const unit = { unit: held.unit, digest: held.digest };

    await expect(admin.integrations.google.confirmCleanup({ units: [unit, unit] })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    vi.spyOn(prisma.auditLog, 'create').mockRejectedValueOnce(new Error('database unreachable'));
    await expect(admin.integrations.google.confirmCleanup({ units: [unit] })).rejects.toThrow();
    vi.restoreAllMocks();

    await kick('all');
    expect(liveIds()).toHaveLength(11);
    expect(await admin.integrations.google.getHeldDeletions()).toEqual([expect.objectContaining({ digest: held.digest })]);
  });

  it('lets only an administrator confirm', async () => {
    grantEditor('config:update');
    const editor = await createCallerAs('editor');
    const viewer = await createCallerAs('viewer');
    const unit = { unit: place.calendarId, digest: 'f'.repeat(64) };

    await expect(editor.integrations.google.confirmCleanup({ units: [unit] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(viewer.integrations.google.confirmCleanup({ units: [unit] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('tells Sincronizza how many deletions wait', async () => {
    const { admin } = await adminCaller();
    await published(11);

    expect(await admin.seasonCalendar.triggerSync({ calendarId: place.calendarId }))
      .toEqual({ status: 'done', synced: 0, errors: 0, held: 11 });
  });
});

describe('the event audit (K1a3a)', () => {
  /** The Google calendar of the test function, once a pass bound it. */
  const boundCalendar = () => [...google.calendars.values()][0];

  /** A copy on Google that no pass wrote: `labels` are its private extended properties, if any. */
  function putCopy(id: string, labels?: Record<string, string>) {
    boundCalendar().events.set(id, {
      id, etag: `"put-${id.slice(0, 8)}"`,
      body: { id, status: 'confirmed', summary: 'Copy', extendedProperties: labels ? { private: labels } : undefined },
    });
  }

  /** An event published and synced, then deleted from Luke without its copy (a crash, a failed cleanup). */
  async function orphanCopy() {
    const event = await newEvent();
    await kick([event.id]);
    await prisma.calendarEvent.delete({ where: { id: event.id } });
    return idOf(event.id);
  }

  const listings = () => google.apiRequests('GET', /\/events$/).length;

  it('removes a copy whose cleanup failed, audited as the audit\'s (G5)', async () => {
    await orphanCopy();

    await syncCalendarNow(prisma, logger, place.calendarId);

    expect(liveIds()).toEqual([]);
    expect(await prisma.auditLog.findFirst({ where: { action: 'GOOGLE_EVENTS_AUTO_DELETE' } }))
      .toMatchObject({ actorId: null, metadata: expect.objectContaining({ count: 1, reason: 'audit' }) });
  });

  it('keeps a copy edited on Google after the listing (G7, If-Match)', async () => {
    const copy = await orphanCopy();
    beforeFirst('DELETE', /\/events\//, () => {
      const event = boundCalendar().events.get(copy);
      if (event) event.etag = '"edited"';
    });

    await syncCalendarNow(prisma, logger, place.calendarId);

    expect(liveIds()).toEqual([copy]);
  });

  it('writes again a copy deleted by hand, its hash unchanged (G7)', async () => {
    const event = await newEvent();
    await kick([event.id]);
    const copy = await idOf(event.id);
    const stored = boundCalendar().events.get(copy);
    if (stored) stored.body = { ...stored.body, status: 'cancelled' };

    await syncCalendarNow(prisma, logger, place.calendarId);

    expect(liveIds()).toEqual([copy]);
  });

  it('keeps an event created between the listing and the database read (G7)', async () => {
    const tag = await ensureGoogleOwnerTag(prisma, logger);
    await kick([(await newEvent()).id]);
    let late = '';
    beforeFirst('GET', /\/events$/, async () => {
      const event = await newEvent();
      late = await idOf(event.id);
      putCopy(late, { lukeOwner: tag, lukeEvent: event.id, lukeFunction: fnId, lukeHash: 'h' });
    });

    await syncCalendarNow(prisma, logger, place.calendarId);

    expect(liveIds()).toContain(late);
  });

  it('leaves an unmapped copy of a published event for the pass to adopt, even when its write is refused', async () => {
    const tag = await ensureGoogleOwnerTag(prisma, logger);
    await kick([(await newEvent()).id]);
    const event = await newEvent();
    const copy = await idOf(event.id);
    putCopy(copy, { lukeOwner: tag, lukeEvent: event.id, lukeFunction: fnId, lukeHash: 'h' });
    google.fail('POST', /\/events$/, { status: 400, reason: 'invalid' });

    await syncCalendarNow(prisma, logger, place.calendarId);

    expect(liveIds()).toContain(copy);
  });

  it('removes a live unmapped copy of a cancelled event', async () => {
    const tag = await ensureGoogleOwnerTag(prisma, logger);
    await kick([(await newEvent()).id]);
    const event = await newEvent();
    const copy = await idOf(event.id);
    putCopy(copy, { lukeOwner: tag, lukeEvent: event.id, lukeFunction: fnId, lukeHash: 'h' });
    await prisma.calendarEvent.update({ where: { id: event.id }, data: { cancelledAt: new Date() } });

    await syncCalendarNow(prisma, logger, place.calendarId);

    expect(liveIds()).not.toContain(copy);
  });

  it('audits again at the next pass when an outage ended the audited one', async () => {
    const event = await newEvent();
    await kick([event.id]);
    await prisma.calendarEvent.delete({ where: { id: event.id } });
    const fresh = await newEvent();
    google.fail('POST', /\/events$/, { status: 503, times: 3 });

    await syncAllCalendars(prisma, logger);
    expect(liveIds()).toHaveLength(1);
    await syncAllCalendars(prisma, logger);

    expect(liveIds()).toEqual([await idOf(fresh.id)]);
  });

  it('leaves one copy of a pair when a freed id and a later generation are both live (G13)', async () => {
    const event = await newEvent();
    await kick([event.id]);
    const [first, third] = [await idOf(event.id, fnId, 0), await idOf(event.id, fnId, 2)];
    const original = boundCalendar().events.get(first);
    boundCalendar().events.set(third, { id: third, etag: '"g2"', body: { ...original?.body, id: third } });
    await prisma.googleEventMapping.updateMany({ where: { eventId: event.id }, data: { googleEventId: third } });

    await syncCalendarNow(prisma, logger, place.calendarId);

    expect(liveIds()).toEqual([third]);
  });

  it('leaves another tag\'s copies, and unlabelled copies Luke never mapped (G9)', async () => {
    await kick([(await newEvent()).id]);
    putCopy('a'.repeat(64), { lukeOwner: '00000000-0000-4000-8000-000000000000', lukeEvent: 'e', lukeFunction: fnId, lukeHash: 'h' });
    putCopy('b'.repeat(64));

    await syncCalendarNow(prisma, logger, place.calendarId);

    expect(liveIds()).toEqual(expect.arrayContaining(['a'.repeat(64), 'b'.repeat(64)]));
    expect(liveIds()).toHaveLength(3);
  });

  it('writes back the labels of a mapped copy that lost them (made before K1a)', async () => {
    const event = await newEvent();
    await kick([event.id]);
    const copy = await idOf(event.id);
    const stored = boundCalendar().events.get(copy);
    if (stored) stored.body = { ...stored.body, extendedProperties: undefined };

    await syncCalendarNow(prisma, logger, place.calendarId);

    expect(boundCalendar().events.get(copy)?.body.extendedProperties)
      .toEqual({ private: expect.objectContaining({ lukeOwner: await ensureGoogleOwnerTag(prisma, logger), lukeEvent: event.id }) });
  });

  it('holds audit deletions over the brake', async () => {
    for (let i = 0; i < 11; i++) await orphanCopy();

    expect(await syncCalendarNow(prisma, logger, place.calendarId)).toMatchObject({ held: 11 });

    expect(liveIds()).toHaveLength(11);
    // The sweep's next full pass keeps the held set instead of dropping it.
    await syncAllCalendars(prisma, logger);
    const admin = await createCallerAs('admin');
    expect(await admin.integrations.google.getHeldDeletions()).toEqual([expect.objectContaining({ count: 11 })]);
  });

  it('runs in the sweep once an hour per calendar, and on every Sincronizza', async () => {
    await kick([(await newEvent()).id]);

    await syncAllCalendars(prisma, logger);
    await syncAllCalendars(prisma, logger);
    expect(listings()).toBe(1);

    await syncCalendarNow(prisma, logger, place.calendarId);
    expect(listings()).toBe(2);

    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 61 * 60 * 1000);
    try {
      await syncAllCalendars(prisma, logger);
    } finally {
      vi.restoreAllMocks();
    }
    expect(listings()).toBe(3);
  });
});

describe('convergence', () => {
  /** Deterministic pseudo-random numbers in [0, 1) (mulberry32). */
  function random(seed: number) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it('changes, lost answers, overlapping syncs and calendar leftovers end, after two sweeps, in exactly the desired copies and calendars', async () => {
    const next = random(110);
    const pick = <T,>(items: T[]) => items[Math.floor(next() * items.length)];
    const { user: other } = await createTestUser('viewer');
    const { functionId: otherFn } = await grantBrandAccess(prisma, { brandIds: [place.brandId], userIds: [other.id as string], label: 'GS2' });
    const events: string[] = [];
    const syncs: Promise<void>[] = [];
    // Leftovers of crashes: a calendar made for a pair but never bound, one whose season calendar was purged.
    const ownerTag = await ensureGoogleOwnerTag(prisma, logger);
    google.addCalendar({ description: calendarToken({ ownerTag, seasonCalendarId: place.calendarId, functionId: otherFn }) });
    google.addCalendar({ description: calendarToken({ ownerTag, seasonCalendarId: randomUUID(), functionId: fnId }) });

    for (let step = 0; step < 40; step++) {
      const roll = next();
      if (roll < 0.3 || events.length === 0) {
        events.push((await newEvent(next() < 0.5 ? [fnId] : [fnId, otherFn])).id);
      } else if (roll < 0.5) {
        await prisma.calendarEvent.update({ where: { id: pick(events) }, data: { title: `Edit ${step}` } });
      } else if (roll < 0.6) {
        await prisma.calendarEvent.update({ where: { id: pick(events) }, data: { publishExternally: next() < 0.5 } });
      } else if (roll < 0.7) {
        const id = pick(events);
        await prisma.calendarEventVisibility.deleteMany({ where: { eventId: id } });
        await prisma.calendarEventVisibility.create({ data: { eventId: id, functionId: pick([fnId, otherFn]) } });
      } else if (roll < 0.8) {
        google.loseAnswer('POST', /\/events$/);
      }
      if (next() < 0.6) syncs.push(kick([pick(events)]));
    }
    await Promise.all(syncs);
    await sweepGoogle(prisma, logger);
    await sweepGoogle(prisma, logger);

    const rows = await prisma.calendarEvent.findMany({ include: { visibilities: true } });
    const desired = (await Promise.all(rows.filter(e => e.publishExternally).flatMap(e =>
      e.visibilities.map(v => idOf(e.id, v.functionId))
    ))).sort();
    expect(liveIds().sort()).toEqual(desired);
    expect(await prisma.googleEventMapping.count()).toBe(desired.length);
    const bound = (await prisma.googleCalendarBinding.findMany()).map(b => b.googleCalendarId).sort();
    expect([...google.calendars.keys()].sort()).toEqual(bound);
  });
});

describe('a calendar that answers 404 (ADR-055)', () => {
  it('is found by the pass itself, left alone with its mappings, while the event\'s other function is written; back when it answers', async () => {
    const { user: other } = await createTestUser('viewer');
    const { functionId: otherFn } = await grantBrandAccess(prisma, { brandIds: [place.brandId], userIds: [other.id as string], label: 'GS3' });
    const event = await newEvent([fnId, otherFn]);
    await kick([event.id]);
    const calendarOf = async (functionId: string) =>
      google.calendars.get((await prisma.googleCalendarBinding.findFirstOrThrow({ where: { companyFunctionId: functionId } })).googleCalendarId)!;
    const gone = await calendarOf(fnId);
    const sound = await calendarOf(otherFn);
    gone.inaccessible = true;
    const before = google.requests.filter(r => r.path.includes(encodeURIComponent(gone.id))).length;
    const toGone = () => google.requests.filter(r => r.path.includes(encodeURIComponent(gone.id))).length - before;
    const title = async (cal: typeof gone) => String([...cal.events.values()][0].body.summary);

    await prisma.calendarEvent.update({ where: { id: event.id }, data: { title: 'Renamed once' } });
    await kick([event.id]);
    await kick([event.id]);

    expect(await title(sound)).toContain('Renamed once');
    // One failed write and one reachability check, then nothing more for that calendar.
    expect(toGone()).toBe(2);
    expect(await prisma.googleEventMapping.count({ where: { googleCalendarId: gone.id } })).toBe(1);
    expect(await prisma.integrationStatus.findUnique({ where: { integration: 'google-calendar:events' } }))
      .toMatchObject({ lastError: expect.stringMatching(/^Calendario Google non raggiungibile: .+ · /) });

    await syncCalendarNow(prisma, logger, place.calendarId);
    expect(toGone()).toBe(2);

    gone.inaccessible = false;
    await collectGoogleCalendars(prisma, logger);
    await kick([event.id]);
    expect(await title(gone)).toContain('Renamed once');
  });
});
