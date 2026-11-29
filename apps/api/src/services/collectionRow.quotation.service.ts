/**
 * Quotation service for collection layout rows.
 * Each row can have N quotations, each linked to a pricing parameter set.
 */

import { TRPCError } from '@trpc/server';

import type { CollectionRowQuotationDraft } from '@luke/core';
import type { CollectionRowQuotation, Prisma, PricingParameterSet } from '@luke/db';

import { FOREIGN_KEYS, refuseOnForeignKey } from '../lib/error.js';

export type QuotationWithParamSet = CollectionRowQuotation & {
  pricingParameterSet: PricingParameterSet | null;
};

const QUOTATION_INCLUDE = {
  pricingParameterSet: true,
} as const;

// One answer for both ways a set can be unusable: never in scope, or deleted since it was chosen.
function paramSetOutOfScope(): TRPCError {
  return new TRPCError({
    code: 'BAD_REQUEST',
    message: 'Il set di parametri non esiste più o non appartiene al brand/stagione corrente',
  });
}

/**
 * Ensures every referenced pricing parameter set belongs to the row's brand+season (`syncRowQuotations`).
 * No-op if `paramSetIds` is empty.
 *
 * @throws {TRPCError} BAD_REQUEST if any id doesn't belong to `layout`'s brand/season (including a
 *   non-existent id).
 */
async function assertParamSetsInScope(
  paramSetIds: string[],
  layout: { brandId: string; seasonId: string },
  prisma: Prisma.TransactionClient
): Promise<void> {
  if (paramSetIds.length === 0) return;
  const paramSets = await prisma.pricingParameterSet.findMany({
    where: { id: { in: paramSetIds } },
    select: { id: true, brandId: true, seasonId: true },
  });
  const validIds = new Set(
    paramSets.filter(ps => ps.brandId === layout.brandId && ps.seasonId === layout.seasonId).map(ps => ps.id)
  );
  if (paramSetIds.some(id => !validIds.has(id))) {
    throw paramSetOutOfScope();
  }
}

/** Result of `syncRowQuotations` — the router needs the actual touched records/ids (not just
 * counts) to log one audit entry per quotation. */
export interface QuotationSyncResult {
  created: QuotationWithParamSet[];
  updated: QuotationWithParamSet[];
  deletedIds: string[];
}

/**
 * Reconciles a row's quotations against a client-submitted desired list, in one pass: any DB
 * quotation whose id isn't in `drafts` is deleted, any draft without an `id` is created, any draft
 * with an `id` matching an existing quotation is updated. Used by the row drawer's buffered save
 * (`rowsRouter.create`/`update`), so quotations commit only with the row.
 *
 * No internal `$transaction` — the caller already holds one open (row create/update transaction)
 * and passes its `tx` here; opening a nested transaction isn't supported/needed.
 *
 * @param layoutScope - Brand/season of the row's layout, resolved by the caller (already needed
 *   there for the brand-access guard) instead of a redundant row `findUnique` here.
 * @throws {TRPCError} BAD_REQUEST if a draft's `id` doesn't belong to this row (stale/foreign id —
 *   silently treating it as "new" would orphan the original and create a duplicate instead of
 *   surfacing the conflict), or if a `pricingParameterSetId` doesn't belong to the row's brand/season.
 */
export async function syncRowQuotations(
  rowId: string,
  drafts: CollectionRowQuotationDraft[],
  layoutScope: { brandId: string; seasonId: string },
  prisma: Prisma.TransactionClient
): Promise<QuotationSyncResult> {
  const existing = await prisma.collectionRowQuotation.findMany({
    where: { rowId },
    select: { id: true },
  });
  const existingIds = new Set(existing.map(e => e.id));

  for (const draft of drafts) {
    if (draft.id && !existingIds.has(draft.id)) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Quotazione non trovata per questa riga' });
    }
  }

  const paramSetIds = [...new Set(drafts.map(d => d.pricingParameterSetId).filter((id): id is string => !!id))];
  await assertParamSetsInScope(paramSetIds, layoutScope, prisma);

  const submittedIds = new Set(drafts.filter(d => d.id).map(d => d.id!));
  const deletedIds = [...existingIds].filter(id => !submittedIds.has(id));

  // deleteMany and the per-draft writes touch disjoint sets of rows (`deletedIds` is the complement
  // of `submittedIds`) — run in parallel instead of in sequence. The parameter-set check above goes
  // stale only if a set is deleted before the commit: the database refuses a set in use, so a write
  // that loses that race meets the foreign key, and gets the check's answer instead of a 500.
  const [, writes] = await refuseOnForeignKey(FOREIGN_KEYS.quotationParameterSet, paramSetOutOfScope, () => Promise.all([
    deletedIds.length > 0
      ? prisma.collectionRowQuotation.deleteMany({ where: { id: { in: deletedIds }, rowId } })
      : Promise.resolve(undefined),
    Promise.all(
      drafts.map(async (draft, index) => {
        const data = {
          order: index,
          pricingParameterSetId: draft.pricingParameterSetId ?? null,
          retailPrice: draft.retailPrice ?? null,
          supplierQuotation: draft.supplierQuotation ?? null,
          notes: draft.notes ?? null,
          sku: draft.sku ?? null,
        };
        return draft.id
          ? { kind: 'updated' as const, quotation: (await prisma.collectionRowQuotation.update({
              where: { id: draft.id },
              data,
              include: QUOTATION_INCLUDE,
            })) as QuotationWithParamSet }
          : { kind: 'created' as const, quotation: (await prisma.collectionRowQuotation.create({
              data: { rowId, ...data },
              include: QUOTATION_INCLUDE,
            })) as QuotationWithParamSet };
      })
    ),
  ]));

  return {
    created: writes.filter(w => w.kind === 'created').map(w => w.quotation),
    updated: writes.filter(w => w.kind === 'updated').map(w => w.quotation),
    deletedIds,
  };
}
