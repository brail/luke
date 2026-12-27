/**
 * tRPC router for collection layout management.
 *
 * Exposes:
 *  - collectionLayout.get / getOrCreate / copyFromSeason / updateSettings
 *  - collectionLayout.groups.create / update / delete
 *  - collectionLayout.rows.create / update / delete / duplicate / reorder
 *  - collectionLayout.export.xlsx / pdf / rowXlsx / rowPdf
 */


import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import {
  boundedArray,
  INPUT_LIST_MAX,
  CollectionGroupInputSchema,
  CollectionLayoutRowDuplicateInputSchema,
  CollectionLayoutRowInputSchema,
  CollectionLayoutBulkAssignPlanningGroupInputSchema,
  CollectionLayoutSettingsSchema,
  CollectionRowSetCompletedInputSchema,
  partialWithoutDefaults,
  type CollectionColumnKey,
} from '@luke/core';
import { Prisma, type PrismaClient } from '@luke/db';

import { logAudit } from '../lib/auditLog';
import { getConfigOrDefault } from '../lib/configManager';
import { exportTimestamp } from '../lib/export/xlsxStreaming';
import { withIdempotency } from '../lib/idempotencyTrpc';
import { confirmPendingFile } from '../lib/pendingFile';
import { requirePermission } from '../lib/permissions';
import { withRateLimit } from '../lib/ratelimit';
import { lockRow } from '../lib/rowLock';
import { sseStore } from '../lib/sseStore';
import { makeUrlResolver } from '../lib/storageUrl';
import { router, protectedProcedure } from '../lib/trpc';
import { getUserTimeZone } from '../lib/userTimeZone';
import { resolveVariantUrls } from '../services/asset.service';
import {
  assertBrandAccess,
  assertBrandAccessAll,
  resolveGroupBrandAccess,
  resolveLayoutBrandAccess,
  resolveRowBrandAccess,
  resolveRowsBrandAccess,
} from '../services/brandScope.service';
import { buildCollectionLayoutPdf } from '../services/collectionLayout.export.pdf.service';
import {
  buildCollectionRowPdf,
  buildCollectionRowXlsx,
} from '../services/collectionLayout.export.row.service';
import { buildCollectionLayoutXlsx } from '../services/collectionLayout.export.xlsx.service';
import {
  getLayout,
  getOrCreateLayout,
  copyFromSeason,
  createGroup,
  updateGroup,
  deleteGroup,
  createRow,
  updateRow,
  inLayoutTransaction,
  LAYOUT_LOCK_TIMEOUT_MS,
  lockLayout,
  setRowCompleted,
  deleteRow,
  duplicateRow,
  reorderRows,
  updateLayoutSettings,
  bulkAssignRowsPlanningGroup,
  readHiddenColumns,
  REOPEN_ON_RETIRED_PHASE,
} from '../services/collectionLayout.service';
import { createRevisionsForCompletedPhase } from '../services/collectionLayoutAutoRevision.service';
import { syncRowQuotations } from '../services/collectionRow.quotation.service';
import { guardedOrExempt, guardedTransaction, layoutGuard, type GuardedTx } from '../services/editLock.service';
import { missingPhasesForRowInZone } from '../services/phaseAlert.service';
import { deleteStoredFilesAfterCommit, filesNoLongerNamed } from '../storage/storedFileCleanup';

import type { Context } from '../lib/trpc';
import type { QuotationSyncResult } from '../services/collectionRow.quotation.service';

const groupsRouter = router({
  /**
   * Creates a new group within a collection layout.
   *
   * @auth collection_layout:update
   * @input { collectionLayoutId: string, data: CollectionGroupInputSchema }
   * @output The created CollectionGroup record.
   */
  create: protectedProcedure
    .use(requirePermission('collection_layout:update'))
    .use(withRateLimit('configMutations'))
    .input(
      z.object({
        collectionLayoutId: z.string(),
        data: CollectionGroupInputSchema,
      })
    )
    .use(withIdempotency())
    .mutation(async ({ input, ctx }) => {
      await resolveLayoutBrandAccess(ctx, input.collectionLayoutId);
      const result = await createGroup(input.collectionLayoutId, input.data, ctx.prisma, ctx.session!.user.id);
      await logAudit(ctx, { action: 'COLLECTION_GROUP_CREATE', targetType: 'CollectionGroup', targetId: result.id, result: 'SUCCESS', metadata: { collectionLayoutId: input.collectionLayoutId } });
      return result;
    }),

  /**
   * Updates an existing collection group.
   *
   * @auth collection_layout:update
   * @input { groupId: string, data: partial CollectionGroupInputSchema fields }
   * @output The updated CollectionGroup record.
   */
  update: protectedProcedure
    .use(requirePermission('collection_layout:update'))
    .use(withRateLimit('configMutations'))
    .input(
      z.object({
        groupId: z.string(),
        data: partialWithoutDefaults(CollectionGroupInputSchema),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const group = await resolveGroupBrandAccess(ctx, input.groupId);
      const result = await updateGroup(input.groupId, input.data, ctx.prisma, ctx.session!.user.id);
      await logAudit(ctx, { action: 'COLLECTION_GROUP_UPDATE', targetType: 'CollectionGroup', targetId: input.groupId, result: 'SUCCESS', metadata: { collectionLayoutId: group.collectionLayoutId, brandId: group.collectionLayout.brandId, seasonId: group.collectionLayout.seasonId, changedFields: Object.keys(input.data) } });
      return result;
    }),

  /**
   * Deletes a collection group.
   *
   * @auth collection_layout:update
   * @input { groupId: string }
   * @output { success: true }
   */
  delete: protectedProcedure
    .use(requirePermission('collection_layout:update'))
    .use(withRateLimit('configMutations'))
    .input(z.object({ groupId: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const group = await resolveGroupBrandAccess(ctx, input.groupId);
      const files = await deleteGroup(input.groupId, ctx.prisma, ctx.session!.user.id);
      await logAudit(ctx, { action: 'COLLECTION_GROUP_DELETE', targetType: 'CollectionGroup', targetId: input.groupId, result: 'SUCCESS', metadata: { collectionLayoutId: group.collectionLayoutId, brandId: group.collectionLayout.brandId, seasonId: group.collectionLayout.seasonId } });
      await deleteStoredFilesAfterCommit(ctx, files);
      return { success: true };
    }),
});

/**
 * Per-quotation audit entries for a `syncRowQuotations` result, batched since the buffered row save
 * fires them all after one Save instead of one per blur/click. Returns unfired
 * promises to spread into the caller's own `Promise.all` alongside its row-level `logAudit`
 * (`rows.create`/`update`) — not awaited here, so the two stay one atomic batch of independent
 * audit inserts instead of two sequential rounds.
 */
function quotationSyncAuditPromises(ctx: Context, rowId: string, sync: QuotationSyncResult) {
  return [
    ...sync.created.map(q =>
      logAudit(ctx, { action: 'COLLECTION_QUOTATION_CREATE', targetType: 'CollectionRowQuotation', targetId: q.id, result: 'SUCCESS', metadata: { rowId } })
    ),
    ...sync.updated.map(q =>
      logAudit(ctx, { action: 'COLLECTION_QUOTATION_UPDATE', targetType: 'CollectionRowQuotation', targetId: q.id, result: 'SUCCESS', metadata: { rowId } })
    ),
    ...sync.deletedIds.map(id =>
      logAudit(ctx, { action: 'COLLECTION_QUOTATION_DELETE', targetType: 'CollectionRowQuotation', targetId: id, result: 'SUCCESS', metadata: { rowId } })
    ),
  ];
}

/**
 * A row picture comes only from the caller's own pending upload: the key is never the
 * client's. A file that cannot be claimed — another user's, another bucket's, already linked or
 * gone — refuses the save, which then changes nothing, instead of saving the row without it.
 */
async function confirmRowPicture(tx: Prisma.TransactionClient, fileObjectId: string, userId: string): Promise<string> {
  const key = await confirmPendingFile(tx, { fileObjectId, bucket: 'collection-row-pictures', userId });
  if (!key) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Il file caricato non è più disponibile, ricaricalo' });
  return key;
}

const rowsRouter = router({
  /**
   * Creates a new row within a collection group, optionally confirming a pending picture upload
   * and syncing the row's quotations in the same transaction.
   *
   * @auth collection_layout:update
   * @input CollectionLayoutRowInputSchema — row fields plus optional pendingPictureFileObjectId (the picture, from the
   *   caller's own upload), quotations[], phaseChangeNote
   * @output The created CollectionLayoutRow record.
   */
  create: protectedProcedure
    .use(requirePermission('collection_layout:update'))
    .use(withRateLimit('configMutations'))
    .input(CollectionLayoutRowInputSchema)
    .use(withIdempotency())
    .mutation(async ({ input, ctx }) => {
      const { pendingPictureFileObjectId, removePicture: _removePicture, quotations, phaseChangeNote: _phaseChangeNote, ...rowInput } = input;

      // Before opening the transaction: the membership lookup shouldn't
      // consume the 15s budget, and a rejection shouldn't cost a rollback.
      const group = await resolveGroupBrandAccess(ctx, rowInput.groupId);
      const layoutScope = { brandId: group.collectionLayout.brandId, seasonId: group.collectionLayout.seasonId };

      // Under the layout lock: the new row's order holds, and its group cannot go meanwhile (#249).
      const { result, quotationsSync, calendarCreated } = await inLayoutTransaction(ctx.prisma, group.collectionLayoutId, { userId: ctx.session!.user.id }, async tx => {
        const pictureKey = pendingPictureFileObjectId
          ? await confirmRowPicture(tx, pendingPictureFileObjectId, ctx.session!.user.id)
          : undefined;
        const { row, calendarCreated } = await createRow({ ...rowInput, pictureKey }, tx, ctx);
        const sync = await syncRowQuotations(row.id, quotations ?? [], layoutScope, tx);
        return { result: row, quotationsSync: sync, calendarCreated };
      });
      // A calendar the row created is news to every open calendar page, as `seasonCalendar.create`'s is (#330).
      if (calendarCreated) sseStore.pushToAll({ type: 'calendar-updated', seasonId: layoutScope.seasonId });

      // An independent INSERT per audit row (row + each quotation), after the row transaction
      // commits — no dependency between them, a single Promise.all instead of two sequential passes.
      // Only a season calendar the row created is audited inside that transaction (#327).
      await Promise.all([
        logAudit(ctx, { action: 'COLLECTION_ROW_CREATE', targetType: 'CollectionLayoutRow', targetId: result.id, result: 'SUCCESS', metadata: { groupId: result.groupId } }),
        ...quotationSyncAuditPromises(ctx, result.id, quotationsSync),
      ]);
      return result;
    }),

  /**
   * Updates an existing row, including its picture, phase/planning group assignment, and quotations.
   *
   * @auth collection_layout:update
   * @input { rowId: string, data: partial CollectionLayoutRowInputSchema fields — pendingPictureFileObjectId replaces the
   *   picture, removePicture: true clears it, never both }
   * @output The updated CollectionLayoutRow record.
   */
  update: protectedProcedure
    .use(requirePermission('collection_layout:update'))
    .use(withRateLimit('configMutations'))
    .input(
      z.object({
        rowId: z.string(),
        data: partialWithoutDefaults(CollectionLayoutRowInputSchema),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { pendingPictureFileObjectId, removePicture, quotations, phaseChangeNote, ...rowData } = input.data;
      if (removePicture && pendingPictureFileObjectId) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Rimuovi la foto o caricane una nuova, non entrambe' });
      }

      // Outside the transaction, as in `create`.
      const rowAccess = await resolveRowBrandAccess(ctx, input.rowId);
      const layoutScope = { brandId: rowAccess.collectionLayout.brandId, seasonId: rowAccess.collectionLayout.seasonId };

      // The edit lock first (#305): a row never changes layout, so the id read above is the row's.
      const editGuard = layoutGuard(rowAccess.collectionLayoutId, ctx.session!.user.id);
      const { result, before, quotationsSync, replacedFiles } = await guardedTransaction(ctx.prisma, editGuard, async tx => {
        // A group in the input may move the row, which then goes last in its new group: the layout
        // lock first, before the row's (#249). The drawer always sends the group, so most saves take it.
        if (rowData.groupId !== undefined) await lockLayout(tx, rowAccess.collectionLayoutId);
        // The row read below then stays true until the commit. `updateRow`'s completed-row check
        // holds against a completion, which waits here. The stored picture key is the one deleted
        // after the commit: a concurrent picture change of this row waits instead of replacing it
        // in between and leaving a confirmed picture no row references.
        await lockRow(tx, 'collection_layout_rows', input.rowId);
        // Unconditional (not only when there's a pending photo): always needed for the
        // phase/group diff used in the consolidated audit log below, and as `existingRow` for `updateRow`
        // (a single row fetch instead of one per function that needs it).
        const beforeRow = await tx.collectionLayoutRow.findUniqueOrThrow({
          where: { id: input.rowId },
          select: { pictureKey: true, phaseId: true, planningGroupId: true, collectionLayoutId: true, groupId: true, completedAt: true },
        });
        const confirmedKey = pendingPictureFileObjectId
          ? await confirmRowPicture(tx, pendingPictureFileObjectId, ctx.session!.user.id)
          : undefined;

        const pictureKey = confirmedKey ?? (removePicture ? null : undefined);

        const row = await updateRow(input.rowId, { ...rowData, pictureKey }, beforeRow, tx, ctx.session!.user.id);

        const sync = quotations !== undefined
          ? await syncRowQuotations(input.rowId, quotations, layoutScope, tx)
          : { created: [], updated: [], deletedIds: [] };

        return {
          result: row,
          before: beforeRow,
          quotationsSync: sync,
          // A new picture or a removal replaces the row's own stored key, the only one deleted after
          // the commit — unless another record still names it, in which case it is that record's.
          replacedFiles: pictureKey !== undefined
            ? await filesNoLongerNamed(tx, { pictureKeys: [beforeRow.pictureKey] })
            : [],
        };
      }, { timeout: LAYOUT_LOCK_TIMEOUT_MS });

      await deleteStoredFilesAfterCommit(ctx, replacedFiles);

      const phaseChanged = rowData.phaseId !== undefined && rowData.phaseId !== (before.phaseId ?? null);
      const planningGroupChanged = rowData.planningGroupId !== undefined && rowData.planningGroupId !== before.planningGroupId;

      // An independent INSERT per audit row (row + each quotation touched) — no
      // dependency between them, a single Promise.all instead of two sequential passes.
      //
      // Alongside them, the automatic layout snapshot: this transition may be the one that
      // completes an event's phase for the entire planning group. It sits outside the
      // `$transaction` above because `createRevision` opens its own transaction, which can't be
      // nested in the save's transaction, and shares no data with the audits — so its queries run
      // overlapping with them instead of lengthening the mutation in series. It never throws (see the
      // service): a failed revision must not make the save fail.
      await Promise.all([
        ...(phaseChanged && rowData.phaseId != null
          ? [createRevisionsForCompletedPhase(ctx.prisma, before.collectionLayoutId, result.planningGroupId, ctx.logger)]
          : []),
        logAudit(ctx, {
          action: 'COLLECTION_ROW_UPDATE',
          targetType: 'CollectionLayoutRow',
          targetId: input.rowId,
          result: 'SUCCESS',
          // Conditional values, not conditional keys: `AuditMetadata` only checks properties
          // written literally, so a spread hides the key names from it. `undefined` is dropped
          // by the sanitizer, so the stored row is the same as before.
          metadata: {
            oldPhaseId: phaseChanged ? before.phaseId : undefined,
            newPhaseId: phaseChanged ? rowData.phaseId : undefined,
            phaseChangeNote: phaseChanged ? phaseChangeNote : undefined,
            oldPlanningGroupId: planningGroupChanged ? before.planningGroupId : undefined,
            newPlanningGroupId: planningGroupChanged ? rowData.planningGroupId : undefined,
          },
        }),
        ...quotationSyncAuditPromises(ctx, input.rowId, quotationsSync),
      ]);
      return result;
    }),

  /**
   * Deletes a collection layout row.
   *
   * @auth collection_layout:update
   * @input { rowId: string }
   * @output { success: true }
   */
  delete: protectedProcedure
    .use(requirePermission('collection_layout:update'))
    .use(withRateLimit('configMutations'))
    .input(z.object({ rowId: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const row = await resolveRowBrandAccess(ctx, input.rowId);
      const files = await deleteRow(input.rowId, ctx.prisma, ctx.session!.user.id);
      await logAudit(ctx, { action: 'COLLECTION_ROW_DELETE', targetType: 'CollectionLayoutRow', targetId: input.rowId, result: 'SUCCESS', metadata: { collectionLayoutId: row.collectionLayoutId, groupId: row.groupId, brandId: row.collectionLayout.brandId, seasonId: row.collectionLayout.seasonId } });
      await deleteStoredFilesAfterCommit(ctx, files);
      return { success: true };
    }),

  /**
   * Marks the row as concluded (or reopens it). Explicit state, not derivable from the calendar:
   * a row sitting on the last phase has *reached* it, not completed it — see
   * `getActivePhaseFromEvents`. Once concluded, the row exits the phase countdown and shows the
   * frozen outcome (`completionOutcome`), and the scheduler stops flagging it as overdue.
   *
   * Reopening clears `completedAt`; a phase change never touches it (a deliberate choice: reopening
   * is a declared action, not a side effect of a move made by mistake). The one move it makes: a
   * completed row whose phase was retired is reopened onto the active `phaseId` it names, in the same
   * write, with its phase history, the layout's edit lock checked as for any phase move (#251).
   *
   * A rationale is mandatory in both directions: conclusion is the only moment the outcome
   * gets fixed, and without a "why" the audit log would only say it happened.
   *
   * If the row hasn't passed through every planned phase, `force: true` is required — the list is
   * recomputed here, never accepted from the client. It's not a prohibition (skipping to the last
   * phase would bypass it anyway) but a record: `completionForced` and `skippedPhases` in the audit
   * make it possible, in hindsight, to tell cleanly closed rows apart from forced ones.
   *
   * @auth collection_layout:update
   * @input CollectionRowSetCompletedInputSchema — rowId, completed, mandatory note (trimmed, 1-500), optional force,
   *   optional phaseId (reopening a completed row on a retired phase only)
   * @output The updated CollectionLayoutRow record, with completedAt set or cleared.
   * @throws PRECONDITION_FAILED — reopening a row on a retired phase without `phaseId`, or naming a retired one.
   * @throws BAD_REQUEST — a `phaseId` on any other call. NOT_FOUND — a `phaseId` that names no phase.
   */
  setCompleted: protectedProcedure
    .use(requirePermission('collection_layout:update'))
    .use(withRateLimit('configMutations'))
    .input(CollectionRowSetCompletedInputSchema)
    .mutation(async ({ input, ctx }) => {
      const { collectionLayoutId } = await resolveRowBrandAccess(ctx, input.rowId);

      const timeZone = await getConfigOrDefault(ctx.prisma, 'app.defaultTimezone');
      const complete = async (tx: GuardedTx) => {
        // The row's phase and planning group, which the missing phases come from, stay true until
        // the commit. The calendar's milestones are not held: an edit to them is a later change.
        await lockRow(tx, 'collection_layout_rows', input.rowId);
        // A completed row on a retired phase reopens only onto an active one (#251); any other row
        // keeps its phase, since a completed row's outcome is measured against it.
        const current = await tx.collectionLayoutRow.findUniqueOrThrow({
          where: { id: input.rowId },
          select: { completedAt: true, phaseId: true, phase: { select: { isActive: true } } },
        });
        const onRetiredPhase = !input.completed && current.completedAt !== null && current.phase?.isActive === false;
        if (input.phaseId && !onRetiredPhase) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Una fase si sceglie solo riaprendo una riga conclusa su una fase ritirata' });
        }
        if (onRetiredPhase && !input.phaseId) {
          throw new TRPCError({ code: 'PRECONDITION_FAILED', message: REOPEN_ON_RETIRED_PHASE });
        }
        if (input.phaseId) {
          // An unknown phase is not a 500.
          if (!await tx.phase.findUnique({ where: { id: input.phaseId }, select: { id: true } })) {
            throw new TRPCError({ code: 'NOT_FOUND', message: 'Fase non trovata' });
          }
        }
        const moveTo = input.phaseId ? { phaseId: input.phaseId, userId: ctx.session!.user.id } : undefined;
        // Only when concluding: reopening skips nothing, it just puts the row back in progress.
        const missingPhases = input.completed ? await missingPhasesForRowInZone(input.rowId, tx, timeZone) : [];
        if (missingPhases.length > 0 && input.force !== true) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: `A questa riga mancano queste fasi prima di poter considerare concluso lo sviluppo: ${missingPhases.map(p => p.label).join(', ')}. Conferma la forzatura per procedere.`,
          });
        }
        const row = await setRowCompleted(input.rowId, input.completed, tx, moveTo);
        return { row, missingPhases, previousPhaseId: current.phaseId };
      };
      const options = { timeout: LAYOUT_LOCK_TIMEOUT_MS }; // as long as the save it can wait on
      // A phase move like any other: the layout's edit lock holds it, checked first (#305). A completion
      // or reopening alone is outside the lock (owner, #340).
      const guard = input.phaseId ? layoutGuard(collectionLayoutId, ctx.session!.user.id) : null;
      const { row, missingPhases, previousPhaseId } = await guardedOrExempt(ctx.prisma, guard, 'row-completion', complete, options);

      await Promise.all([
        // As for a phase change on save: the move may complete an event's phase for the group.
        ...(input.phaseId
          ? [createRevisionsForCompletedPhase(ctx.prisma, row.collectionLayoutId, row.planningGroupId, ctx.logger)]
          : []),
        logAudit(ctx, {
          action: input.completed ? 'COLLECTION_ROW_COMPLETE' : 'COLLECTION_ROW_REOPEN',
          targetType: 'CollectionLayoutRow',
          targetId: input.rowId,
          result: 'SUCCESS',
          metadata: {
            completedAt: row.completedAt?.toISOString() ?? null,
            completionNote: input.note,
            completionForced: missingPhases.length > 0 ? true : undefined,
            skippedPhases:
              missingPhases.length > 0 ? missingPhases.map(p => p.value) : undefined,
            oldPhaseId: input.phaseId ? previousPhaseId : undefined,
            newPhaseId: input.phaseId ? row.phaseId : undefined,
          },
        }),
      ]);
      return row;
    }),

  /**
   * Duplicates a row within its group, with its quotations unless `includeQuotations` is false.
   *
   * @auth collection_layout:update
   * @input { rowId: uuid, includeQuotations?: boolean — default true }
   * @output The newly created duplicate CollectionLayoutRow record.
   */
  duplicate: protectedProcedure
    .use(requirePermission('collection_layout:update'))
    .use(withRateLimit('configMutations'))
    .input(CollectionLayoutRowDuplicateInputSchema)
    .use(withIdempotency())
    .mutation(async ({ input, ctx }) => {
      await resolveRowBrandAccess(ctx, input.rowId);
      const result = await duplicateRow(input.rowId, ctx.prisma, ctx.session!.user.id, input.includeQuotations);
      await logAudit(ctx, { action: 'COLLECTION_ROW_DUPLICATE', targetType: 'CollectionLayoutRow', targetId: result.id, result: 'SUCCESS', metadata: { sourceRowId: input.rowId, includeQuotations: input.includeQuotations } });
      return result;
    }),

  /**
   * Reorders rows within a group.
   *
   * @auth collection_layout:update
   * @input { groupId: string, orderedIds: string[] — new row order }
   * @output { success: true }
   */
  reorder: protectedProcedure
    .use(requirePermission('collection_layout:update'))
    .use(withRateLimit('configMutations'))
    .input(
      z.object({
        groupId: z.string(),
        orderedIds: boundedArray(z.string(), INPUT_LIST_MAX.rows),
      })
    )
    .mutation(async ({ input, ctx }) => {
      await resolveGroupBrandAccess(ctx, input.groupId);
      await reorderRows(input.groupId, input.orderedIds, ctx.prisma, ctx.session!.user.id);
      await logAudit(ctx, { action: 'COLLECTION_ROW_REORDER', targetType: 'CollectionGroup', targetId: input.groupId, result: 'SUCCESS', metadata: { count: input.orderedIds.length } });
      return { success: true };
    }),

  /**
   * Bulk-assigns a planning group to multiple rows at once.
   *
   * @auth collection_layout:update
   * @input CollectionLayoutBulkAssignPlanningGroupInputSchema — { rowIds: string[], planningGroupId: string | null }
   * @output Result of the bulk update (affected row count).
   */
  bulkAssignPlanningGroup: protectedProcedure
    .use(requirePermission('collection_layout:update'))
    .use(withRateLimit('configMutations'))
    .input(CollectionLayoutBulkAssignPlanningGroupInputSchema)
    .mutation(async ({ input, ctx }) => {
      const collectionLayoutId = await resolveRowsBrandAccess(ctx, input.rowIds);

      const result = await bulkAssignRowsPlanningGroup(input.rowIds, collectionLayoutId, input.planningGroupId, ctx.prisma, ctx.session!.user.id);
      await logAudit(ctx, {
        action: 'COLLECTION_ROW_BULK_ASSIGN_PLANNING_GROUP',
        targetType: 'CollectionLayoutRow',
        targetId: input.rowIds.join(','),
        result: 'SUCCESS',
        metadata: { count: result.count, planningGroupId: input.planningGroupId },
      });
      return result;
    }),
});

/**
 * Shapes a layout for the client: resolves `pictureKey` → `pictureUrl` for each row and
 * `logoKey` → `logoUrl` for the brand, using the active storage provider to build URLs, and reads
 * `hiddenColumns` through `readHiddenColumns`.
 *
 * Row pictures serve the `card` derivative (800px, WebP) rather than the master —
 * the same `pictureUrl` field feeds both the grid thumbnail and the row drawer
 * preview, and `card` fits both without a second field on the contract. Brand
 * logos serve `thumb` instead: `ASSET_KINDS['brand-logo'].variants` never includes
 * `card` (only `thumb`/`export`, see `@luke/core/storage/assets`), so requesting
 * `card` here would always miss and silently fall back to the full-size master.
 * Falls back to the master's own URL for a row/logo whose derivative isn't ready
 * yet (just uploaded, or the background worker hasn't caught up) — never a broken
 * image. One batched query per bucket for the whole layout via `resolveVariantUrls`,
 * not N — and one shared URL resolver, not one per call.
 */
type LayoutResponse<T> = Omit<T, 'hiddenColumns'> & {
  hiddenColumns: CollectionColumnKey[] | null;
  brand: { logoUrl: string | null };
};

async function toLayoutResponse<T extends {
  hiddenColumns: Prisma.JsonValue | null;
  brand: { logoKey: string | null; [k: string]: unknown };
  groups: Array<{ rows: Array<{ pictureKey: string | null; [k: string]: unknown }>; [k: string]: unknown }>;
  [k: string]: unknown;
}>(layout: T, prisma: PrismaClient): Promise<LayoutResponse<T>> {
  const resolve = await makeUrlResolver(prisma);

  const pictureKeys = layout.groups.flatMap(g => g.rows.map(r => r.pictureKey).filter((k): k is string => k !== null));
  const [pictureCardUrls, logoThumbUrls] = await Promise.all([
    resolveVariantUrls(prisma, 'collection-row-pictures', pictureKeys, 'card', resolve),
    layout.brand.logoKey
      ? resolveVariantUrls(prisma, 'brand-logos', [layout.brand.logoKey], 'thumb', resolve)
      : Promise.resolve(new Map<string, string>()),
  ]);

  return {
    ...layout,
    hiddenColumns: readHiddenColumns(layout.hiddenColumns),
    brand: {
      ...layout.brand,
      logoUrl: layout.brand.logoKey
        ? (logoThumbUrls.get(layout.brand.logoKey) ?? resolve('brand-logos', layout.brand.logoKey))
        : null,
    },
    groups: layout.groups.map(g => ({
      ...g,
      rows: g.rows.map(r => ({
        ...r,
        pictureUrl: r.pictureKey
          ? (pictureCardUrls.get(r.pictureKey) ?? resolve('collection-row-pictures', r.pictureKey))
          : null,
      })),
    })),
  } as LayoutResponse<T>; // spread of a generic T with a nested override: TS does not check the exact shape
}

/**
 * Builds the export `include` for a CollectionLayout, optionally pushing a row-id
 * filter into the nested `rows` relation so Prisma only loads the requested rows
 * instead of the whole layout (large layouts with many photos can OOM the process
 * otherwise — see COLLECTION_LAYOUT_EXPORT_XLSX incident).
 */
export function buildExportInclude(rowIds?: string[]) {
  return {
    brand:  { select: { name: true, code: true, logoKey: true } },
    season: { select: { name: true, code: true, year: true } },
    groups: {
      orderBy: { order: 'asc' as const },
      include: {
        rows: {
          where: rowIds && rowIds.length > 0 ? { id: { in: rowIds } } : undefined,
          orderBy: { order: 'asc' as const },
          include: {
            vendor: { select: { id: true, name: true, nickname: true } },
            quotations: {
              orderBy: { order: 'asc' as const },
              include: { pricingParameterSet: true },
            },
          },
        },
      },
    },
  } as const;
}

const ROW_EXPORT_INCLUDE = {
  vendor: { select: { id: true, name: true, nickname: true } },
  quotations: {
    orderBy: { order: 'asc' as const },
    include: { pricingParameterSet: true },
  },
  collectionLayout: {
    select: {
      brandId: true, seasonId: true,
      brand:  { select: { name: true, code: true, logoKey: true } },
      season: { select: { name: true, code: true, year: true } },
    },
  },
} as const;

const exportRouter = router({
  /**
   * Exports a single collection layout row as an Excel file.
   *
   * @auth collection_layout:read
   * @input { rowId: string (uuid) }
   * @output { data: base64-encoded xlsx buffer, filename: string }
   */
  rowXlsx: protectedProcedure
    .use(requirePermission('collection_layout:read'))
    .use(withRateLimit('exportGeneration'))
    .input(z.object({ rowId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const row = await ctx.prisma.collectionLayoutRow.findUnique({
        where: { id: input.rowId },
        include: ROW_EXPORT_INCLUDE,
      });
      if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: 'Riga non trovata' });
      await assertBrandAccess(ctx, row.collectionLayout.brandId);

      const { collectionLayout, ...rowData } = row;
      const buffer = await buildCollectionRowXlsx(
        { brand: collectionLayout.brand, season: collectionLayout.season, row: rowData },
        ctx.prisma,
        ctx.logger,
      );
      const timeZone = await getUserTimeZone(ctx.prisma, ctx.session.user.id, ctx.logger);
      await logAudit(ctx, {
        action: 'COLLECTION_ROW_EXPORT_XLSX',
        targetType: 'CollectionLayoutRow',
        targetId: input.rowId,
        result: 'SUCCESS',
        metadata: { brandId: collectionLayout.brandId, seasonId: collectionLayout.seasonId },
      });
      return {
        data: buffer.toString('base64'),
        filename: `${collectionLayout.brand.code}-${rowData.line}-${exportTimestamp(timeZone)}.xlsx`,
      };
    }),

  /**
   * Exports a single collection layout row as a PDF file.
   *
   * @auth collection_layout:read
   * @input { rowId: string (uuid) }
   * @output { data: base64-encoded pdf buffer, filename: string }
   */
  rowPdf: protectedProcedure
    .use(requirePermission('collection_layout:read'))
    .use(withRateLimit('exportGeneration'))
    .input(z.object({ rowId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const row = await ctx.prisma.collectionLayoutRow.findUnique({
        where: { id: input.rowId },
        include: ROW_EXPORT_INCLUDE,
      });
      if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: 'Riga non trovata' });
      await assertBrandAccess(ctx, row.collectionLayout.brandId);

      const exportUser = await ctx.prisma.user.findUnique({
        where: { id: ctx.session.user.id },
        select: { firstName: true, lastName: true, username: true },
      });
      const fullName = exportUser
        ? [exportUser.firstName, exportUser.lastName].filter(Boolean).join(' ') || exportUser.username
        : ctx.session.user.username;

      const { collectionLayout, ...rowData } = row;
      const timeZone = await getUserTimeZone(ctx.prisma, ctx.session.user.id, ctx.logger);
      const buffer = await buildCollectionRowPdf(
        { brand: collectionLayout.brand, season: collectionLayout.season, row: rowData },
        ctx.prisma,
        fullName,
        new Date(),
        timeZone,
        ctx.logger,
      );
      await logAudit(ctx, {
        action: 'COLLECTION_ROW_EXPORT_PDF',
        targetType: 'CollectionLayoutRow',
        targetId: input.rowId,
        result: 'SUCCESS',
        metadata: { brandId: collectionLayout.brandId, seasonId: collectionLayout.seasonId },
      });
      return {
        data: buffer.toString('base64'),
        filename: `${collectionLayout.brand.code}-${rowData.line}-${exportTimestamp(timeZone)}.pdf`,
      };
    }),

  /**
   * Exports a full collection layout, optionally filtered to a subset of rows, as an Excel file.
   *
   * @auth collection_layout:read
   * @input { collectionLayoutId: string (uuid), rowIds?: string[] (uuid) — filter to specific rows }
   * @output { data: base64-encoded xlsx buffer, filename: string }
   */
  xlsx: protectedProcedure
    .use(requirePermission('collection_layout:read'))
    .use(withRateLimit('exportGeneration'))
    .input(z.object({
      collectionLayoutId: z.uuid(),
      rowIds: boundedArray(z.uuid(), INPUT_LIST_MAX.rows).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const layout = await ctx.prisma.collectionLayout.findUnique({
        where: { id: input.collectionLayoutId },
        include: buildExportInclude(input.rowIds),
      });
      if (!layout) throw new TRPCError({ code: 'NOT_FOUND', message: 'Layout non trovato' });
      await assertBrandAccess(ctx, layout.brandId);

      const buffer = await buildCollectionLayoutXlsx(layout, ctx.prisma, ctx.logger);
      const timeZone = await getUserTimeZone(ctx.prisma, ctx.session.user.id, ctx.logger);
      await logAudit(ctx, {
        action: 'COLLECTION_LAYOUT_EXPORT_XLSX',
        targetType: 'CollectionLayout',
        targetId: layout.id,
        result: 'SUCCESS',
        metadata: { brandId: layout.brandId, seasonId: layout.seasonId },
      });
      return {
        data: buffer.toString('base64'),
        filename: `${layout.brand.code}-${layout.season.code}-CollectionLayout-${exportTimestamp(timeZone)}.xlsx`,
      };
    }),

  /**
   * Exports a full collection layout, optionally filtered to a subset of rows, as a PDF file.
   *
   * @auth collection_layout:read
   * @input { collectionLayoutId: string (uuid), rowIds?: string[] (uuid) — filter to specific rows }
   * @output { data: base64-encoded pdf buffer, filename: string }
   */
  pdf: protectedProcedure
    .use(requirePermission('collection_layout:read'))
    .use(withRateLimit('exportGeneration'))
    .input(z.object({
      collectionLayoutId: z.uuid(),
      rowIds: boundedArray(z.uuid(), INPUT_LIST_MAX.rows).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const layout = await ctx.prisma.collectionLayout.findUnique({
        where: { id: input.collectionLayoutId },
        include: buildExportInclude(input.rowIds),
      });
      if (!layout) throw new TRPCError({ code: 'NOT_FOUND', message: 'Layout non trovato' });
      await assertBrandAccess(ctx, layout.brandId);

      const exportUser = await ctx.prisma.user.findUnique({
        where: { id: ctx.session.user.id },
        select: { firstName: true, lastName: true, username: true },
      });

      const fullName = exportUser
        ? [exportUser.firstName, exportUser.lastName].filter(Boolean).join(' ') || exportUser.username
        : ctx.session.user.username;

      const timeZone = await getUserTimeZone(ctx.prisma, ctx.session.user.id, ctx.logger);
      const buffer = await buildCollectionLayoutPdf(layout, ctx.prisma, fullName, new Date(), timeZone, ctx.logger);
      await logAudit(ctx, {
        action: 'COLLECTION_LAYOUT_EXPORT_PDF',
        targetType: 'CollectionLayout',
        targetId: layout.id,
        result: 'SUCCESS',
        metadata: { brandId: layout.brandId, seasonId: layout.seasonId },
      });
      return {
        data: buffer.toString('base64'),
        filename: `${layout.brand.code}-${layout.season.code}-CollectionLayout-${exportTimestamp(timeZone)}.pdf`,
      };
    }),
});

export const collectionLayoutRouter = router({
  /**
   * Returns the collection layout for a brand/season pair, or `null` if none exists yet.
   *
   * @auth collection_layout:read
   * @input { brandId, seasonId }
   * @output CollectionLayout with resolved pictureUrls and logoUrl, or null
   */
  get: protectedProcedure
    .use(requirePermission('collection_layout:read'))
    .input(
      z.object({
        brandId: z.uuid('Brand ID non valido'),
        seasonId: z.uuid('Season ID non valido'),
      })
    )
    .query(async ({ input, ctx }) => {
      await assertBrandAccess(ctx, input.brandId);
      const layout = await getLayout(input.brandId, input.seasonId, ctx.prisma);
      return layout ? toLayoutResponse(layout, ctx.prisma) : null;
    }),

  /**
   * Returns the collection layout for a brand/season pair, creating one if it does not exist.
   *
   * @auth collection_layout:update
   * @input { brandId, seasonId, availableGenders? }
   * @output CollectionLayout with resolved URLs
   */
  getOrCreate: protectedProcedure
    .use(requirePermission('collection_layout:update'))
    .use(withRateLimit('configMutations'))
    .input(
      z.object({
        brandId: z.uuid(),
        seasonId: z.uuid(),
        availableGenders: CollectionLayoutSettingsSchema.shape.availableGenders,
      })
    )
    .mutation(async ({ input, ctx }) => {
      await assertBrandAccess(ctx, input.brandId);
      const result = await getOrCreateLayout(input.brandId, input.seasonId, ctx.prisma, input.availableGenders);
      await logAudit(ctx, { action: 'COLLECTION_LAYOUT_GET_OR_CREATE', targetType: 'CollectionLayout', targetId: result.id, result: 'SUCCESS', metadata: { brandId: input.brandId, seasonId: input.seasonId } });
      return toLayoutResponse(result, ctx.prisma);
    }),

  /**
   * Copies a collection layout (groups, rows, and optionally quotations) from one brand/season to another.
   *
   * @auth collection_layout:update
   * @input { fromBrandId, fromSeasonId, toBrandId, toSeasonId, rows? }
   * @output The resulting target layout with resolved URLs
   */
  copyFromSeason: protectedProcedure
    .use(requirePermission('collection_layout:update'))
    .use(withRateLimit('configMutations'))
    .input(
      z.object({
        fromBrandId: z.uuid(),
        fromSeasonId: z.uuid(),
        toBrandId: z.uuid(),
        toSeasonId: z.uuid(),
        rows: boundedArray(z.object({ id: z.uuid(), copyQuotations: z.boolean() }), INPUT_LIST_MAX.rows).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      // Both brands, not just one: checking only the source would allow writing
      // to a brand that isn't yours; checking only the destination is exfiltration —
      // read another brand's collection by cloning it into your own.
      await assertBrandAccessAll(ctx, [input.fromBrandId, input.toBrandId]);

      const { layout: result, calendarCreated } = await copyFromSeason(
        input.fromBrandId,
        input.fromSeasonId,
        input.toBrandId,
        input.toSeasonId,
        ctx.prisma,
        ctx,
        input.rows ? { rows: input.rows } : undefined
      );
      if (calendarCreated) sseStore.pushToAll({ type: 'calendar-updated', seasonId: input.toSeasonId });
      await logAudit(ctx, { action: 'COLLECTION_LAYOUT_COPY_FROM_SEASON', targetType: 'CollectionLayout', targetId: result.id, result: 'SUCCESS', metadata: { fromBrandId: input.fromBrandId, fromSeasonId: input.fromSeasonId, toBrandId: input.toBrandId, toSeasonId: input.toSeasonId, rowCount: input.rows?.length } });
      return toLayoutResponse(result, ctx.prisma);
    }),

  /**
   * Updates the column visibility and display settings for a collection layout.
   *
   * @auth collection_layout:update
   * @input { collectionLayoutId, ...CollectionLayoutSettings }
   * @output { success: true }
   */
  updateSettings: protectedProcedure
    .use(requirePermission('collection_layout:update'))
    .use(withRateLimit('configMutations'))
    .input(
      z.object({
        collectionLayoutId: z.string(),
        ...CollectionLayoutSettingsSchema.shape,
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { collectionLayoutId, ...settings } = input;
      const layout = await resolveLayoutBrandAccess(ctx, collectionLayoutId);
      await updateLayoutSettings(collectionLayoutId, settings, ctx.prisma);
      await logAudit(ctx, { action: 'COLLECTION_LAYOUT_UPDATE_SETTINGS', targetType: 'CollectionLayout', targetId: collectionLayoutId, result: 'SUCCESS', metadata: { brandId: layout.brandId, seasonId: layout.seasonId, changedFields: Object.keys(settings) } });
      return { success: true };
    }),

  export: exportRouter,
  groups: groupsRouter,
  rows: rowsRouter,
});
