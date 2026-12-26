import { z } from 'zod';

import { boundedArray, INPUT_LIST_MAX } from './pagination.js';
import { MandatoryReasonSchema } from './reason.js';

/**
 * Toggleable columns for the collection table. Always-visible columns (#, line, skuForecast, actions)
 * are not listed here. At most `COLLECTION_COLUMNS_MAX_VISIBLE` of these may be shown simultaneously.
 */
export const COLLECTION_TABLE_COLUMNS = [
  { key: 'foto',            label: 'Foto' },
  { key: 'article',         label: 'Articolo' },
  { key: 'supplier',        label: 'Fornitore' },
  { key: 'productCategory', label: 'Categoria' },
  { key: 'strategy',        label: 'Strategy' },
  { key: 'status',          label: 'Status' },
  { key: 'progress',        label: 'Fase' }, // key kept for saved column-visibility prefs; maps to phaseId
  { key: 'qtyForecast',     label: 'Qty' },
  { key: 'margin',          label: 'Margine' },
  { key: 'gender',            label: 'Gender' },
  { key: 'designer',          label: 'Designer' },
  { key: 'styleStatus',       label: 'Style Status' },
  { key: 'pricePositioning',  label: 'Posizionamento' },
] as const;
export type CollectionColumnKey = (typeof COLLECTION_TABLE_COLUMNS)[number]['key'];
export const CollectionColumnKeySchema = z.enum(COLLECTION_TABLE_COLUMNS.map(c => c.key));

/** Maximum number of toggleable columns that can be visible simultaneously. */
export const COLLECTION_COLUMNS_MAX_VISIBLE = 7;

/** Columns hidden by default when no user preference has been saved. */
export const COLLECTION_COLUMNS_DEFAULT_HIDDEN = [
  'article',
  'gender',
  'designer',
  'styleStatus',
  'margin',
  'pricePositioning',
] as const satisfies readonly CollectionColumnKey[];

/** Allowed gender values for collection rows. Used in collection layout forms and filtering. */
export const COLLECTION_GENDER = ['MAN', 'WOMAN'] as const;
export type CollectionGender = (typeof COLLECTION_GENDER)[number];

/**
 * Default strategy catalog values. The `CollectionCatalogItem` rows were seeded by migration SQL,
 * which spells the values itself; nothing reads this constant to seed them.
 */
export const DEFAULT_CATALOG_STRATEGY = ['CORE', 'INNOVATION'] as const;
/** Default line-status catalog values. */
export const DEFAULT_CATALOG_LINE_STATUS = ['CARRY_OVER', 'NEW'] as const;
// The collection-layout group form and the API integration tests read the defaults through these aliases.
export const COLLECTION_STRATEGY = DEFAULT_CATALOG_STRATEGY;
export type CollectionStrategy = (typeof COLLECTION_STRATEGY)[number];
export const COLLECTION_STATUS = DEFAULT_CATALOG_LINE_STATUS;
export type CollectionStatus = (typeof COLLECTION_STATUS)[number];

/** All catalog dimension types managed via the `CollectionCatalogItem` table. */
export const COLLECTION_CATALOG_TYPES = [
  'strategy',
  'lineStatus',
  'styleStatus',
  'revisionType',
  'pricePositioning',
  'productCategory',
] as const;
export type CollectionCatalogType = (typeof COLLECTION_CATALOG_TYPES)[number];

/** ISO 9001:2015 review categories — from Tabella correlazione §4.2 PI 8.3-01 rev5. Used on revision-type catalog items. */
export const ISO9001_CATEGORIES = [
  'PIANIFICAZIONE',
  'RIESAME',
  'NORMALE',
  'VERIFICA',
  'VALIDAZIONE',
] as const;
export type Iso9001Category = (typeof ISO9001_CATEGORIES)[number];

/** Allowed causes for a collection layout revision. `MILESTONE` requires a linked `milestoneId`. */
export const REVISION_CAUSES = ['MANUAL', 'MILESTONE'] as const;
export type RevisionCause = (typeof REVISION_CAUSES)[number];

/**
 * Input schema for creating or updating a collection group. `skuBudget` belongs to the group, not to
 * individual rows. No `order`: the server places a new group last, under the layout lock (#249).
 */
export const CollectionGroupInputSchema = z.object({
  name: z.string().min(1, 'Nome obbligatorio').max(100),
  skuBudget: z.number().int().min(0).optional().nullable(),
});
export type CollectionGroupInput = z.infer<typeof CollectionGroupInputSchema>;

/** Layout-level settings persisted alongside the collection layout (column visibility, SKU budget, available genders). */
export const CollectionLayoutSettingsSchema = z.object({
  skuBudget: z.number().int().min(0).optional().nullable(),
  // null = no saved preference: COLLECTION_COLUMNS_DEFAULT_HIDDEN applies.
  hiddenColumns: boundedArray(CollectionColumnKeySchema, COLLECTION_TABLE_COLUMNS.length)
    .refine(keys => new Set(keys).size === keys.length, 'Colonna ripetuta')
    .refine(
      keys => COLLECTION_TABLE_COLUMNS.length - keys.length <= COLLECTION_COLUMNS_MAX_VISIBLE,
      `Al massimo ${COLLECTION_COLUMNS_MAX_VISIBLE} colonne visibili`
    )
    .optional()
    .nullable(),
  availableGenders: boundedArray(z.enum(COLLECTION_GENDER), COLLECTION_GENDER.length)
    .min(1)
    .refine(genders => new Set(genders).size === genders.length, 'Gender ripetuto')
    .optional(),
});
export type CollectionLayoutSettings = z.infer<typeof CollectionLayoutSettingsSchema>;

/**
 * Input schema for a single collection layout row.
 * `skuForecast` belongs to the row; `skuBudget` belongs to the parent group.
 */
export const CollectionLayoutRowInputSchema = z.object({
  groupId: z.string().min(1),
  // FK to PlanningGroup. Omitted on create → backend resolves the season's default planning group.
  planningGroupId: z.uuid().optional(),
  // No `order`: the server places a new row, or one moved to another group, last in its group (#249).
  // Required
  gender: z.enum(COLLECTION_GENDER, { error: 'Gender non valido' }),
  vendorId: z.uuid().nullable().optional(),
  line: z.string().min(1, 'Linea obbligatoria'),
  article: z.string().max(100).optional().nullable(),
  status: z.string().min(1, 'Status obbligatorio'),
  skuForecast: z.number().int().min(1, 'SKU Forecast deve essere almeno 1').nullable(),
  qtyForecast: z.number().int().min(1, 'Qty Forecast deve essere almeno 1').nullable(),
  productCategory: z.string().min(1, 'Categoria prodotto obbligatoria'),
  // Optional — identification/progress
  strategy: z.string().optional().nullable(),
  styleStatus: z.string().optional().nullable(),
  phaseId: z.uuid().optional().nullable(),
  pricePositioning: z.string().optional().nullable(),
  designer: z.string().optional().nullable(),
  // The picture key is the server's: it comes only from a confirmed upload, never from the client.
  // `pendingPictureFileObjectId` sets a new picture, `removePicture` clears it.
  pendingPictureFileObjectId: z.uuid().optional().nullable(),
  removePicture: z.literal(true).optional(),
  // Optional — notes
  styleNotes: z.string().optional().nullable(),
  materialNotes: z.string().optional().nullable(),
  colorNotes: z.string().optional().nullable(),
  toolingNotes: z.string().optional().nullable(),
  // Optional — pricing
  toolingQuotation: z.number().positive().optional().nullable(),
  // Optional — sub-flows buffered in the drawer, committed atomically with the row save
  quotations: boundedArray(z.lazy(() => CollectionRowQuotationDraftSchema), INPUT_LIST_MAX.quotations).optional(),
  // Transient, never persisted to a column — only to enrich the audit log when phaseId really changes
  phaseChangeNote: z.string().max(500).optional().nullable(),
});
export type CollectionLayoutRowInput = z.infer<
  typeof CollectionLayoutRowInputSchema
>;

/**
 * Input schema for duplicating a collection row. `includeQuotations` defaults to copying the row's
 * quotations, as duplication always did; the layout asks only when the row has some (#56).
 */
export const CollectionLayoutRowDuplicateInputSchema = z.object({
  rowId: z.uuid(),
  includeQuotations: z.boolean().default(true),
});

/** Input schema for bulk-assigning a set of collection layout rows to a planning group. */
export const CollectionLayoutBulkAssignPlanningGroupInputSchema = z.object({
  rowIds: z.array(z.uuid()).min(1).max(100),
  planningGroupId: z.uuid(),
});
export type CollectionLayoutBulkAssignPlanningGroupInput = z.infer<
  typeof CollectionLayoutBulkAssignPlanningGroupInputSchema
>;

/**
 * Input schema for concluding or reopening the development of a collection row: `note` is mandatory
 * in both directions, `force` acknowledges phases the row skipped, `phaseId` is the active phase a
 * row on a retired one is reopened onto (#251). Shared with `RowCompletionDialog` so the form and the
 * endpoint reject the same text with the same message; the reasoning is on `rows.setCompleted`.
 */
export const CollectionRowSetCompletedInputSchema = z.object({
  rowId: z.string(),
  completed: z.boolean(),
  note: MandatoryReasonSchema,
  force: z.boolean().optional(),
  phaseId: z.uuid().optional(),
});
export type CollectionRowSetCompletedInput = z.infer<
  typeof CollectionRowSetCompletedInputSchema
>;

/** Quotation draft buffered client-side in the row drawer: `id` present = existing row to
 *  update, absent = new one to create. No `order`: the server recomputes it from the position
 *  in the array sent on save (leaving it to the client makes no sense with interleaved
 *  inserts/deletes). */
export const CollectionRowQuotationDraftSchema = z.object({
  id: z.uuid().optional(),
  pricingParameterSetId: z.string().optional().nullable(),
  retailPrice: z.number().positive().optional().nullable(),
  supplierQuotation: z.number().positive().optional().nullable(),
  notes: z.string().optional().nullable(),
  sku: z.number().int().min(1).optional().nullable(),
});
export type CollectionRowQuotationDraft = z.infer<
  typeof CollectionRowQuotationDraftSchema
>;

/**
 * Input schema for a catalog item. `iso9001Categories` is optional on every type: the ISO 9001
 * register is no longer enforced, so a catalog item is usable without one.
 */
export const CollectionCatalogItemInputSchema = z.object({
  type: z.enum(COLLECTION_CATALOG_TYPES),
  value: z.string().min(1).max(100),
  label: z.string().min(1).max(200),
  order: z.number().int().min(0).optional(),
  iso9001Categories: boundedArray(z.enum(ISO9001_CATEGORIES), ISO9001_CATEGORIES.length).optional().nullable(),
});
export type CollectionCatalogItemInput = z.infer<
  typeof CollectionCatalogItemInputSchema
>;

// ─── Revision schemas ─────────────────────────────────────────────────────────

/**
 * What a user may ask for when creating a revision by hand. `cause` and `milestoneId` are
 * deliberately absent: the manual endpoint cannot express an automatic revision, so nothing has to
 * guard against one being forged. The automatic triggers bypass this schema and call the service
 * directly.
 */
export const CreateRevisionRequestSchema = z.object({
  collectionLayoutId: z.uuid(),
  revisionTypeValue: z.string().min(1),
  notes: z.string().max(1000).optional().nullable(),
});
export type CreateRevisionRequest = z.infer<typeof CreateRevisionRequestSchema>;

/**
 * Service-level input for `createRevision`. The cause/milestone pairing is a union rather than a
 * runtime refinement: a MILESTONE revision without its event, or a MANUAL one carrying an event,
 * does not typecheck in the first place.
 */
export type CreateRevisionInput = CreateRevisionRequest &
  ({ cause: 'MANUAL'; milestoneId?: null } | { cause: 'MILESTONE'; milestoneId: string });

export const GetRevisionsListInputSchema = z.object({
  collectionLayoutId: z.uuid(),
});
export type GetRevisionsListInput = z.infer<typeof GetRevisionsListInputSchema>;

export const GetRevisionDetailInputSchema = z.object({
  revisionId: z.uuid(),
});
export type GetRevisionDetailInput = z.infer<typeof GetRevisionDetailInputSchema>;

export const GetLayoutAsOfRevisionInputSchema = z.object({
  collectionLayoutId: z.uuid(),
  revisionId: z.uuid(),
});
export type GetLayoutAsOfRevisionInput = z.infer<typeof GetLayoutAsOfRevisionInputSchema>;
