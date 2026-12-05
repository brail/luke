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
 *  - Lookup tables (Salesperson, GeoZone, etc.): full sync each cycle (small tables).
 *  - DatePrenotazione / DdtPicking: full-refresh aggregated query, scoped to
 *    document numbers already present in nav_pf_sales_header.
 *
 * Designed to run every 5 minutes as a background job.
 * After the initial full sync, subsequent runs are typically under 10 seconds.
 */

import mssql from 'mssql';

import { toErrorMessage } from '@luke/core';
import { Prisma, type PrismaClient } from '@luke/db';

import { sanitizeCompany } from '../config.js';

import {
  bulkUpsert,
  fetchByKeys,
  KEY_BATCH,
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
  error?: string;
}

// ─── Constants ────────────────────────────────────────────────────────────────

/** The sync-state row that records which seasons the last completed run covered (`completedScope`). */
export const PORTAFOGLIO_STATE_TABLE = 'nav_pf_sales_header';

const SALES_LINE_TABLE = 'nav_pf_sales_line';
const SALES_HEADER_EXT_TABLE = 'nav_pf_sales_header_ext';

/** The season-scoped tables: their watermark holds only for the seasons in their stored scope. */
const SEASON_SCOPED_TABLES = [PORTAFOGLIO_STATE_TABLE, SALES_LINE_TABLE, SALES_HEADER_EXT_TABLE];

/**
 * Headers per page. Each page also writes its lines and extensions in the same transaction: the prod
 * replica holds 11 lines per order on average, 34 at the 95th percentile and 230 at most (2026-12-05).
 */
const HEADER_CHUNK = 1_000;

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
    table: PORTAFOGLIO_STATE_TABLE,
    scope: seasons,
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
    where: req => {
      const inClause = bindInClause(req, 's', seasons, mssql.NVarChar(10));
      return `sh.[Document Type] IN (1, 5)
        AND sh.[Selling Season Code] IN (${inClause})`;
    },
  });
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
      return `sl.[Type] IN (19, 20)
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
      return `sh.[Selling Season Code] IN (${inClause})`;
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
            AND sl.[Type] IN (19, 20)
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

// ─── Lookup tables (full sync every cycle) ────────────────────────────────────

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
  await bulkUpsert(prisma, pgTable, pk, rows);
  const dur = Date.now() - t0;
  await updateSyncState(prisma, pgTable, BigInt(0), rows.length, dur);
  logger.debug({ table: pgTable, rows: rows.length, ms: dur }, 'nav-pf sync done');
  return { table: pgTable, rowsUpserted: rows.length, durationMs: dur };
}

// ─── Pre-aggregated tables (full refresh scoped to the active doc_nos) ─────────

async function syncDatePrenotazione(
  pool: mssql.ConnectionPool,
  co: string,
  prisma: PrismaClient,
  docNos: string[],
  logger: Logger,
): Promise<TableSyncStats> {
  const TABLE = 'nav_pf_date_prenotazione';
  const t0 = Date.now();
  if (!docNos.length) {
    return { table: TABLE, rowsUpserted: 0, durationMs: 0 };
  }

  let totalRows = 0;

  for (let i = 0; i < docNos.length; i += KEY_BATCH) {
    const batch = docNos.slice(i, i + KEY_BATCH);
    const req = createSyncRequest(pool, NAV_LONG_QUERY_TIMEOUT_MS);
    const inClause = bindInClause(req, 'd', batch, CODE_20);

    const result = await req.query<Record<string, unknown>>(`
      SELECT
        ral.[Sales Document No_] AS "salesDocumentNo",
        ral.[Sales Line No_]     AS "salesLineNo",
        MAX(ral.[Date Reservation]) AS "dateReservation"
      FROM [${co}$Reserv__Assign_ Link] ral
      WHERE ral.[Reserv__Assign_ Type] = 1
        AND ral.[Sales Document No_] IN (${inClause})
      GROUP BY ral.[Sales Document No_], ral.[Sales Line No_]
    `);

    const rows = result.recordset as Record<string, unknown>[];
    if (rows.length) {
      await bulkUpsert(prisma, TABLE, ['salesDocumentNo', 'salesLineNo'], rows);
      totalRows += rows.length;
    }
  }

  const dur = Date.now() - t0;
  logger.debug({ table: TABLE, rows: totalRows, ms: dur }, 'nav-pf sync done');
  return { table: TABLE, rowsUpserted: totalRows, durationMs: dur };
}

async function syncDdtPicking(
  pool: mssql.ConnectionPool,
  co: string,
  prisma: PrismaClient,
  docNos: string[],
  logger: Logger,
): Promise<TableSyncStats> {
  const TABLE = 'nav_pf_ddt_picking';
  const t0 = Date.now();
  if (!docNos.length) {
    return { table: TABLE, rowsUpserted: 0, durationMs: 0 };
  }

  let totalRows = 0;

  for (let i = 0; i < docNos.length; i += KEY_BATCH) {
    const batch = docNos.slice(i, i + KEY_BATCH);
    const req = createSyncRequest(pool, NAV_LONG_QUERY_TIMEOUT_MS);
    const inClause = bindInClause(req, 'd', batch, CODE_20);

    const result = await req.query<Record<string, unknown>>(`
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
    `);

    const rows = result.recordset as Record<string, unknown>[];
    if (rows.length) {
      await bulkUpsert(prisma, TABLE, ['orderNo', 'orderLineNo'], rows);
      totalRows += rows.length;
    }
  }

  const dur = Date.now() - t0;
  logger.debug({ table: TABLE, rows: totalRows, ms: dur }, 'nav-pf sync done');
  return { table: TABLE, rowsUpserted: totalRows, durationMs: dur };
}

// ─── Orchestrator ──────────────────────────────────────────────────────────────

/**
 * Runs a full NAV → PostgreSQL sync cycle for all order portfolio tables.
 * With no active season it queries NAV for nothing and returns with no error, after recording the
 * empty scope. A table that fails does not stop the others, but fails the run: its message is in
 * `error`. Only a run with no failure records its seasons as `completedScope`, which the portfolio
 * report reads to choose the replica over NAV.
 *
 * @param pool - Already-connected mssql connection pool.
 * @param company - Raw NAV company name (e.g. 'NewEra') — sanitized internally.
 * @returns Sync stats per table, active season codes, total duration, and an error string when the
 *   run failed as a whole or any table did.
 */
export async function syncPortafoglioNow(
  pool: mssql.ConnectionPool,
  company: string,
  prisma: PrismaClient,
  logger: Logger,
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

    // 3. Pre-aggregated (they depend on a populated nav_pf_sales_header).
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
    return { stats, totalDurationMs: total, seasonCodes, error: `${failures.length} tabelle non sincronizzate: ${failures.join('; ')}` };
  }
  try {
    await prisma.navPfSyncState.update({ where: { tableName: PORTAFOGLIO_STATE_TABLE }, data: { completedScope: seasonCodes } });
  } catch (err) {
    log.error({ err }, 'nav-pf completed scope not recorded');
    return { stats, totalDurationMs: total, seasonCodes, error: toErrorMessage(err) };
  }
  log.info({ totalRows, ms: total, tables: stats.length }, 'nav-pf sync completed');

  return { stats, totalDurationMs: total, seasonCodes };
}
