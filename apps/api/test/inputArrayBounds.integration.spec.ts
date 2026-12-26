/**
 * Lists at the bounds of `INPUT_LIST_MAX` (#363): one element more is refused before anything is
 * written, and the procedures that write once per element finish within their transaction at the bound.
 * That every input array has a bound is checked in `inputArrayBounds.spec.ts`.
 */

import { randomUUID } from 'crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import { COLLECTION_STATUS, INPUT_LIST_MAX } from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { createCallerWithSession, createTestUser, setupTestDb } from './helpers';
import { createCalendarFixture } from './helpers/calendarFixture';

import type { UserSession } from '../src/lib/auth';

let prisma: PrismaClient;
let admin: UserSession;
let brandId: string;
let seasonId: string;
let planningGroupId: string;

const asAdmin = () => createCallerWithSession(admin);
const ids = (count: number) => Array.from({ length: count }, () => randomUUID());
const tooMany = (max: number) => ({ code: 'BAD_REQUEST', message: expect.stringContaining(`Massimo ${max} elementi`) });

beforeEach(async () => {
  prisma = await setupTestDb();
  admin = (await createTestUser('admin')).session;
  ({ brandId, seasonId, planningGroupId } = await createCalendarFixture(prisma));
});

/** A layout group with `count` rows, in id-list order. */
async function layoutRows(count: number) {
  const layout = await prisma.collectionLayout.create({ data: { brandId, seasonId, availableGenders: ['MAN'] } });
  const group = await prisma.collectionGroup.create({ data: { collectionLayoutId: layout.id, name: 'Gruppo' } });
  const rowIds = ids(count);
  await prisma.collectionLayoutRow.createMany({
    data: rowIds.map((id, order) => ({
      id, order, collectionLayoutId: layout.id, groupId: group.id, planningGroupId,
      gender: 'MAN', line: 'Linea', status: COLLECTION_STATUS[0], productCategory: 'TEST',
    })),
  });
  return { groupId: group.id, rowIds };
}

const inOrder = <T extends { id: string }>(rows: T[]) => rows.map(r => r.id);

describe('one element over the bound', () => {
  it('is refused, and nothing is written', async () => {
    const { functions, navCodes, quotations, rows, alertBands } = INPUT_LIST_MAX;
    const { groupId, rowIds } = await layoutRows(1);
    const band = { minDaysToDeadline: 0, maxDaysToDeadline: null, color: '#000000', label: 'Fascia' };
    const audits = await prisma.auditLog.count();

    await expect(asAdmin().company.function.reorder({ orderedIds: ids(functions + 1) })).rejects.toMatchObject(tooMany(functions));
    await expect(asAdmin().collectionLayout.rows.reorder({ groupId, orderedIds: ids(rows + 1) })).rejects.toMatchObject(tooMany(rows));
    await expect(asAdmin().integrations.nav.sync.saveFilter({ entity: 'vendor', mode: 'whitelist', navNos: ids(navCodes + 1) }))
      .rejects.toMatchObject(tooMany(navCodes));
    // Nested in a partial update, and in a map's value.
    await expect(asAdmin().collectionLayout.rows.update({
      rowId: rowIds[0]!, data: { quotations: Array.from({ length: quotations + 1 }, () => ({ retailPrice: 1 })) },
    })).rejects.toMatchObject(tooMany(quotations));
    await expect(asAdmin().phaseAlert.updateThresholds({
      default: { bands: [band] }, perPhaseOverride: { PHASE: { bands: Array.from({ length: alertBands + 1 }, () => band) } },
    })).rejects.toMatchObject(tooMany(alertBands));

    expect(await prisma.navSyncFilter.count()).toBe(0);
    expect(await prisma.collectionRowQuotation.count()).toBe(0);
    expect(await prisma.appConfig.count({ where: { key: 'collectionControl.alertThresholds' } })).toBe(0);
    expect(await prisma.auditLog.count()).toBe(audits);
  });
});

describe('a write per element, at the bound', () => {
  it('company.function.reorder, whose audit row holds the count and not the ids', async () => {
    const orderedIds = ids(INPUT_LIST_MAX.functions);
    await prisma.companyFunction.createMany({
      data: orderedIds.map((id, i) => ({ id, slug: `f-${i}-${id.slice(0, 6)}`, name: `Funzione ${i}`, order: i })),
    });
    orderedIds.reverse();

    await asAdmin().company.function.reorder({ orderedIds });

    expect(inOrder(await prisma.companyFunction.findMany({ where: { id: { in: orderedIds } }, orderBy: { order: 'asc' } }))).toEqual(orderedIds);
    const row = await prisma.auditLog.findFirstOrThrow({ where: { action: 'COMPANY_FUNCTION_REORDERED' } });
    expect(row.metadata).toEqual({ count: orderedIds.length });
  });

  it('collectionLayout.rows.reorder', async () => {
    const { groupId, rowIds } = await layoutRows(INPUT_LIST_MAX.rows);
    rowIds.reverse();

    await asAdmin().collectionLayout.rows.reorder({ groupId, orderedIds: rowIds });

    expect(inOrder(await prisma.collectionLayoutRow.findMany({ where: { groupId }, orderBy: { order: 'asc' } }))).toEqual(rowIds);
  });

  it('merchandisingPlan.reorderRows', async () => {
    const plan = await prisma.merchandisingPlan.create({ data: { brandId, seasonId } });
    const rowIds = ids(INPUT_LIST_MAX.rows);
    await prisma.merchandisingPlanRow.createMany({
      data: rowIds.map((id, order) => ({
        id, order, planId: plan.id, articleCode: `ART-${order}`, styleDescription: 'Style', colorCode: 'C1',
        colorDescription: 'Black', gender: 'MAN' as const, productCategory: 'SNEAKER',
      })),
    });
    rowIds.reverse();

    await asAdmin().merchandisingPlan.reorderRows({ planId: plan.id, rows: rowIds.map((id, order) => ({ id, order })) });

    expect(inOrder(await prisma.merchandisingPlanRow.findMany({ where: { planId: plan.id }, orderBy: { order: 'asc' } }))).toEqual(rowIds);
  });

  it('the quotations of one row', async () => {
    const { rowIds } = await layoutRows(1);
    const quotations = Array.from({ length: INPUT_LIST_MAX.quotations }, (_, i) => ({ retailPrice: i + 1 }));

    await asAdmin().collectionLayout.rows.update({ rowId: rowIds[0]!, data: { quotations } });

    const saved = await prisma.collectionRowQuotation.findMany({ where: { rowId: rowIds[0]! }, orderBy: { order: 'asc' } });
    expect(saved.map(q => q.retailPrice)).toEqual(quotations.map(q => q.retailPrice));
  });
});

describe('a dashboard stored before the bounds', () => {
  it('with a repeated widget reads without the repeat, and saves again', async () => {
    const widget = { id: 'tasks', enabled: true, position: 0 };
    await prisma.dashboardConfig.create({ data: { userId: admin.user.id, widgets: [widget, { ...widget, position: 1 }] } });

    const { widgets } = await asAdmin().dashboard.getConfig();

    expect(widgets.filter(w => w.id === 'tasks')).toEqual([widget]);
    await expect(asAdmin().dashboard.saveConfig({ widgets })).resolves.toEqual({ ok: true });
  });
});
