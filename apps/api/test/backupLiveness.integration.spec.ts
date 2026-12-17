/**
 * Backup records and the work that runs them (#349). A record is live while the backup work that
 * created it holds its claim: the tick's reaper fails only records nobody owns, whatever their age,
 * and never one created while it runs. `COMPLETED` and `FAILED` are final: no later write of a job, a
 * bridge or a failure turns them into another state. A failed or interrupted scheduled run does not
 * satisfy its slot (up to three attempts), and one the start or the reaper fails is notified like
 * any other failure. A running backup cannot be deleted.
 */

import { randomUUID } from 'crypto';
import { join } from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BackupStatus, BackupTrigger, PrismaClient } from '@luke/db';

import * as dumpPipeline from '../src/lib/backup/dumpPipeline';
import * as exclusion from '../src/lib/backup/exclusion';
import * as migrationBridge from '../src/lib/backup/migrationBridge';
import * as restorePipeline from '../src/lib/backup/restorePipeline';
import { lukeDataDir } from '../src/lib/backup/workDirs';
import { failInterruptedBackups, runBackupSchedulerTick } from '../src/lib/backupScheduler';
import * as configManager from '../src/lib/configManager';
import * as storage from '../src/storage';

import { createCallerAs, setupTestDb } from './helpers';
import { createSilentLogger } from './helpers/logger';
import { pgToolchainSkew } from './helpers/pgTools';
import { seedLocalStorageConfig } from './helpers/storageTestHelper';

const log = createSilentLogger();
let prisma: PrismaClient;
let admin: Awaited<ReturnType<typeof createCallerAs>>;
const releases: (() => void)[] = [];

beforeEach(async () => {
  prisma = await setupTestDb();
  admin = await createCallerAs('admin'); // an administrator to tell
});

afterEach(() => {
  releases.splice(0).forEach(release => release());
  vi.restoreAllMocks();
  storage.resetStorageProvider();
});

/** A backup-work claim, as the work that creates a record holds one; released after the test. */
function claim() {
  const held = exclusion.tryClaimBackupWork();
  if (typeof held === 'string') throw new Error(held);
  releases.push(held);
  return held;
}

/** A record nobody owns, in `status`. */
const record = (status: BackupStatus, trigger: BackupTrigger = 'MANUAL', errorMessage?: string) =>
  prisma.backupRecord.create({ data: { filename: '', scope: 'DB', trigger, status, errorMessage } });

/** The bridge's parameters for `migratedBackupId`, its source a backup that does not matter here. */
async function bridgeParams(migratedBackupId: string) {
  const me = await prisma.user.findFirstOrThrow({ select: { id: true } });
  return {
    prisma,
    migratedBackupId,
    sourceBackup: { id: randomUUID(), filename: 'source.lukebak', ivHex: '00', authTagHex: '00', wrappedDekHex: '00', schemaMigrationName: 'older' },
    pendingMigrations: ['newer'],
    currentSchemaMigrationName: 'newer',
    createdById: me.id,
    logger: log,
    owner: claim(),
  };
}
const read = (id: string) => prisma.backupRecord.findUniqueOrThrow({ where: { id }, select: { status: true, errorMessage: true } });
const failureNotices = () => prisma.notification.count({ where: { title: 'Backup pianificato fallito' } });

/** The schedule with today's slot due, its failure notices on or off. */
function slotDue(notifyOnFailure: boolean) {
  vi.spyOn(configManager, 'getBackupScheduleSettings').mockResolvedValue({
    enabled: true, dailyTime: '00:00', scope: 'DB', retentionDays: 30, retentionMinCount: 1, notifyOnFailure,
  } as Awaited<ReturnType<typeof configManager.getBackupScheduleSettings>>); // only the fields the tick and the sweep read
}

/** The scheduled job, completing at once. */
const jobCompletes = () => vi.spyOn(dumpPipeline, 'runBackupJob').mockImplementation(async ({ backupId }) => {
  await prisma.backupRecord.update({ where: { id: backupId }, data: { status: 'COMPLETED' } });
});

describe('a scheduled slot', () => {
  it('an interrupted run is failed and notified at start, and the next tick runs the slot again', async () => {
    slotDue(true);
    const interrupted = await record('RUNNING', 'SCHEDULED');

    await failInterruptedBackups(prisma, log);

    expect(await read(interrupted.id)).toMatchObject({ status: 'FAILED' });
    expect(await failureNotices()).toBe(1);

    const job = jobCompletes();
    await runBackupSchedulerTick(prisma, log);
    expect(job).toHaveBeenCalledOnce();
  });

  it('with failure notices off, an interrupted run is failed without a notice', async () => {
    slotDue(false);
    await record('RUNNING', 'SCHEDULED');

    await failInterruptedBackups(prisma, log);

    expect(await failureNotices()).toBe(0);
  });

  it('after three failed runs, the tick runs nothing more for that slot', async () => {
    slotDue(false);
    for (let i = 0; i < 3; i++) await record('FAILED', 'SCHEDULED');
    const job = jobCompletes();

    await runBackupSchedulerTick(prisma, log);

    expect(job).not.toHaveBeenCalled();
  });
});

describe("the tick's reaper", () => {
  it('spares a record its work still owns, however old, and fails one nobody owns', async () => {
    const live = await dumpPipeline.createPendingBackupRecord(prisma, { scope: 'DB', trigger: 'MANUAL' }, claim());
    await prisma.backupRecord.update({ where: { id: live.id }, data: { status: 'RUNNING', startedAt: new Date(Date.now() - 3 * 60 * 60 * 1000) } });
    const orphan = await record('RUNNING');

    await runBackupSchedulerTick(prisma, log);

    expect(await read(live.id)).toMatchObject({ status: 'RUNNING' });
    expect(await read(orphan.id)).toMatchObject({ status: 'FAILED' });
  });

  it('spares a record created between its read of the candidates and its update', async () => {
    const owner = claim();
    let created: string | undefined;
    const findMany = prisma.backupRecord.findMany.bind(prisma.backupRecord);
    vi.spyOn(prisma.backupRecord, 'findMany').mockImplementation((async (args: Parameters<typeof findMany>[0]) => {
      const rows = await findMany(args);
      const status = args?.where?.status;
      if (created === undefined && typeof status === 'object' && status !== null && 'in' in status) {
        created = (await dumpPipeline.createPendingBackupRecord(prisma, { scope: 'DB', trigger: 'MANUAL' }, owner)).id;
      }
      return rows;
    }) as never); // the candidate read only; every other read goes through unchanged

    await runBackupSchedulerTick(prisma, log);

    expect(created).toBeDefined();
    expect(await read(created!)).toMatchObject({ status: 'PENDING' });
  });

  it('a record is live from before its row exists until its claim is released', async () => {
    const owner = claim();
    let liveAtInsert = false;
    const create = prisma.backupRecord.create.bind(prisma.backupRecord);
    vi.spyOn(prisma.backupRecord, 'create').mockImplementation((async (args: Parameters<typeof create>[0]) => {
      liveAtInsert = typeof args.data.id === 'string' && exclusion.liveBackupRecords().has(args.data.id);
      return create(args);
    }) as never); // the record's insert only

    const { id } = await dumpPipeline.createPendingBackupRecord(prisma, { scope: 'DB', trigger: 'MANUAL' }, owner);
    expect(liveAtInsert).toBe(true);
    owner();

    expect(exclusion.liveBackupRecords().has(id)).toBe(false);
    expect(() => owner.own(randomUUID())).toThrow();
  });
});

describe('final states', () => {
  it('a failure recorded on a completed record leaves it completed', async () => {
    const completed = await record('COMPLETED');

    await dumpPipeline.markBackupFailed(prisma, completed.id, 'late failure', log);

    expect(await read(completed.id)).toMatchObject({ status: 'COMPLETED', errorMessage: null });
  });

  it('a bridge whose MIGRATED record was failed before it started stops, and leaves the record as it was', async () => {
    const migrated = await record('FAILED', 'MIGRATED', 'earlier failure');

    await migrationBridge.runMigrationBridgeJob(await bridgeParams(migrated.id));

    expect(await read(migrated.id)).toMatchObject({ status: 'FAILED', errorMessage: 'earlier failure' });
    expect(await prisma.backupRecord.count({ where: { trigger: 'PRE_MIGRATION_SAFETY' } })).toBe(0);
  });

  it('a bridge whose start cannot be written records the failure, and does not throw', async () => {
    const migrated = await record('PENDING', 'MIGRATED');
    const updateMany = prisma.backupRecord.updateMany.bind(prisma.backupRecord);
    vi.spyOn(prisma.backupRecord, 'updateMany')
      .mockRejectedValueOnce(new Error('connection lost'))
      .mockImplementation(updateMany as never); // the start write only; the failure is then recorded for real

    await expect(migrationBridge.runMigrationBridgeJob(await bridgeParams(migrated.id))).resolves.toBeUndefined();

    expect(await read(migrated.id)).toMatchObject({ status: 'FAILED', errorMessage: 'connection lost' });
  });

  const skew = pgToolchainSkew('backupLiveness');
  describe.skipIf(skew)('a backup job (real pg_dump)', () => {
    beforeEach(() => seedLocalStorageConfig(prisma, join(lukeDataDir(), 'storage')));

    it('a record failed while its job runs stays failed when the job ends', async () => {
      const { id } = await dumpPipeline.createPendingBackupRecord(prisma, { scope: 'DB', trigger: 'MANUAL' }, claim());
      let reached!: () => void;
      const atUpload = new Promise<void>(resolve => (reached = resolve));
      let open!: () => void;
      const opened = new Promise<void>(resolve => (open = resolve));
      const provider = storage.getStorageProvider;
      vi.spyOn(storage, 'getStorageProvider').mockImplementation(async db => {
        reached();
        await opened;
        return provider(db);
      });

      const job = dumpPipeline.runBackupJob({ prisma, backupId: id, scope: 'DB', logger: log });
      await atUpload;
      await prisma.backupRecord.update({ where: { id }, data: { status: 'FAILED', errorMessage: 'failed meanwhile' } });
      open();
      await job;

      expect(await read(id)).toMatchObject({ status: 'FAILED', errorMessage: 'failed meanwhile' });
    });

    it('a record failed before its job starts is not run', async () => {
      const failed = await record('FAILED', 'MANUAL', 'earlier failure');

      await dumpPipeline.runBackupJob({ prisma, backupId: failed.id, scope: 'DB', logger: log });

      expect(await read(failed.id)).toMatchObject({ status: 'FAILED', errorMessage: 'earlier failure' });
    });
  });
});

describe('the migration bridge', () => {
  it('owns its MIGRATED record from the request on, and hands its claim to the job', async () => {
    vi.spyOn(restorePipeline, 'assertPgToolchainCompatible').mockResolvedValue(undefined);
    vi.spyOn(migrationBridge, 'classifySchemaCompatibility').mockResolvedValue({
      classification: 'OLDER',
      currentSchemaMigrationName: 'current',
      pendingMigrations: ['next'],
    } as Awaited<ReturnType<typeof migrationBridge.classifySchemaCompatibility>>); // only the fields the route reads
    let liveWhileRunning = false;
    let handedClaim = false;
    vi.spyOn(migrationBridge, 'runMigrationBridgeJob').mockImplementation(async params => {
      liveWhileRunning = exclusion.liveBackupRecords().has(params.migratedBackupId);
      handedClaim = typeof params.owner === 'function';
    });
    const source = await prisma.backupRecord.create({
      data: {
        filename: 'bridge.lukebak', scope: 'DB', trigger: 'MANUAL', status: 'COMPLETED',
        ivHex: '00', authTagHex: '00', wrappedDekHex: '00', schemaMigrationName: 'older',
      },
    });

    await admin.maintenance.backup.runMigrationBridge({ id: source.id, acknowledgeMigrationBridge: true });

    await vi.waitFor(() => expect(migrationBridge.runMigrationBridgeJob).toHaveBeenCalledOnce());
    expect(liveWhileRunning).toBe(true);
    expect(handedClaim).toBe(true);
  });
});

describe('deleting a backup', () => {
  it('refuses a running one and keeps it', async () => {
    await seedLocalStorageConfig(prisma, join(lukeDataDir(), 'storage'));
    const running = await record('RUNNING');

    await expect(admin.maintenance.backup.delete({ id: running.id })).rejects.toMatchObject({ code: 'CONFLICT' });

    expect(await read(running.id)).toMatchObject({ status: 'RUNNING' });
  });
});
