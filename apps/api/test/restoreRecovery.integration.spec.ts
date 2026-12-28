/**
 * A restart after an interrupted restore (#311) comes back closed and tells what the restore left,
 * from the restore marker and the database: one outcome audit row and one notice per restore, across
 * restarts; a pending tail completed only under the schema it was written for; storage held — raw asset
 * route included — and maintenance kept while the database may hold the backup's storage settings.
 *
 * Each case writes a marker as a restore would have at the phase the crash hit, and builds the two
 * database facts the state is read from: this run's stash schema and the safety snapshot's row.
 */

import { randomUUID } from 'crypto';
import { access, chmod, mkdir, readFile, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { Readable } from 'stream';

import Fastify from 'fastify';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BACKUP_RESTORE_CONFIRM_PHRASE, type MaintenanceModeState } from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { AUDIT_STAGE_PREFIX, newAuditStageSchema } from '../src/lib/backup/auditStage';
import { sweepBackupLeftovers } from '../src/lib/backup/backupLeftovers';
import { backupBlobKey, backupMetaKey } from '../src/lib/backup/dumpPipeline';
import { bridgeDatabaseName } from '../src/lib/backup/migrationBridge';
import { RESTORE_STAGING_DATABASE } from '../src/lib/backup/nonProductionRestore';
import * as pgConnection from '../src/lib/backup/pgConnection';
import * as restoreMarker from '../src/lib/backup/restoreMarker';
import {
  imageLatestMigration,
  readRestoreMarker,
  releaseStorageHoldForTests,
  removeRestoreMarker,
  restoreMarkerPath,
  storageHoldReason,
  writeRestoreMarker,
  type RestoreMarker,
} from '../src/lib/backup/restoreMarker';
import { dropAuditStage, stashPreservedTables } from '../src/lib/backup/restorePipeline';
import { recoverInterruptedRestore } from '../src/lib/backup/restoreRecovery';
import { lukeDataDir, TEMP_ROOTS, tempRoot } from '../src/lib/backup/workDirs';
import { failInterruptedBackups, runBackupSchedulerTick } from '../src/lib/backupScheduler';
import { getConfig } from '../src/lib/configManager';
import { DEFAULT_STATE, getMaintenanceState, restoreLockdownHeld, writeBackRestoreLockdown, writeMaintenanceState } from '../src/lib/maintenanceMode';
import * as notifications from '../src/lib/notifications';
import { storagePlugin } from '../src/plugins/storageUpload';
import { getStorageProvider, resetStorageProvider } from '../src/storage';

import { createCallerAs, createCallerWithSession, createTestUser, setupTestDb, signedInAfterRestore } from './helpers';
import { createSilentLogger } from './helpers/logger';
import { databaseExists } from './helpers/pgTools';
import { seedLocalStorageConfig } from './helpers/storageTestHelper';

const log = pino({ level: 'silent' });
let prisma: PrismaClient;

const CLOSED: MaintenanceModeState = {
  ...DEFAULT_STATE,
  status: 'ACTIVE',
  activatedAt: new Date().toISOString(),
  message: 'Ripristino database in corso',
  forceLogout: true,
};

beforeEach(async () => {
  prisma = await setupTestDb();
  await createCallerAs('admin'); // an administrator to tell
});

afterEach(async () => {
  releaseStorageHoldForTests();
  await removeRestoreMarker();
  if (restoreLockdownHeld()) await writeBackRestoreLockdown(prisma, log);
  for (const { name } of await prisma.$queryRawUnsafe<{ name: string }[]>(
    `SELECT schema_name AS name FROM information_schema.schemata WHERE starts_with(schema_name, '${AUDIT_STAGE_PREFIX}')`
  )) await dropAuditStage(prisma, name);
  vi.restoreAllMocks();
});

/** The safety snapshot's row, as the restore created it before `pg_restore`. */
async function safetyRow(): Promise<string> {
  const row = await prisma.backupRecord.create({
    data: { filename: `safety-${randomUUID()}.lukebak`, scope: 'DB', trigger: 'PRE_RESTORE_SAFETY', status: 'COMPLETED' },
  });
  return row.id;
}

/** A marker as a restore wrote it, on disk. */
async function markerAt(overrides: Partial<RestoreMarker>): Promise<RestoreMarker> {
  const marker: RestoreMarker = {
    version: 1,
    restoreId: randomUUID(),
    phase: 'closed',
    stashSchema: newAuditStageSchema(),
    safetySnapshotId: null,
    backupId: randomUUID(),
    imageMigrationName: await imageLatestMigration(),
    preserveAuditLog: false,
    restoreFiles: false,
    maintenance: CLOSED,
    username: 'restorer',
    ...overrides,
  };
  await writeRestoreMarker(marker);
  return marker;
}

/** A restore interrupted after `pg_restore` committed: its stash holds the instance's rows, the safety row is gone. */
async function tailPending(overrides: Partial<RestoreMarker> = {}): Promise<RestoreMarker> {
  const safetySnapshotId = await safetyRow();
  const stashSchema = await stashPreservedTables(prisma, newAuditStageSchema());
  await prisma.backupRecord.delete({ where: { id: safetySnapshotId } });
  return markerAt({ phase: 'applying', stashSchema, safetySnapshotId, ...overrides });
}

const restart = () => recoverInterruptedRestore(prisma, log);
const outcomeRows = (marker: RestoreMarker) =>
  prisma.auditLog.findMany({ where: { action: 'BACKUP_RESTORE', traceId: marker.restoreId } });
const notices = () => prisma.notification.findMany({ where: { title: 'Ripristino interrotto' } });
const floorRow = () => getConfig(prisma, 'auth.sessionsNotBefore');
const stored = () => getMaintenanceState(prisma, { fresh: true });
const schemaExists = async (name: string) =>
  (await prisma.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM information_schema.schemata WHERE schema_name = '${name}'`)).length > 0;

/** Closed, written back, the outcome recorded once with its notice. */
async function expectClosedAndTold(marker: RestoreMarker, outcome: string) {
  expect(restoreLockdownHeld()).toBe(false);
  expect(await stored()).toMatchObject({ status: 'ACTIVE', message: CLOSED.message });
  const rows = await outcomeRows(marker);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ result: 'FAILURE', actorId: null, targetId: marker.backupId });
  expect(rows[0].metadata).toMatchObject({ errorCode: 'RESTORE_INTERRUPTED', restoreOutcome: outcome, username: 'restorer' });
  expect(await notices()).toHaveLength(1);
}

/** A restart under the same image completes the pending tail; the outcome is not told twice. */
async function expectRestartCompletesTail(marker: RestoreMarker) {
  releaseStorageHoldForTests();
  await restart();
  expect(storageHoldReason()).toBeNull();
  expect(await schemaExists(marker.stashSchema)).toBe(false);
  expect(await outcomeRows(marker)).toHaveLength(1);
  expect(await notices()).toHaveLength(1);
}

describe('restart after an interrupted restore', () => {
  it('does nothing without a marker', async () => {
    await restart();
    expect(restoreLockdownHeld()).toBe(false);
    expect((await stored()).status).toBe('INACTIVE');
    expect(await prisma.auditLog.count({ where: { action: 'BACKUP_RESTORE' } })).toBe(0);
  });

  it('closed before any change: unchanged, told once across two restarts, the marker kept', async () => {
    const marker = await markerAt({ phase: 'closed' });
    await restart();
    await expectClosedAndTold(marker, 'unchanged');
    expect((await notices())[0].message).toContain('prima di modificare il database');

    await restart();
    await expectClosedAndTold(marker, 'unchanged');
    expect(await readRestoreMarker()).toMatchObject({ kind: 'valid' });
    expect(storageHoldReason()).toBeNull();
  });

  it('applying before pg_restore committed: unchanged', async () => {
    const safetySnapshotId = await safetyRow();
    const stashSchema = await stashPreservedTables(prisma, newAuditStageSchema());
    const marker = await markerAt({ phase: 'applying', stashSchema, safetySnapshotId });
    await restart();
    await expectClosedAndTold(marker, 'unchanged');
    expect(await schemaExists(stashSchema)).toBe(true); // nothing done on an unchanged database
    // Its outcome recorded, the marker settles: the entrypoint no longer refuses another image.
    expect(await readRestoreMarker()).toMatchObject({ kind: 'valid', marker: { phase: 'closed' } });
  });

  it('tail pending, written by this image: completed at boot, the marker finished', async () => {
    const marker = await tailPending();
    await restart();
    await expectClosedAndTold(marker, 'restored');
    expect(await schemaExists(marker.stashSchema)).toBe(false);
    expect(await prisma.backupRecord.count({ where: { id: marker.safetySnapshotId! } })).toBe(1);
    expect(await readRestoreMarker()).toMatchObject({ kind: 'valid', marker: { phase: 'finished' } });
    expect(storageHoldReason()).toBeNull();
    // The tail completed at start ends every earlier session too.
    expect(await floorRow()).not.toBeNull();
  });

  it('tail pending, written by another image: not completed, storage held, maintenance kept', async () => {
    const marker = await tailPending({ imageMigrationName: '20000101000000_another' });
    await restart();
    await expectClosedAndTold(marker, 'restored-tail-pending');
    expect(await schemaExists(marker.stashSchema)).toBe(true);
    expect(storageHoldReason()).toBe('tail-pending');
    await expect(getStorageProvider(prisma)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    // The backup's session versions may be live: every earlier session ends anyway.
    expect(await floorRow()).not.toBeNull();
  });

  it('a failing tail holds storage (raw asset route included) and maintenance; a restart completes it', async () => {
    const marker = await tailPending();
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
    try {
      await restart();
    } finally {
      await prisma.$executeRawUnsafe('DROP EVENT TRIGGER IF EXISTS luke_test_refuse_stage_drop');
      await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS luke_test_refuse_stage_drop()');
    }
    await expectClosedAndTold(marker, 'restored-tail-pending');
    expect(storageHoldReason()).toBe('tail-pending');

    const app = Fastify();
    await app.register(storagePlugin, { prisma });
    try {
      expect((await app.inject({ method: 'GET', url: '/uploads/brand-logos/a.png' })).statusCode).toBe(503);
    } finally {
      await app.close();
    }
    const admin = createCallerWithSession(signedInAfterRestore((await createTestUser('admin')).session));
    await expect(admin.maintenance.mode.end()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(admin.maintenance.backup.restore({
      id: randomUUID(), preserveAuditLog: false, restoreFiles: false, confirmPhrase: BACKUP_RESTORE_CONFIRM_PHRASE,
    })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(await readRestoreMarker()).toMatchObject({ kind: 'valid', marker: { phase: 'applying' } });

    await expectRestartCompletesTail(marker);
  });

  it('unreadable image migrations leave the tail pending and storage held; a restart completes it (#368)', async () => {
    const marker = await tailPending();
    vi.spyOn(restoreMarker, 'imageLatestMigration').mockRejectedValueOnce(new Error('EACCES'));
    await restart();
    await expectClosedAndTold(marker, 'restored-tail-pending');
    expect(storageHoldReason()).toBe('tail-pending');
    expect(await readRestoreMarker()).toMatchObject({ kind: 'valid', marker: { phase: 'applying' } });

    await expectRestartCompletesTail(marker);
  });

  it('replaying after the tail: restored, files not replayed', async () => {
    const marker = await markerAt({ phase: 'replaying', safetySnapshotId: await safetyRow(), restoreFiles: true });
    await restart();
    await expectClosedAndTold(marker, 'restored');
    expect((await notices())[0].message).toContain('i file non sono stati ripristinati');
    expect(await readRestoreMarker()).toMatchObject({ kind: 'valid', marker: { phase: 'finished' } });
  });

  it('neither stash nor safety row: unknown, storage held', async () => {
    const marker = await markerAt({ phase: 'applying', safetySnapshotId: randomUUID() });
    await restart();
    await expectClosedAndTold(marker, 'unknown');
    expect(storageHoldReason()).toBe('unknown');
    expect(await readRestoreMarker()).toMatchObject({ kind: 'valid', marker: { phase: 'applying' } });
  });

  it('finished without its audit row: audited as completed, no notice; with it: nothing', async () => {
    const marker = await markerAt({ phase: 'finished', safetySnapshotId: await safetyRow() });
    await restart();
    expect(await outcomeRows(marker)).toMatchObject([{ result: 'SUCCESS', metadata: { restoreOutcome: 'restored' } }]);
    expect(await notices()).toHaveLength(0);
    await restart();
    expect(await outcomeRows(marker)).toHaveLength(1);
    expect((await stored()).status).toBe('ACTIVE');
  });

  it('an unreadable marker closes the instance and holds storage', async () => {
    await markerAt({});
    await writeFile(restoreMarkerPath(), '{ not json');
    await restart();
    expect(restoreLockdownHeld()).toBe(false);
    expect((await stored()).status).toBe('ACTIVE');
    expect(storageHoldReason()).toBe('unreadable');
    expect(await prisma.auditLog.count({ where: { action: 'BACKUP_RESTORE' } })).toBe(0);
    expect(await floorRow()).not.toBeNull();
  });

  it('an interruption between the audit row and the notice rolls both back, the marker unsettled; the next start writes both once', async () => {
    const safetySnapshotId = await safetyRow();
    const stashSchema = await stashPreservedTables(prisma, newAuditStageSchema());
    const marker = await markerAt({ phase: 'applying', stashSchema, safetySnapshotId });
    vi.spyOn(notifications, 'writeNotifications').mockRejectedValueOnce(new Error('interrupted'));
    await restart();
    expect(await outcomeRows(marker)).toHaveLength(0);
    expect(await notices()).toHaveLength(0);
    expect(await readRestoreMarker()).toMatchObject({ kind: 'valid', marker: { phase: 'applying' } });

    await restart();
    await expectClosedAndTold(marker, 'unchanged');
  });

  it('a failing write-back keeps the lockdown and the marker', async () => {
    const marker = await markerAt({ phase: 'closed' });
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION luke_test_refuse_maintenance() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.key = 'maintenance.mode.state' THEN RAISE EXCEPTION 'write-back refused'; END IF;
        RETURN NEW;
      END $$`);
    await prisma.$executeRawUnsafe(
      'CREATE TRIGGER luke_test_refuse_maintenance BEFORE INSERT OR UPDATE ON app_configs FOR EACH ROW EXECUTE FUNCTION luke_test_refuse_maintenance()'
    );
    try {
      await restart();
      expect(restoreLockdownHeld()).toBe(true);
      expect((await getMaintenanceState(prisma)).status).toBe('ACTIVE');
      expect(await readRestoreMarker()).toMatchObject({ kind: 'valid', marker: { restoreId: marker.restoreId } });
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS luke_test_refuse_maintenance ON app_configs');
      await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS luke_test_refuse_maintenance()');
    }
  });
});

describe('maintenance.mode.end after a restore', () => {
  it('removes the marker, then ends maintenance', async () => {
    await markerAt({ phase: 'finished' });
    await writeMaintenanceState(prisma, CLOSED);
    await (await createCallerAs('admin')).maintenance.mode.end();
    expect(await readRestoreMarker()).toEqual({ kind: 'absent' });
    expect((await stored()).status).toBe('INACTIVE');
  });

  // Root ignores directory permissions.
  it.skipIf(process.getuid?.() === 0)('refuses, and keeps maintenance, when it cannot remove the marker', async () => {
    await markerAt({ phase: 'finished' });
    await writeMaintenanceState(prisma, CLOSED);
    const dir = dirname(restoreMarkerPath());
    await chmod(dir, 0o500);
    try {
      await expect((await createCallerAs('admin')).maintenance.mode.end()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    } finally {
      await chmod(dir, 0o700);
    }
    expect((await stored()).status).toBe('ACTIVE');
    expect(await readRestoreMarker()).toMatchObject({ kind: 'valid' });
  });
});

describe('start sweep of what interrupted backup work left', () => {
  const server = pgConnection.parseDatabaseUrl();
  const dropReally = pgConnection.dropDatabase;
  // Files in other workers share this server and its staging database: only a bridge of this case is dropped for real.
  const spyDrops = (bridge: string) => vi.spyOn(pgConnection, 'dropDatabase')
    .mockImplementation((db, name, logger) => (name === bridge ? dropReally(db, name, logger) : Promise.resolve()));

  it('drops the databases the work directories left say, then removes the roots and keeps the files beside them', async () => {
    const sourceId = randomUUID();
    for (const [root, job] of [['backup-tmp', 'job'], ['restore-tmp', 'job'], ['bridge-tmp', sourceId]] as const) {
      await mkdir(join(tempRoot(root), job), { recursive: true });
      await writeFile(join(tempRoot(root), job, 'db.dump'), 'backup data');
    }
    const masterKey = join(lukeDataDir(), 'secret.key');
    await writeFile(masterKey, 'key');
    await markerAt({});
    const bridge = bridgeDatabaseName(sourceId);
    await pgConnection.recreateDatabase(server, bridge, log);
    const drop = spyDrops(bridge);
    try {
      await sweepBackupLeftovers(log);

      expect(await databaseExists(bridge)).toBe(false);
      expect(drop).toHaveBeenCalledWith(expect.anything(), RESTORE_STAGING_DATABASE, log);
      for (const root of TEMP_ROOTS) await expect(access(tempRoot(root))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(masterKey, 'utf8')).toBe('key');
      expect((await readRestoreMarker()).kind).toBe('valid');
    } finally {
      await dropReally(server, bridge, log);
    }
  });

  it('drops nothing when no work was left', async () => {
    const drop = spyDrops('none');
    await sweepBackupLeftovers(log);
    expect(drop).not.toHaveBeenCalled();
  });
});

describe('start sweep of interrupted backup records (#347)', () => {
  /** A backup record in `status`, started now. */
  const record = (status: 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED', trigger: 'MANUAL' | 'SCHEDULED' | 'MIGRATED' | 'PRE_MIGRATION_SAFETY', errorMessage?: string) =>
    prisma.backupRecord.create({ data: { filename: `${randomUUID()}.lukebak`, scope: 'DB', trigger, status, errorMessage } });
  const read = (id: string) => prisma.backupRecord.findUniqueOrThrow({ where: { id } });

  it('fails every PENDING and RUNNING record, whatever its age and trigger, and leaves the finished ones', async () => {
    const left = await Promise.all([
      record('PENDING', 'MANUAL'),
      record('RUNNING', 'SCHEDULED'),
      record('RUNNING', 'MIGRATED'),
      record('PENDING', 'PRE_MIGRATION_SAFETY'),
    ]);
    const completed = await record('COMPLETED', 'MANUAL');
    const failed = await record('FAILED', 'MANUAL', 'earlier failure');

    await failInterruptedBackups(prisma, log);

    for (const { id } of left) {
      expect(await read(id)).toMatchObject({ status: 'FAILED', errorMessage: expect.stringContaining('riavvio') });
    }
    expect(await read(completed.id)).toMatchObject({ status: 'COMPLETED', errorMessage: null });
    expect(await read(failed.id)).toMatchObject({ status: 'FAILED', errorMessage: 'earlier failure' });
  });

  it('fails a RUNNING record the recovered inventory brings back, run after the recovery as the start does', async () => {
    const running = await record('RUNNING', 'MANUAL');
    await tailPending(); // the stash holds the running record
    await prisma.backupRecord.delete({ where: { id: running.id } }); // the snapshot did not
    await restart();
    expect(await read(running.id)).toMatchObject({ status: 'RUNNING' });

    await failInterruptedBackups(prisma, log);

    expect(await read(running.id)).toMatchObject({ status: 'FAILED' });
  });

  it('logs a failed sweep and lets the start go on', async () => {
    const error = vi.fn();
    const broken = { backupRecord: { updateMany: vi.fn(async () => { throw new Error('database unreachable'); }) } } as unknown as PrismaClient; // the sweep calls only this
    const logger = { ...createSilentLogger(), error };

    await expect(failInterruptedBackups(broken, logger)).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), expect.any(String));
  });

  describe('the file an interrupted job may have uploaded goes with its record', () => {
    /** A record an interruption failed, expired, with its blob and sidecar already in storage. */
    async function interruptedWithFile() {
      await seedLocalStorageConfig(prisma, join(lukeDataDir(), 'storage'));
      const { id } = await prisma.backupRecord.create({
        data: { filename: '', scope: 'DB', trigger: 'MANUAL', status: 'FAILED', expiresAt: new Date(Date.now() - 60_000) },
      });
      const provider = await getStorageProvider(prisma);
      for (const key of [backupBlobKey(id), backupMetaKey(id)]) {
        const data = Buffer.from('backup data');
        await provider.put({ bucket: 'backups', key, originalName: key, contentType: 'application/octet-stream', size: data.length, stream: Readable.from(data), bypassSizeLimit: true });
      }
      const keys = async () => (await provider.list({ bucket: 'backups' })).items.map(item => item.key).filter(key => key.includes(id));
      expect(await keys()).toHaveLength(2);
      return { id, keys };
    }

    afterEach(() => resetStorageProvider());

    it('by retention', async () => {
      const { id, keys } = await interruptedWithFile();

      await runBackupSchedulerTick(prisma, log);

      expect(await prisma.backupRecord.count({ where: { id } })).toBe(0);
      expect(await keys()).toEqual([]);
    });

    it('by an administrator deleting it', async () => {
      const { id, keys } = await interruptedWithFile();

      await (await createCallerAs('admin')).maintenance.backup.delete({ id });

      expect(await prisma.backupRecord.count({ where: { id } })).toBe(0);
      expect(await keys()).toEqual([]);
    });
  });
});
