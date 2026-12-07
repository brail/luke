/**
 * The calendar GC (#110 K1a3b, ADR-054), against the in-memory Google of `fakeGoogle.ts`. Every
 * sweep lists the identity's calendars before reading the database: a bound calendar is never
 * deleted and gets its token back; one Luke owns under its tag and nobody binds is adopted, or
 * deleted when its pair is bound to another calendar or its season calendar or function is gone —
 * through a brake that holds larger sets for an administrator. What it may not touch it reports.
 */

import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildCalendarSummary, calendarToken, googleEventIdFor, setGoogleFetchImplementation } from '@luke/calendar';
import { GOOGLE_CALENDARS_UNIT, GOOGLE_REBIND_UNIT } from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { saveConfig, saveConfigs } from '../src/lib/configManager';
import { DEFAULT_STATE, writeMaintenanceState } from '../src/lib/maintenanceMode';
import { withSchedulerLock } from '../src/lib/schedulerLock';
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
      bindingsNotListed: [],
      bindingsGone: [{ googleCalendarId: 'gone@group.calendar.google.com', label: expect.stringMatching(/ · GC3$/) }],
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

describe('titles of bound calendars (#321)', () => {
  const titleOf = async () => {
    const binding = await prisma.googleCalendarBinding.findFirstOrThrow({
      where: { seasonCalendarId: place.calendarId },
      include: { companyFunction: true, seasonCalendar: { include: { brand: true, season: true } } },
    });
    return buildCalendarSummary(binding.seasonCalendar.brand.code, binding.seasonCalendar.season.code, binding.companyFunction.name);
  };
  const patches = (id: string) => google.apiRequests('PATCH', new RegExp(`/calendars/${encodeURIComponent(id)}$`)).length;

  it('follows a renamed function, once', async () => {
    const bound = await provisioned();
    await prisma.companyFunction.update({ where: { id: fnId }, data: { name: 'Prodotto rinominato' } });

    await gc();
    await gc();

    expect(bound.summary).toBe(await titleOf());
    expect(bound.summary).toContain('Prodotto rinominato');
    expect(patches(bound.id)).toBe(1);
  });

  it('follows a brand code change', async () => {
    const bound = await provisioned();
    await prisma.brand.update({ where: { id: place.brandId }, data: { code: `${place.brandCode}X` } });

    await gc();

    expect(bound.summary).toBe(await titleOf());
  });

  it('leaves the title of a bound calendar Luke does not own', async () => {
    const shared = google.addCalendar({ dataOwner: 'someone@example.com', summary: 'Shared' });
    await prisma.googleCalendarBinding.create({
      data: { seasonCalendarId: place.calendarId, companyFunctionId: fnId, googleCalendarId: shared.id, isProvisioned: true },
    });

    await gc();

    expect(shared.summary).toBe('Shared');
  });
});

describe('bindings whose calendar is gone (#322, ADR-055)', () => {
  /** A function bound in `seasonCalendarId` to a calendar Luke owns on Google, with its token. */
  async function boundCalendar(seasonCalendarId = place.calendarId, extra: Partial<FakeCalendar> = {}) {
    const fn = await prisma.companyFunction.create({ data: { slug: `gc_${randomUUID().slice(0, 8)}`, name: 'Fn', order: 90, isActive: true } });
    const cal = tagged({ seasonCalendarId, functionId: fn.id }, extra);
    const binding = await prisma.googleCalendarBinding.create({
      data: { seasonCalendarId, companyFunctionId: fn.id, googleCalendarId: cal.id, isProvisioned: true },
    });
    return { cal, binding, functionId: fn.id };
  }
  const healthy = async (n: number) => { for (let i = 0; i < n; i++) await boundCalendar(); };
  const bindingOf = (googleCalendarId: string) => prisma.googleCalendarBinding.findFirst({ where: { googleCalendarId } });
  const rebinds = () => prisma.auditLog.findMany({ where: { action: 'GOOGLE_CALENDAR_REBIND' } });

  it('rebinds a calendar deleted on Google at the second GC, and the next pass makes a new one (G-rebuild)', async () => {
    const old = await provisioned();
    const event = await prisma.calendarEvent.findFirstOrThrow({ where: { calendarId: place.calendarId } });
    const cancelled = await createTestEvent(prisma, place, [fnId], { startAt: new Date(Date.UTC(2099, 2, 2, 9)) });
    await requestGoogleSync(prisma, logger, place.calendarId, [cancelled.id]);
    await prisma.calendarEvent.update({ where: { id: cancelled.id }, data: { cancelledAt: new Date() } });
    // The old mapping sits at a later generation: the new calendar starts again from 0.
    await prisma.googleEventMapping.updateMany({ where: { eventId: event.id }, data: { googleEventId: googleEventIdFor(ownerTag, event.id, fnId, 2) } });
    await healthy(4);
    google.calendars.delete(old.id);

    await gc();
    expect(await bindingOf(old.id)).not.toBeNull();
    await gc();

    expect(await bindingOf(old.id)).toBeNull();
    expect(await prisma.googleEventMapping.count({ where: { googleCalendarId: old.id } })).toBe(0);
    expect(await rebinds()).toEqual([
      expect.objectContaining({ actorId: null, targetId: place.calendarId, metadata: expect.objectContaining({ functionId: fnId, reason: 'calendar-gone' }) }),
    ]);

    await sweepGoogle(prisma, logger);
    await sweepGoogle(prisma, logger);

    const binding = await prisma.googleCalendarBinding.findFirstOrThrow({ where: { seasonCalendarId: place.calendarId, companyFunctionId: fnId } });
    const fresh = google.calendars.get(binding.googleCalendarId)!;
    expect(binding.googleCalendarId).not.toBe(old.id);
    expect([...fresh.events.keys()]).toEqual([googleEventIdFor(ownerTag, event.id, fnId, 0)]);
    expect(await prisma.googleEventMapping.findMany({ where: { companyFunctionId: fnId } }))
      .toEqual([expect.objectContaining({ eventId: event.id, googleCalendarId: fresh.id, googleEventId: googleEventIdFor(ownerTag, event.id, fnId, 0) })]);
  });

  it('rebinds a calendar that exists but no longer answers this identity', async () => {
    await healthy(4);
    const { cal, binding } = await boundCalendar();
    cal.inaccessible = true;

    await gc();
    expect((await getReport())?.bindingsGone.map(c => c.googleCalendarId)).toEqual([cal.id]);
    await gc();

    expect(await prisma.googleCalendarBinding.findUnique({ where: { id: binding.id } })).toBeNull();
  });

  it('only reports a calendar that answers but is not among Luke\'s (writer access)', async () => {
    await healthy(4);
    const { cal, binding } = await boundCalendar(place.calendarId, { listedAs: 'writer' });

    await gc();
    await gc();

    expect(await prisma.googleCalendarBinding.findUnique({ where: { id: binding.id } })).not.toBeNull();
    expect((await getReport())?.bindingsNotListed.map(c => c.googleCalendarId)).toEqual([cal.id]);
  });

  it('does not rebind a calendar that answered 404 once and came back', async () => {
    await healthy(4);
    const { cal, binding } = await boundCalendar();
    cal.inaccessible = true;
    await gc();
    cal.inaccessible = false;
    await gc();
    cal.inaccessible = true;
    await gc();

    expect(await prisma.googleCalendarBinding.findUnique({ where: { id: binding.id } })).not.toBeNull();
  });

  it('holds the rebind when every binding is gone, one included (a wrong identity)', async () => {
    const { admin } = await adminCaller();
    const { cal, binding } = await boundCalendar();
    cal.inaccessible = true;

    await gc();
    await gc();

    expect(await prisma.googleCalendarBinding.findUnique({ where: { id: binding.id } })).not.toBeNull();
    expect(await admin.integrations.google.getHeldDeletions()).toEqual([expect.objectContaining({ unit: GOOGLE_REBIND_UNIT, label: 'Calendari Google da ricreare', count: 1 })]);
    expect(await prisma.notification.count({ where: { title: 'Google Calendar: calendari da ricreare' } })).toBe(1);
  });

  it('counts a check Google did not answer as gone for the "every binding gone" hold', async () => {
    const gone = await boundCalendar();
    const silent = await boundCalendar();
    gone.cal.inaccessible = true;
    google.fail('GET', new RegExp(`/calendars/${encodeURIComponent(silent.cal.id)}$`), { status: 503, times: 20 });
    silent.cal.listedAs = undefined;

    await gc();
    await gc();

    expect(await prisma.googleCalendarBinding.findUnique({ where: { id: gone.binding.id } })).not.toBeNull();
    expect(await rebinds()).toEqual([]);
  });

  it('holds more than 3, releases them through confirmCleanup to the next GC, once (router)', async () => {
    const { admin, adminId } = await adminCaller();
    await healthy(2);
    const gone = [];
    for (let i = 0; i < 4; i++) gone.push(await boundCalendar());
    for (const g of gone) g.cal.inaccessible = true;
    await gc();
    await gc();
    const [held] = await admin.integrations.google.getHeldDeletions();
    expect(held).toMatchObject({ unit: GOOGLE_REBIND_UNIT, count: 4 });
    const requestsBefore = google.requests.length;

    await admin.integrations.google.confirmCleanup({ units: [{ unit: GOOGLE_REBIND_UNIT, digest: held.digest }] });
    expect(google.requests.length).toBe(requestsBefore);
    await expect(admin.integrations.google.confirmCleanup({ units: [{ unit: GOOGLE_REBIND_UNIT, digest: held.digest }] }))
      .rejects.toMatchObject({ code: 'CONFLICT' });
    await gc();

    expect(await rebinds()).toHaveLength(4);
    expect(await prisma.auditLog.findFirst({ where: { action: 'GOOGLE_REBIND_CONFIRMED' } }))
      .toMatchObject({ actorId: adminId, targetType: 'GoogleCalendar', metadata: expect.objectContaining({ count: 4 }) });
  });

  it('holds again a set replaced after its confirmation, at the same size', async () => {
    const { admin } = await adminCaller();
    await healthy(2);
    const all = [];
    for (let i = 0; i < 5; i++) all.push(await boundCalendar());
    for (const g of all.slice(0, 4)) g.cal.inaccessible = true;
    await gc();
    // The fifth is seen gone once while the first four are held: it becomes a candidate at the next GC.
    all[4].cal.inaccessible = true;
    await gc();
    const [held] = await admin.integrations.google.getHeldDeletions();
    expect(held).toMatchObject({ unit: GOOGLE_REBIND_UNIT, count: 4 });
    await admin.integrations.google.confirmCleanup({ units: [{ unit: GOOGLE_REBIND_UNIT, digest: held.digest }] });
    all[0].cal.inaccessible = false;

    await gc();

    expect(await rebinds()).toHaveLength(0);
    expect(await admin.integrations.google.getHeldDeletions()).toEqual([expect.objectContaining({ unit: GOOGLE_REBIND_UNIT, count: 4 })]);
  });

  it('holds 2 of 5 bindings (more than 20 %), rebinds 2 of 12 alone', async () => {
    await healthy(3);
    const two = [await boundCalendar(), await boundCalendar()];
    for (const g of two) g.cal.inaccessible = true;
    await gc();
    await gc();
    expect(await rebinds()).toHaveLength(0);

    await healthy(7);
    await gc();
    expect(await rebinds()).toHaveLength(2);
  });

  it('rebinds a confirmed pair whose calendar lock was busy at the next GC, without a new confirmation (V1)', async () => {
    const { admin } = await adminCaller();
    const other = await createCalendarFixture(prisma, { prefix: 'GD' });
    await healthy(2);
    const inA = [await boundCalendar(), await boundCalendar()];
    const inB = [await boundCalendar(other.calendarId), await boundCalendar(other.calendarId)];
    for (const g of [...inA, ...inB]) g.cal.inaccessible = true;
    await gc();
    await gc();
    const [held] = await admin.integrations.google.getHeldDeletions();
    await admin.integrations.google.confirmCleanup({ units: [{ unit: GOOGLE_REBIND_UNIT, digest: held.digest }] });

    await withSchedulerLock(prisma, `google-sync:${place.calendarId}`, gc)();
    expect(await rebinds()).toHaveLength(2);
    await gc();

    expect(await rebinds()).toHaveLength(4);
    expect(await admin.integrations.google.getHeldDeletions()).toEqual([]);
  });

  it('waits for a pass running on the calendar, and rebinds at the next GC (C1)', async () => {
    await healthy(4);
    const { cal, binding } = await boundCalendar();
    cal.inaccessible = true;
    await gc();
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const inPass = new Promise<void>(resolve => { entered = resolve; });
    const sound = await boundCalendar();
    await createTestEvent(prisma, place, [sound.functionId], { startAt: new Date(Date.UTC(2099, 3, 1, 9)) });
    setGoogleFetchImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if ((init?.method ?? 'GET') === 'POST' && url.pathname.endsWith('/events')) {
        entered();
        await released;
      }
      return google.fetch(input, init);
    });
    const pass = requestGoogleSync(prisma, logger, place.calendarId, 'all');
    await inPass;

    await gc();
    expect(await prisma.googleCalendarBinding.findUnique({ where: { id: binding.id } })).not.toBeNull();
    release();
    await pass;
    await gc();

    expect(await prisma.googleCalendarBinding.findUnique({ where: { id: binding.id } })).toBeNull();
    expect(await prisma.googleEventMapping.count({ where: { googleCalendarId: cal.id } })).toBe(0);
  });

  it('keeps the binding when its removal cannot commit, and says why', async () => {
    await healthy(4);
    const { cal, binding } = await boundCalendar();
    cal.inaccessible = true;
    await gc();
    const real = prisma.$transaction.bind(prisma);
    // The transaction client is built by Prisma: only its mapping delegate fails here.
    vi.spyOn(prisma, '$transaction').mockImplementationOnce(((work: (tx: object) => Promise<unknown>) => real(async tx => work(new Proxy(tx, {
      get: (target, key) => (key === 'googleEventMapping' ? { deleteMany: () => Promise.reject(new Error('database unreachable')) } : Reflect.get(target, key)),
    })))) as never);

    await gc();

    expect(await prisma.googleCalendarBinding.findUnique({ where: { id: binding.id } })).not.toBeNull();
    expect(await rebinds()).toEqual([]);
    expect(await prisma.integrationStatus.findUnique({ where: { integration: 'google-calendar:cleanup' } }))
      .toMatchObject({ lastError: 'database unreachable' });
  });

  it('rebinds nothing when maintenance starts during the check', async () => {
    await healthy(4);
    const { cal, binding } = await boundCalendar();
    cal.inaccessible = true;
    await gc();
    setGoogleFetchImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if ((init?.method ?? 'GET') === 'GET' && url.pathname.endsWith(`/calendars/${encodeURIComponent(cal.id)}`)) {
        await writeMaintenanceState(prisma, { ...DEFAULT_STATE, status: 'ACTIVE', activatedAt: new Date().toISOString() });
      }
      return google.fetch(input, init);
    });

    await gc();

    expect(await prisma.googleCalendarBinding.findUnique({ where: { id: binding.id } })).not.toBeNull();
  });

  it('decides nothing when Google does not answer the check, and records it', async () => {
    await healthy(4);
    const { cal, binding } = await boundCalendar();
    cal.inaccessible = true;
    await gc();
    google.fail('GET', new RegExp(`/calendars/${encodeURIComponent(cal.id)}$`), { status: 503, times: 10 });

    await gc();

    expect(await prisma.googleCalendarBinding.findUnique({ where: { id: binding.id } })).not.toBeNull();
    expect(await prisma.integrationStatus.findUnique({ where: { integration: 'google-calendar:cleanup' } }))
      .toMatchObject({ lastErrorAt: expect.any(Date) });
  });
});

async function getReport() {
  const { admin } = await adminCaller();
  return admin.integrations.google.getCleanupReport();
}
