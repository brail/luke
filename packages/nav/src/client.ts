import mssql from 'mssql';

import { toErrorMessage } from '@luke/core';
import { assertOutboundAllowed } from '@luke/core/server';

import { NAV_LONG_QUERY_TIMEOUT_MS } from './sync/utils.js';

import type { NavDbConfig } from './config.js';

/**
 * Result of a single diagnostic step in a NAV connection test.
 */
export interface NavConnectionStep {
  name: string;
  ok: boolean;
  /** Fixed text for the admin: never the driver's own error (#193). */
  message: string;
  /** The driver's error, for the caller's log only: never sent to a client. */
  detail?: string;
}

/**
 * Opens a connection pool to the NAV SQL Server: the NAV outbound boundary (#309). The second
 * argument sets the caller's timeouts and pool size; the connection settings are always `config`'s.
 *
 * @throws {OutboundRefusedError} when this instance may not call NAV (as a rejected promise).
 */
async function openPool(
  config: NavDbConfig,
  { options, ...extra }: Pick<mssql.config, 'requestTimeout' | 'pool'> & { options?: { connectTimeout?: number } }
): Promise<mssql.ConnectionPool> {
  assertOutboundAllowed('nav');
  return new mssql.ConnectionPool({
    server: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    ...extra,
    options: {
      encrypt: false,
      trustServerCertificate: true,
      readOnlyIntent: config.readOnly,
      ...options,
    },
  }).connect();
}

/**
 * Runs a full diagnostic against a NAV SQL Server using a temporary isolated pool:
 * 1. SQL Server authentication (host, port, credentials, database)
 * 2. SELECT 1 query (confirms DB access)
 * 3. Existence of at least one table with the `[COMPANY$]` prefix (validates company name)
 *
 * Does not affect the production singleton pool.
 */
export async function testNavConnection(config: NavDbConfig): Promise<{
  success: boolean;
  steps: NavConnectionStep[];
}> {
  const steps: NavConnectionStep[] = [];
  let testPool: mssql.ConnectionPool;

  // Step 1: connection + SQL Server authentication
  try {
    testPool = await openPool(config, {
      options: { connectTimeout: 10_000 },
      pool: { max: 1, min: 0, idleTimeoutMillis: 5_000 },
    });

    steps.push({
      name: 'Autenticazione SQL Server',
      ok: true,
      message: `Connesso a ${config.host}:${config.port} — database "${config.database}" accessibile`,
    });
  } catch (err: unknown) {
    const msg = toErrorMessage(err);
    const hint = msg.includes('Login failed')
      ? 'Credenziali non valide.'
      : msg.includes('Cannot open database')
        ? `Database "${config.database}" non trovato o non accessibile.`
        : msg.includes('ECONNREFUSED') || msg.includes('ETIMEDOUT')
          ? `Impossibile raggiungere ${config.host}:${config.port}.`
          : 'Connessione a SQL Server non riuscita: verifica server, porta e credenziali.';
    steps.push({ name: 'Autenticazione SQL Server', ok: false, message: hint, detail: msg });
    return { success: false, steps };
  }

  // Step 2: basic query
  try {
    await testPool.request().query('SELECT 1 AS ping');
    steps.push({
      name: 'SQL Query',
      ok: true,
      message: 'Database is responding correctly',
    });
  } catch (err: unknown) {
    steps.push({
      name: 'SQL Query',
      ok: false,
      message: 'Query di prova non riuscita: verifica i permessi sul database.',
      detail: toErrorMessage(err),
    });
    await testPool.close().catch(() => {});
    return { success: false, steps };
  }

  // Step 3: verify that at least one table exists with prefix [COMPANY$]
  // We don't assume a specific table: NAV can have custom tables
  // and the company prefix is the only reliable identifier.
  try {
    const res = await testPool.request().input('prefix', `${config.company}$%`)
      .query<{ TABLE_NAME: string }>(`
        SELECT TOP 1 TABLE_NAME
        FROM INFORMATION_SCHEMA.TABLES
        WHERE TABLE_NAME LIKE @prefix
          AND TABLE_TYPE = 'BASE TABLE'
      `);

    if (res.recordset.length === 0) {
      steps.push({
        name: 'Company Verification',
        ok: false,
        message: `No table found with prefix "${config.company}$". Please verify the Company name.`,
      });
      await testPool.close().catch(() => {});
      return { success: false, steps };
    }

    steps.push({
      name: 'Company Verification',
      ok: true,
      message: `Company "${config.company}" verified (table: ${res.recordset[0].TABLE_NAME})`,
    });
  } catch (err: unknown) {
    steps.push({
      name: 'Company Verification',
      ok: false,
      message: 'Verifica della company non riuscita: verifica il nome della company.',
      detail: toErrorMessage(err),
    });
    await testPool.close().catch(() => {});
    return { success: false, steps };
  }

  await testPool.close().catch(() => {});
  return { success: true, steps };
}

let pool: mssql.ConnectionPool | null = null;
let currentConfig: NavDbConfig | null = null;
/**
 * In-flight connect promise shared across concurrent calls.
 * Prevents two simultaneous callers from creating two separate pools.
 */
let connectingPromise: Promise<mssql.ConnectionPool> | null = null;

/**
 * Whether a pool built from `prev` cannot serve `next`: the one definition for the pool and for the
 * NAV settings save (#107). `null` (no readable previous configuration) counts as changed. The company
 * is not part of the connection: it changes the table names, which callers check on their own.
 */
export function navConnectionChanged(prev: NavDbConfig | null, next: NavDbConfig): boolean {
  return (
    !prev ||
    prev.host !== next.host ||
    prev.port !== next.port ||
    prev.database !== next.database ||
    prev.user !== next.user ||
    prev.password !== next.password ||
    // ApplicationIntent is fixed when the pool connects.
    prev.readOnly !== next.readOnly
  );
}

/**
 * Returns the mssql connection pool, creating or recreating it when the
 * configuration has changed. The pool is a per-process singleton.
 *
 * Concurrent callers during an in-flight connect await the same Promise
 * instead of opening duplicate pools.
 *
 * `readOnly=true` sets `ApplicationIntent=ReadOnly`, useful with SQL Server
 * Availability Groups to route reads to the secondary replica.
 */
export async function getPool(
  config: NavDbConfig
): Promise<mssql.ConnectionPool> {
  // If the connection config has changed (password and ApplicationIntent included), close the pool
  if (pool && navConnectionChanged(currentConfig, config)) {
    connectingPromise = null;
    await pool.close();
    pool = null;
    currentConfig = null;
  }

  // Pool already connected: return it immediately
  if (pool?.connected) return pool;

  // Connect in progress: return the same Promise to avoid duplicate pools
  if (connectingPromise) return connectingPromise;

  connectingPromise = openPool(config, {
    requestTimeout: NAV_LONG_QUERY_TIMEOUT_MS, // a request that sets no bound of its own
    pool: {
      max: 5,
      min: 0,
      idleTimeoutMillis: 30_000,
    },
  })
    .then(p => {
      pool = p;
      currentConfig = config;
      connectingPromise = null;
      return p;
    })
    .catch(err => {
      connectingPromise = null;
      throw err;
    });

  return connectingPromise;
}

/**
 * Closes the singleton mssql pool and resets all connection state.
 * Safe to call when no pool is open (no-op).
 */
export async function closePool(): Promise<void> {
  connectingPromise = null;
  if (pool) {
    await pool.close();
    pool = null;
    currentConfig = null;
  }
}
