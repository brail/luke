/**
 * The planning wizard's session lock (`editLock`). A lock has one holder: acquiring and renewing
 * carry that condition in their writes, so a transaction waiting on another one rechecks it against
 * what that one committed. Each race holds a transaction open at the point it matters
 * (`whileHeld`), and asserts the final state along with the outcome.
 *
 * The lock holds until a guarded write commits (#305): a write checks it first in its transaction under
 * the entity's advisory key, shared; an acquire takes the key exclusive, retrying for a bounded time
 * rather than queueing, so it never holds up the writes after it. A renew takes no key.
 */

import { randomUUID } from 'crypto';

import { Client } from 'pg';
import { beforeEach, describe, expect, expectTypeOf, it } from 'vitest';

import { COLLECTION_STATUS } from '@luke/core';
import type { LockEntityType, Prisma, PrismaClient } from '@luke/db';

import { inLayoutTransaction } from '../src/services/collectionLayout.service';
import {
  acquireLocks,
  assertUnlocked,
  EDIT_LOCK_NAMESPACE,
  EDIT_LOCK_TAKE_WAIT_MS,
  editLockKey,
  releaseLocks,
  renewLocks,
  exemptTransaction,
  type EditLockTx,
  type GuardedTx,
} from '../src/services/editLock.service';

import { createCallerWithSession, createTestUser, grantBrandAccess, setupTestDb } from './helpers';
import { createBrandAndSeason, createCalendarFixture, createTestEvent, createTestTemplate, expectedOf } from './helpers/calendarFixture';
import { holdRow, waitUntilBlockedOn, whileHeld } from './helpers/heldTransaction';

import type { UserSession } from '../src/lib/auth';

const HOUR_MS = 3_600_000;
const FUTURE = () => new Date(Date.now() + HOUR_MS);
const PAST = () => new Date(Date.now() - HOUR_MS);

let prisma: PrismaClient;
let alice: string;
let bob: string;

const target = (entityId: string = randomUUID()) => ({ entityType: 'COLLECTION_LAYOUT' as const, entityId });

const seedLock = (entityId: string, lockedByUserId: string, expiresAt: Date, entityType: LockEntityType = 'COLLECTION_LAYOUT') =>
  prisma.editLock.create({ data: { entityType, entityId, lockedByUserId, expiresAt } });

const holderOf = async (entityId: string) =>
  (await prisma.editLock.findFirst({ where: { entityId } }))?.lockedByUserId;

/** A held transaction taking the lock for `userId`, whether or not a row is there yet. */
const takeLock = (holder: Client, entityId: string, userId: string) =>
  holder.query(
    `INSERT INTO edit_locks (id, "entityType", "entityId", "lockedByUserId", "expiresAt")
     VALUES ($1, 'COLLECTION_LAYOUT', $2, $3, now() + interval '1 hour')
     ON CONFLICT ("entityType", "entityId")
     DO UPDATE SET "lockedByUserId" = EXCLUDED."lockedByUserId", "expiresAt" = EXCLUDED."expiresAt"`,
    [randomUUID(), entityId, userId]
  );

beforeEach(async () => {
  prisma = await setupTestDb();
  const [a, b] = await Promise.all([createTestUser('editor'), createTestUser('editor')]);
  alice = a.user.id;
  bob = b.user.id;
});

describe('acquireLocks', () => {
  it('takes a free lock and returns it with its expiry', async () => {
    const lock = target();

    const [acquired] = await acquireLocks([lock], alice, prisma);

    expect(acquired).toMatchObject({ ...lock, lockedByUserId: alice });
    expect(acquired!.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('lets the holder acquire again, pushing the expiry out', async () => {
    const lock = target();
    await seedLock(lock.entityId, alice, new Date(Date.now() + 1000));

    const [acquired] = await acquireLocks([lock], alice, prisma);

    expect(acquired!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 1000);
  });

  it('refuses a lock another user holds', async () => {
    const lock = target();
    await seedLock(lock.entityId, alice, FUTURE());

    await expect(acquireLocks([lock], bob, prisma)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await holderOf(lock.entityId)).toBe(alice);
  });

  it('takes over an expired lock', async () => {
    const lock = target();
    await seedLock(lock.entityId, alice, PAST());

    await acquireLocks([lock], bob, prisma);

    expect(await holderOf(lock.entityId)).toBe(bob);
  });

  it('takes all or nothing', async () => {
    const [free, held] = [target(), target()];
    await seedLock(held.entityId, alice, FUTURE());

    await expect(acquireLocks([free, held], bob, prisma)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(acquireLocks([held, free], bob, prisma)).rejects.toMatchObject({ code: 'CONFLICT' });

    expect(await holderOf(free.entityId)).toBeUndefined();
  });

  it('takes a repeated entity once', async () => {
    const lock = target();

    const acquired = await acquireLocks([lock, lock], alice, prisma);

    expect(acquired).toHaveLength(1);
  });
});

describe('renewLocks', () => {
  it('pushes out the expiry of a lock the caller holds', async () => {
    const lock = target();
    await seedLock(lock.entityId, alice, new Date(Date.now() + 1000));

    const [renewed] = await renewLocks([lock], alice, prisma);

    expect(renewed!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 1000);
  });

  it.each([
    ['absent', async () => undefined],
    ['expired', (id: string) => seedLock(id, alice, PAST())],
    ['held by another user', (id: string) => seedLock(id, bob, FUTURE())],
  ])('refuses a lock that is %s', async (_state, seed) => {
    const lock = target();
    await seed(lock.entityId);

    await expect(renewLocks([lock], alice, prisma)).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('renews all or nothing', async () => {
    const [own, lost] = [target(), target()];
    const original = new Date(Date.now() + 1000);
    await seedLock(own.entityId, alice, original);

    await expect(renewLocks([own, lost], alice, prisma)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(renewLocks([lost, own], alice, prisma)).rejects.toMatchObject({ code: 'CONFLICT' });

    const stored = await prisma.editLock.findUniqueOrThrow({ where: { entityType_entityId: own } });
    expect(stored.expiresAt).toEqual(original);
  });
});

describe('releaseLocks', () => {
  it('accepts a repeated entity', async () => {
    const lock = target();
    await seedLock(lock.entityId, alice, FUTURE());

    await releaseLocks([lock, lock], alice, prisma);

    expect(await holderOf(lock.entityId)).toBeUndefined();
  });

  it('releases only what the caller holds', async () => {
    const [own, other] = [target(), target()];
    await Promise.all([seedLock(own.entityId, alice, FUTURE()), seedLock(other.entityId, bob, FUTURE())]);

    await releaseLocks([own, other], alice, prisma);

    expect(await holderOf(own.entityId)).toBeUndefined();
    expect(await holderOf(other.entityId)).toBe(bob);
  });
});

describe('races', () => {
  it('acquire waiting on a first acquire of a free lock is refused', async () => {
    const lock = target();

    const outcome = await whileHeld(
      holder => takeLock(holder, lock.entityId, alice),
      () => acquireLocks([lock], bob, prisma)
    );

    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT' } });
    expect(await holderOf(lock.entityId)).toBe(alice);
  });

  it('acquire by the same user waiting on a first acquire succeeds: two tabs, one holder', async () => {
    const lock = target();

    const outcome = await whileHeld(
      holder => takeLock(holder, lock.entityId, alice),
      () => acquireLocks([lock], alice, prisma)
    );

    expect(outcome).toMatchObject({ status: 'fulfilled', value: [{ lockedByUserId: alice }] });
  });

  it('acquire waiting on a takeover of an expired lock is refused', async () => {
    const lock = target();
    const { user } = await createTestUser('editor');
    await seedLock(lock.entityId, user.id, PAST());

    const outcome = await whileHeld(
      holder => takeLock(holder, lock.entityId, alice),
      () => acquireLocks([lock], bob, prisma)
    );

    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT' } });
    expect(await holderOf(lock.entityId)).toBe(alice);
  });

  it('renew waiting on a takeover is refused, and does not extend the new lock', async () => {
    const lock = target();
    await seedLock(lock.entityId, bob, FUTURE());
    const takenUntil = new Date(Date.now() + 2 * HOUR_MS);

    const outcome = await whileHeld(
      holder =>
        holder.query(
          `UPDATE edit_locks SET "lockedByUserId" = $2, "expiresAt" = $3::timestamp WHERE "entityId" = $1`,
          [lock.entityId, alice, takenUntil.toISOString()]
        ),
      () => renewLocks([lock], bob, prisma)
    );

    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT' } });
    const stored = await prisma.editLock.findUniqueOrThrow({ where: { entityType_entityId: lock } });
    expect(stored).toMatchObject({ lockedByUserId: alice, expiresAt: takenUntil });
  });

  it('acquires in one order whatever the request: a reversed request waits on the first entity', async () => {
    const [first, second] = [randomUUID(), randomUUID()].sort();

    // The held transaction takes the first, then the second. In request order the other would hold
    // the second by then and deadlock; in sorted order it waits on the first with nothing written.
    const outcome = await whileHeld(
      holder => takeLock(holder, first!, alice),
      () => acquireLocks([target(second), target(first)], bob, prisma),
      holder => takeLock(holder, second!, alice)
    );

    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT' } });
    expect(await holderOf(first!)).toBe(alice);
    expect(await holderOf(second!)).toBe(alice);
  });
});

describe('editLock router: the target has to be in the caller`s brands', () => {
  async function editorOutside() {
    const fixture = await createCalendarFixture(prisma);
    const { user, session } = await createTestUser('editor');
    return { fixture, user, session, calendar: { entityType: 'SEASON_CALENDAR' as const, entityId: fixture.calendarId } };
  }

  it('refuses acquiring and renewing outside them', async () => {
    const { session, calendar } = await editorOutside();
    const caller = createCallerWithSession(session);

    await expect(caller.editLock.acquireMany({ entities: [calendar] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(caller.editLock.renew({ entities: [calendar] })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(await holderOf(calendar.entityId)).toBeUndefined();
  });

  it('lets a caller with access, and an admin, acquire, renew and release', async () => {
    const { fixture, user, session, calendar } = await editorOutside();
    await grantBrandAccess(prisma, { brandIds: [fixture.brandId], userIds: [user.id], label: 'Lock' });
    const admin = await createTestUser('admin');

    for (const current of [session, admin.session]) {
      const locks = createCallerWithSession(current).editLock;
      await expect(locks.acquireMany({ entities: [calendar] })).resolves.toHaveLength(1);
      await expect(locks.renew({ entities: [calendar] })).resolves.toHaveLength(1);
      await expect(locks.release({ entities: [calendar] })).resolves.toEqual({ success: true });
    }
  });

  it('refuses a target that does not exist, writing nothing', async () => {
    const admin = await createTestUser('admin');
    const fixture = await createCalendarFixture(prisma);
    const entities = [
      { entityType: 'SEASON_CALENDAR' as const, entityId: fixture.calendarId },
      target(),
    ];

    await expect(
      createCallerWithSession(admin.session).editLock.acquireMany({ entities })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    expect(await holderOf(fixture.calendarId)).toBeUndefined();
  });
});

// ─── #305: the lock holds until the guarded write commits ────────────────────

type Entity = { entityType: LockEntityType; entityId: string };
const calendarOf = (entityId: string): Entity => ({ entityType: 'SEASON_CALENDAR', entityId });
const layoutOf = (entityId: string): Entity => ({ entityType: 'COLLECTION_LAYOUT', entityId });

/** An acquire in flight, for `whileHeld`: the entity's key exclusive, then its lock row for `userId`, uncommitted. */
const acquiring = (entity: Entity, userId: string) => async (holder: Client) => {
  await holder.query('SELECT pg_advisory_xact_lock($1::int, hashtext($2))', [EDIT_LOCK_NAMESPACE, editLockKey(entity)]);
  await holder.query(
    `INSERT INTO edit_locks (id, "entityType", "entityId", "lockedByUserId", "expiresAt")
     VALUES ($1, $2::"LockEntityType", $3, $4, now() + interval '1 hour')`,
    [randomUUID(), entity.entityType, entity.entityId, userId]
  );
};

/** Guarded writes in flight, for `whileHeld`: the entities' keys shared, as `assertUnlocked` takes them. */
const writing = (...entities: Entity[]) => (holder: Client) =>
  holder.query('SELECT pg_advisory_xact_lock_shared($1::int, hashtext(n)) FROM unnest($2::text[]) AS n', [
    EDIT_LOCK_NAMESPACE,
    entities.map(editLockKey),
  ]);

const settle = <T>(p: Promise<T>): Promise<PromiseSettledResult<T>> =>
  p.then(value => ({ status: 'fulfilled', value }) as const, reason => ({ status: 'rejected', reason }) as const);

/** Whether `p` is still pending once `ms` have passed: an acquire or renew that retries waits without blocking anyone. */
async function pendingAfter(p: Promise<unknown>, ms = 300): Promise<boolean> {
  let settled = false;
  const mark = () => { settled = true; };
  p.then(mark, mark);
  await new Promise(resolve => setTimeout(resolve, ms));
  return !settled;
}

/** Runs `body` with a raw connection whose transaction is open, rolled back and closed at the end. */
async function withHolder<T>(body: (holder: Client) => Promise<T>): Promise<T> {
  const holder = new Client({ connectionString: process.env.TEST_DATABASE_URL });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    return await body(holder);
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
  }
}

describe('guarded writes hold the lock until they commit', () => {
  let admin: UserSession;
  const asAdmin = () => createCallerWithSession(admin);

  beforeEach(async () => {
    admin = (await createTestUser('admin')).session;
  });

  /** A calendar with one event, which the admin can write. */
  async function calendarWithEvent(prefix = 'LKC') {
    const fixture = await createCalendarFixture(prisma, { prefix });
    const event = await prisma.calendarEvent.create({
      data: { calendarId: fixture.calendarId, planningGroupId: fixture.planningGroupId, title: 'Evento', startAt: new Date('2099-03-01T09:00:00Z') },
    });
    return { fixture, event };
  }

  const rowInput = (groupId: string, line: string) => ({
    groupId, gender: 'MAN' as const, line, status: COLLECTION_STATUS[0], productCategory: 'TEST', skuForecast: null, qtyForecast: null,
  });

  /** A layout with a group and `rows` rows, written through the procedures. */
  async function layoutWithRows(rows = 1, prefix = 'LKL') {
    const { brandId, seasonId } = await createBrandAndSeason(prisma, prefix);
    const layout = await prisma.collectionLayout.create({ data: { brandId, seasonId, availableGenders: ['MAN'] } });
    const group = await asAdmin().collectionLayout.groups.create({ collectionLayoutId: layout.id, data: { name: 'Gruppo' } });
    const created = [];
    for (let i = 0; i < rows; i++) created.push(await asAdmin().collectionLayout.rows.create(rowInput(group.id, `Riga ${i}`)));
    return { brandId, seasonId, layoutId: layout.id, groupId: group.id, rows: created };
  }

  it('an acquire waits for a guarded write in flight, which commits first', async () => {
    const { layoutId, rows: [row] } = await layoutWithRows();

    await withHolder(async holder => {
      // The write takes its key, then waits on its row, held here.
      await holdRow('collection_layout_rows', row!.id)(holder);
      const { rows: [self] } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const write = settle(asAdmin().collectionLayout.rows.update({ rowId: row!.id, data: { line: 'Salvata' } }));
      await waitUntilBlockedOn(holder, self!.pid);
      const acquire = settle(acquireLocks([layoutOf(layoutId)], alice, prisma));
      expect(await pendingAfter(acquire)).toBe(true);

      await holder.query('COMMIT');
      expect(await write).toMatchObject({ status: 'fulfilled' });
      expect(await acquire).toMatchObject({ status: 'fulfilled' });
    });

    expect(await prisma.collectionLayoutRow.findUniqueOrThrow({ where: { id: row!.id } })).toMatchObject({ line: 'Salvata' });
    expect(await holderOf(layoutId)).toBe(alice);
  });

  type Case = { entity: Entity; write: () => Promise<unknown>; unchanged: () => Promise<void> };
  const cases: [string, () => Promise<Case>][] = [
    ['cancelMilestone', async () => {
      const { fixture, event } = await calendarWithEvent();
      return {
        entity: calendarOf(fixture.calendarId),
        write: () => asAdmin().seasonCalendar.cancelMilestone({ id: event.id, reason: 'prova' }),
        unchanged: async () => expect((await prisma.calendarEvent.findUniqueOrThrow({ where: { id: event.id } })).cancelledAt).toBeNull(),
      };
    }],
    ['updateMilestone', async () => {
      const { fixture, event } = await calendarWithEvent();
      const expected = await expectedOf(prisma, event.id);
      return {
        entity: calendarOf(fixture.calendarId),
        write: () => asAdmin().seasonCalendar.updateMilestone({ id: event.id, data: { title: 'Rinominato' }, expected }),
        unchanged: async () => expect((await prisma.calendarEvent.findUniqueOrThrow({ where: { id: event.id } })).title).toBe('Evento'),
      };
    }],
    ['rows.update', async () => {
      const { layoutId, rows: [row] } = await layoutWithRows();
      return {
        entity: layoutOf(layoutId),
        write: () => asAdmin().collectionLayout.rows.update({ rowId: row!.id, data: { line: 'Cambiata' } }),
        unchanged: async () => expect((await prisma.collectionLayoutRow.findUniqueOrThrow({ where: { id: row!.id } })).line).toBe('Riga 0'),
      };
    }],
    ['rows.reorder', async () => {
      const { layoutId, groupId, rows } = await layoutWithRows(2);
      return {
        entity: layoutOf(layoutId),
        write: () => asAdmin().collectionLayout.rows.reorder({ groupId, orderedIds: rows.map(r => r.id).reverse() }),
        unchanged: async () => expect(
          (await prisma.collectionLayoutRow.findMany({ where: { groupId }, orderBy: { order: 'asc' } })).map(r => r.id)
        ).toEqual(rows.map(r => r.id)),
      };
    }],
    ['groups.update', async () => {
      const { layoutId, groupId } = await layoutWithRows(0);
      return {
        entity: layoutOf(layoutId),
        write: () => asAdmin().collectionLayout.groups.update({ groupId, data: { name: 'Rinominato' } }),
        unchanged: async () => expect((await prisma.collectionGroup.findUniqueOrThrow({ where: { id: groupId } })).name).toBe('Gruppo'),
      };
    }],
    ['rows.setCompleted with a phase', async () => {
      const { layoutId, rows: [row] } = await layoutWithRows();
      return {
        entity: layoutOf(layoutId),
        write: () => asAdmin().collectionLayout.rows.setCompleted({ rowId: row!.id, completed: false, note: 'prova', phaseId: randomUUID() }),
        unchanged: async () => expect(await prisma.collectionLayoutRow.findUniqueOrThrow({ where: { id: row!.id } })).toMatchObject({ phaseId: null, completedAt: null }),
      };
    }],
    ['rows.create', async () => {
      const { layoutId, groupId } = await layoutWithRows(0);
      return {
        entity: layoutOf(layoutId),
        write: () => asAdmin().collectionLayout.rows.create(rowInput(groupId, 'Nuova')),
        unchanged: async () => expect(await prisma.collectionLayoutRow.count({ where: { groupId } })).toBe(0),
      };
    }],
    ['copyFromSeason onto an existing target', async () => {
      const source = await layoutWithRows(1, 'LKS');
      const target = await createBrandAndSeason(prisma, 'LKT');
      const targetLayout = await prisma.collectionLayout.create({ data: { brandId: target.brandId, seasonId: target.seasonId } });
      return {
        entity: layoutOf(targetLayout.id),
        write: () => asAdmin().collectionLayout.copyFromSeason({
          fromBrandId: source.brandId, fromSeasonId: source.seasonId, toBrandId: target.brandId, toSeasonId: target.seasonId,
        }),
        unchanged: async () => expect(await prisma.collectionGroup.count({ where: { collectionLayoutId: targetLayout.id } })).toBe(0),
      };
    }],
  ];

  it.each(cases)('%s waits for an acquire in flight, then is refused, writing nothing', async (_name, setup) => {
    const { entity, write, unchanged } = await setup();

    const outcome = await whileHeld(acquiring(entity, alice), write);

    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT' } });
    await unchanged();
  });

  it('a delete over two calendars is refused while either is being acquired, deleting neither event', async () => {
    const [a, b] = [await calendarWithEvent('LKA'), await calendarWithEvent('LKB')];
    const ids = [a.event.id, b.event.id];

    for (const calendarId of [a.fixture.calendarId, b.fixture.calendarId]) {
      const outcome = await whileHeld(acquiring(calendarOf(calendarId), alice), () => asAdmin().seasonCalendar.deleteMilestones({ ids }));
      expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT' } });
      expect(await prisma.calendarEvent.count({ where: { id: { in: ids } } })).toBe(2);
    }
  });

  describe('a copy fills only the target layout whose lock it checked', () => {
    async function copySetup() {
      const source = await layoutWithRows(1, 'LKS');
      const target = await createBrandAndSeason(prisma, 'LKT');
      const copy = () => asAdmin().collectionLayout.copyFromSeason({
        fromBrandId: source.brandId, fromSeasonId: source.seasonId, toBrandId: target.brandId, toSeasonId: target.seasonId,
      });
      const insertLayout = (holder: Client) => holder.query(
        `INSERT INTO collection_layouts (id, "brandId", "seasonId", "updatedAt") VALUES ($1, $2, $3, now())`,
        [randomUUID(), target.brandId, target.seasonId]
      );
      return { target, copy, insertLayout };
    }

    it('refuses a target created after it read none', async () => {
      const { target, copy, insertLayout } = await copySetup();

      // The copy waits on the target brand (`lockLayoutParents`) while the layout is created.
      const outcome = await whileHeld(holdRow('brands', target.brandId), copy, insertLayout);

      expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT' } });
      expect(await prisma.collectionGroup.count({ where: { collectionLayout: { brandId: target.brandId } } })).toBe(0);
    });

    it('refuses a target replaced after it read one', async () => {
      const { target, copy, insertLayout } = await copySetup();
      const first = await prisma.collectionLayout.create({ data: { brandId: target.brandId, seasonId: target.seasonId } });

      const outcome = await whileHeld(holdRow('brands', target.brandId), copy, async holder => {
        await holder.query('DELETE FROM collection_layouts WHERE id = $1', [first.id]);
        await insertLayout(holder);
      });

      expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT' } });
      expect(await prisma.collectionGroup.count({ where: { collectionLayout: { brandId: target.brandId } } })).toBe(0);
    });
  });

  it('a write does not wait behind an acquire that waits for writes in flight; the acquire gives up after its bound', async () => {
    const [a, b] = [await calendarWithEvent('LKA'), await calendarWithEvent('LKB')];
    const [calA, calB] = [calendarOf(a.fixture.calendarId), calendarOf(b.fixture.calendarId)];

    await withHolder(async holder => {
      // A write in flight on both calendars; an acquire of each, retrying; then a delete over both.
      await writing(calA, calB)(holder);
      const started = Date.now();
      const acquires = [settle(acquireLocks([calA], alice, prisma)), settle(acquireLocks([calB], bob, prisma))];
      expect(await pendingAfter(Promise.all(acquires))).toBe(true);

      await expect(asAdmin().seasonCalendar.deleteMilestones({ ids: [a.event.id, b.event.id] })).resolves.toMatchObject({ count: 2 });

      for (const outcome of await Promise.all(acquires)) {
        expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT', message: expect.stringContaining('Salvataggio in corso') } });
      }
      expect(Date.now() - started).toBeGreaterThanOrEqual(EDIT_LOCK_TAKE_WAIT_MS);
    });

    expect(await prisma.editLock.count({ where: { entityId: { in: [calA.entityId, calB.entityId] } } })).toBe(0);
  }, 30_000);

  it("a renew does not wait for guarded writes in flight: the holder's own saves cannot fail its session", async () => {
    const lock = target();
    await seedLock(lock.entityId, alice, FUTURE());

    const outcome = await withHolder(async holder => {
      await writing(lock)(holder);
      return settle(renewLocks([lock], alice, prisma));
    });

    expect(outcome).toMatchObject({ status: 'fulfilled', value: [{ lockedByUserId: alice }] });
  });

  // ─── #340: every writer of the calendar being planned ───────────────────────

  /** A writer the lock now covers: its calendar, the call, and whether its change landed. */
  type Writer = { calendarId: string; write: () => Promise<unknown>; changed: () => Promise<boolean> };
  const newWriters: [string, () => Promise<Writer>][] = [
    ['applyTemplate', async () => {
      const fixture = await createCalendarFixture(prisma, { prefix: 'LTA' });
      const tpl = await createTestTemplate(prisma, [{ title: 'Item', functionIds: [] }]);
      return {
        calendarId: fixture.calendarId,
        write: () => asAdmin().seasonCalendar.applyTemplate({ planningGroupId: fixture.planningGroupId, templateId: tpl.id, anchorDate: '2099-03-02', force: false }),
        changed: async () => (await prisma.calendarEvent.count({ where: { planningGroupId: fixture.planningGroupId } })) > 0,
      };
    }],
    ['cloneFromBrandSeason onto an existing target', async () => {
      const source = await createCalendarFixture(prisma, { prefix: 'LTS' });
      await createTestEvent(prisma, { calendarId: source.calendarId, planningGroupId: source.planningGroupId }, [], { startAt: new Date('2099-03-02T00:00:00.000Z'), allDay: true });
      const target = await createCalendarFixture(prisma, { prefix: 'LTT' });
      return {
        calendarId: target.calendarId,
        write: () => asAdmin().seasonCalendar.cloneFromBrandSeason({
          sourceBrandId: source.brandId, sourceSeasonId: source.seasonId, targetBrandId: target.brandId, targetSeasonId: target.seasonId,
          sourcePlanningGroupIds: [source.planningGroupId], dateShiftDays: 0, includeCancelled: false,
        }),
        changed: async () => (await prisma.calendarEvent.count({ where: { calendarId: target.calendarId } })) > 0,
      };
    }],
    ['unfreezePlanningGroup', async () => {
      const fixture = await createCalendarFixture(prisma, { prefix: 'LTU' });
      await prisma.planningGroup.update({ where: { id: fixture.planningGroupId }, data: { frozenAt: new Date() } });
      return {
        calendarId: fixture.calendarId,
        write: () => asAdmin().seasonCalendar.unfreezePlanningGroup({ planningGroupId: fixture.planningGroupId }),
        changed: async () => (await prisma.planningGroup.findUniqueOrThrow({ where: { id: fixture.planningGroupId } })).frozenAt === null,
      };
    }],
    ['planningGroup.create', async () => {
      const fixture = await createCalendarFixture(prisma, { prefix: 'LTC' });
      return {
        calendarId: fixture.calendarId,
        write: () => asAdmin().planningGroup.create({ calendarId: fixture.calendarId, name: 'Nuovo' }),
        changed: async () => (await prisma.planningGroup.count({ where: { calendarId: fixture.calendarId, name: 'Nuovo' } })) === 1,
      };
    }],
    ['planningGroup.rename', async () => {
      const fixture = await createCalendarFixture(prisma, { prefix: 'LTR' });
      return {
        calendarId: fixture.calendarId,
        write: () => asAdmin().planningGroup.rename({ id: fixture.planningGroupId, name: 'Rinominato' }),
        changed: async () => (await prisma.planningGroup.findUniqueOrThrow({ where: { id: fixture.planningGroupId } })).name === 'Rinominato',
      };
    }],
    ['planningGroup.delete', async () => {
      const fixture = await createCalendarFixture(prisma, { prefix: 'LTD' });
      return {
        calendarId: fixture.calendarId,
        write: () => asAdmin().planningGroup.delete({ id: fixture.planningGroupId }),
        changed: async () => (await prisma.planningGroup.count({ where: { id: fixture.planningGroupId } })) === 0,
      };
    }],
  ];

  it.each(newWriters)('%s waits for an acquire in flight on its calendar, then is refused, writing nothing', async (_name, setup) => {
    const { calendarId, write, changed } = await setup();

    const outcome = await whileHeld(acquiring(calendarOf(calendarId), alice), write);

    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT' } });
    expect(await changed()).toBe(false);
  });

  it.each(newWriters)('%s passes for the lock`s holder', async (_name, setup) => {
    const { calendarId, write, changed } = await setup();
    await seedLock(calendarId, admin.user.id, FUTURE(), 'SEASON_CALENDAR');

    await write();

    expect(await changed()).toBe(true);
  });

  describe('a clone fills only the target calendar whose lock it checked', () => {
    async function cloneSetup(existingTarget: boolean) {
      const source = await createCalendarFixture(prisma, { prefix: 'LCS' });
      await createTestEvent(prisma, { calendarId: source.calendarId, planningGroupId: source.planningGroupId }, [], { startAt: new Date('2099-03-02T00:00:00.000Z'), allDay: true });
      const target = await createBrandAndSeason(prisma, 'LCT');
      const first = existingTarget ? await prisma.seasonCalendar.create({ data: { brandId: target.brandId, seasonId: target.seasonId } }) : null;
      const clone = () => asAdmin().seasonCalendar.cloneFromBrandSeason({
        sourceBrandId: source.brandId, sourceSeasonId: source.seasonId, targetBrandId: target.brandId, targetSeasonId: target.seasonId,
        sourcePlanningGroupIds: [source.planningGroupId], dateShiftDays: 0, includeCancelled: false,
      });
      const insertCalendar = (holder: Client) => holder.query(
        `INSERT INTO season_calendars (id, "brandId", "seasonId", "updatedAt") VALUES ($1, $2, $3, now())`,
        [randomUUID(), target.brandId, target.seasonId]
      );
      const copies = () => prisma.calendarEvent.count({ where: { calendar: { brandId: target.brandId } } });
      return { first, clone, insertCalendar, copies };
    }

    it('refuses a target calendar created after it read none', async () => {
      const { clone, insertCalendar, copies } = await cloneSetup(false);

      // Inserted, uncommitted: the clone's read sees none, then its own insert waits on this one.
      const outcome = await whileHeld(insertCalendar, clone);

      expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT', message: expect.stringContaining('cambiato durante la clonazione') } });
      expect(await copies()).toBe(0);
    });

    it('refuses a target calendar replaced after it read one', async () => {
      const { first, clone, insertCalendar, copies } = await cloneSetup(true);

      // The read calendar's key, held: the clone's check waits on it while the target is replaced.
      const holdKey = (holder: Client) =>
        holder.query('SELECT pg_advisory_xact_lock($1::int, hashtext($2))', [EDIT_LOCK_NAMESPACE, editLockKey(calendarOf(first!.id))]);
      const outcome = await whileHeld(holdKey, clone, async holder => {
        await holder.query('DELETE FROM planning_groups WHERE "calendarId" = $1', [first!.id]);
        await holder.query('DELETE FROM season_calendars WHERE id = $1', [first!.id]);
        await insertCalendar(holder);
      });

      expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT', message: expect.stringContaining('cambiato durante la clonazione') } });
      expect(await copies()).toBe(0);
    });

    it('goes on onto an absent target (preservation)', async () => {
      const { clone, copies } = await cloneSetup(false);
      await expect(clone()).resolves.toMatchObject({ milestonesCreated: 1 });
      expect(await copies()).toBe(1);
    });
  });

  describe('exemptions pass under another user`s lock (preservation)', () => {
    it('a row completion without a phase move', async () => {
      const { layoutId, rows: [row] } = await layoutWithRows();
      await seedLock(layoutId, alice, FUTURE());

      await asAdmin().collectionLayout.rows.setCompleted({ rowId: row!.id, completed: true, note: 'prova', force: true });

      expect((await prisma.collectionLayoutRow.findUniqueOrThrow({ where: { id: row!.id } })).completedAt).not.toBeNull();
    });

    it('a manual revision', async () => {
      const { layoutId } = await layoutWithRows();
      await seedLock(layoutId, alice, FUTURE());

      await asAdmin().collectionLayoutRevision.create({ collectionLayoutId: layoutId, revisionTypeValue: 'REVISIONE_PROGETTUALE' });

      expect(await prisma.collectionLayoutRevision.count({ where: { collectionLayoutId: layoutId } })).toBe(1);
    });

    it('a template deletion', async () => {
      const { fixture } = await calendarWithEvent('LTX');
      const tpl = await createTestTemplate(prisma, [{ title: 'Item', functionIds: [] }]);
      await prisma.calendarEvent.updateMany({ where: { calendarId: fixture.calendarId }, data: { templateItemId: (await prisma.milestoneTemplateItem.findFirstOrThrow({ where: { templateId: tpl.id } })).id } });
      await seedLock(fixture.calendarId, alice, FUTURE(), 'SEASON_CALENDAR');

      await asAdmin().seasonCalendar.deleteTemplate({ id: tpl.id });

      expect(await prisma.calendarEvent.count({ where: { calendarId: fixture.calendarId, templateItemId: null } })).toBe(1);
    });

    it('a purge of the brand: the holder`s next save finds its calendar gone', async () => {
      const { fixture, event } = await calendarWithEvent('LTP');
      await prisma.brand.update({ where: { id: fixture.brandId }, data: { isActive: false } });
      await seedLock(fixture.calendarId, alice, FUTURE(), 'SEASON_CALENDAR');
      const brand = await prisma.brand.findUniqueOrThrow({ where: { id: fixture.brandId } });

      await asAdmin().brand.purge({ id: brand.id, confirmName: brand.name });

      expect(await prisma.seasonCalendar.count({ where: { id: fixture.calendarId } })).toBe(0);
      expect(await prisma.calendarEvent.count({ where: { id: event.id } })).toBe(0);
    });
  });
});

describe('assertUnlocked', () => {
  const check = (entityIds: string[], userId: string) =>
    prisma.$transaction(tx => assertUnlocked(tx, { entityType: 'COLLECTION_LAYOUT', entityIds, userId }));

  it('lets the holder write', async () => {
    const id = randomUUID();
    await seedLock(id, alice, FUTURE());
    await expect(check([id], alice)).resolves.toBeUndefined();
  });

  it('ignores an expired lock', async () => {
    const id = randomUUID();
    await seedLock(id, alice, PAST());
    await expect(check([id], bob)).resolves.toBeUndefined();
  });

  it('refuses several entities when another user holds any of them', async () => {
    const [free, held] = [randomUUID(), randomUUID()];
    await seedLock(held, alice, FUTURE());
    await expect(check([free, held], bob)).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('takes a transaction client only, by type', () => {
    expectTypeOf<PrismaClient>().not.toExtend<EditLockTx>();
    expectTypeOf<Prisma.TransactionClient>().toExtend<EditLockTx>();
  });

  it('a planning writer takes only a guarded or exempt transaction, by type (#340)', () => {
    expectTypeOf<Prisma.TransactionClient>().not.toExtend<GuardedTx>();
    expectTypeOf<EditLockTx>().not.toExtend<GuardedTx>();
    // Never run: what does not compile is the point.
    const typeOnly = () => {
      // @ts-expect-error — an exemption is one of the named reasons
      void exemptTransaction(prisma, 'because', async () => undefined);
      // @ts-expect-error — a layout editor is a user or a named exemption, never a bare string
      void inLayoutTransaction(prisma, randomUUID(), 'revision', async () => undefined);
    };
    expect(typeof typeOnly).toBe('function');
  });
});
