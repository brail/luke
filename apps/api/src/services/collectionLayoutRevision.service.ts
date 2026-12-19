import { randomUUID } from 'crypto';

import { StorageObjectNotFoundError } from '@luke/core';
import type { CreateRevisionInput } from '@luke/core';
import {
  CollectionLayoutRevision,
  CollectionGroupRevision,
  CollectionLayoutRowRevision,
  Prisma,
  PrismaClient,
} from '@luke/db';

import { imageFetchLimiter } from '../lib/export/concurrency.js';
import { PERSON_REFERENCE_SELECT } from '../lib/personReference.js';

import { inLayoutTransaction } from './collectionLayout.service.js';

// ─── Return types ─────────────────────────────────────────────────────────────

/** The author of a revision as its pages show it: the name, nothing that identifies the account. */
export type RevisionAuthor = { firstName: string; lastName: string };

/** The person reference narrowed to `RevisionAuthor`. */
const REVISION_AUTHOR = {
  select: { firstName: PERSON_REFERENCE_SELECT.firstName, lastName: PERSON_REFERENCE_SELECT.lastName },
} as const;
const REVISION_OMIT = { createdByUserId: true } as const;

/**
 * What a full revision carries: its author, its snapshot, and its layout's brand and season — the
 * revision page prices the snapshot with those, not with the brand and season the header shows.
 */
const REVISION_DETAIL_INCLUDE = {
  createdBy: REVISION_AUTHOR,
  collectionLayout: { select: { brandId: true, seasonId: true } },
  groups: {
    include: {
      rows: {
        include: { quotationRevisions: { orderBy: { order: 'asc' } } },
        orderBy: { order: 'asc' },
      },
    },
    orderBy: { order: 'asc' },
  },
} as const;

export type RevisionSummary = Pick<
  CollectionLayoutRevision,
  'id' | 'revisionNumber' | 'revisionTypeValue' | 'cause' | 'milestoneId' | 'notes' | 'createdAt'
> & {
  createdBy: RevisionAuthor;
  rowCount: number;
};

export type QuotationRevisionData = {
  id: string;
  order: number;
  pricingParameterSetId: string | null;
  pricingParameterSetName: string | null;
  retailPrice: number | null;
  supplierQuotation: number | null;
  notes: string | null;
  sku: number | null;
};

export type RowRevisionData = CollectionLayoutRowRevision & {
  quotationRevisions: QuotationRevisionData[];
};

export type GroupRevisionData = CollectionGroupRevision & {
  rows: RowRevisionData[];
};

// Without `createdByUserId`: no reader takes the author's id from a revision response.
export type RevisionDetail = Omit<CollectionLayoutRevision, 'createdByUserId'> & {
  createdBy: RevisionAuthor;
  collectionLayout: { brandId: string; seasonId: string };
  groups: GroupRevisionData[];
};

export type CollectionLayoutAsOfRevision = {
  revision: RevisionSummary;
  groups: GroupRevisionData[];
};

// ─── createRevision ───────────────────────────────────────────────────────────

/**
 * Snapshots the current collection layout as a new revision, read under the layout's lock after
 * marking every row revised, which holds them, so the rows it marks are the ones it recorded
 * (#249). Photos are copied to the immutable bucket before the transaction to keep it short; only
 * those of rows created or changed after the last copy pass are copied inside it.
 *
 * A row whose photo object is gone from live storage is snapshotted without a photo and reported
 * in `missingPhotoRowIds`, for the caller to record: the row cannot be copied as it was loaded,
 * and failing the whole revision over it would block every later one too — provided the storage
 * served at least one other photo of the layout. Otherwise, and on any other copy failure, the
 * revision fails, so it is retried rather than recorded short.
 *
 * @param copyPhoto - Callback that copies a photo by source key and returns the new key; it throws
 *   `StorageObjectNotFoundError` when the source is gone.
 * @returns The created revision with all groups, rows, and quotation snapshots, and the rows whose
 *   photo was gone.
 */
export async function createRevision(
  input: CreateRevisionInput,
  userId: string,
  copyPhoto: (sourceKey: string) => Promise<string>,
  prisma: PrismaClient,
): Promise<{ revision: RevisionDetail; missingPhotoRowIds: string[] }> {
  // Photos are copied outside the transaction, a bounded number at a time (each copy holds its photo
  // in memory), from the keys the rows hold now; orphan files if the transaction fails are acceptable
  // (sha256 dedup: only unreferenced bytes in the bucket). Source key → copied key, null when gone.
  const photoCopies = new Map<string, string | null>();
  const limit = imageFetchLimiter();
  // Copies `keys`, none of them in `photoCopies` yet.
  const copyPhotos = (keys: string[]) => Promise.all(
    [...new Set(keys)].map(key => limit(async () => {
      try {
        photoCopies.set(key, await copyPhoto(key));
      } catch (err) {
        if (err instanceof StorageObjectNotFoundError) {
          photoCopies.set(key, null);
          return;
        }
        limit.clearQueue(); // the revision fails: start no further copies
        throw err;
      }
    })),
  );
  // Again until a read finds nothing new: photos changed during a long copy are caught here, so
  // what is left for inside the lock is the change of the last moment.
  // ponytail: three passes; a layout whose photos change faster copies the rest under the lock.
  for (let pass = 0; pass < 3; pass++) {
    const current = await prisma.collectionLayoutRow.findMany({
      where: { collectionLayoutId: input.collectionLayoutId, pictureKey: { not: null } },
      select: { pictureKey: true },
    });
    const fresh = current.flatMap(r => (r.pictureKey && !photoCopies.has(r.pictureKey) ? [r.pictureKey] : []));
    if (fresh.length === 0) break;
    await copyPhotos(fresh);
  }

  // Under the layout lock (#249): a revision marks every row revised, so it is a multi-row writer;
  // the lock also serializes revisions of the layout, so two cannot take the same number (under READ
  // COMMITTED the `_max` read alone holds nothing). A 2000-row layout takes about 1 s.
  return inLayoutTransaction(prisma, input.collectionLayoutId, { exemption: 'revision' }, async tx => {
    // Mark the rows revised first: the update holds each of them until the commit, so the snapshot
    // read below is what each stamped row holds. A concurrent single-row save either committed before
    // it or waits for the commit; a row creator waits on the layout lock.
    await tx.collectionLayoutRow.updateMany({
      where: { collectionLayoutId: input.collectionLayoutId },
      data: { lastRevisedAt: new Date() },
    });
    const layout = await tx.collectionLayout.findUniqueOrThrow({
      where: { id: input.collectionLayoutId },
      include: {
        groups: {
          include: {
            rows: {
              include: {
                vendor: { select: { id: true, name: true, nickname: true } },
                phase: { select: { value: true } },
                quotations: {
                  include: { pricingParameterSet: { select: { id: true, name: true } } },
                  orderBy: { order: 'asc' },
                },
              },
              orderBy: { order: 'asc' },
            },
          },
          orderBy: { order: 'asc' },
        },
      },
    });
    const allRows = layout.groups.flatMap(g => g.rows);

    // Rows created, or whose photo changed, since the last copy pass: copied here, under the lock
    // and within its timeout (`LAYOUT_LOCK_TIMEOUT_MS`); usually none.
    await copyPhotos(allRows.flatMap(r => (r.pictureKey && !photoCopies.has(r.pictureKey) ? [r.pictureKey] : [])));
    const copyOf = (row: { pictureKey: string | null }) => (row.pictureKey ? photoCopies.get(row.pictureKey) ?? null : null);
    const missingPhotoRowIds = allRows.filter(r => r.pictureKey && !copyOf(r)).map(r => r.id);
    // Absence is believed only from a storage that served at least one photo of this layout: one
    // that serves none is more likely looking in the wrong place (an empty volume, a new bucket) than
    // to have lost every photo, and a revision recorded then would stay without them for good.
    if (missingPhotoRowIds.length > 0 && !allRows.some(copyOf)) {
      throw new Error(
        `No photo of layout ${input.collectionLayoutId} could be read from storage (${missingPhotoRowIds.length} rows); not recording a revision without them`,
      );
    }

    // Next revision number (0-indexed)
    const aggregate = await tx.collectionLayoutRevision.aggregate({
      where: { collectionLayoutId: input.collectionLayoutId },
      _max: { revisionNumber: true },
    });
    const nextRevisionNumber = (aggregate._max.revisionNumber ?? -1) + 1;

    // Create revision header
    const revision = await tx.collectionLayoutRevision.create({
      data: {
        collectionLayoutId: input.collectionLayoutId,
        revisionNumber: nextRevisionNumber,
        revisionTypeValue: input.revisionTypeValue,
        cause: input.cause,
        milestoneId: input.milestoneId ?? null,
        notes: input.notes ?? null,
        createdByUserId: userId,
      },
    });

    // Snapshot every group, row and quotation — revisions always cover the full layout. Ids are
    // generated here because each level's rows need their parent's id.
    const groups = layout.groups.map(group => ({ id: randomUUID(), group }));
    const rows = groups.flatMap(({ id, group }) =>
      group.rows.map(row => ({ id: randomUUID(), sourceGroupRevisionId: id, row })),
    );

    await tx.collectionGroupRevision.createMany({
      data: groups.map(({ id, group }) => ({
        id,
        revisionId: revision.id,
        sourceGroupId: group.id,
        name: group.name,
        order: group.order,
        skuBudget: group.skuBudget,
      })),
    });
    await tx.collectionLayoutRowRevision.createMany({
      data: rows.map(({ id, sourceGroupRevisionId, row }) => ({
        id,
        revisionId: revision.id,
        sourceGroupRevisionId,
        sourceRowId: row.id,
        wasDeleted: false,
        gender: row.gender,
        vendorId: row.vendorId,
        vendorName: row.vendor?.nickname ?? row.vendor?.name ?? null,
        line: row.line,
        article: row.article,
        status: row.status,
        skuForecast: row.skuForecast,
        qtyForecast: row.qtyForecast,
        productCategory: row.productCategory,
        strategy: row.strategy,
        styleStatus: row.styleStatus,
        progress: row.phase?.value ?? null,
        designer: row.designer,
        pictureKey: copyOf(row),
        styleNotes: row.styleNotes,
        materialNotes: row.materialNotes,
        colorNotes: row.colorNotes,
        toolingNotes: row.toolingNotes,
        toolingQuotation: row.toolingQuotation,
        pricePositioning: row.pricePositioning,
        order: row.order,
      })),
    });
    await tx.collectionRowQuotationRevision.createMany({
      data: rows.flatMap(({ id, row }) =>
        row.quotations.map(quotation => ({
          rowRevisionId: id,
          order: quotation.order,
          pricingParameterSetId: quotation.pricingParameterSetId,
          pricingParameterSetName: quotation.pricingParameterSet?.name ?? null,
          retailPrice: quotation.retailPrice,
          supplierQuotation: quotation.supplierQuotation,
          notes: quotation.notes,
          sku: quotation.sku,
        })),
      ),
    });

    // Return full revision detail
    const revisionDetail = await tx.collectionLayoutRevision.findUniqueOrThrow({
      where: { id: revision.id },
      omit: REVISION_OMIT,
      include: REVISION_DETAIL_INCLUDE,
    });
    return { revision: revisionDetail, missingPhotoRowIds };
  });
}

// ─── listRevisions ────────────────────────────────────────────────────────────

/**
 * Lists all revisions for a collection layout in descending revision number order.
 *
 * @returns Lightweight revision summaries including row count and creator info.
 */
export async function listRevisions(
  collectionLayoutId: string,
  prisma: PrismaClient,
): Promise<RevisionSummary[]> {
  const revisions = await prisma.collectionLayoutRevision.findMany({
    where: { collectionLayoutId },
    include: {
      createdBy: REVISION_AUTHOR,
      rowRevisions: { select: { id: true } },
    },
    orderBy: { revisionNumber: 'desc' },
  });

  return revisions.map(r => ({
    id: r.id,
    revisionNumber: r.revisionNumber,
    revisionTypeValue: r.revisionTypeValue,
    cause: r.cause,
    milestoneId: r.milestoneId,
    notes: r.notes,
    createdAt: r.createdAt,
    createdBy: r.createdBy,
    rowCount: r.rowRevisions.length,
  }));
}

// ─── getRevisionDetail ────────────────────────────────────────────────────────

/**
 * Fetches a single revision with its full group/row/quotation snapshot.
 *
 * @throws Prisma NotFoundError if the revision does not exist.
 */
export async function getRevisionDetail(
  revisionId: string,
  prisma: PrismaClient,
): Promise<RevisionDetail> {
  return prisma.collectionLayoutRevision.findUniqueOrThrow({
    where: { id: revisionId },
    omit: REVISION_OMIT,
    include: REVISION_DETAIL_INCLUDE,
  }) as unknown as Promise<RevisionDetail>;
}

// ─── getLayoutAsOfRevision ────────────────────────────────────────────────────

/**
 * Reconstructs the layout state as it appeared at a specific revision by applying a
 * "latest snapshot ≤ target revision number" strategy via raw SQL. Deleted rows are excluded.
 *
 * @returns The target revision summary plus the reconstructed group/row structure.
 */
export async function getLayoutAsOfRevision(
  collectionLayoutId: string,
  revisionId: string,
  prisma: PrismaClient,
): Promise<CollectionLayoutAsOfRevision> {
  // Resolve target revision number
  const targetRevision = await prisma.collectionLayoutRevision.findUniqueOrThrow({
    where: { id: revisionId },
    include: {
      createdBy: REVISION_AUTHOR,
      rowRevisions: { select: { id: true } },
    },
  });

  // Backward lookup: for each sourceRowId, find the most recent revision ≤ target.
  // JOIN on collection_group_revisions to carry sourceGroupId directly — rows from
  // earlier revisions have a sourceGroupRevisionId that belongs to a different revision,
  // so we cannot look it up from the target revision's group map alone.
  // Raw SQL exemption (CLAUDE.md Stack Constraints): DISTINCT ON + json_agg(...) FILTER
  // has no Prisma ORM equivalent. Uses the safe Prisma.sql tagged template (parameterized),
  // never $queryRawUnsafe.
  const rowRevisions = await prisma.$queryRaw<(CollectionLayoutRowRevision & { source_group_id: string; quotations_json: string })[]>(
    Prisma.sql`
      SELECT DISTINCT ON (rr."sourceRowId")
        rr.*,
        grv."sourceGroupId" AS source_group_id,
        COALESCE(
          json_agg(q.* ORDER BY q.order) FILTER (WHERE q.id IS NOT NULL),
          '[]'::json
        )::text AS quotations_json
      FROM collection_layout_row_revisions rr
      JOIN collection_layout_revisions r ON rr."revisionId" = r.id
      JOIN collection_group_revisions grv ON rr."sourceGroupRevisionId" = grv.id
      LEFT JOIN collection_row_quotation_revisions q ON q."rowRevisionId" = rr.id
      WHERE r."collectionLayoutId" = ${collectionLayoutId}
        AND r."revisionNumber" <= ${targetRevision.revisionNumber}
      GROUP BY rr.id, r."revisionNumber", grv."sourceGroupId"
      ORDER BY rr."sourceRowId", r."revisionNumber" DESC
    `,
  );

  // Filter out rows that were deleted at the latest snapshot
  const liveRowRevisions = rowRevisions.filter(r => !r.wasDeleted);

  // Hydrate quotationRevisions from json
  const hydratedRows: (RowRevisionData & { source_group_id: string })[] = liveRowRevisions.map(r => ({
    ...r,
    quotationRevisions: JSON.parse((r as unknown as { quotations_json: string }).quotations_json) as QuotationRevisionData[],
  }));

  // Fetch group revisions for the target revision (as structural scaffold)
  const groups = await prisma.collectionGroupRevision.findMany({
    where: { revisionId },
    orderBy: { order: 'asc' },
  });

  // Bucket rows by sourceGroupId — available directly from the JOIN, works across revisions
  const rowsBySourceGroupId = new Map<string, RowRevisionData[]>();
  for (const row of hydratedRows) {
    const key = row.source_group_id;
    if (!rowsBySourceGroupId.has(key)) rowsBySourceGroupId.set(key, []);
    rowsBySourceGroupId.get(key)!.push(row);
  }

  const groupsWithRows: GroupRevisionData[] = groups.map(g => ({
    ...g,
    rows: rowsBySourceGroupId.get(g.sourceGroupId) ?? [],
  }));

  return {
    revision: {
      id: targetRevision.id,
      revisionNumber: targetRevision.revisionNumber,
      revisionTypeValue: targetRevision.revisionTypeValue,
      cause: targetRevision.cause,
      milestoneId: targetRevision.milestoneId,
      notes: targetRevision.notes,
      createdAt: targetRevision.createdAt,
      createdBy: targetRevision.createdBy,
      rowCount: targetRevision.rowRevisions.length,
    },
    groups: groupsWithRows,
  };
}
