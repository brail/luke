/**
 * NAV → PostgreSQL sync for KIMO-FASHION tables.
 *
 * Scope: the two KIMO-FASHION tables, Sales Order Hdr and Line, header first,
 * each incremental via SQL Server rowversion. No season filter: all basket
 * records are replicated (baskets lack a season field). No lookup table is
 * synced here.
 *
 * Designed to run every N minutes as a background job.
 * Uses nav_pf_sync_state for tracking (same schema, "nav_kimo_*" table names).
 */

import { toErrorMessage } from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { sanitizeCompany } from '../config.js';

import { syncIncremental, type TableSyncStats } from './pgUpsert.js';

import type mssql from 'mssql';
import type { Logger } from 'pino';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface KimoSyncResult {
  stats: TableSyncStats[];
  totalDurationMs: number;
  error?: string;
}

// ─── Constants ────────────────────────────────────────────────────────────────

/**
 * The sync-state row that records the KIMO run's outcome: `completedAt`, end of the last run that synced both
 * tables (KIMO's completion marker, #319), written with `failedAt` cleared; `failedAt`, set by the scheduler when a
 * run fails.
 */
export const KIMO_STATE_TABLE = 'nav_kimo_sales_header';

/** Kimo tables have BIGINT PK plus rowversion. */
const KIMO_BIGINT_COLS = ['navRowversion', 'entryNo', 'headerEntryNo'] as const;

// ─── Per-table sync functions ─────────────────────────────────────────────────

function syncKimoSalesHeader(
  pool: mssql.ConnectionPool,
  co: string,
  prisma: PrismaClient,
  logger: Logger,
): Promise<TableSyncStats> {
  return syncIncremental(pool, prisma, logger, {
    table: KIMO_STATE_TABLE,
    pk: ['entryNo'],
    rowversionColumn: 'kh.[timestamp]',
    bigintCols: KIMO_BIGINT_COLS,
    select: `
        kh.[Entry No_]                       AS "entryNo",
        kh.[Trademark Code]                  AS "trademarkCode",
        kh.[Selling Season Code]             AS "sellingSeasonCode",
        kh.[Salesperson Code NAV]            AS "salespersonCodeNav",
        kh.[Assigned Sales Document No_]     AS "assignedSalesDocumentNo",
        kh.[Sell-to Customer No_]            AS "sellToCustomerNo",
        kh.[Create SO Date Time]             AS "createSoDateTime",
        kh.[Release SO Date Time]            AS "releaseSoDateTime",
        kh.[KIMO Document Type]              AS "kimoDocumentType"
    `,
    from: `[${co}$KIMO-FASHION Sales Order Hdr] kh`,
  });
}

function syncKimoSalesLines(
  pool: mssql.ConnectionPool,
  co: string,
  prisma: PrismaClient,
  logger: Logger,
): Promise<TableSyncStats> {
  return syncIncremental(pool, prisma, logger, {
    table: 'nav_kimo_sales_line',
    pk: ['entryNo'],
    rowversionColumn: 'kl.[timestamp]',
    bigintCols: KIMO_BIGINT_COLS,
    select: `
        kl.[Entry No_]                       AS "entryNo",
        kl.[Header Entry No_]                AS "headerEntryNo",
        kl.[No_]                             AS "no_",
        kl.[Model Item No_]                  AS "modelItemNo",
        kl.[Color Code]                      AS "colorCode",
        kl.[Size Code]                       AS "sizeCode",
        ISNULL(TRY_CAST(kl.[Quantity]        AS FLOAT), 0) AS "quantity",
        ISNULL(TRY_CAST(kl.[Line Amount]     AS FLOAT), 0) AS "lineAmount",
        kl.[KIMO_FASHION SO Reference]       AS "kimoFashionSoReference",
        kl.[Type]                            AS "type"
    `,
    from: `[${co}$KIMO-FASHION Sales Order Line] kl`,
  });
}

// ─── Orchestrator ──────────────────────────────────────────────────────────────

/**
 * Runs a full NAV → PostgreSQL sync cycle for all KIMO-FASHION tables.
 * Syncs header table first (lines depend on it for logical integrity), then lines.
 * Only a run whose two tables both succeed records `completedAt`; a failed write of it fails the run.
 *
 * @param pool - Already-connected mssql connection pool.
 * @param company - Raw NAV company name (e.g. 'NewEra') — sanitized internally.
 * @returns Sync stats per table plus total duration. Includes an error string on fatal failure.
 */
export async function syncKimoNow(
  pool: mssql.ConnectionPool,
  company: string,
  prisma: PrismaClient,
  logger: Logger,
): Promise<KimoSyncResult> {
  const t0 = Date.now();
  const co = sanitizeCompany(company);
  const log = logger.child({ service: 'nav-kimo-sync' });

  log.info('nav-kimo sync start');
  const stats: TableSyncStats[] = [];

  try {
    // Header first (lines depend on headers for logical integrity)
    stats.push(await syncKimoSalesHeader(pool, co, prisma, log));

    // Lines
    stats.push(await syncKimoSalesLines(pool, co, prisma, log));

    const completedAt = new Date();
    await prisma.navPfSyncState.upsert({
      where: { tableName: KIMO_STATE_TABLE },
      create: { tableName: KIMO_STATE_TABLE, completedAt },
      update: { completedAt, failedAt: null },
    });
  } catch (err) {
    const msg = toErrorMessage(err);
    log.error({ err }, 'nav-kimo sync fatal error');
    return {
      stats,
      totalDurationMs: Date.now() - t0,
      error: msg,
    };
  }

  const totalDurationMs = Date.now() - t0;
  log.info({ tables: stats.length, totalMs: totalDurationMs }, 'nav-kimo sync complete');
  return { stats, totalDurationMs };
}
