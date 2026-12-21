/**
 * Paged lists hand back every row exactly once, in order (#108): a walk page by page returns what one
 * page holding everything returns. Rows that tie on the sort value across a page boundary, and a
 * cursor row deleted between two pages, must change neither. The cursor lists (brands, seasons,
 * vendors, backups, notifications) are keyset paged; the offset lists (users, audit log) break ties by id.
 */

import { randomUUID } from 'crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import type { PrismaClient } from '@luke/db';

import { rateLimitStore } from '../src/lib/ratelimit';

import { createCallerAs, createCallerWithSession, createTestUser, setupTestDb } from './helpers';

let prisma: PrismaClient;

beforeEach(async () => {
  prisma = await setupTestDb();
  rateLimitStore.clear();
});

type Page = { items: Array<{ id: string }>; nextCursor: string | null; hasMore: boolean };
type Admin = Awaited<ReturnType<typeof createCallerAs>>;

/** Every id of a cursor list from `cursor` on, page after page. */
async function walk(page: (cursor?: string) => Promise<Page>, cursor?: string): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < 100; i++) {
    const p = await page(cursor);
    ids.push(...p.items.map(x => x.id));
    if (!p.nextCursor) return ids;
    cursor = p.nextCursor;
  }
  throw new Error('the walk did not end');
}

const SAME_INSTANT = new Date('2026-06-01T08:00:00.000Z');
const uid = () => randomUUID().slice(0, 6).toUpperCase();

/**
 * Each cursor list: `seed` writes five rows that tie on the sort value where the column allows it
 * (a season's code is unique) and returns the tag `page` filters on; `remove` deletes one row.
 */
const LISTS: Array<{
  name: string;
  seed: () => Promise<string>;
  page: (admin: Admin, tag: string, input: { limit: number; cursor?: string }) => Promise<Page>;
  remove: (id: string) => Promise<unknown>;
}> = [
  {
    name: 'brand.list',
    seed: async () => {
      const tag = uid();
      const data = Array.from({ length: 5 }, (_, i) => ({ code: `PG${tag}${i}`, name: `PG ${tag} ${i}`, updatedAt: SAME_INSTANT }));
      await prisma.brand.createMany({ data });
      return tag;
    },
    page: (admin, tag, input) => admin.brand.list({ search: tag, ...input }),
    remove: id => prisma.brand.delete({ where: { id } }),
  },
  {
    name: 'season.list',
    seed: async () => {
      const tag = uid();
      await prisma.season.createMany({ data: Array.from({ length: 5 }, (_, i) => ({ code: `S${tag}${i}`, name: `Season ${tag} ${i}`, year: 2030 })) });
      return tag;
    },
    page: (admin, tag, input) => admin.season.list({ search: tag, ...input }),
    remove: id => prisma.season.delete({ where: { id } }),
  },
  {
    name: 'vendors.list',
    seed: async () => {
      const tag = `Same ${uid()}`;
      await prisma.vendor.createMany({ data: Array.from({ length: 5 }, () => ({ name: tag })) });
      return tag;
    },
    page: (admin, tag, input) => admin.vendors.list({ search: tag, ...input }),
    remove: id => prisma.vendor.delete({ where: { id } }),
  },
  {
    name: 'maintenance.backup.list',
    seed: async () => {
      const data = Array.from({ length: 5 }, (_, i) => ({
        filename: `u3-${i}.enc`,
        scope: 'DB' as const,
        trigger: 'MANUAL' as const,
        status: 'COMPLETED' as const,
        createdAt: SAME_INSTANT,
      }));
      await prisma.backupRecord.createMany({ data });
      return '';
    },
    page: (admin, _tag, input) => admin.maintenance.backup.list(input),
    remove: id => prisma.backupRecord.delete({ where: { id } }),
  },
];

describe.each(LISTS)('$name', ({ seed, page, remove }) => {
  it('walks every row once, ties on the sort value included', async () => {
    const admin = await createCallerAs('admin');
    const tag = await seed();
    const all = (await page(admin, tag, { limit: 100 })).items.map(r => r.id);

    expect(all).toHaveLength(5);
    expect(await walk(cursor => page(admin, tag, { limit: 2, cursor }))).toEqual(all);
  });

  it('goes on past a cursor row deleted between two pages', async () => {
    const admin = await createCallerAs('admin');
    const tag = await seed();
    const all = (await page(admin, tag, { limit: 100 })).items.map(r => r.id);

    const first = await page(admin, tag, { limit: 2 });
    const cursorRow = first.items[first.items.length - 1].id;
    await remove(cursorRow);
    const rest = await walk(cursor => page(admin, tag, { limit: 2, cursor }), first.nextCursor ?? undefined);

    expect([...first.items.map(r => r.id), ...rest]).toEqual(all);
  });

  it('says whether more pages follow, and refuses a fractional page size', async () => {
    const admin = await createCallerAs('admin');
    const tag = await seed();
    const first = await page(admin, tag, { limit: 3 });
    const last = await page(admin, tag, { limit: 3, cursor: first.nextCursor ?? undefined });

    expect([first.hasMore, last.hasMore, last.nextCursor]).toEqual([true, false, null]);
    await expect(page(admin, tag, { limit: 2.5 })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

describe('me.loginHistory', () => {
  it('refuses a fractional page size as BAD_REQUEST, not a server error', async () => {
    const { session } = await createTestUser('viewer');
    await expect(createCallerWithSession(session).me.loginHistory({ limit: 2.5 })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

describe('brand.list', () => {
  it('keeps the search and active filters while paging', async () => {
    const admin = await createCallerAs('admin');
    const tag = uid();
    await prisma.brand.createMany({
      data: [
        ...Array.from({ length: 5 }, (_, i) => ({ code: `ALPHA${tag}${i}`, name: `Alpha ${tag} ${i}`, isActive: i !== 0 })),
        ...Array.from({ length: 3 }, (_, i) => ({ code: `BETA${tag}${i}`, name: `Beta ${tag} ${i}` })),
      ],
    });

    const input = { search: `ALPHA${tag}` } as const; // active only, the default
    const all = (await admin.brand.list({ ...input, limit: 100 })).items.map(b => b.id);
    expect(all).toHaveLength(4);
    expect(await walk(cursor => admin.brand.list({ ...input, limit: 2, cursor }))).toEqual(all);
  });
});

// Soft delete pattern (CLAUDE.md, #359): the season list holds the active rows unless an administration
// view asks for every row with `includeInactive`; an absent filter used to list the retired ones too.
// `brand.list` is held to it in brand.integration.spec.ts.
describe('season.list', () => {
  it('lists the active seasons by default, every season with includeInactive', async () => {
    const admin = await createCallerAs('admin');
    const tag = uid();
    await prisma.season.createMany({ data: [true, false].map((isActive, i) => ({ code: `SD${tag}${i}`, name: `SD ${tag} ${i}`, year: 2030, isActive })) });
    const codes = async (includeInactive?: boolean) =>
      (await admin.season.list({ search: `SD${tag}`, includeInactive })).items.map(s => s.code).sort();

    expect(await codes()).toEqual([`SD${tag}0`]);
    expect(await codes(true)).toEqual([`SD${tag}0`, `SD${tag}1`]);
  });
});

describe('notifications.list', () => {
  it('walks notifications created in the same millisecond once each', async () => {
    const { session } = await createTestUser('viewer');
    const caller = createCallerWithSession(session);
    await prisma.notification.createMany({
      data: Array.from({ length: 5 }, (_, i) => ({
        userId: session.user.id,
        category: 'SYSTEM' as const,
        title: `T${i}`,
        message: 'm',
        createdAt: SAME_INSTANT,
      })),
    });

    const all = (await caller.notifications.list({ limit: 50 })).items.map(n => n.id);
    expect(all).toHaveLength(5);
    expect(await walk(cursor => caller.notifications.list({ limit: 2, cursor }))).toEqual(all);
  });
});

describe('offset lists break ties by id', () => {
  it.each(['lastName', 'createdAt', 'provider'] as const)('users.list sorted by %s', async sortBy => {
    const admin = await createCallerAs('admin');
    const tag = uid().toLowerCase();
    const lastName = `Pari${tag}`;
    const users = await prisma.user.createManyAndReturn({
      data: Array.from({ length: 5 }, (_, i) => ({
        timezone: 'Europe/Rome',
        email: `tie-${tag}-${i}@test.com`,
        username: `tie-${tag}-${i}`,
        firstName: 'Tie',
        lastName,
        role: 'viewer' as const,
        isActive: true,
        createdAt: SAME_INSTANT,
      })),
      select: { id: true },
    });

    const seen: string[] = [];
    for (let page = 1; page <= 3; page++) {
      const r = await admin.users.list({ search: `tie-${tag}`, sortBy, sortOrder: 'asc', page, limit: 2 });
      seen.push(...r.users.map(u => u.id));
    }
    expect(seen).toEqual(users.map(u => u.id).sort());
  });

  it('auditLog.list', async () => {
    const admin = await createCallerAs('admin');
    const action = `U3_TIE_${uid()}`;
    const rows = await prisma.auditLog.createManyAndReturn({
      data: Array.from({ length: 5 }, () => ({ action, targetType: 'Test', result: 'SUCCESS', createdAt: SAME_INSTANT })),
      select: { id: true },
    });

    const seen: string[] = [];
    for (let page = 1; page <= 3; page++) {
      seen.push(...(await admin.auditLog.list({ action, page, limit: 2 })).items.map(i => i.id));
    }
    expect(seen).toEqual(rows.map(r => r.id).sort().reverse());
  });
});
