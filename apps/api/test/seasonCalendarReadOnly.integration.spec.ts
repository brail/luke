/**
 * Queries read and never write (#156, ADR-056).
 *
 * The calendar's reads (`seasonCalendar.get`, `planningGroup.list`) and the company profile no longer
 * create what they do not find: a missing calendar reads as `null`, its groups as `[]`, an absent
 * profile as the empty one. `seasonCalendar.create` makes the calendar explicitly. A runtime guard
 * refuses every write a query makes, through any service, except its audit rows.
 */
import { randomUUID } from 'crypto';

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { COLLECTION_STATUS } from '@luke/core';
import { Prisma, type PrismaClient } from '@luke/db';

import * as auditLog from '../src/lib/auditLog';
import { sseStore } from '../src/lib/sseStore';
import { publicProcedure, router } from '../src/lib/trpc';

import { createCallerWithSession, createTestContext, createTestUser, expectUnauthorized, setupTestDb } from './helpers';
import { createBrandAndSeason, createCalendarFixture, grantBrandAccess } from './helpers/calendarFixture';

import type { UserSession } from '../src/lib/auth';

let prisma: PrismaClient;
let admin: UserSession;
let viewer: UserSession;

beforeAll(async () => {
  prisma = await setupTestDb();
  admin = (await createTestUser('admin')).session;
  viewer = (await createTestUser('viewer')).session;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** A brand and a season with no calendar between them; the viewer sees the brand. */
async function brandAndSeason() {
  const { brandId, seasonId } = await createBrandAndSeason(prisma, 'RO');
  await grantBrandAccess(prisma, { brandIds: [brandId], userIds: [viewer.user.id] });
  return { brandId, seasonId };
}

async function calendarRows(brandId: string, seasonId: string) {
  const calendars = await prisma.seasonCalendar.findMany({ where: { brandId, seasonId }, select: { id: true } });
  const groups = await prisma.planningGroup.count({ where: { calendarId: { in: calendars.map(c => c.id) } } });
  const audits = await prisma.auditLog.count({
    where: { action: 'SEASON_CALENDAR_CREATE', targetId: { in: calendars.map(c => c.id) } },
  });
  return { calendars: calendars.length, groups, audits };
}

describe('calendar reads write nothing', () => {
  it('seasonCalendar.get answers null for a missing calendar and creates none', async () => {
    const { brandId, seasonId } = await brandAndSeason();

    await expect(createCallerWithSession(viewer).seasonCalendar.get({ brandId, seasonId })).resolves.toBeNull();
    expect(await calendarRows(brandId, seasonId)).toEqual({ calendars: 0, groups: 0, audits: 0 });
  });

  it('planningGroup.list answers [] for a missing calendar and creates none', async () => {
    const { brandId, seasonId } = await brandAndSeason();

    await expect(createCallerWithSession(viewer).planningGroup.list({ brandId, seasonId })).resolves.toEqual([]);
    expect(await calendarRows(brandId, seasonId)).toEqual({ calendars: 0, groups: 0, audits: 0 });
  });

  it('company.profile.get answers the empty profile without storing it', async () => {
    await prisma.companyProfile.deleteMany();

    const profile = await createCallerWithSession(viewer).company.profile.get();

    expect(profile).toMatchObject({ legalName: '', displayName: '', countryCode: null, logoKey: null });
    expect(await prisma.companyProfile.count()).toBe(0);
  });
});

describe('seasonCalendar.create', () => {
  it('creates the calendar and its default group once, with one audit row', async () => {
    const { brandId, seasonId } = await brandAndSeason();
    const caller = createCallerWithSession(admin);

    const push = vi.spyOn(sseStore, 'pushToAll');
    const first = await caller.seasonCalendar.create({ brandId, seasonId });
    const second = await caller.seasonCalendar.create({ brandId, seasonId });

    expect(second.id).toBe(first.id);
    // Only the call that created it tells the other clients.
    expect(push).toHaveBeenCalledOnce();
    expect(await calendarRows(brandId, seasonId)).toEqual({ calendars: 1, groups: 1, audits: 1 });
    await expect(caller.seasonCalendar.get({ brandId, seasonId })).resolves.toMatchObject({ id: first.id });
    await expect(caller.planningGroup.list({ brandId, seasonId })).resolves.toEqual([
      expect.objectContaining({ isDefault: true }),
    ]);
  });

  it('concurrent creates leave one calendar, one default group, one audit row', async () => {
    const { brandId, seasonId } = await brandAndSeason();
    const caller = createCallerWithSession(admin);

    const results = await Promise.all(Array.from({ length: 4 }, () => caller.seasonCalendar.create({ brandId, seasonId })));

    expect(new Set(results.map(r => r.id)).size).toBe(1);
    expect(await calendarRows(brandId, seasonId)).toEqual({ calendars: 1, groups: 1, audits: 1 });
  });

  it('an editor with the brand creates it; a viewer is refused', async () => {
    const { brandId, seasonId } = await brandAndSeason();
    const editor = await createTestUser('editor');
    await grantBrandAccess(prisma, { brandIds: [brandId], userIds: [editor.user.id] });

    await expectUnauthorized(() => createCallerWithSession(viewer).seasonCalendar.create({ brandId, seasonId }), 'FORBIDDEN');
    expect((await calendarRows(brandId, seasonId)).calendars).toBe(0);

    await createCallerWithSession(editor.session).seasonCalendar.create({ brandId, seasonId });
    expect(await calendarRows(brandId, seasonId)).toEqual({ calendars: 1, groups: 1, audits: 1 });
  });

  it('a missing season is NOT_FOUND, not a 500', async () => {
    const { brandId } = await brandAndSeason();

    await expect(
      createCallerWithSession(admin).seasonCalendar.create({ brandId, seasonId: randomUUID() })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('a clone of named groups only gives the new target calendar its default group', async () => {
    const source = await createCalendarFixture(prisma, { prefix: 'ROC' });
    const target = await brandAndSeason();

    await createCallerWithSession(admin).seasonCalendar.cloneFromBrandSeason({
      sourceBrandId: source.brandId, sourceSeasonId: source.seasonId,
      targetBrandId: target.brandId, targetSeasonId: target.seasonId,
      sourcePlanningGroupIds: [source.planningGroupId], dateShiftDays: 0, includeCancelled: false,
    });

    const groups = await createCallerWithSession(admin).planningGroup.list(target);
    expect(groups.filter(g => g.isDefault)).toHaveLength(1);
  });

  it('a failed audit rolls the calendar and its group back', async () => {
    const { brandId, seasonId } = await brandAndSeason();
    vi.spyOn(auditLog, 'logAudit').mockRejectedValue(new Error('audit store unavailable'));

    await expect(createCallerWithSession(admin).seasonCalendar.create({ brandId, seasonId })).rejects.toThrow();
    expect(await calendarRows(brandId, seasonId)).toEqual({ calendars: 0, groups: 0, audits: 0 });
  });
});

describe('every season calendar insertion is audited (#327)', () => {
  const asAdmin = () => createCallerWithSession(admin);

  /** A layout with one group, for a brand and season that have no calendar. */
  async function layoutGroup(brandId: string, seasonId: string) {
    const layout = await asAdmin().collectionLayout.getOrCreate({ brandId, seasonId, availableGenders: ['MAN'] });
    return asAdmin().collectionLayout.groups.create({ collectionLayoutId: layout.id, data: { name: 'Borse' } });
  }
  /** A row with no planning group: the server puts it in the season calendar's default group. */
  const rowIn = (groupId: string, line: string) => ({
    groupId, gender: 'MAN' as const, line, status: COLLECTION_STATUS[0], productCategory: 'TEST',
    skuForecast: null, qtyForecast: null, quotations: [],
  });

  it('a clone into a season with no calendar audits the calendar it creates; a second clone adds no row', async () => {
    const source = await createCalendarFixture(prisma, { prefix: 'ROA' });
    const target = await brandAndSeason();
    const clone = () => asAdmin().seasonCalendar.cloneFromBrandSeason({
      sourceBrandId: source.brandId, sourceSeasonId: source.seasonId,
      targetBrandId: target.brandId, targetSeasonId: target.seasonId,
      sourcePlanningGroupIds: [source.planningGroupId], dateShiftDays: 0, includeCancelled: false,
    });

    await clone();
    await clone();

    expect((await calendarRows(target.brandId, target.seasonId)).audits).toBe(1);
  });

  it('a row created where no calendar exists audits the calendar it creates, and tells open pages, once', async () => {
    const { brandId, seasonId } = await brandAndSeason();
    const group = await layoutGroup(brandId, seasonId);
    const push = vi.spyOn(sseStore, 'pushToAll');

    await asAdmin().collectionLayout.rows.create(rowIn(group.id, 'Tote'));
    await asAdmin().collectionLayout.rows.create(rowIn(group.id, 'Clutch'));

    expect(await calendarRows(brandId, seasonId)).toEqual({ calendars: 1, groups: 1, audits: 1 });
    expect(push.mock.calls).toEqual([[{ type: 'calendar-updated', seasonId }]]);
  });

  it('a failed calendar audit rolls the row and the calendar back', async () => {
    const { brandId, seasonId } = await brandAndSeason();
    const group = await layoutGroup(brandId, seasonId);
    const real = auditLog.logAudit;
    vi.spyOn(auditLog, 'logAudit').mockImplementation(async (ctx, params, options) => {
      if (params.action === 'SEASON_CALENDAR_CREATE') throw new Error('audit store unavailable');
      return real(ctx, params, options);
    });

    await expect(asAdmin().collectionLayout.rows.create(rowIn(group.id, 'Tote'))).rejects.toThrow();

    expect(await calendarRows(brandId, seasonId)).toEqual({ calendars: 0, groups: 0, audits: 0 });
    expect(await prisma.collectionLayoutRow.count({ where: { groupId: group.id } })).toBe(0);
  });

  it('a layout copy into a season with no calendar audits the calendar it creates and tells open pages', async () => {
    const source = await brandAndSeason();
    const group = await layoutGroup(source.brandId, source.seasonId);
    const row = await asAdmin().collectionLayout.rows.create(rowIn(group.id, 'Tote'));
    const { seasonId: targetSeasonId } = await createBrandAndSeason(prisma, 'RC');
    // A season whose calendar exists: the copy creates none there, so it tells no one.
    const { seasonId: calendarSeasonId } = await createBrandAndSeason(prisma, 'RC');
    await asAdmin().seasonCalendar.create({ brandId: source.brandId, seasonId: calendarSeasonId });
    const copyTo = (toSeasonId: string) => asAdmin().collectionLayout.copyFromSeason({
      fromBrandId: source.brandId, fromSeasonId: source.seasonId,
      toBrandId: source.brandId, toSeasonId,
      rows: [{ id: row.id, copyQuotations: false }],
    });
    const push = vi.spyOn(sseStore, 'pushToAll');

    await copyTo(targetSeasonId);
    await copyTo(calendarSeasonId);

    expect(await calendarRows(source.brandId, targetSeasonId)).toEqual({ calendars: 1, groups: 1, audits: 1 });
    expect(push.mock.calls).toEqual([[{ type: 'calendar-updated', seasonId: targetSeasonId }]]);
  });
});

describe('the read-only query guard', () => {
  const READ_ONLY = /read-only query/;
  const marker = () => `ro-${randomUUID()}`;
  const brandsNamed = (name: string) => prisma.brand.count({ where: { name } });
  const brandData = (name: string) => ({ code: `RO${randomUUID().substring(0, 8)}`, name, isActive: true });

  /** Procedures written as a careless service would: the guard, not the router, has to stop them. */
  const probe = router({
    createBrand: publicProcedure.input(z.string()).query(async ({ input, ctx }) => {
      await ctx.prisma.brand.count();
      return ctx.prisma.brand.create({ data: brandData(input) });
    }),
    createBrandMutation: publicProcedure.input(z.string()).mutation(({ input, ctx }) =>
      ctx.prisma.brand.create({ data: brandData(input) })
    ),
    interactiveTransaction: publicProcedure.input(z.string()).query(({ input, ctx }) =>
      ctx.prisma.$transaction(tx => tx.brand.create({ data: brandData(input) }))
    ),
    batchTransaction: publicProcedure.input(z.string()).query(({ input, ctx }) =>
      ctx.prisma.$transaction([ctx.prisma.brand.create({ data: brandData(input) })])
    ),
    insertReturning: publicProcedure.input(z.string()).query(({ input, ctx }) =>
      ctx.prisma.$queryRaw(Prisma.sql`
        INSERT INTO brands (id, code, name, "isActive", "updatedAt")
        VALUES (${randomUUID()}, ${brandData(input).code}, ${input}, true, now()) RETURNING id`)
    ),
    executeRaw: publicProcedure.query(({ ctx }) => ctx.prisma.$executeRaw`SELECT 1`),
    rawRead: publicProcedure.query(({ ctx }) =>
      ctx.prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n, max("updatedAt") AS "updatedAt" FROM brands`
    ),
    rawReadUnsafe: publicProcedure.query(({ ctx }) =>
      ctx.prisma.$queryRawUnsafe<{ n: number }[]>('SELECT count(*)::int AS n FROM brands WHERE name <> $1', 'x')
    ),
    insertUnsafe: publicProcedure.input(z.string()).query(({ input, ctx }) =>
      ctx.prisma.$queryRawUnsafe(
        'INSERT INTO brands (id, code, name, "isActive", "updatedAt") VALUES ($1, $2, $3, true, now()) RETURNING id',
        randomUUID(), brandData(input).code, input
      )
    ),
    rawReadLocked: publicProcedure.query(({ ctx }) =>
      ctx.prisma.$transaction(tx => tx.$queryRaw`SELECT id FROM brands LIMIT 1 FOR NO KEY UPDATE`)
    ),
    audit: publicProcedure.input(z.string()).query(async ({ input, ctx }) => {
      await auditLog.logAudit(ctx, { action: input, targetType: 'Probe', result: 'SUCCESS' });
      return 'audited';
    }),
    auditDirect: publicProcedure.input(z.string()).query(({ input, ctx }) =>
      ctx.prisma.auditLog.create({ data: { action: input, targetType: 'Probe', result: 'SUCCESS' } })
    ),
    scheduleWrite: publicProcedure.input(z.string()).query(({ input, ctx }) => {
      // `.then`: a PrismaPromise runs only when awaited; a refusal would surface as an unhandled rejection.
      setTimeout(() => void ctx.prisma.brand.create({ data: brandData(input) }).then(), 20);
      return 'scheduled';
    }),
  });
  const caller = () => probe.createCaller(createTestContext(null));

  it('refuses a write made after an await, and writes nothing', async () => {
    const name = marker();
    await expect(caller().createBrand(name)).rejects.toThrow(READ_ONLY);
    expect(await brandsNamed(name)).toBe(0);
  });

  it('refuses writes inside an interactive or a batch transaction', async () => {
    const name = marker();
    await expect(caller().interactiveTransaction(name)).rejects.toThrow(READ_ONLY);
    await expect(caller().batchTransaction(name)).rejects.toThrow(READ_ONLY);
    expect(await brandsNamed(name)).toBe(0);
  });

  it('refuses a raw write, even one that returns rows, and every $executeRaw', async () => {
    const name = marker();
    await expect(caller().insertReturning(name)).rejects.toThrow(READ_ONLY);
    await expect(caller().executeRaw()).rejects.toThrow(READ_ONLY);
    await expect(caller().insertUnsafe(name)).rejects.toThrow(READ_ONLY);
    expect(await brandsNamed(name)).toBe(0);
  });

  it('lets raw reads through, a quoted "updatedAt" and a row lock included', async () => {
    await expect(caller().rawRead()).resolves.toEqual([expect.objectContaining({ n: expect.any(Number) })]);
    await expect(caller().rawReadLocked()).resolves.toBeDefined();
    // `$queryRawUnsafe`: how `packages/nav` reads the NAV replica.
    await expect(caller().rawReadUnsafe()).resolves.toEqual([expect.objectContaining({ n: expect.any(Number) })]);
  });

  it('lets logAudit record the read, and no other write to the audit log', async () => {
    const action = `PROBE_${randomUUID().substring(0, 8)}`;
    await caller().audit(action);
    await expect(caller().auditDirect(action)).rejects.toThrow(READ_ONLY);
    expect(await prisma.auditLog.count({ where: { action } })).toBe(1);
  });

  it('leaves mutations alone, concurrent with a refused query too', async () => {
    const refused = marker();
    const written = marker();

    const [query, mutation] = await Promise.allSettled([caller().createBrand(refused), caller().createBrandMutation(written)]);

    expect(query.status).toBe('rejected');
    expect(mutation.status).toBe('fulfilled');
    expect(await brandsNamed(written)).toBe(1);
    expect(await brandsNamed(refused)).toBe(0);
  });

  it('does not outlive the query: work scheduled in it writes once the query is over', async () => {
    const name = marker();
    await caller().scheduleWrite(name);
    await vi.waitFor(async () => expect(await brandsNamed(name)).toBe(1));
  });

  it('holds in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const name = marker();
    await expect(caller().createBrand(name)).rejects.toThrow(READ_ONLY);
    expect(await brandsNamed(name)).toBe(0);
  });
});
