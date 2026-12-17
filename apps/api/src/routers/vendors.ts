/**
 * tRPC router for Vendor management (internal supplier registry)
 * Implements full CRUD with soft delete.
 *
 * Soft delete pattern:
 * - remove() sets isActive=false instead of deleting the record
 * - list() filters isActive=true by default (includeInactive=true for admin)
 * - NAV sync never touches isActive: a deactivated vendor is never
 *   automatically reactivated by a subsequent sync
 */

import { TRPCError } from '@trpc/server';

import {
  VendorInputSchema,
  VendorHardDeleteInputSchema,
  VendorIdSchema,
  VendorListInputSchema,
  VendorUpdateInputSchema,
} from '@luke/core';
import { Prisma, type PrismaClient, type Vendor } from '@luke/db';

import { logAudit } from '../lib/auditLog';
import { FOREIGN_KEYS, isForeignKeyViolation, isRecordNotFound, toErrorCode, toErrorMessage } from '../lib/error';
import { withIdempotency } from '../lib/idempotencyTrpc';
import { requirePermission } from '../lib/permissions';
import { withRateLimit } from '../lib/ratelimit';
import { router, protectedProcedure } from '../lib/trpc';


const VENDOR_SELECT = {
  id: true,
  name: true,
  countryCode: true,
  nickname: true,
  referente: true,
  email: true,
  phone: true,
  chat: true,
  notes: true,
  moqPerLine: true,
  moqPerModel: true,
  moqPerColor: true,
  navVendorId: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
  enabledParameterSets: { select: { id: true } },
} as const;

/**
 * The answer to a refused vendor hard delete: nothing deleted means the vendor is gone or linked to NAV;
 * the rows' foreign key means rows still use it, counted to say how many. Any other error is its own.
 */
async function hardDeleteRefusal(prisma: PrismaClient, id: string, err: unknown, exists: boolean): Promise<unknown> {
  if (isRecordNotFound(err)) {
    return exists
      ? new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Impossibile eliminare definitivamente un fornitore collegato a NAV. Usa "Scollega da NAV" prima.',
      })
      : new TRPCError({ code: 'NOT_FOUND', message: 'Fornitore non trovato' });
  }
  if (!isForeignKeyViolation(err, FOREIGN_KEYS.rowVendor)) return err;
  const rowCount = await prisma.collectionLayoutRow.count({ where: { vendorId: id } });
  return new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: `Impossibile eliminare: il fornitore è usato in ${rowCount > 0 ? `${rowCount} ` : ''}righe di collection`,
  });
}

/**
 * Locks the vendor row for the rest of the transaction and returns what the NAV unlink checks, or
 * `null` for no such vendor. FOR UPDATE, which the ORM cannot express (CLAUDE.md, "Raw SQL": a row
 * lock inside an interactive transaction): it conflicts with the key-share lock a row's foreign-key
 * check takes, so a row taking the vendor either commits before the rows are counted or waits for
 * the unlink to finish (#348).
 */
async function lockVendor(tx: Prisma.TransactionClient, id: string): Promise<Pick<Vendor, 'name' | 'navVendorId'> | null> {
  const [vendor] = await tx.$queryRaw<Pick<Vendor, 'name' | 'navVendorId'>[]>(Prisma.sql`
    SELECT name, "navVendorId" FROM vendors WHERE id = ${id} FOR UPDATE
  `);
  return vendor ?? null;
}

export const vendorsRouter = router({
  /**
   * Lists vendors with optional search and cursor-based pagination; defaults to active-only (pass includeInactive for all).
   *
   * @auth {vendors:read}
   * @input {VendorListInputSchema} — optional: isActive, search, limit, cursor.
   * @output {{ items: Vendor[], nextCursor: string | null, hasMore: boolean }}
   */
  list: protectedProcedure
    .use(requirePermission('vendors:read'))
    .input(VendorListInputSchema.optional())
    .query(async ({ ctx, input }) => {
      const cursor = input?.cursor;
      const limit = input?.limit ?? 100;

      const where: Prisma.VendorWhereInput = {};
      if (typeof input?.isActive === 'boolean') where.isActive = input.isActive;
      else where.isActive = true;
      if (input?.search) {
        where.OR = [
          { name: { contains: input.search, mode: 'insensitive' } },
          { nickname: { contains: input.search, mode: 'insensitive' } },
        ];
      }

      const items = await ctx.prisma.vendor.findMany({
        where,
        take: limit + 1,
        cursor: cursor ? { id: cursor } : undefined,
        orderBy: { name: 'asc' },
        select: VENDOR_SELECT,
      });

      const hasMore = items.length > limit;
      const results = hasMore ? items.slice(0, limit) : items;
      const nextCursor = hasMore ? results[results.length - 1].id : null;

      return { items: results, nextCursor, hasMore: !!nextCursor };
    }),

  /**
   * Creates a new vendor; enforces unique navVendorId if provided.
   *
   * @auth {vendors:create}
   * @input {VendorInputSchema}
   * @output {Vendor}
   */
  create: protectedProcedure
    .use(requirePermission('vendors:create'))
    .use(withRateLimit('configMutations'))
    .input(VendorInputSchema)
    .use(withIdempotency())
    .mutation(async ({ input, ctx }) => {
      if (input.navVendorId) {
        const conflict = await ctx.prisma.vendor.findUnique({
          where: { navVendorId: input.navVendorId },
        });
        if (conflict) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Questo fornitore NAV è già collegato a un altro fornitore',
          });
        }
      }

      const { enabledParameterSetIds, ...vendorData } = input;
      const created = await ctx.prisma.vendor.create({
        data: {
          ...vendorData,
          isActive: true,
          ...(enabledParameterSetIds?.length
            ? { enabledParameterSets: { connect: enabledParameterSetIds.map(id => ({ id })) } }
            : {}),
        },
        select: VENDOR_SELECT,
      });
      await logAudit(ctx, { action: 'VENDOR_CREATE', targetType: 'Vendor', targetId: created.id, result: 'SUCCESS', metadata: { name: created.name } });
      return created;
    }),

  /**
   * Updates an existing vendor within a transaction; blocks navVendorId changes if already linked (use unlink first).
   *
   * @auth {vendors:update}
   * @input {VendorUpdateInputSchema}
   * @output {Vendor}
   */
  update: protectedProcedure
    .use(requirePermission('vendors:update'))
    .use(withRateLimit('configMutations'))
    .input(VendorUpdateInputSchema)
    .mutation(async ({ input, ctx }) => {
      const result = await ctx.prisma.$transaction(async (tx) => {
        const vendor = await tx.vendor.findUnique({
          where: { id: input.id },
        });

        if (!vendor) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Fornitore non trovato' });
        }

        if (input.data.navVendorId !== undefined && input.data.navVendorId !== vendor.navVendorId) {
          // Block any change if already set — use the unlink endpoint
          if (vendor.navVendorId !== null) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Il collegamento NAV non può essere modificato. Usa "Scollega da NAV" per rimuoverlo.',
            });
          }
          const navId = input.data.navVendorId;
          if (navId) {
            const conflict = await tx.vendor.findUnique({ where: { navVendorId: navId } });
            if (conflict) {
              throw new TRPCError({
                code: 'CONFLICT',
                message: 'Questo fornitore NAV è già collegato a un altro fornitore',
              });
            }
          }
        }

        const { enabledParameterSetIds, ...updateData } = input.data;
        return tx.vendor.update({
          where: { id: input.id },
          data: {
            ...updateData,
            updatedAt: new Date(),
            ...(enabledParameterSetIds !== undefined
              ? { enabledParameterSets: { set: enabledParameterSetIds.map(id => ({ id })) } }
              : {}),
          },
          select: VENDOR_SELECT,
        });
      });
      await logAudit(ctx, { action: 'VENDOR_UPDATE', targetType: 'Vendor', targetId: input.id, result: 'SUCCESS', metadata: { name: result.name } });
      return result;
    }),

  /**
   * Soft-deletes a vendor (isActive=false); NAV sync will never re-activate a soft-deleted vendor.
   *
   * @auth {vendors:delete}
   * @input {VendorIdSchema}
   * @output {{ success: true }}
   */
  remove: protectedProcedure
    .use(requirePermission('vendors:delete'))
    .input(VendorIdSchema)
    .mutation(async ({ input, ctx }) => {
      const vendor = await ctx.prisma.vendor.findUnique({
        where: { id: input.id },
      });

      if (!vendor) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Fornitore non trovato' });
      }

      await ctx.prisma.vendor.update({
        where: { id: input.id },
        data: { isActive: false, updatedAt: new Date() },
      });

      await logAudit(ctx, { action: 'VENDOR_SOFT_DELETE', targetType: 'Vendor', targetId: input.id, result: 'SUCCESS', metadata: { name: vendor.name } });
      return { success: true };
    }),

  /**
   * Unlinks a vendor from NAV (clears navVendorId) and soft-deletes it; blocked if vendor is referenced in any CollectionLayoutRow.
   * The vendor row is locked before the rows are counted, so the count holds until the write (#348).
   * Every refusal is audited as a FAILURE with its code, as the hard delete is.
   *
   * @auth {vendors:delete}
   * @input {VendorIdSchema}
   * @output {{ success: true }}
   */
  unlink: protectedProcedure
    .use(requirePermission('vendors:delete'))
    .use(withRateLimit('configMutations'))
    .input(VendorIdSchema)
    .mutation(async ({ input, ctx }) => {
      let name: string | undefined;
      let previousNavVendorId: string;
      try {
        previousNavVendorId = await ctx.prisma.$transaction(async (tx) => {
          const vendor = await lockVendor(tx, input.id);

          if (!vendor) {
            throw new TRPCError({ code: 'NOT_FOUND', message: 'Fornitore non trovato' });
          }
          name = vendor.name;

          if (vendor.navVendorId === null) {
            throw new TRPCError({ code: 'BAD_REQUEST', message: 'Il fornitore non è collegato a NAV' });
          }

          const rowCount = await tx.collectionLayoutRow.count({
            where: { vendorId: input.id },
          });

          if (rowCount > 0) {
            throw new TRPCError({
              code: 'PRECONDITION_FAILED',
              message: `Impossibile scollegare: il fornitore è usato in ${rowCount} righe di collection`,
            });
          }

          await tx.vendor.update({
            where: { id: input.id },
            data: { navVendorId: null, isActive: false, updatedAt: new Date() },
          });
          return vendor.navVendorId;
        });
      } catch (err) {
        await logAudit(ctx, {
          action: 'VENDOR_NAV_UNLINK', targetType: 'Vendor', targetId: input.id, result: 'FAILURE',
          metadata: { name, errorCode: toErrorCode(err), errorMessage: toErrorMessage(err).substring(0, 100) },
        });
        throw err;
      }

      await logAudit(ctx, { action: 'VENDOR_NAV_UNLINK', targetType: 'Vendor', targetId: input.id, result: 'SUCCESS', metadata: { name, previousNavVendorId } });
      return { success: true };
    }),

  /**
   * Permanently deletes a vendor; only allowed for vendors not linked to NAV and without CollectionLayoutRow references.
   * Every refusal is audited as a FAILURE with its code, as a user's hard delete is.
   *
   * A wrong or missing `confirmPhrase` is rejected in input validation, so it never reaches this
   * body and never reaches the audit log — the same as any other malformed field.
   *
   * @auth {*:*} — admin only. `vendors:delete` is not enough: a permanent delete is not the
   *   archive that permission is for.
   * @input {VendorHardDeleteInputSchema} — vendor UUID plus the typed confirmation.
   * @output {{ success: true }}
   */
  hardDelete: protectedProcedure
    .use(requirePermission('*:*'))
    .use(withRateLimit('configMutations'))
    .input(VendorHardDeleteInputSchema)
    .mutation(async ({ input, ctx }) => {
      let name: string;
      try {
        // The NAV link is the delete's condition, so a link written meanwhile deletes nothing (#346); the
        // rows' Restrict foreign key is the check for rows, under concurrency too (#343).
        ({ name } = await ctx.prisma.vendor.delete({
          where: { id: input.id, AND: [{ navVendorId: null }] },
          select: { name: true },
        }));
      } catch (err) {
        const vendor = await ctx.prisma.vendor.findUnique({ where: { id: input.id }, select: { name: true } });
        const refusal = await hardDeleteRefusal(ctx.prisma, input.id, err, vendor !== null);
        await logAudit(ctx, {
          action: 'VENDOR_HARD_DELETE', targetType: 'Vendor', targetId: input.id, result: 'FAILURE',
          metadata: { name: vendor?.name, errorCode: toErrorCode(refusal), errorMessage: toErrorMessage(refusal).substring(0, 100) },
        });
        throw refusal;
      }
      await logAudit(ctx, { action: 'VENDOR_HARD_DELETE', targetType: 'Vendor', targetId: input.id, result: 'SUCCESS', metadata: { name } });
      return { success: true };
    }),

  /**
   * Restores a soft-deleted vendor by setting isActive to true.
   *
   * @auth {vendors:update}
   * @input {VendorIdSchema}
   * @output {Vendor}
   */
  restore: protectedProcedure
    .use(requirePermission('vendors:update'))
    .input(VendorIdSchema)
    .mutation(async ({ input, ctx }) => {
      const vendor = await ctx.prisma.vendor.findUnique({
        where: { id: input.id },
      });

      if (!vendor) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Fornitore non trovato' });
      }

      const result = await ctx.prisma.vendor.update({
        where: { id: input.id },
        data: { isActive: true, updatedAt: new Date() },
        select: VENDOR_SELECT,
      });

      await logAudit(ctx, { action: 'VENDOR_RESTORE', targetType: 'Vendor', targetId: input.id, result: 'SUCCESS', metadata: { name: vendor.name } });
      return result;
    }),
});
