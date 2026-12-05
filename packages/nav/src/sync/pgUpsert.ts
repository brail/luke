import mssql from 'mssql';

import type { Prisma, PrismaClient } from '@luke/db';

import { bindInClause, createSyncRequest, NAV_LONG_QUERY_TIMEOUT_MS } from './utils.js';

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
 * Keys per SQL Server `IN` list: under the 2 100-parameter limit of one request, with room for the
 * few parameters a table's own filter binds (the active seasons).
 */
export const KEY_BATCH = 2_000;

/**
 * Interactive-transaction timeout for one replica page (rows, page extras and checkpoint). Prisma's
 * 5 s default is too short for a sales-header page with its lines and extensions; a page over it fails
 * the run, which resumes next time from the last committed page.
 */
const REPLICA_PAGE_TX_TIMEOUT_MS = 120_000;

/**
 * How long a page waits for a pooled connection to open its transaction. Prisma's 2 s default is short
 * with the portfolio's tables syncing in parallel beside the API's own queries; past it the table fails.
 */
const REPLICA_PAGE_TX_MAX_WAIT_MS = 10_000;

/** A client that writes the replica: the Prisma client itself, or a page transaction. */
type ReplicaDb = PrismaClient | Prisma.TransactionClient;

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
  prisma: ReplicaDb,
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

/**
 * Writes a table's sync state. `scope`, when given, is written in the same statement as the
 * watermark it qualifies (season-scoped tables); without it the stored scope is left as it is.
 */
export async function updateSyncState(
  prisma: ReplicaDb,
  tableName: string,
  lastRowversion: bigint,
  rowCount: number,
  durationMs: number,
  scope?: readonly string[],
): Promise<void> {
  const fields = { lastRowversion, rowCount, lastDurationMs: durationMs, lastSyncedAt: new Date(), scope: scope && [...scope] };
  await prisma.navPfSyncState.upsert({
    where:  { tableName },
    create: { tableName, ...fields },
    update: fields,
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
  /**
   * The season codes the table's filter selects, on a season-scoped table. The stored watermark
   * covers the stored scope only: a run whose scope holds a code the stored one lacks reads the table
   * again from 0 (#107), and every checkpoint writes the run's scope with the watermark.
   */
  scope?: readonly string[];
  /** Rows per page (default `SS_CHUNK`): every page is one PostgreSQL transaction. */
  pageSize?: number;
  /**
   * Reads more NAV rows for a page before it is written, and returns their writer: it runs inside the
   * page's transaction, so they commit with the page and its checkpoint, or not at all.
   */
  pageExtras?: (rows: Record<string, unknown>[]) => Promise<(tx: Prisma.TransactionClient) => Promise<void>>;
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
 * One page of an incremental read: `TOP (pageSize)` rows (default `SS_CHUNK`) inside the window, in
 * rowversion order, so the last row holds the page's highest rowversion.
 */
export function incrementalPageSql(spec: IncrementalSyncSpec, req: mssql.Request): string {
  const { rowversionColumn: rv, pageSize = SS_CHUNK } = spec;
  return `SELECT TOP (${pageSize}) ${selectFrom(spec)} WHERE ${filtered(spec, req, rowversionWindow(rv))} ORDER BY ${rv}`;
}

/** The spec's columns, with the rowversion as `navRowversion`, and its FROM clause. */
function selectFrom({ select, rowversionColumn, from }: IncrementalSyncSpec): string {
  return `${select}, CONVERT(BIGINT, ${rowversionColumn}) AS "navRowversion" FROM ${from}`;
}

/** The spec's own filter AND `condition`. */
function filtered({ where }: IncrementalSyncSpec, req: mssql.Request, condition: string): string {
  return where ? `(${where(req)}) AND ${condition}` : condition;
}

/**
 * The rows of a spec's selection whose `keyColumn` is one of `keys`, whatever their rowversion: a
 * page's dependants, or rows the watermark has already passed. It moves no watermark.
 */
export async function fetchByKeys(
  pool: mssql.ConnectionPool,
  spec: IncrementalSyncSpec,
  keyColumn: string,
  keys: readonly string[],
  keyType: mssql.ISqlType,
): Promise<Record<string, unknown>[]> {
  let rows: Record<string, unknown>[] = [];
  for (let i = 0; i < keys.length; i += KEY_BATCH) {
    const req = createSyncRequest(pool, NAV_LONG_QUERY_TIMEOUT_MS);
    const inClause = bindInClause(req, 'k', keys.slice(i, i + KEY_BATCH), keyType);
    const result = await req.query<Record<string, unknown>>(
      `SELECT ${selectFrom(spec)} WHERE ${filtered(spec, req, `${keyColumn} IN (${inClause})`)}`,
    );
    // `concat`, not a spread push: a page's children can number in the hundred thousands.
    rows = rows.concat(result.recordset);
  }
  return rows;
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
 * The watermark a run starts from: the stored one, or 0 when the run's scope holds a season the
 * stored scope lacks — that season's rows below the watermark were never read.
 */
async function startingRowversion(prisma: PrismaClient, { table, scope }: IncrementalSyncSpec): Promise<bigint> {
  const state = await prisma.navPfSyncState.findUnique({ where: { tableName: table } });
  if (!state) return 0n;
  if (scope && !scope.every(code => state.scope.includes(code))) return 0n;
  return state.lastRowversion;
}

/**
 * Shared chunked-watermark loop for all incremental replica tables: reads SQL Server pages inside
 * the run's rowversion window and writes each page — its rows, its extras and the checkpoint — in one
 * PostgreSQL transaction, so a run that stops resumes after its last committed page (#107).
 */
export async function syncIncremental(
  pool: mssql.ConnectionPool,
  prisma: PrismaClient,
  logger: Logger,
  spec: IncrementalSyncSpec,
): Promise<TableSyncStats> {
  const { table, pk, bigintCols, scope, pageSize = SS_CHUNK } = spec;
  const t0 = Date.now();
  let totalRows = 0;
  let lastRv = await startingRowversion(prisma, spec);
  const { bound, heldBack } = await readRowversionBound(pool);

  while (true) {
    const req = createSyncRequest(pool, NAV_LONG_QUERY_TIMEOUT_MS);
    const sql = incrementalPageSql(spec, req);
    req.input('rv', mssql.BigInt, lastRv);
    req.input('rvMax', mssql.BigInt, bound);

    const result = await req.query<Record<string, unknown>>(sql);
    const rows = result.recordset;
    if (!rows.length) break;

    // NAV reads finish before the transaction opens: it holds no PostgreSQL connection while NAV answers.
    const writeExtras = await spec.pageExtras?.(rows);
    // Rows are ordered by [timestamp] ASC: the last one holds the max rowversion.
    const pageRv = BigInt(rows[rows.length - 1]!['navRowversion'] as string | number);
    const written = totalRows + rows.length;
    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await bulkUpsert(tx, table, pk, rows, bigintCols);
      await writeExtras?.(tx);
      await updateSyncState(tx, table, pageRv, written, Date.now() - t0, scope);
    }, { timeout: REPLICA_PAGE_TX_TIMEOUT_MS, maxWait: REPLICA_PAGE_TX_MAX_WAIT_MS });
    lastRv = pageRv;
    totalRows = written;

    if (rows.length < pageSize) break;
  }

  const dur = Date.now() - t0;
  // A run with no page still records itself, and its scope: a season it no longer covers is then
  // missing from the stored scope, so adding it back reads the table again.
  if (totalRows === 0) await updateSyncState(prisma, table, lastRv, 0, dur, scope);
  logger.debug({ table, rows: totalRows, ms: dur, heldBack: heldBack.toString() }, 'nav replica sync done');
  return { table, rowsUpserted: totalRows, durationMs: dur };
}
