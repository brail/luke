/**
 * Covers the restore engine's audit-trail preservation against a real PostgreSQL.
 *
 * Runs on a throwaway database created per file, never on `TEST_DATABASE_URL` itself. That is
 * what makes this testable at all: the reason `procedure-coverage.ts` gives for leaving the
 * whole `maintenance` router uncovered — "destructive by construction" — is about the tRPC
 * procedures, which activate Maintenance Mode and would wreck the specs that follow. The engine
 * layer under them was deliberately built to run standalone (see the docstring on
 * `dumpPipeline.ts`), and a scratch database has nothing to wreck.
 *
 * Spawning pg_dump/pg_restore makes this suite sensitive to libpq's GSSAPI probe: on a machine
 * whose Kerberos config declares no default realm, each connection stalls for minutes before
 * falling back, which is long enough to blow the hook timeouts here while the same spec run on
 * its own looks fine. `PGGSSENCMODE=disable` avoids it, and `turbo.json` declares that variable on
 * `test:integration` so it survives the env filtering turbo applies to task environments.
 *
 * The scenario is the one that was broken in production: take a backup, keep working, then
 * restore. Data must go back; the audit trail must not lose the events written in between.
 */

import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable } from 'stream';
import { buffer } from 'stream/consumers';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { MaintenanceModeState } from '@luke/core';
import { createPrismaClient, type PrismaClient } from '@luke/db';

import { createToken, createUserSession } from '../src/lib/auth';
import { AUDIT_STAGE_EXCLUDE_ARG, AUDIT_STAGE_PREFIX, newAuditStageSchema } from '../src/lib/backup/auditStage';
import { buildPostgresUrl, runPgBinary } from '../src/lib/backup/pgConnection';
import {
  applyStagedRestore,
  completeRestoreTail,
  dropAuditStage,
  mergeStashedAuditLog,
  restoreDatabaseFromFile,
  stashPreservedTables,
} from '../src/lib/backup/restorePipeline';
import { getConfig } from '../src/lib/configManager';
import { DEFAULT_STATE } from '../src/lib/maintenanceMode';
import { sseStore } from '../src/lib/sseStore';
import { getStorageProvider, resetStorageProvider } from '../src/storage';

import { ensureTestSchema, getTestPrismaClient } from './helpers/database';
import { createSilentLogger } from './helpers/logger';
import { partsFrom, pgToolchainSkew, TEST_DATABASE_URL } from './helpers/pgTools';

import type { PgConnectionParts } from '../src/lib/backup/pgConnection';
import type { StagedRestore } from '../src/lib/backup/restorePipeline';

const skew = pgToolchainSkew('backupRestoreAudit');

/**
 * Production's lock table: max_locks_per_transaction × (max_connections + max_prepared_transactions)
 * at the postgres:16-alpine defaults (64 × (100 + 0)), which docker-compose.prod.yml does not change.
 */
const PRODUCTION_LOCK_SLOTS = 64 * 100;

/** The state a restore closes the instance with. */
const RESTORE_MAINTENANCE: MaintenanceModeState = { ...DEFAULT_STATE, status: 'ACTIVE', message: 'Ripristino database in corso' };
const silentLogger = createSilentLogger();

describe.skipIf(!TEST_DATABASE_URL || skew !== null)('restore: preservazione audit log', () => {
  const scratchName = `luke_test_restore_${randomBytes(6).toString('hex')}`;
  let scratchDb: PgConnectionParts;
  let prisma: PrismaClient;
  let workDir: string;
  let backupPath: string;

  beforeAll(async () => {
    // The scratch database is seeded from TEST_DATABASE_URL's schema, so that schema has to be
    // there. It is not a given: `pnpm test:db:down` runs `down -v`, which drops the volume, and a
    // spec run on its own right afterwards would otherwise dump an empty database and fail later
    // with a puzzling "table public.users does not exist".
    await ensureTestSchema(getTestPrismaClient());

    const admin = partsFrom(TEST_DATABASE_URL!);
    scratchDb = { ...admin, database: scratchName };
    workDir = await mkdtemp(join(tmpdir(), 'luke-restore-spec-'));
    backupPath = join(workDir, 'backup.dump');

    await runPgBinary(
      'createdb',
      ['--host', admin.host, '--port', admin.port, '--username', admin.user, scratchName],
      admin.password
    );

    // Schema only: the scratch DB gets the real shape (FKs included — audit_logs -> users is the
    // whole point) without inheriting whatever rows other specs left behind.
    const schemaPath = join(workDir, 'schema.dump');
    await runPgBinary('pg_dump', [
      '--schema-only', '--format=custom', '--no-owner', '--no-privileges',
      '--host', admin.host, '--port', admin.port, '--username', admin.user,
      '--dbname', admin.database, '--file', schemaPath,
    ], admin.password);
    await restoreDatabaseFromFile(schemaPath, { db: scratchDb, clean: false });

    prisma = createPrismaClient({
      connectionString: buildPostgresUrl(scratchDb),
    });
  }, 120_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    const admin = partsFrom(TEST_DATABASE_URL!);
    await runPgBinary(
      'dropdb',
      ['--host', admin.host, '--port', admin.port, '--username', admin.user, '--if-exists', scratchName],
      admin.password
    ).catch(() => { /* best-effort: a leftover scratch DB is noise, not a failure */ });
    await rm(workDir, { recursive: true, force: true }).catch(() => { /* best-effort */ });
  });

  it('brings the data back to the backup and loses no activity log event', async () => {
    // --- state at the moment of the backup ---
    await prisma.user.create({
      data: { timezone: 'Europe/Rome', id: 'u1', email: 'old@x.it', username: 'olduser', firstName: 'Old', role: 'admin' },
    });
    await prisma.auditLog.create({
      data: { id: 'a1', actorId: 'u1', action: 'BEFORE_BACKUP', targetType: 'User', result: 'SUCCESS' },
    });

    await runPgBinary('pg_dump', [
      '--format=custom', '--no-owner', '--no-privileges',
      '--host', scratchDb.host, '--port', scratchDb.port, '--username', scratchDb.user,
      '--dbname', scratchName, '--file', backupPath,
    ], scratchDb.password);

    // --- work carries on after the backup ---
    await prisma.user.update({ where: { id: 'u1' }, data: { firstName: 'New' } });
    await prisma.auditLog.create({
      data: { id: 'a2', actorId: 'u1', action: 'AFTER_BACKUP', targetType: 'User', result: 'SUCCESS' },
    });
    // A user created after the backup: the restore deletes them, but their event must survive.
    await prisma.user.create({
      data: { timezone: 'Europe/Rome', id: 'u2', email: 'new@x.it', username: 'newuser', firstName: 'After', role: 'editor' },
    });
    await prisma.auditLog.create({
      data: { id: 'a3', actorId: 'u2', action: 'BY_USER_NOT_IN_BACKUP', targetType: 'User', result: 'SUCCESS' },
    });

    // --- restore ---
    const stage = await stashPreservedTables(prisma);
    await restoreDatabaseFromFile(backupPath, { db: scratchDb });
    const { mergedRows: merged } = await completeRestoreTail(prisma, {
      stashSchema: stage, preserveAuditLog: true, maintenance: RESTORE_MAINTENANCE,
    });

    // Application data goes back to the snapshot. This is the silent-partial-restore regression:
    // excluding audit_logs via the TOC left `users` unrestored altogether.
    const users = await prisma.user.findMany({ orderBy: { id: 'asc' } });
    expect(users.map(u => u.id)).toEqual(['u1']);
    expect(users[0].firstName).toBe('Old');

    // The trail keeps them all, in both directions, without duplicating a1.
    const audit = await prisma.auditLog.findMany({ orderBy: { id: 'asc' } });
    expect(audit.map(a => a.action)).toEqual(['BEFORE_BACKUP', 'AFTER_BACKUP', 'BY_USER_NOT_IN_BACKUP']);
    expect(merged).toBe(2); // a1 already exists in the restored snapshot: ON CONFLICT DO NOTHING

    // Attribution: kept where the user still exists, nulled where the restore removed them.
    expect(audit.find(a => a.id === 'a2')?.actorId).toBe('u1');
    expect(audit.find(a => a.id === 'a3')?.actorId).toBeNull();

    const leftovers = await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM information_schema.schemata WHERE schema_name LIKE '_luke_restore_stage%'
    `;
    expect(Number(leftovers[0].n)).toBe(0);
  }, 120_000);

  it('rejects an archive pg_restore cannot read, without touching the database', async () => {
    const { readFileSync, writeFileSync } = await import('fs');
    const badPath = join(workDir, 'unreadable.dump');

    // A custom-format archive stores its format version at bytes 5-6 (after the "PGDMP" magic).
    // Bumping the minor past what this pg_restore supports reproduces exactly what a dump written
    // by a newer pg_dump looks like to it, without needing that pg_dump installed.
    const archive = readFileSync(backupPath);
    archive[6] = archive[6] + 4;
    writeFileSync(badPath, archive);

    const usersBefore = await prisma.user.count();
    await expect(
      restoreDatabaseFromFile(badPath, { db: scratchDb })
    ).rejects.toThrow(/versione|version/i);
    expect(await prisma.user.count()).toBe(usersBefore);
  }, 60_000);

  it('leaves the database as it was when a drop fails half-way', async () => {
    // #311 (1): pg_restore commits statement by statement unless asked for one transaction. A
    // dependency the archive does not know about (a view in another schema on public.users,
    // created after the backup) makes `--clean` fail on DROP TABLE users after the foreign keys
    // and the tables dropped before it are gone. The database has to come out unchanged.
    const shape = () => prisma.$queryRaw<{ tables: bigint; fks: bigint }[]>`
      SELECT (SELECT count(*) FROM pg_tables WHERE schemaname = 'public') AS tables,
             (SELECT count(*) FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
               WHERE n.nspname = 'public' AND c.contype = 'f') AS fks
    `;
    await prisma.$executeRaw`CREATE SCHEMA luke_test_dependent`;
    try {
      await prisma.$executeRaw`CREATE VIEW luke_test_dependent.user_ids AS SELECT id FROM public.users`;
      const before = await shape();
      const usersBefore = await prisma.user.findMany({ orderBy: { id: 'asc' } });

      await expect(restoreDatabaseFromFile(backupPath, { db: scratchDb })).rejects.toThrow(/depend/);

      expect(await shape()).toEqual(before);
      expect(await prisma.user.findMany({ orderBy: { id: 'asc' } })).toEqual(usersBefore);
    } finally {
      await prisma.$executeRaw`DROP SCHEMA luke_test_dependent CASCADE`;
    }
  }, 60_000);

  it('restores in one transaction whose locks fit in half the lock table', async () => {
    // The price of the atomic restore: every lock is held to the commit, about 30 per table. The
    // count follows the schema, not the data; past half the production lock table a concurrent
    // workload can exhaust it ("out of shared memory") and the restore fails. Before this fires,
    // raise max_locks_per_transaction in the compose files (and here). The flags repeat
    // restoreDatabaseFromFile's: pg_restore writes the same statements as a script, which psql
    // runs with its COMMIT swapped for a count of the session's locks and a rollback.
    const scriptPath = join(workDir, 'restore.sql');
    await runPgBinary('pg_restore', [
      '--clean', '--if-exists', '--exit-on-error', '--single-transaction', '--no-owner', '--no-privileges',
      '--file', scriptPath, backupPath,
    ], scratchDb.password);
    const script = await readFile(scriptPath, 'utf8');
    const commitAt = script.lastIndexOf('COMMIT;');
    expect(commitAt).toBeGreaterThan(0);

    const out = execFileSync('psql', [
      '--no-psqlrc', '--quiet', '--tuples-only', '--no-align', '--set', 'ON_ERROR_STOP=1',
      '--host', scratchDb.host, '--port', scratchDb.port, '--username', scratchDb.user,
      '--dbname', scratchName,
    ], {
      input: `${script.slice(0, commitAt)}SELECT count(*) FROM pg_locks WHERE pid = pg_backend_pid();\nROLLBACK;\n`,
      encoding: 'utf8',
      env: { ...process.env, PGPASSWORD: scratchDb.password },
      timeout: 50_000, // a psql stuck on a lock fails the test instead of hanging the worker
    });
    // The last line: the script's own SELECTs (search_path) print empty rows before it.
    const held = Number(out.trim().split('\n').pop());

    expect(held).toBeGreaterThan(0);
    expect(held, `${held} locks held at the commit`).toBeLessThan(PRODUCTION_LOCK_SLOTS / 2);
  }, 60_000);

  /** The scratch database's full dump, as a backup would hold it. */
  const dumpScratch = async (name: string): Promise<string> => {
    const path = join(workDir, name);
    await runPgBinary('pg_dump', [
      '--format=custom', '--no-owner', '--no-privileges', AUDIT_STAGE_EXCLUDE_ARG,
      '--host', scratchDb.host, '--port', scratchDb.port, '--username', scratchDb.user,
      '--dbname', scratchName, '--file', path,
    ], scratchDb.password);
    return path;
  };

  /** `applyStagedRestore` against the scratch database: its `pg_restore` targets `DATABASE_URL`. */
  const applyToScratch = async (dumpPath: string, stagedFiles: StagedRestore['stagedFiles'] = []) => {
    vi.stubEnv('DATABASE_URL', buildPostgresUrl(scratchDb));
    try {
      return await applyStagedRestore({
        prisma,
        staged: { workDir, dumpPath, stagedFiles },
        stashSchema: newAuditStageSchema(),
        preserveAuditLog: true,
        restoreFiles: stagedFiles.length > 0,
        maintenance: RESTORE_MAINTENANCE,
        logger: silentLogger,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  };

  const stashSchemas = async () => (await prisma.$queryRaw<{ schema_name: string }[]>`
    SELECT schema_name FROM information_schema.schemata WHERE starts_with(schema_name::text, ${AUDIT_STAGE_PREFIX})
  `).map(row => row.schema_name);

  const storageRows = () => prisma.appConfig.findMany({
    where: { key: { startsWith: 'storage.' } },
    select: { key: true, value: true },
    orderBy: { key: 'asc' },
  });

  it('runs the tail in one transaction: a failure at its last step leaves stash, inventory and trail as pg_restore left them', async () => {
    await prisma.backupRecord.create({
      data: { id: 'tail-in-dump', filename: 'tail-in-dump.enc', scope: 'DB', trigger: 'MANUAL', status: 'COMPLETED' },
    });
    const dumpedFloor = await storedFloor();
    const dumpPath = await dumpScratch('tail.dump');
    await prisma.backupRecord.create({
      data: { id: 'tail-after-dump', filename: 'tail-after-dump.enc', scope: 'DB', trigger: 'MANUAL', status: 'COMPLETED' },
    });
    await prisma.auditLog.create({
      data: { id: 'tail-after-dump-event', action: 'AFTER_DUMP', targetType: 'Test', result: 'SUCCESS' },
    });

    // The tail's last step drops the stash: an event trigger refuses exactly that drop.
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION luke_test_refuse_stage_drop() RETURNS event_trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_event_trigger_dropped_objects()
                   WHERE object_type = 'schema' AND starts_with(object_name, '${AUDIT_STAGE_PREFIX}')) THEN
          RAISE EXCEPTION 'stage drop refused';
        END IF;
      END $$`);
    await prisma.$executeRawUnsafe(
      'CREATE EVENT TRIGGER luke_test_refuse_stage_drop ON sql_drop EXECUTE FUNCTION luke_test_refuse_stage_drop()'
    );
    const before = createToken(await sessionUser('tail-failure'), Math.floor(Date.now() / 1000) - 5);
    const push = vi.spyOn(sseStore, 'pushToAll');
    try {
      await expect(applyToScratch(dumpPath)).rejects.toThrow(/stage drop refused/);

      // Nothing ended: the floor is the backup's, as pg_restore left it, and nobody was told.
      expect(await storedFloor()).toBe(dumpedFloor);
      expect(createUserSession(before)).not.toBeNull();
      expect(push).not.toHaveBeenCalledWith({ type: 'session-revoked' });

      // As pg_restore left them: the backup's inventory and trail, nothing merged or put back.
      expect(await prisma.backupRecord.count({ where: { id: 'tail-after-dump' } })).toBe(0);
      expect(await prisma.auditLog.count({ where: { id: 'tail-after-dump-event' } })).toBe(0);
      // And the stash still holds both, for the tail to be run again.
      const [stash] = await stashSchemas();
      const held = await prisma.$queryRawUnsafe<{ n: bigint }[]>(
        `SELECT (SELECT count(*) FROM "${stash}".backup_records WHERE id = 'tail-after-dump')
              + (SELECT count(*) FROM "${stash}".audit_logs WHERE id = 'tail-after-dump-event') AS n`
      );
      expect(Number(held[0].n)).toBe(2);
    } finally {
      await prisma.$executeRawUnsafe('DROP EVENT TRIGGER IF EXISTS luke_test_refuse_stage_drop');
      await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS luke_test_refuse_stage_drop()');
      for (const schema of await stashSchemas()) await dropAuditStage(prisma, schema);
    }
  }, 90_000);

  /** A user row for a session, unique per case: the scratch database keeps earlier cases' rows. */
  const sessionUser = (name: string) => prisma.user.create({
    data: { timezone: 'Europe/Rome', email: `${name}-${randomBytes(3).toString('hex')}@x.it`, username: `${name}-${randomBytes(3).toString('hex')}`, role: 'admin' },
  });
  const storedFloor = () => getConfig(prisma, 'auth.sessionsNotBefore');

  it.each([
    ['holds no floor', null],
    ['holds an older floor', 3600],
  ])('ends every session that began before the restore when the backup %s', async (_label, olderBy) => {
    await prisma.appConfig.deleteMany({ where: { key: 'auth.sessionsNotBefore' } });
    if (olderBy !== null) {
      await prisma.appConfig.create({
        data: { key: 'auth.sessionsNotBefore', value: String(Math.floor(Date.now() / 1000) - olderBy) },
      });
    }
    const dumpPath = await dumpScratch('sessions.dump');
    // Logged in before the restore, after the backup: an administrator, as the one restoring.
    const restorer = await sessionUser('restorer');
    const before = createToken(restorer, Math.floor(Date.now() / 1000) - 5);
    expect(createUserSession(before)).not.toBeNull();
    const push = vi.spyOn(sseStore, 'pushToAll');
    const startedAt = Math.floor(Date.now() / 1000);

    await applyToScratch(dumpPath);

    // The tail's own instant replaces the backup's, and every earlier session ends at its commit.
    expect(Number(await storedFloor())).toBeGreaterThanOrEqual(startedAt);
    expect(createUserSession(before)).toBeNull();
    expect(push).toHaveBeenCalledWith({ type: 'session-revoked' });
  }, 90_000);

  it('never moves the instance to the backup\'s store, and says when the backup\'s settings differ', async () => {
    const backupStore = await mkdtemp(join(tmpdir(), 'luke-restore-backup-store-'));
    const instanceStore = await mkdtemp(join(tmpdir(), 'luke-restore-instance-store-'));
    try {
      // The backup was taken on another store, with a setting this instance does not have.
      await prisma.appConfig.deleteMany({ where: { key: { startsWith: 'storage.' } } });
      await prisma.appConfig.createMany({ data: [
        { key: 'storage.type', value: 'local' },
        { key: 'storage.local.basePath', value: backupStore },
        { key: 'storage.local.publicBaseUrl', value: 'http://backup.example' },
      ] });
      const dumpPath = await dumpScratch('other-store.dump');

      // This instance: its own store, where the safety snapshot was written.
      await prisma.appConfig.deleteMany({ where: { key: { startsWith: 'storage.' } } });
      await prisma.appConfig.createMany({ data: [
        { key: 'storage.type', value: 'local' },
        { key: 'storage.local.basePath', value: instanceStore },
      ] });
      const instanceRows = await storageRows();
      resetStorageProvider();
      const safetyBlob = Buffer.from('safety snapshot');
      await (await getStorageProvider(prisma)).put({
        bucket: 'backups', key: 'safety.enc', originalName: 'safety.enc', contentType: 'application/octet-stream',
        size: safetyBlob.length, stream: Readable.from(safetyBlob), bypassSizeLimit: true,
      });
      // The provider is built again from the database, as after a restart.
      resetStorageProvider();

      const replayed = join(workDir, 'replayed-file');
      await writeFile(replayed, 'replayed');
      const result = await applyToScratch(dumpPath, [{ bucket: 'uploads', key: 'restored/file.txt', stagedPath: replayed, size: 8 }]);

      expect(await storageRows()).toEqual(instanceRows);
      expect(result.storageKeysDiffering).toEqual(['storage.local.basePath', 'storage.local.publicBaseUrl']);
      expect(await readFile(join(instanceStore, 'uploads', 'restored', 'file.txt'), 'utf8')).toBe('replayed');

      resetStorageProvider();
      const { stream } = await (await getStorageProvider(prisma)).get({ bucket: 'backups', key: 'safety.enc' });
      expect((await buffer(stream)).toString()).toBe('safety snapshot');

      // The tail also closed the instance in the same transaction.
      const stored = await prisma.appConfig.findUnique({ where: { key: 'maintenance.mode.state' } });
      expect(JSON.parse(stored?.value ?? '{}')).toMatchObject({ status: 'ACTIVE', message: RESTORE_MAINTENANCE.message });
    } finally {
      resetStorageProvider();
      await prisma.appConfig.deleteMany({ where: { key: { startsWith: 'storage.' } } });
      await rm(backupStore, { recursive: true, force: true });
      await rm(instanceStore, { recursive: true, force: true });
    }
  }, 90_000);

  it('refuses to discard a leftover stash whose storage settings the live table no longer holds', async () => {
    await prisma.appConfig.create({ data: { key: 'storage.local.basePath', value: '/instance/store' } });
    const stage = await stashPreservedTables(prisma);
    try {
      // A failed tail: pg_restore brought the backup's setting, the stash kept the instance's.
      await prisma.appConfig.update({ where: { key: 'storage.local.basePath' }, data: { value: '/backup/store' } });
      await expect(stashPreservedTables(prisma)).rejects.toThrow(/storage settings that differ/);
    } finally {
      await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${stage}" CASCADE`);
      await prisma.appConfig.deleteMany({ where: { key: { startsWith: 'storage.' } } });
    }
  }, 60_000);

  it('keeps the backup inventory instead of rolling it back', async () => {
    // The scenario that left a backup stuck at "In corso…" forever and made the safety snapshot
    // vanish: the dump photographs backup_records while the backup itself is RUNNING, and records
    // created after the dump (the pre-restore snapshot among them) are not in it at all.
    const dumpedAt = new Date();
    await prisma.backupRecord.create({
      data: { id: 'in-corso', filename: '', scope: 'DB', trigger: 'MANUAL', status: 'RUNNING', startedAt: dumpedAt },
    });
    const inventoryDump = await dumpScratch('inventario.dump');

    // The world moves on: that backup finishes, the safety snapshot is born from it, an old one
    // is deleted.
    await prisma.backupRecord.update({
      where: { id: 'in-corso' },
      data: { status: 'COMPLETED', completedAt: new Date(), filename: 'in-corso.enc' },
    });
    await prisma.backupRecord.create({
      data: { id: 'safety', filename: 'safety.enc', scope: 'DB', trigger: 'PRE_RESTORE_SAFETY', status: 'COMPLETED' },
    });

    const stage = await stashPreservedTables(prisma);
    await restoreDatabaseFromFile(inventoryDump, { db: scratchDb });
    await completeRestoreTail(prisma, { stashSchema: stage, preserveAuditLog: false, maintenance: RESTORE_MAINTENANCE });

    // No phantom: the record does not go back to RUNNING.
    expect((await prisma.backupRecord.findUnique({ where: { id: 'in-corso' } }))?.status).toBe('COMPLETED');
    // And the safety snapshot, created after the dump, is still reachable from the UI.
    expect(await prisma.backupRecord.count({ where: { trigger: 'PRE_RESTORE_SAFETY' } })).toBe(1);
  }, 90_000);

  it('rolls app_configs back, which is why maintenance has to be reasserted afterwards', async () => {
    // The fact the router's fix rests on: Maintenance Mode state lives in app_configs, which the
    // restore overwrites with the snapshot's copy. Activating it before pg_restore is not enough —
    // it has to be rewritten afterwards, or the instance reopens to everyone at the exact moment
    // the restore lands and the admin verifies nothing.
    await prisma.appConfig.create({ data: { key: 'test.maintenance.probe', value: 'PRIMA' } });
    const configDump = await dumpScratch('config.dump');

    await prisma.appConfig.update({ where: { key: 'test.maintenance.probe' }, data: { value: 'DOPO' } });

    const stage = await stashPreservedTables(prisma);
    await restoreDatabaseFromFile(configDump, { db: scratchDb });
    await completeRestoreTail(prisma, { stashSchema: stage, preserveAuditLog: false, maintenance: RESTORE_MAINTENANCE });

    const probe = await prisma.appConfig.findUnique({ where: { key: 'test.maintenance.probe' } });
    expect(probe?.value).toBe('PRIMA');
  }, 90_000);

  it('survives a backup that already contains a staging schema', async () => {
    // The real regression: an interrupted restore leaves its staging schema in the database, a
    // later backup captures it, and restoring that backup had `pg_restore --clean` overwrite the
    // live staging schema with the archive's copy — erasing the events it existed to protect
    // before the merge ever read them, and reporting mergedRows: 0.
    const leftover = await stashPreservedTables(prisma);
    const archiveWithStage = join(workDir, 'con-staging.dump');
    await runPgBinary('pg_dump', [
      '--format=custom', '--no-owner', '--no-privileges',
      '--host', scratchDb.host, '--port', scratchDb.port, '--username', scratchDb.user,
      '--dbname', scratchName, '--file', archiveWithStage,
    ], scratchDb.password);
    expect(leftover).toMatch(/^_luke_restore_stage_/);

    await prisma.auditLog.create({
      data: { id: 'after-archive', action: 'AFTER_ARCHIVE', targetType: 'Test', result: 'SUCCESS' },
    });

    const stage = await stashPreservedTables(prisma);
    expect(stage).not.toBe(leftover); // one name per run: the archive cannot already contain it
    await restoreDatabaseFromFile(archiveWithStage, { db: scratchDb });
    expect(await mergeStashedAuditLog(prisma, stage)).toBe(1);

    expect(await prisma.auditLog.count({ where: { id: 'after-archive' } })).toBe(1);
  }, 90_000);

  it('discards a leftover staging schema that holds nothing lost', async () => {
    await stashPreservedTables(prisma);
    const before = await prisma.auditLog.count();

    // A second stash on top of the first: every stashed row is still in the live table, so there
    // is nothing to save and the restore must not wedge.
    const stage = await stashPreservedTables(prisma);

    const merged = await mergeStashedAuditLog(prisma, stage);
    expect(merged).toBe(0);
    expect(await prisma.auditLog.count()).toBe(before);
  }, 60_000);

  it('refuses when the staging schema is the only copy of events the live table no longer has', async () => {
    const stage = await stashPreservedTables(prisma);
    // Simulates the dangerous case: the previous restore overwrote audit_logs and one of the
    // stashed events no longer exists in the live table.
    const [survivor] = await prisma.auditLog.findMany({ take: 1, orderBy: { id: 'asc' } });
    await prisma.auditLog.delete({ where: { id: survivor.id } });

    await expect(stashPreservedTables(prisma)).rejects.toThrow(/holds 1 events/);

    // The staging schema is still there, intact: refusing must not destroy what it protects.
    await expect(mergeStashedAuditLog(prisma, stage)).resolves.toBe(1);
  }, 60_000);
});
