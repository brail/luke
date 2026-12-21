/**
 * Collection Layout service — CRUD for collection layouts, groups, and rows scoped to brand+season.
 * All exported functions receive PrismaClient as their last argument.
 * Errors are surfaced as TRPCError with codes NOT_FOUND, CONFLICT, or BAD_REQUEST.
 */

import { randomUUID } from 'crypto';

import { TRPCError } from '@trpc/server';

import {
  CollectionColumnKeySchema,
  CollectionLayoutSettingsSchema,
  markedLabel,
  type CollectionColumnKey,
  type CollectionGender,
  type CollectionLayoutSettings,
  type CollectionGroupInput,
  type CollectionLayoutRowInput,
  type CollectionCatalogType,
} from '@luke/core';
import { Prisma } from '@luke/db';
import type {
  PrismaClient,
  Brand,
  CollectionLayout,
  CollectionGroup,
  CollectionLayoutRow,
  CollectionRowQuotation,
  PricingParameterSet,
} from '@luke/db';

import {
  FOREIGN_KEYS,
  isForeignKeyViolation,
  isUniqueViolation,
  refuseOnForeignKey,
  refuseOnRetiredPhase,
  RETIRED_PHASE_CHOSEN,
} from '../lib/error.js';
import { filesNoLongerNamed, type StoredFile } from '../storage/storedFileCleanup.js';

import { exemptTransaction, guardedOrExempt, guardedTransaction, layoutGuard, type GuardedTx, type LayoutEditor } from './editLock.service.js';
import { resolveDefaultPlanningGroupId } from './seasonCalendar.service.js';

import type { AuditContext } from '../lib/auditLog.js';

/** The signed-in writer: the actor of the lock checks and of the audit rows these writes make. */
type ActorContext = AuditContext & { session: { user: { id: string } } };

// ─────────────────────────────────────────────────────────────────
// Enriched return type
// ─────────────────────────────────────────────────────────────────

export type QuotationWithParamSet = CollectionRowQuotation & {
  pricingParameterSet: PricingParameterSet | null;
};

export type RowWithVendor = CollectionLayoutRow & {
  // Derived from the select, so the casts in `getLayout` cannot hide a field the select drops.
  vendor: Prisma.CollectionLayoutRowGetPayload<{ include: typeof ROW_VENDOR_INCLUDE }>['vendor'];
  quotations: QuotationWithParamSet[];
  pictureUrl?: string | null;
};

/**
 * The foreign key's answer to a row write naming a planning group deleted since the scope check.
 */
function rethrowPlanningGroupGone(err: unknown): never {
  if (isForeignKeyViolation(err, FOREIGN_KEYS.rowPlanningGroup)) {
    throw new TRPCError({ code: 'CONFLICT', message: 'Il gruppo di pianificazione non esiste più: riprova' });
  }
  throw err;
}

/**
 * Verifies a planning group belongs to the same brand+season as a collection layout.
 *
 * @throws {TRPCError} NOT_FOUND if the layout or planning group does not exist.
 * @throws {TRPCError} BAD_REQUEST if they belong to a different brand/season.
 */
async function assertPlanningGroupInLayoutScope(
  layoutId: string,
  planningGroupId: string,
  prisma: PrismaClient | Prisma.TransactionClient
): Promise<void> {
  const [layout, planningGroup] = await Promise.all([
    prisma.collectionLayout.findUniqueOrThrow({
      where: { id: layoutId },
      select: { brandId: true, seasonId: true },
    }),
    prisma.planningGroup.findUnique({
      where: { id: planningGroupId },
      select: { calendar: { select: { brandId: true, seasonId: true } } },
    }),
  ]);
  if (!planningGroup) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Gruppo di pianificazione destinazione non trovato' });
  }
  if (planningGroup.calendar.brandId !== layout.brandId || planningGroup.calendar.seasonId !== layout.seasonId) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Il gruppo di pianificazione appartiene a una stagione diversa',
    });
  }
}

export type CollectionLayoutWithRelations = CollectionLayout & {
  brand: Pick<Brand, 'name' | 'code' | 'logoKey'>;
  groups: (CollectionGroup & {
    rows: RowWithVendor[];
  })[];
  rows: RowWithVendor[];
};

// ─────────────────────────────────────────────────────────────────
// Common include clause
// ─────────────────────────────────────────────────────────────────

const ROW_VENDOR_INCLUDE = {
  // `moqPerColor` feeds Control's cluster MOQ coverage. Exposing it here relies on every role
  // holding `collection_layout:read` also holding `vendors:read` (`collection layout payload` in
  // packages/core/src/auth/__tests__/permissions.test.ts).
  vendor: {
    select: { id: true, name: true, nickname: true, moqPerColor: true, enabledParameterSets: { select: { id: true } } },
  },
  quotations: {
    orderBy: { order: 'asc' as const },
    include: { pricingParameterSet: true },
  },
} as const;

const LAYOUT_INCLUDE = {
  brand: { select: { name: true, code: true, logoKey: true } },
  groups: {
    orderBy: { order: 'asc' as const },
    include: {
      rows: {
        orderBy: { order: 'asc' as const },
        include: ROW_VENDOR_INCLUDE,
      },
    },
  },
  rows: {
    orderBy: { order: 'asc' as const },
    include: ROW_VENDOR_INCLUDE,
  },
} as const;

// ─────────────────────────────────────────────────────────────────
// Collection Layout
// ─────────────────────────────────────────────────────────────────

/**
 * Fetches the collection layout for a brand+season combination, including all groups,
 * rows, vendor info, and quotations ordered by their display order.
 *
 * @returns The layout with relations, or null if not yet created.
 */
export async function getLayout(
  brandId: string,
  seasonId: string,
  prisma: PrismaClient
): Promise<CollectionLayoutWithRelations | null> {
  return prisma.collectionLayout.findUnique({
    where: { brandId_seasonId: { brandId, seasonId } },
    include: LAYOUT_INCLUDE,
  }) as Promise<CollectionLayoutWithRelations | null>;
}

/**
 * Returns the existing collection layout for a brand+season, or creates an empty one
 * if none exists yet.
 *
 * @param availableGenders - Optional gender filter to set on creation.
 */
export async function getOrCreateLayout(
  brandId: string,
  seasonId: string,
  prisma: PrismaClient,
  availableGenders?: CollectionGender[]
): Promise<CollectionLayoutWithRelations> {
  return prisma.collectionLayout.upsert({
    where: { brandId_seasonId: { brandId, seasonId } },
    create: {
      brandId,
      seasonId,
      ...(availableGenders && { availableGenders }),
    },
    update: {},
    include: LAYOUT_INCLUDE,
  }) as Promise<CollectionLayoutWithRelations>;
}

/**
 * A stored `hiddenColumns` as the settings schema allows it, keeping what it can: keys of columns
 * that no longer exist and repeats are dropped, so removing a column needs no data migration. Reads
 * as `null` (the defaults) when what is left still breaks the schema (more columns visible than the
 * maximum), and for anything but an array (SQL NULL, JSON null).
 *
 * Adding a column is not covered: a saved list at the maximum would then leave one column too many
 * visible and read as the defaults. A new column ships with a migration that adds its key to the
 * saved lists (hidden), or with that reset accepted.
 */
export function readHiddenColumns(stored: Prisma.JsonValue | null): CollectionColumnKey[] | null {
  if (!Array.isArray(stored)) return null;
  const known = stored.filter((key): key is CollectionColumnKey => CollectionColumnKeySchema.safeParse(key).success);
  return CollectionLayoutSettingsSchema.shape.hiddenColumns.safeParse([...new Set(known)]).data ?? null;
}

type RowCopySelection = { id: string; copyQuotations: boolean };

/** How long a copy may take before it is abandoned: the bulk inserts of 1000 rows × 2 quotations take well under it. */
const COPY_TIMEOUT_MS = 30_000;

/** A source quotation, with what its parameter set tells about its amounts. */
type SourceQuotation = CollectionRowQuotation & {
  pricingParameterSet: Pick<PricingParameterSet, 'name' | 'purchaseCurrency' | 'sellingCurrency'> | null;
};

/** A parameter set of the target brand+season. */
type TargetSet = Pick<PricingParameterSet, 'id' | 'purchaseCurrency' | 'sellingCurrency'>;

/**
 * A quotation copied into `rowId`: onto the target set of the same name, else none, each amount kept
 * only where that set keeps its currency (100 USD never becomes 100 EUR); with no set, as it was. Pure.
 */
export function copiedQuotation(q: SourceQuotation, rowId: string, targetSets: Map<string, TargetSet>) {
  const { id: _id, rowId: _rowId, createdAt: _ca, updatedAt: _ua, pricingParameterSet: sourceSet, ...data } = q;
  if (!sourceSet) return { ...data, rowId };
  const targetSet = targetSets.get(sourceSet.name);
  return {
    ...data,
    rowId,
    pricingParameterSetId: targetSet?.id ?? null,
    supplierQuotation: targetSet?.purchaseCurrency === sourceSet.purchaseCurrency ? q.supplierQuotation : null,
    retailPrice: targetSet?.sellingCurrency === sourceSet.sellingCurrency ? q.retailPrice : null,
  };
}

/**
 * The answer to a copy the database refused, or `null` to rethrow: a target planning group or
 * parameter set deleted while it ran (the transaction rolls back whole), or the time limit.
 */
export function copyFailure(err: unknown): TRPCError | null {
  if (
    isForeignKeyViolation(err, FOREIGN_KEYS.rowPlanningGroup, FOREIGN_KEYS.quotationParameterSet)
  ) {
    return new TRPCError({
      code: 'CONFLICT',
      message: 'Un gruppo di pianificazione o un set di parametri della stagione di destinazione è cambiato durante la copia: riprova',
    });
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2028') {
    // Any transaction failure Prisma reports as P2028: the time limit, or no connection to start it in.
    return new TRPCError({ code: 'TIMEOUT', message: 'Il database non ha completato la copia in tempo, che è stata annullata: riprova' });
  }
  return null;
}

/**
 * The layout a copy fills, holding the check until the copy commits. An existing layout is locked
 * first: a group's foreign key check waits on this lock, so an empty layout stays empty, and a
 * concurrent copy finds what this one wrote. With no layout, the unique (brand, season) decides
 * between concurrent creations, and only this insert's refusal means it.
 * Raw SQL exception: a row lock, which the ORM cannot express, inside an interactive transaction.
 *
 * The caller checked the edit lock of `checkedId`, the target layout it read before the transaction
 * (`assertUnlocked`, first): a layout found here under another id was not checked, and is refused.
 *
 * @throws {TRPCError} CONFLICT if the layout has content, is not the one checked, or was created
 *   meanwhile; NOT_FOUND if the brand or season does not exist.
 */
async function copyTarget(
  tx: Prisma.TransactionClient,
  brandId: string,
  seasonId: string,
  settings: Pick<Prisma.CollectionLayoutUncheckedCreateInput, 'availableGenders'> & {
    hiddenColumns: CollectionColumnKey[] | typeof Prisma.DbNull;
  },
  checkedId: string | undefined
): Promise<{ id: string }> {
  const [existing] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT id FROM collection_layouts WHERE "brandId" = ${brandId} AND "seasonId" = ${seasonId} FOR UPDATE
  `);
  if (existing) {
    if (existing.id !== checkedId) {
      throw new TRPCError({ code: 'CONFLICT', message: 'Il collection layout di destinazione è cambiato durante la copia: riprova' });
    }
    // Every row belongs to a group: no group, no rows.
    if (await tx.collectionGroup.count({ where: { collectionLayoutId: existing.id } }) > 0) {
      throw new TRPCError({ code: 'CONFLICT', message: 'Il collection layout di questo brand/stagione contiene già gruppi o righe' });
    }
    return tx.collectionLayout.update({ where: { id: existing.id }, data: settings, select: { id: true } });
  }
  return tx.collectionLayout
    .create({ data: { brandId, seasonId, ...settings }, select: { id: true } })
    .catch((err: unknown) => {
      if (isUniqueViolation(err, 'collection_layouts_brandId_seasonId_key')) {
        throw new TRPCError({ code: 'CONFLICT', message: 'Esiste già un collection layout per questo brand/stagione' });
      }
      if (isForeignKeyViolation(err, FOREIGN_KEYS.layoutBrand, FOREIGN_KEYS.layoutSeason)) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Brand o stagione di destinazione non trovati' });
      }
      throw err;
    });
}

/**
 * Copies a collection layout from one brand+season to another, into the target's own references:
 * a row goes to the target calendar's planning group of the same name, else its default group; a
 * quotation to the target parameter set of the same name (`copiedQuotation`). Rows arrive neither
 * completed nor revised, with no phase and no photo; hidden columns come along, SKU budgets do not —
 * they are the new season's targets. An existing target layout with no groups is filled, taking the
 * source's genders and hidden columns. Optionally restricts which rows are copied and whether their
 * quotations are included.
 *
 * @param audit - The writer: the actor of the target's edit lock check and of the `SEASON_CALENDAR_CREATE`
 *   row, written in the copy's transaction when a row needs the target's default group and the target
 *   season has no calendar yet (#327).
 * @param options - When provided, only the listed row IDs are copied; each entry controls quotation copy.
 * @throws {TRPCError} NOT_FOUND if the source layout does not exist.
 * @throws {TRPCError} BAD_REQUEST if the selection is empty, repeats a row, or names a row the source lacks.
 * @throws {TRPCError} CONFLICT if the target layout has content (`copyTarget`), or a target reference
 *   changed during the copy (`copyFailure`).
 * @throws {TRPCError} TIMEOUT if the copy runs past `COPY_TIMEOUT_MS`.
 */
export async function copyFromSeason(
  fromBrandId: string,
  fromSeasonId: string,
  toBrandId: string,
  toSeasonId: string,
  prisma: PrismaClient,
  audit: ActorContext,
  options?: { rows: RowCopySelection[] }
): Promise<{ layout: CollectionLayoutWithRelations; calendarCreated: boolean }> {
  const rowMap = options
    ? new Map(options.rows.map(r => [r.id, r.copyQuotations]))
    : null;
  const source = await prisma.collectionLayout.findUnique({
    where: { brandId_seasonId: { brandId: fromBrandId, seasonId: fromSeasonId } },
    select: {
      availableGenders: true,
      hiddenColumns: true,
      groups: {
        orderBy: { order: 'asc' },
        select: {
          name: true,
          order: true,
          rows: {
            // Only the rows chosen, when a selection is given.
            where: rowMap ? { id: { in: [...rowMap.keys()] } } : undefined,
            orderBy: { order: 'asc' },
            include: {
              planningGroup: { select: { name: true, isDefault: true } },
              quotations: {
                orderBy: { order: 'asc' },
                include: { pricingParameterSet: { select: { name: true, purchaseCurrency: true, sellingCurrency: true } } },
              },
            },
          },
        },
      },
    },
  });

  if (!source) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Collection layout di partenza non trovato',
    });
  }

  // An empty selection, or an id outside the source, would report a partial or empty copy as a
  // success, and a retry of a partial one would then meet the CONFLICT below; a repeated id would
  // let the last entry silently decide its quotations.
  if (options && rowMap) {
    const found = source.groups.reduce((n, g) => n + g.rows.length, 0);
    if (rowMap.size === 0 || rowMap.size !== options.rows.length || found !== rowMap.size) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'La selezione deve contenere righe distinte del layout di partenza',
      });
    }
  }

  // Ids chosen here so groups, rows and quotations go in three bulk inserts rather than one per record.
  const groups = source.groups
    .map(g => ({ id: randomUUID(), name: g.name, order: g.order, rows: g.rows }))
    .filter(g => g.rows.length > 0);
  const rows = groups.flatMap(g => g.rows.map(row => ({ id: randomUUID(), groupId: g.id, source: row })));
  const hiddenColumns = readHiddenColumns(source.hiddenColumns);

  // The target's id, for its edit lock check, which comes first in the transaction (#305); `copyTarget`
  // refuses a layout found there under another id, or found where none was read.
  const checked = await prisma.collectionLayout.findUnique({
    where: { brandId_seasonId: { brandId: toBrandId, seasonId: toSeasonId } },
    select: { id: true },
  });

  let committed: { layoutId: string; calendarCreated: boolean };
  try {
    // An existing target is checked first (`guardedTransaction`); an absent one is created
    // (`copyTarget` refuses one created meanwhile).
    const copy = async (tx: GuardedTx) => {
      // Brand and season first, as `purge` takes them, then the layout: the copy may go on to create
      // the target calendar (#249).
      await lockLayoutParents(tx, toBrandId, toSeasonId);
      const layout = await copyTarget(tx, toBrandId, toSeasonId, {
        availableGenders: source.availableGenders,
        hiddenColumns: hiddenColumns ?? Prisma.DbNull,
      }, checked?.id);

      const planningGroups = await tx.planningGroup.findMany({
        where: { calendar: { brandId: toBrandId, seasonId: toSeasonId } },
        select: { id: true, name: true, isDefault: true },
      });
      // Held until the commit, and only the sets this read locked (#249): a currency changed meanwhile
      // waits for the copy, so the amounts kept match the currency committed with them; a set
      // created meanwhile is simply not a target. Raw SQL exception: a row lock (`FOR SHARE`,
      // as `lockActiveFunctions`) inside an interactive transaction.
      const parameterSets = await tx.$queryRaw<(TargetSet & { name: string })[]>(Prisma.sql`
        SELECT id, name, "purchaseCurrency", "sellingCurrency" FROM pricing_parameter_sets
        WHERE "brandId" = ${toBrandId} AND "seasonId" = ${toSeasonId} FOR SHARE`);
      const planningGroupByName = new Map(planningGroups.map(pg => [pg.name, pg.id]));
      const setByName = new Map(parameterSets.map(ps => [ps.name, ps]));
      // A row in the default group (matched by `isDefault`, never by name: #128), or in a group of a
      // name the target lacks, goes to the target's default group — created, with the target
      // calendar, only when such a row needs it.
      const targetDefault = planningGroups.find(pg => pg.isDefault);
      let defaultGroup = targetDefault && { planningGroupId: targetDefault.id, calendarCreated: false };
      const rowData = [];
      for (const { id, groupId, source: row } of rows) {
        const {
          id: _id, collectionLayoutId: _cid, groupId: _gid, createdAt: _ca, updatedAt: _ua,
          planningGroup, quotations: _quotations, ...data
        } = row;
        rowData.push({
          ...data,
          id,
          collectionLayoutId: layout.id,
          groupId,
          planningGroupId: (planningGroup.isDefault ? undefined : planningGroupByName.get(planningGroup.name))
            ?? (defaultGroup ??= await resolveDefaultPlanningGroupId(toBrandId, toSeasonId, tx, audit)).planningGroupId,
          ...NEW_ROW_STATE,
        });
      }

      await tx.collectionGroup.createMany({
        data: groups.map(g => ({ id: g.id, collectionLayoutId: layout.id, name: g.name, order: g.order })),
      });
      await tx.collectionLayoutRow.createMany({ data: rowData });
      await tx.collectionRowQuotation.createMany({
        data: rows.flatMap(({ id, source: row }) =>
          (rowMap?.get(row.id) ?? true) ? row.quotations.map(q => copiedQuotation(q, id, setByName)) : []
        ),
      });
      return { layoutId: layout.id, calendarCreated: defaultGroup?.calendarCreated ?? false };
    };
    const options = { timeout: COPY_TIMEOUT_MS };
    const guard = checked ? layoutGuard(checked.id, audit.session.user.id) : null;
    committed = await guardedOrExempt(prisma, guard, 'create-if-absent', copy, options);
  } catch (err) {
    throw copyFailure(err) ?? err;
  }

  // Read after the commit: the transaction holds only the writes. Cast as `getLayout` does: the
  // `LAYOUT_INCLUDE` payload is `CollectionLayoutWithRelations` less the URLs the router resolves.
  const layout = await prisma.collectionLayout.findUniqueOrThrow({
    where: { id: committed.layoutId },
    include: LAYOUT_INCLUDE,
  }) as CollectionLayoutWithRelations;
  return { layout, calendarCreated: committed.calendarCreated };
}

// ─────────────────────────────────────────────────────────────────
// Collection Groups
// ─────────────────────────────────────────────────────────────────

/**
 * Creates a new group, last in the given collection layout (under `lockLayout`).
 *
 * @throws {TRPCError} NOT_FOUND if the layout does not exist.
 * @throws {TRPCError} CONFLICT if another user holds the layout's edit lock.
 */
export async function createGroup(
  collectionLayoutId: string,
  input: CollectionGroupInput,
  prisma: PrismaClient,
  userId: string
): Promise<CollectionGroup> {
  return inLayoutTransaction(prisma, collectionLayoutId, { userId }, async tx => {
    const { _max } = await tx.collectionGroup.aggregate({ where: { collectionLayoutId }, _max: { order: true } });
    return tx.collectionGroup.create({
      data: { collectionLayoutId, name: input.name, order: placedLast(_max.order), skuBudget: input.skuBudget ?? null },
    });
  });
}

/**
 * Updates an existing group's name or SKU budget (its order is the server's: #249).
 *
 * @throws {TRPCError} NOT_FOUND if the group does not exist.
 */
export async function updateGroup(
  groupId: string,
  input: Partial<CollectionGroupInput>,
  prisma: PrismaClient,
  userId: string
): Promise<CollectionGroup> {
  const group = await prisma.collectionGroup.findUnique({
    where: { id: groupId },
  });

  if (!group) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Gruppo non trovato',
    });
  }

  return guardedTransaction(prisma, layoutGuard(group.collectionLayoutId, userId), async tx => {
    return tx.collectionGroup.update({
      where: { id: groupId },
      data: {
        ...(input.name !== undefined && { name: input.name }),
        ...('skuBudget' in input && { skuBudget: input.skuBudget }),
      },
    });
  });
}

/**
 * Deletes a group and all its rows (cascaded by DB relation).
 *
 * @returns The rows' pictures no other record still names, for the caller to delete after the commit.
 * @throws {TRPCError} NOT_FOUND if the group does not exist.
 */
export async function deleteGroup(
  groupId: string,
  prisma: PrismaClient,
  userId: string
): Promise<StoredFile[]> {
  const group = await prisma.collectionGroup.findUnique({
    where: { id: groupId },
  });

  if (!group) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Gruppo non trovato',
    });
  }

  // Its rows go with it (cascade): a multi-row write, under the layout lock.
  return inLayoutTransaction(prisma, group.collectionLayoutId, { userId }, async tx => {
    // The rows the cascade deletes, held first so their keys are the last ones saved: a single-row
    // save holds its row alone, and this read waits for it. The cascade would take the same locks, in
    // the same order (layout, then rows).
    // Raw SQL exception: row locks, which the ORM cannot express, inside an interactive transaction.
    const rows = await tx.$queryRaw<{ pictureKey: string | null }[]>(
      Prisma.sql`SELECT "pictureKey" FROM collection_layout_rows WHERE "groupId" = ${groupId} FOR NO KEY UPDATE`
    );
    const { count } = await tx.collectionGroup.deleteMany({ where: { id: groupId } });
    if (count === 0) throw new TRPCError({ code: 'NOT_FOUND', message: 'Gruppo non trovato' });
    return filesNoLongerNamed(tx, { pictureKeys: rows.map(r => r.pictureKey) });
  });
}

// ─────────────────────────────────────────────────────────────────
// Collection Layout Rows
// ─────────────────────────────────────────────────────────────────

/** The row fields the service writes: the client's input, plus the picture key only the server sets. */
type RowWrite = Omit<CollectionLayoutRowInput, 'removePicture' | 'pendingPictureFileObjectId' | 'quotations' | 'phaseChangeNote'>
  & { pictureKey?: string | null };

/**
 * Creates a new row, last in the specified group. Validates that the gender is allowed by the
 * layout's availableGenders filter.
 *
 * @param prisma - A transaction that checked the layout's edit lock first and holds `lockLayout` on the
 *   group's layout (`inLayoutTransaction`): the group then cannot go, and the order holds.
 * @param audit - The writer: the actor of the `SEASON_CALENDAR_CREATE` row, written in that transaction when the row takes the default planning group and the season has no
 *   calendar yet (#327).
 * @throws {TRPCError} NOT_FOUND if the group does not exist.
 * @throws {TRPCError} BAD_REQUEST if the gender is not in the layout's allowed set.
 */
export async function createRow(
  input: RowWrite,
  prisma: GuardedTx,
  audit: ActorContext
): Promise<{ row: RowWithVendor; calendarCreated: boolean }> {
  const group = await prisma.collectionGroup.findUnique({
    where: { id: input.groupId },
    include: { collectionLayout: { select: { brandId: true, seasonId: true, availableGenders: true } } },
  });

  if (!group) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Gruppo non trovato',
    });
  }

  // Validate gender against layout availableGenders
  const availableGenders = group.collectionLayout.availableGenders;
  if (availableGenders.length > 0 && !availableGenders.includes(input.gender)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Gender '${input.gender}' non disponibile per questo layout`,
    });
  }

  const { planningGroupId, ...rowData } = input;
  if (planningGroupId) {
    await assertPlanningGroupInLayoutScope(group.collectionLayoutId, planningGroupId, prisma);
  }
  const resolved = planningGroupId
    ? { planningGroupId, calendarCreated: false }
    : await resolveDefaultPlanningGroupId(group.collectionLayout.brandId, group.collectionLayout.seasonId, prisma, audit);

  const order = await nextRowOrder(prisma, input.groupId);
  const row: RowWithVendor = await refuseOnRetiredPhase(RETIRED_PHASE_CHOSEN, () => prisma.collectionLayoutRow.create({
    data: {
      collectionLayoutId: group.collectionLayoutId,
      planningGroupId: resolved.planningGroupId,
      order,
      gender: rowData.gender,
      vendorId: rowData.vendorId ?? null,
      line: rowData.line,
      article: rowData.article ?? null,
      status: rowData.status,
      skuForecast: rowData.skuForecast,
      qtyForecast: rowData.qtyForecast,
      productCategory: rowData.productCategory,
      strategy: rowData.strategy ?? null,
      styleStatus: rowData.styleStatus ?? null,
      phaseId: rowData.phaseId ?? null,
      designer: rowData.designer ?? null,
      pictureKey: rowData.pictureKey ?? null,
      styleNotes: rowData.styleNotes ?? null,
      materialNotes: rowData.materialNotes ?? null,
      colorNotes: rowData.colorNotes ?? null,
      toolingNotes: rowData.toolingNotes ?? null,
      toolingQuotation: rowData.toolingQuotation ?? null,
      groupId: input.groupId,
    },
    include: ROW_VENDOR_INCLUDE,
  })).catch(rethrowPlanningGroupGone);
  return { row, calendarCreated: resolved.calendarCreated };
}

/**
 * Holds a row until the transaction commits, so what the transaction reads from it stays true.
 * Raw SQL exception: a row lock, which the ORM cannot express, inside an interactive transaction.
 * NO KEY: it conflicts with every write to the row, without blocking a child's foreign key check.
 */
export async function lockRow(tx: Prisma.TransactionClient, rowId: string): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT 1 FROM collection_layout_rows WHERE id = ${rowId} FOR NO KEY UPDATE`);
}

/**
 * Holds a brand and a season against a purge until the transaction commits, before a layout of
 * theirs is locked or created: `purge` locks them `FOR UPDATE`, then their layouts, so taking them in
 * the same order means a writer that goes on to create the season calendar cannot close a cycle
 * with it (#249). SHARE keeps them unchanged without blocking other holders of the same lock; a
 * brand or season edit waits for the commit. A brand or season already gone locks nothing: the
 * caller's own lock or foreign key then answers NOT_FOUND.
 * Raw SQL exception: row locks (`FOR SHARE`), which the ORM cannot express, inside an interactive
 * transaction.
 */
export async function lockLayoutParents(tx: Prisma.TransactionClient, brandId: string, seasonId: string): Promise<void> {
  await tx.$queryRaw(Prisma.sql`
    SELECT 1 FROM brands b, seasons s WHERE b.id = ${brandId} AND s.id = ${seasonId} FOR SHARE`);
}

const layoutNotFound = () => new TRPCError({ code: 'NOT_FOUND', message: 'Collection layout non trovato' });

/**
 * Holds a layout until the transaction commits (#249). Every writer that assigns a row or group
 * order, or writes more than one row or group of the layout, takes it **first** in its transaction
 * (`inLayoutTransaction`), after only the edit lock check (`assertUnlocked`, #305), brand and season
 * before the layout row: those writers then run one at a time per layout,
 * so none of them holds row locks in an order another inverts. A writer of a single row takes only
 * `lockRow`, and nobody takes this after a row lock. A layout never changes brand or season, and a
 * row or group never changes layout, so the id is known before the transaction.
 * Raw SQL exception: a row lock inside an interactive transaction. NO KEY: the foreign key checks of
 * groups and rows on the layout do not wait on it.
 * ponytail: one lock per layout (the edit lock already admits one editor); per-group locks if a
 * layout gets concurrent editors.
 *
 * @throws {TRPCError} NOT_FOUND if the layout does not exist.
 */
export async function lockLayout(tx: Prisma.TransactionClient, layoutId: string): Promise<void> {
  // Brand and season first, from the layout's own row (`lockLayoutParents`' order, in one statement).
  const parents = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT l.id FROM collection_layouts l
    JOIN brands b ON b.id = l."brandId" JOIN seasons s ON s.id = l."seasonId"
    WHERE l.id = ${layoutId} FOR SHARE OF b, s`);
  if (parents.length === 0) throw layoutNotFound();
  const locked = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT id FROM collection_layouts WHERE id = ${layoutId} FOR NO KEY UPDATE`);
  if (locked.length === 0) throw layoutNotFound();
}

/**
 * How long a transaction that takes `lockLayout` may run, its wait for the lock included: as long as
 * the longest ordinary holder (a row save, a bulk assignment, a revision), not Prisma's default 5 s.
 */
export const LAYOUT_LOCK_TIMEOUT_MS = 15_000;

/**
 * A transaction that holds `layoutId` (`lockLayout`) from its start, with its timeout. For a user it
 * first checks the layout's edit lock (`assertUnlocked`, before `lockLayout`); an exemption names why
 * the edit lock does not cover the write (`EditLockExemption`).
 */
export function inLayoutTransaction<T>(
  prisma: PrismaClient,
  layoutId: string,
  editor: LayoutEditor,
  write: (tx: GuardedTx) => Promise<T>
): Promise<T> {
  const locked = async (tx: GuardedTx) => {
    await lockLayout(tx, layoutId);
    return write(tx);
  };
  const options = { timeout: LAYOUT_LOCK_TIMEOUT_MS };
  return 'exemption' in editor
    ? exemptTransaction(prisma, editor.exemption, locked, options)
    : guardedTransaction(prisma, layoutGuard(layoutId, editor.userId), locked, options);
}

/** The order after `max`, the highest one present (none: first). Under `lockLayout`: a count would tie after a delete. */
const placedLast = (max: number | null) => (max ?? -1) + 1;

/** The order that places a new row last in `groupId`. */
async function nextRowOrder(tx: Prisma.TransactionClient, groupId: string): Promise<number> {
  const { _max } = await tx.collectionLayoutRow.aggregate({ where: { groupId }, _max: { order: true } });
  return placedLast(_max.order);
}

/**
 * What a copied row does not inherit, whether duplicated or copied from another season: it starts as
 * a new row (owner #43 a), and keeps no shared picture reference.
 */
const NEW_ROW_STATE = { phaseId: null, completedAt: null, lastRevisedAt: null, pictureKey: null } as const;

const rowNotFound = () => new TRPCError({ code: 'NOT_FOUND', message: 'Riga non trovata' });

/**
 * Phase history hook: every phase a row moves to is recorded with the move, never by a separate job,
 * so the row's live `phaseId` and its history cannot drift.
 */
function recordPhaseReached(db: Prisma.TransactionClient, rowId: string, phaseId: string, userId: string | undefined) {
  return db.collectionRowPhaseHistory.create({
    data: { rowId, phaseId, reachedAt: new Date(), recordedByUserId: userId ?? null },
  });
}

/** What reopening a row on a retired phase without choosing an active one answers (#251). */
export const REOPEN_ON_RETIRED_PHASE = 'La riga è su una fase ritirata: scegli una fase attiva per riaprirla.';

/**
 * The error that freezes a completed row. A completed row shows an outcome measured against its
 * phase and its planning group's milestones: moving either without reopening it would change
 * that outcome after the fact. The other fields stay editable — completion concerns progress,
 * not the row's master data.
 *
 * Single message for both write paths (single row and bulk assignment), so they can't diverge
 * and tell the user two different rules for the same constraint.
 */
function completedRowConflict(count: number): TRPCError {
  return new TRPCError({
    code: 'CONFLICT',
    message: count === 1
      ? 'Riga conclusa: riaprila prima di cambiare fase o gruppo di pianificazione.'
      : `${count} righe della selezione sono concluse: riaprile prima di cambiarne il gruppo di pianificazione.`,
  });
}

/**
 * Updates fields on a collection row. Validates gender against the layout's filter
 * and, if moving to a different group, ensures the destination belongs to the same layout.
 *
 * @param existingRow - Caller-fetched row state, reused instead of a redundant internal
 *   `findUnique` — the row-drawer save path (only caller) already fetches this for its own
 *   before/after audit diff. Read under `lockRow`: the completed-row check below holds only then.
 * @param prisma - A transaction that checked the layout's edit lock first (`assertUnlocked`).
 * @throws {TRPCError} CONFLICT if the row is completed and the phase or planning group changes.
 * @throws {TRPCError} NOT_FOUND if the destination group does not exist.
 * @throws {TRPCError} BAD_REQUEST if the gender or cross-layout move is invalid.
 */
export async function updateRow(
  rowId: string,
  input: Partial<RowWrite>,
  existingRow: Pick<CollectionLayoutRow, 'collectionLayoutId' | 'groupId' | 'phaseId' | 'planningGroupId' | 'completedAt'>,
  prisma: GuardedTx,
  userId: string
): Promise<RowWithVendor> {
  const movesPhase = input.phaseId !== undefined && input.phaseId !== existingRow.phaseId;
  const movesPlanningGroup = input.planningGroupId !== undefined && input.planningGroupId !== existingRow.planningGroupId;
  if (existingRow.completedAt !== null && (movesPhase || movesPlanningGroup)) {
    throw completedRowConflict(1);
  }

  if (input.gender) {
    const layout = await prisma.collectionLayout.findUnique({
      where: { id: existingRow.collectionLayoutId },
      select: { availableGenders: true },
    });
    const availableGenders = layout?.availableGenders;
    if (availableGenders && availableGenders.length > 0 && !availableGenders.includes(input.gender)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Gender '${input.gender}' non disponibile per questo layout`,
      });
    }
  }

  // If moving the planning group, verify it belongs to the same layout
  if (input.planningGroupId && input.planningGroupId !== existingRow.planningGroupId) {
    await assertPlanningGroupInLayoutScope(existingRow.collectionLayoutId, input.planningGroupId, prisma);
  }

  // If moving the group, verify the new group exists
  if (input.groupId && input.groupId !== existingRow.groupId) {
    const newGroup = await prisma.collectionGroup.findUnique({
      where: { id: input.groupId },
    });
    if (!newGroup) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'Gruppo destinazione non trovato',
      });
    }
    if (newGroup.collectionLayoutId !== existingRow.collectionLayoutId) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Impossibile spostare una riga in un gruppo di un layout diverso',
      });
    }
  }

  // A row moved to another group goes last in it (#249); the caller holds `lockLayout` for a move.
  const targetGroupId = input.groupId !== existingRow.groupId ? input.groupId : undefined;
  const order = targetGroupId ? await nextRowOrder(prisma, targetGroupId) : undefined;
  const updated = await refuseOnRetiredPhase(RETIRED_PHASE_CHOSEN, () => prisma.collectionLayoutRow.update({
    where: { id: rowId },
    // Unchecked: the domain treats FKs (groupId, vendorId, etc.) as direct
    // scalars, not relation-connect — Prisma requires the explicit type to
    // pick that branch of the union instead of the other.
    data: {
      ...input,
      order,
    } as Prisma.CollectionLayoutRowUncheckedUpdateInput,
    include: ROW_VENDOR_INCLUDE,
  })).catch(rethrowPlanningGroupGone) as RowWithVendor;

  if (input.phaseId != null && input.phaseId !== existingRow.phaseId) {
    await recordPhaseReached(prisma, rowId, input.phaseId, userId);
  }

  return updated;
}

/**
 * Bulk-assigns a set of rows, all already known to belong to `layoutId`, to a planning group.
 * Callers are expected to have resolved and validated `layoutId` from `rowIds` themselves.
 *
 * @throws {TRPCError} BAD_REQUEST if the target planning group belongs to a different brand/season.
 * @throws {TRPCError} CONFLICT if the selection holds a completed row, or changed during the write.
 */
export async function bulkAssignRowsPlanningGroup(
  rowIds: string[],
  layoutId: string,
  planningGroupId: string,
  prisma: PrismaClient,
  userId: string
): Promise<{ success: true; count: number }> {
  await assertPlanningGroupInLayoutScope(layoutId, planningGroupId, prisma);

  // Same constraint as `updateRow`. Completed rows are not filtered out of the selection: a bulk
  // action that silently skips part of it is worse than an error, because the returned count would
  // look like an intended partial success. The write repeats the condition, so it holds until the
  // commit: a row completed or moved since the read falls short, and the transaction rolls back.
  // Several rows: under the layout lock (#249).
  return inLayoutTransaction(prisma, layoutId, { userId }, async tx => {
    const expected = await tx.collectionLayoutRow.findMany({
      where: {
        id: { in: rowIds },
        OR: [{ planningGroupId: { not: planningGroupId } }, { completedAt: { not: null } }],
      },
      select: { id: true, completedAt: true },
    });
    const completedCount = expected.filter(r => r.completedAt !== null).length;
    if (completedCount > 0) throw completedRowConflict(completedCount);

    const { count } = await tx.collectionLayoutRow.updateMany({
      where: { id: { in: expected.map(r => r.id) }, completedAt: null, planningGroupId: { not: planningGroupId } },
      data: { planningGroupId },
    }).catch(rethrowPlanningGroupGone);
    if (count < expected.length) {
      throw new TRPCError({ code: 'CONFLICT', message: 'Le righe selezionate sono cambiate nel frattempo: riprova' });
    }
    return { success: true as const, count };
  });
}

/**
 * Marks the row as completed, or reopens it. Lives here and not in the router because it's the
 * only other place that writes to a row: keeping it next to `updateRow` puts the "completed row"
 * invariant and its enforcer on the same side of the boundary.
 *
 * When completing, `completedAt: null` in the `where` makes the operation idempotent: a second
 * call doesn't overwrite the date of the first completion, which is the value the outcome is
 * measured against. Reopening always resets it.
 *
 * A row on a retired phase is reopened only onto an active one (`moveTo`, #251): the move and the
 * reopening are one write, with its phase-history row, so the row never stands open on the retired
 * phase. The database refuses a reopening that would (triggers of `20261203000000_phase_active_triggers`).
 *
 * @param tx - A transaction holding `lockRow` on the row, when the caller checked its state first.
 * @param moveTo - When reopening, the phase the row moves to, and who moves it.
 * @returns The resulting row state — `completedAt` is what the caller records in the audit log.
 */
export async function setRowCompleted(
  rowId: string,
  completed: boolean,
  tx: GuardedTx,
  moveTo?: { phaseId: string; userId: string }
): Promise<{ id: string; completedAt: Date | null; phaseId: string | null; planningGroupId: string; collectionLayoutId: string }> {
  await refuseOnRetiredPhase(moveTo ? RETIRED_PHASE_CHOSEN : REOPEN_ON_RETIRED_PHASE, () => tx.collectionLayoutRow.updateMany({
    where: { id: rowId, ...(completed ? { completedAt: null } : {}) },
    data: { completedAt: completed ? new Date() : null, phaseId: moveTo?.phaseId },
  }));
  if (moveTo) await recordPhaseReached(tx, rowId, moveTo.phaseId, moveTo.userId);
  return tx.collectionLayoutRow.findUniqueOrThrow({
    where: { id: rowId },
    select: { id: true, completedAt: true, phaseId: true, planningGroupId: true, collectionLayoutId: true },
  });
}

/**
 * Deletes a collection row.
 *
 * @returns Its picture, unless another record still names it, for the caller to delete after the commit.
 * @throws {TRPCError} NOT_FOUND if the row does not exist.
 */
export async function deleteRow(
  rowId: string,
  prisma: PrismaClient,
  userId: string
): Promise<StoredFile[]> {
  const row = await prisma.collectionLayoutRow.findUnique({
    where: { id: rowId },
  });

  if (!row) throw rowNotFound();

  // The delete returns the key as it is under the row's lock: a concurrent replace committed before it.
  return guardedTransaction(prisma, layoutGuard(row.collectionLayoutId, userId), async tx => {
    const { pictureKey } = await tx.collectionLayoutRow.delete({ where: { id: rowId }, select: { pictureKey: true } });
    return filesNoLongerNamed(tx, { pictureKeys: [pictureKey] });
  });
}

/**
 * Duplicates a row, inserting the copy immediately after the source row and shifting
 * subsequent rows down by 1. Quotations are copied unless `includeQuotations` is false; the picture
 * key never is (shared references avoided). The copy starts as a new row: not completed, no phase,
 * never revised.
 *
 * @throws {TRPCError} NOT_FOUND if the source row does not exist.
 * @throws {TRPCError} CONFLICT if a copied quotation's parameter set was deleted meanwhile; the
 *   copy rolls back whole.
 */
export async function duplicateRow(
  rowId: string,
  prisma: PrismaClient,
  userId: string,
  includeQuotations = true
): Promise<RowWithVendor> {
  const located = await prisma.collectionLayoutRow.findUnique({
    where: { id: rowId },
    select: { collectionLayoutId: true },
  });
  if (!located) throw rowNotFound();

  // A set in use cannot be deleted, so its foreign key can refuse here only if a quotation's set went
  // between the copy's read and its insert, which the source row lock makes all but impossible.
  const setGone = () =>
    new TRPCError({
      code: 'CONFLICT',
      message: 'Un set di parametri della riga è stato eliminato durante la duplicazione: riprova',
    });
  // Shifts siblings, so under the layout lock; then the source row, which a single-row save or delete
  // holds alone: the copy is of what committed (#249).
  return refuseOnForeignKey(FOREIGN_KEYS.quotationParameterSet, setGone, () => inLayoutTransaction(prisma, located.collectionLayoutId, { userId }, async tx => {
    await lockRow(tx, rowId);
    const row = await tx.collectionLayoutRow.findUnique({
      where: { id: rowId },
      include: {
        quotations: includeQuotations ? { orderBy: { order: 'asc' as const } } : false,
      },
    });
    if (!row) throw rowNotFound();

    // Shift rows below source by +1
    await tx.collectionLayoutRow.updateMany({
      where: {
        groupId: row.groupId,
        order: { gt: row.order },
      },
      data: { order: { increment: 1 } },
    });

    const { id: _id, createdAt: _ca, updatedAt: _ua, quotations, ...rowData } = row;

    const newRow = await tx.collectionLayoutRow.create({
      data: { ...rowData, order: row.order + 1, ...NEW_ROW_STATE },
    });

    // Duplicate quotations (none were read when they are not wanted)
    if (quotations?.length) await tx.collectionRowQuotation.createMany({
      data: quotations.map(({ id: _qid, rowId: _qrowId, createdAt: _qca, updatedAt: _qua, ...qData }) => ({
        ...qData,
        rowId: newRow.id,
      })),
    });

    return tx.collectionLayoutRow.findUniqueOrThrow({
      where: { id: newRow.id },
      include: ROW_VENDOR_INCLUDE,
    }) as Promise<RowWithVendor>;
  }));
}

/**
 * Updates layout-level settings: SKU budget, hidden columns, or available genders.
 *
 * @throws {TRPCError} NOT_FOUND if the layout does not exist.
 */
export async function updateLayoutSettings(
  collectionLayoutId: string,
  input: CollectionLayoutSettings,
  prisma: PrismaClient
): Promise<CollectionLayout> {
  const layout = await prisma.collectionLayout.findUnique({
    where: { id: collectionLayoutId },
  });

  if (!layout) throw layoutNotFound();

  return prisma.collectionLayout.update({
    where: { id: collectionLayoutId },
    data: {
      ...('skuBudget' in input && { skuBudget: input.skuBudget }),
      ...('hiddenColumns' in input && {
        // Json? column: Prisma requires an explicit null kind. Defaults are written as SQL NULL;
        // readHiddenColumns also reads the JSON null that earlier code wrote
        hiddenColumns: input.hiddenColumns === null ? Prisma.DbNull : input.hiddenColumns,
      }),
      ...(input.availableGenders && { availableGenders: input.availableGenders }),
    },
  });
}

/**
 * Reassigns the order index of all rows in a group based on the provided ordered ID list.
 *
 * @param orderedIds - Every row id of the group, once each, in the desired display order (0-indexed).
 * @throws {TRPCError} NOT_FOUND if the group does not exist.
 * @throws {TRPCError} CONFLICT if `orderedIds` is not exactly the group's rows.
 */
export async function reorderRows(
  groupId: string,
  orderedIds: string[],
  prisma: PrismaClient,
  userId: string
): Promise<void> {
  const group = await prisma.collectionGroup.findUnique({
    where: { id: groupId },
  });

  if (!group) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Gruppo non trovato',
    });
  }

  const rowsChanged = () => new TRPCError({ code: 'CONFLICT', message: 'Le righe del gruppo sono cambiate: ricarica e riprova' });
  // Several rows: under the layout lock (#249).
  await inLayoutTransaction(prisma, group.collectionLayoutId, { userId }, async tx => {
    // Exactly the group's rows, each once: a partial list would leave the omitted rows tied with
    // the renumbered ones, and a stale one would drop a row added meanwhile.
    const current = await tx.collectionLayoutRow.findMany({ where: { groupId }, select: { id: true, order: true } });
    const orderOf = new Map(current.map(r => [r.id, r.order]));
    if (orderedIds.length !== orderOf.size || new Set(orderedIds).size !== orderOf.size || !orderedIds.every(id => orderOf.has(id))) {
      throw rowsChanged();
    }
    // Only the rows whose place changes. `groupId` in the where: a row deleted since the read (a
    // delete holds only its row) is missed, not a 500, and the reorder rolls back with the same answer.
    for (const [index, rowId] of orderedIds.entries()) {
      if (orderOf.get(rowId) === index) continue;
      const { count } = await tx.collectionLayoutRow.updateMany({ where: { id: rowId, groupId }, data: { order: index } });
      if (count === 0) throw rowsChanged();
    }
  });
}

/**
 * Builds a map of Phase id → display label from the Phase catalog, retired phases included and
 * marked: an export still names the phase a concluded row stopped on, and says it was retired.
 *
 * @returns Map keyed by Phase id.
 */
export async function buildProgressLabelMap(
  prisma: PrismaClient,
): Promise<Map<string, string>> {
  const items = await prisma.phase.findMany({
    select: { id: true, label: true, isActive: true },
  });
  // A retired phase prints marked, as every view shows it (#251).
  return new Map(items.map(p => [p.id, markedLabel('phase', p)]));
}

/**
 * Builds the catalog label resolver the exports print through (#245): every item, inactive ones
 * included and marked (#251), since a row may still hold a deactivated item. A value no item has (data written before
 * the catalog, an automatic revision type) prints as itself; `null` stays `null`.
 */
export async function buildCatalogLabelMap(prisma: PrismaClient) {
  const items = await prisma.collectionCatalogItem.findMany({
    select: { type: true, value: true, label: true, isActive: true },
  });
  const labels = new Map<string, Map<string, string>>();
  // A deactivated item prints marked, as a retired phase does (#251).
  for (const i of items) {
    labels.set(i.type, (labels.get(i.type) ?? new Map()).set(i.value, markedLabel('catalogItem', i)));
  }
  // Generic so a non-null value types as `string`: `V | string` collapses to it.
  return <V extends string | null>(type: CollectionCatalogType, value: V): V | string =>
    value === null ? value : (labels.get(type)?.get(value) ?? value);
}

