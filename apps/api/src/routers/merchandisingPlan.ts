/**
 * tRPC router for merchandising plan management.
 *
 * Exposes:
 *  - merchandisingPlan.get (the page's read) / getOrCreate (creates a missing plan)
 *  - merchandisingPlan.updateStatus
 *  - merchandisingPlan.listRows
 *  - merchandisingPlan.createRow / updateRow / deleteRow / reorderRows
 *  - merchandisingPlan.getSpecsheet / upsertSpecsheet
 *  - merchandisingPlan.upsertComponents
 *  - merchandisingPlan.deleteImage / setDefaultImage
 *  - merchandisingPlan.assignUser
 */

import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import {
  boundedArray,
  INPUT_LIST_MAX,
  MerchandisingPlanRowInputSchema,
  MerchandisingComponentInputSchema,
  MerchandisingSpecsheetInputSchema,
  MERCHANDISING_PLAN_STATUS,
  partialWithoutDefaults,
} from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { APPROVED_USER_WHERE } from '../lib/approvedUsers';
import { logAudit } from '../lib/auditLog';
import { FOREIGN_KEYS, refuseOnForeignKey } from '../lib/error';
import { withIdempotency } from '../lib/idempotencyTrpc';
import { createNotification } from '../lib/notifications';
import { requirePermission } from '../lib/permissions';
import { PERSON_REFERENCE_SELECT } from '../lib/personReference';
import { withRateLimit } from '../lib/ratelimit';
import { makeUrlResolver } from '../lib/storageUrl';
import { router, protectedProcedure } from '../lib/trpc';
import {
  assertBrandAccess,
  resolveMerchPlanBrandAccess,
  resolveMerchPlanRowBrandAccess,
  resolveMerchSpecsheetBrandAccess,
} from '../services/brandScope.service';
import { getUserAllowedIds } from '../services/context.service';
import { deletePlanRow, deleteSpecsheetImage, setDefaultSpecsheetImage } from '../services/specsheetImage.service';
import { deleteStoredFilesAfterCommit } from '../storage/storedFileCleanup';

const invalidParameterSet = () =>
  new TRPCError({ code: 'BAD_REQUEST', message: 'Set di parametri non valido per questo piano' });

/** A row's parameter set must be one of its plan's brand and season, or none. */
async function assertParameterSetOfPlan(
  prisma: PrismaClient,
  parameterSetId: string | null | undefined,
  plan: { brandId: string; seasonId: string },
): Promise<void> {
  if (!parameterSetId) return;
  const set = await prisma.pricingParameterSet.findFirst({
    where: { id: parameterSetId, brandId: plan.brandId, seasonId: plan.seasonId },
    select: { id: true },
  });
  if (!set) throw invalidParameterSet();
}

/**
 * Runs a row write whose parameter set `assertParameterSetOfPlan` has checked. A set never changes
 * brand or season and a row never changes plan, so the check can go stale only by the set's
 * deletion: a write naming a deleted set is refused by the foreign key, and that refusal gets the
 * check's answer, not a 500 (a deletion after the write is refused: the database will not delete a
 * set a row uses).
 * No transaction around the check and the write — under READ COMMITTED it would not hold the check;
 * the foreign key does.
 */
function writeCheckedRow<T>(write: () => Promise<T>): Promise<T> {
  return refuseOnForeignKey(FOREIGN_KEYS.merchRowParameterSet, invalidParameterSet, write);
}

const PLAN_SUMMARY_SELECT = {
  id: true, brandId: true, seasonId: true, status: true, createdAt: true, updatedAt: true,
} as const;

const planPairInput = z.object({
  brandId: z.uuid(),
  seasonId: z.uuid(),
});

export const merchandisingPlanRouter = router({
  /**
   * Returns the merchandising plan for a brand/season pair, or `null` if none exists yet. The page's
   * read: every role that sees the page holds `:read` (ADR-038 (superseded by ADR-049)).
   *
   * @auth merchandising_plan:read
   * @input { brandId, seasonId }
   * @output MerchandisingPlan summary (id, status, timestamps), or null
   */
  get: protectedProcedure
    .use(requirePermission('merchandising_plan:read'))
    .input(planPairInput)
    .query(async ({ input, ctx }) => {
      await assertBrandAccess(ctx, input.brandId);

      return ctx.prisma.merchandisingPlan.findUnique({
        where: { brandId_seasonId: { brandId: input.brandId, seasonId: input.seasonId } },
        select: PLAN_SUMMARY_SELECT,
      });
    }),

  /**
   * Returns the merchandising plan for a brand/season pair, creating one atomically if it does not
   * exist. A write, so a mutation: the page calls it only when `get` found no plan.
   *
   * @auth merchandising_plan:update
   * @input { brandId, seasonId }
   * @output MerchandisingPlan summary (id, status, timestamps)
   */
  getOrCreate: protectedProcedure
    .use(requirePermission('merchandising_plan:update'))
    .use(withRateLimit('configMutations'))
    .input(planPairInput)
    .mutation(async ({ input, ctx }) => {
      await assertBrandAccess(ctx, input.brandId);

      const plan = await ctx.prisma.merchandisingPlan.upsert({
        where: { brandId_seasonId: { brandId: input.brandId, seasonId: input.seasonId } },
        create: { brandId: input.brandId, seasonId: input.seasonId },
        update: {},
        select: PLAN_SUMMARY_SELECT,
      });
      await logAudit(ctx, {
        action: 'MERCHANDISING_PLAN_GET_OR_CREATE',
        targetType: 'MerchandisingPlan',
        targetId: plan.id,
        result: 'SUCCESS',
        metadata: { brandId: input.brandId, seasonId: input.seasonId },
      });
      return plan;
    }),

  /**
   * Updates the plan status (DRAFT ↔ CONFIRMED).
   *
   * @auth merchandising_plan:update
   * @input { planId, status }
   * @output Updated MerchandisingPlan
   */
  updateStatus: protectedProcedure
    .use(requirePermission('merchandising_plan:update'))
    .use(withRateLimit('configMutations'))
    .input(
      z.object({
        planId: z.uuid(),
        status: z.enum(MERCHANDISING_PLAN_STATUS),
      })
    )
    .mutation(async ({ input, ctx }) => {
      await resolveMerchPlanBrandAccess(ctx, input.planId);

      const result = await ctx.prisma.merchandisingPlan.update({
        where: { id: input.planId },
        data: { status: input.status },
      });
      await logAudit(ctx, {
        action: 'MERCHANDISING_PLAN_STATUS_UPDATE',
        targetType: 'MerchandisingPlan',
        targetId: input.planId,
        result: 'SUCCESS',
        metadata: { status: input.status },
      });
      return result;
    }),

  /**
   * Lists all rows for a plan, ordered by `order`, including specsheet summary and default image URL.
   *
   * @auth merchandising_plan:read
   * @input { planId }
   * @output Array of MerchandisingPlanRow with resolved image URLs
   */
  listRows: protectedProcedure
    .use(requirePermission('merchandising_plan:read'))
    .input(z.object({ planId: z.uuid() }))
    .query(async ({ input, ctx }) => {
      await resolveMerchPlanBrandAccess(ctx, input.planId);

      const rows = await ctx.prisma.merchandisingPlanRow.findMany({
        where: { planId: input.planId },
        orderBy: { order: 'asc' },
        include: {
          assignedUser: {
            select: PERSON_REFERENCE_SELECT,
          },
          pricingParameterSet: {
            select: { id: true, name: true },
          },
          specsheet: {
            select: {
              id: true,
              supplierName: true,
              _count: { select: { components: true } },
              images: {
                where: { isDefault: true },
                take: 1,
                select: { id: true, key: true },
              },
            },
          },
        },
      });
      const anyKey = rows.some(r => r.specsheet?.images?.[0]?.key);
      const resolve = anyKey ? await makeUrlResolver(ctx.prisma) : null;
      return rows.map(row => ({
        ...row,
        specsheet: row.specsheet ? {
          ...row.specsheet,
          images: row.specsheet.images.map(img => ({
            ...img,
            url: img.key && resolve ? resolve('merchandising-specsheet-images', img.key) : null,
          })),
        } : null,
      }));
    }),

  /**
   * Creates a new row in the merchandising plan.
   *
   * @auth merchandising_plan:update
   * @input MerchandisingPlanRowInputSchema
   * @output The created MerchandisingPlanRow
   */
  createRow: protectedProcedure
    .use(requirePermission('merchandising_plan:update'))
    .use(withRateLimit('configMutations'))
    .input(MerchandisingPlanRowInputSchema)
    .use(withIdempotency())
    .mutation(async ({ input, ctx }) => {
      const plan = await resolveMerchPlanBrandAccess(ctx, input.planId);
      await assertParameterSetOfPlan(ctx.prisma, input.pricingParameterSetId, plan);

      const result = await writeCheckedRow(() => ctx.prisma.merchandisingPlanRow.create({
        data: {
          planId: input.planId,
          order: input.order ?? 0,
          articleCode: input.articleCode,
          styleDescription: input.styleDescription,
          styleCode: input.styleCode ?? null,
          colorCode: input.colorCode,
          colorDescription: input.colorDescription,
          gender: input.gender,
          productCategory: input.productCategory,
          lineCode: input.lineCode ?? null,
          lifeType: input.lifeType ?? null,
          carryoverFromSeason: input.carryoverFromSeason ?? null,
          launchType: input.launchType ?? null,
          smsPairsOrder: input.smsPairsOrder ?? null,
          targetPairs: input.targetPairs ?? null,
          cancellationStatus: input.cancellationStatus ?? null,
          designer: input.designer ?? null,
          pricingParameterSetId: input.pricingParameterSetId ?? null,
          targetFobPrice: input.targetFobPrice ?? null,
          firstOfferPrice: input.firstOfferPrice ?? null,
          finalOfferPrice: input.finalOfferPrice ?? null,
          retailTargetIt: input.retailTargetIt ?? null,
          wholesaleIt: input.wholesaleIt ?? null,
          retailTargetEu: input.retailTargetEu ?? null,
          wholesaleEu: input.wholesaleEu ?? null,
          pricingNotes: input.pricingNotes ?? null,
          generalNotes: input.generalNotes ?? null,
        },
      }));
      await logAudit(ctx, {
        action: 'MERCHANDISING_ROW_CREATE',
        targetType: 'MerchandisingPlanRow',
        targetId: result.id,
        result: 'SUCCESS',
        metadata: { planId: input.planId },
      });
      return result;
    }),

  /**
   * Partially updates a plan row (patch semantics — only supplied fields are changed).
   *
   * @auth merchandising_plan:update
   * @input { id, data: Partial<MerchandisingPlanRowInput> }
   * @output Updated MerchandisingPlanRow
   */
  updateRow: protectedProcedure
    .use(requirePermission('merchandising_plan:update'))
    .use(withRateLimit('configMutations'))
    .input(
      z.object({
        id: z.uuid(),
        data: partialWithoutDefaults(MerchandisingPlanRowInputSchema.omit({ planId: true })),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const row = await resolveMerchPlanRowBrandAccess(ctx, input.id);
      await assertParameterSetOfPlan(ctx.prisma, input.data.pricingParameterSetId, row.plan);

      const result = await writeCheckedRow(() => ctx.prisma.merchandisingPlanRow.update({
        where: { id: input.id },
        data: input.data,
      }));
      await logAudit(ctx, {
        action: 'MERCHANDISING_ROW_UPDATE',
        targetType: 'MerchandisingPlanRow',
        targetId: input.id,
        result: 'SUCCESS',
        metadata: { planId: result.planId, changedFields: Object.keys(input.data) },
      });
      return result;
    }),

  /**
   * Deletes a plan row; the specsheet and its images cascade via the DB relation, and the images'
   * files go after the commit (`deletePlanRow`).
   *
   * @auth merchandising_plan:update
   * @input { id }
   * @output { success: true }
   */
  deleteRow: protectedProcedure
    .use(requirePermission('merchandising_plan:update'))
    .use(withRateLimit('configMutations'))
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ input, ctx }) => {
      await resolveMerchPlanRowBrandAccess(ctx, input.id);

      // The removed row describes what is gone in the audit entry without a second read — after this
      // the id points at nothing.
      const { deleted, files } = await deletePlanRow(ctx, input.id);
      await logAudit(ctx, {
        action: 'MERCHANDISING_ROW_DELETE',
        targetType: 'MerchandisingPlanRow',
        targetId: input.id,
        result: 'SUCCESS',
        metadata: { planId: deleted.planId, code: deleted.articleCode },
      });
      await deleteStoredFilesAfterCommit(ctx, files);
      return { success: true };
    }),

  /**
   * Reorders multiple rows in a single transaction by updating their `order` field.
   *
   * @auth merchandising_plan:update
   * @input { planId, rows: Array<{ id, order }> }
   * @output { success: true }
   */
  reorderRows: protectedProcedure
    .use(requirePermission('merchandising_plan:update'))
    .use(withRateLimit('configMutations'))
    .input(
      z.object({
        planId: z.uuid(),
        rows: boundedArray(z.object({ id: z.uuid(), order: z.number().int() }), INPUT_LIST_MAX.rows),
      })
    )
    .mutation(async ({ input, ctx }) => {
      await resolveMerchPlanBrandAccess(ctx, input.planId);

      await ctx.prisma.$transaction(
        input.rows.map(r =>
          ctx.prisma.merchandisingPlanRow.update({
            where: { id: r.id, planId: input.planId },
            data: { order: r.order },
          })
        )
      );
      return { success: true };
    }),

  /**
   * Returns the specsheet for a plan row, including components and images with resolved URLs.
   *
   * @auth merchandising_plan:read
   * @input { rowId }
   * @output MerchandisingSpecsheet with components and images, or null if not yet created
   */
  getSpecsheet: protectedProcedure
    .use(requirePermission('merchandising_plan:read'))
    .input(z.object({ rowId: z.uuid() }))
    .query(async ({ input, ctx }) => {
      await resolveMerchPlanRowBrandAccess(ctx, input.rowId);

      const specsheet = await ctx.prisma.merchandisingSpecsheet.findUnique({
        where: { rowId: input.rowId },
        include: {
          components: { orderBy: [{ section: 'asc' }, { order: 'asc' }] },
          images: { orderBy: { order: 'asc' } },
        },
      });
      if (!specsheet) return null;
      const resolve = specsheet.images.some(img => img.key) ? await makeUrlResolver(ctx.prisma) : null;
      return {
        ...specsheet,
        images: specsheet.images.map(img => ({
          ...img,
          url: img.key && resolve ? resolve('merchandising-specsheet-images', img.key) : null,
        })),
      };
    }),

  /**
   * Creates or updates the header fields of the specsheet for a plan row.
   *
   * @auth merchandising_plan:update
   * @input { rowId, ...MerchandisingSpecsheetInput }
   * @output The upserted MerchandisingSpecsheet
   */
  upsertSpecsheet: protectedProcedure
    .use(requirePermission('merchandising_plan:update'))
    .use(withRateLimit('configMutations'))
    .input(
      z.object({ rowId: z.uuid() }).extend(MerchandisingSpecsheetInputSchema.shape)
    )
    .mutation(async ({ input, ctx }) => {
      const { rowId, ...data } = input;
      await resolveMerchPlanRowBrandAccess(ctx, rowId);

      const result = await ctx.prisma.merchandisingSpecsheet.upsert({
        where: { rowId },
        create: { rowId, ...data },
        update: data,
      });
      await logAudit(ctx, {
        action: 'MERCHANDISING_SPECSHEET_UPSERT',
        targetType: 'MerchandisingSpecsheet',
        targetId: result.id,
        result: 'SUCCESS',
        metadata: { rowId },
      });
      return result;
    }),

  /**
   * Replaces the entire BOM component list for a specsheet (deleteMany + createMany in a transaction,
   * under the specsheet's row lock: two concurrent saves apply one after the other, never merged).
   *
   * @auth merchandising_plan:update
   * @input { specsheetId, components: MerchandisingComponentInput[] }
   * @output { success: true }
   */
  upsertComponents: protectedProcedure
    .use(requirePermission('merchandising_plan:update'))
    .use(withRateLimit('configMutations'))
    .input(
      z.object({
        specsheetId: z.uuid(),
        components: boundedArray(MerchandisingComponentInputSchema, INPUT_LIST_MAX.components),
      })
    )
    .mutation(async ({ input, ctx }) => {
      await resolveMerchSpecsheetBrandAccess(ctx, input.specsheetId);

      await ctx.prisma.$transaction(async tx => {
        // Raw SQL exception: a row lock inside an interactive transaction. A second save waits here
        // until this one commits, then replaces its lines. NO KEY: the components' foreign key checks
        // do not wait on it. No row: the specsheet was deleted since the access check.
        const locked = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM merchandising_specsheets WHERE id = ${input.specsheetId} FOR NO KEY UPDATE`;
        if (locked.length === 0) throw new TRPCError({ code: 'NOT_FOUND', message: 'Specsheet non trovata' });
        await tx.merchandisingComponent.deleteMany({ where: { specsheetId: input.specsheetId } });
        await tx.merchandisingComponent.createMany({
          data: input.components.map((c, i) => ({
            specsheetId: input.specsheetId,
            order: c.order ?? i,
            section: c.section,
            partNumber: c.partNumber ?? null,
            component: c.component,
            material: c.material ?? null,
            color: c.color ?? null,
            pantoneNotes: c.pantoneNotes ?? null,
          })),
        });
        // Required, here and below: a failed insert aborts the transaction, so swallowing it would
        // answer a rolled-back write as done.
        await logAudit(ctx, {
          action: 'MERCHANDISING_COMPONENTS_UPSERT',
          targetType: 'MerchandisingSpecsheet',
          targetId: input.specsheetId,
          result: 'SUCCESS',
          metadata: { count: input.components.length },
        }, { tx, required: true });
      });
      return { success: true };
    }),

  /**
   * Deletes an image from a specsheet. If it was the default, the next image (by order) is promoted
   * (`deleteSpecsheetImage`, under the specsheet's image lock).
   *
   * @auth merchandising_plan:update
   * @input { id }
   * @output { success: true }
   */
  deleteImage: protectedProcedure
    .use(requirePermission('merchandising_plan:update'))
    .use(withRateLimit('configMutations'))
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ input, ctx }) => {
      const { specsheetId, files } = await deleteSpecsheetImage(ctx, input.id);
      await logAudit(ctx, {
        action: 'MERCHANDISING_IMAGE_DELETE',
        targetType: 'MerchandisingImage',
        targetId: input.id,
        result: 'SUCCESS',
        metadata: { specsheetId },
      });
      await deleteStoredFilesAfterCommit(ctx, files);
      return { success: true };
    }),

  /**
   * Sets a specific image as the default for its specsheet (resets all others, then sets this one;
   * `setDefaultSpecsheetImage`, under the specsheet's image lock).
   *
   * @auth merchandising_plan:update
   * @input { id }
   * @output { success: true }
   */
  setDefaultImage: protectedProcedure
    .use(requirePermission('merchandising_plan:update'))
    .use(withRateLimit('configMutations'))
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ input, ctx }) => {
      const { specsheetId } = await setDefaultSpecsheetImage(ctx, input.id);

      await logAudit(ctx, {
        action: 'MERCHANDISING_IMAGE_SET_DEFAULT',
        targetType: 'MerchandisingImage',
        targetId: input.id,
        result: 'SUCCESS',
        metadata: { specsheetId },
      });
      return { success: true };
    }),

  /**
   * Assigns (or removes when `userId` is null) a user to a plan row.
   *
   * Sends an in-app notification to the newly assigned user, and to the previous assignee whenever they are
   * replaced (removal, or a direct reassignment: owner #63 a).
   *
   * @auth merchandising_plan:update
   * @input { rowId, userId: string | null }
   * @output Updated MerchandisingPlanRow
   */
  assignUser: protectedProcedure
    .use(requirePermission('merchandising_plan:update'))
    .use(withRateLimit('configMutations'))
    .input(
      z.object({
        rowId: z.uuid(),
        userId: z.uuid().nullable(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const row = await resolveMerchPlanRowBrandAccess(ctx, input.rowId);

      // The assignee must be able to open the row they are notified about. A point-in-time check,
      // with no transaction: assignment grants no access (every read checks brand scope on its own),
      // and a deactivation or team change landing between this check and the write is the same as
      // one landing just after it. Accepted consequence: such an assignee still receives the
      // notification below, with the article code, since `createNotification` does not re-check.
      if (input.userId) {
        const assignee = await ctx.prisma.user.findFirst({
          where: { id: input.userId, ...APPROVED_USER_WHERE },
          select: { id: true, role: true },
        });
        if (!assignee) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Utente non trovato' });
        }
        const { brandIds } = await getUserAllowedIds(assignee.id, ctx.prisma, assignee.role);
        if (brandIds !== null && !brandIds.includes(row.plan.brandId)) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: "L'utente non ha accesso a questo brand" });
        }
      }

      // The assignee replaced is read under the row lock, so two concurrent assignments apply one
      // after the other and each notifies from what it actually replaced. Raw SQL exception: a row
      // lock inside an interactive transaction.
      const { result, replaced } = await ctx.prisma.$transaction(async tx => {
        const [current] = await tx.$queryRaw<{ assignedUserId: string | null }[]>`
          SELECT "assignedUserId" FROM merchandising_plan_rows WHERE id = ${input.rowId} FOR NO KEY UPDATE`;
        if (!current) throw new TRPCError({ code: 'NOT_FOUND', message: 'Riga non trovata' });
        const updated = await tx.merchandisingPlanRow.update({
          where: { id: input.rowId },
          data: { assignedUserId: input.userId },
        });
        await logAudit(ctx, {
          action: 'MERCHANDISING_ROW_ASSIGN_USER',
          targetType: 'MerchandisingPlanRow',
          targetId: input.rowId,
          result: 'SUCCESS',
          metadata: { userId: input.userId },
        }, { tx, required: true });
        return { result: updated, replaced: current.assignedUserId };
      });

      const rowLabel = result.articleCode ?? input.rowId;
      // The assignment is committed: a notification failure is logged, never answered as a failed assignment.
      const notify = (data: Parameters<typeof createNotification>[1]) =>
        createNotification(ctx.prisma, data)
          .catch((err: unknown) => ctx.logger.error({ err, rowId: input.rowId, userId: data.userId }, 'assignment notification failed after commit'));
      if (input.userId && input.userId !== replaced) {
        await notify({
          userId: input.userId,
          category: 'WORKFLOW',
          title: 'Riga assegnata',
          message: `Sei stato assegnato alla riga ${rowLabel}`,
          link: '/product/merchandising-plan',
          data: { rowId: input.rowId },
        });
      }
      // Removed by an unassignment or by a direct reassignment to someone else (owner #63 a).
      if (replaced && replaced !== input.userId) {
        await notify({
          userId: replaced,
          category: 'WORKFLOW',
          title: 'Riga rimossa',
          message: `Sei stato rimosso dalla riga ${rowLabel}`,
          data: { rowId: input.rowId },
        });
      }

      return result;
    }),
});
