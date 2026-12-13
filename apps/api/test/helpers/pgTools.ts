/**
 * Real `pg_dump`/`pg_restore` in integration specs: connection parts of the test server, and the
 * toolchain check every such spec runs first.
 */

import { execFileSync } from 'child_process';

import { Client } from 'pg';

import type { PgConnectionParts } from '../../src/lib/backup/pgConnection';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

export function partsFrom(url: string, database?: string): PgConnectionParts {
  const parsed = new URL(url);
  return {
    host: parsed.hostname,
    port: parsed.port || '5432',
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    database: database ?? decodeURIComponent(parsed.pathname.slice(1)),
  };
}

function majorOf(version: string): number {
  return Number.parseInt(version.trim().split('.')[0], 10);
}

/**
 * True when the local `pg_dump` is newer than the server. Such a dump carries statements the
 * server rejects (`SET transaction_timeout`, emitted from pg_dump 17 on), and `--exit-on-error`
 * correctly refuses it — so the suite would be measuring a toolchain mismatch, not the code.
 * The deployed setup cannot hit this: postgresql16-client against postgres:16-alpine.
 */
function toolchainSkew(): string | null {
  if (!TEST_DATABASE_URL) return null;
  try {
    const clientMajor = majorOf(execFileSync('pg_dump', ['--version'], { encoding: 'utf8' }).replace(/^\D+/, ''));
    const db = partsFrom(TEST_DATABASE_URL);
    const serverVersion = execFileSync(
      'psql',
      ['--tuples-only', '--no-align', '--command', 'SHOW server_version', TEST_DATABASE_URL],
      { encoding: 'utf8', env: { ...process.env, PGPASSWORD: db.password } }
    );
    const serverMajor = majorOf(serverVersion.replace(/^\D*/, ''));
    return clientMajor === serverMajor
      ? null
      : `client pg_dump ${clientMajor} vs server PostgreSQL ${serverMajor} — production runs 16 on both`;
  } catch (err) {
    return `cannot determine the PostgreSQL versions: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/**
 * Why `suite` cannot run real pg tools here, or `null`. Locally the toolchain varies per machine, so
 * a skew is a skip. In CI it is a failure: a suite that quietly never runs protects nothing, which is
 * how the bug the restore suites cover reached production in the first place. If this fires, pin the
 * runner's client to the major the service container runs (production pairs postgresql16-client
 * with postgres:16-alpine) rather than widening the skip.
 */
export function pgToolchainSkew(suite: string): string | null {
  const skew = toolchainSkew();
  if (skew && process.env.CI) {
    throw new Error(
      `[${suite}] the suite must not be skipped in CI: ${skew}. ` +
      'Pin the runner\'s PostgreSQL client to the service container\'s major.'
    );
  }
  if (skew) console.warn(`[${suite}] suite saltata: ${skew}`);
  return skew;
}

/** Whether a database of this name exists on the test server. */
export async function databaseExists(name: string): Promise<boolean> {
  const client = new Client({ connectionString: TEST_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount === 1;
  } finally {
    await client.end();
  }
}
