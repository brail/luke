/**
 * tRPC router for season calendar management.
 *
 * Covers a seasonal planning calendar:
 *  - Calendar: get (read-only), create
 *  - Milestones: listMilestones, createMilestone, updateMilestone, deleteMilestone(s),
 *                cancelMilestone, uncancelMilestone (admin-only)
 *  - Personal notes: upsertNote, deleteNote
 *  - Templates: listTemplates, applyTemplate (per planning group), createTemplate, updateTemplate,
 *               deleteTemplate, createTemplateItem, updateTemplateItem, deleteTemplateItem
 *  - Planning group freeze: freezePlanningGroup, unfreezePlanningGroup
 *  - Clone: cloneFromBrandSeason
 *  - Google Calendar sync: getSyncStatus, triggerSync, listGoogleCalendarBindings
 *  - User visibility: listGrantCandidates (shares are saved by createMilestone / updateMilestone, #256)
 *
 * PlanningGroup CRUD (create/list/rename/delete) lives in `planningGroup.ts`.
 * Brand access is enforced per operation, before anything about the record's state: by the
 * `resolve*BrandAccess` resolvers of `brandScope.service.ts` for a record addressed by id, by
 * `assertBrandAccess` where the input names the brand.
 */

import { TRPCError } from '@trpc/server';
import { z } from 'zod';


import {
  boundedArray,
  INPUT_LIST_MAX,
  CalendarEventCreateInputSchema,
  CalendarEventUpdateInputSchema,
  CloneSeasonCalendarInputSchema,
  CalendarEventPersonalNoteInputSchema,
  ApplyTemplateInputSchema,
  MilestoneCancelInputSchema,
  MilestoneRescheduleInputSchema,
  MilestoneTemplateInputSchema,
  MilestoneTemplateItemBaseSchema,
  partialWithoutDefaults,
  CalendarLinkTargetSchema,
  calendarLink,
  type Role,
} from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { logAudit, type AuditContext } from '../lib/auditLog.js';
import { runInBackground } from '../lib/backgroundWork';
import { getConfigOrDefault } from '../lib/configManager.js';
import { FOREIGN_KEYS, isRecordNotFound, isUniqueViolation, refuseOnForeignKey, refuseOnInactiveFunction, refuseOnRetiredPhase } from '../lib/error.js';
import { withIdempotency } from '../lib/idempotencyTrpc';
import { brandSeasonLabel, bulkNotify, notifyCalendarChange } from '../lib/notifications.js';
import { requirePermission } from '../lib/permissions.js';
import { withRateLimit } from '../lib/ratelimit.js';
import { sseStore } from '../lib/sseStore.js';
import { router, protectedProcedure } from '../lib/trpc.js';
import {
  assertBrandAccess,
  assertBrandAccessAll,
  assertEventsVisible,
  callerEventVisibility,
  filterAllowedBrandIds,
  getAllowedFunctionBrands,
  listFilterBrands,
  resolveCalendarBrandAccess,
  resolveEventBrandAccess,
  resolvePlanningGroupBrandAccess,
} from '../services/brandScope.service.js';
import { hasBrandAccess, listUsersWithBrandAccess, resolveBrandAccess, resolveEventAudience, resolveEventAudienceOne, usersReachedByFunctions } from '../services/calendarAudience.service.js';
import { calendarGuard, guardedTransaction } from '../services/editLock.service.js';
import { maskHolidayOverlaps, visibilityOf } from '../services/eventMasking.service.js';
import { assertEventFunctionsActive } from '../services/functionVisibility.service.js';
import {
  deleteGoogleCopies,
  listGoogleCalendarBindings,
  requestGoogleSync,
  syncCalendarNow,
} from '../services/googleCalendarSync.service.js';
import { resolveHolidayOverlapsForGroup } from '../services/phaseAlert.service.js';
import {
  createSeasonCalendar,
  findSeasonCalendar,
  freezePlanningGroup,
  unfreezePlanningGroup,
  amendPlanningGroupFreeze,
  listMilestonesDb,
  createMilestone,
  updateMilestone,
  assertEventsDeletable,
  deleteEvents,
  rescheduleMilestone,
  datesFromExpected,
  isEventDateLocked,
  upsertNote,
  deleteNote,
  listTemplates,
  applyTemplate,
  createTemplate,
  updateTemplate,
  deleteTemplate,
  createTemplateItem,
  updateTemplateItem,
  deleteTemplateItem,
  cloneFromBrandSeason,
  getSyncStatus,
  type ShareOutcome,
} from '../services/seasonCalendar.service.js';

import type { Context } from '../lib/trpc.js';


/**
 * Runs what a committed save tells others (SSE, notices, the Google sync request), each on its own: a
 * failure is logged, never answered, so a saved change is never reported as failed — for a create, a
 * failure answered would make a retry under its idempotency key create the event again (#256).
 */
async function afterCommit(ctx: { logger: Context['logger'] }, procedure: string, effects: (() => unknown)[]): Promise<void> {
  await Promise.all(effects.map(async effect => {
    try {
      await effect();
    } catch (err) {
      ctx.logger.error({ err, procedure }, 'calendar save: a post-commit effect failed');
    }
  }));
}

/**
 * Starts a change notice as background work (`runInBackground`, #345): the answer does not wait for
 * the audience it resolves; shutdown, a restore's admission and the tests do. A failure is logged.
 */
function notifyInBackground(
  ctx: { prisma: PrismaClient; logger: Context['logger'] },
  change: string,
  params: Parameters<typeof notifyCalendarChange>[1]
): void {
  runInBackground('calendar-notifications', () =>
    notifyCalendarChange(ctx.prisma, params).catch(err => ctx.logger.error(err, `calendar notification failed on ${change}`)));
}

/** Asks for a Google pass over `eventIds` of a calendar after a commit, as background work (#345). */
function syncInBackground(ctx: { prisma: PrismaClient; logger: Context['logger'] }, calendarId: string, eventIds: string[]): void {
  runInBackground('google-sync', () => requestGoogleSync(ctx.prisma, ctx.logger, calendarId, eventIds));
}

/** Deletes the caller's note on an event; the audit row only when there was one to delete. */
async function deleteNoteAudited(
  ctx: AuditContext & { prisma: PrismaClient; session: { user: { id: string } } },
  eventId: string
): Promise<void> {
  if (await deleteNote(eventId, ctx.session.user.id, ctx.prisma)) {
    await logAudit(ctx, { action: 'CALENDAR_EVENT_NOTE_DELETE', targetType: 'CalendarEvent', targetId: eventId, result: 'SUCCESS' });
  }
}

/**
 * Tells the people a save shared the event with that they can now read it, and the people it stopped
 * sharing it with who no longer read it; one still reading it through a team holding one of its
 * functions, or an admin, is not told.
 */
async function notifyShareChanges(
  ctx: { prisma: PrismaClient },
  event: { id: string; title: string; brandId: string },
  shares: ShareOutcome
): Promise<void> {
  let lostAccess: string[] = [];
  if (shares.revoked.length > 0) {
    // Only who read it through the share and no longer does: brand access (admins read every
    // event, `null`), and not through a team holding one of its functions.
    const [audience, access] = await Promise.all([
      resolveEventAudienceOne(event.id, ctx.prisma),
      resolveBrandAccess(shares.revoked, ctx.prisma),
    ]);
    const stillReads = new Set(audience);
    lostAccess = shares.revoked.filter(userId => {
      const brands = access.get(userId);
      return brands !== null && hasBrandAccess(brands, event.brandId) && !stillReads.has(userId);
    });
  }
  // Started together, after the lookup that can throw: none is left running unawaited.
  await Promise.all([
    bulkNotify(ctx.prisma, shares.granted, {
      category: 'USER_ACTION',
      title: 'Accesso evento concesso',
      message: `Hai accesso all'evento "${event.title}"`,
      link: calendarLink({ eventId: event.id }),
      data: { eventId: event.id },
    }),
    bulkNotify(ctx.prisma, lostAccess, {
      category: 'USER_ACTION',
      title: 'Accesso evento revocato',
      message: `Hai perso accesso all'evento "${event.title}"`,
      data: { eventId: event.id },
    }),
  ]);
}

export const seasonCalendarRouter = router({
  // ─── Calendar management ────────────────────────────────────────────────────

  /**
   * The brands the calendar's brand filter offers for a season (#252): the caller's active brands and
   * the retired ones with a season calendar in it, marked by `isActive` (`listFilterBrands`).
   *
   * @auth season_calendar:read
   * @input { seasonId }
   * @output { id, code, name, isActive }[] — by name.
   */
  filterBrands: protectedProcedure
    .use(requirePermission('season_calendar:read'))
    .input(z.object({ seasonId: z.uuid() }))
    .query(({ input, ctx }) => listFilterBrands(ctx, { seasonCalendars: { some: { seasonId: input.seasonId } } })),

  /**
   * Returns the season calendar of a brand/season pair, or `null` when it has none yet. Reads only.
   *
   * @auth season_calendar:read
   * @input { brandId, seasonId }
   * @output SeasonCalendar record, or null
   */
  get: protectedProcedure
    .use(requirePermission('season_calendar:read'))
    .input(z.object({
      brandId: z.uuid(),
      seasonId: z.uuid(),
    }))
    .query(async ({ input, ctx }) => {
      await assertBrandAccess(ctx, input.brandId);
      return findSeasonCalendar(input.brandId, input.seasonId, ctx.prisma);
    }),

  /**
   * `Crea calendario`: creates the season calendar of a brand/season pair with its default planning
   * group. Idempotent: when the calendar exists, returns it and writes nothing.
   *
   * @auth season_calendar:update
   * @input { brandId, seasonId }
   * @output SeasonCalendar record
   */
  create: protectedProcedure
    .use(requirePermission('season_calendar:update'))
    .use(withRateLimit('configMutations'))
    .input(z.object({
      brandId: z.uuid(),
      seasonId: z.uuid(),
    }))
    .mutation(async ({ input, ctx }) => {
      await assertBrandAccess(ctx, input.brandId);
      const { calendar, created } = await createSeasonCalendar(input.brandId, input.seasonId, ctx);
      if (created) sseStore.pushToAll({ type: 'calendar-updated', seasonId: input.seasonId });
      return calendar;
    }),

  /**
   * Freezes a planning group's baseline: snapshots every one of its events' current startAt/endAt
   * into baselineStartAt/baselineEndAt, written once. startAt/endAt remain freely editable afterwards.
   *
   * @auth season_calendar:freeze
   * @input { planningGroupId }
   * @output Updated PlanningGroup
   */
  freezePlanningGroup: protectedProcedure
    .use(requirePermission('season_calendar:freeze'))
    .use(withRateLimit('configMutations'))
    .input(z.object({ planningGroupId: z.uuid() }))
    .mutation(async ({ input, ctx }) => {
      const group = await resolvePlanningGroupBrandAccess(ctx, input.planningGroupId);
      const result = await freezePlanningGroup(input.planningGroupId, ctx.prisma, calendarGuard([group.calendarId], ctx.session.user.id));
      await logAudit(ctx, { action: 'PLANNING_GROUP_FROZEN', targetType: 'PlanningGroup', targetId: input.planningGroupId, result: 'SUCCESS', metadata: { calendarId: group.calendarId, brandId: group.calendar.brandId, seasonId: group.calendar.seasonId } });
      sseStore.pushToAll({ type: 'calendar-updated', seasonId: group.calendar.seasonId });
      return result;
    }),

  /**
   * Admin-only: reverts a freeze, clearing the group's `frozenAt` and every one of its events'
   * baseline snapshot. Used to correct an accidental or premature freeze.
   *
   * @auth season_calendar:unfreeze (admin wildcard only — not granted to editor/viewer)
   * @input { planningGroupId }
   * @output Updated PlanningGroup
   */
  unfreezePlanningGroup: protectedProcedure
    .use(requirePermission('season_calendar:unfreeze'))
    .use(withRateLimit('configMutations'))
    .input(z.object({ planningGroupId: z.uuid() }))
    .mutation(async ({ input, ctx }) => {
      const group = await resolvePlanningGroupBrandAccess(ctx, input.planningGroupId);
      const result = await unfreezePlanningGroup(input.planningGroupId, ctx.prisma, calendarGuard([group.calendarId], ctx.session.user.id));
      await logAudit(ctx, { action: 'PLANNING_GROUP_UNFROZEN', targetType: 'PlanningGroup', targetId: input.planningGroupId, result: 'SUCCESS', metadata: { calendarId: group.calendarId, brandId: group.calendar.brandId, seasonId: group.calendar.seasonId } });
      sseStore.pushToAll({ type: 'calendar-updated', seasonId: group.calendar.seasonId });
      return result;
    }),

  /**
   * Amends an already-frozen planning group: assigns a baseline to any event added since the
   * original freeze (i.e. still missing baselineStartAt/baselineEndAt), using its current dates.
   * Already-baselined events and the group's frozenAt are untouched.
   *
   * @auth season_calendar:freeze (same tier as freezing — not a separate governance action)
   * @input { planningGroupId }
   * @output { group, amendedCount }
   */
  amendPlanningGroupFreeze: protectedProcedure
    .use(requirePermission('season_calendar:freeze'))
    .use(withRateLimit('configMutations'))
    .input(z.object({ planningGroupId: z.uuid() }))
    .mutation(async ({ input, ctx }) => {
      const group = await resolvePlanningGroupBrandAccess(ctx, input.planningGroupId);
      const result = await amendPlanningGroupFreeze(input.planningGroupId, ctx.prisma, calendarGuard([group.calendarId], ctx.session.user.id));
      await logAudit(ctx, { action: 'PLANNING_GROUP_FREEZE_AMENDED', targetType: 'PlanningGroup', targetId: input.planningGroupId, result: 'SUCCESS', metadata: { amendedCount: result.amendedCount } });
      sseStore.pushToAll({ type: 'calendar-updated', seasonId: group.calendar.seasonId });
      return result;
    }),

  /**
   * Flags, per event, whether a phase-tagged event in the group lands on a non-working day
   * (weekend, company holiday, or a vendor's holiday) — but only for events whose
   * `calendarDaysRelevance` actually makes that relevant to their deadline countdown. Purely
   * informational: never blocks `freezePlanningGroup`, the caller decides whether to warn. Names
   * only the events the caller can see, and counts the others (ADR-040).
   *
   * @auth season_calendar:read
   * @input { planningGroupId }
   * @output { entries: HolidayOverlapEntry[], hiddenCount } — the entries the caller can read, and how
   *   many other events are flagged
   */
  holidayOverlapsForGroup: protectedProcedure
    .use(requirePermission('season_calendar:read'))
    .input(z.object({ planningGroupId: z.uuid() }))
    .query(async ({ input, ctx }) => {
      await resolvePlanningGroupBrandAccess(ctx, input.planningGroupId);
      return maskHolidayOverlaps(ctx, await resolveHolidayOverlapsForGroup(input.planningGroupId, ctx.prisma));
    }),

  // ─── Calendar event queries ─────────────────────────────────────────────────

  /**
   * Lists milestones for the given season and brands, filtered to brands the user can access
   * and further restricted to events visible to one of the user's functions on the brand of the
   * team granting it (or explicitly granted — see `eventVisibilityWhere`, ADR-041). An event with
   * no visibility rows of either kind is visible to everyone with brand access (fallback, guards
   * against orphaned events).
   *
   * Admins see all requested brands and every event in them, with no function restriction.
   *
   * @auth season_calendar:read
   * @input { seasonId, brandIds, functionId? }
   * @output Array of CalendarEvent records
   */
  listMilestones: protectedProcedure
    .use(requirePermission('season_calendar:read'))
    .input(z.object({
      seasonId: z.uuid(),
      brandIds: boundedArray(z.uuid(), INPUT_LIST_MAX.records).min(1),
      functionId: z.uuid().optional(),
    }))
    .query(async ({ input, ctx }) => {
      const allowedBrandIds = await filterAllowedBrandIds(ctx, input.brandIds);
      if (allowedBrandIds.length === 0) return [];
      const functionBrands = await getAllowedFunctionBrands(ctx);
      return listMilestonesDb(input.seasonId, allowedBrandIds, ctx.session.user.id, ctx.prisma, input.functionId, functionBrands);
    }),

  /**
   * Where a notification link points (`calendarLink`): the brand and season of the event or the
   * calendar, their "brand · season" label and, for an event, what the page needs to open it. An event
   * is found only if `listMilestones` would list it to the caller — brand access and function
   * visibility — and only in an active brand and season, the only ones the page can be switched to.
   * Not the brand resolvers: they answer FORBIDDEN, which would tell the caller the event exists.
   * Missing, out of scope, hidden or retired are all NOT_FOUND.
   *
   * @auth season_calendar:read
   * @input { eventId } | { calendarId }
   * @output { brandId, seasonId, label, event: { id, title, startAt, endAt, allDay } | null }
   */
  locate: protectedProcedure
    .use(requirePermission('season_calendar:read'))
    .input(CalendarLinkTargetSchema)
    .query(async ({ input, ctx }) => {
      const calendarSelect = {
        brandId: true, seasonId: true,
        brand: { select: { name: true, isActive: true } }, season: { select: { name: true, isActive: true } },
      } as const;
      const event = 'eventId' in input
        ? await ctx.prisma.calendarEvent.findFirst({
            where: { id: input.eventId, AND: [await callerEventVisibility(ctx)] },
            select: { id: true, title: true, startAt: true, endAt: true, allDay: true, calendar: { select: calendarSelect } },
          })
        : null;
      const calendar = 'calendarId' in input
        ? await ctx.prisma.seasonCalendar.findUnique({ where: { id: input.calendarId }, select: calendarSelect })
        : event?.calendar;
      if (
        !calendar || !calendar.brand.isActive || !calendar.season.isActive
        || (await filterAllowedBrandIds(ctx, [calendar.brandId])).length === 0
      ) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Non più disponibile' });
      }
      return {
        brandId: calendar.brandId,
        seasonId: calendar.seasonId,
        label: brandSeasonLabel(calendar),
        event: event && { id: event.id, title: event.title, startAt: event.startAt, endAt: event.endAt, allDay: event.allDay },
      };
    }),

  // ─── Calendar event mutations ───────────────────────────────────────────────

  /**
   * Creates a calendar event (milestone), with its functions and the people it is shared with, in one
   * transaction (#256), and triggers an async Google Calendar sync.
   *
   * @auth season_calendar:update
   * @input CalendarEventCreateInputSchema — the event, `grantUserIds?` (people to share it with),
   *   `confirmHidesFromCaller?`
   * @output The created CalendarEvent
   * @throws PRECONDITION_REQUIRED when the caller could not see the event once saved, unless
   *   `confirmHidesFromCaller` (#199)
   * @throws BAD_REQUEST when a person to share with has no access to the calendar's brand
   */
  createMilestone: protectedProcedure
    .use(requirePermission('season_calendar:update'))
    .use(withRateLimit('configMutations'))
    .input(CalendarEventCreateInputSchema)
    .use(withIdempotency())
    .mutation(async ({ input, ctx }) => {
      const group = await resolvePlanningGroupBrandAccess(ctx, input.planningGroupId);

      // Confirmed: nothing left to check (#199).
      const saverSees = input.confirmHidesFromCaller ? undefined : await callerEventVisibility(ctx);
      const { event: result, ...shares } = await createMilestone(
        input, { calendarId: group.calendarId, brandId: group.calendar.brandId }, ctx, calendarGuard([group.calendarId], ctx.session.user.id), saverSees
      );
      notifyInBackground(ctx, 'create', {
        eventId: result.id,
        actorId: ctx.session.user.id,
        titleSuffix: 'ha aggiunto un evento',
        message: `"${result.title}"`,
        calendarId: group.calendarId,
        eventKey: 'CALENDAR_CREATE',
      });
      await afterCommit(ctx, 'createMilestone', [
        () => sseStore.pushToAll({ type: 'calendar-updated', seasonId: group.calendar.seasonId }),
        () => syncInBackground(ctx, group.calendarId, [result.id]),
        () => notifyShareChanges(ctx, { id: result.id, title: result.title, brandId: group.calendar.brandId }, shares),
      ]);
      return result;
    }),

  /**
   * Updates a calendar event, its functions and its personal shares in one transaction (#256), and
   * triggers an async Google Calendar sync.
   *
   * @auth season_calendar:update
   * @input CalendarEventUpdateInputSchema — { id, data: Partial<CalendarEventBase>, expected,
   *   grantUserIds?, revokeUserIds?, confirmHidesFromCaller? }. `expected`: the dates the client based
   *   the write on (`EventDatesExpectedSchema`); CONFLICT when the event no longer holds them. The share
   *   lists are what the dialog changed; a person in both is BAD_REQUEST
   * @output Updated CalendarEvent
   * @throws PRECONDITION_REQUIRED when new `visibilityFunctionIds` or the shares would hide the event
   *   from the caller, unless `confirmHidesFromCaller` (#199)
   * @throws PRECONDITION_FAILED when `phaseId` is set, changed or cleared in a frozen planning group
   *   (from the freeze on, #110), when a locked field of a frozen phase event past its deadline changes,
   *   or when a share would change who an event with no function reaches (ADR-041)
   * @throws BAD_REQUEST when a person to share with has no access to the event's brand
   */
  updateMilestone: protectedProcedure
    .use(requirePermission('season_calendar:update'))
    .use(withRateLimit('configMutations'))
    .input(CalendarEventUpdateInputSchema)
    .mutation(async ({ input, ctx }) => {
      const event = await resolveEventBrandAccess(ctx, input.id, {
        planningGroup: { select: { frozenAt: true } },
      });
      if (event.cancelledAt) {
        throw new TRPCError({ code: 'CONFLICT', message: 'Evento annullato: è di sola lettura. Un admin deve ripristinarlo prima di modificarlo.' });
      }

      // A frozen, already-passed phase event is locked: date moves would launder a real delay out of
      // the alert engine, and renaming it would rewrite what the frozen baseline committed to. `allDay`
      // moves the deadline too (end of the day vs its instant), so it is a date change. Date has a
      // motivated escape hatch (`rescheduleMilestone`); the title doesn't — only unfreezing the group
      // lifts the lock. The phase is locked earlier, from the freeze itself (service
      // `updateMilestone`, #110). Other edits (owner, description, …) stay allowed.
      const changesDate =
        (input.data.startAt !== undefined && new Date(input.data.startAt).getTime() !== event.startAt.getTime())
        || (input.data.endAt !== undefined && (input.data.endAt ? new Date(input.data.endAt).getTime() : null) !== (event.endAt?.getTime() ?? null))
        || (input.data.allDay !== undefined && input.data.allDay !== event.allDay);
      const changesTitle = input.data.title !== undefined && input.data.title !== event.title;
      if (
        (changesDate || changesTitle)
        && isEventDateLocked(event, await getConfigOrDefault(ctx.prisma, 'app.defaultTimezone'))
      ) {
        const lockedFields = [
          changesDate && 'la data (usa uno spostamento motivato)',
          changesTitle && 'il titolo',
        ].filter(Boolean).join(', ');
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: `Evento di fase congelato e già passato: non è possibile modificare ${lockedFields}.`,
        });
      }

      // Conditional on the dates the client read and based this write on; the event, its functions,
      // its shares and its audit rows in one transaction (#256).
      // Confirmed: nothing left to check (#199).
      const saverSees = input.confirmHidesFromCaller ? undefined : await callerEventVisibility(ctx);
      const { event: result, ...shares } = await updateMilestone(input.id, input.data, ctx, datesFromExpected(input.expected), calendarGuard([event.calendarId], ctx.session.user.id), {
        shares: { grant: input.grantUserIds ?? [], revoke: input.revokeUserIds ?? [] },
        saverSees,
        confirmHidesFromCaller: input.confirmHidesFromCaller,
      });

      notifyInBackground(ctx, 'update', {
        eventId: input.id,
        actorId: ctx.session.user.id,
        titleSuffix: 'ha modificato un evento',
        message: `"${result.title}"`,
        calendarId: event.calendarId,
        eventKey: 'CALENDAR_UPDATE',
      });
      await afterCommit(ctx, 'updateMilestone', [
        () => sseStore.pushToAll({ type: 'calendar-updated', seasonId: event.calendar.seasonId }),
        () => syncInBackground(ctx, event.calendarId, [input.id]),
        () => notifyShareChanges(ctx, { id: input.id, title: result.title, brandId: event.calendar.brandId }, shares),
      ]);
      return result;
    }),

  /**
   * Motivated in-place reschedule of an event's dates — the only way to move a frozen, already-passed
   * phase event (see `isEventDateLocked`). Only `startAt`/`endAt`/`allDay` change; the frozen baseline is left
   * intact so scheduling variance keeps measuring against the original plan. The reason is mandatory
   * and recorded in the audit log alongside the old/new dates.
   *
   * @auth season_calendar:update
   * @input MilestoneRescheduleInputSchema — id, startAt, optional endAt/allDay, mandatory reason (trimmed, 1-500),
   *   `expected` (the dates the client read; CONFLICT when the event no longer holds them)
   * @output Updated CalendarEvent
   */
  rescheduleMilestone: protectedProcedure
    .use(requirePermission('season_calendar:update'))
    .use(withRateLimit('configMutations'))
    .input(MilestoneRescheduleInputSchema)
    .mutation(async ({ input, ctx }) => {
      const event = await resolveEventBrandAccess(ctx, input.id);
      if (event.cancelledAt) throw new TRPCError({ code: 'CONFLICT', message: 'Evento annullato: non può essere spostato' });
      const result = await rescheduleMilestone(
        input.id, input.startAt, input.endAt, ctx.prisma, input.allDay, datesFromExpected(input.expected), calendarGuard([event.calendarId], ctx.session.user.id),
      );

      sseStore.pushToAll({ type: 'calendar-updated', seasonId: event.calendar.seasonId });
      notifyInBackground(ctx, 'reschedule', {
        eventId: input.id,
        actorId: ctx.session.user.id,
        titleSuffix: 'ha spostato un evento',
        message: `"${result.title}" — ${input.reason}`,
        calendarId: event.calendarId,
        eventKey: 'CALENDAR_RESCHEDULE',
      });
      syncInBackground(ctx, event.calendarId, [input.id]);
      const allDayChanged = event.allDay !== result.allDay;
      await logAudit(ctx, {
        action: 'CALENDAR_EVENT_RESCHEDULE', targetType: 'CalendarEvent', targetId: input.id, result: 'SUCCESS',
        metadata: {
          title: result.title, calendarId: event.calendarId, reason: input.reason,
          oldStartAt: event.startAt.toISOString(), newStartAt: result.startAt.toISOString(),
          oldEndAt: event.endAt?.toISOString() ?? null, newEndAt: result.endAt?.toISOString() ?? null,
          oldAllDay: allDayChanged ? event.allDay : undefined,
          newAllDay: allDayChanged ? result.allDay : undefined,
        },
      });
      return result;
    }),

  /**
   * Deletes a calendar event, then its Google Calendar copies. Refused while the event is cancelled
   * (CONFLICT) or a phase event of a frozen group (PRECONDITION_FAILED), and when that changes
   * between the check and the delete (`deleteEvents`).
   *
   * @auth season_calendar:update
   * @input { id }
   * @output { success: true }
   */
  deleteMilestone: protectedProcedure
    .use(requirePermission('season_calendar:update'))
    .use(withRateLimit('configMutations'))
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ input, ctx }) => {
      const event = await resolveEventBrandAccess(ctx, input.id, { planningGroup: { select: { frozenAt: true } } });
      assertEventsDeletable([event]);

      // Snapshot visibility before delete so digest and notification can use it afterward
      const visibleUserIds = await resolveEventAudienceOne(input.id, ctx.prisma);
      const { deletedIds, googleCopies } = await deleteEvents(ctx, [input.id], calendarGuard([event.calendarId], ctx.session.user.id));
      // Deleted meanwhile by someone else: the end state is reached, but this call did not reach it.
      if (deletedIds.length === 0) throw new TRPCError({ code: 'NOT_FOUND', message: 'Evento non trovato' });
      await logAudit(ctx, {
        action: 'CALENDAR_MILESTONE_DELETE', targetType: 'CalendarMilestone', targetId: input.id, result: 'SUCCESS',
        metadata: {
          title: event.title, calendarId: event.calendarId, visibleUserIds,
          startAt: event.startAt.toISOString(), endAt: event.endAt?.toISOString() ?? null, allDay: event.allDay,
        },
      });
      sseStore.pushToAll({ type: 'calendar-updated', seasonId: event.calendar.seasonId });
      notifyInBackground(ctx, 'delete', {
        preloadedUserIds: visibleUserIds,
        actorId: ctx.session.user.id,
        titleSuffix: 'ha rimosso un evento',
        message: `"${event.title}"`,
        calendarId: event.calendarId,
        eventKey: 'CALENDAR_DELETE',
      });
      // Last and not awaited: the delete is committed, a Google failure must not turn it into an error.
      // Detached work a restore waits for; kept out by one, the next pass of the calendar removes the
      // copies (#311).
      runInBackground('google-sync', () => deleteGoogleCopies(googleCopies, ctx.prisma, ctx.logger)
        .catch(err => ctx.logger.error({ err }, 'Google Calendar cleanup failed on delete')));
      return { success: true };
    }),

  /**
   * Bulk-deletes up to 100 calendar events, then their Google Calendar copies. Duplicate ids count
   * once and ids no longer found (already deleted) are skipped; the whole selection is refused if
   * the caller cannot see one of the events (NOT_FOUND), or if any is cancelled or a phase event of
   * a frozen group, or becomes one before the delete.
   *
   * @auth season_calendar:update
   * @input { ids: string[] (1–100) }
   * @output { success: true, count: number } — the events deleted
   */
  deleteMilestones: protectedProcedure
    .use(requirePermission('season_calendar:update'))
    .use(withRateLimit('configMutations'))
    .input(z.object({ ids: z.array(z.uuid()).min(1).max(100) }))
    .mutation(async ({ input, ctx }) => {
      const events = await ctx.prisma.calendarEvent.findMany({
        where: { id: { in: [...new Set(input.ids)] } },
        include: { calendar: { select: { brandId: true, seasonId: true } }, planningGroup: { select: { frozenAt: true } } },
      });
      if (events.length === 0) return { success: true, count: 0 };
      // The brands first: a caller outside them must learn nothing about the events or their calendars.
      await assertBrandAccessAll(ctx, [...new Set(events.map(e => e.calendar.brandId))]);
      // All or nothing: dropping a hidden id silently would report a delete the caller did not get.
      await assertEventsVisible(ctx, events.map(e => e.id));
      assertEventsDeletable(events);
      const calendarIds = [...new Set(events.map(e => e.calendarId))];

      // Snapshot visibility for each event before deletion (for digest + notifications)
      const visibilityMap = await resolveEventAudience(events.map(e => e.id), ctx.prisma);
      const { deletedIds, googleCopies } = await deleteEvents(ctx, events.map(e => e.id), calendarGuard(calendarIds, ctx.session.user.id));
      // Ids deleted meanwhile by someone else are not this call's to report.
      const deleted = events.filter(e => deletedIds.includes(e.id));
      if (deleted.length === 0) return { success: true, count: 0 };
      const ids = deleted.map(e => e.id);
      await logAudit(ctx, {
        action: 'CALENDAR_EVENT_DELETE',
        targetType: 'CalendarEvent',
        targetId: ids.join(','),
        result: 'SUCCESS',
        metadata: {
          count: ids.length,
          snapshots: deleted.map(e => ({
            id: e.id, title: e.title, calendarId: e.calendarId, visibleUserIds: visibilityMap.get(e.id) ?? [],
            startAt: e.startAt.toISOString(), endAt: e.endAt?.toISOString() ?? null, allDay: e.allDay,
          })),
        },
      });
      for (const seasonId of new Set(deleted.map(e => e.calendar.seasonId))) sseStore.pushToAll({ type: 'calendar-updated', seasonId });
      const deletedCalendarIds = [...new Set(deleted.map(e => e.calendarId))];
      notifyInBackground(ctx, 'bulk delete', {
        preloadedUserIds: [...new Set(deleted.flatMap(e => visibilityMap.get(e.id) ?? []))],
        actorId: ctx.session.user.id,
        titleSuffix: ids.length === 1 ? 'ha rimosso un evento' : `ha rimosso ${ids.length} eventi`,
        message: `dal calendario`,
        calendarId: deletedCalendarIds.length === 1 ? deletedCalendarIds[0] : undefined,
        eventKey: 'CALENDAR_BULK_DELETE',
      });
      // Last and not awaited: the delete is committed, a Google failure must not turn it into an error.
      // Detached work a restore waits for; kept out by one, the next pass of the calendar removes the
      // copies (#311).
      runInBackground('google-sync', () => deleteGoogleCopies(googleCopies, ctx.prisma, ctx.logger)
        .catch(err => ctx.logger.error({ err }, 'Google Calendar cleanup failed on bulk delete')));
      return { success: true, count: ids.length };
    }),

  /**
   * Cancels a calendar event with a mandatory reason — the only lifecycle transition an event has
   * (there is no PLANNED/IN_PROGRESS/COMPLETED; completion is row-driven, see
   * CollectionRowPhaseHistory). A cancelled event is retired from the alert engine and frees its
   * (planningGroup, phase) uniqueness slot, but is kept for audit. Cancelling is allowed on a
   * frozen event, which is the reason it exists: a commitment already made is retired, not deleted
   * — `deleteMilestone` refuses the same event. Re-cancelling an already-cancelled event conflicts.
   *
   * @auth season_calendar:update
   * @input MilestoneCancelInputSchema — id plus a mandatory reason (trimmed, 1-500)
   * @output { event }
   */
  cancelMilestone: protectedProcedure
    .use(requirePermission('season_calendar:update'))
    .use(withRateLimit('configMutations'))
    .input(MilestoneCancelInputSchema)
    .mutation(async ({ input, ctx }) => {
      const event = await resolveEventBrandAccess(ctx, input.id);
      if (event.cancelledAt) throw new TRPCError({ code: 'CONFLICT', message: 'Evento già annullato' });

      const result = await guardedTransaction(ctx.prisma, calendarGuard([event.calendarId], ctx.session.user.id), async tx => {
        // Conditional on the check above (rule 3): of two concurrent cancels one writes, the other
        // finds nothing left to cancel — one reason, one audit row, one notification.
        const cancelled = await tx.calendarEvent.update({
          where: { id: input.id, cancelledAt: null },
          data: { cancelledAt: new Date(), cancelReason: input.reason, cancelledByUserId: ctx.session.user.id },
        }).catch(async (err: unknown) => {
          if (!isRecordNotFound(err)) throw err;
          const exists = await tx.calendarEvent.count({ where: { id: input.id } });
          throw exists
            ? new TRPCError({ code: 'CONFLICT', message: 'Evento già annullato' })
            : new TRPCError({ code: 'NOT_FOUND', message: 'Evento non trovato' });
        });
        await logAudit(ctx, { action: 'CALENDAR_EVENT_CANCEL', targetType: 'CalendarEvent', targetId: input.id, result: 'SUCCESS', metadata: { title: cancelled.title, calendarId: event.calendarId, reason: input.reason } }, { tx, required: true });
        return cancelled;
      });
      sseStore.pushToAll({ type: 'calendar-updated', seasonId: event.calendar.seasonId });
      syncInBackground(ctx, event.calendarId, [input.id]);

      notifyInBackground(ctx, 'cancel', {
        eventId: input.id,
        actorId: ctx.session.user.id,
        titleSuffix: 'ha annullato un evento',
        message: `"${event.title}" annullato: ${input.reason}`,
        calendarId: event.calendarId,
        eventKey: 'CALENDAR_CANCEL',
      });

      return { event: result };
    }),

  /**
   * Reverses `cancelMilestone`, restoring the event to active and read-write. Admin-only — an
   * editor who can cancel an event cannot undo that decision, mirroring the `freeze`/`unfreeze`
   * asymmetry. Rejects if another active event has since taken the (planningGroup, phase) slot, its
   * check backed by the partial unique index, or with PRECONDITION_FAILED if a function the event is
   * visible to is inactive (#237).
   *
   * @auth season_calendar:uncancel (admin wildcard only — not granted to editor/viewer)
   * @input { id }
   * @output Updated CalendarEvent
   */
  uncancelMilestone: protectedProcedure
    .use(requirePermission('season_calendar:uncancel'))
    .use(withRateLimit('configMutations'))
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ input, ctx }) => {
      const event = await resolveEventBrandAccess(ctx, input.id);

      const result = await guardedTransaction(ctx.prisma, calendarGuard([event.calendarId], ctx.session.user.id), async tx => {
        // The event first, then its functions (`assertEventFunctionsActive`), as every writer does. Raw SQL
        // exception: a row lock inside an interactive transaction; what is checked below is re-read
        // under it, so a concurrent cancel, uncancel or visibility change cannot slip in between.
        await tx.$executeRaw`SELECT 1 FROM calendar_events WHERE id = ${input.id} FOR NO KEY UPDATE`;
        const current = await tx.calendarEvent.findUnique({
          where: { id: input.id },
          select: { title: true, cancelledAt: true, planningGroupId: true, phaseId: true, phase: { select: { label: true } } },
        });
        if (!current) throw new TRPCError({ code: 'NOT_FOUND', message: 'Evento non trovato' });
        if (!current.cancelledAt) throw new TRPCError({ code: 'CONFLICT', message: 'Evento non è annullato' });

        const phaseTaken = (title?: string) => new TRPCError({
          code: 'CONFLICT',
          message: `Impossibile ripristinare: la fase "${current.phase?.label ?? current.phaseId}" è già assegnata ${title ? `all'evento attivo "${title}"` : 'a un altro evento attivo'}. Annulla o riassegna quell'evento prima di ripristinare questo.`,
        });
        if (current.phaseId) {
          const conflicting = await tx.calendarEvent.findFirst({
            where: { planningGroupId: current.planningGroupId, phaseId: current.phaseId, cancelledAt: null, id: { not: input.id } },
            select: { title: true },
          });
          if (conflicting) throw phaseTaken(conflicting.title);
        }
        // An event visible to an inactive function stays cancelled (#237).
        await assertEventFunctionsActive(tx, input.id);

        const restored = await refuseOnInactiveFunction(
          'Impossibile ripristinare: l\'evento è visibile a una funzione disattivata.',
          () => refuseOnRetiredPhase('Impossibile ripristinare: la fase dell\'evento è stata ritirata.', () => tx.calendarEvent.update({
            where: { id: input.id },
            data: { cancelledAt: null, cancelReason: null, cancelledByUserId: null },
          }))
        ).catch((err: unknown) => {
          // A concurrent uncancel or save took the slot after the check: the index refuses this one.
          if (isUniqueViolation(err, 'calendar_events_group_phase_active_uq')) throw phaseTaken();
          throw err;
        });
        await logAudit(ctx, { action: 'CALENDAR_EVENT_UNCANCEL', targetType: 'CalendarEvent', targetId: input.id, result: 'SUCCESS', metadata: { title: restored.title, calendarId: event.calendarId } }, { tx });
        return restored;
      }, { timeout: 15000 });

      sseStore.pushToAll({ type: 'calendar-updated', seasonId: event.calendar.seasonId });
      syncInBackground(ctx, event.calendarId, [input.id]);
      notifyInBackground(ctx, 'uncancel', {
        eventId: input.id,
        actorId: ctx.session.user.id,
        titleSuffix: 'ha ripristinato un evento annullato',
        message: `"${result.title}"`,
        calendarId: event.calendarId,
        eventKey: 'CALENDAR_UNCANCEL',
      });

      return result;
    }),

  // ─── Personal notes ─────────────────────────────────────────────────────────

  /**
   * Creates or updates a personal note on a calendar event for the current user.
   * Passing an empty body deletes the note.
   *
   * @auth season_calendar:read
   * @input CalendarEventPersonalNoteInputSchema
   * @output The upserted note, or null if deleted
   */
  upsertNote: protectedProcedure
    .use(requirePermission('season_calendar:read'))
    .use(withRateLimit('configMutations'))
    .input(CalendarEventPersonalNoteInputSchema)
    .mutation(async ({ input, ctx }) => {
      await resolveEventBrandAccess(ctx, input.eventId);

      if (input.body.trim() === '') {
        await deleteNoteAudited(ctx, input.eventId);
        return null;
      }
      // The event was deleted after the lookup above: the lookup's answer, not a 500.
      const note = await refuseOnForeignKey(
        FOREIGN_KEYS.eventNoteEvent,
        () => new TRPCError({ code: 'NOT_FOUND', message: 'Evento non trovato' }),
        () => upsertNote(input.eventId, ctx.session.user.id, input.body, ctx.prisma)
      );
      await logAudit(ctx, { action: 'CALENDAR_EVENT_NOTE_SAVE', targetType: 'CalendarEvent', targetId: input.eventId, result: 'SUCCESS' });
      return note;
    }),

  /**
   * Deletes the current user's personal note on a calendar event.
   *
   * @auth season_calendar:read
   * @input { eventId }
   * @output { success: true }
   */
  deleteNote: protectedProcedure
    .use(requirePermission('season_calendar:read'))
    .use(withRateLimit('configMutations'))
    .input(z.object({ eventId: z.uuid() }))
    .mutation(async ({ input, ctx }) => {
      await resolveEventBrandAccess(ctx, input.eventId);

      await deleteNoteAudited(ctx, input.eventId);
      return { success: true };
    }),

  // ─── Templates ──────────────────────────────────────────────────────────────

  /**
   * Lists all milestone templates.
   *
   * @auth milestone_template:read
   * @input None
   * @output Array of MilestoneTemplate
   */
  listTemplates: protectedProcedure
    .use(requirePermission('milestone_template:read'))
    .query(async ({ ctx }) => listTemplates(ctx.prisma)),

  /**
   * Applies a milestone template to a planning group, generating events at computed
   * anchor-relative dates, all stamped with that group's id.
   *
   * Uses `input.anchorDate` if provided, otherwise falls back to the group's stored anchor date
   * (set by a previous apply). Requires `force: true` when the group already has events.
   *
   * @auth season_calendar:update
   * @input { planningGroupId, templateId, anchorDate?, force }
   * @output The created events the caller can list; the others exist all the same. None when that read fails after the save
   */
  applyTemplate: protectedProcedure
    .use(requirePermission('season_calendar:update'))
    .use(withRateLimit('configMutations'))
    .input(ApplyTemplateInputSchema)
    .use(withIdempotency())
    .mutation(async ({ input, ctx }) => {
      const group = await resolvePlanningGroupBrandAccess(ctx, input.planningGroupId);

      const result = await applyTemplate(input.planningGroupId, input.templateId, input.anchorDate, input.force, ctx, calendarGuard([group.calendarId], ctx.session.user.id));
      await logAudit(ctx, { action: 'PLANNING_GROUP_APPLY_TEMPLATE', targetType: 'PlanningGroup', targetId: input.planningGroupId, result: 'SUCCESS', metadata: { templateId: input.templateId, count: result.length } });
      sseStore.pushToAll({ type: 'calendar-updated', seasonId: group.calendar.seasonId });
      syncInBackground(ctx, group.calendarId, result.map(e => e.id));
      notifyInBackground(ctx, 'apply template', {
        eventIds: result.map(e => e.id),
        actorId: ctx.session.user.id,
        titleSuffix: 'ha applicato un template',
        message: `${result.length} eventi aggiunti al calendario`,
        calendarId: group.calendarId,
        eventKey: 'CALENDAR_APPLY_TEMPLATE',
      });
      // Already saved and audited: this read only trims the answer, so a failure lists nothing
      // instead of reporting a saved write as failed, which a retry would repeat.
      const isVisible = await visibilityOf(ctx, result.map(e => e.id)).catch(err => {
        ctx.logger.error(err, 'calendar visibility read failed on apply template');
        return () => false;
      });
      return result.filter(e => isVisible(e.id));
    }),

  // ─── Template CRUD ──────────────────────────────────────────────────────────

  /**
   * Creates a milestone template.
   *
   * @auth milestone_template:create
   * @input { name, description? }
   * @output The created MilestoneTemplate
   */
  createTemplate: protectedProcedure
    .use(requirePermission('milestone_template:create'))
    .input(MilestoneTemplateInputSchema)
    .mutation(async ({ input, ctx }) => {
      const result = await createTemplate(input, ctx.prisma);
      await logAudit(ctx, { action: 'MILESTONE_TEMPLATE_CREATE', targetType: 'MilestoneTemplate', targetId: result.id, result: 'SUCCESS', metadata: { name: result.name } });
      return result;
    }),

  /**
   * Updates a milestone template's name and/or description.
   *
   * @auth milestone_template:update
   * @input { id, name?, description? }
   * @output Updated MilestoneTemplate
   */
  updateTemplate: protectedProcedure
    .use(requirePermission('milestone_template:update'))
    .input(z.object({ id: z.uuid() }).and(partialWithoutDefaults(MilestoneTemplateInputSchema)))
    .mutation(async ({ input, ctx }) => {
      const { id, ...data } = input;
      const result = await updateTemplate(id, data, ctx.prisma);
      await logAudit(ctx, { action: 'MILESTONE_TEMPLATE_UPDATE', targetType: 'MilestoneTemplate', targetId: id, result: 'SUCCESS' });
      return result;
    }),

  /**
   * Deletes a milestone template.
   *
   * @auth milestone_template:delete
   * @input { id }
   * @output { success: true }
   */
  deleteTemplate: protectedProcedure
    .use(requirePermission('milestone_template:delete'))
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ input, ctx }) => {
      await deleteTemplate(input.id, ctx.prisma);
      await logAudit(ctx, { action: 'MILESTONE_TEMPLATE_DELETE', targetType: 'MilestoneTemplate', targetId: input.id, result: 'SUCCESS' });
      return { success: true };
    }),

  /**
   * Creates an item (a single event definition) within a milestone template.
   *
   * @auth milestone_template:create
   * @input { templateId, ...MilestoneTemplateItemBaseSchema }
   * @output The created MilestoneTemplateItem
   */
  createTemplateItem: protectedProcedure
    .use(requirePermission('milestone_template:create'))
    .input(z.object({ templateId: z.uuid() }).and(MilestoneTemplateItemBaseSchema))
    .use(withIdempotency())
    .mutation(async ({ input, ctx }) => {
      const { templateId, ...data } = input;
      const result = await createTemplateItem(templateId, data, ctx.prisma);
      await logAudit(ctx, { action: 'MILESTONE_TEMPLATE_ITEM_CREATE', targetType: 'MilestoneTemplateItem', targetId: result.id, result: 'SUCCESS', metadata: { templateId } });
      return result;
    }),

  /**
   * Updates a milestone template item.
   *
   * @auth milestone_template:update
   * @input { id, ...partial fields of MilestoneTemplateItemBaseSchema }
   * @output Updated MilestoneTemplateItem
   */
  updateTemplateItem: protectedProcedure
    .use(requirePermission('milestone_template:update'))
    // `.partial()` alone would re-inject `.default()` values (durationDays/allDay/publishExternally)
    // for keys the caller omits — silently resetting them on every partial update. See `updateMilestone`
    // above, same underlying Zod v4 behavior.
    .input(z.object({ id: z.uuid() }).and(partialWithoutDefaults(MilestoneTemplateItemBaseSchema)))
    .mutation(async ({ input, ctx }) => {
      const { id, ...data } = input;
      const result = await updateTemplateItem(id, data, ctx.prisma);
      await logAudit(ctx, { action: 'MILESTONE_TEMPLATE_ITEM_UPDATE', targetType: 'MilestoneTemplateItem', targetId: id, result: 'SUCCESS' });
      return result;
    }),

  /**
   * Deletes a milestone template item.
   *
   * @auth milestone_template:delete
   * @input { id }
   * @output { success: true }
   */
  deleteTemplateItem: protectedProcedure
    .use(requirePermission('milestone_template:delete'))
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ input, ctx }) => {
      await deleteTemplateItem(input.id, ctx.prisma);
      await logAudit(ctx, { action: 'MILESTONE_TEMPLATE_ITEM_DELETE', targetType: 'MilestoneTemplateItem', targetId: input.id, result: 'SUCCESS' });
      return { success: true };
    }),

  // ─── Clone ──────────────────────────────────────────────────────────────────

  /**
   * Clones the selected planning groups of a season calendar, with their events and visibility,
   * from one brand/season to another.
   *
   * @auth season_calendar:update
   * @input CloneSeasonCalendarInputSchema
   * @output { calendarId, milestonesCreated, createdEventIds } — of the copies, those the caller can list; none when that read fails after the save
   */
  cloneFromBrandSeason: protectedProcedure
    .use(requirePermission('season_calendar:update'))
    .use(withRateLimit('configMutations'))
    .input(CloneSeasonCalendarInputSchema)
    .use(withIdempotency())
    .mutation(async ({ input, ctx }) => {
      await assertBrandAccess(ctx, input.sourceBrandId);
      await assertBrandAccess(ctx, input.targetBrandId);

      const result = await cloneFromBrandSeason(input, ctx, ctx.session.user.id);
      await logAudit(ctx, { action: 'SEASON_CALENDAR_CLONE', targetType: 'SeasonCalendar', targetId: result.calendarId, result: 'SUCCESS', metadata: { sourceBrandId: input.sourceBrandId, sourceSeasonId: input.sourceSeasonId, sourcePlanningGroupIds: input.sourcePlanningGroupIds } });
      sseStore.pushToAll({ type: 'calendar-updated', seasonId: input.targetSeasonId });
      syncInBackground(ctx, result.calendarId, result.createdEventIds);
      notifyInBackground(ctx, 'clone', {
        eventIds: result.createdEventIds,
        actorId: ctx.session.user.id,
        titleSuffix: 'ha clonato il calendario',
        message: `${result.milestonesCreated} eventi copiati`,
        calendarId: result.calendarId,
        eventKey: 'CALENDAR_CLONE',
      });
      // Already saved and audited: this read only trims the answer, so a failure lists nothing
      // instead of reporting a saved write as failed, which a retry would repeat.
      const isVisible = await visibilityOf(ctx, result.createdEventIds).catch(err => {
        ctx.logger.error(err, 'calendar visibility read failed on clone');
        return () => false;
      });
      const createdEventIds = result.createdEventIds.filter(isVisible);
      return { ...result, createdEventIds, milestonesCreated: createdEventIds.length };
    }),

  // ─── Google sync ─────────────────────────────────────────────────────────────

  /**
   * Returns the Google Calendar sync status for a season calendar.
   *
   * @auth season_calendar:read
   * @input { calendarId }
   * @output Sync status details, over the events the caller can list
   */
  getSyncStatus: protectedProcedure
    .use(requirePermission('season_calendar:read'))
    .input(z.object({ calendarId: z.uuid() }))
    .query(async ({ input, ctx }) => {
      await resolveCalendarBrandAccess(ctx, input.calendarId);
      return getSyncStatus(input.calendarId, ctx);
    }),

  /**
   * Lists the provisioned Google Calendars for a season calendar, one per company function,
   * so users can subscribe to them from their own Google Calendar.
   *
   * @auth season_calendar:read
   * @input { calendarId }
   * @output { companyFunctionId, functionName, googleCalendarId }[]
   */
  listGoogleCalendarBindings: protectedProcedure
    .use(requirePermission('season_calendar:read'))
    .input(z.object({ calendarId: z.uuid() }))
    .query(async ({ input, ctx }) => {
      await resolveCalendarBrandAccess(ctx, input.calendarId);
      return listGoogleCalendarBindings(input.calendarId, ctx.prisma, ctx.session.user.id, ctx.session.user.role as Role);
    }),

  /**
   * `Sincronizza`: one pass over every event of the calendar (`syncCalendarNow`). A pass already
   * running answers `queued` (asked for once more); a restore or maintenance refuses with
   * `CONFLICT`, saying why. The audit row is a failure when some events failed.
   *
   * @auth season_calendar:sync
   * @input { calendarId }
   * @output `{ status: 'done', synced, errors }` or `{ status: 'queued' }`
   */
  triggerSync: protectedProcedure
    .use(requirePermission('season_calendar:sync'))
    .use(withRateLimit('configMutations'))
    .input(z.object({ calendarId: z.uuid() }))
    .mutation(async ({ input, ctx }) => {
      await resolveCalendarBrandAccess(ctx, input.calendarId);
      const outcome = await syncCalendarNow(ctx.prisma, ctx.logger, input.calendarId);
      await logAudit(ctx, {
        action: 'SEASON_CALENDAR_SYNC_TRIGGERED', targetType: 'SeasonCalendar', targetId: input.calendarId,
        result: outcome.status === 'done' && outcome.errors > 0 ? 'FAILURE' : 'SUCCESS',
        metadata: { synced: outcome.status === 'done' ? outcome.synced : undefined, errors: outcome.status === 'done' ? outcome.errors : undefined },
      });
      return outcome;
    }),

  /**
   * The share picker of the event dialog (#256): who the dialog may share the event with as it stands —
   * its planning group and its draft functions, before the save, at creation too. Active users with
   * access to the group's brand (admins included), each flagged when the event (`eventId`, when editing)
   * is already shared with them. Someone the draft functions already reach — a team holding one of them
   * and the brand (ADR-041) — is left out unless already shared with, so the share stays revocable; an
   * admin outside stays, since a share is what brings them the event's notices. With no draft function
   * and no share the event reaches the whole brand and takes no person: nobody is offered.
   *
   * @auth season_calendar:update — the permission of the save it serves
   * @input { planningGroupId, visibilityFunctionIds, eventId? }
   * @output Array of { id, username, firstName, lastName, alreadyGranted }
   * @throws BAD_REQUEST when `eventId` is not an event of the group, or a draft function is inactive and
   *   not already on the event (an added function must be active, as in `updateMilestone`)
   */
  listGrantCandidates: protectedProcedure
    .use(requirePermission('season_calendar:update'))
    // Rule 5: read only by the event dialog's save (`createMilestone`, `updateMilestone`), so it takes that
    // save's permission; with draft functions a reader could otherwise list whom any function reaches.
    .input(z.object({ planningGroupId: z.uuid(), visibilityFunctionIds: boundedArray(z.uuid(), INPUT_LIST_MAX.functions), eventId: z.uuid().optional() }))
    .query(async ({ input, ctx }) => {
      const group = await resolvePlanningGroupBrandAccess(ctx, input.planningGroupId);
      const brandId = group.calendar.brandId;
      const event = input.eventId
        ? await resolveEventBrandAccess(ctx, input.eventId, {
            userVisibilities: { select: { userId: true } },
            visibilities: { select: { functionId: true } },
          })
        : null;
      if (event && event.planningGroupId !== input.planningGroupId) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: "L'evento non appartiene a questo gruppo di pianificazione" });
      }
      const draft = [...new Set(input.visibilityFunctionIds)];
      const held = new Set(event?.visibilities.map(v => v.functionId));
      const added = draft.filter(id => !held.has(id));
      const grantedIds = new Set(event?.userVisibilities.map(v => v.userId));
      // With no function and no share the event reaches the whole brand: a first share would narrow it.
      const takesNewPeople = draft.length > 0 || grantedIds.size > 0;
      if (!takesNewPeople) return [];
      const [activeAdded, candidates, reached] = await Promise.all([
        added.length > 0 ? ctx.prisma.companyFunction.count({ where: { id: { in: added }, isActive: true } }) : 0,
        listUsersWithBrandAccess(brandId, ctx.prisma),
        usersReachedByFunctions(draft, brandId, ctx.prisma),
      ]);
      if (activeAdded !== added.length) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Una delle funzioni scelte non è attiva' });
      }
      return candidates
        .filter(u => grantedIds.has(u.id) || !reached.has(u.id))
        .map(u => ({ ...u, alreadyGranted: grantedIds.has(u.id) }));
    }),
});
