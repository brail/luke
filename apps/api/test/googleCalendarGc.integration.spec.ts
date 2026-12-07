/**
 * The calendar GC (#110 K1a3b, ADR-054), against the in-memory Google of `fakeGoogle.ts`. Every
 * sweep lists the identity's calendars before reading the database: a bound calendar is never
 * deleted and gets its token back; one Luke owns under its tag and nobody binds is adopted, or
 * deleted when its pair is bound to another calendar or its season calendar or function is gone —
 * through a brake that holds larger sets for an administrator. What it may not touch it reports.
 */

import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { calendarToken, setGoogleFetchImplementation } from '@luke/calendar';
import { GOOGLE_CALENDARS_UNIT } from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { saveConfig, saveConfigs } from '../src/lib/configManager';
import { DEFAULT_STATE, writeMaintenanceState } from '../src/lib/maintenanceMode';
import { appRouter } from '../src/routers/index';
import { collectGoogleCalendars, ensureGoogleOwnerTag, requestGoogleSync, sweepGoogle } from '../src/services/googleCalendarSync.service';

import { createTestContext, createTestUser, setupTestDb } from './helpers';
import { createCalendarFixture, createTestEvent, grantBrandAccess, type CalendarFixture } from './helpers/calendarFixture';
import { createFakeGoogle, testServiceAccountKey, type FakeCalendar, type FakeGoogle } from './helpers/fakeGoogle';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

let prisma: PrismaClient;
let google: FakeGoogle;
let place: CalendarFixture;
let fnId: string;
let ownerTag: string;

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
  place = await createCalendarFixture(prisma, { prefix: 'GC' });
  const { user } = await createTestUser('viewer');
  ({ functionId: fnId } = await grantBrandAccess(prisma, { brandIds: [place.brandId], userIds: [user.id as string], label: 'GC' }));
  ownerTag = await ensureGoogleOwnerTag(prisma, logger);
});

afterEach(() => setGoogleFetchImplementation(undefined));

const gc = () => collectGoogleCalendars(prisma, logger);

/** A calendar on Google carrying this instance's token for a pair, Luke's identity as data owner unless said otherwise. */
const tagged = (pair: { seasonCalendarId?: string; functionId?: string } = {}, extra: Partial<FakeCalendar> = {}) =>
  google.addCalendar({
    summary: 'Luke • GC',
    description: calendarToken({ ownerTag, seasonCalendarId: pair.seasonCalendarId ?? place.calendarId, functionId: pair.functionId ?? fnId }),
    ...extra,
  });

/** The test function's Google calendar, provisioned and bound by a pass over a published event. */
async function provisioned() {
  const event = await createTestEvent(prisma, place, [fnId], { startAt: new Date(Date.UTC(2099, 2, 1, 9)) });
  await requestGoogleSync(prisma, logger, place.calendarId, [event.id]);
  const binding = await prisma.googleCalendarBinding.findFirstOrThrow({ where: { seasonCalendarId: place.calendarId } });
  return google.calendars.get(binding.googleCalendarId)!;
}

const autoDeletes = () => prisma.auditLog.findMany({ where: { action: 'GOOGLE_CALENDAR_AUTO_DELETE' }, orderBy: { targetId: 'asc' } });

async function adminCaller() {
  const { user, session } = await createTestUser('admin');
  return { admin: appRouter.createCaller(createTestContext(session)), adminId: user.id as string };
}

describe('calendars Luke binds', () => {
  it('never deletes a bound calendar, whatever its token names (G7)', async () => {
    const bound = await provisioned();
    bound.description = calendarToken({ ownerTag, seasonCalendarId: randomUUID(), functionId: fnId });

    await gc();

    expect(google.calendars.has(bound.id)).toBe(true);
    expect(await autoDeletes()).toEqual([]);
  });

  it('writes the token on a bound calendar made before tokens', async () => {
    const bound = await provisioned();
    bound.description = undefined;

    await gc();

    expect(bound.description).toBe(calendarToken({ ownerTag, seasonCalendarId: place.calendarId, functionId: fnId }));
  });
});

describe('calendars nobody binds', () => {
  it('adopts one a crash left before its bind, once a second GC finds it unbound: shared, bound, used by the next pass (G4)', async () => {
    const left = tagged();

    // At first sight it may be a provisioner's, still being shared: left alone.
    await gc();
    expect(await prisma.googleCalendarBinding.count()).toBe(0);
    await gc();

    expect(await prisma.googleCalendarBinding.findFirst({ where: { seasonCalendarId: place.calendarId } }))
      .toMatchObject({ companyFunctionId: fnId, googleCalendarId: left.id, isProvisioned: true });
    expect([...left.acl.values()].some(rule => rule.role === 'reader')).toBe(true);
    await provisioned();
    expect(google.calendars.size).toBe(1);
  });

  it('deletes a lost provisioner\'s calendar, its pair bound to another one, as the system (G3)', async () => {
    const bound = await provisioned();
    const loser = tagged();

    await gc();

    expect([...google.calendars.keys()]).toEqual([bound.id]);
    expect(await autoDeletes()).toEqual([
      expect.objectContaining({ actorId: null, targetType: 'GoogleCalendar', targetId: loser.id, metadata: expect.objectContaining({ reason: 'unbound-duplicate' }) }),
    ]);
  });

  it('keeps the lowest of two for an unbound pair, and deletes the other', async () => {
    const [low, high] = [tagged({}, { id: 'a@group.calendar.google.com' }), tagged({}, { id: 'b@group.calendar.google.com' })];

    await gc();
    expect(google.calendars.size).toBe(2);
    await gc();

    expect([...google.calendars.keys()]).toEqual([low.id]);
    expect(high.id).not.toBe(low.id);
    expect((await prisma.googleCalendarBinding.findFirstOrThrow({ where: { seasonCalendarId: place.calendarId } })).googleCalendarId).toBe(low.id);
  });

  it('keeps the calendars of a pair whose binding names one Luke cannot list', async () => {
    await prisma.googleCalendarBinding.create({
      data: { seasonCalendarId: place.calendarId, companyFunctionId: fnId, googleCalendarId: 'gone@group.calendar.google.com', isProvisioned: true },
    });
    const left = tagged();

    await gc();
    await gc();

    expect(google.calendars.has(left.id)).toBe(true);
    expect(await autoDeletes()).toEqual([]);
  });

  it('deletes one whose season calendar is gone', async () => {
    const orphan = tagged({ seasonCalendarId: randomUUID() });

    await gc();

    expect(google.calendars.has(orphan.id)).toBe(false);
    expect((await autoDeletes())[0].metadata).toEqual(expect.objectContaining({ reason: 'owner-gone' }));
  });

  it('removes what a purge could not delete on Google (G6)', async () => {
    const bound = await provisioned();
    google.fail('DELETE', /^\/calendar\/v3\/calendars\/[^/]+$/, { status: 403, reason: 'forbidden' });
    await prisma.season.update({ where: { id: place.seasonId }, data: { isActive: false } });
    const season = await prisma.season.findUniqueOrThrow({ where: { id: place.seasonId } });
    const { admin } = await adminCaller();
    await admin.season.purge({ id: season.id, confirmName: season.name });
    await vi.waitFor(() => expect(google.apiRequests('DELETE', /^\/calendar\/v3\/calendars\/[^/]+$/)).toHaveLength(1));
    expect(google.calendars.has(bound.id)).toBe(true);

    await gc();

    expect(google.calendars.has(bound.id)).toBe(false);
  });

  it('reads the database after the listing: a calendar bound meanwhile survives, the one it replaced goes (G7)', async () => {
    const first = await provisioned();
    const second = tagged();
    let done = false;
    setGoogleFetchImplementation(async (input, init) => {
      const response = await google.fetch(input, init);
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (!done && url.pathname.endsWith('/calendarList')) {
        done = true;
        await prisma.googleCalendarBinding.updateMany({ where: { googleCalendarId: first.id }, data: { googleCalendarId: second.id } });
      }
      return response;
    });

    await gc();

    expect(google.calendars.has(second.id)).toBe(true);
    expect(google.calendars.has(first.id)).toBe(false);
  });
});

describe('what the GC leaves alone (G9)', () => {
  it.each([
    ['another data owner', { dataOwner: 'someone@example.com' }],
    ['no data owner', { dataOwner: undefined }],
  ])('our token under %s: untouched, reported as forged', async (_, owner) => {
    const forged = tagged({ seasonCalendarId: randomUUID() }, owner);
    const { admin } = await adminCaller();

    await gc();

    expect(google.calendars.has(forged.id)).toBe(true);
    expect((await admin.integrations.google.getCleanupReport())?.forgedTokens).toEqual([{ googleCalendarId: forged.id, label: 'Luke • GC' }]);
  });

  it('another instance\'s calendars: untouched, not reported', async () => {
    const foreign = google.addCalendar({ description: calendarToken({ ownerTag: randomUUID(), seasonCalendarId: randomUUID(), functionId: fnId }) });

    await gc();

    expect(google.calendars.has(foreign.id)).toBe(true);
    expect(Object.values((await adminCaller().then(({ admin }) => admin.integrations.google.getCleanupReport()))!).flat())
      .not.toContainEqual(expect.objectContaining({ googleCalendarId: foreign.id }));
  });

  it('an unresolved identity: nothing deleted, the failure recorded', async () => {
    const orphan = tagged({ seasonCalendarId: randomUUID() });
    google.fail('GET', /\/calendars\/primary$/, { status: 403, reason: 'forbidden', times: 10 });

    await expect(gc()).rejects.toThrow();

    expect(google.calendars.has(orphan.id)).toBe(true);
    expect(await prisma.integrationStatus.findUnique({ where: { integration: 'google-calendar:cleanup' } }))
      .toMatchObject({ lastErrorAt: expect.any(Date) });
  });
});

describe('the calendar brake', () => {
  it('holds more than 3 deletions until an administrator confirms them, then deletes them once', async () => {
    const orphans = [0, 1, 2, 3].map(() => tagged({ seasonCalendarId: randomUUID() }));
    const { admin, adminId } = await adminCaller();

    await gc();
    await gc();

    expect(orphans.every(c => google.calendars.has(c.id))).toBe(true);
    const held = await admin.integrations.google.getHeldDeletions();
    expect(held).toEqual([
      { unit: GOOGLE_CALENDARS_UNIT, label: 'Calendari Google', count: 4, digest: expect.stringMatching(/^[0-9a-f]{64}$/), heldAt: expect.any(Date) },
    ]);
    expect(await prisma.notification.count({ where: { title: 'Google Calendar: eliminazioni in attesa di conferma' } })).toBe(1);
    await expect(admin.integrations.google.confirmCleanup({ units: [{ unit: GOOGLE_CALENDARS_UNIT, digest: '0'.repeat(64) }] }))
      .rejects.toMatchObject({ code: 'CONFLICT' });

    await admin.integrations.google.confirmCleanup({ units: [{ unit: GOOGLE_CALENDARS_UNIT, digest: held[0].digest }] });
    expect(await admin.integrations.google.getHeldDeletions()).toEqual([]);
    await gc();

    expect(orphans.some(c => google.calendars.has(c.id))).toBe(false);
    expect(await autoDeletes()).toHaveLength(4);
    expect(await prisma.auditLog.findFirst({ where: { action: 'GOOGLE_CLEANUP_CONFIRMED' } }))
      .toMatchObject({ actorId: adminId, targetType: 'GoogleCalendar', metadata: expect.objectContaining({ count: 4 }) });

    // The confirmation is spent: a later set is held again.
    const again = [0, 1, 2, 3].map(() => tagged({ seasonCalendarId: randomUUID() }));
    await gc();
    expect(again.every(c => google.calendars.has(c.id))).toBe(true);
  });

  it('holds again a set that changed after its confirmation', async () => {
    const { admin } = await adminCaller();
    const orphans = [0, 1, 2, 3].map(() => tagged({ seasonCalendarId: randomUUID() }));
    await gc();
    const [held] = await admin.integrations.google.getHeldDeletions();
    await admin.integrations.google.confirmCleanup({ units: [{ unit: GOOGLE_CALENDARS_UNIT, digest: held.digest }] });
    orphans.push(tagged({ seasonCalendarId: randomUUID() }));

    await gc();

    expect(orphans.every(c => google.calendars.has(c.id))).toBe(true);
    expect(await admin.integrations.google.getHeldDeletions()).toEqual([expect.objectContaining({ unit: GOOGLE_CALENDARS_UNIT, count: 5 })]);
  });

  it('holds 2 deletions when they are more than 20 % of the calendars Luke owns', async () => {
    const orphans = [tagged({ seasonCalendarId: randomUUID() }), tagged({ seasonCalendarId: randomUUID() })];

    await gc();

    expect(orphans.every(c => google.calendars.has(c.id))).toBe(true);
  });
});

describe('reports', () => {
  it('lists what the GC may not change, and changes none of it', async () => {
    const bound = await provisioned();
    const notOwned = google.addCalendar({ dataOwner: 'someone@example.com', summary: 'Shared' });
    for (const [name, googleCalendarId] of [['GC2', notOwned.id], ['GC3', 'gone@group.calendar.google.com']]) {
      const fn = await prisma.companyFunction.create({ data: { slug: `gc_${randomUUID().slice(0, 8)}`, name, order: 90, isActive: true } });
      await prisma.googleCalendarBinding.create({
        data: { seasonCalendarId: place.calendarId, companyFunctionId: fn.id, googleCalendarId, isProvisioned: true },
      });
    }
    await prisma.googleEventMapping.updateMany({ data: { googleCalendarId: 'old@group.calendar.google.com' } });
    const legacy = google.addCalendar({ summary: 'Luke • OLD • S1 • Prodotto' });
    const calendarsBefore = [...google.calendars.keys()].sort();
    const { admin } = await adminCaller();

    await gc();

    expect([...google.calendars.keys()].sort()).toEqual(calendarsBefore);
    expect(await admin.integrations.google.getCleanupReport()).toEqual({
      checkedAt: expect.any(Date),
      forgedTokens: [],
      boundNotOwned: [{ googleCalendarId: notOwned.id, label: 'Shared' }],
      bindingsNotListed: [{ googleCalendarId: 'gone@group.calendar.google.com', label: expect.stringMatching(/ · GC3$/) }],
      mappedUnbound: [{ googleCalendarId: 'old@group.calendar.google.com', label: null }],
      legacyOrphans: [{ googleCalendarId: legacy.id, label: 'Luke • OLD • S1 • Prodotto' }],
    });
    expect(bound.description).toContain(ownerTag);
  });
});

describe('in the sweep', () => {
  it('runs with event sync off, and records its outcome', async () => {
    await saveConfig(prisma, 'integrations.google.calendarSync.enabled', 'false');
    const orphan = tagged({ seasonCalendarId: randomUUID() });

    await sweepGoogle(prisma, logger);

    expect(google.calendars.has(orphan.id)).toBe(false);
    expect(await prisma.integrationStatus.findUnique({ where: { integration: 'google-calendar:cleanup' } }))
      .toMatchObject({ lastSuccessAt: expect.any(Date), lastErrorAt: null });
  });
});
