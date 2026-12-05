/**
 * NAV → PostgreSQL sync for the order portfolio analytics tables.
 *
 * Strategy per table:
 *  - Sales Header / Line / Header Ext: incremental via SQL Server rowversion,
 *    filtered to active seasons (Season.isActive = true). A season entering the scope
 *    reads them again from 0; every header page also reads its lines and extensions again,
 *    so a header moved into scope brings rows below their own watermarks (#107).
 *  - Item / Customer / ShipToAddress: incremental via rowversion, no season filter. Items a
 *    replicated line references but the replica lacks are fetched by key after the lines.
 *  - Lookup tables (Salesperson, GeoZone, etc.): read whole each cycle and upserted (small tables).
 *  - Reconciliation: documents and lines of the active seasons NAV no longer holds leave the replica
 *    with their pre-aggregated rows (#124 b); counted only, and rolled back, until enabled.
 *  - DatePrenotazione / DdtPicking: aggregated per batch of the document numbers in
 *    nav_pf_sales_header; each batch replaces that batch's rows.
 *
 * Designed to run every 5 minutes as a background job.
 */

import mssql from 'mssql';

import { toErrorMessage } from '@luke/core';
import { Prisma, type PrismaClient } from '@luke/db';

import { sanitizeCompany } from '../config.js';

import {
  bulkUpsert,
  fetchByKeys,
  KEY_BATCH,
  REPLICA_TX_OPTIONS,
  syncIncremental,
  updateSyncState,
  type IncrementalSyncSpec,
  type TableSyncStats,
} from './pgUpsert.js';
import { bindInClause, createSyncRequest, NAV_LONG_QUERY_TIMEOUT_MS } from './utils.js';

import type { Logger } from 'pino';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface PortafoglioSyncResult {
  stats: TableSyncStats[];
  totalDurationMs: number;
  seasonCodes: string[];
  /** What the reconciliation removed (`applied`) or would remove: absent when it did not complete. */
  pruned?: PortafoglioPruneCounts;
  error?: string;
}

/**
 * `report` counts what the reconciliation would remove and rolls it back; `apply` removes it. `report`
 * until the counts are measured on the RC and in production (#124 b).
 */
export type PortafoglioPruneMode = 'report' | 'apply';

export interface PortafoglioPruneCounts {
  /** Active-season documents NAV no longer holds. */
  headers: number;
  /** Lines NAV no longer holds, those of removed documents included. */
  lines: number;
  /** Documents NAV moved out of the active seasons: kept, with NAV's row. */
  moved: number;
  applied: boolean;
}

// ─── Constants ────────────────────────────────────────────────────────────────

/** The sync-state row that records which seasons the last completed run covered (`completedScope`). */
export const PORTAFOGLIO_STATE_TABLE = 'nav_pf_sales_header';

/** Whether the replica serves a season's order portfolio, and if not, why. */
export type PortafoglioSeasonState = 'ready' | 'pending' | 'inactive';

/**
 * Whether the replica serves a season's order portfolio (#253). An inactive season never does: the
 * sync covers only active seasons, and `completedScope` narrows only when the next run starts, so this
 * is checked first. An active one is served once a run that covered it completed every step
 * (`completedScope`), pending until then; the scope spans every brand, so a brand with no order in a
 * covered season is an empty report. The portfolio report, its salesperson filter, the orders half of
 * KIMO and the weekly-sales widget read the replica only when it is `ready`.
 */
export async function portafoglioSeasonState(
  prisma: PrismaClient,
  season: { code: string; isActive: boolean },
): Promise<PortafoglioSeasonState> {
  if (!season.isActive) return 'inactive';
  const state = await prisma.navPfSyncState.findFirst({
    where: { tableName: PORTAFOGLIO_STATE_TABLE, completedScope: { has: season.code } },
    select: { tableName: true },
  });
  return state ? 'ready' : 'pending';
}

const SALES_LINE_TABLE = 'nav_pf_sales_line';
const SALES_HEADER_EXT_TABLE = 'nav_pf_sales_header_ext';

/** The season-scoped tables: their watermark holds only for the seasons in their stored scope. */
const SEASON_SCOPED_TABLES = [PORTAFOGLIO_STATE_TABLE, SALES_LINE_TABLE, SALES_HEADER_EXT_TABLE];

/**
 * Headers per page. Each page also writes its lines and extensions in the same transaction: the prod
 * replica holds 11 lines per order on average, 34 at the 95th percentile and 230 at most (2026-12-05).
 */
const HEADER_CHUNK = 1_000;

/** The documents the replica holds: orders and returns. Lines and extensions take their header's filter (L50). */
const DOCUMENT_TYPE_CODES = [1, 5] as const;
const DOCUMENT_TYPES = `sh.[Document Type] IN (${DOCUMENT_TYPE_CODES.join(', ')})`;

/** The lines the replica holds: item lines. */
const LINE_TYPES = 'sl.[Type] IN (19, 20)';

/** A NAV `Code[20]` key: document and item numbers. */
const CODE_20 = mssql.NVarChar(20);

// ─── Per-table sync functions ─────────────────────────────────────────────────

function syncSalesHeader(
  pool: mssql.ConnectionPool,
  co: string,
  prisma: PrismaClient,
  seasons: string[],
  logger: Logger,
): Promise<TableSyncStats> {
  const lineSpec = salesLineSpec(co, seasons);
  const extSpec = salesHeaderExtSpec(co, seasons);
  return syncIncremental(pool, prisma, logger, {
    ...salesHeaderSpec(co, seasons),
    pageSize: HEADER_CHUNK,
    // A header entering the scope (moved into an active season) has lines and an extension whose own
    // rowversions may sit below their watermarks: read the page's children again, whatever their
    // rowversion. Their own watermarks do not move: those still follow edits to a line alone.
    pageExtras: async headers => {
      const docNos = headers.map(h => String(h['no_']));
      const [lines, exts] = await Promise.all([
        fetchByKeys(pool, lineSpec, 'sl.[Document No_]', docNos, CODE_20),
        fetchByKeys(pool, extSpec, 'she.[Document No_]', docNos, CODE_20),
      ]);
      return async tx => {
        await bulkUpsert(tx, lineSpec.table, lineSpec.pk, lines);
        await bulkUpsert(tx, extSpec.table, extSpec.pk, exts);
      };
    },
  });
}

/** Orders and returns (document types 1 and 5) of `seasons`; of every season without them. */
function salesHeaderSpec(co: string, seasons?: string[]): IncrementalSyncSpec {
  return {
    table: PORTAFOGLIO_STATE_TABLE,
    scope: seasons,
    pk: ['no_'],
    rowversionColumn: 'sh.[timestamp]',
    select: `
        sh.[No_]                              AS "no_",
        sh.[Document Type]                    AS "documentType",
        sh.[Order Date]                       AS "orderDate",
        sh.[Sell-to Customer No_]             AS "sellToCustomerNo",
        sh.[Bill-to Customer No_]             AS "billToCustomerNo",
        sh.[Bill-to Name]                     AS "billToName",
        sh.[Salesperson Code]                 AS "salespersonCode",
        sh.[Area Manager Code]                AS "areaManagerCode",
        sh.[Subject 1]                        AS "subject1",
        sh.[Subject 2]                        AS "subject2",
        sh.[Currency Code]                    AS "currencyCode",
        sh.[Ship-to Code]                     AS "shipToCode",
        sh.[Ship-to Name]                     AS "shipToName",
        sh.[Ship-to Name 2]                   AS "shipToName2",
        sh.[Ship-to Address]                  AS "shipToAddress",
        sh.[Ship-to Address 2]                AS "shipToAddress2",
        sh.[Ship-to City]                     AS "shipToCity",
        sh.[Ship-to Post Code]                AS "shipToPostCode",
        sh.[Ship-to County]                   AS "shipToCounty",
        sh.[Shipment Method Code]             AS "shipmentMethodCode",
        sh.[Transport Reason Code]            AS "transportReasonCode",
        sh.[Shipping Agent Code]              AS "shippingAgentCode",
        sh.[Shipping Agent Service Code]      AS "shippingAgentServiceCode",
        sh.[Payment Terms Code]               AS "paymentTermsCode",
        sh.[Payment Method Code]              AS "paymentMethodCode",
        sh.[Invoice Discount Calculation]     AS "invoiceDiscountCalculation",
        ISNULL(TRY_CAST(sh.[Invoice Discount Value] AS FLOAT), 0) AS "invoiceDiscountValue",
        sh.[Consignment]                      AS "consignment",
        ISNULL(TRY_CAST(sh.[Right on Return _] AS FLOAT), 0)      AS "rightOnReturnPct",
        sh.[Note]                             AS "note",
        sh.[Campaign No_]                     AS "campaignNo",
        sh.[Securities Received]              AS "securitiesReceived",
        sh.[Anomalous]                        AS "anomalous",
        sh.[Not Anomalous]                    AS "notAnomalous",
        sh.[Anomalous Date]                   AS "anomalousDate",
        sh.[Checked]                          AS "checked",
        sh.[Checked Date]                     AS "checkedDate",
        sh.[Budget No_]                       AS "budgetNo",
        sh.[Course Date]                      AS "courseDate",
        sh.[KIMO_FASHION SO No_]              AS "kimoFashionSoNo",
        sh.[Order Type]                       AS "orderType",
        sh.[Fast Shipping]                    AS "fastShipping",
        sh.[Commission Group Code]            AS "commissionGroupCode",
        sh.[Geographical Zone]                AS "geographicalZone",
        sh.[Selling Season Code]              AS "sellingSeasonCode",
        sh.[Shortcut Dimension 2 Code]        AS "shortcutDimension2Code",
        sh.[Customer Posting Group]           AS "customerPostingGroup"
    `,
    from: `[${co}$Sales Header] sh`,
    where: req =>
      seasons
        ? `${DOCUMENT_TYPES} AND sh.[Selling Season Code] IN (${bindInClause(req, 's', seasons, mssql.NVarChar(10))})`
        : DOCUMENT_TYPES,
  };
}

function salesLineSpec(co: string, seasons: string[]): IncrementalSyncSpec {
  return {
    table: SALES_LINE_TABLE,
    scope: seasons,
    pk: ['documentType', 'documentNo', 'lineNo'],
    rowversionColumn: 'sl.[timestamp]',
    select: `
        sl.[Document Type]                    AS "documentType",
        sl.[Document No_]                     AS "documentNo",
        sl.[Line No_]                         AS "lineNo",
        sl.[Type]                             AS "type",
        sl.[No_]                              AS "no_",
        sl.[Customer Order Ref_]              AS "customerOrderRef",
        sl.[Reference]                        AS "reference",
        sl.[Gen_ Bus_ Posting Group]          AS "genBusPostingGroup",
        sl.[VAT Bus_ Posting Group]           AS "vatBusPostingGroup",
        sl.[Unit of Measure]                  AS "unitOfMeasure",
        sl.[Constant Variable Code]           AS "constantVariableCode",
        sl.[Assortment Code]                  AS "assortmentCode",
        sl.[Delete Reason]                    AS "deleteReason",
        sl.[Sales_Purchase Status Code]       AS "salesPurchaseStatusCode",
        sl.[Sales_Purchase Status - Item]     AS "salesPurchaseStatusItem",
        sl.[Delete Date]                      AS "deleteDate",
        sl.[Customer Price Group]             AS "customerPriceGroup",
        ISNULL(TRY_CAST(sl.[Average Unit Price]       AS FLOAT), 0) AS "averageUnitPrice",
        ISNULL(TRY_CAST(sl.[No_ of Pairs]             AS FLOAT), 0) AS "noOfPairs",
        ISNULL(TRY_CAST(sl.[Quantity]                 AS FLOAT), 0) AS "quantity",
        ISNULL(TRY_CAST(sl.[Line Amount]              AS FLOAT), 0) AS "lineAmount",
        ISNULL(TRY_CAST(sl.[Inv_ Discount Amount]     AS FLOAT), 0) AS "invDiscountAmount",
        ISNULL(TRY_CAST(sl.[Quantity Shipped]         AS FLOAT), 0) AS "quantityShipped",
        ISNULL(TRY_CAST(sl.[Quantity Invoiced]        AS FLOAT), 0) AS "quantityInvoiced",
        ISNULL(TRY_CAST(sl.[Return Qty_ Received]     AS FLOAT), 0) AS "returnQtyReceived",
        ISNULL(TRY_CAST(sl.[Subject 1 Commission _]   AS FLOAT), 0) AS "subject1Commission",
        ISNULL(TRY_CAST(sl.[Subject 2 Commission _]   AS FLOAT), 0) AS "subject2Commission",
        ISNULL(TRY_CAST(sl.[Subject 3 Commission _]   AS FLOAT), 0) AS "subject3Commission",
        ISNULL(TRY_CAST(sl.[Subject 4 Commission _]   AS FLOAT), 0) AS "subject4Commission",
        ISNULL(TRY_CAST(sl.[Area Manager Commission _] AS FLOAT), 0) AS "areaManagerCommission",
        ISNULL(TRY_CAST(sl.[Salesperson Commission _] AS FLOAT), 0) AS "salespersonCommission",
        sl.[Return Reason Code]               AS "returnReasonCode",
        sl.[Requested Delivery Date]          AS "requestedDeliveryDate",
        ISNULL(TRY_CAST(sl.[Line Discount _]  AS FLOAT), 0) AS "lineDiscountPct",
        ISNULL(TRY_CAST(sl.[Discount 1 _]     AS FLOAT), 0) AS "discount1Pct",
        ISNULL(TRY_CAST(sl.[Discount 2 _]     AS FLOAT), 0) AS "discount2Pct",
        ISNULL(TRY_CAST(sl.[Discount 3 _]     AS FLOAT), 0) AS "discount3Pct",
        sl.[Location Code]                    AS "locationCode",
        sl.[Model Cross Reference]            AS "modelCrossReference",
        sl.[Constant Assortment Var_Grp_]     AS "constantAssortmentVarGrp"
    `,
    from: `[${co}$Sales Line] sl
      INNER JOIN [${co}$Sales Header] sh
        ON sl.[Document Type] = sh.[Document Type]
        AND sl.[Document No_] = sh.[No_]`,
    where: req => {
      const inClause = bindInClause(req, 's', seasons, mssql.NVarChar(10));
      return `${LINE_TYPES}
        AND ${DOCUMENT_TYPES}
        AND sh.[Selling Season Code] IN (${inClause})`;
    },
  };
}

function salesHeaderExtSpec(co: string, seasons: string[]): IncrementalSyncSpec {
  return {
    table: SALES_HEADER_EXT_TABLE,
    scope: seasons,
    pk: ['documentType', 'documentNo'],
    rowversionColumn: 'she.[timestamp]',
    select: `
        she.[Document Type]             AS "documentType",
        she.[Document No_]              AS "documentNo",
        she.[Warehouse Speciality Code] AS "warehouseSpecialityCode",
        she.[Subject 3]                 AS "subject3",
        she.[Subject 4]                 AS "subject4",
        she.[Old Order No_]             AS "oldOrderNo",
        she.[Special Requests]          AS "specialRequests"
    `,
    from: `[${co}$Sales Header Extension] she
      INNER JOIN [${co}$Sales Header] sh
        ON she.[Document Type] = sh.[Document Type]
        AND she.[Document No_] = sh.[No_]`,
    where: req => {
      const inClause = bindInClause(req, 's', seasons, mssql.NVarChar(10));
      return `${DOCUMENT_TYPES} AND sh.[Selling Season Code] IN (${inClause})`;
    },
  };
}

function itemSpec(co: string): IncrementalSyncSpec {
  return {
    table: 'nav_pf_item',
    pk: ['no_'],
    rowversionColumn: 'i.[timestamp]',
    select: `
        i.[No_]                              AS "no_",
        i.[Description]                      AS "description",
        i.[Description 2]                    AS "description2",
        i.[Configurator Relation]            AS "configuratorRelation",
        i.[Model Item No_]                   AS "modelItemNo",
        i.[Variable Code 01]                 AS "variableCode01",
        i.[Smu]                              AS "smu",
        i.[Carry Over]                       AS "carryOver",
        i.[Future Carry Over]                AS "futureCarryOver",
        i.[Sold Out]                         AS "soldOut",
        i.[Sold Out Date]                    AS "soldOutDate",
        i.[Sales_Purchase Status - Item]     AS "salesPurchaseStatusItem",
        i.[Sales_Purchase Status Date]       AS "salesPurchaseStatusDate",
        i.[Potential Sold Out]               AS "potentialSoldOut",
        ISNULL(TRY_CAST(i.[Minimum Order Quantity] AS FLOAT), 0) AS "minimumOrderQuantity",
        i.[Must Buy]                         AS "mustBuy",
        ISNULL(TRY_CAST(i.[Standard Cost]   AS FLOAT), 0) AS "standardCost",
        i.[Collection Code]                  AS "collectionCode",
        i.[Line Code]                        AS "lineCode",
        i.[Season Typology]                  AS "seasonTypology",
        i.[Product Family]                   AS "productFamily",
        i.[Product Sex]                      AS "productSex",
        i.[Shipment Priority]                AS "shipmentPriority",
        i.[Innovation Degree]                AS "innovationDegree",
        i.[Heel Height]                      AS "heelHeight",
        i.[End Customer Price Gap]           AS "endCustomerPriceGap",
        i.[Market Segment]                   AS "marketSegment",
        i.[Product Typology]                 AS "productTypology",
        i.[Main Material]                    AS "mainMaterial",
        i.[Sole Material]                    AS "soleMaterial",
        i.[Vendor No_]                       AS "vendorNo",
        i.[Manufacturer]                     AS "manufacturer",
        i.[Advertising Material]             AS "advertisingMaterial",
        i.[Country_Region of Origin Code]    AS "countryRegionOfOriginCode",
        i.[Constant Assortment Var_Grp_]     AS "constantAssortmentVarGrp",
        i.[Season Code]                      AS "seasonCode",
        i.[Trademark Code]                   AS "trademarkCode"
    `,
    from: `[${co}$Item] i`,
    where: () => `(
        i.[Configurator Relation] IN (2, 3)
        OR EXISTS (
          SELECT 1 FROM [${co}$Sales Line] sl
          WHERE sl.[No_] = i.[No_]
            AND ${LINE_TYPES}
        )
      )`,
  };
}

/**
 * Items a replicated line references that the replica lacks: an item ordered for the first time on
 * a new line keeps its own rowversion, possibly below the item watermark. Derived from the replica
 * itself, so a run that fails here is simply redone next time. Returns the rows written.
 */
async function backfillItems(
  pool: mssql.ConnectionPool,
  co: string,
  prisma: PrismaClient,
  logger: Logger,
): Promise<number> {
  const spec = itemSpec(co);
  const missing = await prisma.$queryRaw<{ no_: string }[]>(Prisma.sql`
    SELECT DISTINCT l."no_" FROM "nav_pf_sales_line" l
    WHERE l."no_" <> '' AND NOT EXISTS (SELECT 1 FROM "nav_pf_item" i WHERE i."no_" = l."no_")`);
  if (!missing.length) return 0;

  const rows = await fetchByKeys(pool, spec, 'i.[No_]', missing.map(m => m.no_), CODE_20);
  await bulkUpsert(prisma, spec.table, spec.pk, rows);
  // A key NAV's Item does not hold stays missing and is asked again next run: bounded by their count.
  logger.debug({ referenced: missing.length, written: rows.length }, 'nav-pf item backfill done');
  return rows.length;
}

function syncCustomers(
  pool: mssql.ConnectionPool,
  co: string,
  prisma: PrismaClient,
  logger: Logger,
): Promise<TableSyncStats> {
  return syncIncremental(pool, prisma, logger, {
    table: 'nav_pf_customer',
    pk: ['no_'],
    rowversionColumn: 'c.[timestamp]',
    select: `
        c.[No_]                          AS "no_",
        c.[Name]                         AS "name",
        c.[Name 2]                       AS "name2",
        c.[Address]                      AS "address",
        c.[City]                         AS "city",
        c.[Post Code]                    AS "postCode",
        c.[County]                       AS "county",
        c.[Country_Region Code]          AS "countryRegionCode",
        c.[Phone No_]                    AS "phoneNo",
        c.[Fax No_]                      AS "faxNo",
        c.[E-Mail]                       AS "eMail",
        c.[Business E-Mail]              AS "businessEMail",
        c.[Contact]                      AS "contact",
        c.[Geographical Zone]            AS "geographicalZone",
        c.[Geographical Zone 2]          AS "geographicalZone2",
        c.[Key Account]                  AS "keyAccount",
        c.[Warehouse Speciality Code]    AS "warehouseSpecialityCode",
        c.[Language Code]                AS "languageCode",
        c.[Fast Shipment]                AS "fastShipment",
        c.[Blocked for Assignments]      AS "blockedForAssignments",
        c.[Reason Block Code]            AS "reasonBlockCode",
        c.[Payment Method Code]          AS "paymentMethodCode",
        c.[Payment Terms Code]           AS "paymentTermsCode",
        c.[VAT Registration No_]         AS "vatRegistrationNo",
        c.[Fiscal Code]                  AS "fiscalCode",
        c.[Current Risk]                 AS "currentRisk",
        c.[Risk Rating]                  AS "riskRating",
        c.[PM Failure Assigned Score]    AS "pmFailureAssignedScore",
        c.[Updated Date]                 AS "updatedDate",
        c.[Updated Type]                 AS "updatedType",
        c.[Due Date]                     AS "dueDate",
        c.[Internal Valuation]           AS "internalValuation",
        c.[Valuation Date]               AS "valuationDate",
        c.[Reservation Priority]         AS "reservationPriority",
        ISNULL(TRY_CAST(c.[Authorized Stores Number] AS INT), 0) AS "authorizedStoresNumber",
        c.[Store Distribution]           AS "storeDistribution",
        c.[Store Image]                  AS "storeImage",
        c.[Store Type]                   AS "storeType",
        c.[Various References]           AS "variousReferences",
        c.[Home Page]                    AS "homePage",
        c.[Quality Control]              AS "qualityControl",
        c.[Old Febos No_]                AS "oldFebosNo",
        c.[Old Bridge No_]               AS "oldBridgeNo",
        c.[Purchase Group]               AS "purchaseGroup",
        c.[Distribution Channel]         AS "distributionChannel",
        c.[Credit Manager]               AS "creditManager",
        c.[EAC Labels]                   AS "eacLabels",
        c.[Sovracollo Completo]          AS "sovracolloCompleto",
        c.[Commission Group Code]        AS "commissionGroupCode",
        c.[VAT Bus_ Posting Group]       AS "vatBusPostingGroup",
        c.[Gen_ Bus_ Posting Group]      AS "genBusPostingGroup",
        c.[Customer Posting Group]       AS "customerPostingGroup"
    `,
    from: `[${co}$Customer] c`,
  });
}

function syncShipToAddress(
  pool: mssql.ConnectionPool,
  co: string,
  prisma: PrismaClient,
  logger: Logger,
): Promise<TableSyncStats> {
  return syncIncremental(pool, prisma, logger, {
    table: 'nav_pf_ship_to_address',
    pk: ['customerNo', 'code'],
    rowversionColumn: 'sta.[timestamp]',
    select: `
        sta.[Customer No_]              AS "customerNo",
        sta.[Code]                      AS "code",
        sta.[Geographical Zone 2]       AS "geographicalZone2",
        sta.[Country_Region Code]       AS "countryRegionCode"
    `,
    from: `[${co}$Ship-to Address] sta`,
  });
}

// ─── Lookup tables (read whole every cycle) ───────────────────────────────────

async function syncLookup<T extends Record<string, unknown>>(
  pool: mssql.ConnectionPool,
  co: string,
  prisma: PrismaClient,
  navTable: string,
  pgTable: string,
  pk: readonly string[],
  selectSql: string,
  logger: Logger,
): Promise<TableSyncStats> {
  const t0 = Date.now();
  const req = createSyncRequest(pool, NAV_LONG_QUERY_TIMEOUT_MS);
  const result = await req.query<T>(`SELECT ${selectSql} FROM [${co}$${navTable}]`);
  const rows = result.recordset as Record<string, unknown>[];
  const dur = Date.now() - t0;
  // Rows and state together: a failed write leaves neither.
  await prisma.$transaction(async tx => {
    await bulkUpsert(tx, pgTable, pk, rows);
    await updateSyncState(tx, pgTable, BigInt(0), rows.length, dur);
  }, REPLICA_TX_OPTIONS);
  logger.debug({ table: pgTable, rows: rows.length, ms: dur }, 'nav-pf sync done');
  return { table: pgTable, rowsUpserted: rows.length, durationMs: dur };
}

// ─── Reconciliation (#124 b) ──────────────────────────────────────────────────

/** A document's identity in the replica: its type and number (`PF_LINE_OF_HEADER`). */
const docId = (documentType: number, documentNo: string) => `${documentType}\u0000${documentNo}`;
const lineId = (documentType: number, documentNo: string, lineNo: number) =>
  `${docId(documentType, documentNo)}\u0000${lineNo}`;

/** What the reconciliation's transaction removed, or would remove. */
interface RemovedCounts { headers: number; lines: number; extensions: number; aggregates: number }

/** Thrown to roll the reconciliation back in `report` mode, carrying what it counted. */
class ReportRollback extends Error {
  constructor(readonly counts: RemovedCounts) {
    super('nav-pf reconciliation: report mode');
  }
}

/**
 * The active seasons as NAV holds them, in one statement — the headers LEFT JOIN their lines — so "the
 * header is in scope" and "this line is absent" are one observation. The LEFT JOIN keeps a header with no
 * line left in `inScope`, so its replica lines are removed.
 */
async function readNavScope(pool: mssql.ConnectionPool, co: string, seasons: string[]) {
  const req = createSyncRequest(pool, NAV_LONG_QUERY_TIMEOUT_MS);
  const inClause = bindInClause(req, 's', seasons, mssql.NVarChar(10));
  const nav = await req.query<{
    headerType: number; headerNo: string; documentType: number | null; documentNo: string | null; lineNo: number | null;
  }>(`
    SELECT sh.[Document Type] AS "headerType", sh.[No_] AS "headerNo",
           sl.[Document Type] AS "documentType", sl.[Document No_] AS "documentNo", sl.[Line No_] AS "lineNo"
    FROM [${co}$Sales Header] sh
    LEFT JOIN [${co}$Sales Line] sl
      ON sl.[Document Type] = sh.[Document Type] AND sl.[Document No_] = sh.[No_] AND ${LINE_TYPES}
    WHERE ${DOCUMENT_TYPES} AND sh.[Selling Season Code] IN (${inClause})`);
  const inScope = new Set<string>();
  const navLines = new Set<string>();
  for (const r of nav.recordset) {
    inScope.add(docId(r.headerType, r.headerNo));
    // A line number comes only with a joined line, whose type and number are then set.
    if (r.lineNo !== null) navLines.add(lineId(r.documentType!, r.documentNo!, r.lineNo));
  }
  return { inScope, navLines };
}

/**
 * What the reconciliation writes: the moved headers' NAV rows and the keys to remove. Its large reads
 * stay inside this function, released before the transaction.
 */
async function findRemovals(pool: mssql.ConnectionPool, co: string, prisma: PrismaClient, seasons: string[]) {
  const [{ inScope, navLines }, headers, lines, exts] = await Promise.all([
    readNavScope(pool, co, seasons),
    prisma.navPfSalesHeader.findMany({ select: { no_: true, documentType: true, sellingSeasonCode: true } }),
    prisma.navPfSalesLine.findMany({ select: { documentType: true, documentNo: true, lineNo: true } }),
    prisma.navPfSalesHeaderExt.findMany({ select: { documentType: true, documentNo: true } }),
  ]);

  // Replica headers of the active seasons NAV does not list there: moved out of them, or gone.
  const candidates = headers.filter(h =>
    DOCUMENT_TYPE_CODES.some(t => t === h.documentType) &&
    seasons.includes(h.sellingSeasonCode ?? '') &&
    !inScope.has(docId(h.documentType, h.no_)));
  const candidateIds = new Set(candidates.map(h => docId(h.documentType, h.no_)));
  const rowId = (r: Record<string, unknown>) => docId(Number(r['documentType']), String(r['no_']));
  const held = (await fetchByKeys(pool, salesHeaderSpec(co), 'sh.[No_]', candidates.map(h => h.no_), CODE_20))
    // One number can exist under both types: only the candidate's own document counts.
    .filter(r => candidateIds.has(rowId(r)));
  const heldIds = new Set(held.map(rowId));
  const goneNos = candidates.filter(h => !heldIds.has(docId(h.documentType, h.no_))).map(h => h.no_);
  const gone = new Set(goneNos);
  const replicaDocs = new Set(headers.filter(h => !gone.has(h.no_)).map(h => docId(h.documentType, h.no_)));

  return {
    held,
    goneNos,
    // A line NAV does not list for a header in scope, or left without a header.
    doomedLines: lines.filter(l => {
      const doc = docId(l.documentType, l.documentNo);
      return !navLines.has(lineId(l.documentType, l.documentNo, l.lineNo)) && (inScope.has(doc) || !replicaDocs.has(doc));
    }),
    // An extension left without a header, whose document NAV does not list in scope either.
    doomedExts: exts.filter(e => {
      const doc = docId(e.documentType, e.documentNo);
      return !replicaDocs.has(doc) && !inScope.has(doc);
    }),
  };
}

/**
 * Removes from the replica the active-season documents and lines NAV no longer holds, with their
 * extensions and pre-aggregated rows (#124 b). NAV is only read.
 *
 * A replica header missing from NAV's active seasons is read again by key, with no season: NAV still
 * holding it means it moved out of the active seasons, and it is kept with NAV's row; only a header NAV no
 * longer holds is removed. An orphan line or extension NAV still lists (its header not yet replicated)
 * stays: the header's page brings it back next run. Rows of other seasons stay.
 *
 * The removals run in one transaction; in `report` mode it is rolled back once counted, so the counts are
 * exactly what `apply` removes.
 */
async function reconcilePortafoglio(
  pool: mssql.ConnectionPool,
  co: string,
  prisma: PrismaClient,
  seasons: string[],
  mode: PortafoglioPruneMode,
  logger: Logger,
): Promise<PortafoglioPruneCounts> {
  const t0 = Date.now();
  const { held, goneNos, doomedLines, doomedExts } = await findRemovals(pool, co, prisma, seasons);

  // A moved document's new row is a sync update, not a removal: written in either mode, so it leaves the
  // candidates and the active season's report at once.
  await bulkUpsert(prisma, PORTAFOGLIO_STATE_TABLE, ['no_'], held);

  const counts = await prisma.$transaction(async tx => {
    const headers = await tx.navPfSalesHeader.deleteMany({ where: { no_: { in: goneNos } } });
    const lines = await tx.$executeRaw(Prisma.sql`
      DELETE FROM "nav_pf_sales_line" WHERE ("documentType", "documentNo", "lineNo") IN (
        SELECT * FROM unnest(${doomedLines.map(l => l.documentType)}::int[], ${doomedLines.map(l => l.documentNo)}::text[],
                             ${doomedLines.map(l => l.lineNo)}::int[]))`);
    const extensions = await tx.$executeRaw(Prisma.sql`
      DELETE FROM "nav_pf_sales_header_ext" WHERE ("documentType", "documentNo") IN (
        SELECT * FROM unnest(${doomedExts.map(e => e.documentType)}::int[], ${doomedExts.map(e => e.documentNo)}::text[]))`);
    // Aggregates carry no document type: they go with the last replica header of their number.
    const dates = await tx.$executeRaw(Prisma.sql`
      DELETE FROM "nav_pf_date_prenotazione" d
      WHERE NOT EXISTS (SELECT 1 FROM "nav_pf_sales_header" h WHERE h.no_ = d."salesDocumentNo")`);
    const picks = await tx.$executeRaw(Prisma.sql`
      DELETE FROM "nav_pf_ddt_picking" p
      WHERE NOT EXISTS (SELECT 1 FROM "nav_pf_sales_header" h WHERE h.no_ = p."orderNo")`);
    const removed = { headers: headers.count, lines, extensions, aggregates: dates + picks };
    if (mode === 'report') throw new ReportRollback(removed);
    return removed;
  }, REPLICA_TX_OPTIONS).catch((err: unknown) => {
    if (err instanceof ReportRollback) return err.counts;
    throw err;
  });

  const pruned = { headers: counts.headers, lines: counts.lines, moved: held.length, applied: mode === 'apply' };
  logger.info({ ...pruned, extensions: counts.extensions, aggregates: counts.aggregates, mode, ms: Date.now() - t0 },
    'nav-pf reconciliation done');
  return pruned;
}

// ─── Pre-aggregated tables (replaced per batch of replica document numbers) ───

/**
 * Reads a pre-aggregated table from NAV per `KEY_BATCH` of document numbers and, per batch in one
 * transaction, upserts the rows NAV returns and removes those of the batch's documents it no longer
 * returns (L46): unchanged rows are not rewritten.
 */
async function replaceAggregates(
  pool: mssql.ConnectionPool,
  prisma: PrismaClient,
  docNos: string[],
  logger: Logger,
  { table, pk, query, removeOthers }: {
    table: string;
    pk: readonly string[];
    /** The NAV statement for one batch, given its bound `IN` list. */
    query: (inClause: string) => string;
    /** Deletes the rows of `batch`'s documents whose key is not among `rows`. */
    removeOthers: (tx: Prisma.TransactionClient, batch: string[], rows: Record<string, unknown>[]) => Promise<unknown>;
  },
): Promise<TableSyncStats> {
  const t0 = Date.now();
  let totalRows = 0;

  for (let i = 0; i < docNos.length; i += KEY_BATCH) {
    const batch = docNos.slice(i, i + KEY_BATCH);
    const req = createSyncRequest(pool, NAV_LONG_QUERY_TIMEOUT_MS);
    const result = await req.query<Record<string, unknown>>(query(bindInClause(req, 'd', batch, CODE_20)));
    const rows = result.recordset as Record<string, unknown>[];
    await prisma.$transaction(async tx => {
      await bulkUpsert(tx, table, pk, rows);
      await removeOthers(tx, batch, rows);
    }, REPLICA_TX_OPTIONS);
    totalRows += rows.length;
  }

  const dur = Date.now() - t0;
  logger.debug({ table, rows: totalRows, ms: dur }, 'nav-pf sync done');
  return { table, rowsUpserted: totalRows, durationMs: dur };
}

function syncDatePrenotazione(
  pool: mssql.ConnectionPool,
  co: string,
  prisma: PrismaClient,
  docNos: string[],
  logger: Logger,
): Promise<TableSyncStats> {
  return replaceAggregates(pool, prisma, docNos, logger, {
    table: 'nav_pf_date_prenotazione',
    pk: ['salesDocumentNo', 'salesLineNo'],
    removeOthers: (tx, batch, rows) => tx.$executeRaw(Prisma.sql`
      DELETE FROM "nav_pf_date_prenotazione" WHERE "salesDocumentNo" = ANY(${batch}) AND ("salesDocumentNo", "salesLineNo") NOT IN (
        SELECT * FROM unnest(${rows.map(r => String(r['salesDocumentNo']))}::text[], ${rows.map(r => Number(r['salesLineNo']))}::int[]))`),
    query: inClause => `
      SELECT
        ral.[Sales Document No_] AS "salesDocumentNo",
        ral.[Sales Line No_]     AS "salesLineNo",
        MAX(ral.[Date Reservation]) AS "dateReservation"
      FROM [${co}$Reserv__Assign_ Link] ral
      WHERE ral.[Reserv__Assign_ Type] = 1
        AND ral.[Sales Document No_] IN (${inClause})
      GROUP BY ral.[Sales Document No_], ral.[Sales Line No_]
    `,
  });
}

function syncDdtPicking(
  pool: mssql.ConnectionPool,
  co: string,
  prisma: PrismaClient,
  docNos: string[],
  logger: Logger,
): Promise<TableSyncStats> {
  return replaceAggregates(pool, prisma, docNos, logger, {
    table: 'nav_pf_ddt_picking',
    pk: ['orderNo', 'orderLineNo'],
    removeOthers: (tx, batch, rows) => tx.$executeRaw(Prisma.sql`
      DELETE FROM "nav_pf_ddt_picking" WHERE "orderNo" = ANY(${batch}) AND ("orderNo", "orderLineNo") NOT IN (
        SELECT * FROM unnest(${rows.map(r => String(r['orderNo']))}::text[], ${rows.map(r => Number(r['orderLineNo']))}::int[]))`),
    query: inClause => `
      SELECT
        dpl.[Order No_]      AS "orderNo",
        dpl.[Order Line No_] AS "orderLineNo",
        SUM(ISNULL(TRY_CAST(dpl.[No_ of Pairs] AS FLOAT), 0))                                   AS "pairsTotale",
        SUM(ISNULL(TRY_CAST(dpl.[Quantity]      AS FLOAT), 0))                                   AS "qtyTotale",
        SUM(CASE WHEN dph.[Status] = 1  THEN ISNULL(TRY_CAST(dpl.[No_ of Pairs] AS FLOAT), 0) ELSE 0 END) AS "pairsRilasciate",
        SUM(CASE WHEN dph.[Status] = 1  THEN ISNULL(TRY_CAST(dpl.[Quantity]      AS FLOAT), 0) ELSE 0 END) AS "qtyRilasciate",
        SUM(CASE WHEN dph.[Status] = 0  THEN ISNULL(TRY_CAST(dpl.[No_ of Pairs] AS FLOAT), 0) ELSE 0 END) AS "pairsAperte",
        SUM(CASE WHEN dph.[Status] = 0  THEN ISNULL(TRY_CAST(dpl.[Quantity]      AS FLOAT), 0) ELSE 0 END) AS "qtyAperte",
        SUM(CASE WHEN dph.[Status] = 41 THEN ISNULL(TRY_CAST(dpl.[No_ of Pairs] AS FLOAT), 0) ELSE 0 END) AS "pairsDaInviareWmsps",
        SUM(CASE WHEN dph.[Status] = 41 THEN ISNULL(TRY_CAST(dpl.[Quantity]      AS FLOAT), 0) ELSE 0 END) AS "qtyDaInviareWmsps",
        SUM(CASE WHEN dph.[Status] = 42 THEN ISNULL(TRY_CAST(dpl.[No_ of Pairs] AS FLOAT), 0) ELSE 0 END) AS "pairsInviatoWmsps",
        SUM(CASE WHEN dph.[Status] = 42 THEN ISNULL(TRY_CAST(dpl.[Quantity]      AS FLOAT), 0) ELSE 0 END) AS "qtyInviatoWmsps",
        SUM(CASE WHEN dph.[Status] = 43 THEN ISNULL(TRY_CAST(dpl.[No_ of Pairs] AS FLOAT), 0) ELSE 0 END) AS "pairsEvasoWmsps",
        SUM(CASE WHEN dph.[Status] = 43 THEN ISNULL(TRY_CAST(dpl.[Quantity]      AS FLOAT), 0) ELSE 0 END) AS "qtyEvasoWmsps"
      FROM [${co}$DDT_Picking Line] dpl
      INNER JOIN [${co}$DDT_Picking Header] dph
        ON dpl.[Document Type] = dph.[Document Type]
        AND dpl.[Document No_] = dph.[No_]
      WHERE dpl.[Type] IN (19, 20)
        AND dph.[Document Type] = 0
        AND dph.[Status] IN (0, 1, 41, 42, 43)
        AND dpl.[Order No_] IN (${inClause})
      GROUP BY dpl.[Order No_], dpl.[Order Line No_]
    `,
  });
}

// ─── Orchestrator ──────────────────────────────────────────────────────────────

/**
 * Runs a full NAV → PostgreSQL sync cycle for all order portfolio tables.
 * With no active season it queries NAV for nothing and returns with no error, after recording the
 * empty scope. A table that fails does not stop the others, but fails the run: its message is in
 * `error`. Only a run with no failure records its seasons as `completedScope`, which
 * `portafoglioSeasonState` reads before a report serves the season.
 *
 * @param pool - Already-connected mssql connection pool.
 * @param company - Raw NAV company name (e.g. 'NewEra') — sanitized internally.
 * @param options.prune - The reconciliation's mode: `report` (default) counts and rolls back.
 * @returns Sync stats per table, active season codes, the reconciliation's counts, total duration, and
 *   an error string when the run failed as a whole or any step did.
 */
export async function syncPortafoglioNow(
  pool: mssql.ConnectionPool,
  company: string,
  prisma: PrismaClient,
  logger: Logger,
  { prune = 'report' }: { prune?: PortafoglioPruneMode } = {},
): Promise<PortafoglioSyncResult> {
  const t0 = Date.now();
  const co = sanitizeCompany(company);
  const log = logger.child({ service: 'nav-portafoglio-sync' });

  // Active seasons from the local DB
  const activeSeasonsRaw = await prisma.season.findMany({
    where: { isActive: true },
    select: { code: true },
    orderBy: { code: 'desc' },
  });
  const seasonCodes = activeSeasonsRaw.map(s => s.code);

  try {
    // A season outside this run stops counting as completed now, whatever the run's outcome: its
    // replica rows no longer follow NAV, and it must be read again before the report serves it.
    const state = await prisma.navPfSyncState.findUnique({ where: { tableName: PORTAFOGLIO_STATE_TABLE } });
    const stillCovered = state?.completedScope.filter(code => seasonCodes.includes(code)) ?? [];
    if (state && stillCovered.length < state.completedScope.length) {
      await prisma.navPfSyncState.update({ where: { tableName: PORTAFOGLIO_STATE_TABLE }, data: { completedScope: stillCovered } });
    }
    // With no season the watermarks stay; the empty scope makes a season added back a scope change, read from 0.
    if (!seasonCodes.length) {
      await prisma.navPfSyncState.updateMany({ where: { tableName: { in: SEASON_SCOPED_TABLES } }, data: { scope: [] } });
    }
  } catch (err) {
    log.error({ err }, 'nav-pf sync state not narrowed');
    return { stats: [], totalDurationMs: Date.now() - t0, seasonCodes, error: toErrorMessage(err) };
  }

  // Nothing to sync is not a failed sync: no error, or every interval would alert the admins.
  if (!seasonCodes.length) {
    log.warn('No active season — portfolio sync skipped');
    return { stats: [], totalDurationMs: 0, seasonCodes: [] };
  }

  log.info({ seasonCodes }, 'nav-pf sync start');
  const stats: TableSyncStats[] = [];
  // Tables that failed while the others went on (CLAUDE.md rule 2): the run still fails.
  const failures: string[] = [];
  const failed = (reason: unknown) => failures.push(toErrorMessage(reason));
  let pruned: PortafoglioPruneCounts | undefined;

  try {
    // 1. Sales Header first (the others depend on the doc_nos)
    stats.push(await syncSalesHeader(pool, co, prisma, seasonCodes, log));

    // 2. Tables that depend on Sales Header + independent tables (in parallel)
    const parallel = await Promise.allSettled([
      syncIncremental(pool, prisma, log, salesLineSpec(co, seasonCodes)),
      syncIncremental(pool, prisma, log, salesHeaderExtSpec(co, seasonCodes)),
      syncIncremental(pool, prisma, log, itemSpec(co)),
      syncCustomers(pool, co, prisma, log),
      syncShipToAddress(pool, co, prisma, log),
      // Lookup tables via generic helper
      syncLookup(pool, co, prisma, 'Salesperson_Purchaser', 'nav_pf_salesperson', ['code'] as const,
        `[Code] AS "code", [Name] AS "name", CONVERT(BIGINT, [timestamp]) AS "navRowversion"`, log),
      syncLookup(pool, co, prisma, 'Variable Code', 'nav_pf_variable_code', ['variableGroup', 'variableCode'] as const,
        `[Variable Group] AS "variableGroup", [Variable Code] AS "variableCode", [Description] AS "description", CONVERT(BIGINT, [timestamp]) AS "navRowversion"`, log),
      syncLookup(pool, co, prisma, 'Geographical Zone', 'nav_pf_geo_zone', ['code'] as const,
        `[Code] AS "code", [Description] AS "description", CONVERT(BIGINT, [timestamp]) AS "navRowversion"`, log),
      syncLookup(pool, co, prisma, 'Shipment Method', 'nav_pf_shipment_method', ['code'] as const,
        `[Code] AS "code", [Description] AS "description", CONVERT(BIGINT, [timestamp]) AS "navRowversion"`, log),
      syncLookup(pool, co, prisma, 'Transport Reason Code', 'nav_pf_transport_reason', ['code'] as const,
        `[Code] AS "code", [Description] AS "description", CONVERT(BIGINT, [timestamp]) AS "navRowversion"`, log),
      syncLookup(pool, co, prisma, 'Budget Header', 'nav_pf_budget_header', ['no_'] as const,
        `[No_] AS "no_", [Budget Area] AS "budgetArea", CONVERT(BIGINT, [timestamp]) AS "navRowversion"`, log),
      syncLookup(pool, co, prisma, 'Vendor', 'nav_pf_vendor', ['no_'] as const,
        `[No_] AS "no_", [Name] AS "name", CONVERT(BIGINT, [timestamp]) AS "navRowversion"`, log),
    ]);

    for (const r of parallel) {
      if (r.status === 'fulfilled') {
        stats.push(r.value);
      } else {
        log.error({ err: r.reason }, 'nav-pf parallel sync error');
        failed(r.reason);
      }
    }

    // After lines and items: it reads which line items the item replica still lacks.
    await backfillItems(pool, co, prisma, log).catch((err: unknown) => {
      log.error({ err }, 'nav-pf item backfill error');
      failures.push(`nav_pf_item backfill: ${toErrorMessage(err)}`);
    });

    // 3. Reconciliation, on the tables just synced; before the aggregates, which follow its headers.
    // Only counting, it cannot fail the run: the replica is then exactly what the table syncs wrote.
    pruned = await reconcilePortafoglio(pool, co, prisma, seasonCodes, prune, log).catch((err: unknown) => {
      log.error({ err, mode: prune }, 'nav-pf reconciliation error');
      if (prune === 'apply') failures.push(`reconciliation: ${toErrorMessage(err)}`);
      return undefined;
    });

    // 4. Pre-aggregated (they depend on a populated nav_pf_sales_header).
    //    Doc numbers read once and shared between the two syncs.
    const headers = await prisma.navPfSalesHeader.findMany({ select: { no_: true } });
    const docNos = headers.map(h => h.no_);

    const [prenotDate, ddt] = await Promise.allSettled([
      syncDatePrenotazione(pool, co, prisma, docNos, log),
      syncDdtPicking(pool, co, prisma, docNos, log),
    ]);
    if (prenotDate.status === 'fulfilled') stats.push(prenotDate.value);
    else {
      log.error({ err: prenotDate.reason }, 'nav-pf date_prenotazione sync error');
      failed(prenotDate.reason);
    }
    if (ddt.status === 'fulfilled') stats.push(ddt.value);
    else {
      log.error({ err: ddt.reason }, 'nav-pf ddt_picking sync error');
      failed(ddt.reason);
    }

  } catch (err) {
    const msg = toErrorMessage(err);
    log.error({ err }, 'nav-pf sync fatal error');
    return { stats, totalDurationMs: Date.now() - t0, seasonCodes, error: msg };
  }

  const total = Date.now() - t0;
  const totalRows = stats.reduce((s, x) => s + x.rowsUpserted, 0);
  if (failures.length > 0) {
    log.error({ totalRows, ms: total, tables: stats.length, failures }, 'nav-pf sync completed with failed tables');
    return { stats, totalDurationMs: total, seasonCodes, pruned, error: `${failures.length} tabelle non sincronizzate: ${failures.join('; ')}` };
  }
  try {
    await prisma.navPfSyncState.update({ where: { tableName: PORTAFOGLIO_STATE_TABLE }, data: { completedScope: seasonCodes } });
  } catch (err) {
    log.error({ err }, 'nav-pf completed scope not recorded');
    return { stats, totalDurationMs: total, seasonCodes, pruned, error: toErrorMessage(err) };
  }
  log.info({ totalRows, ms: total, tables: stats.length }, 'nav-pf sync completed');

  return { stats, totalDurationMs: total, seasonCodes, pruned };
}
