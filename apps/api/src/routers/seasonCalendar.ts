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
 *  - User visibility: listGrantCandidates, grantUserVisibility, revokeUserVisibility
 *
 * PlanningGroup CRUD (create/list/rename/delete) lives in `planningGroup.ts`.
 * Brand access is enforced per operation, before anything about the record's state: by the
 * `resolve*BrandAccess` resolvers of `brandScope.service.ts` for a record addressed by id, by
 * `assertBrandAccess` where the input names the brand.
 */

import { TRPCError } from '@trpc/server';
import { z } from 'zod';


import {
  CalendarEventCreateInputSchema,
  CalendarEventUpdateInputSchema,
  CloneSeasonCalendarInputSchema,
  CalendarEventPersonalNoteInputSchema,
  CalendarEventUserVisibilityInputSchema,
  CalendarEventUserVisibilityRevokeInputSchema,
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

import { logAudit } from '../lib/auditLog.js';
import { getConfigOrDefault } from '../lib/configManager.js';
import { FOREIGN_KEYS, isRecordNotFound, isUniqueViolation, refuseOnForeignKey, refuseOnInactiveFunction, refuseOnRetiredPhase } from '../lib/error.js';
import { withIdempotency } from '../lib/idempotencyTrpc';
import { brandSeasonLabel, createNotification, notifyCalendarChange } from '../lib/notifications.js';
import { requirePermission } from '../lib/permissions.js';
import { PERSON_REFERENCE_SELECT } from '../lib/personReference.js';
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
  resolveCalendarBrandAccess,
  resolveEventBrandAccess,
  resolvePlanningGroupBrandAccess,
} from '../services/brandScope.service.js';
import { hasBrandAccess, listUsersWithBrandAccess, resolveBrandAccess, resolveEventAudience, resolveEventAudienceOne } from '../services/calendarAudience.service.js';
import { assertUnlocked } from '../services/editLock.service.js';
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
  hasFunctionVisibility,
  refuseIfHiddenFromSaver,
} from '../services/seasonCalendar.service.js';


/** A field `updateMilestone` can change, as its input names it. */
type MilestoneUpdateField = keyof z.infer<typeof CalendarEventUpdateInputSchema>['data'];

/**
 * How each field an update can change reaches its `CALENDAR_EVENT_UPDATE` row (#202): the label it
 * adds to `changedFields`, which the calendar digest lists under "Altri campi", or `null` and why.
 * Keyed by every field of the input, so a field added to the schema does not compile until it is
 * placed here; a field with old and new values of its own records them as well, in the procedure.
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

export const seasonCalendarRouter = router({
  // ─── Calendar management ────────────────────────────────────────────────────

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
      await assertUnlocked('SEASON_CALENDAR', group.calendarId, ctx.session.user.id, ctx.prisma);
      const result = await freezePlanningGroup(input.planningGroupId, ctx.prisma);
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
      const result = await unfreezePlanningGroup(input.planningGroupId, ctx.prisma);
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
      await assertUnlocked('SEASON_CALENDAR', group.calendarId, ctx.session.user.id, ctx.prisma);
      const result = await amendPlanningGroupFreeze(input.planningGroupId, ctx.prisma);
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
      brandIds: z.array(z.uuid()).min(1),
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
   * Creates a calendar event (milestone) and triggers an async Google Calendar sync.
   *
   * @auth season_calendar:update
   * @input CalendarEventCreateInputSchema
   * @output The created CalendarEvent
   * @throws PRECONDITION_REQUIRED when the caller could not see the event once saved, unless
   *   `confirmHidesFromCaller` (#199)
   */
  createMilestone: protectedProcedure
    .use(requirePermission('season_calendar:update'))
    .use(withRateLimit('configMutations'))
    .input(CalendarEventCreateInputSchema)
    .use(withIdempotency())
    .mutation(async ({ input, ctx }) => {
      const group = await resolvePlanningGroupBrandAccess(ctx, input.planningGroupId);
      await assertUnlocked('SEASON_CALENDAR', group.calendarId, ctx.session.user.id, ctx.prisma);

      // Confirmed: nothing left to check (#199).
      const saverSees = input.confirmHidesFromCaller ? undefined : await callerEventVisibility(ctx);
      const result = await createMilestone(input, group.calendarId, ctx, saverSees);
      sseStore.pushToAll({ type: 'calendar-updated', seasonId: group.calendar.seasonId });
      notifyCalendarChange(ctx.prisma, {
        eventId: result.id,
        actorId: ctx.session.user.id,
        titleSuffix: 'ha aggiunto un evento',
        message: `"${result.title}"`,
        calendarId: group.calendarId,
        eventKey: 'CALENDAR_CREATE',
      }).catch(err => ctx.logger.error(err, 'calendar notification failed on create'));
      void requestGoogleSync(ctx.prisma, ctx.logger, group.calendarId, [result.id]);
      await logAudit(ctx, { action: 'CALENDAR_EVENT_CREATE', targetType: 'CalendarEvent', targetId: result.id, result: 'SUCCESS', metadata: { calendarId: group.calendarId, planningGroupId: input.planningGroupId, title: result.title, visibilityFunctionIds: [...input.visibilityFunctionIds].sort(), confirmedHidesFromCaller: input.confirmHidesFromCaller ? true : undefined } });
      return result;
    }),

  /**
   * Updates a calendar event and triggers an async Google Calendar sync.
   *
   * @auth season_calendar:update
   * @input CalendarEventUpdateInputSchema — { id, data: Partial<CalendarEventBase>, expected,
   *   confirmHidesFromCaller? }. `expected`: the dates the client based the write on
   *   (`EventDatesExpectedSchema`); CONFLICT when the event no longer holds them
   * @output Updated CalendarEvent
   * @throws PRECONDITION_REQUIRED when new `visibilityFunctionIds` would hide the event from the
   *   caller, unless `confirmHidesFromCaller` (#199)
   * @throws PRECONDITION_FAILED when `phaseId` is set, changed or cleared in a frozen planning group
   *   (from the freeze on, #110), or when a locked field of a frozen phase event past its deadline changes
   */
  updateMilestone: protectedProcedure
    .use(requirePermission('season_calendar:update'))
    .use(withRateLimit('configMutations'))
    .input(CalendarEventUpdateInputSchema)
    .mutation(async ({ input, ctx }) => {
      const event = await resolveEventBrandAccess(ctx, input.id, {
        planningGroup: { select: { frozenAt: true } },
        visibilities: { select: { functionId: true } },
      });
      if (event.cancelledAt) {
        throw new TRPCError({ code: 'CONFLICT', message: 'Evento annullato: è di sola lettura. Un admin deve ripristinarlo prima di modificarlo.' });
      }
      await assertUnlocked('SEASON_CALENDAR', event.calendarId, ctx.session.user.id, ctx.prisma);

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

      // Conditional on the dates the client read and based this write on.
      // Confirmed: nothing left to check (#199).
      const saverSees = input.confirmHidesFromCaller ? undefined : await callerEventVisibility(ctx);
      const result = await updateMilestone(input.id, input.data, ctx, datesFromExpected(input.expected), saverSees);

      // Sorted, so a list sent in another order is no change.
      const oldFunctionIds = event.visibilities.map(v => v.functionId).sort();
      const newFunctionIds = input.data.visibilityFunctionIds ? [...input.data.visibilityFunctionIds].sort() : oldFunctionIds;
      const before: Record<MilestoneUpdateField, unknown> = { ...event, visibilityFunctionIds: oldFunctionIds };
      const after: Record<MilestoneUpdateField, unknown> = { ...result, visibilityFunctionIds: newFunctionIds };
      // A Date compares as its ISO string.
      const changed = (field: MilestoneUpdateField) => JSON.stringify(before[field]) !== JSON.stringify(after[field]);
      const dateChanged = changed('startAt') || changed('endAt');
      // `Object.keys` widens the keys to string; they are those of UPDATE_AUDIT_LABELS.
      const changedFields = (Object.keys(UPDATE_AUDIT_LABELS) as MilestoneUpdateField[])
        .filter(field => changed(field))
        .flatMap(field => UPDATE_AUDIT_LABELS[field] ?? []);

      sseStore.pushToAll({ type: 'calendar-updated', seasonId: event.calendar.seasonId });
      notifyCalendarChange(ctx.prisma, {
        eventId: input.id,
        actorId: ctx.session.user.id,
        titleSuffix: 'ha modificato un evento',
        message: `"${result.title}"`,
        calendarId: event.calendarId,
        eventKey: 'CALENDAR_UPDATE',
      }).catch(err => ctx.logger.error(err, 'calendar notification failed on update'));
      void requestGoogleSync(ctx.prisma, ctx.logger, event.calendarId, [input.id]);
      await logAudit(ctx, {
        action: 'CALENDAR_EVENT_UPDATE', targetType: 'CalendarEvent', targetId: input.id, result: 'SUCCESS',
        // Conditional values, not conditional keys — a spread hides the key names from
        // `AuditMetadata`. `undefined` is dropped by the sanitizer, so the row is unchanged.
        metadata: {
          title: result.title, calendarId: event.calendarId,
          oldStartAt: dateChanged ? event.startAt.toISOString() : undefined,
          newStartAt: dateChanged ? result.startAt.toISOString() : undefined,
          oldEndAt: dateChanged ? event.endAt?.toISOString() ?? null : undefined,
          newEndAt: dateChanged ? result.endAt?.toISOString() ?? null : undefined,
          allDay: dateChanged ? result.allDay : undefined,
          // The kind the old dates had: without it the digest would have to infer it from the
          // label in `changedFields`, which is display text.
          oldAllDay: changed('allDay') ? event.allDay : undefined,
          changedFields: changedFields.length > 0 ? changedFields : undefined,
          oldTitle: changed('title') ? event.title : undefined,
          oldPhaseId: changed('phaseId') ? event.phaseId : undefined,
          newPhaseId: changed('phaseId') ? result.phaseId : undefined,
          oldCalendarDaysRelevance: changed('calendarDaysRelevance') ? event.calendarDaysRelevance : undefined,
          newCalendarDaysRelevance: changed('calendarDaysRelevance') ? result.calendarDaysRelevance : undefined,
          oldVisibilityFunctionIds: changed('visibilityFunctionIds') ? oldFunctionIds : undefined,
          newVisibilityFunctionIds: changed('visibilityFunctionIds') ? newFunctionIds : undefined,
          // Only a save that sent functions can have been asked about (#199).
          confirmedHidesFromCaller: input.confirmHidesFromCaller && input.data.visibilityFunctionIds ? true : undefined,
        },
      });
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
      await assertUnlocked('SEASON_CALENDAR', event.calendarId, ctx.session.user.id, ctx.prisma);

      const result = await rescheduleMilestone(input.id, input.startAt, input.endAt, ctx.prisma, input.allDay, datesFromExpected(input.expected));

      sseStore.pushToAll({ type: 'calendar-updated', seasonId: event.calendar.seasonId });
      notifyCalendarChange(ctx.prisma, {
        eventId: input.id,
        actorId: ctx.session.user.id,
        titleSuffix: 'ha spostato un evento',
        message: `"${result.title}" — ${input.reason}`,
        calendarId: event.calendarId,
        eventKey: 'CALENDAR_RESCHEDULE',
      }).catch(err => ctx.logger.error(err, 'calendar notification failed on reschedule'));
      void requestGoogleSync(ctx.prisma, ctx.logger, event.calendarId, [input.id]);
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
      await assertUnlocked('SEASON_CALENDAR', event.calendarId, ctx.session.user.id, ctx.prisma);

      // Snapshot visibility before delete so digest and notification can use it afterward
      const visibleUserIds = await resolveEventAudienceOne(input.id, ctx.prisma);
      const { deletedIds, googleCopies } = await deleteEvents(ctx, [input.id]);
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
      notifyCalendarChange(ctx.prisma, {
        preloadedUserIds: visibleUserIds,
        actorId: ctx.session.user.id,
        titleSuffix: 'ha rimosso un evento',
        message: `"${event.title}"`,
        calendarId: event.calendarId,
        eventKey: 'CALENDAR_DELETE',
      }).catch(err => ctx.logger.error(err, 'calendar notification failed on delete'));
      // Last and not awaited: the delete is committed, a Google failure must not turn it into an error.
      deleteGoogleCopies(googleCopies, ctx.prisma, ctx.logger)
        .catch(err => ctx.logger.error({ err }, 'Google Calendar cleanup failed on delete'));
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
      await Promise.all(calendarIds.map(id => assertUnlocked('SEASON_CALENDAR', id, ctx.session.user.id, ctx.prisma)));

      // Snapshot visibility for each event before deletion (for digest + notifications)
      const visibilityMap = await resolveEventAudience(events.map(e => e.id), ctx.prisma);
      const { deletedIds, googleCopies } = await deleteEvents(ctx, events.map(e => e.id));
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
      notifyCalendarChange(ctx.prisma, {
        preloadedUserIds: [...new Set(deleted.flatMap(e => visibilityMap.get(e.id) ?? []))],
        actorId: ctx.session.user.id,
        titleSuffix: ids.length === 1 ? 'ha rimosso un evento' : `ha rimosso ${ids.length} eventi`,
        message: `dal calendario`,
        calendarId: deletedCalendarIds.length === 1 ? deletedCalendarIds[0] : undefined,
        eventKey: 'CALENDAR_BULK_DELETE',
      }).catch(err => ctx.logger.error(err, 'calendar notification failed on bulk delete'));
      // Last and not awaited: the delete is committed, a Google failure must not turn it into an error.
      deleteGoogleCopies(googleCopies, ctx.prisma, ctx.logger)
        .catch(err => ctx.logger.error({ err }, 'Google Calendar cleanup failed on bulk delete'));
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
      await assertUnlocked('SEASON_CALENDAR', event.calendarId, ctx.session.user.id, ctx.prisma);

      const result = await ctx.prisma.$transaction(async tx => {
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
      void requestGoogleSync(ctx.prisma, ctx.logger, event.calendarId, [input.id]);

      notifyCalendarChange(ctx.prisma, {
        eventId: input.id,
        actorId: ctx.session.user.id,
        titleSuffix: 'ha annullato un evento',
        message: `"${event.title}" annullato: ${input.reason}`,
        calendarId: event.calendarId,
        eventKey: 'CALENDAR_CANCEL',
      }).catch(err => ctx.logger.error(err, 'calendar notification failed on cancel'));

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
      await assertUnlocked('SEASON_CALENDAR', event.calendarId, ctx.session.user.id, ctx.prisma);

      const result = await ctx.prisma.$transaction(async tx => {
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
      void requestGoogleSync(ctx.prisma, ctx.logger, event.calendarId, [input.id]);
      notifyCalendarChange(ctx.prisma, {
        eventId: input.id,
        actorId: ctx.session.user.id,
        titleSuffix: 'ha ripristinato un evento annullato',
        message: `"${result.title}"`,
        calendarId: event.calendarId,
        eventKey: 'CALENDAR_UNCANCEL',
      }).catch(err => ctx.logger.error(err, 'calendar notification failed on uncancel'));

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
        await deleteNote(input.eventId, ctx.session.user.id, ctx.prisma);
        return null;
      }
      // The event was deleted after the lookup above: the lookup's answer, not a 500.
      return refuseOnForeignKey(
        FOREIGN_KEYS.eventNoteEvent,
        () => new TRPCError({ code: 'NOT_FOUND', message: 'Evento non trovato' }),
        () => upsertNote(input.eventId, ctx.session.user.id, input.body, ctx.prisma)
      );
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

      await deleteNote(input.eventId, ctx.session.user.id, ctx.prisma);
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

      const result = await applyTemplate(input.planningGroupId, input.templateId, input.anchorDate, input.force, ctx);
      await logAudit(ctx, { action: 'PLANNING_GROUP_APPLY_TEMPLATE', targetType: 'PlanningGroup', targetId: input.planningGroupId, result: 'SUCCESS', metadata: { templateId: input.templateId, count: result.length } });
      sseStore.pushToAll({ type: 'calendar-updated', seasonId: group.calendar.seasonId });
      void requestGoogleSync(ctx.prisma, ctx.logger, group.calendarId, result.map(e => e.id));
      notifyCalendarChange(ctx.prisma, {
        eventIds: result.map(e => e.id),
        actorId: ctx.session.user.id,
        titleSuffix: 'ha applicato un template',
        message: `${result.length} eventi aggiunti al calendario`,
        calendarId: group.calendarId,
        eventKey: 'CALENDAR_APPLY_TEMPLATE',
      }).catch(err => ctx.logger.error(err, 'calendar notification failed on apply template'));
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

      const result = await cloneFromBrandSeason(input, ctx);
      await logAudit(ctx, { action: 'SEASON_CALENDAR_CLONE', targetType: 'SeasonCalendar', targetId: result.calendarId, result: 'SUCCESS', metadata: { sourceBrandId: input.sourceBrandId, sourceSeasonId: input.sourceSeasonId, sourcePlanningGroupIds: input.sourcePlanningGroupIds } });
      sseStore.pushToAll({ type: 'calendar-updated', seasonId: input.targetSeasonId });
      void requestGoogleSync(ctx.prisma, ctx.logger, result.calendarId, result.createdEventIds);
      notifyCalendarChange(ctx.prisma, {
        eventIds: result.createdEventIds,
        actorId: ctx.session.user.id,
        titleSuffix: 'ha clonato il calendario',
        message: `${result.milestonesCreated} eventi copiati`,
        calendarId: result.calendarId,
        eventKey: 'CALENDAR_CLONE',
      }).catch(err => ctx.logger.error(err, 'calendar notification failed on clone'));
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
   * Lists the candidate pool for `grantUserVisibility`'s picker: active users with access to the
   * event's brand (admins included), each flagged with whether they already have an explicit
   * grant. Deliberately not "every user" — the picker must never offer a name that
   * `grantUserVisibility` would then reject. Someone already in the event's audience
   * (`resolveEventAudience`: through a team holding one of its functions and its brand) is left out
   * unless explicitly granted, so the grant stays revocable; an admin outside it stays, since a
   * grant is what brings them the event's notifications. An event with no visibility row at all
   * reaches the whole brand and takes no person: nobody is offered (ADR-041).
   *
   * @auth season_calendar:read
   * @input { eventId }
   * @output Array of { id, username, firstName, lastName, alreadyGranted }
   */
  listGrantCandidates: protectedProcedure
    .use(requirePermission('season_calendar:read'))
    .input(z.object({ eventId: z.uuid() }))
    .query(async ({ input, ctx }) => {
      const event = await resolveEventBrandAccess(ctx, input.eventId, {
        userVisibilities: { select: { userId: true } },
        visibilities: { select: { functionId: true }, take: 1 },
      });

      // An event with no visibility row at all takes no person (`grantUserVisibility`).
      const takesNewPeople = event.visibilities.length > 0 || event.userVisibilities.length > 0;
      const [candidates, audience] = await Promise.all([
        listUsersWithBrandAccess(event.calendar.brandId, ctx.prisma),
        takesNewPeople ? resolveEventAudienceOne(input.eventId, ctx.prisma) : [],
      ]);
      const grantedIds = new Set(event.userVisibilities.map(v => v.userId));
      const seesAlready = new Set(audience);
      return candidates
        .filter(u => grantedIds.has(u.id) || (takesNewPeople && !seesAlready.has(u.id)))
        .map(u => ({ ...u, alreadyGranted: grantedIds.has(u.id) }));
    }),

  /**
   * Grants one or more users explicit visibility on a calendar event — the escape hatch for
   * sharing an event with someone outside the functions it's already visible to, without
   * widening those functions or moving the person into a different team.
   *
   * Brand is still a hard boundary: every recipient must already have access to the event's
   * brand via team membership (or be an admin), otherwise the notification this sends
   * ("Hai accesso all'evento X") would be false — the recipient couldn't actually find the
   * event in `listMilestones`. Validated as a check-then-act inside the same transaction as
   * the grant itself.
   *
   * An event with no visibility row at all reaches the whole brand: it takes no person
   * (PRECONDITION_FAILED) until it has a function, since a first per-person row would narrow it
   * (ADR-041).
   *
   * Sends an in-app notification to each newly visible user.
   *
   * @auth season_calendar:update
   * @input CalendarEventUserVisibilityInputSchema
   * @output { ok: true }
   */
  grantUserVisibility: protectedProcedure
    .use(requirePermission('season_calendar:update'))
    .use(withRateLimit('companyStructureMutations'))
    .input(CalendarEventUserVisibilityInputSchema)
    .mutation(async ({ input, ctx }) => {
      const event = await resolveEventBrandAccess(ctx, input.eventId);

      const created = await ctx.prisma.$transaction(async tx => {
        // With no visibility row at all the event reaches the whole brand; a first per-person row
        // would narrow it to that person.
        if (
          !(await hasFunctionVisibility(tx, input.eventId))
          && (await tx.calendarEventUserVisibility.count({ where: { eventId: input.eventId } })) === 0
        ) {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: "L'evento non ha funzioni ed è già visibile a tutto il brand: assegnagli una funzione prima di condividerlo con singole persone",
          });
        }
        const accessMap = await resolveBrandAccess(input.userIds, tx);
        const rejectedIds = input.userIds.filter(uid => {
          const access = accessMap.get(uid);
          return access === undefined || (access !== null && !access.has(event.calendar.brandId));
        });
        if (rejectedIds.length > 0) {
          const rejectedUsers = await tx.user.findMany({
            where: { id: { in: rejectedIds } },
            select: PERSON_REFERENCE_SELECT,
          });
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `Utenti senza accesso al brand dell'evento: ${rejectedUsers.map(u => u.username).join(', ')}`,
          });
        }

        // Only the shares really created are recorded (#222): an existing one is skipped by the insert.
        // Sorted, so two overlapping grants take the rows' locks in the same order.
        const rows = await tx.calendarEventUserVisibility.createManyAndReturn({
          data: [...new Set(input.userIds)].sort().map(userId => ({
            eventId: input.eventId,
            userId,
            grantedBy: ctx.session.user.id,
          })),
          skipDuplicates: true,
          select: { userId: true },
        });
        for (const { userId } of rows) {
          await logAudit(ctx, {
            action: 'CALENDAR_EVENT_USER_VISIBILITY_GRANTED',
            targetType: 'CalendarEventUserVisibility',
            targetId: `${input.eventId}:${userId}`,
            result: 'SUCCESS',
            metadata: { eventId: input.eventId, userId },
          }, { tx });
        }
        return rows;
      }, { timeout: 15000 });

      await Promise.all(
        created.map(({ userId }) =>
          createNotification(ctx.prisma, {
            userId,
            category: 'USER_ACTION',
            title: 'Accesso evento concesso',
            message: `Hai accesso all'evento "${event.title}"`,
            link: calendarLink({ eventId: input.eventId }),
            data: { eventId: input.eventId },
          })
        )
      );

      return { ok: true };
    }),

  /**
   * Revokes explicit visibility on a calendar event for one or more users.
   *
   * Notifies each removed user who no longer reads the event; one still reading it through a team
   * holding one of its functions, or an admin, is not told.
   *
   * @auth season_calendar:update
   * @input CalendarEventUserVisibilityRevokeInputSchema — { eventId, userIds, confirmHidesFromCaller? }
   * @output { ok: true }
   * @throws PRECONDITION_REQUIRED when the caller revokes their own grant and could then no longer
   *   see the event, unless `confirmHidesFromCaller` (#199)
   */
  revokeUserVisibility: protectedProcedure
    .use(requirePermission('season_calendar:update'))
    .use(withRateLimit('companyStructureMutations'))
    .input(CalendarEventUserVisibilityRevokeInputSchema)
    .mutation(async ({ input, ctx }) => {
      const event = await resolveEventBrandAccess(ctx, input.eventId);

      // Only revoking one's own grant can take the event away from the caller; confirmed, nothing to check.
      const saverSees = input.userIds.includes(ctx.session.user.id) && !input.confirmHidesFromCaller
        ? await callerEventVisibility(ctx)
        : undefined;
      const removed = await ctx.prisma.$transaction(async tx => {
        // With no function, the event's per-person rows keep it from the whole brand: not the last one.
        let personOnly = !(await hasFunctionVisibility(tx, input.eventId));
        if (personOnly) {
          // Row lock (CLAUDE.md "Raw SQL" exception, `FOR NO KEY UPDATE`): two revokes of the last two
          // rows would each still see the other's and both commit, leaving none. Re-read under it: a
          // save may have given the event a function meanwhile.
          await tx.$executeRaw`SELECT 1 FROM calendar_events WHERE id = ${input.eventId} FOR NO KEY UPDATE`;
          personOnly = !(await hasFunctionVisibility(tx, input.eventId));
        }
        // Only the shares really removed are recorded (#222): one delete per person, whose count is
        // exact also against a concurrent revoke; sorted, so two revokes lock rows in the same order.
        const removedIds: string[] = [];
        for (const userId of [...new Set(input.userIds)].sort()) {
          const { count } = await tx.calendarEventUserVisibility.deleteMany({ where: { eventId: input.eventId, userId } });
          if (count === 0) continue;
          removedIds.push(userId);
          await logAudit(ctx, {
            action: 'CALENDAR_EVENT_USER_VISIBILITY_REVOKED',
            targetType: 'CalendarEventUserVisibility',
            targetId: `${input.eventId}:${userId}`,
            result: 'SUCCESS',
            // The confirmation is about the caller's own grant, not the others revoked with it.
            metadata: { eventId: input.eventId, userId, confirmedHidesFromCaller: input.confirmHidesFromCaller && userId === ctx.session.user.id ? true : undefined },
          }, { tx });
        }
        if (personOnly && (await tx.calendarEventUserVisibility.count({ where: { eventId: input.eventId } })) === 0) {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: "L'evento non ha funzioni: togliendo l'ultima condivisione diventerebbe visibile a tutto il brand. Assegnagli prima una funzione",
          });
        }
        if (saverSees) await refuseIfHiddenFromSaver(tx, input.eventId, saverSees);
        return removedIds;
      }, { timeout: 15000 });

      // Only who read it through the share and no longer does: brand access (admins read every
      // event, `null`), and not through a team holding one of its functions.
      if (removed.length > 0) {
        const [audience, access] = await Promise.all([
          resolveEventAudienceOne(input.eventId, ctx.prisma),
          resolveBrandAccess(removed, ctx.prisma),
        ]);
        const stillReads = new Set(audience);
        const lostAccess = removed.filter(userId => {
          const brands = access.get(userId);
          return brands !== null && hasBrandAccess(brands, event.calendar.brandId) && !stillReads.has(userId);
        });
        await Promise.all(
          lostAccess.map(userId =>
            createNotification(ctx.prisma, {
              userId,
              category: 'USER_ACTION',
              title: 'Accesso evento revocato',
              message: `Hai perso accesso all'evento "${event.title}"`,
              data: { eventId: input.eventId },
            })
          )
        );
      }

      return { ok: true };
    }),
});
