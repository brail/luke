import type mssql from 'mssql';
import type { Logger } from 'pino';

/**
 * Result of evaluating a `NavSyncFilter` record.
 * When `shouldSkip` is `true` the caller must return early without querying NAV.
 * When `false`, the caller receives SQL predicates and a bind-param helper
 * to compose the WHERE clause.
 */
export type NavFilterResult =
  | { shouldSkip: true; filterMode: string }
  | {
      shouldSkip: false;
      filterMode: string;
      /** SQL predicates to combine in the WHERE clause (without the `WHERE` keyword). */
      filterPredicates: string[];
      bindParams: (req: mssql.Request) => void;
    };

/**
 * Evaluates a `NavSyncFilter` record and returns SQL predicates ready to
 * be embedded in a WHERE clause.
 *
 * Returns an array of predicates (not an assembled WHERE string) so that callers
 * can append additional predicates (e.g. a differential watermark) before calling
 * `buildWhereClause()`.
 *
 * Skip rules:
 * - `active=false`              → `shouldSkip: true`
 * - `whitelist` with empty list → `shouldSkip: true` (empty whitelist admits no rows)
 * - `whitelist` with entries    → `[codeField] IN (...)`
 * - `exclude`  with entries     → `[codeField] NOT IN (...)`
 * - `all` or no filter record   → no predicates (full table)
 *
 * @param filter - Filter record from the database, or `null` if not configured
 * @param entity - Entity name used in log messages
 * @param codeField - NAV column name used for IN/NOT IN filtering (default: `'No_'`)
 */
export function buildNavSyncFilter(
  filter: { mode: string; navNos: string[]; active: boolean } | null,
  logger: Logger,
  entity: string,
  codeField: string = 'No_',
): NavFilterResult {
  if (!filter) {
    logger.info({ entity }, 'NAV sync: no criterion configured, skipping');
    return { shouldSkip: true, filterMode: 'not_configured' };
  }

  if (!filter.active) {
    logger.info({ entity, filter: 'disabled' }, 'NAV sync: entity disabled, skipping');
    return { shouldSkip: true, filterMode: 'disabled' };
  }

  const filterMode = filter.mode;
  const navNos = filter.navNos;

  if (filterMode === 'whitelist' && navNos.length === 0) {
    logger.warn({ entity, filterMode }, 'NAV sync: whitelist with empty navNos — skipping entirely');
    return { shouldSkip: true, filterMode };
  }

  const filterPredicates: string[] = [];
  let bindParams: (req: mssql.Request) => void = () => {};

  if (filterMode === 'whitelist' && navNos.length > 0) {
    const placeholders = navNos.map((_, i) => `@wl${i}`).join(', ');
    filterPredicates.push(`[${codeField}] IN (${placeholders})`);
    bindParams = (req) => navNos.forEach((no, i) => req.input(`wl${i}`, no));
  } else if (filterMode === 'exclude' && navNos.length > 0) {
    const placeholders = navNos.map((_, i) => `@ex${i}`).join(', ');
    filterPredicates.push(`[${codeField}] NOT IN (${placeholders})`);
    bindParams = (req) => navNos.forEach((no, i) => req.input(`ex${i}`, no));
  }

  return { shouldSkip: false, filterMode, filterPredicates, bindParams };
}

/**
 * Assembles a SQL WHERE clause from an array of predicate strings.
 * Returns an empty string when the array is empty (no filtering).
 */
export function buildWhereClause(predicates: string[]): string {
  return predicates.length > 0 ? `WHERE ${predicates.join(' AND ')}` : '';
}

/** NAV's blank date: the minimum of SQL Server's `datetime`, written in a date field left empty. */
const NAV_BLANK_DATE_MS = Date.UTC(1753, 0, 1);

/**
 * A NAV date column as the driver reads it (UTC), or `null` when the field is empty: a missing
 * value or NAV's blank date `1753-01-01` (ADR-035 §External dates).
 */
export function navDateOrNull(value: Date | null | undefined): Date | null {
  return value == null || value.getTime() === NAV_BLANK_DATE_MS ? null : value;
}

declare module 'mssql' {
  interface ConnectionPool {
    /** mssql 12 takes per-request overrides here (`lib/base/connection-pool.js`); `@types/mssql` omits them. */
    request(overrides?: { requestTimeout?: number }): Request;
  }
}

/**
 * The bound for the replica reads and the portfolio statistics query, which takes 3–4 minutes (#107);
 * also the pool's default.
 */
export const NAV_LONG_QUERY_TIMEOUT_MS = 300_000;

/**
 * Creates an mssql request bounded by `timeoutMs` instead of the pool's 300 s: mssql reads only the
 * `requestTimeout` passed to `pool.request()`, so this is the one place a NAV query gets its own bound.
 */
export function createSyncRequest(pool: mssql.ConnectionPool, timeoutMs = 60_000): mssql.Request {
  return pool.request({ requestTimeout: timeoutMs });
}

/**
 * Binds an array of values as named parameters (`@{prefix}0, @{prefix}1, …`) on an
 * mssql request and returns the comma-separated placeholder list for an IN clause.
 * Owns the index/placeholder alignment so callers can't drift out of sync.
 */
export function bindInClause(
  req: mssql.Request,
  prefix: string,
  values: readonly string[],
  sqlType?: mssql.ISqlType | (() => mssql.ISqlType),
): string {
  values.forEach((v, i) => {
    if (sqlType) req.input(`${prefix}${i}`, sqlType, v);
    else req.input(`${prefix}${i}`, v);
  });
  return values.map((_, i) => `@${prefix}${i}`).join(', ');
}

/**
 * Processes all `rows` by executing `fn` on each one, in parallel batches of `batchSize`.
 * Rows within a batch run concurrently; the next batch starts only after the current
 * batch resolves.
 */
export async function processInBatches<T>(
  rows: T[],
  batchSize: number,
  fn: (row: T) => Promise<void>,
): Promise<void> {
  for (let i = 0; i < rows.length; i += batchSize) {
    await Promise.all(rows.slice(i, i + batchSize).map(fn));
  }
}
