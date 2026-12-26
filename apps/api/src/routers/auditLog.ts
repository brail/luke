/**
 * tRPC router for browsing the audit trail: generic "last change" lookup for a
 * single entity (widget on collection layout row, planning group, calendar event,
 * pricing parameter set) and the full admin browse/export page.
 */

import { TRPCError } from '@trpc/server';

import {
  AuditLogFiltersSchema,
  AuditLogGetLastChangeInputSchema,
  AuditLogListInputSchema,
  type AuditLogGetLastChangeInput,
  type AuditLogLastChangeTargetType,
  type Permission,
} from '@luke/core';

import { APPROVED_USER_WHERE } from '../lib/approvedUsers';
import { auditActorName, auditSubjectOf, buildAuditLogWhere, maskAuditAddresses, resolveAuditSubjects } from '../lib/auditLog';
import { can, requirePermission } from '../lib/permissions';
import { PERSON_REFERENCE_ORDER, PERSON_REFERENCE_SELECT } from '../lib/personReference';
import { router, protectedProcedure } from '../lib/trpc';
import { getUserTimeZone } from '../lib/userTimeZone';
import {
  resolveEventBrandAccess,
  resolveParameterSetBrandAccess,
  resolvePlanningGroupBrandAccess,
  resolveRowBrandAccess,
  type BrandScopeCtx,
} from '../services/brandScope.service';
import { signAuditLogExportToken } from '../utils/downloadToken';

/**
 * Permission required to read the "last change" of each supported entity —
 * mirrors the read permission of the entity itself, so the widget never exposes
 * more than the user already sees when opening the entity.
 */
const LAST_CHANGE_TARGET_PERMISSIONS: Record<AuditLogLastChangeTargetType, Permission> = {
  CollectionLayoutRow: 'collection_layout:read',
  PlanningGroup: 'season_calendar:read',
  CalendarEvent: 'season_calendar:read',
  PricingParameterSet: 'pricing:read',
};

/**
 * Throws FORBIDDEN or NOT_FOUND unless the caller may open the entity: the permission above says
 * what they may read, this says which one, by brand and, for an event, by visibility.
 */
const LAST_CHANGE_TARGET_ACCESS: Record<AuditLogLastChangeTargetType, (ctx: BrandScopeCtx, targetId: string) => Promise<unknown>> = {
  CollectionLayoutRow: resolveRowBrandAccess,
  PlanningGroup: resolvePlanningGroupBrandAccess,
  CalendarEvent: resolveEventBrandAccess,
  PricingParameterSet: resolveParameterSetBrandAccess,
};

/**
 * Explicit output shape for `list` — without it, the client-side tRPC type is inferred through
 * Prisma's `findMany`/`include` generics and TypeScript hits "Type instantiation is excessively
 * deep" in consumers (the audit log page). A concrete interface keeps the wire type shallow.
 */
export interface AuditLogEntryDTO {
  id: string;
  action: string;
  targetType: string;
  targetId: string | null;
  result: string;
  /** `unknown`, not Prisma's `JsonValue` — this DTO crosses the wire to apps/web, which has no business depending on a Prisma-shaped recursive type (and doing so previously caused "Type instantiation is excessively deep" in the audit log page). */
  metadata: unknown;
  ip: string | null;
  createdAt: Date;
  actorId: string | null;
  actorName: string | null;
  actorEmail: string | null;
  /**
   * Who the event is *about* when there is no authenticated actor — pre-session flows
   * (login, email verification, password reset) record `actorId: null` but always point
   * `targetId` at the user. Null when the entry has a real actor, or when it is a genuine
   * system/script event with no user behind it.
   */
  subjectName: string | null;
  subjectEmail: string | null;
}

export interface AuditLogListOutput {
  items: AuditLogEntryDTO[];
  total: number;
  page: number;
  limit: number;
}

export const auditLogRouter = router({
  /**
   * Latest audit event (any action, not just UPDATE) for a single entity —
   * feeds the "last change" widget on detail views.
   *
   * @auth {read permission of the target entity, see LAST_CHANGE_TARGET_PERMISSIONS}
   * @input {AuditLogGetLastChangeInputSchema} — targetType and targetId of the entity to look up.
   * @output {{ action: string, createdAt: Date, actorName: string | null } | null} — most recent
   *   successful audit event for the target; null if none exists, and equally if the target is
   *   missing or out of the caller's scope, so the answer does not tell these apart.
   */
  getLastChange: protectedProcedure
    .input(AuditLogGetLastChangeInputSchema)
    .use(requirePermission<AuditLogGetLastChangeInput>(input => LAST_CHANGE_TARGET_PERMISSIONS[input.targetType]))
    .query(async ({ ctx, input }) => {
      try {
        await LAST_CHANGE_TARGET_ACCESS[input.targetType](ctx, input.targetId);
      } catch (err) {
        if (err instanceof TRPCError && (err.code === 'FORBIDDEN' || err.code === 'NOT_FOUND')) return null;
        throw err;
      }

      const entry = await ctx.prisma.auditLog.findFirst({
        where: { targetType: input.targetType, targetId: input.targetId, result: 'SUCCESS' },
        orderBy: { createdAt: 'desc' },
        select: {
          action: true,
          createdAt: true,
          actor: { select: PERSON_REFERENCE_SELECT },
        },
      });
      if (!entry) return null;

      return {
        action: entry.action,
        createdAt: entry.createdAt,
        actorName: auditActorName(entry.actor),
      };
    }),

  /**
   * The actors the audit log's filter offers (#252), a record-based list (CLAUDE.md, soft delete
   * pattern): every approved user (`APPROVED_USER_WHERE`) and every user who acted in the log,
   * retired ones too. Person references; `isActive` marks the retired ones only for a caller who also
   * holds `users:read` (account status, as the addresses of `list`), `null` otherwise. A deleted user
   * is gone (their rows keep a null actor).
   *
   * @auth {audit:read_all}
   * @output {{ id, username, firstName, lastName, isActive: boolean | null }[]} — by last name, first name, id.
   */
  actorOptions: protectedProcedure
    .use(requirePermission('audit:read_all'))
    .query(async ({ ctx }) => {
      // Past actors outside the approved users first, then one sorted read: inside an OR with the
      // approved filter, the `some` would read every audit row's actor on each call.
      const pastActors = await ctx.prisma.user.findMany({
        where: { NOT: APPROVED_USER_WHERE, auditLogs: { some: {} } },
        select: { id: true },
      });
      const actors = await ctx.prisma.user.findMany({
        where: { OR: [APPROVED_USER_WHERE, { id: { in: pastActors.map(a => a.id) } }] },
        select: { ...PERSON_REFERENCE_SELECT, isActive: true },
        orderBy: PERSON_REFERENCE_ORDER,
      });
      const withStatus = can(ctx, 'users:read');
      return actors.map(a => ({ ...a, isActive: withStatus ? a.isActive : null }));
    }),

  /**
   * Paginated list of the full audit trail, filterable by actor/action/entity/result/date.
   *
   * @auth {audit:read_all}
   * @input {AuditLogListInputSchema} — filters (actor, action, targetType, result, date range)
   *   plus page/limit.
   * @output {AuditLogListOutput} — paginated audit log entries with resolved actor name/email. The
   *   addresses (actor, subject, and those recorded in `metadata`) only for a caller who also holds
   *   `users:read`; otherwise `null` and masked (ADR-050 (superseded by ADR-060)).
   */
  list: protectedProcedure
    .use(requirePermission('audit:read_all'))
    .input(AuditLogListInputSchema)
    .query(async ({ ctx, input }): Promise<AuditLogListOutput> => {
      const where = buildAuditLogWhere(input, await getUserTimeZone(ctx.prisma, ctx.session.user.id, ctx.logger));

      const [items, total] = await Promise.all([
        ctx.prisma.auditLog.findMany({
          where,
          // `id` breaks ties: rows of one millisecond keep one order across the offset pages.
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: (input.page - 1) * input.limit,
          take: input.limit,
          include: { actor: { select: { firstName: true, lastName: true, username: true, email: true } } },
        }),
        ctx.prisma.auditLog.count({ where }),
      ]);

      // Attributes the actor-less rows (login/verify/reset) in one extra batched query
      // instead of leaving the whole pre-auth trail rendered as an anonymous "Sistema".
      const subjects = await resolveAuditSubjects(ctx.prisma, items);
      // Another user's address needs `users:read` beside the audit (ADR-050 (superseded by ADR-060)); the caller's own too.
      const withAddresses = can(ctx, 'users:read');

      return {
        items: items.map(entry => {
          // Masked before the subject is read from it: a username typed as an address stays masked there too.
          const metadata = withAddresses ? entry.metadata : maskAuditAddresses(entry.metadata);
          const subject = auditSubjectOf({ ...entry, metadata }, subjects);
          return {
            id: entry.id,
            action: entry.action,
            targetType: entry.targetType,
            targetId: entry.targetId,
            result: entry.result,
            metadata,
            ip: entry.ip,
            createdAt: entry.createdAt,
            actorId: entry.actorId,
            actorName: auditActorName(entry.actor),
            actorEmail: withAddresses ? (entry.actor?.email ?? null) : null,
            subjectName: subject.name,
            subjectEmail: withAddresses ? subject.email : null,
          };
        }),
        total,
        page: input.page,
        limit: input.limit,
      };
    }),

  /**
   * Signs a short-lived (5-minute) token to download the export of the audit trail,
   * filtered the same way as `list` — the raw `/download/audit-log` route verifies
   * it and streams the export as CSV or XLSX.
   *
   * @auth {audit:read_all}
   * @input {AuditLogFiltersSchema} — same filters accepted by `list`.
   * @output {{ token: string }} — signed short-lived download token for the export route.
   */
  getExportLink: protectedProcedure
    .use(requirePermission('audit:read_all'))
    .input(AuditLogFiltersSchema)
    .mutation(async ({ ctx, input }) => {
      // The zone is fixed when the link is made: the export reads the days as the page does.
      const timeZone = await getUserTimeZone(ctx.prisma, ctx.session.user.id, ctx.logger);
      // The requester, whom the download reads again: a permission lost meanwhile counts (ADR-050 (superseded by ADR-060)).
      const token = signAuditLogExportToken({
        filters: input,
        timeZone,
        userId: ctx.session.user.id,
        tokenVersion: ctx.session.user.tokenVersion,
      });
      return { token };
    }),
});
