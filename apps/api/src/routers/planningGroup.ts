/**
 * tRPC router for PlanningGroup CRUD (create/list/rename/delete).
 *
 * A PlanningGroup scopes both CalendarEvents and CollectionLayoutRows within a SeasonCalendar — an
 * event applies to exactly the rows sharing its planningGroupId. Every calendar has one default
 * group (auto-created, never renamed/deleted); this router manages the rest.
 *
 * Freeze/unfreeze and template application on a group live in `seasonCalendar.ts` (they mutate
 * CalendarEvents, not the group's own identity).
 */

import { z } from 'zod';

import { PlanningGroupInputSchema } from '@luke/core';

import { logAudit } from '../lib/auditLog.js';
import { runInBackground } from '../lib/backgroundWork.js';
import { requirePermission } from '../lib/permissions.js';
import { withRateLimit } from '../lib/ratelimit.js';
import { router, protectedProcedure } from '../lib/trpc.js';
import {
  assertBrandAccess,
  resolveCalendarBrandAccess,
  resolvePlanningGroupBrandAccess,
} from '../services/brandScope.service.js';
import { calendarGuard } from '../services/editLock.service.js';
import { requestGoogleSync } from '../services/googleCalendarSync.service.js';
import {
  findSeasonCalendar,
  createPlanningGroup,
  listPlanningGroups,
  renamePlanningGroup,
  deletePlanningGroup,
} from '../services/seasonCalendar.service.js';

export const planningGroupRouter = router({
  /**
   * Lists the planning groups of a brand+season's calendar; none when the calendar does not exist yet.
   *
   * @auth season_calendar:read
   * @input { brandId, seasonId }
   * @output Array of PlanningGroup records (default first, then alphabetical), with row/event counts
   */
  list: protectedProcedure
    .use(requirePermission('season_calendar:read'))
    .input(z.object({ brandId: z.uuid(), seasonId: z.uuid() }))
    .query(async ({ input, ctx }) => {
      await assertBrandAccess(ctx, input.brandId);
      const calendar = await findSeasonCalendar(input.brandId, input.seasonId, ctx.prisma);
      return calendar ? listPlanningGroups(calendar.id, ctx.prisma) : [];
    }),

  /**
   * Creates a new (non-default) planning group within a calendar.
   *
   * @auth season_calendar:update
   * @input { calendarId, name }
   * @output The created PlanningGroup
   */
  create: protectedProcedure
    .use(requirePermission('season_calendar:update'))
    .use(withRateLimit('configMutations'))
    .input(z.object({ calendarId: z.uuid() }).and(PlanningGroupInputSchema))
    .mutation(async ({ input, ctx }) => {
      await resolveCalendarBrandAccess(ctx, input.calendarId);

      const result = await createPlanningGroup(input.calendarId, input.name, ctx.prisma, calendarGuard([input.calendarId], ctx.session.user.id));
      await logAudit(ctx, { action: 'PLANNING_GROUP_CREATE', targetType: 'PlanningGroup', targetId: result.id, result: 'SUCCESS', metadata: { name: result.name } });
      return result;
    }),

  /**
   * Renames a planning group. The default group cannot be renamed.
   *
   * @auth season_calendar:update
   * @input { id, name }
   * @output The updated PlanningGroup
   */
  rename: protectedProcedure
    .use(requirePermission('season_calendar:update'))
    .use(withRateLimit('configMutations'))
    .input(z.object({ id: z.uuid() }).and(PlanningGroupInputSchema))
    .mutation(async ({ input, ctx }) => {
      const group = await resolvePlanningGroupBrandAccess(ctx, input.id);

      const result = await renamePlanningGroup(input.id, input.name, ctx.prisma, calendarGuard([group.calendarId], ctx.session.user.id));
      await logAudit(ctx, { action: 'PLANNING_GROUP_RENAME', targetType: 'PlanningGroup', targetId: input.id, result: 'SUCCESS', metadata: { name: input.name } });
      // The group's name prefixes its events' titles on Google.
      runInBackground('google-sync', () => requestGoogleSync(ctx.prisma, ctx.logger, group.calendarId, 'all'));
      return result;
    }),

  /**
   * Deletes a planning group. The default group, or a group still owning events/rows, cannot be
   * deleted — reassign them to another group first.
   *
   * @auth season_calendar:update
   * @input { id }
   * @output { success: true }
   */
  delete: protectedProcedure
    .use(requirePermission('season_calendar:update'))
    .use(withRateLimit('configMutations'))
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ input, ctx }) => {
      const group = await resolvePlanningGroupBrandAccess(ctx, input.id);

      await deletePlanningGroup(input.id, ctx.prisma, calendarGuard([group.calendarId], ctx.session.user.id));
      await logAudit(ctx, { action: 'PLANNING_GROUP_DELETE', targetType: 'PlanningGroup', targetId: input.id, result: 'SUCCESS', metadata: { calendarId: group.calendarId, brandId: group.calendar.brandId, seasonId: group.calendar.seasonId } });
      return { success: true };
    }),
});
