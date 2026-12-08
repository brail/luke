/**
 * Queries read; they never write (#156, ADR-056). A tRPC query is the API's GET, a safe method
 * (RFC 9110 §9.2.1): reading must change no state, whoever reads and through whatever service.
 *
 * `readOnlyQueries` runs every query in a read-only scope; `withReadOnlyQueries` wraps the API's
 * Prisma client so that a write made in that scope is refused, whichever function makes it. A trusted
 * writer whose row records a read and changes no state (`logAudit`, for `CONFIG_VIEW_VALUE`) steps out
 * of the scope itself, through `outsideReadOnlyScope`.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import type { PrismaClient } from '@luke/db';

import { t } from './t';

/**
 * `active` ends with the query: timers and promises created during it inherit the store, and work
 * that outlives the query (a timer started lazily on first use) must not stay read-only for life.
 */
const scope = new AsyncLocalStorage<{ active: boolean }>();

/** Model operations that only read. Every other one, including any Prisma adds later, is refused in scope. */
const READ_OPERATIONS = new Set([
  'findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'findMany', 'count', 'aggregate', 'groupBy',
]);

/** Data-modifying SQL a `SELECT` or `WITH` can still carry (`WITH … DELETE … RETURNING`, `SELECT … INTO`). */
const WRITE_KEYWORD = /\b(?:INSERT|UPDATE|DELETE|MERGE|TRUNCATE|INTO)\b/i;

/**
 * Raw operations that may read; their SQL is checked too. `$queryRawUnsafe` is how `packages/nav`
 * reads the NAV replica with bound values (`queryPortafoglioFromPg`); `$executeRaw*` never passes.
 */
const RAW_READS = new Set(['$queryRaw', '$queryRawUnsafe']);

/** The SQL text of a raw call: `$queryRaw` gets a `Sql` object, `$queryRawUnsafe` `[sql, ...values]`. */
function rawSql(args: unknown): string | null {
  if (Array.isArray(args)) return typeof args[0] === 'string' ? args[0] : null;
  return typeof args === 'object' && args !== null && 'sql' in args && typeof args.sql === 'string' ? args.sql : null;
}

/**
 * Whether raw SQL only reads: it starts with `SELECT` or `WITH` and carries no data-modifying keyword
 * outside literals, quoted identifiers (`"updatedAt"`), comments and a `FOR [NO KEY] UPDATE` row lock.
 * Lexical, and fail-closed for what it does not parse: a read opening with `(`, `VALUES`, `SHOW` or
 * `EXPLAIN`, or a keyword inside a dollar-quoted string, is refused. Not caught: a `SELECT` calling a
 * function that writes (none exists in this repository), and a write hidden after an `E'…\''`
 * escape, which only code, never a bound value, can write.
 */
function isRawRead(sql: string): boolean {
  const text = sql
    .replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\bFOR\s+(?:NO\s+KEY\s+)?UPDATE\b/gi, ' ');
  return /^\s*(?:SELECT|WITH)\b/i.test(text) && !WRITE_KEYWORD.test(text);
}

function allowedInQuery(model: string | undefined, operation: string, args: unknown): boolean {
  if (model) return READ_OPERATIONS.has(operation);
  if (!RAW_READS.has(operation)) return false;
  const sql = rawSql(args);
  return sql !== null && isRawRead(sql);
}

/** tRPC middleware: runs each query, and only queries, in the read-only scope. */
export const readOnlyQueries = t.middleware(async ({ type, next }) => {
  if (type !== 'query') return next();
  const store = { active: true };
  try {
    return await scope.run(store, () => next());
  } finally {
    store.active = false;
  }
});

/**
 * Runs `write` outside the read-only scope, for a writer whose row records a read and changes no state
 * (`logAudit`). `write` is async and awaits its own call: a PrismaPromise runs only when awaited, and
 * it must start inside the exit, not in the caller's scope.
 */
export function outsideReadOnlyScope<T>(write: () => Promise<T>): Promise<T> {
  return scope.exit(write);
}

/**
 * Wraps `client` so that a write made inside a query's scope is refused with an error (a 500: a
 * programming error, caught by the integration suite, which runs guarded too). Fails closed.
 */
export function withReadOnlyQueries(client: PrismaClient): PrismaClient {
  const guarded = client.$extends({
    name: 'readOnlyQueries',
    query: {
      async $allOperations({ model, operation, args, query }) {
        if (scope.getStore()?.active && !allowedInQuery(model, operation, args)) {
          throw new Error(`read-only query: ${model ?? 'raw'}.${operation} writes, and queries never write (ADR-056)`);
        }
        return query(args);
      },
    },
  });
  // A query extension adds no method and changes no result type: the client keeps PrismaClient's shape.
  return guarded as unknown as PrismaClient;
}
