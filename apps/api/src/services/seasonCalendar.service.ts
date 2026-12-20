import { randomUUID } from 'crypto';

import { TRPCError } from '@trpc/server';

import {
  addCalendarDays,
  calendarDateOf,
  eventDeleteBlock,
  isEventDateLocked as isEventDateLockedCore,
  isInstantInRange,
  planningGroupName,
  shiftEventByDays,
  startOfDayIn,
  utcMidnightOf,
  type CalendarDate,
  type CalendarEventInput,
  type CloneSeasonCalendarInput,
  type EventDatesExpected,
} from '@luke/core';
import { Prisma, type CalendarDaysRelevance, type CalendarEvent, type PrismaClient } from '@luke/db';

import { logAudit, logAuditMany, type AuditContext } from '../lib/auditLog';
import { getConfigOrDefault } from '../lib/configManager';
import { FOREIGN_KEYS, isForeignKeyViolation, isRecordNotFound, refuseOnRetiredPhase, RETIRED_PHASE_CHOSEN } from '../lib/error';
import { rootLogger } from '../lib/logger';
import { PERSON_REFERENCE_SELECT } from '../lib/personReference';

import { callerEventVisibility, type BrandScopeCtx } from './brandScope.service';
import { eventVisibilityWhere, hasBrandAccess, resolveBrandAccess } from './calendarAudience.service';
import { calendarGuard, exemptTransaction, guardedOrExempt, guardedTransaction, type EditGuard, type GuardedTx } from './editLock.service';
import { visibilityOf } from './eventMasking.service';
import {
  assertTemplateItemFunctionsActive,
  insertEventVisibilities,
  insertTemplateItemVisibilities,
  replaceEventVisibilities,
  replaceTemplateItemVisibilities,
  type FunctionCarrier,
} from './functionVisibility.service';

import type { FunctionBrands } from './context.service';

/** What applying a template answers when one of its items is on a retired phase (#251). */
const TEMPLATE_ON_RETIRED_PHASE = 'Il modello usa una fase ritirata: aggiornalo prima di applicarlo.';

const MS_PER_DAY = 86_400_000;
const logger = rootLogger.child({ module: 'season-calendar' });

/**
 * Warns when events are created with zero visibility rows — they still work (they fall back to
 * "visible to the whole brand" via `eventVisibilityWhere`'s permissive fallback) but that's a
 * safety net, not something template application or cloning should rely on producing.
 */
function warnIfOrphaned(orphanedEventIds: string[], fields: Record<string, unknown>, message: string): void {
  if (orphanedEventIds.length > 0) {
    logger.warn({ ...fields, orphanedEventIds }, message);
  }
}

/** A calendar write's client, and the context its audit rows are attributed to. */
type CalendarWriteCtx = AuditContext & { prisma: PrismaClient };

/** One event's function audience before (none, for a new event) and after a write. */
interface VisibilityChange {
  eventId: string;
  before?: readonly string[];
  after: readonly string[];
  eventDeleted?: true;
}

/**
 * Records, through the write's transaction, the events whose function audience changed (#222): the
 * function ids before and after, sorted, so the same set always reads the same. An unchanged set
 * gets no row, unless the event is deleted: a deletion ends every share of the event, its
 * per-person ones too.
 */
async function recordVisibilityChanges(ctx: AuditContext, tx: Prisma.TransactionClient, changes: readonly VisibilityChange[]) {
  const sorted = (ids: readonly string[]) => [...new Set(ids)].sort();
  await logAuditMany(ctx, changes.flatMap(({ eventId, before = [], after, eventDeleted }) => {
    const oldIds = sorted(before);
    const newIds = sorted(after);
    if (!eventDeleted && oldIds.join() === newIds.join()) return [];
    return [{
      action: 'CALENDAR_EVENT_VISIBILITY_CHANGED', targetType: 'CalendarEvent', targetId: eventId, result: 'SUCCESS' as const,
      metadata: { oldVisibilityFunctionIds: oldIds, newVisibilityFunctionIds: newIds, eventDeleted },
    }];
  }), { tx });
}

// ─── Calendar get/create ──────────────────────────────────────────────────────

/**
 * The id of a calendar's default PlanningGroup, created if missing (`create-if-absent`, #340: the one
 * write it may make in a calendar that already exists). Runs in the caller's guarded or exempt transaction.
 */
async function ensureDefaultPlanningGroup(
  calendarId: string,
  prisma: GuardedTx
): Promise<string> {
  const where = { calendarId, isDefault: true };
  const existing = await prisma.planningGroup.findFirst({ where, select: { id: true } });
  if (existing) return existing.id;
  // ON CONFLICT DO NOTHING: two first calls may both get here, and the loser's error would leave a
  // caller's transaction aborted — a caught P2002 could not be read past. Either way one row stands.
  // The default group stores no name (#128), so only the one-default index can conflict.
  await prisma.planningGroup.createMany({
    data: [{ calendarId, name: null, isDefault: true }],
    skipDuplicates: true,
  });
  const created = await prisma.planningGroup.findFirst({ where, select: { id: true } });
  if (!created) {
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Gruppo di pianificazione predefinito non creato' });
  }
  return created.id;
}

/**
 * The one way a brand+season calendar comes to exist: inserted if absent (the `(brandId, seasonId)`
 * unique key settles concurrent calls, rule 3), always with its default PlanningGroup — reads never
 * add either (ADR-056) — and audited `SEASON_CALENDAR_CREATE` in the same transaction when this call
 * inserted it, whichever path asked (#327). Runs in the caller's transaction and opens none, so callers
 * already in one (`collectionLayout.rows.create`, clone) do not nest it.
 *
 * @returns The calendar's and its default group's ids, and whether this call inserted the calendar.
 */
async function ensureSeasonCalendar(
  brandId: string,
  seasonId: string,
  tx: GuardedTx,
  audit: AuditContext
) {
  const { count } = await tx.seasonCalendar.createMany({ data: [{ brandId, seasonId }], skipDuplicates: true });
  const { id } = await tx.seasonCalendar.findUniqueOrThrow({
    where: { brandId_seasonId: { brandId, seasonId } },
    select: { id: true },
  });
  const created = count === 1;
  if (created) {
    await logAudit(audit, {
      action: 'SEASON_CALENDAR_CREATE', targetType: 'SeasonCalendar', targetId: id, result: 'SUCCESS',
      metadata: { brandId, seasonId },
    }, { tx });
  }
  return { calendarId: id, defaultGroupId: await ensureDefaultPlanningGroup(id, tx), created };
}

/**
 * The id of a brand+season's default PlanningGroup, creating (and auditing) the calendar and the group if missing.
 *
 * @returns The group's id, and whether this call created the calendar: the caller then pushes
 *   `calendar-updated` after its transaction commits (#330).
 */
export async function resolveDefaultPlanningGroupId(
  brandId: string,
  seasonId: string,
  tx: GuardedTx,
  audit: AuditContext
): Promise<{ planningGroupId: string; calendarCreated: boolean }> {
  const { defaultGroupId, created } = await ensureSeasonCalendar(brandId, seasonId, tx, audit);
  return { planningGroupId: defaultGroupId, calendarCreated: created };
}

/** A calendar as its page reads it: brand and season labels, event count. */
const CALENDAR_INCLUDE = {
  brand: { select: { code: true, name: true } },
  season: { select: { code: true, name: true, year: true } },
  _count: { select: { events: true } },
} as const;

/** The brand+season calendar, or `null` when there is none yet. Reads only: queries never write (ADR-056). */
export function findSeasonCalendar(brandId: string, seasonId: string, prisma: PrismaClient) {
  return prisma.seasonCalendar.findUnique({
    where: { brandId_seasonId: { brandId, seasonId } },
    include: CALENDAR_INCLUDE,
  });
}

/**
 * `Crea calendario`: `ensureSeasonCalendar` in a transaction. A repeated or concurrent call returns the
 * calendar that exists and writes nothing.
 *
 * @returns The calendar, and whether this call created it.
 * @throws NOT_FOUND when the brand or the season does not exist.
 */
export async function createSeasonCalendar(
  brandId: string,
  seasonId: string,
  ctx: AuditContext & { prisma: PrismaClient }
) {
  try {
    return await exemptTransaction(ctx.prisma, 'create-if-absent', async tx => {
      const { calendarId, created } = await ensureSeasonCalendar(brandId, seasonId, tx, ctx);
      const calendar = await tx.seasonCalendar.findUniqueOrThrow({ where: { id: calendarId }, include: CALENDAR_INCLUDE });
      return { calendar, created };
    });
  } catch (err) {
    if (isForeignKeyViolation(err, FOREIGN_KEYS.calendarBrand, FOREIGN_KEYS.calendarSeason)) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Brand o stagione non trovati' });
    }
    throw err;
  }
}

/**
 * Freezes a PlanningGroup's baseline: snapshots the current startAt/endAt of every event belonging
 * to it into baselineStartAt/baselineEndAt (written once, never updated afterwards), then sets
 * frozenAt. startAt/endAt remain freely editable after freeze — only the baseline snapshot is
 * immutable. Events added to the group after freeze simply keep a null baseline (excluded from
 * scheduling-variance comparisons) — freeze is never retroactively re-applied.
 *
 * @throws {TRPCError} NOT_FOUND if the planning group does not exist.
 * @throws {TRPCError} CONFLICT if the group was already frozen (re-freeze is not supported — the
 *   baseline must reflect the plan "as it was" at first freeze, never a later re-snapshot).
 *
 * A group plans only the phases it needs (#159): freezing does not ask for an event per phase of
 * the catalog.
 */
export async function freezePlanningGroup(planningGroupId: string, prisma: PrismaClient, guard: EditGuard) {
  return guardedTransaction(prisma, guard, async tx => {
    await acquireCalendarFreezeLock(tx);
    const group = await tx.planningGroup.findUnique({ where: { id: planningGroupId } });
    if (!group) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Gruppo di pianificazione non trovato' });
    }
    if (group.frozenAt) {
      throw new TRPCError({ code: 'CONFLICT', message: 'Gruppo di pianificazione già congelato' });
    }

    const events = await tx.calendarEvent.findMany({
      where: { planningGroupId },
      select: { id: true, startAt: true, endAt: true },
    });
    await snapshotEventBaselines(tx, events);

    return tx.planningGroup.update({
      where: { id: planningGroupId },
      data: { frozenAt: new Date() },
    });
  });
}

/**
 * Reverts `freezePlanningGroup`: clears the group's `frozenAt` and every one of its events' baseline
 * snapshot. Admin-only procedure (gated by `season_calendar:unfreeze`, granted only to the admin
 * wildcard) to correct an accidental or premature freeze — not a normal planning operation.
 *
 * @throws {TRPCError} NOT_FOUND if the planning group does not exist.
 * @throws {TRPCError} CONFLICT if the group is not currently frozen.
 */
export async function unfreezePlanningGroup(planningGroupId: string, prisma: PrismaClient, guard: EditGuard) {
  return guardedTransaction(prisma, guard, async tx => {
    await acquireCalendarFreezeLock(tx);
    const group = await tx.planningGroup.findUnique({ where: { id: planningGroupId } });
    if (!group) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Gruppo di pianificazione non trovato' });
    }
    if (!group.frozenAt) {
      throw new TRPCError({ code: 'CONFLICT', message: 'Gruppo di pianificazione non è congelato' });
    }

    await tx.calendarEvent.updateMany({
      where: { planningGroupId },
      data: { baselineStartAt: null, baselineEndAt: null },
    });

    return tx.planningGroup.update({
      where: { id: planningGroupId },
      data: { frozenAt: null },
    });
  });
}

/**
 * Amends an already-frozen PlanningGroup: assigns baselineStartAt/baselineEndAt to any event in the
 * group that still lacks one (i.e. created after the original freeze), using each event's current
 * startAt/endAt as its own baseline. Already-baselined events and the group's `frozenAt` are left
 * untouched — this only fills the gap left by later additions, it never re-snapshots the whole plan
 * (see `freezePlanningGroup` for why re-freezing the group itself isn't supported).
 *
 * @throws {TRPCError} NOT_FOUND if the planning group does not exist.
 * @throws {TRPCError} CONFLICT if the group isn't frozen (nothing to amend).
 */
export async function amendPlanningGroupFreeze(planningGroupId: string, prisma: PrismaClient, guard: EditGuard) {
  return guardedTransaction(prisma, guard, async tx => {
    await acquireCalendarFreezeLock(tx);
    const group = await tx.planningGroup.findUnique({ where: { id: planningGroupId } });
    if (!group) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Gruppo di pianificazione non trovato' });
    }
    if (!group.frozenAt) {
      throw new TRPCError({ code: 'CONFLICT', message: 'Gruppo di pianificazione non è congelato' });
    }

    const events = await tx.calendarEvent.findMany({
      where: { planningGroupId, baselineStartAt: null },
      select: { id: true, startAt: true, endAt: true },
    });
    await snapshotEventBaselines(tx, events);

    return { group, amendedCount: events.length };
  });
}

/** Snapshots each event's current startAt/endAt into its baselineStartAt/baselineEndAt. Shared by
 * freezePlanningGroup (all group events) and amendPlanningGroupFreeze (only events still missing one). */
async function snapshotEventBaselines(
  tx: GuardedTx,
  events: { id: string; startAt: Date; endAt: Date | null }[]
) {
  await Promise.all(
    events.map(event =>
      tx.calendarEvent.update({
        where: { id: event.id },
        data: { baselineStartAt: event.startAt, baselineEndAt: event.endAt },
      })
    )
  );
}

// ─── Post-freeze immutability ─────────────────────────────────────────────────

/** Minimal shape needed to evaluate whether a calendar event is post-freeze locked. */
type LockableEvent = {
  phaseId: string | null;
  startAt: Date;
  endAt: Date | null;
  allDay: boolean;
  planningGroup: { frozenAt: Date | null };
};

/**
 * Thin adapter over the shared `@luke/core` predicate — only reshapes the server's nested
 * `planningGroup.frozenAt` into the flat `frozenAt` the shared function expects. The client has no
 * mirror of this lock — it depends on the business time zone — and receives the result as
 * `dateLocked` from `listMilestonesDb`. The only way to move a locked event is a *motivated* reschedule
 * (`rescheduleMilestone`, reason audited) — title/phaseId have no equivalent path, only unfreezing
 * the group lifts the lock.
 */
export function isEventDateLocked(event: LockableEvent, timeZone: string, now: Date = new Date()): boolean {
  return isEventDateLockedCore({ ...event, frozenAt: event.planningGroup.frozenAt }, timeZone, now);
}

// ─── Delete ──────────────────────────────────────────────────────────────────

export const CALENDAR_FREEZE_LOCK_KEY = 'calendar-freeze';

/**
 * Serializes freezing a planning group with deleting events, and deletes with each other. Freeze
 * writes every event's baseline (row locks) before it sets the group's `frozenAt`; a delete waiting
 * on one of those rows is re-checked by Postgres against the event row alone, so without this it
 * would delete a phase event of a group that froze meanwhile. Unfreeze and amend take it too, so an
 * amend cannot write baselines into a group an unfreeze is clearing. Raw SQL by exception (CLAUDE.md): a transaction-scoped
 * advisory lock, so it must run inside a `$transaction` callback.
 */
// ponytail: one lock for every calendar; key it by planning group if freezes and deletes contend.
async function acquireCalendarFreezeLock(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${CALENDAR_FREEZE_LOCK_KEY}))`;
}

export const CALENDAR_VISIBILITY_LOCK_KEY = 'calendar-visibility';

/**
 * The budget of a transaction that takes the visibility lock exclusive: it may first wait for the longest
 * event update in flight (`EVENT_SAVE_TX`), then do its own work.
 */
export const CALENDAR_VISIBILITY_EXCLUSIVE_TX = { timeout: 30_000 };

/**
 * Serializes a check that reads events' visibility rows against the writers that remove them (rule 3):
 * an event update takes it `shared` (updates never wait on each other through it), the removal of a
 * user takes it `exclusive` before `refuseIfLastPersonOnEvents` counts, so every update in flight has
 * committed and none starts until the removal commits. Only updates remove visibility rows (creation
 * needs a function; template apply and clone only add; a deletion removes the event). Taken first, before
 * any row or other advisory lock a holder may then wait on, after only the edit lock check
 * (`assertUnlocked`). Raw SQL by exception (CLAUDE.md): a transaction-scoped advisory lock, so it must
 * run inside a `$transaction` callback.
 */
export async function acquireCalendarVisibilityLock(
  tx: Prisma.TransactionClient,
  mode: 'shared' | 'exclusive'
): Promise<void> {
  if (mode === 'shared') {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${CALENDAR_VISIBILITY_LOCK_KEY}))`;
  } else {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${CALENDAR_VISIBILITY_LOCK_KEY}))`;
  }
}

/** The database form of `eventDeleteBlock(event) === null`: not cancelled, not a phase event of a frozen group. */
const DELETABLE_EVENT_WHERE = {
  cancelledAt: null,
  NOT: { phaseId: { not: null }, planningGroup: { frozenAt: { not: null } } },
} satisfies Prisma.CalendarEventWhereInput;

/**
 * Refuses a delete of `events` before it runs: a cancelled one is CONFLICT (an admin may restore it),
 * a frozen phase one PRECONDITION_FAILED (cancel it instead). Worded for one event or a selection.
 */
export function assertEventsDeletable(
  events: { cancelledAt: Date | null; phaseId: string | null; planningGroup: { frozenAt: Date | null } }[],
): void {
  const blocks = events.map(e => eventDeleteBlock({ cancelledAt: e.cancelledAt, phaseId: e.phaseId, frozenAt: e.planningGroup.frozenAt }));
  const cancelled = blocks.filter(b => b === 'cancelled').length;
  const frozen = blocks.filter(b => b === 'frozen').length;
  const single = events.length === 1;
  if (cancelled > 0) {
    throw new TRPCError({
      code: 'CONFLICT',
      message: single
        ? 'Evento annullato: non si elimina finché resta annullato.'
        : `${cancelled} evento/i annullati nella selezione: non si eliminano finché restano annullati.`,
    });
  }
  if (frozen > 0) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: single
        ? 'Evento di fase congelato: usa Annulla invece di Elimina per conservarne lo storico.'
        : `${frozen} evento/i di fase congelati nella selezione: annullali invece di eliminarli.`,
    });
  }
}

/**
 * Hard-deletes those of `eventIds` still present (cascade) only while every one of them is still
 * deletable — the condition is in the delete itself, so a cancel landing after the caller's
 * `assertEventsDeletable` is refused, not deleted. Ids another delete removed meanwhile are skipped:
 * deletes are serialized by the lock, so what is present after it is what this one deletes. Returns
 * the deleted ids and the Google Calendar copies to remove once committed (the mappings go with the
 * events). Each deletion's audit row goes in the same transaction.
 *
 * @throws {TRPCError} CONFLICT if an event was cancelled or frozen after it was checked.
 */
export async function deleteEvents(ctx: CalendarWriteCtx, eventIds: string[], guard: EditGuard) {
  return guardedTransaction(ctx.prisma, guard, async tx => {
    await acquireCalendarFreezeLock(tx);
    // Row lock (CLAUDE.md "Raw SQL" exception, `FOR UPDATE`, the lock the delete takes anyway),
    // before the functions are read: an update holds its event's row while it replaces them, so the
    // set read here is the one the delete removes.
    await tx.$executeRaw`SELECT 1 FROM calendar_events WHERE id IN (${Prisma.join(eventIds)}) ORDER BY id FOR UPDATE`;
    const present = await tx.calendarEvent.findMany({
      where: { id: { in: eventIds } },
      select: { id: true, visibilities: { select: { functionId: true } } },
    });
    const deletedIds = present.map(e => e.id);
    const googleCopies = await tx.googleEventMapping.findMany({
      where: { eventId: { in: deletedIds } },
      select: { googleCalendarId: true, googleEventId: true },
    });
    const { count } = await tx.calendarEvent.deleteMany({ where: { id: { in: deletedIds }, ...DELETABLE_EVENT_WHERE } });
    if (count !== deletedIds.length) {
      throw new TRPCError({ code: 'CONFLICT', message: 'Evento/i cambiati nel frattempo: aggiorna e riprova.' });
    }
    await recordVisibilityChanges(ctx, tx, present.map(e => ({
      eventId: e.id, before: e.visibilities.map(v => v.functionId), after: [], eventDeleted: true,
    })));
    return { deletedIds, googleCopies };
  });
}

/** An event's stored dates, as a write reads them before changing them. */
export interface EventDates {
  startAt: Date;
  endAt: Date | null;
  allDay: boolean;
}

/** The dates a client sent as the precondition of its write, as the conditional write compares them. */
export function datesFromExpected(expected: EventDatesExpected): EventDates {
  return { startAt: new Date(expected.startAt), endAt: expected.endAt ? new Date(expected.endAt) : null, allDay: expected.allDay };
}

/** The same instants on both ends and the same `allDay`. */
function sameEventDates(a: EventDates, b: EventDates): boolean {
  return a.startAt.getTime() === b.startAt.getTime()
    && (a.endAt?.getTime() ?? null) === (b.endAt?.getTime() ?? null)
    && a.allDay === b.allDay;
}

/** An all-day event stored off UTC midnight on either end — the one rule for a valid all-day value. */
function isOffMidnightAllDay({ startAt, endAt, allDay }: EventDates): boolean {
  return allDay && [startAt, endAt].some(d => d !== null && d.getTime() % MS_PER_DAY !== 0);
}

/** The refusal of a date outside the range the date helpers read. */
function outOfRange(): TRPCError {
  return new TRPCError({ code: 'BAD_REQUEST', message: "Data fuori dall'intervallo supportato" });
}

/**
 * Refuses dates an event must never be stored with: an all-day value off UTC midnight — a calendar
 * date stored as anything else is read as another day by some reader — a date outside the range
 * the date helpers read (`isInstantInRange`, narrower for a timed event), and an end before the
 * start. Judged on what the write leaves in the row, and only by writes that touch the dates: a
 * row already stored off midnight stays editable until its dates are changed.
 *
 * @throws {TRPCError} BAD_REQUEST
 */
export function assertEventDates(dates: EventDates): void {
  const { startAt, endAt, allDay } = dates;
  if ([startAt, endAt].some(d => d !== null && !isInstantInRange(d, { allDay }))) throw outOfRange();
  if (isOffMidnightAllDay(dates)) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Un evento di un giorno intero deve iniziare e finire a mezzanotte (UTC)' });
  }
  if (endAt && endAt < startAt) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: "La fine dell'evento non può precedere l'inizio" });
  }
}

/**
 * The `where` of a write conditional on the dates it was validated against: if another request
 * changed them since they were read, the row no longer matches and Prisma answers P2025, turned
 * into CONFLICT by `onStaleDates`. It guards against stale event-row dates only — not a deadline
 * crossed by the clock, nor the group's freeze state.
 */
function readDates(id: string, read: EventDates) {
  return { id, startAt: read.startAt, endAt: read.endAt, allDay: read.allDay };
}

function onStaleDates(error: unknown): never {
  if (isRecordNotFound(error)) {
    throw new TRPCError({ code: 'CONFLICT', message: "L'evento è stato modificato nel frattempo: ricarica e riprova" });
  }
  throw error;
}

/**
 * Motivated in-place move of a locked (or any) event's dates. Only `startAt`/`endAt`/`allDay` change — the
 * frozen baseline is never touched, so scheduling variance keeps measuring against the original plan
 * while the alert countdown follows the new target. The reason is captured in the audit log by the caller.
 */
export async function rescheduleMilestone(
  eventId: string,
  startAt: string,
  endAt: string | null | undefined,
  prisma: PrismaClient,
  allDay: boolean | undefined,
  read: EventDates,
  guard: EditGuard
) {
  // A reschedule rewrites both ends: an omitted end is cleared, not kept.
  const next = { startAt: new Date(startAt), endAt: endAt ? new Date(endAt) : null, allDay: allDay ?? read.allDay };
  assertEventDates(next);
  return guardedTransaction(prisma, guard, async tx => {
    return tx.calendarEvent.update({ where: readDates(eventId, read), data: next });
  }).catch(onStaleDates);
}

// ─── Milestone list ───────────────────────────────────────────────────────────

/**
 * Returns calendar events for the given season and brands, enriched with the caller's personal
 * note. Further restricted to events relevant to the user's functions or explicitly granted to
 * them (`eventVisibilityWhere` — see its doc comment for the fallback on events with no
 * visibility rows). Admins are unrestricted.
 *
 * @param functionId - When provided, an additional client-side filter chip: only events visible
 *   to this specific company function are returned, on top of (not instead of) the user's own
 *   restriction.
 * @param functionBrands - The function → brands pairs the caller's teams grant (`null` = admin,
 *   unrestricted), already resolved by the caller — see `eventVisibilityWhere`'s doc comment.
 */
export async function listMilestonesDb(
  seasonId: string,
  brandIds: string[],
  userId: string,
  prisma: PrismaClient,
  functionId: string | undefined,
  functionBrands: FunctionBrands | null
) {
  const [calendars, timeZone] = await Promise.all([
    prisma.seasonCalendar.findMany({
      where: { seasonId, brandId: { in: brandIds } },
      select: { id: true, brandId: true },
    }),
    getConfigOrDefault(prisma, 'app.defaultTimezone'),
  ]);
  const calendarIds = calendars.map(c => c.id);
  const calendarBrandMap = new Map(calendars.map(c => [c.id, c.brandId]));

  const events = await prisma.calendarEvent.findMany({
    where: {
      calendarId: { in: calendarIds },
      ...(functionId
        ? { visibilities: { some: { functionId } } }
        : {}),
      AND: [eventVisibilityWhere(userId, functionBrands)],
    },
    include: {
      visibilities: true,
      notes: { where: { userId }, take: 1 },
      planningGroup: { select: { id: true, name: true, frozenAt: true } },
    },
    orderBy: { startAt: 'asc' },
  });

  const now = new Date();
  return events.map(({ planningGroup, ...e }) => ({
    ...e,
    brandId: calendarBrandMap.get(e.calendarId) ?? null,
    planningGroupName: planningGroupName(planningGroup),
    // Surfaced for the client's mirror of the delete rule (`eventDeleteBlock`).
    planningGroupFrozenAt: planningGroup.frozenAt,
    // The date lock, evaluated here in the business zone so the client never needs the zone. It is
    // a snapshot: the list refetches on window focus and after a lock rejection, and every
    // mutation re-evaluates the lock on the server.
    dateLocked: isEventDateLocked({ ...e, planningGroup }, timeZone, now),
  }));
}

// ─── Milestone create/update/delete ──────────────────────────────────────────

/**
 * Refuses removing a user who is the only person an event with no function is shared with: the
 * cascade would leave the event with no visibility row, reaching the whole brand (ADR-041).
 * The caller holds `acquireCalendarVisibilityLock(tx, 'exclusive')`, taken before any user row lock, so
 * the count reads what every event update committed and no update changes it before the removal commits.
 */
export async function refuseIfLastPersonOnEvents(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  const stranded = await tx.calendarEvent.count({
    where: { visibilities: { none: {} }, userVisibilities: { some: { userId }, every: { userId } } },
  });
  if (stranded > 0) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: `L'utente è l'unica persona con cui ${stranded === 1 ? 'è condiviso un evento' : `sono condivisi ${stranded} eventi`} senza funzione: assegna loro una funzione prima di eliminarlo`,
    });
  }
}

/**
 * Refuses, with PRECONDITION_REQUIRED, a write after which the saver could not read the event, so
 * the client can ask first (#199); the throw rolls back the transaction it runs in.
 * `saverSees` is what the saver may read (`callerEventVisibility`); the caller passes none once the
 * user has confirmed (`confirmHidesFromCaller`). Called after the visibility rows are written, so
 * it reads them as the calendar lists them, personal grants included.
 *
 * An advisory prompt, not an invariant, so no lock (a deliberate exception to check-then-act): the
 * saver's functions are resolved once per request, outside this transaction, and a concurrent team
 * change or revoke of their own grant can skip or add a prompt. Nothing breaks when it is missed:
 * the event stays readable to its functions and to admins.
 */
async function refuseIfHiddenFromSaver(
  tx: Prisma.TransactionClient,
  eventId: string,
  saverSees: Prisma.CalendarEventWhereInput
): Promise<void> {
  const visible = await tx.calendarEvent.count({ where: { id: eventId, AND: [saverSees] } });
  if (visible === 0) {
    throw new TRPCError({
      code: 'PRECONDITION_REQUIRED',
      message: 'Così l\'evento non comparirà nel tuo calendario: non fai parte di nessuna delle sue funzioni e non ti è condiviso.',
    });
  }
}

// ─── Event dialog save (#256) ─────────────────────────────────────────────────

/** The personal shares one save adds and removes: what the dialog changed, not the whole list. */
export interface ShareDelta {
  grant: readonly string[];
  revoke: readonly string[];
}

/** Who the save really shared the event with and stopped sharing it with: repeats and no-ops left out. */
export interface ShareOutcome {
  granted: string[];
  revoked: string[];
}

/** The event dialog's save transaction: the share writes and their rows ride in it (#256), with the budget the share procedures had. */
const EVENT_SAVE_TX = { timeout: 15_000 };

/** Whether a save changes any personal share. */
const hasShareChange = (delta: ShareDelta) => delta.grant.length > 0 || delta.revoke.length > 0;

/** The writer of an event dialog save: its audit context, and the session its shares are granted by. */
type EventSaveCtx = CalendarWriteCtx & { session: { user: { id: string } } };

/**
 * Applies a save's share delta in the save's transaction, after its function rows, so every rule reads
 * the state this save leaves (#256). A rule runs only for what the save asks: an empty delta checks
 * nothing. Grants go first, then revokes:
 * - a grantee must have access to the event's brand (else the "you have access" notice would be false);
 * - an event with no visibility row at all reaches the whole brand and takes no person (ADR-041);
 * - an event with no function keeps at least one person, judged after both (ADR-041).
 * `personOnly`: the event has no function row once this save's are written — without one its per-person
 * rows decide between the whole-brand fallback and "those people only", so shares must not flip it; a
 * save that sends functions sends at least one. The caller holds the event row, so two saves of one
 * event are serialized and cannot both remove its last person. One access-history row per share really
 * added or removed (#222).
 */
async function applyEventShares(
  tx: GuardedTx,
  ctx: EventSaveCtx,
  event: { id: string; brandId: string; personOnly: boolean },
  delta: ShareDelta,
  confirmHidesFromCaller: boolean | undefined
): Promise<ShareOutcome> {
  const outcome: ShareOutcome = { granted: [], revoked: [] };
  if (!hasShareChange(delta)) return outcome;
  const eventId = event.id;
  const sharedCount = () => tx.calendarEventUserVisibility.count({ where: { eventId } });

  if (delta.grant.length > 0) {
    if (event.personOnly && (await sharedCount()) === 0) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: "L'evento non ha funzioni ed è già visibile a tutto il brand: assegnagli una funzione prima di condividerlo con singole persone",
      });
    }
    const accessMap = await resolveBrandAccess([...delta.grant], tx);
    const rejectedIds = delta.grant.filter(userId => !hasBrandAccess(accessMap.get(userId), event.brandId));
    if (rejectedIds.length > 0) {
      const rejected = await tx.user.findMany({ where: { id: { in: rejectedIds } }, select: PERSON_REFERENCE_SELECT });
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Utenti senza accesso al brand dell'evento: ${rejected.map(u => u.username).join(', ')}`,
      });
    }
    // Only the shares really created are recorded (#222): an existing one is skipped by the insert.
    const rows = await tx.calendarEventUserVisibility.createManyAndReturn({
      data: [...new Set(delta.grant)].map(userId => ({ eventId, userId, grantedBy: ctx.session.user.id })),
      skipDuplicates: true,
      select: { userId: true },
    });
    outcome.granted = rows.map(r => r.userId);
    await logAuditMany(ctx, outcome.granted.map(userId => ({
      action: 'CALENDAR_EVENT_USER_VISIBILITY_GRANTED', targetType: 'CalendarEventUserVisibility',
      targetId: `${eventId}:${userId}`, result: 'SUCCESS' as const, metadata: { eventId, userId },
    })), { tx });
  }

  if (delta.revoke.length > 0) {
    // Only the shares really removed are recorded (#222). Read, then deleted by what was read: exact,
    // since every save of this event waits on the row the caller holds.
    const held = await tx.calendarEventUserVisibility.findMany({
      where: { eventId, userId: { in: [...delta.revoke] } },
      select: { userId: true },
    });
    outcome.revoked = held.map(r => r.userId);
    await tx.calendarEventUserVisibility.deleteMany({ where: { eventId, userId: { in: outcome.revoked } } });
    await logAuditMany(ctx, outcome.revoked.map(userId => ({
      action: 'CALENDAR_EVENT_USER_VISIBILITY_REVOKED', targetType: 'CalendarEventUserVisibility',
      targetId: `${eventId}:${userId}`, result: 'SUCCESS' as const,
      // The confirmation is about the saver's own share, not the others revoked with it.
      metadata: { eventId, userId, confirmedHidesFromCaller: confirmHidesFromCaller && userId === ctx.session.user.id ? true : undefined },
    })), { tx });
    if (event.personOnly && outcome.revoked.length > 0 && (await sharedCount()) === 0) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: "L'evento non ha funzioni: togliendo l'ultima condivisione diventerebbe visibile a tutto il brand. Assegnagli prima una funzione",
      });
    }
  }
  return outcome;
}

/**
 * Creates a calendar event, its visibility entries and its first personal shares within a single
 * transaction, with their audit rows: the access-history rows (#222) and the event's own
 * `CALENDAR_EVENT_CREATE` (#256). The owner function always receives a read-write visibility; all
 * others are read-only.
 *
 * @param calendar - The planning group's calendar and its brand, already resolved by the caller (e.g. via
 *   `resolvePlanningGroupBrandAccess`) — a group's calendar is immutable once created, so
 *   there's no staleness risk in reusing it instead of re-fetching the group here.
 * @throws {TRPCError} PRECONDITION_FAILED if a function is inactive (#237); `updateMilestone` refuses
 *   only an added one.
 * @throws {TRPCError} BAD_REQUEST if a grantee has no access to the calendar's brand.
 */
export async function createMilestone(
  input: CalendarEventInput & { grantUserIds?: readonly string[]; confirmHidesFromCaller?: boolean },
  calendar: { calendarId: string; brandId: string },
  ctx: EventSaveCtx,
  guard: EditGuard,
  saverSees?: Prisma.CalendarEventWhereInput
): Promise<{ event: CalendarEvent } & ShareOutcome> {
  assertEventDates({ startAt: new Date(input.startAt), endAt: input.endAt ? new Date(input.endAt) : null, allDay: input.allDay });
  return guardedTransaction(ctx.prisma, guard, async tx => {
    const event = await refuseOnRetiredPhase(RETIRED_PHASE_CHOSEN, () => tx.calendarEvent.create({
      data: {
        calendarId: calendar.calendarId,
        planningGroupId: input.planningGroupId,
        phaseId: input.phaseId,
        calendarDaysRelevance: input.calendarDaysRelevance,
        title: input.title,
        description: input.description,
        startAt: new Date(input.startAt),
        endAt: input.endAt ? new Date(input.endAt) : undefined,
        allDay: input.allDay,
        publishExternally: input.publishExternally,
        templateItemId: input.templateItemId,
      },
    }));

    await insertEventVisibilities(tx, [{ id: event.id, functionIds: input.visibilityFunctionIds }]);
    await recordVisibilityChanges(ctx, tx, [{ eventId: event.id, after: input.visibilityFunctionIds }]);
    const shares = await applyEventShares(
      tx, ctx, { id: event.id, brandId: calendar.brandId, personOnly: false }, { grant: input.grantUserIds ?? [], revoke: [] }, input.confirmHidesFromCaller
    );
    if (saverSees) await refuseIfHiddenFromSaver(tx, event.id, saverSees);

    await logAudit(ctx, {
      action: 'CALENDAR_EVENT_CREATE', targetType: 'CalendarEvent', targetId: event.id, result: 'SUCCESS',
      metadata: {
        calendarId: calendar.calendarId, planningGroupId: input.planningGroupId, title: event.title,
        visibilityFunctionIds: [...input.visibilityFunctionIds].sort(),
        grantedCount: shares.granted.length > 0 ? shares.granted.length : undefined,
        confirmedHidesFromCaller: input.confirmHidesFromCaller ? true : undefined,
      },
    }, { tx });
    return { event, ...shares };
  }, EVENT_SAVE_TX);
}

/** A field `updateMilestone` can change, as its input names it. */
type MilestoneUpdateField = Exclude<keyof CalendarEventInput, 'planningGroupId'>;

/**
 * How each field an update can change reaches its `CALENDAR_EVENT_UPDATE` row (#202): the label it
 * adds to `changedFields`, which the calendar digest lists under "Altri campi", or `null` and why.
 * Keyed by every field of the input, so a field added to the schema does not compile until it is
 * placed here; a field with old and new values of its own records them as well, below.
 */
const UPDATE_AUDIT_LABELS: Record<MilestoneUpdateField, string | null> = {
  title: 'Titolo',
  description: 'Descrizione',
  phaseId: 'Fase',
  calendarDaysRelevance: 'Giorni lavorativi',
  publishExternally: 'Sincronizzazione Google',
  allDay: 'Giornata intera',
  // A change of who sees the event: in the digest too, or an event newly visible to a function
  // would reach its members with nothing to say (owner decision, #202).
  visibilityFunctionIds: 'Visibilità',
  // The digest describes a date move from oldStartAt/newStartAt and oldEndAt/newEndAt.
  startAt: null,
  endAt: null,
  // Accepted by the input schema but never written by updateMilestone.
  templateItemId: null,
};

/**
 * What a save changed between the event read under its row lock and the event written, field by field,
 * for its `CALENDAR_EVENT_UPDATE` row: two concurrent saves then write rows whose before and after chain.
 */
function eventUpdateDiff(
  event: CalendarEvent & { visibilityFunctionIds: string[] },
  result: CalendarEvent & { visibilityFunctionIds: string[] }
) {
  // A Date compares as its ISO string; function ids come sorted, so another order is no change.
  const changed = (field: MilestoneUpdateField) => JSON.stringify(event[field]) !== JSON.stringify(result[field]);
  // `Object.keys` widens the keys to string; they are those of UPDATE_AUDIT_LABELS.
  const changedFields = (Object.keys(UPDATE_AUDIT_LABELS) as MilestoneUpdateField[])
    .filter(field => changed(field))
    .flatMap(field => UPDATE_AUDIT_LABELS[field] ?? []);
  return { changed, dateChanged: changed('startAt') || changed('endAt'), changedFields };
}

/**
 * Partially updates a calendar event, its functions and its personal shares in one transaction (#256),
 * with their audit rows: the access-history rows (#222) and the event's `CALENDAR_EVENT_UPDATE`, whose
 * before-state is read under the event row lock. Locks, in order: the calendar freeze lock (only for a
 * phase change), the event row, the active functions, the shares.
 *
 * @param read - The dates the caller read and validated the request against: the dates the
 *   update leaves are each input field over them (an omitted `endAt` is kept), and the write only
 *   lands if the row still holds them.
 * @param saverSees - What the saver may read, when not yet confirmed (#199): checked once, last, on
 *   the final state, when the save sends functions or shares.
 */
export async function updateMilestone(
  eventId: string,
  input: Partial<CalendarEventInput>,
  ctx: EventSaveCtx,
  read: EventDates,
  guard: EditGuard,
  options: { shares?: ShareDelta; saverSees?: Prisma.CalendarEventWhereInput; confirmHidesFromCaller?: boolean } = {}
): Promise<{ event: CalendarEvent } & ShareOutcome> {
  const next: EventDates = {
    startAt: input.startAt !== undefined ? new Date(input.startAt) : read.startAt,
    endAt: input.endAt !== undefined ? new Date(input.endAt) : read.endAt,
    allDay: input.allDay ?? read.allDay,
  };
  // Judged only when the dates change: the event dialog resends them unchanged on every edit, and a
  // row stored before a rule existed must stay editable until its dates are moved.
  if (!sameEventDates(next, read)) assertEventDates(next);
  return guardedTransaction(ctx.prisma, guard, async tx => {
    // Next, before the freeze lock and the event row: a removal of a user holds it exclusive while it
    // checks the events that user is shared on (`refuseIfLastPersonOnEvents`).
    await acquireCalendarVisibilityLock(tx, 'shared');
    // A frozen group's events keep their phase (#110): clearing it would make a frozen
    // phase event deletable. The dialog resends the phase on every save, so the freeze lock (global)
    // is taken only for a real change; under it the phase and the freeze are read again, so a
    // freeze cannot land between check and write (rule 3).
    const readPhase = () => tx.calendarEvent.findUnique({
      where: { id: eventId },
      select: { phaseId: true, planningGroup: { select: { frozenAt: true } } },
    });
    if (input.phaseId !== undefined && (await readPhase())?.phaseId !== input.phaseId) {
      await acquireCalendarFreezeLock(tx);
      const current = await readPhase();
      if (current?.planningGroup.frozenAt && current.phaseId !== input.phaseId) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: "Gruppo congelato: la fase dell'evento non si può cambiare. Scongela il gruppo per modificarla.",
        });
      }
    }
    // Row lock (CLAUDE.md "Raw SQL" exception, inside this interactive transaction): the audit row's
    // before-state and the share rules read the event as no other save can change it until commit.
    // NO KEY: it conflicts with every write to the event, without blocking a child row's foreign key check.
    await tx.$executeRaw`SELECT 1 FROM calendar_events WHERE id = ${eventId} FOR NO KEY UPDATE`;
    // A missing event is a CONFLICT (`onStaleDates`), as the conditional update below answers it.
    const { visibilities, calendar, ...before } = await tx.calendarEvent.findUniqueOrThrow({
      where: { id: eventId },
      include: { visibilities: { select: { functionId: true } }, calendar: { select: { brandId: true } } },
    });
    const oldFunctionIds = visibilities.map(v => v.functionId).sort();
    const updated = await refuseOnRetiredPhase(RETIRED_PHASE_CHOSEN, () => tx.calendarEvent.update({
      where: readDates(eventId, read),
      data: {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.phaseId !== undefined ? { phaseId: input.phaseId } : {}),
        ...(input.calendarDaysRelevance !== undefined ? { calendarDaysRelevance: input.calendarDaysRelevance } : {}),
        // Unchanged dates rewrite what `where` already pins.
        ...next,
        ...(input.publishExternally !== undefined ? { publishExternally: input.publishExternally } : {}),
      },
    }));

    if (input.visibilityFunctionIds) {
      await replaceEventVisibilities(tx, eventId, input.visibilityFunctionIds, oldFunctionIds);
      await recordVisibilityChanges(ctx, tx, [{ eventId, before: oldFunctionIds, after: input.visibilityFunctionIds }]);
    }
    const delta = options.shares ?? { grant: [], revoke: [] };
    const shares = await applyEventShares(tx, ctx, {
      id: eventId, brandId: calendar.brandId,
      // Sent functions are at least one (`min(1)`); otherwise the event keeps those it had.
      personOnly: !input.visibilityFunctionIds && oldFunctionIds.length === 0,
    }, delta, options.confirmHidesFromCaller);
    // Checked when functions or shares are sent, changed or not (the dialog always sends functions):
    // otherwise the event stays as visible as it was when `resolveEventBrandAccess` checked it.
    const asked = !!input.visibilityFunctionIds || hasShareChange(delta);
    if (options.saverSees && asked) await refuseIfHiddenFromSaver(tx, eventId, options.saverSees);

    const newFunctionIds = input.visibilityFunctionIds ? [...new Set(input.visibilityFunctionIds)].sort() : oldFunctionIds;
    const { changed, dateChanged, changedFields } = eventUpdateDiff(
      { ...before, visibilityFunctionIds: oldFunctionIds },
      { ...updated, visibilityFunctionIds: newFunctionIds },
    );
    await logAudit(ctx, {
      action: 'CALENDAR_EVENT_UPDATE', targetType: 'CalendarEvent', targetId: eventId, result: 'SUCCESS',
      // Conditional values, not conditional keys — a spread hides the key names from `AuditMetadata`.
      // `undefined` is dropped by the sanitizer, so the row is unchanged.
      metadata: {
        title: updated.title, calendarId: before.calendarId,
        oldStartAt: dateChanged ? before.startAt.toISOString() : undefined,
        newStartAt: dateChanged ? updated.startAt.toISOString() : undefined,
        oldEndAt: dateChanged ? before.endAt?.toISOString() ?? null : undefined,
        newEndAt: dateChanged ? updated.endAt?.toISOString() ?? null : undefined,
        allDay: dateChanged ? updated.allDay : undefined,
        // The kind the old dates had: without it the digest would have to infer it from the
        // label in `changedFields`, which is display text.
        oldAllDay: changed('allDay') ? before.allDay : undefined,
        changedFields: changedFields.length > 0 ? changedFields : undefined,
        oldTitle: changed('title') ? before.title : undefined,
        oldPhaseId: changed('phaseId') ? before.phaseId : undefined,
        newPhaseId: changed('phaseId') ? updated.phaseId : undefined,
        oldCalendarDaysRelevance: changed('calendarDaysRelevance') ? before.calendarDaysRelevance : undefined,
        newCalendarDaysRelevance: changed('calendarDaysRelevance') ? updated.calendarDaysRelevance : undefined,
        oldVisibilityFunctionIds: changed('visibilityFunctionIds') ? oldFunctionIds : undefined,
        newVisibilityFunctionIds: changed('visibilityFunctionIds') ? newFunctionIds : undefined,
        grantedCount: shares.granted.length > 0 ? shares.granted.length : undefined,
        revokedCount: shares.revoked.length > 0 ? shares.revoked.length : undefined,
        // Only a save that sent functions or shares can have been asked about (#199).
        confirmedHidesFromCaller: options.confirmHidesFromCaller && asked ? true : undefined,
      },
    }, { tx });
    return { event: updated, ...shares };
  }, EVENT_SAVE_TX).catch(onStaleDates);
}

// ─── Note ────────────────────────────────────────────────────────────────────

/**
 * Creates or updates the caller's personal note on a calendar event.
 */
export async function upsertNote(
  eventId: string,
  userId: string,
  body: string,
  prisma: PrismaClient
) {
  return prisma.calendarEventPersonalNote.upsert({
    where: { eventId_userId: { eventId, userId } },
    create: { eventId, userId, body },
    update: { body },
  });
}

/**
 * Deletes the caller's personal note on a calendar event, if any.
 *
 * @returns Whether a note was there to delete.
 */
export async function deleteNote(
  eventId: string,
  userId: string,
  prisma: PrismaClient
): Promise<boolean> {
  const { count } = await prisma.calendarEventPersonalNote.deleteMany({ where: { eventId, userId } });
  return count > 0;
}

// ─── Template ─────────────────────────────────────────────────────────────────

/**
 * Returns all milestone templates with their items (sorted by offsetDays) and item visibilities.
 */
export async function listTemplates(prisma: PrismaClient) {
  return prisma.milestoneTemplate.findMany({
    include: {
      items: {
        orderBy: { offsetDays: 'asc' },
        include: {
          visibilities: true,
        },
      },
    },
    orderBy: { name: 'asc' },
  });
}

/**
 * The dates of a template item `offsetDays` after `anchorDay`, over `durationDays` days. Day
 * arithmetic is zone-free. An all-day item is stored at UTC midnight; a timed one — the template
 * gives it no time — starts at the start of its day in `businessZone` (ADR-035 (superseded by ADR-036)) and ends at the start
 * of the day after its last, the exclusive end `eventCalendarDays` reads, so it is due when its last
 * day ends, as the all-day item is.
 *
 * @throws {TRPCError} BAD_REQUEST for a date out of the supported range.
 */
function templateItemDates(
  anchorDay: CalendarDate,
  item: { offsetDays: number; durationDays: number; allDay: boolean },
  businessZone: string,
): EventDates {
  let startDay: CalendarDate;
  let dayAfter: CalendarDate;
  try {
    startDay = addCalendarDays(anchorDay, item.offsetDays);
    dayAfter = addCalendarDays(startDay, item.durationDays);
  } catch (error) {
    // The day arithmetic left the years the helpers read (1900–9999).
    if (error instanceof RangeError) throw outOfRange();
    throw error;
  }
  const dates: EventDates = item.allDay
    ? { startAt: utcMidnightOf(startDay), endAt: item.durationDays > 1 ? utcMidnightOf(addCalendarDays(dayAfter, -1)) : null, allDay: true }
    : { startAt: startOfDayIn(startDay, businessZone), endAt: startOfDayIn(dayAfter, businessZone), allDay: false };
  assertEventDates(dates);
  return dates;
}

/**
 * Materializes a milestone template onto a planning group anchored at `anchorDay`.
 * Creates events and visibility entries within a transaction, with their functions' audit rows,
 * stamping each created event with the group's id — that's what makes them applicable only to the
 * rows of the same group.
 *
 * @param force - When false, throws CONFLICT if the planning group already has events.
 * @throws {TRPCError} CONFLICT if events exist and `force` is false.
 * @throws {TRPCError} NOT_FOUND if the planning group or template does not exist.
 * @throws {TRPCError} PRECONDITION_FAILED if an item carries an inactive function, naming the items
 *   (#237): nothing is applied, and no function is dropped (an event with none reaches the whole brand).
 * @throws {TRPCError} BAD_REQUEST without an anchor, in the request or recorded by a previous
 *   apply, or if an item's date falls out of the supported range.
 */
export async function applyTemplate(
  planningGroupId: string,
  templateId: string,
  requestedAnchor: CalendarDate | undefined,
  force: boolean,
  ctx: CalendarWriteCtx,
  guard: EditGuard
) {
  const businessZone = await getConfigOrDefault(ctx.prisma, 'app.defaultTimezone');
  return guardedTransaction(ctx.prisma, guard, async tx => {
    const group = await tx.planningGroup.findUnique({ where: { id: planningGroupId } });
    if (!group) throw new TRPCError({ code: 'NOT_FOUND', message: 'Gruppo di pianificazione non trovato' });
    // Without an anchor in the request, the one recorded by the group's last apply.
    const anchorDay = requestedAnchor ?? (group.anchorDate ? calendarDateOf(group.anchorDate) : null);
    if (!anchorDay) throw new TRPCError({ code: 'BAD_REQUEST', message: 'anchorDate richiesta' });

    const existing = await tx.calendarEvent.count({ where: { planningGroupId } });
    if (existing > 0 && !force) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Il gruppo di pianificazione contiene già eventi. Usa force=true per sovrascrivere.',
      });
    }

    const template = await tx.milestoneTemplate.findUnique({
      where: { id: templateId },
      include: {
        items: {
          include: {
            visibilities: true,
          },
        },
      },
    });
    if (!template) throw new TRPCError({ code: 'NOT_FOUND', message: 'Template non trovato' });

    const itemsWithDates = template.items.map(item => ({ item, ...templateItemDates(anchorDay, item, businessZone) }));

    const created = await refuseOnRetiredPhase(TEMPLATE_ON_RETIRED_PHASE, () => tx.calendarEvent.createManyAndReturn({
      data: itemsWithDates.map(({ item, startAt, endAt }) => ({
        calendarId: group.calendarId,
        planningGroupId,
        phaseId: item.phaseId,
        calendarDaysRelevance: item.calendarDaysRelevance,
        title: item.title,
        description: item.description,
        startAt,
        endAt,
        allDay: item.allDay,
        publishExternally: item.publishExternally,
        templateItemId: item.id,
      })),
    }));

    const itemById = new Map(template.items.map(item => [item.id, item]));
    const events = created.map(event => ({
      id: event.id,
      name: `«${event.title}»`,
      functionIds: (event.templateItemId ? itemById.get(event.templateItemId)?.visibilities.map(v => v.functionId) : undefined) ?? [],
    }));
    await insertEventVisibilities(tx, events);
    const changes = events.map(e => ({ eventId: e.id, after: e.functionIds }));
    await recordVisibilityChanges(ctx, tx, changes);

    // Not blocked: the template item may genuinely have no functions assigned yet.
    warnIfOrphaned(
      changes.filter(({ after }) => after.length === 0).map(({ eventId }) => eventId),
      { templateId, planningGroupId },
      'applyTemplate: events created without visibility rows (template item with no functions assigned)'
    );

    // Record the anchor date used, so a later re-apply/admin view can default to it.
    await tx.planningGroup.update({ where: { id: planningGroupId }, data: { anchorDate: utcMidnightOf(anchorDay) } });

    return created;
  });
}

// ─── Planning group CRUD ──────────────────────────────────────────────────────

/**
 * Creates a new (non-default) PlanningGroup within a SeasonCalendar.
 */
export async function createPlanningGroup(calendarId: string, name: string, prisma: PrismaClient, guard: EditGuard) {
  return guardedTransaction(prisma, guard, tx => tx.planningGroup.create({ data: { calendarId, name, isDefault: false } }));
}

/**
 * Lists all PlanningGroups of a SeasonCalendar, default group first, then alphabetically, with
 * row/event counts (used to gate rename/delete in the admin UI) and a derived `freezeState`:
 * - `unfrozen`: `frozenAt` is null.
 * - `frozen-partial`: `frozenAt` is set, but at least one non-cancelled phase-tagged event still
 *   has no baseline — added after the original freeze, still needs `amendPlanningGroupFreeze`.
 * - `frozen`: `frozenAt` is set and every phase-tagged event has a baseline.
 *
 * Computed at read time, nothing persisted — a second query only for the frozen groups among the
 * results (skipped entirely when none are frozen), not one `Phase`/`schema.prisma` change per state.
 */
export type PlanningGroupFreezeState = 'unfrozen' | 'frozen-partial' | 'frozen';

function deriveFreezeState(frozenAt: Date | null, unbaselinedCount: number): PlanningGroupFreezeState {
  if (!frozenAt) return 'unfrozen';
  return unbaselinedCount > 0 ? 'frozen-partial' : 'frozen';
}

export async function listPlanningGroups(calendarId: string, prisma: PrismaClient) {
  const groups = await prisma.planningGroup.findMany({
    where: { calendarId },
    include: { _count: { select: { events: true, rows: true } } },
    orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
  });

  const frozenGroupIds = groups.filter(g => g.frozenAt).map(g => g.id);
  const unbaselinedCounts = frozenGroupIds.length === 0 ? [] : await prisma.calendarEvent.groupBy({
    by: ['planningGroupId'],
    where: { planningGroupId: { in: frozenGroupIds }, cancelledAt: null, phaseId: { not: null }, baselineStartAt: null },
    _count: { _all: true },
  });
  const unbaselinedByGroup = new Map(unbaselinedCounts.map(c => [c.planningGroupId, c._count._all]));

  return groups.map(g => ({
    ...g,
    // The default group stores no name (#128): every picker and list receives the displayed one.
    name: planningGroupName(g),
    freezeState: deriveFreezeState(g.frozenAt, unbaselinedByGroup.get(g.id) ?? 0),
  }));
}

/**
 * Renames a PlanningGroup. The default group cannot be renamed.
 *
 * @throws {TRPCError} NOT_FOUND if the group does not exist.
 * @throws {TRPCError} BAD_REQUEST if the group is the default one.
 */
export async function renamePlanningGroup(id: string, name: string, prisma: PrismaClient, guard: EditGuard) {
  return guardedTransaction(prisma, guard, async tx => {
    const group = await tx.planningGroup.findUnique({ where: { id } });
    if (!group) throw new TRPCError({ code: 'NOT_FOUND', message: 'Gruppo di pianificazione non trovato' });
    if (group.isDefault) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Il gruppo predefinito non può essere rinominato' });
    }
    return tx.planningGroup.update({ where: { id }, data: { name } });
  });
}

/**
 * Deletes a PlanningGroup. The default group cannot be deleted, and a group still owning events or
 * rows cannot be deleted either — reassign them to another group first.
 *
 * @throws {TRPCError} NOT_FOUND if the group does not exist.
 * @throws {TRPCError} BAD_REQUEST if the group is the default one.
 * @throws {TRPCError} CONFLICT if the group still owns events or rows.
 */
export async function deletePlanningGroup(id: string, prisma: PrismaClient, guard: EditGuard) {
  await guardedTransaction(prisma, guard, async tx => {
    const group = await tx.planningGroup.findUnique({ where: { id }, select: { isDefault: true } });
    if (!group) throw new TRPCError({ code: 'NOT_FOUND', message: 'Gruppo di pianificazione non trovato' });
    if (group.isDefault) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Il gruppo predefinito non può essere eliminato' });
    }
    // The Restrict foreign keys of its events and rows are the check: they hold under concurrency (#343).
    try {
      await tx.planningGroup.delete({ where: { id } });
    } catch (err) {
      if (isForeignKeyViolation(err, FOREIGN_KEYS.eventPlanningGroup, FOREIGN_KEYS.rowPlanningGroup)) {
        throw new TRPCError({ code: 'CONFLICT', message: 'Il gruppo contiene ancora eventi o righe — riassegnale prima di eliminarlo' });
      }
      throw err;
    }
  });
}

// ─── Template CRUD ────────────────────────────────────────────────────────────

/**
 * Creates a new milestone template with no items.
 */
export async function createTemplate(
  data: { name: string; description?: string | null },
  prisma: PrismaClient
) {
  return prisma.milestoneTemplate.create({ data, include: { items: true } });
}

/**
 * Updates the name or description of an existing milestone template.
 */
export async function updateTemplate(
  id: string,
  data: { name?: string; description?: string | null },
  prisma: PrismaClient
) {
  return prisma.milestoneTemplate.update({ where: { id }, data, include: { items: true } });
}

/**
 * Deletes a milestone template and all its items (cascade).
 */
export async function deleteTemplate(id: string, prisma: PrismaClient) {
  await prisma.milestoneTemplate.delete({ where: { id } }).catch((e: unknown) => {
    // Already deleted (a repeated request): the same answer as any missing template.
    if (isRecordNotFound(e)) throw new TRPCError({ code: 'NOT_FOUND', message: 'Template non trovato' });
    throw e;
  });
}

/**
 * Adds an item to a milestone template with its visibility function assignments.
 *
 * @throws {TRPCError} PRECONDITION_FAILED if a function is inactive (#237).
 */
export async function createTemplateItem(
  templateId: string,
  data: {
    title: string;
    phaseId?: string | null;
    calendarDaysRelevance?: CalendarDaysRelevance | null;
    visibilityFunctionIds: string[];
    offsetDays: number;
    durationDays: number;
    allDay: boolean;
    publishExternally: boolean;
    description?: string;
  },
  prisma: PrismaClient
) {
  const { visibilityFunctionIds, ...itemData } = data;
  return prisma.$transaction(async tx => {
    const item = await refuseOnRetiredPhase(RETIRED_PHASE_CHOSEN, () => tx.milestoneTemplateItem.create({ data: { templateId, ...itemData } }));
    return { ...item, visibilities: await insertTemplateItemVisibilities(tx, item.id, visibilityFunctionIds) };
  });
}

/**
 * Partially updates a template item. When `visibilityFunctionIds` is provided,
 * existing visibility entries are replaced atomically within a transaction.
 *
 * @throws {TRPCError} PRECONDITION_FAILED if the item, as saved, carries an inactive function — the
 *   one sent, or the one it already had when none is sent (#237).
 */
export async function updateTemplateItem(
  id: string,
  data: {
    title?: string;
    phaseId?: string | null;
    calendarDaysRelevance?: CalendarDaysRelevance | null;
    visibilityFunctionIds?: string[];
    offsetDays?: number;
    durationDays?: number;
    allDay?: boolean;
    publishExternally?: boolean;
    description?: string;
  },
  prisma: PrismaClient
) {
  const { visibilityFunctionIds, ...itemData } = data;
  return prisma.$transaction(async tx => {
    // The item first, then its functions: a template item with an inactive function is refused on
    // any save (#237), so a concurrent change of its set must not slip between the read and the write.
    // Raw SQL exception: a row lock inside an interactive transaction.
    await tx.$executeRaw`SELECT 1 FROM milestone_template_items WHERE id = ${id} FOR NO KEY UPDATE`;
    if (!visibilityFunctionIds) await assertTemplateItemFunctionsActive(tx, id);
    const item = await refuseOnRetiredPhase(RETIRED_PHASE_CHOSEN, () => tx.milestoneTemplateItem.update({ where: { id }, data: itemData }));
    if (visibilityFunctionIds) {
      await replaceTemplateItemVisibilities(tx, id, visibilityFunctionIds);
    }
    return tx.milestoneTemplateItem.findUniqueOrThrow({
      where: { id: item.id },
      include: { visibilities: true },
    });
  });
}

/**
 * Deletes a single template item (and its visibility entries via cascade).
 */
export async function deleteTemplateItem(id: string, prisma: PrismaClient) {
  await prisma.milestoneTemplateItem.delete({ where: { id } }).catch((e: unknown) => {
    // Already deleted (a repeated request): the same answer as any missing item.
    if (isRecordNotFound(e)) throw new TRPCError({ code: 'NOT_FOUND', message: 'Voce del template non trovata' });
    throw e;
  });
}

// ─── Clone ────────────────────────────────────────────────────────────────────

/** Stands for an event the caller cannot list, in a refusal only someone with access can resolve. */
const HIDDEN_EVENT_NAME = 'un evento riservato: rivolgiti a chi lo gestisce';

/**
 * `event`'s dates moved `days` calendar days in `businessZone` (`shiftEventByDays`, ADR-036), held to
 * `assertEventDates` like every generated date. The refusal says which event: a source written before
 * those checks (an end before its start) is the user's to find and correct.
 *
 * @param name - The event as this caller may read it, for the refusal.
 * @param businessZone - Already valid (the registry parses `app.defaultTimezone`): a `RangeError` of
 *   the shift is then a date out of range, never the zone.
 * @throws {TRPCError} BAD_REQUEST
 */
function clonedDates(event: EventDates, name: string, days: number, businessZone: string): EventDates {
  try {
    const dates = { ...shiftEventByDays(event, days, businessZone), allDay: event.allDay };
    assertEventDates(dates);
    return dates;
  } catch (error) {
    const refusal = error instanceof RangeError ? outOfRange() : error;
    // nosemgrep: luke-provider-text-to-client -- the app's own date refusal, prefixed with the event's name
    if (refusal instanceof TRPCError) throw new TRPCError({ code: refusal.code, message: `${name}: ${refusal.message}` });
    throw refusal;
  }
}

/**
 * Copies events from a chosen set of source planning groups into a target brand+season calendar.
 * For each selected source group, a matching target group is created (or reused, matched by name)
 * in the target calendar, and that group's events are cloned into it, shifted by `dateShiftDays`
 * calendar days in the business zone (`shiftEventByDays`, ADR-036) — mandatory: there's no longer a
 * single calendar-wide anchor date to auto-derive it from, since anchorDate now lives per planning
 * group.
 *
 * @throws {TRPCError} NOT_FOUND if the source calendar or any of the selected groups do not exist.
 * @throws {TRPCError} BAD_REQUEST if an all-day source is stored off UTC midnight, or a cloned event's
 *   dates are refused (`clonedDates`).
 * @throws {TRPCError} PRECONDITION_FAILED if a source event carries an inactive function (#237):
 *   nothing is copied, and no function is dropped.
 *   A refusal names only the events the caller can list.
 */
export async function cloneFromBrandSeason(input: CloneSeasonCalendarInput, ctx: BrandScopeCtx & AuditContext, userId: string) {
  const { prisma } = ctx;
  const { sourceBrandId, sourceSeasonId, targetBrandId, targetSeasonId, sourcePlanningGroupIds, dateShiftDays, includeCancelled } = input;

  const sourceCalendar = await prisma.seasonCalendar.findUnique({
    where: { brandId_seasonId: { brandId: sourceBrandId, seasonId: sourceSeasonId } },
  });
  if (!sourceCalendar) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Calendario sorgente non trovato' });
  }

  const sourceGroups = await prisma.planningGroup.findMany({
    where: { id: { in: sourcePlanningGroupIds }, calendarId: sourceCalendar.id },
    include: {
      events: {
        // Default clones only active events; cancelled ones are copied only when explicitly requested.
        where: includeCancelled ? {} : { cancelledAt: null },
        include: { visibilities: true, _count: { select: { userVisibilities: true } } },
      },
    },
  });
  if (sourceGroups.length !== sourcePlanningGroupIds.length) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Uno o più gruppi di pianificazione sorgente non trovati' });
  }

  const sourceEvents = sourceGroups.flatMap(g => g.events);
  const isVisible = await visibilityOf(ctx, sourceEvents.map(e => e.id));
  const nameOf = (event: { id: string; title: string }) => isVisible(event.id) ? `«${event.title}»` : HIDDEN_EVENT_NAME;

  // The shift reads an all-day value's UTC date, so a source stored off midnight would land on that
  // date: refused, not normalised — which date it was meant to be depends on the zone it was entered
  // in, which the row does not record.
  const offMidnight = sourceEvents.filter(isOffMidnightAllDay);
  if (offMidnight.length > 0) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Eventi di un giorno intero con una data non valida, da correggere prima di clonare: ${[...new Set(offMidnight.map(nameOf))].join(', ')}`,
    });
  }

  // The copy carries function rows only: a source shared with single people and no function would
  // land with no visibility row at all, which reaches the whole brand (ADR-041).
  const personOnly = sourceEvents.filter(e => e.visibilities.length === 0 && e._count.userVisibilities > 0);
  if (personOnly.length > 0) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: `Eventi condivisi solo con singole persone, a cui assegnare una funzione prima di copiarli: ${[...new Set(personOnly.map(nameOf))].join(', ')}`,
    });
  }

  const businessZone = await getConfigOrDefault(prisma, 'app.defaultTimezone');
  // Shifted before the transaction opens: a refused event writes nothing.
  const groups = sourceGroups.map(g => ({ ...g, events: g.events.map(e => ({ ...e, ...clonedDates(e, nameOf(e), dateShiftDays, businessZone) })) }));

  // The target calendar's id, for its edit lock check, first in the transaction (#340). Absent, the clone
  // creates it, and goes on only in the calendar this transaction created: create-if-absent authorizes
  // no edit to one that appeared meanwhile.
  const checked = await prisma.seasonCalendar.findUnique({
    where: { brandId_seasonId: { brandId: targetBrandId, seasonId: targetSeasonId } },
    select: { id: true },
  });
  const clone = async (tx: GuardedTx) => {
    const { calendarId: targetCalendarId, defaultGroupId, created } = await ensureSeasonCalendar(targetBrandId, targetSeasonId, tx, ctx);
    if (checked ? targetCalendarId !== checked.id : !created) {
      throw new TRPCError({ code: 'CONFLICT', message: 'Il calendario di destinazione è cambiato durante la clonazione: riprova' });
    }

    let totalCreated = 0;
    const createdEventIds: string[] = [];
    const visibilityChanges: VisibilityChange[] = [];
    const copies: FunctionCarrier[] = [];

    for (const sourceGroup of groups) {
      // The default group maps to the target's default group; the others by name (#117, #128).
      const targetGroupId = sourceGroup.isDefault || sourceGroup.name === null
        ? defaultGroupId
        : (await tx.planningGroup.upsert({
          where: { calendarId_name: { calendarId: targetCalendarId, name: sourceGroup.name } },
          create: { calendarId: targetCalendarId, name: sourceGroup.name },
          update: {},
        })).id;

      if (sourceGroup.events.length === 0) continue;

      // Each copy gets its id up front, so it is paired with its source by id, not by position.
      const copyIds = sourceGroup.events.map(e => ({ id: randomUUID(), e }));
      const { count } = await tx.calendarEvent.createMany({
        data: copyIds.map(({ id, e }) => ({
          id,
          calendarId: targetCalendarId,
          planningGroupId: targetGroupId,
          title: e.title,
          description: e.description,
          startAt: e.startAt,
          endAt: e.endAt,
          allDay: e.allDay,
          publishExternally: e.publishExternally,
        })),
      });

      const groupCopies = copyIds.map(({ id, e }) => (
        { id, name: nameOf(e), functionIds: e.visibilities.map(v => v.functionId) }
      ));
      copies.push(...groupCopies);
      const changes = groupCopies.map(c => ({ eventId: c.id, after: c.functionIds }));
      visibilityChanges.push(...changes);

      // A source event with no visibility rows clones into another one with none.
      warnIfOrphaned(
        changes.filter(({ after }) => after.length === 0).map(({ eventId }) => eventId),
        { sourceGroupId: sourceGroup.id, targetGroupId },
        'cloneFromBrandSeason: events cloned without visibility rows (source with no functions assigned)'
      );

      totalCreated += count;
      createdEventIds.push(...copyIds.map(c => c.id));
    }
    // One call for every copy: each is created active, a cancelled source's too, and the clone is
    // refused whole if any carries an inactive function.
    await insertEventVisibilities(tx, copies);
    await recordVisibilityChanges(ctx, tx, visibilityChanges);

    return {
      calendarId: targetCalendarId,
      milestonesCreated: totalCreated,
      createdEventIds,
    };
  };
  return guardedOrExempt(prisma, checked ? calendarGuard([checked.id], userId) : null, 'create-if-absent', clone);
}

// ─── Sync status ──────────────────────────────────────────────────────────────

/**
 * Returns Google Calendar sync status for a SeasonCalendar, over the events the caller can list,
 * aggregated by company function: event count and last sync timestamp.
 */
export async function getSyncStatus(calendarId: string, ctx: BrandScopeCtx) {
  const mappings = await ctx.prisma.googleEventMapping.findMany({
    where: { event: { calendarId, AND: [await callerEventVisibility(ctx)] } },
    orderBy: { lastSyncedAt: 'desc' as const },
  });

  const byFunction = new Map<string, { count: number; lastSyncedAt: Date | null }>();
  for (const m of mappings) {
    const existing = byFunction.get(m.companyFunctionId) ?? { count: 0, lastSyncedAt: null };
    existing.count++;
    if (!existing.lastSyncedAt || m.lastSyncedAt > existing.lastSyncedAt) {
      existing.lastSyncedAt = m.lastSyncedAt;
    }
    byFunction.set(m.companyFunctionId, existing);
  }

  return {
    totalSynced: mappings.length,
    lastSyncedAt: mappings[0]?.lastSyncedAt ?? null,
    byFunction: Object.fromEntries(byFunction),
  };
}
