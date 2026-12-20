/**
 * Option sources that hand back the whole set (#252): pickers and filters list every value, never
 * the first page of a paged list. Record-based brand filters (calendar, saturation heatmap) list the
 * active brands the user may see plus the retired ones present in the season's records, marked
 * (CLAUDE.md, soft delete pattern).
 */

import { randomUUID } from 'crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import type { PrismaClient } from '@luke/db';

import { rateLimitStore } from '../src/lib/ratelimit';

import { createCallerAs, createCallerWithSession, createTestUser, grantEditor, setupTestDb } from './helpers';
import { grantBrandAccess } from './helpers/calendarFixture';

let prisma: PrismaClient;

beforeEach(async () => {
  prisma = await setupTestDb();
  rateLimitStore.clear();
});

const uid = () => randomUUID().slice(0, 6).toUpperCase();

/** Users for the option tests: `n` approved, plus one inactive and one pending, all tagged. */
async function seedUsers(n: number) {
  const tag = uid().toLowerCase();
  const user = (i: number | string, extra: { isActive?: boolean; pendingApproval?: boolean } = {}) => ({
    timezone: 'Europe/Rome',
    email: `opt-${tag}-${i}@test.com`,
    username: `opt-${tag}-${i}`,
    firstName: 'Opt',
    lastName: `L${String(i).padStart(3, '0')}`,
    role: 'viewer' as const,
    isActive: true,
    ...extra,
  });
  await prisma.user.createMany({ data: Array.from({ length: n }, (_, i) => user(i)) });
  const inactive = await prisma.user.create({ data: user('inactive', { isActive: false }) });
  const pending = await prisma.user.create({ data: user('pending', { isActive: false, pendingApproval: true }) });
  return { tag, user, inactive, pending, mine: <T extends { username: string }>(list: T[]) => list.filter(u => u.username.startsWith(`opt-${tag}-`)) };
}

describe('users.listOptions', () => {
  it('offers every approved user, past a page, as a person reference', async () => {
    const admin = await createCallerAs('admin');
    const s = await seedUsers(101);

    const mine = s.mine(await admin.users.listOptions());

    expect(mine).toHaveLength(101);
    expect(mine.some(u => u.id === s.inactive.id || u.id === s.pending.id)).toBe(false);
    expect(Object.keys(mine[0]).sort()).toEqual(['firstName', 'id', 'lastName', 'username']);
  });

  it('needs users:read', async () => {
    const editor = await createCallerAs('editor');
    await expect(editor.users.listOptions()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('auditLog.actorOptions', () => {
  it('lists the approved users and every past actor, the inactive ones marked', async () => {
    const admin = await createCallerAs('admin');
    const s = await seedUsers(101);
    const retired = await prisma.user.create({ data: s.user('retired', { isActive: false }) });
    await prisma.auditLog.create({ data: { actorId: retired.id, action: 'U3_ACTOR', targetType: 'Test', result: 'SUCCESS' } });

    const mine = s.mine(await admin.auditLog.actorOptions());

    expect(mine).toHaveLength(102);
    expect(mine.find(u => u.id === retired.id)?.isActive).toBe(false);
    expect(mine.some(u => u.id === s.inactive.id || u.id === s.pending.id)).toBe(false);
    expect(Object.keys(mine[0]).sort()).toEqual(['firstName', 'id', 'isActive', 'lastName', 'username']);
  });

  it('needs audit:read_all, and marks account status only beside users:read', async () => {
    await expect((await createCallerAs('editor')).auditLog.actorOptions()).rejects.toMatchObject({ code: 'FORBIDDEN' });

    grantEditor('audit:read_all');
    const s = await seedUsers(1);
    const mine = s.mine(await (await createCallerAs('editor')).auditLog.actorOptions());
    expect(mine.map(u => u.isActive)).toEqual([null]);
  });
});

describe('record-based brand filters', () => {
  /**
   * A season and four brands: active with records, active without, retired with records, retired
   * without. `record` makes the record the filter reads for one brand.
   */
  async function seed(record: (brandId: string, seasonId: string) => Promise<unknown>) {
    const tag = uid();
    const season = await prisma.season.create({ data: { code: `F${tag}`, name: `Season ${tag}`, year: 2031 } });
    const brand = (code: string, isActive: boolean) =>
      prisma.brand.create({ data: { code: `${code}${tag}`, name: `${code} ${tag}`, isActive } });
    const [activeWith, activeWithout, retiredWith, retiredWithout] = await Promise.all([
      brand('AW', true),
      brand('AO', true),
      brand('RW', false),
      brand('RO', false),
    ]);
    await record(activeWith.id, season.id);
    await record(retiredWith.id, season.id);
    return { tag, seasonId: season.id, activeWith, activeWithout, retiredWith, retiredWithout };
  }

  const calendarRecord = (brandId: string, seasonId: string) => prisma.seasonCalendar.create({ data: { brandId, seasonId } });
  const layoutRecord = (brandId: string, seasonId: string) => prisma.collectionLayout.create({ data: { brandId, seasonId } });
  const FILTERS = [
    ['seasonCalendar.filterBrands', calendarRecord, (c: Caller, seasonId: string) => c.seasonCalendar.filterBrands({ seasonId })],
    ['phaseAlert.heatmapBrands', layoutRecord, (c: Caller, seasonId: string) => c.phaseAlert.heatmapBrands({ seasonId })],
  ] as const;

  it.each(FILTERS)('%s: active brands and the retired ones with records, marked', async (_name, record, read) => {
    const s = await seed(record);
    // Unrestricted: the team-scoped case is the next test.
    const admin = await createCallerAs('admin');

    const listed = (await read(admin, s.seasonId)).filter(b => b.code.endsWith(s.tag));

    expect(listed.map(b => [b.id, b.isActive]).sort()).toEqual(
      [
        [s.activeWith.id, true],
        [s.activeWithout.id, true],
        [s.retiredWith.id, false],
      ].sort(),
    );
    expect(Object.keys(listed[0]).sort()).toEqual(['code', 'id', 'isActive', 'name']);
  });

  it.each(FILTERS)('%s: only the brands of the user’s teams', async (_name, record, read) => {
    const s = await seed(record);
    const { user, session } = await createTestUser('editor');
    await grantBrandAccess(prisma, { brandIds: [s.retiredWith.id], userIds: [user.id] });

    const listed = await read(createCallerWithSession(session), s.seasonId);
    expect(listed.map(b => b.id)).toEqual([s.retiredWith.id]);
  });
});

describe('phaseAlert.saturationHeatmap', () => {
  it('reads every brand the user may see when no brand is chosen, past a hundred', async () => {
    const admin = await createCallerAs('admin');
    const tag = uid();
    const season = await prisma.season.create({ data: { code: `H${tag}`, name: `Season ${tag}`, year: 2031 } });
    await prisma.brand.createMany({
      data: Array.from({ length: 101 }, (_, i) => ({ code: `H${tag}${i}`, name: `H ${tag} ${i}` })),
    });

    await expect(admin.phaseAlert.saturationHeatmap({ seasonId: season.id })).resolves.toEqual([]);
  });
});

type Caller = Awaited<ReturnType<typeof createCallerAs>>;
