/**
 * Deletes whose check for dependents must hold (#343, CLAUDE.md Development Patterns rule 3): a
 * planning group with events or rows, a user who authored a layout revision, a vendor used by a row,
 * and a vendor's NAV unlink, which deactivates it (#348).
 * A dependent that arrives while the delete runs gets the check's answer, never a 500 and never a lost
 * reference; a delete that commits first makes the late reference fail on its foreign key, leaving no
 * orphan. An unlink deletes nothing: a row that takes the vendor after it commits keeps the inactive
 * vendor, as any later assignment does (accepted in #348). Each race holds the other side's
 * transaction open and waits until the database blocks on it.
 */

import { beforeEach, describe, expect, it } from 'vitest';

import { HARD_DELETE_CONFIRM_PHRASE } from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { createCallerAs, createTestUser, setupTestDb } from './helpers';
import { createCalendarFixture, type CalendarFixture } from './helpers/calendarFixture';
import { whileHeld } from './helpers/heldTransaction';

let prisma: PrismaClient;

beforeEach(async () => {
  prisma = await setupTestDb();
});

const GROUP_NOT_EMPTY = 'Il gruppo contiene ancora eventi o righe — riassegnale prima di eliminarlo';
const VENDOR_IN_USE = 'Impossibile eliminare: il fornitore è usato in 1 righe di collection';
const VENDOR_NAV_LINKED = 'Impossibile eliminare definitivamente un fornitore collegato a NAV. Usa "Scollega da NAV" prima.';
const REVISION_AUTHOR =
  "L'utente ha creato revisioni del collection layout, che restano nello storico: disattivalo invece di eliminarlo definitivamente.";

async function layoutOf(f: CalendarFixture) {
  const layout = await prisma.collectionLayout.create({ data: { brandId: f.brandId, seasonId: f.seasonId } });
  const group = await prisma.collectionGroup.create({ data: { collectionLayoutId: layout.id, name: 'Gruppo' } });
  return { layoutId: layout.id, groupId: group.id };
}

async function rowIn(f: CalendarFixture) {
  const { layoutId, groupId } = await layoutOf(f);
  return prisma.collectionLayoutRow.create({
    data: {
      collectionLayoutId: layoutId, groupId, planningGroupId: f.planningGroupId,
      gender: 'MAN', line: 'Line', status: 'TEST', productCategory: 'TEST',
    },
  });
}

const eventIn = (f: CalendarFixture) =>
  prisma.calendarEvent.create({
    data: { calendarId: f.calendarId, planningGroupId: f.planningGroupId, title: 'Ev', startAt: new Date('2099-02-01'), allDay: true },
  });

async function revisionBy(f: CalendarFixture, userId: string) {
  const { layoutId } = await layoutOf(f);
  return prisma.collectionLayoutRevision.create({
    data: { collectionLayoutId: layoutId, revisionNumber: 1, revisionTypeValue: 'TEST', cause: 'MANUAL', createdByUserId: userId },
  });
}

describe('planningGroup.delete', () => {
  const CHILDREN = {
    event: { table: 'calendar_events', create: eventIn },
    row: { table: 'collection_layout_rows', create: rowIn },
  } as const;

  it.each(Object.keys(CHILDREN) as (keyof typeof CHILDREN)[])(
    'answers with its own refusal when an %s moves into the group during the delete, and keeps both',
    async kind => {
      const f = await createCalendarFixture(prisma, { prefix: 'DPG' });
      const target = await prisma.planningGroup.create({ data: { calendarId: f.calendarId, name: `Target ${f.uid}` } });
      const child = await CHILDREN[kind].create(f);
      const admin = await createCallerAs('admin');

      const outcome = await whileHeld(
        holder => holder.query(`UPDATE ${CHILDREN[kind].table} SET "planningGroupId" = $1 WHERE id = $2`, [target.id, child.id]),
        () => admin.planningGroup.delete({ id: target.id })
      );

      expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT', message: GROUP_NOT_EMPTY } });
      expect(await prisma.planningGroup.count({ where: { id: target.id } })).toBe(1);
    }
  );

  it('refuses an event moving into a group whose delete committed first', async () => {
    const f = await createCalendarFixture(prisma, { prefix: 'DPF' });
    const target = await prisma.planningGroup.create({ data: { calendarId: f.calendarId, name: `Target ${f.uid}` } });
    const event = await eventIn(f);

    const outcome = await whileHeld(
      holder => holder.query('DELETE FROM planning_groups WHERE id = $1', [target.id]),
      () => prisma.calendarEvent.update({ where: { id: event.id }, data: { planningGroupId: target.id } })
    );

    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'P2003' } });
    expect((await prisma.calendarEvent.findUniqueOrThrow({ where: { id: event.id } })).planningGroupId).toBe(f.planningGroupId);
  });
});

describe('users.hardDelete', () => {
  const hardDelete = async (id: string) =>
    (await createCallerAs('admin')).users.hardDelete({ id, confirmPhrase: HARD_DELETE_CONFIRM_PHRASE });
  const failureAudits = (id: string) =>
    prisma.auditLog.findMany({ where: { action: 'USER_HARD_DELETE', targetId: id, result: 'FAILURE' } });

  it('refuses a user who authored a layout revision, says why, and audits the refusal', async () => {
    const f = await createCalendarFixture(prisma, { prefix: 'DUR' });
    const { user } = await createTestUser('editor');
    await revisionBy(f, user.id);

    await expect(hardDelete(user.id)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: REVISION_AUTHOR });

    expect(await prisma.user.count({ where: { id: user.id } })).toBe(1);
    const [audit] = await failureAudits(user.id);
    expect(audit?.metadata).toMatchObject({ errorCode: 'PRECONDITION_FAILED' });
  });

  it('gives the same answer when a revision is attributed to the user during the delete', async () => {
    const f = await createCalendarFixture(prisma, { prefix: 'DUC' });
    const [{ user: victim }, { user: author }] = await Promise.all([createTestUser('editor'), createTestUser('editor')]);
    const revision = await revisionBy(f, author.id);

    const outcome = await whileHeld(
      holder => holder.query('UPDATE collection_layout_revisions SET "createdByUserId" = $1 WHERE id = $2', [victim.id, revision.id]),
      () => hardDelete(victim.id)
    );

    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'PRECONDITION_FAILED', message: REVISION_AUTHOR } });
    expect(await prisma.user.count({ where: { id: victim.id } })).toBe(1);
    expect(await failureAudits(victim.id)).toHaveLength(1);
  });

  it('refuses a revision attributed to a user whose delete committed first', async () => {
    const f = await createCalendarFixture(prisma, { prefix: 'DUF' });
    const [{ user: victim }, { user: author }] = await Promise.all([createTestUser('editor'), createTestUser('editor')]);
    const revision = await revisionBy(f, author.id);

    const outcome = await whileHeld(
      holder => holder.query('DELETE FROM users WHERE id = $1', [victim.id]),
      () => prisma.collectionLayoutRevision.update({ where: { id: revision.id }, data: { createdByUserId: victim.id } })
    );

    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'P2003' } });
    expect((await prisma.collectionLayoutRevision.findUniqueOrThrow({ where: { id: revision.id } })).createdByUserId).toBe(author.id);
  });
});

const vendor = (navVendorId?: string) =>
  prisma.vendor.create({ data: { name: `Fornitore ${crypto.randomUUID().slice(0, 8)}`, navVendorId } });
/** A NAV vendor a local one can link to; returns its number. */
const navVendor = async () =>
  (await prisma.navVendor.create({ data: { navNo: `V${crypto.randomUUID().slice(0, 8)}`, name: 'NAV', syncedAt: new Date() } })).navNo;

describe('vendors.hardDelete', () => {
  const hardDelete = async (id: string) =>
    (await createCallerAs('admin')).vendors.hardDelete({ id, confirmPhrase: HARD_DELETE_CONFIRM_PHRASE });
  const failureAudits = (id: string) =>
    prisma.auditLog.findMany({ where: { action: 'VENDOR_HARD_DELETE', targetId: id, result: 'FAILURE' } });

  // #346: the NAV link is the delete's condition, not a read before it.
  it('refuses when a NAV link is written during the delete, and the vendor stays linked', async () => {
    const [target, navNo] = await Promise.all([vendor(), navVendor()]);

    const outcome = await whileHeld(
      holder => holder.query('UPDATE vendors SET "navVendorId" = $1 WHERE id = $2', [navNo, target.id]),
      () => hardDelete(target.id)
    );

    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'BAD_REQUEST', message: VENDOR_NAV_LINKED } });
    expect(await prisma.vendor.findUniqueOrThrow({ where: { id: target.id } })).toMatchObject({ navVendorId: navNo });
  });

  // #346: every refusal leaves its FAILURE row, as a user's hard delete does.
  it.each([
    ['not found', async () => crypto.randomUUID(), 'NOT_FOUND'],
    ['linked to NAV', async () => (await vendor(await navVendor())).id, 'BAD_REQUEST'],
    ['used by a row', async () => {
      const target = await vendor();
      const row = await rowIn(await createCalendarFixture(prisma, { prefix: 'DVA' }));
      await prisma.collectionLayoutRow.update({ where: { id: row.id }, data: { vendorId: target.id } });
      return target.id;
    }, 'PRECONDITION_FAILED'],
  ])('a refusal (%s) is audited as a FAILURE with its code', async (_case, given, code) => {
    const id = await given();

    await expect(hardDelete(id)).rejects.toMatchObject({ code });

    expect(await failureAudits(id)).toMatchObject([{ metadata: { errorCode: code } }]);
  });

  it('refuses when a row takes the vendor during the delete, and the row keeps it', async () => {
    const f = await createCalendarFixture(prisma, { prefix: 'DVC' });
    const [target, row] = await Promise.all([vendor(), rowIn(f)]);

    const outcome = await whileHeld(
      holder => holder.query('UPDATE collection_layout_rows SET "vendorId" = $1 WHERE id = $2', [target.id, row.id]),
      () => hardDelete(target.id)
    );

    expect(outcome).toMatchObject({
      status: 'rejected',
      reason: { code: 'PRECONDITION_FAILED', message: VENDOR_IN_USE },
    });
    expect((await prisma.collectionLayoutRow.findUniqueOrThrow({ where: { id: row.id } })).vendorId).toBe(target.id);
    expect(await prisma.vendor.count({ where: { id: target.id } })).toBe(1);
  });

  it('still answers with the count for rows already using it', async () => {
    const f = await createCalendarFixture(prisma, { prefix: 'DVN' });
    const target = await vendor();
    const row = await rowIn(f);
    await prisma.collectionLayoutRow.update({ where: { id: row.id }, data: { vendorId: target.id } });

    await expect(hardDelete(target.id)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: VENDOR_IN_USE,
    });
  });

  it('refuses a row taking a vendor whose delete committed first', async () => {
    const f = await createCalendarFixture(prisma, { prefix: 'DVF' });
    const [target, row] = await Promise.all([vendor(), rowIn(f)]);

    const outcome = await whileHeld(
      holder => holder.query('DELETE FROM vendors WHERE id = $1', [target.id]),
      () => prisma.collectionLayoutRow.update({ where: { id: row.id }, data: { vendorId: target.id } })
    );

    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'P2003' } });
    expect((await prisma.collectionLayoutRow.findUniqueOrThrow({ where: { id: row.id } })).vendorId).toBeNull();
  });
});

describe('vendors.unlink', () => {
  const unlink = async (id: string) => (await createCallerAs('admin')).vendors.unlink({ id });
  const audits = (id: string, result: 'SUCCESS' | 'FAILURE') =>
    prisma.auditLog.findMany({ where: { action: 'VENDOR_NAV_UNLINK', targetId: id, result } });
  const VENDOR_LINKED_ROWS = 'Impossibile scollegare: il fornitore è usato in 1 righe di collection';

  it('clears the link, deactivates the vendor and audits the success', async () => {
    const target = await vendor(await navVendor());

    await expect(unlink(target.id)).resolves.toEqual({ success: true });

    expect(await prisma.vendor.findUniqueOrThrow({ where: { id: target.id } })).toMatchObject({ navVendorId: null, isActive: false });
    expect(await audits(target.id, 'SUCCESS')).toMatchObject([
      { metadata: { name: target.name, previousNavVendorId: target.navVendorId } },
    ]);
  });

  // #348: the vendor is locked before the rows are counted, so a row taking it meanwhile is counted.
  it('refuses when a row takes the vendor during the unlink, and the vendor stays linked and active', async () => {
    const f = await createCalendarFixture(prisma, { prefix: 'DVU' });
    const [target, row] = await Promise.all([navVendor().then(vendor), rowIn(f)]);

    const outcome = await whileHeld(
      holder => holder.query('UPDATE collection_layout_rows SET "vendorId" = $1 WHERE id = $2', [target.id, row.id]),
      () => unlink(target.id)
    );

    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'PRECONDITION_FAILED', message: VENDOR_LINKED_ROWS } });
    expect(await prisma.vendor.findUniqueOrThrow({ where: { id: target.id } })).toMatchObject({
      navVendorId: target.navVendorId, isActive: true,
    });
    expect(await audits(target.id, 'FAILURE')).toMatchObject([{ metadata: { errorCode: 'PRECONDITION_FAILED' } }]);
  });

  it('a second unlink waiting on the first answers that the vendor is no longer linked', async () => {
    const target = await vendor(await navVendor());

    const outcome = await whileHeld(
      holder => holder.query('UPDATE vendors SET "navVendorId" = NULL, "isActive" = false WHERE id = $1', [target.id]),
      () => unlink(target.id)
    );

    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'BAD_REQUEST' } });
    expect(await audits(target.id, 'SUCCESS')).toEqual([]);
  });

  // #348: every refusal leaves its FAILURE row, as the vendor's hard delete does.
  it.each([
    ['not found', async () => crypto.randomUUID(), 'NOT_FOUND'],
    ['not linked to NAV', async () => (await vendor()).id, 'BAD_REQUEST'],
    ['used by a row', async () => {
      const target = await vendor(await navVendor());
      const row = await rowIn(await createCalendarFixture(prisma, { prefix: 'DVR' }));
      await prisma.collectionLayoutRow.update({ where: { id: row.id }, data: { vendorId: target.id } });
      return target.id;
    }, 'PRECONDITION_FAILED'],
  ])('a refusal (%s) is audited as a FAILURE with its code', async (_case, given, code) => {
    const id = await given();

    await expect(unlink(id)).rejects.toMatchObject({ code });

    expect(await audits(id, 'FAILURE')).toMatchObject([{ metadata: { errorCode: code } }]);
  });
});
