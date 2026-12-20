import { randomUUID } from 'crypto';

import { z } from 'zod';

import { CALENDAR_EVENT_KEYS, CATEGORY_LEVEL_EVENT_KEY, ListCursorSchema, notificationCategoryEnum } from '@luke/core';
import type { Prisma } from '@luke/db';

import { SessionEndedError } from '../lib/error';
import { keysetPage, type KeysetOrder } from '../lib/keysetCursor';
import { pingRecipients, preferencesOf, receives } from '../lib/notifications';
import { sseStore } from '../lib/sseStore';
import { selfProcedure, router } from '../lib/trpc';

const CATEGORIES = notificationCategoryEnum.options;

/** The notification list's sort: newest first, id as the tie-breaker within a millisecond. */
const NOTIFICATION_ORDER: KeysetOrder = [
  { field: 'createdAt', direction: 'desc', kind: 'date' },
  { field: 'id', direction: 'desc', kind: 'id' },
];

export const notificationsRouter = router({
  /**
   * Lists notifications for the current user, newest first, keyset paged (`keysetPage`).
   *
   * @auth {authenticated}
   * @input {{ limit?: number, cursor?: string, unreadOnly?: boolean, includeArchived?: boolean, category?: notificationCategoryEnum }}
   * @output {{ items: Notification[], nextCursor: string | null, hasMore: boolean }}
   */
  list: selfProcedure
    .input(
      z.object({
        limit: z.number().int().min(1).max(50).default(20),
        cursor: ListCursorSchema.optional(),
        unreadOnly: z.boolean().optional(),
        includeArchived: z.boolean().optional(),
        category: notificationCategoryEnum.optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const { limit, cursor, unreadOnly, includeArchived, category } = input;
      const where: Prisma.NotificationWhereInput = {
        userId: ctx.session.user.id,
        ...(includeArchived ? {} : { isArchived: false }),
        ...(unreadOnly ? { isRead: false } : {}),
        ...(category ? { category } : {}),
      };

      return keysetPage(NOTIFICATION_ORDER, { cursor, limit }, where, q =>
        ctx.prisma.notification.findMany({
          ...q,
          select: {
            id: true,
            category: true,
            title: true,
            message: true,
            link: true,
            isRead: true,
            readAt: true,
            isArchived: true,
            createdAt: true,
          },
        }),
      );
    }),

  /**
   * Returns unread/read/total notification counts for the current user.
   *
   * @auth {authenticated}
   * @input {none}
   * @output {{ unread: number, read: number, total: number }}
   */
  counts: selfProcedure.query(async ({ ctx }) => {
    const userId = ctx.session.user.id;
    const [unread, read] = await Promise.all([
      ctx.prisma.notification.count({ where: { userId, isRead: false, isArchived: false } }),
      ctx.prisma.notification.count({ where: { userId, isRead: true, isArchived: false } }),
    ]);
    return { unread, read, total: unread + read };
  }),

  /**
   * Marks a single notification as read for the current user.
   *
   * @auth {authenticated}
   * @input {{ id: string }}
   * @output {{ ok: true }}
   */
  markAsRead: selfProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const { count } = await ctx.prisma.notification.updateMany({
        where: { id: input.id, userId: ctx.session.user.id },
        data: { isRead: true, readAt: new Date() },
      });
      // The user's other tabs stop polling while their stream is open (ADR-052): tell them.
      if (count > 0) pingRecipients([{ userId: ctx.session.user.id }]);
      return { ok: true };
    }),

  /**
   * Marks all unread notifications as read for the current user.
   *
   * @auth {authenticated}
   * @input {none}
   * @output {{ ok: true }}
   */
  markAllAsRead: selfProcedure.mutation(async ({ ctx }) => {
    const { count } = await ctx.prisma.notification.updateMany({
      where: { userId: ctx.session.user.id, isRead: false },
      data: { isRead: true, readAt: new Date() },
    });
    if (count > 0) pingRecipients([{ userId: ctx.session.user.id }]);
    return { ok: true };
  }),

  /**
   * Archives (soft-hides) all read notifications for the current user. Archived notifications
   * stay in the database and remain visible in the Notification Center with `includeArchived: true`.
   *
   * @auth {authenticated}
   * @input {none}
   * @output {{ ok: true }}
   */
  archiveRead: selfProcedure.mutation(async ({ ctx }) => {
    const { count } = await ctx.prisma.notification.updateMany({
      where: { userId: ctx.session.user.id, isRead: true, isArchived: false },
      data: { isArchived: true },
    });
    if (count > 0) pingRecipients([{ userId: ctx.session.user.id }]);
    return { ok: true };
  }),

  preferences: router({
    /**
     * Lists notification preferences for the current user across all categories (defaults to enabled).
     *
     * @auth {authenticated}
     * @input {none}
     * @output {Array<{ category: string, enabled: boolean }>}
     */
    list: selfProcedure.query(async ({ ctx }) => {
      const userId = ctx.session.user.id;

      const stored = await ctx.prisma.notificationPreference.findMany({
        where: { userId, eventKey: CATEGORY_LEVEL_EVENT_KEY },
        select: { category: true, enabled: true },
      });

      const storedMap = new Map(stored.map(p => [p.category, p.enabled]));

      // Returns all categories, default enabled if no row present
      return CATEGORIES.map(category => ({
        category,
        enabled: storedMap.get(category) ?? true,
      }));
    }),

    /**
     * Enables or disables notifications for a specific category for the current user.
     *
     * @auth {authenticated}
     * @input {{ category: notificationCategoryEnum, enabled: boolean }}
     * @output {{ ok: true }}
     */
    update: selfProcedure
      .input(z.object({ category: notificationCategoryEnum, enabled: z.boolean() }))
      .mutation(async ({ ctx, input }) => {
        await ctx.prisma.notificationPreference.upsert({
          where: { userId_category_eventKey: { userId: ctx.session.user.id, category: input.category, eventKey: CATEGORY_LEVEL_EVENT_KEY } },
          create: { userId: ctx.session.user.id, category: input.category, eventKey: CATEGORY_LEVEL_EVENT_KEY, enabled: input.enabled },
          update: { enabled: input.enabled },
        });
        return { ok: true };
      }),

    /**
     * Lists, for every CALENDAR event key, whether the current user receives it — the rule senders
     * apply (`receives`): the CALENDAR category is the master switch, and a key switched off mutes
     * that kind too. A switch therefore never shows on what is effectively off.
     *
     * @auth {authenticated}
     * @input {none}
     * @output {Array<{ eventKey: CalendarEventKey, enabled: boolean }>}
     */
    listCalendarEventOverrides: selfProcedure.query(async ({ ctx }) => {
      const userId = ctx.session.user.id;
      const prefs = await preferencesOf(ctx.prisma, [userId], 'CALENDAR', [...CALENDAR_EVENT_KEYS]);
      return CALENDAR_EVENT_KEYS.map(eventKey => ({ eventKey, enabled: receives(prefs, userId, eventKey) }));
    }),

    /**
     * Enables or disables notifications for a specific CALENDAR event key for the current user —
     * a finer override on top of the CALENDAR category-level toggle above.
     *
     * @auth {authenticated}
     * @input {{ eventKey: CalendarEventKey, enabled: boolean }}
     * @output {{ ok: true }}
     */
    updateCalendarEventOverride: selfProcedure
      .input(z.object({ eventKey: z.enum(CALENDAR_EVENT_KEYS), enabled: z.boolean() }))
      .mutation(async ({ ctx, input }) => {
        const userId = ctx.session.user.id;
        await ctx.prisma.notificationPreference.upsert({
          where: { userId_category_eventKey: { userId, category: 'CALENDAR', eventKey: input.eventKey } },
          create: { userId, category: 'CALENDAR', eventKey: input.eventKey, enabled: input.enabled },
          update: { enabled: input.enabled },
        });
        return { ok: true };
      }),
  }),

  /**
   * Issues a short-lived SSE ticket (UUID) that the client uses to open the SSE stream. The ticket
   * carries the caller's session, and the stream lives only as long as that session does.
   *
   * @auth {authenticated}
   * @input {none}
   * @output {{ ticket: string }}
   * @throws {TRPCError} UNAUTHORIZED for a session without `tokenVersion` or `authTime`, which a
   *   request's session always has (a hand-built one may not).
   */
  getSseTicket: selfProcedure.mutation(async ({ ctx }) => {
    const { id: userId, role, tokenVersion, authTime } = ctx.session.user;
    if (tokenVersion === undefined || authTime === undefined) {
      throw new SessionEndedError();
    }
    const ticket = randomUUID();
    sseStore.createTicket(ticket, { userId, role, tokenVersion, authTime });
    return { ticket };
  }),
});
