/**
 * Shared DATABASE_URL parsing and `pg_dump`/`pg_restore` process invocation for the backup engine.
 * Credentials always go through discrete `--host/--port/--username/--dbname` flags plus a
 * `PGPASSWORD` env var — never the raw connection string as a CLI argument, which would
 * otherwise be visible via `ps aux` or `/proc/<pid>/cmdline`.
 */

import { spawn } from 'child_process';

import type { FastifyBaseLogger } from 'fastify';

export interface PgConnectionParts {
  host: string;
  port: string;
  user: string;
  password: string;
  database: string;
}

export function parseDatabaseUrl(): PgConnectionParts {
  // DATABASE_URL is infrastructure bootstrap (the same var already read directly in server.ts for
  // the Prisma client); here it's only used to build the pg_dump/pg_restore CLI arguments against
  // the same database — not an application secret that needs to be routed through AppConfig.
  // nosemgrep: luke-no-direct-env
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('DATABASE_URL is not set');
  const url = new URL(raw);
  return {
    host: url.hostname,
    port: url.port || '5432',
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)),
  };
}

/** Inverse of `parseDatabaseUrl` — builds a full connection string, e.g. to override `DATABASE_URL` for a subprocess pointed at a different database (the migration bridge's temp DB). */
export function buildPostgresUrl(db: PgConnectionParts): string {
  return `postgresql://${encodeURIComponent(db.user)}:${encodeURIComponent(db.password)}@${db.host}:${db.port}/${db.database}`;
}

/**
 * Spawns a child process, resolving on exit code 0 — shared low-level primitive behind `runPgBinary`
 * and `runCommand`. stdout is discarded: no caller reads it, and an unread pipe blocks the child once
 * full (`pg_restore --list` writes its table of contents there, #109). stderr is kept only up to
 * `stderrLimit`, all the error message shows.
 */
function spawnAndCapture(
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; cwd?: string },
  stderrLimit: number
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    // Decoded as a stream, so a character split across chunks stays whole.
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => {
      if (stderr.length < stderrLimit) stderr += d;
    });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exited with code ${code}: ${stderr.slice(0, stderrLimit)}`));
    });
  });
}

/**
 * Runs `pg_dump`/`pg_restore`/`createdb`/`dropdb` (or any other libpq CLI tool) with credentials
 * passed via `PGPASSWORD`, rejecting on a non-zero exit with the captured stderr for diagnostics.
 */
export function runPgBinary(
  binary: 'pg_dump' | 'pg_restore' | 'createdb' | 'dropdb',
  args: string[],
  password: string,
  stderrLimit = 4000
): Promise<void> {
  // nosemgrep: luke-no-direct-env -- the child inherits the environment (PATH, locale); no application value is read
  return spawnAndCapture(binary, args, { env: { ...process.env, PGPASSWORD: password } }, stderrLimit);
}

/**
 * Reads a libpq CLI tool's major version (e.g. `18` from "pg_restore (PostgreSQL) 18.4").
 *
 * Not folded into `runPgBinary`: that one discards stdout, which is where `--version` writes.
 * Throws if the binary is missing or its output is unparseable — a backup feature whose tools
 * cannot be identified should say so rather than guess.
 */
export function pgBinaryMajorVersion(binary: 'pg_dump' | 'pg_restore'): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ['--version']);
    let stdout = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.on('error', reject);
    child.on('close', code => {
      // A non-zero exit means the banner was never printed: whatever landed on stdout is error
      // text, and a digit inside it would otherwise be read as a version number.
      const major = code === 0 ? /(\d+)/.exec(stdout.replace(/^\D*\(.*?\)/, '')) : null;
      if (!major) {
        reject(new Error(`Cannot determine the version of ${binary} (exit ${code}): "${stdout.trim()}"`));
        return;
      }
      resolve(Number.parseInt(major[1], 10));
    });
  });
}

/**
 * Runs an arbitrary command (e.g. `npx prisma migrate deploy`), optionally overriding env vars —
 * the migration bridge uses this to run `migrate deploy` against its temp database via an
 * overridden `DATABASE_URL`, the same command `entrypoint.sh` runs at boot.
 */
export function runCommand(
  command: string,
  args: string[],
  options: { env?: Partial<NodeJS.ProcessEnv>; cwd?: string } = {},
  stderrLimit = 4000
): Promise<void> {
  // nosemgrep: luke-no-direct-env -- the child inherits the environment (PATH, locale); no application value is read
  return spawnAndCapture(command, args, { env: { ...process.env, ...options.env }, cwd: options.cwd }, stderrLimit);
}

/**
 * Drops a disposable database of this server (a migration bridge's or a restore's staging copy),
 * closing any connection still open on it (`--force`). Never throws: a failure is logged with the
 * command that finishes the job by hand, since the database may hold a full copy of the data.
 */
export async function dropDatabase(mainDb: PgConnectionParts, name: string, logger: FastifyBaseLogger): Promise<void> {
  await runPgBinary(
    'dropdb',
    ['--if-exists', '--force', '--host', mainDb.host, '--port', mainDb.port, '--username', mainDb.user, name],
    mainDb.password
  ).catch(err => {
    logger.error({ err, database: name }, `Dropping the temporary database failed: drop it by hand (dropdb ${name})`);
  });
}

/** Creates a disposable database, after dropping one of the same name a crashed run may have left. */
export async function recreateDatabase(mainDb: PgConnectionParts, name: string, logger: FastifyBaseLogger): Promise<void> {
  await dropDatabase(mainDb, name, logger);
  await runPgBinary('createdb', ['--host', mainDb.host, '--port', mainDb.port, '--username', mainDb.user, name], mainDb.password);
}
