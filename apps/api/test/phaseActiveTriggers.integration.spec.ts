/**
 * A retired phase receives no work (#251, owner decision #44 a), whoever writes: four triggers
 * (`20261203000000_phase_active_triggers`, SQLSTATE `LK002`) refuse a row, an active event or a
 * template item newly put on a retired phase, a row reopened or an event uncancelled on one, and the
 * retirement of a phase still in use.
 *
 * - Shape: what Prisma raises for a refusal, and that `isRetiredPhaseRefusal` matches only it.
 * - What each trigger refuses and allows, legacy rows (saved before the rule) included.
 * - Through the API: each place that maps the refusal answers with its own text and writes nothing;
 *   a completed row on a retired phase is reopened onto an active one in one step.
 * - Races: each write against the retirement, in both orders, on raw connections.
 */

import { randomUUID } from 'crypto';

import { TRPCError } from '@trpc/server';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import { Client } from 'pg';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { COLLECTION_STATUS } from '@luke/core';
import { Prisma, type PrismaClient } from '@luke/db';

import { isRetiredPhaseRefusal, refuseOnRetiredPhase, RETIRED_PHASE_CHOSEN } from '../src/lib/error';
import { REOPEN_ON_RETIRED_PHASE, setRowCompleted } from '../src/services/collectionLayout.service';
import { exemptTransaction } from '../src/services/editLock.service';

import {
  asLegacy,
  createCalendarFixture,
  createCallerWithSession,
  createTestEvent,
  createTestFunction,
  createTestTemplate,
  createTestUser,
  expectedOf,
  setupTestDb,
  type CalendarFixture,
} from './helpers';
import { onOwnConnection, whileHeld } from './helpers/heldTransaction';

import type { UserSession } from '../src/lib/auth';

let prisma: PrismaClient;
let adminSession: UserSession;
let place: CalendarFixture;
let layoutId: string;
let groupId: string;
let functionId: string;

const asAdmin = () => createCallerWithSession(adminSession);
const uid = () => randomUUID().slice(0, 8);
const START = new Date('2099-06-01T09:00:00.000Z');

const rejectionOf = async (write: Promise<unknown>) => write.then(() => undefined, (err: unknown) => err);

const newPhase = (isActive = true) => prisma.phase.create({ data: { value: `PAT_${uid()}`, label: `Fase ${uid()}`, isActive } });
const retire = (id: string) => prisma.phase.update({ where: { id }, data: { isActive: false } });

function newRow(phaseId: string | null, { completed = false } = {}, db: Prisma.TransactionClient = prisma) {
  return db.collectionLayoutRow.create({
    data: {
      collectionLayoutId: layoutId, groupId, planningGroupId: place.planningGroupId,
      gender: 'MAN', line: `Row ${uid()}`, status: COLLECTION_STATUS[0], productCategory: 'TEST',
      phaseId, completedAt: completed ? new Date() : null,
    },
  });
}

/** One event per phase: a planning group holds a single active event per phase. */
const newEvent = (phaseId: string | null, { cancelled = false } = {}, db: Prisma.TransactionClient = prisma) =>
  createTestEvent(db, place, [], { startAt: START, cancelled, phaseId });

async function newItem(phaseId: string | null, db: Prisma.TransactionClient = prisma) {
  const template = await createTestTemplate(db, [{ title: 'Item', functionIds: [], phaseId }]);
  return { template, item: template.items[0]! };
}

/** A procedure's refusal that came from a trigger, mapped where the write happens. */
function expectTriggerRefusal(err: unknown, message: string): asserts err is TRPCError {
  if (!(err instanceof TRPCError)) throw new Error(`expected a TRPCError, got ${String(err)}`);
  expect(err).toMatchObject({ code: 'PRECONDITION_FAILED', message });
  expect(getHTTPStatusCodeFromError(err)).toBe(412);
  expect(isRetiredPhaseRefusal(err.cause)).toBe(true);
}

beforeAll(async () => {
  prisma = await setupTestDb();
  adminSession = (await createTestUser('admin')).session;
  place = await createCalendarFixture(prisma, { prefix: 'PAT' });
  const layout = await asAdmin().collectionLayout.getOrCreate({ brandId: place.brandId, seasonId: place.seasonId, availableGenders: ['MAN'] });
  layoutId = layout.id;
  groupId = (await asAdmin().collectionLayout.groups.create({ collectionLayoutId: layoutId, data: { name: 'Gruppo' } })).id;
  functionId = (await createTestFunction(prisma, true, 'pat')).id;
});

afterEach(() => {
  vi.restoreAllMocks();
});

it('the migration installs the four triggers, enabled', async () => {
  const rows = await prisma.$queryRaw<{ tgname: string; tgenabled: string }[]>`
    SELECT tgname, tgenabled::text AS tgenabled FROM pg_trigger WHERE tgname = ANY(${[
      'collection_layout_row_phase_active',
      'calendar_event_phase_active',
      'milestone_template_item_phase_active',
      'phase_retirement_unused',
    ]}::text[]) ORDER BY tgname`;
  expect(rows).toEqual([
    { tgname: 'calendar_event_phase_active', tgenabled: 'O' },
    { tgname: 'collection_layout_row_phase_active', tgenabled: 'O' },
    { tgname: 'milestone_template_item_phase_active', tgenabled: 'O' },
    { tgname: 'phase_retirement_unused', tgenabled: 'O' },
  ]);
});

describe('the refusal as Prisma raises it', () => {
  it.each([
    ['a model insert of a row', 'P2039', (off: string) => newRow(off)],
    ['a raw move of an event', 'P2010', async (off: string) => {
      const event = await newEvent(null);
      return prisma.$executeRaw`UPDATE calendar_events SET "phaseId" = ${off} WHERE id = ${event.id}`;
    }],
  ])('%s: %s, recognised and mapped', async (_case, code, write) => {
    const off = await newPhase(false);

    const err = await rejectionOf(write(off.id));

    expect(err).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(err).toMatchObject({ code });
    expect(isRetiredPhaseRefusal(err)).toBe(true);
    const mapped = await rejectionOf(refuseOnRetiredPhase('refused', () => Promise.reject(err)));
    expect(mapped).toMatchObject({ code: 'PRECONDITION_FAILED', message: 'refused', cause: err });
  });

  it('another trigger refusal is not recognised, and the mapping passes it on unchanged', async () => {
    const event = await newEvent(null);

    const err = await rejectionOf(prisma.$executeRaw`UPDATE calendar_events SET "startAt" = '1800-01-01' WHERE id = ${event.id}`);

    expect(err).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(isRetiredPhaseRefusal(err)).toBe(false);
    expect(await rejectionOf(refuseOnRetiredPhase('refused', () => Promise.reject(err)))).toBe(err);
  });
});

describe('what each trigger refuses', () => {
  it.each([
    ['a row moved to it', async (off: string) => {
      const row = await newRow(null);
      return prisma.collectionLayoutRow.update({ where: { id: row.id }, data: { phaseId: off } });
    }],
    ['a completed row on it reopened', async (off: string) => {
      const row = await asLegacy(prisma, tx => newRow(off, { completed: true }, tx));
      return prisma.collectionLayoutRow.update({ where: { id: row.id }, data: { completedAt: null } });
    }],
    ['an active event inserted on it', (off: string) => newEvent(off)],
    ['a cancelled event on it uncancelled', async (off: string) => {
      const event = await newEvent(off, { cancelled: true });
      return prisma.calendarEvent.update({ where: { id: event.id }, data: { cancelledAt: null, cancelReason: null } });
    }],
    ['a template item inserted on it', (off: string) => newItem(off)],
    ['a template item moved to it', async (off: string) => {
      const { item } = await newItem(null);
      return prisma.milestoneTemplateItem.update({ where: { id: item.id }, data: { phaseId: off } });
    }],
  ])('%s', async (_case, write) => {
    const off = await newPhase(false);
    expect(isRetiredPhaseRefusal(await rejectionOf(write(off.id)))).toBe(true);
  });

  it.each([
    ['an open row', (id: string) => newRow(id)],
    ['an active event', (id: string) => newEvent(id)],
    ['a template item', (id: string) => newItem(id)],
  ])('the retirement of a phase used by %s', async (_case, use) => {
    const phase = await newPhase();
    await use(phase.id);

    expect(isRetiredPhaseRefusal(await rejectionOf(retire(phase.id)))).toBe(true);
    expect((await prisma.phase.findUniqueOrThrow({ where: { id: phase.id } })).isActive).toBe(true);
  });
});

describe('what each trigger allows', () => {
  it('retiring a phase used only by completed rows and cancelled events', async () => {
    const phase = await newPhase();
    await Promise.all([newRow(phase.id, { completed: true }), newEvent(phase.id, { cancelled: true })]);

    await expect(retire(phase.id)).resolves.toMatchObject({ isActive: false });
  });

  it('restoring a retired phase that legacy work still uses', async () => {
    const off = await newPhase(false);
    await asLegacy(prisma, async tx => {
      await newRow(off.id, {}, tx);
      await newEvent(off.id, {}, tx);
    });

    await expect(asAdmin().phase.restore({ id: off.id })).resolves.toEqual({ success: true });
  });

  it('a cancelled event inserted on a retired phase', async () => {
    const off = await newPhase(false);
    await expect(newEvent(off.id, { cancelled: true })).resolves.toBeDefined();
  });

  /** A row, an event and a template item saved on the phase before it was retired. */
  interface Legacy { rowId: string; eventId: string; itemId: string }

  it.each([
    ['an edit that leaves the phase', (l: Legacy) => Promise.all([
      prisma.collectionLayoutRow.update({ where: { id: l.rowId }, data: { line: 'Renamed', phaseId: undefined } }),
      prisma.$executeRaw`UPDATE collection_layout_rows SET "phaseId" = "phaseId", line = 'Same' WHERE id = ${l.rowId}`,
      prisma.$executeRaw`UPDATE calendar_events SET "phaseId" = "phaseId", "cancelledAt" = NULL, title = 'Same' WHERE id = ${l.eventId}`,
      prisma.$executeRaw`UPDATE milestone_template_items SET "phaseId" = "phaseId", title = 'Same' WHERE id = ${l.itemId}`,
    ])],
    ['completing the row and cancelling the event', (l: Legacy) => Promise.all([
      prisma.collectionLayoutRow.update({ where: { id: l.rowId }, data: { completedAt: new Date() } }),
      prisma.calendarEvent.update({ where: { id: l.eventId }, data: { cancelledAt: new Date(), cancelReason: 'test' } }),
    ])],
    ['moving each off the phase, to none', (l: Legacy) => Promise.all([
      prisma.collectionLayoutRow.update({ where: { id: l.rowId }, data: { phaseId: null } }),
      prisma.calendarEvent.update({ where: { id: l.eventId }, data: { phaseId: null } }),
      prisma.milestoneTemplateItem.update({ where: { id: l.itemId }, data: { phaseId: null } }),
    ])],
  ])('on legacy rows, %s', async (_case, write) => {
    const off = await newPhase(false);
    const legacy = await asLegacy(prisma, async tx => ({
      rowId: (await newRow(off.id, {}, tx)).id,
      eventId: (await newEvent(off.id, {}, tx)).id,
      itemId: (await newItem(off.id, tx)).item.id,
    }));

    await expect(write(legacy)).resolves.toBeDefined();
  });

  it('the foreign key setting an event and a template item to none (ON DELETE SET NULL)', async () => {
    const phase = await newPhase();
    const [event, { item }] = await Promise.all([newEvent(phase.id, { cancelled: true }), newItem(null)]);
    await asLegacy(prisma, tx => tx.milestoneTemplateItem.update({ where: { id: item.id }, data: { phaseId: phase.id } }));
    // A retired phase with no rows can be deleted outright; the events and items pointing to it lose it.
    await asLegacy(prisma, tx => tx.phase.update({ where: { id: phase.id }, data: { isActive: false } }));

    await prisma.phase.delete({ where: { id: phase.id } });

    expect((await prisma.calendarEvent.findUniqueOrThrow({ where: { id: event.id } })).phaseId).toBeNull();
    expect((await prisma.milestoneTemplateItem.findUniqueOrThrow({ where: { id: item.id } })).phaseId).toBeNull();
  });
});

describe('through the API, each place answers PRECONDITION_FAILED with its own text and writes nothing', () => {
  it.each([
    ['rows.create', RETIRED_PHASE_CHOSEN, async (off: string) => {
      const line = `Create ${uid()}`;
      return {
        call: () => asAdmin().collectionLayout.rows.create({
          groupId, gender: 'MAN', line, status: COLLECTION_STATUS[0], productCategory: 'TEST', skuForecast: null, qtyForecast: null, phaseId: off,
        }),
        written: () => prisma.collectionLayoutRow.count({ where: { line } }),
      };
    }],
    ['rows.update moving the phase', RETIRED_PHASE_CHOSEN, async (off: string) => {
      const row = await newRow(null);
      return {
        call: () => asAdmin().collectionLayout.rows.update({ rowId: row.id, data: { phaseId: off } }),
        written: () => prisma.collectionLayoutRow.count({ where: { id: row.id, phaseId: off } }),
      };
    }],
    ['createMilestone', RETIRED_PHASE_CHOSEN, async (off: string) => {
      const title = `Create ${uid()}`;
      return {
        call: () => asAdmin().seasonCalendar.createMilestone({
          planningGroupId: place.planningGroupId, title, startAt: START.toISOString(), visibilityFunctionIds: [functionId], phaseId: off,
        }),
        written: () => prisma.calendarEvent.count({ where: { title } }),
      };
    }],
    ['updateMilestone moving the phase', RETIRED_PHASE_CHOSEN, async (off: string) => {
      const event = await newEvent(null);
      const expected = await expectedOf(prisma, event.id);
      return {
        call: () => asAdmin().seasonCalendar.updateMilestone({ id: event.id, data: { phaseId: off }, expected }),
        written: () => prisma.calendarEvent.count({ where: { id: event.id, phaseId: off } }),
      };
    }],
    ['uncancelMilestone', 'Impossibile ripristinare: la fase dell\'evento è stata ritirata.', async (off: string) => {
      const event = await newEvent(off, { cancelled: true });
      return {
        call: () => asAdmin().seasonCalendar.uncancelMilestone({ id: event.id }),
        written: () => prisma.calendarEvent.count({ where: { id: event.id, cancelledAt: null } }),
      };
    }],
    ['applyTemplate of a legacy item', 'Il modello usa una fase ritirata: aggiornalo prima di applicarlo.', async (off: string) => {
      const { template } = await asLegacy(prisma, tx => newItem(off, tx));
      const group = await prisma.planningGroup.create({ data: { calendarId: place.calendarId, name: `G ${uid()}` } });
      return {
        call: () => asAdmin().seasonCalendar.applyTemplate({ planningGroupId: group.id, templateId: template.id, anchorDate: '2099-03-01' }),
        written: () => prisma.calendarEvent.count({ where: { planningGroupId: group.id } }),
      };
    }],
    ['createTemplateItem', RETIRED_PHASE_CHOSEN, async (off: string) => {
      const { template } = await newItem(null);
      return {
        call: () => asAdmin().seasonCalendar.createTemplateItem({
          templateId: template.id, title: 'New', offsetDays: 0, visibilityFunctionIds: [functionId], phaseId: off,
        }),
        written: () => prisma.milestoneTemplateItem.count({ where: { templateId: template.id, title: 'New' } }),
      };
    }],
    ['updateTemplateItem moving the phase', RETIRED_PHASE_CHOSEN, async (off: string) => {
      const { item } = await newItem(null);
      return {
        call: () => asAdmin().seasonCalendar.updateTemplateItem({ id: item.id, phaseId: off }),
        written: () => prisma.milestoneTemplateItem.count({ where: { id: item.id, phaseId: off } }),
      };
    }],
  ])('%s', async (_name, message, prepare) => {
    const off = await newPhase(false);
    const { call, written } = await prepare(off.id);

    expectTriggerRefusal(await rejectionOf(call()), message);
    expect(await written()).toBe(0);
  });

  it('phase.remove counts template items, and names them', async () => {
    const phase = await newPhase();
    await newItem(phase.id);

    await expect(asAdmin().phase.remove({ id: phase.id })).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('1 voci di modello') });
  });

  it('phase.remove past its counts: the trigger refuses, CONFLICT, still active, no audit row', async () => {
    const phase = await newPhase();
    await newItem(phase.id);
    vi.spyOn(prisma.milestoneTemplateItem, 'count').mockResolvedValue(0);

    await expect(asAdmin().phase.remove({ id: phase.id })).rejects.toMatchObject({
      code: 'CONFLICT', message: 'La fase è appena stata assegnata. Ricarica e riprova.',
    });
    expect((await prisma.phase.findUniqueOrThrow({ where: { id: phase.id } })).isActive).toBe(true);
    expect(await prisma.auditLog.count({ where: { action: 'PHASE_CATALOG_REMOVE', targetId: phase.id } })).toBe(0);
  });
});

describe('through the API, an edit that echoes a legacy record\'s retired phase is saved', () => {
  it.each([
    ['rows.update', async (off: string) => {
      const row = await asLegacy(prisma, tx => newRow(off, {}, tx));
      return () => asAdmin().collectionLayout.rows.update({ rowId: row.id, data: { phaseId: off, line: 'Echoed' } });
    }],
    ['updateMilestone', async (off: string) => {
      const event = await asLegacy(prisma, tx => newEvent(off, {}, tx));
      const expected = await expectedOf(prisma, event.id);
      return () => asAdmin().seasonCalendar.updateMilestone({ id: event.id, data: { phaseId: off, title: 'Echoed' }, expected });
    }],
    ['updateTemplateItem', async (off: string) => {
      const { item } = await asLegacy(prisma, tx => newItem(off, tx));
      return () => asAdmin().seasonCalendar.updateTemplateItem({ id: item.id, phaseId: off, title: 'Echoed' });
    }],
  ])('%s', async (_name, prepare) => {
    const off = await newPhase(false);
    const call = await prepare(off.id);

    await expect(call()).resolves.toBeDefined();
  });
});

describe('rows.setCompleted on a completed row whose phase was retired', () => {
  async function completedOnRetired() {
    const phase = await newPhase();
    const row = await newRow(phase.id, { completed: true });
    await retire(phase.id);
    return { row, retiredId: phase.id };
  }
  const reopen = (rowId: string, phaseId?: string) =>
    asAdmin().collectionLayout.rows.setCompleted({ rowId, completed: false, note: 'riapertura di test', phaseId });

  it('without a phase: refused, still completed', async () => {
    const { row } = await completedOnRetired();

    await expect(reopen(row.id)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: REOPEN_ON_RETIRED_PHASE });
    expect((await prisma.collectionLayoutRow.findUniqueOrThrow({ where: { id: row.id } })).completedAt).not.toBeNull();
  });

  it('onto an active phase: reopened and moved in one step, with its history and audit row', async () => {
    const { row, retiredId } = await completedOnRetired();
    const target = await newPhase();

    const result = await reopen(row.id, target.id);

    expect(result).toMatchObject({ completedAt: null, phaseId: target.id });
    expect(await prisma.collectionRowPhaseHistory.count({ where: { rowId: row.id, phaseId: target.id } })).toBe(1);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'COLLECTION_ROW_REOPEN', targetId: row.id } });
    expect(audit.metadata).toMatchObject({ oldPhaseId: retiredId, newPhaseId: target.id });
  });

  it('onto another retired phase: refused by the database, nothing written', async () => {
    const { row } = await completedOnRetired();
    const off = await newPhase(false);

    expectTriggerRefusal(await rejectionOf(reopen(row.id, off.id)), RETIRED_PHASE_CHOSEN);
    expect(await prisma.collectionLayoutRow.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ phaseId: expect.not.stringMatching(off.id) });
    expect(await prisma.collectionRowPhaseHistory.count({ where: { rowId: row.id } })).toBe(0);
  });

  it('onto a phase that does not exist: NOT_FOUND, not a 500', async () => {
    const { row } = await completedOnRetired();

    await expect(reopen(row.id, randomUUID())).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('while another user holds the layout\'s edit lock: refused, as any phase move', async () => {
    const { row } = await completedOnRetired();
    const target = await newPhase();
    const other = await createTestUser('admin');
    const lock = await prisma.editLock.create({
      data: { entityType: 'COLLECTION_LAYOUT', entityId: layoutId, lockedByUserId: other.user.id, expiresAt: new Date(Date.now() + 60_000) },
    });
    try {
      await expect(reopen(row.id, target.id)).rejects.toMatchObject({ code: 'CONFLICT' });
      expect((await prisma.collectionLayoutRow.findUniqueOrThrow({ where: { id: row.id } })).completedAt).not.toBeNull();
    } finally {
      await prisma.editLock.delete({ where: { id: lock.id } });
    }
  });

  it('the service alone, past the router\'s check: the database refuses with the reopen text', async () => {
    const { row } = await completedOnRetired();

    const err = await rejectionOf(exemptTransaction(prisma, 'row-completion', tx => setRowCompleted(row.id, false, tx)));

    expectTriggerRefusal(err, REOPEN_ON_RETIRED_PHASE);
    expect((await prisma.collectionLayoutRow.findUniqueOrThrow({ where: { id: row.id } })).completedAt).not.toBeNull();
  });

  it.each([
    ['reopening a row on an active phase', async () => ({ rowId: (await newRow((await newPhase()).id, { completed: true })).id, completed: false })],
    ['completing a row', async () => ({ rowId: (await newRow(null)).id, completed: true })],
  ])('a phase given when %s: BAD_REQUEST', async (_case, prepare) => {
    const { rowId, completed } = await prepare();
    const target = await newPhase();

    await expect(asAdmin().collectionLayout.rows.setCompleted({ rowId, completed, note: 'motivazione', phaseId: target.id }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

describe('races: the second write waits for the first, then the trigger refuses it', () => {
  const retireRaw = (id: string) => (db: Client) => db.query('UPDATE phases SET "isActive" = false WHERE id = $1', [id]);
  const moveRow = (rowId: string, phaseId: string) => (db: Client) =>
    db.query('UPDATE collection_layout_rows SET "phaseId" = $2 WHERE id = $1', [rowId, phaseId]);
  const reopenRow = (rowId: string) => (db: Client) =>
    db.query('UPDATE collection_layout_rows SET "completedAt" = NULL WHERE id = $1', [rowId]);
  const moveEvent = (eventId: string, phaseId: string) => (db: Client) =>
    db.query('UPDATE calendar_events SET "phaseId" = $2 WHERE id = $1', [eventId, phaseId]);
  const uncancel = (eventId: string) => (db: Client) =>
    db.query('UPDATE calendar_events SET "cancelledAt" = NULL, "cancelReason" = NULL WHERE id = $1', [eventId]);
  const moveItem = (itemId: string, phaseId: string) => (db: Client) =>
    db.query('UPDATE milestone_template_items SET "phaseId" = $2 WHERE id = $1', [itemId, phaseId]);

  /** `use` gives a write that puts work on `phaseId`; it is raced against that phase's retirement. */
  type Use = (phaseId: string) => Promise<(db: Client) => Promise<unknown>>;

  const uses: [string, Use][] = [
    ['a row moved onto it', async phaseId => moveRow((await newRow(null)).id, phaseId)],
    ['a completed row on it reopened', async phaseId => reopenRow((await newRow(phaseId, { completed: true })).id)],
    ['an event moved onto it', async phaseId => moveEvent((await newEvent(null)).id, phaseId)],
    ['a cancelled event on it uncancelled', async phaseId => uncancel((await newEvent(phaseId, { cancelled: true })).id)],
    ['a template item moved onto it', async phaseId => moveItem((await newItem(null)).item.id, phaseId)],
  ];

  it.each(uses)('%s, then the retirement', async (_name, use) => {
    const phase = await newPhase();
    const write = await use(phase.id);

    const outcome = await whileHeld(write, () => onOwnConnection(retireRaw(phase.id)));

    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'LK002' } });
    expect((await prisma.phase.findUniqueOrThrow({ where: { id: phase.id } })).isActive).toBe(true);
  });

  it.each(uses)('the retirement, then %s', async (_name, use) => {
    const phase = await newPhase();
    const write = await use(phase.id);

    const outcome = await whileHeld(retireRaw(phase.id), () => onOwnConnection(write));

    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'LK002' } });
    expect((await prisma.phase.findUniqueOrThrow({ where: { id: phase.id } })).isActive).toBe(false);
  });
});

describe('summaries', () => {
  it('the time spent per phase names a retired phase marked (#251)', async () => {
    const [left, next] = await Promise.all([newPhase(), newPhase()]);
    const row = await newRow(next.id);
    await prisma.collectionRowPhaseHistory.createMany({
      data: [
        { rowId: row.id, phaseId: left.id, reachedAt: new Date('2099-01-01') },
        { rowId: row.id, phaseId: next.id, reachedAt: new Date('2099-01-11') },
      ],
    });
    await retire(left.id);

    const stats = await asAdmin().phaseHistory.layoutStats({ collectionLayoutId: layoutId });

    expect(stats.find(s => s.phaseId === left.id)).toMatchObject({ phaseLabel: `${left.label} (non attiva)`, avgDays: 10 });
  });
});

