/**
 * Collection layout writers under concurrency (#249): one lock per layout, taken first by every
 * writer that assigns an order or writes several rows or groups; brand and season before it, as a
 * purge takes them; a single-row writer holds only its row. Orders stay distinct, a duplicate copies
 * what committed, and no pair of writers deadlocks.
 */

import { randomUUID } from 'crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import { COLLECTION_STATUS, StorageObjectNotFoundError } from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { createRevision } from '../src/services/collectionLayoutRevision.service';

import { createCallerWithSession, createTestUser, setupTestDb } from './helpers';
import { holdRow, whileHeld } from './helpers/heldTransaction';

import type { UserSession } from '../src/lib/auth';

let prisma: PrismaClient;
let admin: UserSession;
let brandId: string;
let seasonId: string;
let layoutId: string;

const asAdmin = () => createCallerWithSession(admin);

beforeEach(async () => {
  prisma = await setupTestDb();
  admin = (await createTestUser('admin')).session;
  const uid = randomUUID().substring(0, 6).toUpperCase();
  const [brand, season] = await Promise.all([
    prisma.brand.create({ data: { code: `LC${uid}`, name: `Lock ${uid}`, isActive: true } }),
    prisma.season.create({ data: { code: `L${uid}`, name: `Season ${uid}`, year: 2036, isActive: true } }),
  ]);
  brandId = brand.id;
  seasonId = season.id;
  // Created directly: no season calendar yet, so the first row creates it (the purge case below).
  layoutId = (await prisma.collectionLayout.create({ data: { brandId, seasonId, availableGenders: ['MAN'] } })).id;
});

const newGroup = (name = 'Gruppo') =>
  asAdmin().collectionLayout.groups.create({ collectionLayoutId: layoutId, data: { name } });

const rowInput = (groupId: string, line: string) => ({
  groupId, gender: 'MAN' as const, line, status: COLLECTION_STATUS[0], productCategory: 'TEST', skuForecast: null, qtyForecast: null,
});

const newRow = (groupId: string, line = 'Linea') => asAdmin().collectionLayout.rows.create(rowInput(groupId, line));

/** A planning group of the season calendar, which the layout's first row created. */
async function newPlanningGroup() {
  const calendar = await prisma.seasonCalendar.findFirstOrThrow({ where: { brandId, seasonId } });
  return prisma.planningGroup.create({ data: { calendarId: calendar.id, name: `PG ${randomUUID().slice(0, 6)}` } });
}

const orders = async (groupId: string) =>
  (await prisma.collectionLayoutRow.findMany({ where: { groupId }, orderBy: { order: 'asc' }, select: { id: true, order: true } }));

/** Every group of the layout holds distinct orders. */
async function expectDistinctOrders() {
  const groups = await prisma.collectionGroup.findMany({ where: { collectionLayoutId: layoutId }, select: { id: true, order: true } });
  expect(new Set(groups.map(g => g.order)).size).toBe(groups.length);
  for (const g of groups) {
    const rows = await orders(g.id);
    expect(new Set(rows.map(r => r.order)).size).toBe(rows.length);
  }
}

const notDeadlocked = (results: PromiseSettledResult<unknown>[]) => {
  for (const r of results) {
    if (r.status === 'rejected') expect(String((r.reason as { message?: string }).message ?? r.reason)).not.toMatch(/deadlock|40P01/);
  }
};

describe('orders', () => {
  it('a new row waits for the layout lock and goes last', async () => {
    const group = await newGroup();
    const first = await newRow(group.id);

    const outcome = await whileHeld(holdRow('collection_layouts', layoutId), () => newRow(group.id, 'Seconda'));

    expect(outcome.status).toBe('fulfilled');
    expect((await orders(group.id)).map(r => r.id)[0]).toBe(first.id);
    await expectDistinctOrders();
  });

  it('after a delete, a new row does not tie with the last one', async () => {
    const group = await newGroup();
    const [a] = [await newRow(group.id, 'A'), await newRow(group.id, 'B'), await newRow(group.id, 'C')];
    await asAdmin().collectionLayout.rows.delete({ rowId: a!.id });

    await newRow(group.id, 'D');

    await expectDistinctOrders();
  });

  it('concurrent rows and groups get distinct orders', async () => {
    const group = await newGroup();
    await Promise.all([
      ...Array.from({ length: 4 }, (_, i) => newRow(group.id, `R${i}`)),
      ...Array.from({ length: 3 }, (_, i) => newGroup(`G${i}`)),
    ]);

    await expectDistinctOrders();
  });

  it('an order in the input is ignored', async () => {
    const group = await newGroup();
    await newRow(group.id, 'A');
    const row = await asAdmin().collectionLayout.rows.create({
      ...rowInput(group.id, 'B'),
      // @ts-expect-error -- `order` is no longer an input: this checks Zod strips it at runtime.
      order: 0,
    });

    expect((await prisma.collectionLayoutRow.findUniqueOrThrow({ where: { id: row.id } })).order).toBe(1);
  });

  it('a row moved to another group goes last there', async () => {
    const [from, to] = [await newGroup('Da'), await newGroup('A')];
    await newRow(to.id, 'Esistente');
    const moving = await newRow(from.id, 'Spostata');

    await asAdmin().collectionLayout.rows.update({ rowId: moving.id, data: { groupId: to.id } });

    expect((await orders(to.id)).at(-1)?.id).toBe(moving.id);
    await expectDistinctOrders();
  });

  it('a save that keeps the row in its group leaves its place (the drawer always sends the group)', async () => {
    const group = await newGroup();
    const [a, b, c] = [await newRow(group.id, 'A'), await newRow(group.id, 'B'), await newRow(group.id, 'C')];

    await asAdmin().collectionLayout.rows.update({ rowId: a.id, data: { groupId: group.id, line: 'X' } });

    expect((await orders(group.id)).map(r => r.id)).toEqual([a.id, b.id, c.id]);
  });

  it('after a group delete, a new group does not tie with the last one', async () => {
    const [first] = [await newGroup('1'), await newGroup('2'), await newGroup('3')];
    await asAdmin().collectionLayout.groups.delete({ groupId: first!.id });

    await newGroup('4');

    await expectDistinctOrders();
  });
});

describe('each layout writer takes the layout lock, before any row lock', () => {
  // Holding the layout, then the row: a writer that took the row first would close a cycle with
  // the holder, and PostgreSQL would abort one side.
  const layoutThenRow = (rowId: string) => ({
    hold: holdRow('collection_layouts', layoutId),
    meanwhile: (holder: Parameters<ReturnType<typeof holdRow>>[0]) =>
      holder.query('SELECT 1 FROM collection_layout_rows WHERE id = $1 FOR UPDATE', [rowId]),
  });

  it('a row moved to another group', async () => {
    const [from, to] = [await newGroup('Da'), await newGroup('A')];
    const row = await newRow(from.id);
    const { hold, meanwhile } = layoutThenRow(row.id);

    const outcome = await whileHeld(hold, () => asAdmin().collectionLayout.rows.update({ rowId: row.id, data: { groupId: to.id } }), meanwhile);

    expect(outcome.status).toBe('fulfilled');
  });

  it('a duplicate', async () => {
    const group = await newGroup();
    const row = await newRow(group.id);
    const { hold, meanwhile } = layoutThenRow(row.id);

    const outcome = await whileHeld(hold, () => asAdmin().collectionLayout.rows.duplicate({ rowId: row.id }), meanwhile);

    expect(outcome.status).toBe('fulfilled');
  });

  it('a bulk planning group assignment, a group create and a group delete', async () => {
    const group = await newGroup();
    const row = await newRow(group.id);
    const planningGroup = await newPlanningGroup();
    const doomed = await newGroup('X');

    const writes: (() => Promise<unknown>)[] = [
      () => asAdmin().collectionLayout.rows.bulkAssignPlanningGroup({ rowIds: [row.id], planningGroupId: planningGroup.id }),
      () => newGroup('Nuovo'),
      () => asAdmin().collectionLayout.groups.delete({ groupId: doomed.id }),
    ];
    for (const write of writes) {
      expect((await whileHeld(holdRow('collection_layouts', layoutId), write)).status).toBe('fulfilled');
    }
  });
});

describe('reorder takes exactly the group\'s rows', () => {
  it('refuses a partial, repeated or foreign list and writes nothing', async () => {
    const [group, other] = [await newGroup(), await newGroup('Altro')];
    const [a, b, c] = [await newRow(group.id, 'A'), await newRow(group.id, 'B'), await newRow(group.id, 'C')];
    const foreign = await newRow(other.id, 'F');
    const before = await orders(group.id);

    for (const orderedIds of [[b.id, c.id], [a.id, a.id, b.id], [a.id, b.id, c.id, foreign.id], [foreign.id, b.id, c.id]]) {
      await expect(asAdmin().collectionLayout.rows.reorder({ groupId: group.id, orderedIds }))
        .rejects.toMatchObject({ code: 'CONFLICT', message: 'Le righe del gruppo sono cambiate: ricarica e riprova' });
    }
    expect(await orders(group.id)).toEqual(before);

    await asAdmin().collectionLayout.rows.reorder({ groupId: group.id, orderedIds: [c.id, a.id, b.id] });
    expect((await orders(group.id)).map(r => r.id)).toEqual([c.id, a.id, b.id]);
  });

  it('an empty group takes an empty list', async () => {
    const group = await newGroup();
    await expect(asAdmin().collectionLayout.rows.reorder({ groupId: group.id, orderedIds: [] })).resolves.toEqual({ success: true });
  });

  it('waits for the layout lock', async () => {
    const group = await newGroup();
    const [a, b] = [await newRow(group.id, 'A'), await newRow(group.id, 'B')];

    const outcome = await whileHeld(
      holdRow('collection_layouts', layoutId),
      () => asAdmin().collectionLayout.rows.reorder({ groupId: group.id, orderedIds: [b.id, a.id] })
    );

    expect(outcome.status).toBe('fulfilled');
  });
});

describe('rows.duplicate', () => {
  it('waits for a single-row save of the source and copies what it committed, as a new row', async () => {
    const group = await newGroup();
    const source = await newRow(group.id, 'Prima');
    const after = await newRow(group.id, 'Dopo');
    const phase = await prisma.phase.create({ data: { value: `C6_${randomUUID().slice(0, 8)}`, label: 'Fase', isActive: true } });
    await prisma.collectionLayoutRow.update({ where: { id: source.id }, data: { completedAt: new Date(), lastRevisedAt: new Date(), phaseId: phase.id } });

    const outcome = await whileHeld(
      holdRow('collection_layout_rows', source.id),
      () => asAdmin().collectionLayout.rows.duplicate({ rowId: source.id }),
      holder => holder.query(`UPDATE collection_layout_rows SET line = 'Salvata' WHERE id = $1`, [source.id])
    );

    if (outcome.status !== 'fulfilled') throw outcome.reason;
    const copy = outcome.value;
    const stored = await prisma.collectionLayoutRow.findUniqueOrThrow({ where: { id: copy.id } });
    expect(stored).toMatchObject({ line: 'Salvata', completedAt: null, phaseId: null, lastRevisedAt: null });
    expect((await prisma.collectionLayoutRow.findUniqueOrThrow({ where: { id: source.id } })).phaseId).toBe(phase.id);
    expect((await orders(group.id)).map(r => r.id)).toEqual([source.id, copy.id, after.id]);
  });

  it('answers NOT_FOUND for a source deleted while it waited', async () => {
    const group = await newGroup();
    const source = await newRow(group.id);

    const outcome = await whileHeld(
      holdRow('collection_layout_rows', source.id),
      () => asAdmin().collectionLayout.rows.duplicate({ rowId: source.id }),
      holder => holder.query('DELETE FROM collection_layout_rows WHERE id = $1', [source.id])
    );

    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'NOT_FOUND' } });
  });
});

describe('a revision reads its rows under the lock', () => {
  const copied: string[] = [];
  // The service, not the procedure, as below; the copier records each key it copies.
  const revise = () => createRevision(
    { collectionLayoutId: layoutId, revisionTypeValue: 'TEST', cause: 'MANUAL' }, admin.user.id,
    async key => {
      copied.push(key);
      if (key.startsWith('gone')) throw new StorageObjectNotFoundError('collection-row-pictures', key);
      return `copy:${key}`;
    }, prisma,
  );
  /** Holds `row` while `revise` starts, then points it at `pictureKey` and commits. */
  const reviseWhileSaving = (rowId: string, pictureKey: string) => whileHeld(
    holdRow('collection_layout_rows', rowId),
    revise,
    holder => holder.query('UPDATE collection_layout_rows SET "pictureKey" = $2 WHERE id = $1', [rowId, pictureKey])
  );
  const snapshotOf = (revisionId: string, sourceRowId: string) =>
    prisma.collectionLayoutRowRevision.findFirst({ where: { revisionId, sourceRowId } });

  beforeEach(() => { copied.length = 0; });

  it('waits for a single-row save and records what it committed, then marks the row revised', async () => {
    const group = await newGroup();
    const row = await newRow(group.id, 'Prima');

    const outcome = await whileHeld(
      holdRow('collection_layout_rows', row.id),
      revise,
      holder => holder.query(`UPDATE collection_layout_rows SET line = 'Salvata' WHERE id = $1`, [row.id])
    );

    if (outcome.status !== 'fulfilled') throw outcome.reason;
    expect(await snapshotOf(outcome.value.revision.id, row.id)).toMatchObject({ line: 'Salvata' });
    expect((await prisma.collectionLayoutRow.findUniqueOrThrow({ where: { id: row.id } })).lastRevisedAt).not.toBeNull();
  });

  it('copies the photo the row holds once the save commits', async () => {
    const group = await newGroup();
    const row = await newRow(group.id);
    await prisma.collectionLayoutRow.update({ where: { id: row.id }, data: { pictureKey: 'before.jpg' } });

    const outcome = await reviseWhileSaving(row.id, 'after.jpg');

    if (outcome.status !== 'fulfilled') throw outcome.reason;
    expect(await snapshotOf(outcome.value.revision.id, row.id)).toMatchObject({ pictureKey: 'copy:after.jpg' });
    expect(outcome.value.missingPhotoRowIds).toEqual([]);
    expect(copied).toEqual(['before.jpg', 'after.jpg']);
  });

  it('names the row whose new photo is gone, counting only photos the rows hold under the lock', async () => {
    const group = await newGroup();
    const [kept, changed] = [await newRow(group.id), await newRow(group.id)];
    await prisma.collectionLayoutRow.update({ where: { id: kept.id }, data: { pictureKey: 'kept.jpg' } });
    await prisma.collectionLayoutRow.update({ where: { id: changed.id }, data: { pictureKey: 'before.jpg' } });

    const outcome = await reviseWhileSaving(changed.id, 'gone.jpg');

    if (outcome.status !== 'fulfilled') throw outcome.reason;
    expect(outcome.value.missingPhotoRowIds).toEqual([changed.id]);
    expect(await snapshotOf(outcome.value.revision.id, changed.id)).toMatchObject({ pictureKey: null });
    expect(await snapshotOf(outcome.value.revision.id, kept.id)).toMatchObject({ pictureKey: 'copy:kept.jpg' });
  });

  it('fails when no photo the rows hold under the lock was served, though an earlier one was', async () => {
    const group = await newGroup();
    const row = await newRow(group.id);
    await prisma.collectionLayoutRow.update({ where: { id: row.id }, data: { pictureKey: 'served.jpg' } });

    const outcome = await reviseWhileSaving(row.id, 'gone.jpg');

    expect(outcome).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('No photo of layout') } });
    expect(await prisma.collectionLayoutRevision.count({ where: { collectionLayoutId: layoutId } })).toBe(0);
    expect((await prisma.collectionLayoutRow.findUniqueOrThrow({ where: { id: row.id } })).lastRevisedAt).toBeNull();
  });

  it('leaves out a row deleted while it waited', async () => {
    const group = await newGroup();
    const [kept, doomed] = [await newRow(group.id, 'Resta'), await newRow(group.id, 'Va')];

    const outcome = await whileHeld(
      holdRow('collection_layout_rows', doomed.id),
      revise,
      holder => holder.query('DELETE FROM collection_layout_rows WHERE id = $1', [doomed.id])
    );

    if (outcome.status !== 'fulfilled') throw outcome.reason;
    const recorded = await prisma.collectionLayoutRowRevision.findMany({ where: { revisionId: outcome.value.revision.id } });
    expect(recorded.map(r => r.sourceRowId)).toEqual([kept.id]);
  });
});

describe('no two writers deadlock', () => {
  it('duplicate, reorder, move, bulk assign, row saves, revision and group delete together', async () => {
    const [group, other, doomed] = [await newGroup('G'), await newGroup('O'), await newGroup('X')];
    const rows = [];
    for (const line of ['A', 'B', 'C', 'D']) rows.push(await newRow(group.id, line));
    await newRow(doomed.id, 'Z');
    const planningGroup = await newPlanningGroup();

    for (let round = 0; round < 3; round++) {
      const ids = (await orders(group.id)).map(r => r.id);
      const results = await Promise.allSettled([
        asAdmin().collectionLayout.rows.duplicate({ rowId: rows[0]!.id }),
        asAdmin().collectionLayout.rows.reorder({ groupId: group.id, orderedIds: [...ids].reverse() }),
        asAdmin().collectionLayout.rows.update({ rowId: rows[3]!.id, data: { groupId: round % 2 ? group.id : other.id } }),
        asAdmin().collectionLayout.rows.bulkAssignPlanningGroup({ rowIds: ids, planningGroupId: planningGroup.id }),
        // Single-row writers, which hold only their row: the revision holds every row.
        asAdmin().collectionLayout.rows.update({ rowId: rows[1]!.id, data: { line: `B${round}` } }),
        asAdmin().collectionLayout.rows.setCompleted({ rowId: rows[2]!.id, completed: round % 2 === 0, force: true, note: 'Prova di concorrenza' }),
        // The service, not the procedure: the procedure checks the revision type against a catalog this spec does not seed.
        createRevision({ collectionLayoutId: layoutId, revisionTypeValue: 'TEST', cause: 'MANUAL' }, admin.user.id, async key => key, prisma),
        ...(round === 0 ? [asAdmin().collectionLayout.groups.delete({ groupId: doomed.id })] : []),
      ]);
      notDeadlocked(results);
    }
    await expectDistinctOrders();
  });
});

describe('brand and season before the layout, as a purge takes them', () => {
  it('the first row of a layout with no calendar waits on the brand, holding no layout lock', async () => {
    const group = await prisma.collectionGroup.create({ data: { collectionLayoutId: layoutId, name: 'Gruppo', order: 0 } });

    // The purge's order: the brand FOR UPDATE, then its layouts. The layout lock must be free.
    const outcome = await whileHeld(
      holder => holder.query('SELECT 1 FROM brands WHERE id = $1 FOR UPDATE', [brandId]),
      () => newRow(group.id),
      holder => holder.query('SELECT 1 FROM collection_layouts WHERE id = $1 FOR UPDATE', [layoutId])
    );

    expect(outcome.status).toBe('fulfilled');
  });

  it('a copy into a season with no calendar waits on the brand, holding no layout lock', async () => {
    const group = await prisma.collectionGroup.create({ data: { collectionLayoutId: layoutId, name: 'Gruppo', order: 0 } });
    const row = await newRow(group.id);
    const target = await prisma.season.create({ data: { code: `T${randomUUID().slice(0, 6)}`, name: 'Target', year: 2037, isActive: true } });
    const targetLayout = await prisma.collectionLayout.create({ data: { brandId, seasonId: target.id, availableGenders: ['MAN'] } });

    const outcome = await whileHeld(
      holder => holder.query('SELECT 1 FROM brands WHERE id = $1 FOR UPDATE', [brandId]),
      () => asAdmin().collectionLayout.copyFromSeason({
        fromBrandId: brandId, fromSeasonId: seasonId, toBrandId: brandId, toSeasonId: target.id, rows: [{ id: row.id, copyQuotations: false }],
      }),
      holder => holder.query('SELECT 1 FROM collection_layouts WHERE id = $1 FOR UPDATE', [targetLayout.id])
    );

    expect(outcome.status).toBe('fulfilled');
  });
});

describe('copy from season, target parameter sets', () => {
  it('a currency change on a target set waits for the copy, which then keeps only matching amounts', async () => {
    const setData = (season: string) => ({
      brandId, seasonId: season, name: 'Set', purchaseCurrency: 'USD', sellingCurrency: 'EUR', countryCode: 'CN',
      qualityControlPercent: 0, transportInsuranceCost: 0, duty: 0, exchangeRate: 1, italyAccessoryCosts: 0, tools: 0,
      retailMultiplier: 2, optimalMargin: 52,
    });
    const group = await newGroup();
    const sourceSet = await prisma.pricingParameterSet.create({ data: setData(seasonId) });
    const row = await newRow(group.id);
    await asAdmin().collectionLayout.rows.update({
      rowId: row.id, data: { quotations: [{ pricingParameterSetId: sourceSet.id, supplierQuotation: 10, retailPrice: 50 }] },
    });
    const target = await prisma.season.create({ data: { code: `C${randomUUID().slice(0, 6)}`, name: 'Copy', year: 2037, isActive: true } });
    const targetSet = await prisma.pricingParameterSet.create({ data: setData(target.id) });

    // The currency change holds the set row and commits while the copy waits on it.
    const outcome = await whileHeld(
      holder => holder.query(`UPDATE pricing_parameter_sets SET "purchaseCurrency" = 'CNY' WHERE id = $1`, [targetSet.id]),
      () => asAdmin().collectionLayout.copyFromSeason({ fromBrandId: brandId, fromSeasonId: seasonId, toBrandId: brandId, toSeasonId: target.id })
    );

    expect(outcome.status).toBe('fulfilled');
    const copied = await prisma.collectionRowQuotation.findFirstOrThrow({ where: { pricingParameterSetId: targetSet.id } });
    expect(copied).toMatchObject({ supplierQuotation: null, retailPrice: 50 });
  });
});
