/**
 * Google writes idempotent and owned (#110 K1a1b, ADR-054), against the in-memory Google of
 * `fakeGoogle.ts`: the real googleapis client runs, only the network is replaced.
 *
 * Every event Luke writes has an id derived from the owner tag, the event, the function and a
 * generation, so a write whose answer was lost, or two syncs racing, end in one Google event. A
 * calendar carries a token `luke:<tag>:<seasonCalendarId>:<functionId>` and is adopted only when
 * Google reports Luke's identity as its data owner; the binding is inserted if absent, so two
 * provisioners end with one binding and one calendar.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  calendarToken,
  googleEventIdFor,
  GOOGLE_EVENT_ID_GENERATIONS,
  GoogleEventIdsExhaustedError,
  setGoogleFetchImplementation,
  syncMilestone,
} from '@luke/calendar';
import { planningGroupName } from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { getConfig, saveConfigs } from '../src/lib/configManager';
import {
  buildSyncContext,
  ensureGoogleOwnerTag,
  getConfiguredGoogleClient,
} from '../src/services/googleCalendarSync.service';

import { createCallerAs, createTestUser, setupTestDb } from './helpers';
import { createCalendarFixture, createTestEvent, grantBrandAccess, type CalendarFixture } from './helpers/calendarFixture';
import { createFakeGoogle, testServiceAccountKey, type FakeCalendar, type FakeGoogle } from './helpers/fakeGoogle';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

const OWNER_TAG_KEY = 'integrations.google.ownerTag';

/**
 * One write of an event through the engine, with no lock and no queue: what two instances, or a
 * runner whose lease lapsed mid-write, do. The writes alone must hold the guarantees below.
 */
async function syncOne(eventId: string): Promise<void> {
  const m = await prisma.calendarEvent.findUniqueOrThrow({
    where: { id: eventId },
    include: { visibilities: { select: { functionId: true } }, planningGroup: { select: { name: true } } },
  });
  await getConfiguredGoogleClient(prisma);
  const ctx = await buildSyncContext(m.calendarId, prisma, logger);
  await syncMilestone({
    id: m.id, title: m.title, description: m.description, startAt: m.startAt, endAt: m.endAt, allDay: m.allDay,
    cancelled: !!m.cancelledAt, publishExternally: m.publishExternally,
    visibilityFunctionIds: m.visibilities.map(v => v.functionId), planningGroupName: planningGroupName(m.planningGroup),
  }, ctx);
}

let prisma: PrismaClient;
let google: FakeGoogle;
let place: CalendarFixture;
let fnId: string;
let reader: { id: string; email: string };

beforeEach(async () => {
  vi.clearAllMocks();
  prisma = await setupTestDb();
  google = createFakeGoogle({ latencyMs: 5 });
  setGoogleFetchImplementation(google.fetch);
  await saveConfigs(prisma, [
    { key: 'integrations.google.authMode', value: 'service_account' },
    { key: 'integrations.google.domain', value: 'example.com' },
    { key: 'integrations.google.calendarSync.enabled', value: 'true' },
    { key: 'integrations.google.serviceEmail', value: google.identity },
    { key: 'integrations.google.serviceKey', value: testServiceAccountKey(), encrypt: true },
  ]);
  place = await createCalendarFixture(prisma, { prefix: 'GW' });
  const { user } = await createTestUser('viewer');
  reader = { id: user.id as string, email: user.email as string };
  ({ functionId: fnId } = await grantBrandAccess(prisma, { brandIds: [place.brandId], userIds: [reader.id], label: 'GW' }));
});

afterEach(() => setGoogleFetchImplementation(undefined));

const newEvent = (functionIds = [fnId]) => createTestEvent(prisma, place, functionIds, { startAt: new Date('2099-03-01T09:00:00Z') });

/** The tag the sync uses (minted on first use). */
const ownerTag = () => ensureGoogleOwnerTag(prisma, logger);

/** Every live (not deleted) event in every fake calendar. */
const liveEvents = () =>
  [...google.calendars.values()].flatMap(c => [...c.events.values()].filter(e => e.body.status !== 'cancelled').map(e => ({ calendarId: c.id, id: e.id })));

const tokenFor = async (functionId = fnId) =>
  calendarToken({ ownerTag: await ownerTag(), seasonCalendarId: place.calendarId, functionId });

/** A calendar Luke's identity owns, carrying the pair's token: what a lost provisioning leaves. */
async function ownedCalendar(overrides: Partial<FakeCalendar> = {}) {
  return google.addCalendar({ summary: 'Luke', description: await tokenFor(), ...overrides });
}

async function bindingOf(functionId = fnId) {
  return prisma.googleCalendarBinding.findUnique({
    where: { seasonCalendarId_companyFunctionId: { seasonCalendarId: place.calendarId, companyFunctionId: functionId } },
  });
}

describe('owner tag', () => {
  it('is minted once by concurrent first uses, with a system audit row', async () => {
    const tags = await Promise.all([ownerTag(), ownerTag(), ownerTag()]);

    expect(new Set(tags).size).toBe(1);
    expect(await getConfig(prisma, OWNER_TAG_KEY)).toBe(tags[0]);
    const rows = await prisma.auditLog.findMany({ where: { action: 'CONFIG_UPSERT', targetId: OWNER_TAG_KEY } });
    expect(rows).toHaveLength(1);
    expect(rows[0].actorId).toBeNull();
  });

  it('tells the admins when minted while provisioned calendars exist', async () => {
    const { user: admin } = await createTestUser('admin');
    await prisma.googleCalendarBinding.create({
      data: { seasonCalendarId: place.calendarId, companyFunctionId: fnId, googleCalendarId: 'legacy@group.calendar.google.com', isProvisioned: true },
    });

    await ownerTag();

    const notices = await prisma.notification.findMany({ where: { userId: admin.id as string, title: 'Google Calendar: nuovo identificativo di istanza' } });
    expect(notices).toHaveLength(1);
  });

  it('does not tell the admins on a first mint without calendars', async () => {
    await createTestUser('admin');

    await ownerTag();

    expect(await prisma.notification.count({ where: { title: 'Google Calendar: nuovo identificativo di istanza' } })).toBe(0);
  });

  it('has one writer: the generic writes refuse it and config.delete keeps it', async () => {
    const tag = await ownerTag();
    const other = '3f2c1a4e-9b7d-4e21-8c3a-1d2e3f4a5b6c';
    const admin = await createCallerAs('admin');

    // @ts-expect-error — the owner tag is excluded from the batch key type.
    await expect(saveConfigs(prisma, [{ key: OWNER_TAG_KEY, value: other }])).rejects.toThrow('ensureGoogleOwnerTag');
    // @ts-expect-error — and from removals.
    await expect(saveConfigs(prisma, [{ key: OWNER_TAG_KEY, value: null }])).rejects.toThrow('ensureGoogleOwnerTag');
    await expect(admin.config.set({ key: OWNER_TAG_KEY, value: other })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(admin.config.update({ key: OWNER_TAG_KEY, value: other })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(admin.config.delete({ key: OWNER_TAG_KEY })).rejects.toMatchObject({ code: 'CONFLICT' });
    const imported = await admin.config.importJson({ items: [{ key: OWNER_TAG_KEY, value: other }] });
    expect(imported.errors.map(e => e.key)).toEqual([OWNER_TAG_KEY]);

    expect(await getConfig(prisma, OWNER_TAG_KEY)).toBe(tag);
  });

  it('fails on an invalid stored tag and does not replace it', async () => {
    await prisma.appConfig.create({ data: { key: OWNER_TAG_KEY, value: 'not-a-uuid' } });

    await expect(ownerTag()).rejects.toThrow('not a UUID');
    expect(await getConfig(prisma, OWNER_TAG_KEY)).toBe('not-a-uuid');
  });
});

describe('events (G1, G2, G5, G13)', () => {
  it('G1: two concurrent syncs of one event make one Google event and one calendar', async () => {
    const event = await newEvent();

    await Promise.all([syncOne(event.id), syncOne(event.id)]);

    expect(liveEvents()).toEqual([{ calendarId: (await bindingOf())!.googleCalendarId, id: googleEventIdFor(await ownerTag(), event.id, fnId, 0) }]);
    expect(google.calendars.size).toBe(1);
  });

  it('G2: an insert whose answer is lost on every attempt is updated, not duplicated, by the next sync', async () => {
    const event = await newEvent();
    google.loseAnswer('POST', /\/events$/, 3);

    await expect(syncOne(event.id)).rejects.toThrow();
    expect(await prisma.googleEventMapping.count()).toBe(0);
    await syncOne(event.id);

    const id = googleEventIdFor(await ownerTag(), event.id, fnId, 0);
    expect(liveEvents().map(e => e.id)).toEqual([id]);
    expect(await prisma.googleEventMapping.findMany({ select: { googleEventId: true } })).toEqual([{ googleEventId: id }]);
  });

  it('G2: a second function failing leaves the first written once', async () => {
    const { functionId: fnB } = await grantBrandAccess(prisma, { brandIds: [place.brandId], userIds: [reader.id], label: 'GW2' });
    const event = await newEvent([fnId, fnB]);
    const tag = await ownerTag();
    const idB = googleEventIdFor(tag, event.id, fnB, 0);

    // The first function's insert succeeds; every attempt for the second loses its answer.
    let inserts = 0;
    setGoogleFetchImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if ((init?.method ?? 'GET') === 'POST' && url.endsWith('/events') && ++inserts > 1) {
        await google.fetch(input, init);
        throw new TypeError('fetch failed');
      }
      return google.fetch(input, init);
    });
    await expect(syncOne(event.id)).rejects.toThrow();
    setGoogleFetchImplementation(google.fetch);
    await syncOne(event.id);

    expect(liveEvents().map(e => e.id).sort()).toEqual([googleEventIdFor(tag, event.id, fnId, 0), idB].sort());
    expect(await prisma.googleEventMapping.count()).toBe(2);
  });

  it('G5: a copy written for an event deleted meanwhile is deleted', async () => {
    const event = await newEvent();
    setGoogleFetchImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if ((init?.method ?? 'GET') === 'POST' && url.endsWith('/events')) {
        await prisma.calendarEvent.delete({ where: { id: event.id } });
      }
      return google.fetch(input, init);
    });

    // The sync read the event before it was deleted: it writes it, then cannot map it.
    await syncOne(event.id);

    expect(liveEvents()).toEqual([]);
    expect(await prisma.googleEventMapping.count()).toBe(0);
  });

  it('G13: an id refused but gone moves to generation 1, which is stored', async () => {
    const event = await newEvent();
    const tag = await ownerTag();
    const calendar = await ownedCalendar();
    google.purgeEvent(calendar.id, googleEventIdFor(tag, event.id, fnId, 0));

    await syncOne(event.id);

    const id1 = googleEventIdFor(tag, event.id, fnId, 1);
    expect(liveEvents()).toEqual([{ calendarId: calendar.id, id: id1 }]);
    expect((await prisma.googleEventMapping.findFirstOrThrow()).googleEventId).toBe(id1);
  });

  it('G13: a copy at generation 2 whose mapping was lost is found from 0', async () => {
    const event = await newEvent();
    const tag = await ownerTag();
    const calendar = await ownedCalendar();
    google.purgeEvent(calendar.id, googleEventIdFor(tag, event.id, fnId, 0));
    google.purgeEvent(calendar.id, googleEventIdFor(tag, event.id, fnId, 1));
    const id2 = googleEventIdFor(tag, event.id, fnId, 2);
    calendar.events.set(id2, { id: id2, etag: '"1"', body: { status: 'confirmed', summary: 'old' } });

    await syncOne(event.id);

    expect(liveEvents()).toEqual([{ calendarId: calendar.id, id: id2 }]);
    expect(calendar.events.get(id2)!.body.summary).not.toBe('old');
  });

  it('G13: past the last generation the sync fails permanently', async () => {
    const event = await newEvent();
    const tag = await ownerTag();
    const calendar = await ownedCalendar();
    for (let n = 0; n < GOOGLE_EVENT_ID_GENERATIONS; n++) google.purgeEvent(calendar.id, googleEventIdFor(tag, event.id, fnId, n));

    await expect(syncOne(event.id)).rejects.toBeInstanceOf(GoogleEventIdsExhaustedError);
    expect(liveEvents()).toEqual([]);
  });
});

describe('stale mappings (G12)', () => {
  /** An event synced into `oldCalendarId`, then its pair rebound to another calendar: same hash, stale mapping. */
  async function staleSetup(oldCalendarId: string) {
    const event = await newEvent();
    const bound = await ownedCalendar();
    const pair = { seasonCalendarId: place.calendarId, companyFunctionId: fnId };
    await prisma.googleCalendarBinding.create({ data: { ...pair, googleCalendarId: oldCalendarId, isProvisioned: true } });
    await syncOne(event.id);
    await prisma.googleCalendarBinding.update({ where: { seasonCalendarId_companyFunctionId: pair }, data: { googleCalendarId: bound.id } });
    return { event, bound };
  }

  it('moves the copy to the bound calendar even with an equal hash', async () => {
    const old = await ownedCalendar();
    const { event, bound } = await staleSetup(old.id);

    await syncOne(event.id);

    expect(liveEvents().map(e => e.calendarId)).toEqual([bound.id]);
    expect((await prisma.googleEventMapping.findFirstOrThrow()).googleCalendarId).toBe(bound.id);
  });

  it('moves it even when the old calendar is unreachable, and warns', async () => {
    const old = await ownedCalendar();
    const { event, bound } = await staleSetup(old.id);
    google.calendars.delete(old.id);

    await syncOne(event.id);

    expect(liveEvents().map(e => e.calendarId)).toEqual([bound.id]);
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ googleCalendarId: old.id }), expect.any(String));
  });
});

describe('calendars (G3, G4, G9)', () => {
  const provision = async () => (await buildSyncContext(place.calendarId, prisma, logger)).getOrCreateBinding(fnId);

  it('provisions a calendar with the token, the pair\'s readers, and binds it', async () => {
    const binding = await provision();

    const calendar = google.calendars.get(binding.googleCalendarId)!;
    expect(calendar.description).toBe(await tokenFor());
    expect([...calendar.acl.keys()]).toContain(`user:${reader.email}`);
    expect(binding).toMatchObject({ isProvisioned: true });
  });

  it('G3: two concurrent provisioners leave one binding and one calendar', async () => {
    const [a, b] = await Promise.all([provision(), provision()]);

    expect(a.googleCalendarId).toBe(b.googleCalendarId);
    expect([...google.calendars.keys()]).toEqual([a.googleCalendarId]);
  });

  it('G3: two provisioners adopting the same calendar delete nothing', async () => {
    const calendar = await ownedCalendar();

    const [a, b] = await Promise.all([provision(), provision()]);

    expect([a.googleCalendarId, b.googleCalendarId]).toEqual([calendar.id, calendar.id]);
    expect(google.apiRequests('DELETE')).toEqual([]);
  });

  it('G4: an insert whose answer was lost is adopted by the retry, not made twice', async () => {
    google.loseAnswer('POST', /\/calendars$/);

    const binding = await provision();

    expect([...google.calendars.keys()]).toEqual([binding.googleCalendarId]);
  });

  it('adopts the lowest id among Luke\'s own calendars for the pair', async () => {
    await ownedCalendar({ id: 'b@group.calendar.google.com' });
    await ownedCalendar({ id: 'a@group.calendar.google.com' });

    expect((await provision()).googleCalendarId).toBe('a@group.calendar.google.com');
  });

  it('G9: does not adopt another tag\'s, another owner\'s, or an ownerless calendar', async () => {
    const otherTag = google.addCalendar({ description: calendarToken({ ownerTag: '00000000-0000-4000-8000-000000000000', seasonCalendarId: place.calendarId, functionId: fnId }) });
    const otherOwner = await ownedCalendar({ dataOwner: 'someone@example.com' });
    const noOwner = await ownedCalendar({ dataOwner: undefined });

    const binding = await provision();

    expect([otherTag.id, otherOwner.id, noOwner.id]).not.toContain(binding.googleCalendarId);
    expect([otherTag.id, otherOwner.id, noOwner.id].every(id => google.calendars.has(id))).toBe(true);
  });

  it('G9: an unresolved identity adopts and creates nothing', async () => {
    await ownedCalendar();
    google.fail('GET', /\/calendars\/primary$/, { status: 500, times: 3 });

    await expect(provision()).rejects.toThrow();

    expect(google.calendars.size).toBe(1);
    expect(await bindingOf()).toBeNull();
  });

  it('a new calendar whose ACL cannot be reconciled is deleted, not bound', async () => {
    google.fail('GET', /\/acl$/, { status: 400, reason: 'invalid', times: 1 });

    await expect(provision()).rejects.toThrow();

    expect(google.calendars.size).toBe(0);
    expect(await bindingOf()).toBeNull();
  });

  it('an adopted calendar whose ACL cannot be reconciled is kept', async () => {
    const calendar = await ownedCalendar();
    google.fail('GET', /\/acl$/, { status: 400, reason: 'invalid', times: 1 });

    await expect(provision()).rejects.toThrow();

    expect(google.calendars.has(calendar.id)).toBe(true);
  });
});
