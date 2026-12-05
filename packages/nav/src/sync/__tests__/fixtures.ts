import { vi } from 'vitest';

import type { PrismaClient } from '@luke/db';

import type mssql from 'mssql';

/** What one `pool.request()` was given and sent. */
export interface RecordedRequest {
  conf: unknown;
  inputs: Record<string, unknown>;
  sql?: string;
}

const isBoundRead = (sql: string) => sql.includes('MIN_ACTIVE_ROWVERSION()');

/**
 * An mssql pool that records every request. The rowversion bound read answers `bound` and `dbts`;
 * every other read answers the next of `pages`, then no rows.
 */
export function fakeNavPool(
  pages: Record<string, unknown>[][] = [],
  { bound = 100n, dbts = bound - 1n }: { bound?: bigint; dbts?: bigint } = {}
) {
  const requests: RecordedRequest[] = [];
  const pool = {
    request: (conf?: unknown) => {
      const entry: RecordedRequest = { conf, inputs: {} };
      requests.push(entry);
      const req = {
        input: (name: string, _type: unknown, value: unknown) => {
          entry.inputs[name] = value;
          return req;
        },
        query: async (sql: string) => {
          entry.sql = sql;
          if (isBoundRead(sql)) return { recordset: [{ bound: bound.toString(), dbts: dbts.toString() }] };
          return { recordset: pages.shift() ?? [] };
        },
      };
      return req;
    },
  } as unknown as mssql.ConnectionPool; // Only `request()`, with `input` and `query`.
  return { pool, requests, replicaReads: () => requests.filter(r => !r.sql || !isBoundRead(r.sql)) };
}

/** The `requestTimeout` a recorded request was created with. */
export const timeoutOf = (r: RecordedRequest) => (r.conf as { requestTimeout?: number } | undefined)?.requestTimeout;

/**
 * A Prisma client with the replica's sync-state table (at `lastRowversion`, covering `scope`), its raw
 * upsert and read, and interactive transactions that run on the same client.
 */
export function fakeReplicaPrisma(
  lastRowversion: bigint | null = null,
  extra: Record<string, unknown> = {},
  scope: string[] = [],
) {
  const upsert = vi.fn(async (_args: unknown) => ({}));
  const update = vi.fn(async (_args: unknown) => ({}));
  const updateMany = vi.fn(async (_args: unknown) => ({ count: 0 }));
  const prisma: Record<string, unknown> = {
    navPfSyncState: {
      findUnique: vi.fn(async () => (lastRowversion === null ? null : { lastRowversion, scope, completedScope: [] as string[] })),
      upsert,
      update,
      updateMany,
    },
    $executeRawUnsafe: vi.fn(async () => 0),
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn(async () => []),
    ...extra,
  };
  prisma['$transaction'] = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma));
  // Only the state table, the raw statements, transactions and what `extra` adds.
  return { prisma: prisma as unknown as PrismaClient, upsert, update, updateMany };
}
