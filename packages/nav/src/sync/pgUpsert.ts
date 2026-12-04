import mssql from 'mssql';

import type { PrismaClient } from '@luke/db';

import { createSyncRequest, NAV_LONG_QUERY_TIMEOUT_MS } from './utils.js';

import type { Logger } from 'pino';

/**
 * Shared upsert/watermark helpers for the nav-pf and nav-kimo PostgreSQL replica sync jobs.
 * Both jobs write into local `nav_pf_*` / `nav_kimo_*` tables using the same
 * generic bulk-upsert + rowversion-watermark pattern.
 */

export interface TableSyncStats {
  table: string;
  rowsUpserted: number;
  durationMs: number;
}

const PG_BATCH = 500;

/** Rows per SELECT on SQL Server per cycle (chunking). */
export const SS_CHUNK = 3_000;

/**
 * Generic bulk upsert via raw SQL.
 * Column names are validated internally (not user input): $executeRawUnsafe is safe.
 * PK columns are not included in DO UPDATE SET; rows made only of key columns are inserted with
 * DO NOTHING. Every row must have the first row's columns: the rows of one SELECT always do, and a row
 * that does not would otherwise have its missing columns written as NULL.
 *
 * @param bigintCols - Columns that PostgreSQL expects as BIGINT: mssql returns them
 *   as string/JS number, here they are converted to BigInt. Declared by caller
 *   because they depend on the table (e.g. kimo: entryNo/headerEntryNo).
 */
export async function bulkUpsert(
  prisma: PrismaClient,
  table: string,
  pk: readonly string[],
  rows: Record<string, unknown>[],
  bigintCols: readonly string[] = ['navRowversion'],
): Promise<void> {
  if (!rows.length) return;
  const cols = Object.keys(rows[0]!);
  const shape = cols.join('\u0000');
  if (rows.some(row => Object.keys(row).join('\u0000') !== shape)) {
    throw new Error(`bulkUpsert ${table}: rows do not all have the same columns`);
  }
  const nonPk = cols.filter(c => !pk.includes(c));

  const colList = cols.map(c => `"${c}"`).join(', ');
  const pkList  = pk.map(c => `"${c}"`).join(', ');
  const onConflict = nonPk.length
    ? `DO UPDATE SET ${nonPk.map(c => `"${c}" = EXCLUDED."${c}"`).join(', ')}`
    : 'DO NOTHING';

  for (let i = 0; i < rows.length; i += PG_BATCH) {
    const chunk = rows.slice(i, i + PG_BATCH);
    const params: unknown[] = [];
    const vals = chunk.map(row => {
      const placeholders = cols.map(c => {
        let val = row[c] ?? null;
        if (bigintCols.includes(c) && (typeof val === 'string' || typeof val === 'number')) {
          val = BigInt(val);
        }
        params.push(val);
        return `$${params.length}`;
      });
      return `(${placeholders.join(', ')})`;
    });
    // nosemgrep: luke-prisma-raw-unsafe -- identifiers (table and columns) are controlled internally by the caller, never by user input; values are always bound as parameters ($1, $2...)
    await prisma.$executeRawUnsafe(
      `INSERT INTO "${table}" (${colList}) VALUES ${vals.join(', ')} ON CONFLICT (${pkList}) ${onConflict}`,
      ...params,
    );
  }
}

export async function getLastRowversion(prisma: PrismaClient, tableName: string): Promise<bigint> {
  const s = await prisma.navPfSyncState.findUnique({ where: { tableName } });
  return s?.lastRowversion ?? BigInt(0);
}

export async function updateSyncState(
  prisma: PrismaClient,
  tableName: string,
  lastRowversion: bigint,
  rowCount: number,
  durationMs: number,
): Promise<void> {
  await prisma.navPfSyncState.upsert({
    where:  { tableName },
    create: { tableName, lastRowversion, rowCount, lastDurationMs: durationMs, lastSyncedAt: new Date() },
    update: { lastRowversion, rowCount, lastDurationMs: durationMs, lastSyncedAt: new Date() },
  });
}

/** Spec of a table replicated incrementally through a rowversion watermark. */
export interface IncrementalSyncSpec {
  /** Target PG table name (also used as the key in nav_pf_sync_state). */
  table: string;
  pk: readonly string[];
  /** The replicated table's rowversion column as the query names it, e.g. `sh.[timestamp]`. */
  rowversionColumn: string;
  /** The column list, without the rowversion: the loop adds it as `navRowversion`. */
  select: string;
  /** The FROM clause body: the table with its alias, and any joins. */
  from: string;
  /** The table's own filter, binding its parameters on the request; the loop ANDs the rowversion window. */
  where?: (req: mssql.Request) => string;
  /** BIGINT columns for bulkUpsert (default: ['navRowversion']). */
  bigintCols?: readonly string[];
}

/**
 * The rowversion range one run reads: above the watermark, below `MIN_ACTIVE_ROWVERSION()` taken at
 * the start of the run (#107; reasoning in `docs/nav-integration.md`). The parameters are converted,
 * never the column, so an index on it can be used.
 */
export function rowversionWindow(column: string): string {
  return `${column} > CONVERT(binary(8), @rv) AND ${column} < CONVERT(binary(8), @rvMax)`;
}

/**
 * One page of an incremental read: `TOP (SS_CHUNK)` rows inside the window, in rowversion order, so the
 * last row holds the page's highest rowversion.
 */
export function incrementalPageSql(spec: IncrementalSyncSpec, req: mssql.Request): string {
  const { rowversionColumn: rv, select, from, where } = spec;
  const filter = where ? `(${where(req)}) AND ${rowversionWindow(rv)}` : rowversionWindow(rv);
  return `SELECT TOP (${SS_CHUNK}) ${select}, CONVERT(BIGINT, ${rv}) AS "navRowversion" FROM ${from} WHERE ${filter} ORDER BY ${rv}`;
}

/**
 * `MIN_ACTIVE_ROWVERSION()` and how far below `@@DBTS + 1` an open NAV transaction holds it (`heldBack`).
 */
async function readRowversionBound(pool: mssql.ConnectionPool): Promise<{ bound: bigint; heldBack: bigint }> {
  const result = await createSyncRequest(pool).query<{ bound: string | number; dbts: string | number }>(
    'SELECT CONVERT(BIGINT, MIN_ACTIVE_ROWVERSION()) AS bound, CONVERT(BIGINT, @@DBTS) AS dbts',
  );
  const { bound, dbts } = result.recordset[0]!;
  return { bound: BigInt(bound), heldBack: BigInt(dbts) + 1n - BigInt(bound) };
}

/**
 * Shared chunked-watermark loop for all incremental replica tables: reads SQL Server pages of
 * SS_CHUNK rows inside the run's rowversion window, bulk-upserts them into PG, advances the
 * watermark, and persists the sync state at the end.
 */
export async function syncIncremental(
  pool: mssql.ConnectionPool,
  prisma: PrismaClient,
  logger: Logger,
  spec: IncrementalSyncSpec,
): Promise<TableSyncStats> {
  const { table, pk, bigintCols } = spec;
  const t0 = Date.now();
  let totalRows = 0;
  let lastRv = await getLastRowversion(prisma, table);
  const { bound, heldBack } = await readRowversionBound(pool);

  while (true) {
    const req = createSyncRequest(pool, NAV_LONG_QUERY_TIMEOUT_MS);
    const sql = incrementalPageSql(spec, req);
    req.input('rv', mssql.BigInt, lastRv);
    req.input('rvMax', mssql.BigInt, bound);

    const result = await req.query<Record<string, unknown>>(sql);
    const rows = result.recordset;
    if (!rows.length) break;

    await bulkUpsert(prisma, table, pk, rows, bigintCols);
    totalRows += rows.length;

    // Rows are ordered by [timestamp] ASC: the last one holds the max rowversion.
    lastRv = BigInt(rows[rows.length - 1]!['navRowversion'] as string | number);

    if (rows.length < SS_CHUNK) break;
  }

  const dur = Date.now() - t0;
  await updateSyncState(prisma, table, lastRv, totalRows, dur);
  logger.debug({ table, rows: totalRows, ms: dur, heldBack: heldBack.toString() }, 'nav replica sync done');
  return { table, rowsUpserted: totalRows, durationMs: dur };
}
