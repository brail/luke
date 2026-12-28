/**
 * A restore and backup work exclude each other, and while a restore runs the instance stays closed
 * whatever the database says, until the restore has written its state back (#308).
 *
 * The procedure is driven with spies, as `backupRestorePreflight` does (the real restore would
 * replace the worker database). `applyStagedRestore` is held open by a gate, during which the test
 * writes what the restored data would hold: the backup's maintenance state (inactive) and its users
 * and settings. Real HTTP pipeline through `inject`: global limiter, tRPC adapter and raw routes.
 */

import { chmod, mkdir, rmdir } from 'fs/promises';

import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import { fastifyTRPCPlugin, type FastifyTRPCPluginOptions } from '@trpc/server/adapters/fastify';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { BACKUP_RESTORE_CONFIRM_PHRASE, TRPC_MAX_BATCH_SIZE } from '@luke/core';
import { getRbacConfig } from '@luke/core/server';
import type { PrismaClient } from '@luke/db';

import { createToken } from '../src/lib/auth';
import * as dumpPipeline from '../src/lib/backup/dumpPipeline';
import { getLatestMigrationName } from '../src/lib/backup/dumpPipeline';
import { BACKUP_WORK_RUNNING, RESTORE_CLOSING, RESTORE_RUNNING } from '../src/lib/backup/exclusion';
import * as importPipeline from '../src/lib/backup/importPipeline';
import * as migrationBridge from '../src/lib/backup/migrationBridge';
import * as restoreMarker from '../src/lib/backup/restoreMarker';
import { readRestoreMarker, releaseStorageHoldForTests, restoreMarkerPath, storageHoldReason } from '../src/lib/backup/restoreMarker';
import * as restorePipeline from '../src/lib/backup/restorePipeline';
import { lukeDataDir } from '../src/lib/backup/workDirs';
import { runBackupSchedulerTick } from '../src/lib/backupScheduler';
import * as configManager from '../src/lib/configManager';
import { setGlobalErrorHandler } from '../src/lib/error';
import { globalRateLimitOptions } from '../src/lib/globalRateLimit';
import { idempotencyStore } from '../src/lib/idempotency';
import * as inFlightWrites from '../src/lib/inFlightWrites';
import * as maintenanceMode from '../src/lib/maintenanceMode';
import {
  DEFAULT_STATE,
  getMaintenanceState,
  guardMaintenance,
  refusedByRestoreLockdown,
  restoreWriteBackPending,
  writeBackRestoreLockdown,
  writeMaintenanceState,
} from '../src/lib/maintenanceMode';
import { verifyTokenVersion } from '../src/lib/tokenVersionCache';
import { createContext, publicProcedure, router } from '../src/lib/trpc';
import { appRouter, type AppRouter } from '../src/routers/index';
import { registerBackupImportRoute } from '../src/routes/backupImport';
import brandLogoRoutes from '../src/routes/brandLogo.routes';
import { isSseSessionLive, registerSseRoute } from '../src/routes/sse';

import { TEST_USER_PASSWORD, createCallerWithIP, createCallerWithSession, createSilentLogger, createTestContext, createTestUser, setupTestDb, signedInAfterRestore } from './helpers';
import { multipartRequest, pngPart } from './helpers/multipart';
import { RESTORE_TAIL } from './helpers/restoreTail';


const STAGED = { workDir: '/nonexistent', dumpPath: '/nonexistent/db.dump', stagedFiles: [] };

let prisma: PrismaClient;
let app: FastifyInstance;
let admin: Awaited<ReturnType<typeof createTestUser>>;
let backupId: string;

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => (open = resolve));
  return { opened, open };
}

/** A bearer for `user` as the web holds it. */
const bearerOf = (user: { id: string; email: string; username: string; role: string; tokenVersion?: number }, tokenVersion = 0) =>
  `Bearer ${createToken({ ...user, tokenVersion }, Math.floor(Date.now() / 1000))}`;

async function completedBackup(schemaMigrationName: string | null, filename = `exclusion-${Math.random()}.lukebak`) {
  return prisma.backupRecord.create({
    data: {
      filename, scope: 'DB', trigger: 'MANUAL', status: 'COMPLETED',
      ivHex: '00', authTagHex: '00', wrappedDekHex: '00', schemaMigrationName,
    },
  });
}

beforeAll(async () => {
  prisma = await setupTestDb();
  app = Fastify({ logger: false });
  setGlobalErrorHandler(app);
  await app.register(cookie);
  await app.register(rateLimit, globalRateLimitOptions(prisma, { warn: vi.fn() }));
  await app.register(fastifyTRPCPlugin, {
    prefix: '/trpc',
    trpcOptions: {
      router: appRouter,
      maxBatchSize: TRPC_MAX_BATCH_SIZE,
      createContext: async ({ req, res }) => createContext({ prisma, req, res }),
    } satisfies FastifyTRPCPluginOptions<AppRouter>['trpcOptions'],
  });
  await app.register(multipart);
  await app.register(brandLogoRoutes, { prisma });
  await registerBackupImportRoute(app, prisma);
  await registerSseRoute(app, [], { prisma, heartbeatMs: 60_000 });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  await setupTestDb();
  admin = await createTestUser('admin');
  backupId = (await completedBackup(await getLatestMigrationName(prisma))).id;

  vi.spyOn(restorePipeline, 'assertPgToolchainCompatible').mockResolvedValue(undefined);
  vi.spyOn(restorePipeline, 'stageBackupArchive').mockResolvedValue(STAGED);
  vi.spyOn(restorePipeline, 'discardStagedRestore').mockResolvedValue(undefined);
  vi.spyOn(dumpPipeline, 'runBackupJob').mockImplementation(async ({ backupId: id }) => {
    await prisma.backupRecord.update({ where: { id }, data: { status: 'COMPLETED' } });
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  // A test that left a write-back pending ends it here, so nothing stays closed or retries after it.
  if (restoreWriteBackPending()) await writeBackRestoreLockdown(prisma, createSilentLogger());
  await writeMaintenanceState(prisma, DEFAULT_STATE);
});

/** An import upload as the dialog sends it. */
const importUpload = async () => app.inject({
  method: 'POST',
  url: '/upload/backup-import',
  ...(await multipartRequest(
    [
      { name: 'passphrase', value: 'a passphrase long enough' },
      { name: 'file', file: Buffer.from('x'), filename: 'a.lukeexp', type: 'application/octet-stream' },
    ],
    { authorization: bearerOf(admin.user) },
  )),
});

const restore = () => appRouter.createCaller(createTestContext(admin.session)).maintenance.backup.restore({
  id: backupId, preserveAuditLog: true, restoreFiles: false, confirmPhrase: BACKUP_RESTORE_CONFIRM_PHRASE,
});

/** What the restored settings hold: a section switched off. */
const restoredSectionsDisabled = () => prisma.appConfig.upsert({
  where: { key: 'app.sections.disabled' },
  update: { value: JSON.stringify(['product.pricing']) },
  create: { key: 'app.sections.disabled', value: JSON.stringify(['product.pricing']) },
});

/** A restore held inside its apply until `open()`; resolves once the apply has started. */
async function restoreHeldInApply(during?: () => Promise<void>) {
  const held = gate();
  const applying = gate();
  vi.spyOn(restorePipeline, 'applyStagedRestore').mockImplementation(async () => {
    await during?.();
    applying.open();
    await held.opened;
    return RESTORE_TAIL;
  });
  const result = restore();
  await applying.opened;
  return { result, open: held.open };
}

describe('a restore and backup work (#308)', () => {
  it('while a restore runs, backup work is refused and touches no row', async () => {
    const running = await restoreHeldInApply();
    const caller = appRouter.createCaller(createTestContext(admin.session));
    const rowsBefore = await prisma.backupRecord.count();
    const older = await completedBackup('older');
    const settings = vi.spyOn(configManager, 'getBackupScheduleSettings');

    await expect(caller.maintenance.backup.create({ scope: 'DB' })).rejects.toMatchObject({ code: 'CONFLICT', message: RESTORE_RUNNING });
    await expect(caller.maintenance.backup.delete({ id: older.id })).rejects.toMatchObject({ code: 'CONFLICT', message: RESTORE_RUNNING });
    await expect(caller.maintenance.backup.runMigrationBridge({ id: older.id, acknowledgeMigrationBridge: true }))
      .rejects.toMatchObject({ code: 'CONFLICT', message: RESTORE_RUNNING });
    await runBackupSchedulerTick(prisma, createSilentLogger());
    const imported = await importUpload();

    expect(imported.statusCode).toBe(409);
    expect(imported.json()).toMatchObject({ message: RESTORE_RUNNING });
    expect(settings).not.toHaveBeenCalled();
    expect(await prisma.backupRecord.count()).toBe(rowsBefore + 1);
    expect(await prisma.backupRecord.findUnique({ where: { id: older.id } })).not.toBeNull();

    running.open();
    await expect(running.result).resolves.toMatchObject({ success: true });
    await expect(caller.maintenance.backup.delete({ id: older.id })).resolves.toEqual({ success: true });
  });

  it('a restore is refused while a backup job, a bridge or an import runs; its own safety snapshot runs', async () => {
    const caller = appRouter.createCaller(createTestContext(admin.session));
    const busy = BACKUP_WORK_RUNNING;

    const job = gate();
    vi.mocked(dumpPipeline.runBackupJob).mockImplementationOnce(() => job.opened);
    await caller.maintenance.backup.create({ scope: 'DB' });
    await expect(restore()).rejects.toMatchObject({ code: 'CONFLICT', message: busy });
    job.open();

    vi.spyOn(migrationBridge, 'classifySchemaCompatibility').mockResolvedValueOnce({
      classification: 'OLDER', currentSchemaMigrationName: 'current', pendingMigrations: ['next'],
    } as Awaited<ReturnType<typeof migrationBridge.classifySchemaCompatibility>>); // only the fields the route reads
    const bridgeJob = gate();
    vi.spyOn(migrationBridge, 'runMigrationBridgeJob').mockImplementationOnce(() => bridgeJob.opened);
    await caller.maintenance.backup.runMigrationBridge({ id: (await completedBackup('older')).id, acknowledgeMigrationBridge: true });
    await vi.waitFor(() => expect(migrationBridge.runMigrationBridgeJob).toHaveBeenCalledOnce());
    await expect(restore()).rejects.toMatchObject({ code: 'CONFLICT', message: busy });
    bridgeJob.open();

    const importing = gate();
    const importStarted = gate();
    vi.spyOn(importPipeline, 'runImportJob').mockImplementationOnce(async ({ fileStream }) => {
      fileStream.resume();
      importStarted.open();
      await importing.opened;
      return { id: 'imported', scope: 'DB' };
    });
    const upload = importUpload();
    await importStarted.opened;
    await expect(restore()).rejects.toMatchObject({ code: 'CONFLICT', message: busy });
    importing.open();
    await upload;

    // Every claim was released: the restore runs, its safety snapshot included.
    vi.spyOn(restorePipeline, 'applyStagedRestore').mockResolvedValue(RESTORE_TAIL);
    await vi.waitFor(() => expect(restore()).resolves.toMatchObject({ success: true }));
    expect(await prisma.backupRecord.count({ where: { trigger: 'PRE_RESTORE_SAFETY', status: 'COMPLETED' } })).toBeGreaterThan(0);
  });

  it('backup work that fails before its job starts releases its claim', async () => {
    const caller = appRouter.createCaller(createTestContext(admin.session));
    vi.spyOn(dumpPipeline, 'createPendingBackupRecord').mockRejectedValueOnce(new Error('insert failed'));
    await expect(caller.maintenance.backup.create({ scope: 'DB' })).rejects.toThrow('insert failed');
    // Refused after taking their claims: a backup that no longer exists.
    const gone = await completedBackup('older');
    await prisma.backupRecord.delete({ where: { id: gone.id } });
    await expect(caller.maintenance.backup.runMigrationBridge({ id: gone.id, acknowledgeMigrationBridge: true }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Backup non trovato o non completato' });
    await expect(caller.maintenance.backup.delete({ id: gone.id })).rejects.toMatchObject({ code: 'NOT_FOUND' });

    vi.spyOn(restorePipeline, 'applyStagedRestore').mockResolvedValue(RESTORE_TAIL);
    await expect(restore()).resolves.toMatchObject({ success: true });
  });
});

describe('a scheduled tick (#308)', () => {
  /** The schedule with today's slot due and not yet run. */
  function slotDue() {
    vi.spyOn(configManager, 'getBackupScheduleSettings').mockResolvedValue({
      enabled: true, dailyTime: '00:00', scope: 'DB', retentionDays: 30, retentionMinCount: 1, notifyOnFailure: false,
    } as Awaited<ReturnType<typeof configManager.getBackupScheduleSettings>>); // only the fields the tick reads
  }

  it('holds a restore off while its backup runs', async () => {
    slotDue();
    const job = gate();
    vi.mocked(dumpPipeline.runBackupJob).mockImplementationOnce(() => job.opened);

    const tick = runBackupSchedulerTick(prisma, createSilentLogger());
    await vi.waitFor(() => expect(dumpPipeline.runBackupJob).toHaveBeenCalledOnce());
    await expect(restore()).rejects.toMatchObject({ code: 'CONFLICT', message: BACKUP_WORK_RUNNING });

    job.open();
    await tick;
    vi.spyOn(restorePipeline, 'applyStagedRestore').mockResolvedValue(RESTORE_TAIL);
    await expect(restore()).resolves.toMatchObject({ success: true });
  });

  it('that fails, and an import that fails, release their claims', async () => {
    vi.spyOn(configManager, 'getBackupScheduleSettings').mockRejectedValueOnce(new Error('settings unreadable'));
    await runBackupSchedulerTick(prisma, createSilentLogger()).catch(() => undefined);

    const job = vi.spyOn(importPipeline, 'runImportJob');
    job.mockRejectedValueOnce(new importPipeline.BackupImportValidationError('Pacchetto non valido'));
    expect((await importUpload()).statusCode).toBe(400);
    job.mockRejectedValueOnce(new Error('storage down'));
    expect((await importUpload()).statusCode).toBe(500);

    vi.spyOn(restorePipeline, 'applyStagedRestore').mockResolvedValue(RESTORE_TAIL);
    await expect(restore()).resolves.toMatchObject({ success: true });
  });
});

describe('while a restore runs (#308)', () => {
  it('the instance stays closed whatever the restored data says; maintenance roles keep working', async () => {
    const { user: editor, session: editorSession } = await createTestUser('editor');
    const { ticket } = await createCallerWithSession(editorSession).notifications.getSseTicket();
    const guardedTick = vi.fn(async () => {});

    const running = await restoreHeldInApply(async () => {
      // What the restored data holds: the backup's maintenance state, its users as they were.
      await writeMaintenanceState(prisma, DEFAULT_STATE);
      await prisma.user.update({ where: { id: editor.id }, data: { tokenVersion: 0 } });
    });

    expect(await getMaintenanceState(prisma)).toMatchObject({ status: 'ACTIVE', message: 'Ripristino database in corso' });
    await guardMaintenance(prisma, 'calendar-digest', guardedTick)();
    expect(guardedTick).not.toHaveBeenCalled();

    const trpc = (authorization: string) => app.inject({ method: 'GET', url: '/trpc/me.get', headers: { authorization } });
    const refused = await trpc(bearerOf(editor));
    expect(refused.statusCode).toBe(401);
    expect(refused.json().error.data).toMatchObject({ sessionEnded: true });
    expect((await trpc(bearerOf(admin.user))).statusCode).toBe(200);

    const upload = await app.inject({
      method: 'POST', url: '/upload/brand-logo/temp',
      ...(await multipartRequest([pngPart('logo.png')], { authorization: bearerOf(editor) })),
    });
    expect(upload.statusCode).toBe(401);

    const stream = await app.inject({ method: 'GET', url: `/api/sse?ticket=${ticket}` });
    expect(stream.statusCode).toBe(401);
    const now = Math.floor(Date.now() / 1000);
    await expect(isSseSessionLive({ userId: editor.id, role: 'editor', tokenVersion: 0, authTime: now }, prisma)).resolves.toBe(false);
    await expect(isSseSessionLive({ userId: admin.user.id, role: 'admin', tokenVersion: 0, authTime: now }, prisma)).resolves.toBe(true);

    const { keyGenerator } = globalRateLimitOptions(prisma, { warn: vi.fn() });
    const request = { url: '/trpc/me.get', ip: '203.0.113.9', headers: { authorization: bearerOf(editor) } } as unknown as FastifyRequest;
    await expect(keyGenerator?.(request)).resolves.toBe('ip:203.0.113.9');

    await expect((await createCallerWithIP('10.30.0.1', null)).auth.login({ username: editor.username, password: TEST_USER_PASSWORD }))
      .rejects.toMatchObject({ code: 'FORBIDDEN', message: 'MAINTENANCE_ACTIVE' });

    running.open();
    await expect(running.result).resolves.toMatchObject({ success: true });
    // Written back: the stored state decides again, and it is the restore's.
    expect(refusedByRestoreLockdown('editor')).toBe(false);
    expect(await getMaintenanceState(prisma)).toMatchObject({ status: 'ACTIVE', message: 'Ripristino database in corso' });
  });

  it('a restore that fails half-way stays closed, with its state written back and the caches dropped', async () => {
    const { user: editor } = await createTestUser('editor');
    await getRbacConfig(prisma); // warm
    vi.spyOn(restorePipeline, 'applyStagedRestore').mockImplementation(async () => {
      await writeMaintenanceState(prisma, DEFAULT_STATE);
      await prisma.user.update({ where: { id: editor.id }, data: { tokenVersion: 0 } });
      await restoredSectionsDisabled();
      throw new Error('pg_restore failed');
    });

    await expect(restore()).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

    expect(refusedByRestoreLockdown('editor')).toBe(false);
    expect(await getMaintenanceState(prisma)).toMatchObject({ status: 'ACTIVE', message: 'Ripristino database in corso' });
    expect((await app.inject({ method: 'GET', url: '/trpc/me.get', headers: { authorization: bearerOf(editor) } })).statusCode).toBe(401);
    expect((await getRbacConfig(prisma)).disabledSections).toEqual(['product.pricing']);
  });

  it('the RBAC settings it restores take effect at once', async () => {
    await getRbacConfig(prisma); // warm
    const running = await restoreHeldInApply(async () => {
      await restoredSectionsDisabled();
    });
    running.open();
    await running.result;

    expect((await getRbacConfig(prisma)).disabledSections).toEqual(['product.pricing']);
  });
});

describe('a restore closes the instance before its safety snapshot (#311)', () => {
  /** The stored maintenance state, past the lockdown and the cache. */
  const storedState = async () => JSON.parse(
    (await prisma.appConfig.findUnique({ where: { key: 'maintenance.mode.state' } }))?.value ?? '{}'
  ) as { status?: string };
  const failureRows = () => prisma.auditLog.count({ where: { action: 'BACKUP_RESTORE', result: 'FAILURE' } });
  const expectRefusedBeforeClose = () => expect(restore()).rejects.toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
    message: expect.stringContaining('Restore annullato prima di toccare il database'),
  });
  const expectLeftOpen = async () => {
    expect(refusedByRestoreLockdown('editor')).toBe(false);
    expect((await storedState()).status).not.toBe('ACTIVE');
    expect(await failureRows()).toBe(1);
  };

  /** A mutation held open until `open()`, as another request's write in flight. */
  function heldMutation() {
    const held = gate();
    const started = gate();
    const caller = router({
      write: publicProcedure.mutation(async () => {
        started.open();
        await held.opened;
        return 'written';
      }),
    }).createCaller(createTestContext(admin.session));
    return { result: caller.write(), started: started.opened, open: held.open };
  }

  it('takes the snapshot only once maintenance is stored as active and other roles are signed out', async () => {
    const { user: editor } = await createTestUser('editor');
    let atSnapshot: { status?: string; editorStatus: number } | undefined;
    vi.spyOn(dumpPipeline, 'runBackupJob').mockImplementation(async ({ backupId: id }) => {
      const editorStatus = (await app.inject({ method: 'GET', url: '/trpc/me.get', headers: { authorization: bearerOf(editor) } })).statusCode;
      atSnapshot = { ...(await storedState()), editorStatus };
      await prisma.backupRecord.update({ where: { id }, data: { status: 'COMPLETED' } });
    });
    vi.spyOn(restorePipeline, 'applyStagedRestore').mockResolvedValue(RESTORE_TAIL);

    await restore();

    expect(atSnapshot).toMatchObject({ status: 'ACTIVE', editorStatus: 401 });
  });

  it('waits for a write in flight in another request before it closes, whoever\'s connection it was', async () => {
    const write = heldMutation();
    await write.started;
    const snapshot = vi.spyOn(dumpPipeline, 'runBackupJob');
    vi.spyOn(restorePipeline, 'applyStagedRestore').mockResolvedValue(RESTORE_TAIL);

    const restoring = restore();
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(snapshot).not.toHaveBeenCalled();

    write.open();
    await expect(write.result).resolves.toBe('written');
    await expect(restoring).resolves.toMatchObject({ success: true });
    expect(snapshot).toHaveBeenCalled();
  });

  it('refuses a batch that carries it', async () => {
    const apply = vi.spyOn(restorePipeline, 'applyStagedRestore').mockResolvedValue(RESTORE_TAIL);
    const response = await app.inject({
      method: 'POST',
      url: '/trpc/users.heartbeat,maintenance.backup.restore?batch=1',
      headers: { authorization: bearerOf(admin.user), 'content-type': 'application/json' },
      payload: JSON.stringify({
        1: { id: backupId, preserveAuditLog: true, restoreFiles: false, confirmPhrase: BACKUP_RESTORE_CONFIRM_PHRASE },
      }),
    });

    expect(response.json()[1].error.data.code).toBe('BAD_REQUEST');
    expect(apply).not.toHaveBeenCalled();
  });

  it('a drain that runs out leaves the instance open and unchanged, with its FAILURE row', async () => {
    vi.spyOn(inFlightWrites, 'writesSettled').mockResolvedValue(false);
    const snapshot = vi.spyOn(dumpPipeline, 'runBackupJob');
    const apply = vi.spyOn(restorePipeline, 'applyStagedRestore');

    await expect(restore()).rejects.toMatchObject({ code: 'CONFLICT' });

    expect(snapshot).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    await expectLeftOpen();
  });

  it('unreadable image migrations leave the instance open and unchanged, with its FAILURE row (#112)', async () => {
    await restoreMarker.removeRestoreMarker(); // an earlier test's
    vi.spyOn(restoreMarker, 'imageLatestMigration').mockRejectedValueOnce(new Error('EACCES'));
    const apply = vi.spyOn(restorePipeline, 'applyStagedRestore');

    await expectRefusedBeforeClose();

    expect(apply).not.toHaveBeenCalled();
    await expectLeftOpen();
    expect(await readRestoreMarker()).toMatchObject({ kind: 'absent' });
  });

  // Root ignores directory permissions.
  it.skipIf(process.getuid?.() === 0)('a marker renamed into place but not synced goes with the refused restore (#368)', async () => {
    await restoreMarker.removeRestoreMarker(); // an earlier test's
    const dir = lukeDataDir();
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o300); // entries can change, the directory cannot be opened to sync it
    try {
      await expectRefusedBeforeClose();
    } finally {
      await chmod(dir, 0o700);
    }

    await expectLeftOpen();
    expect(await readRestoreMarker()).toEqual({ kind: 'absent' });
  });

  it('a marker that cannot be written leaves an earlier restore\'s in place (#368)', async () => {
    vi.spyOn(restorePipeline, 'applyStagedRestore').mockResolvedValue(RESTORE_TAIL);
    await restore(); // leaves its marker
    const earlier = await readRestoreMarker();
    expect(earlier).toMatchObject({ kind: 'valid' });
    const temp = `${restoreMarkerPath()}.tmp`;
    await mkdir(temp); // the write fails before the rename
    try {
      await expectRefusedBeforeClose();
    } finally {
      await rmdir(temp);
    }

    expect(await readRestoreMarker()).toEqual(earlier);
  });

  it('a failed sign-out at the close stays closed, with its FAILURE row and outcome', async () => {
    vi.spyOn(maintenanceMode, 'forceLogoutNonAdmins').mockRejectedValueOnce(new Error('revoke failed'));
    const apply = vi.spyOn(restorePipeline, 'applyStagedRestore');

    await expect(restore()).rejects.toMatchObject({ outcome: 'closed-unchanged' });

    expect(apply).not.toHaveBeenCalled();
    expect((await storedState()).status).toBe('ACTIVE');
    expect(await failureRows()).toBe(1);
  });

  it('a failed safety snapshot leaves the instance closed, with its FAILURE row', async () => {
    vi.spyOn(dumpPipeline, 'runBackupJob').mockImplementation(async ({ backupId: id }) => {
      await prisma.backupRecord.update({ where: { id }, data: { status: 'FAILED' } });
    });
    const apply = vi.spyOn(restorePipeline, 'applyStagedRestore');

    await expect(restore()).rejects.toMatchObject({ outcome: 'closed-unchanged' });

    expect(apply).not.toHaveBeenCalled();
    expect((await storedState()).status).toBe('ACTIVE');
    expect(await failureRows()).toBe(1);
    // A restart reads it as unchanged (#311).
    expect(await readRestoreMarker()).toMatchObject({ kind: 'valid', marker: { phase: 'closed', safetySnapshotId: null } });
  });

  it('forgets every in-memory copy of the replaced data: token versions, restored lock rows, idempotency results (#311)', async () => {
    const { tokenVersion } = await prisma.user.findUniqueOrThrow({ where: { id: admin.user.id }, select: { tokenVersion: true } });
    expect(await verifyTokenVersion(admin.user.id, tokenVersion, prisma)).toBe(true); // cached
    const stored = idempotencyStore.begin('restore-reset', 'POST', '/x', '{}');
    if (stored.kind !== 'reserved') throw new Error(stored.kind);
    idempotencyStore.complete('restore-reset', stored.token, 'before');
    vi.spyOn(restorePipeline, 'applyStagedRestore').mockImplementation(async () => {
      // What pg_restore brings back: another token version, lock rows the backup's dump caught,
      // whoever held them (this process included: its id is no proof the lock is live).
      await prisma.user.update({ where: { id: admin.user.id }, data: { tokenVersion: tokenVersion + 5 } });
      await prisma.schedulerLock.createMany({
        data: ['retention', 'backup'].map(name => ({ name, heldBy: 'the-backup-process', expiresAt: new Date(Date.now() + 10 * 60_000) })),
      });
      return RESTORE_TAIL;
    });

    await restore();

    expect(await verifyTokenVersion(admin.user.id, tokenVersion, prisma)).toBe(false);
    expect(await prisma.schedulerLock.count()).toBe(0);
    expect(idempotencyStore.begin('restore-reset', 'POST', '/x', '{}')).toMatchObject({ kind: 'reserved' });
  });

  it('records each phase in the restore marker before moving on, and finished once done', async () => {
    let atApplying: unknown;
    vi.spyOn(restorePipeline, 'applyStagedRestore').mockImplementation(async params => {
      await params.onPhase?.('applying');
      atApplying = await readRestoreMarker(); // what a crash during pg_restore would find
      return RESTORE_TAIL;
    });

    await restore();

    expect(atApplying).toMatchObject({
      kind: 'valid',
      marker: { phase: 'applying', safetySnapshotId: expect.any(String), stashSchema: expect.any(String), username: admin.user.username },
    });
    expect(await readRestoreMarker()).toMatchObject({ kind: 'valid', marker: { phase: 'finished' } });
  });

  it('refuses a password reset confirmation under its lockdown', async () => {
    const running = await restoreHeldInApply();
    try {
      await expect((await createCallerWithIP('10.32.0.1', null)).auth.confirmPasswordReset({
        token: 'a'.repeat(64), newPassword: 'Another-password-1!',
      })).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    } finally {
      running.open();
      await running.result;
    }
  });

  describe('answers where the database was left', () => {
    const safetyRow = () => prisma.backupRecord.findFirstOrThrow({ where: { trigger: 'PRE_RESTORE_SAFETY' } });
    const floorRow = () => configManager.getConfig(prisma, 'auth.sessionsNotBefore');

    it('unchanged, when it failed before pg_restore', async () => {
      vi.spyOn(restorePipeline, 'applyStagedRestore').mockRejectedValue(new Error('stash failed'));
      await expect(restore()).rejects.toMatchObject({ outcome: 'closed-unchanged' });
      // Nothing restored: the sessions stay.
      expect(await floorRow()).toBeNull();
    });

    it('unchanged, when pg_restore rolled back: the marker settles on closed (#311)', async () => {
      let stash = '';
      vi.spyOn(restorePipeline, 'applyStagedRestore').mockImplementation(async params => {
        stash = params.stashSchema;
        await prisma.$executeRawUnsafe(`CREATE SCHEMA "${stash}"`);
        await params.onPhase?.('applying');
        throw new Error('pg_restore failed'); // rolled back: stash and safety row both still there
      });
      try {
        await expect(restore()).rejects.toMatchObject({ outcome: 'closed-unchanged' });
        expect(await readRestoreMarker()).toMatchObject({ kind: 'valid', marker: { phase: 'closed' } });
        expect(storageHoldReason()).toBeNull();
      } finally {
        if (stash) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${stash}" CASCADE`);
      }
    });

    it('restored with steps missing, when pg_restore committed and the tail failed', async () => {
      let stash = '';
      vi.spyOn(restorePipeline, 'applyStagedRestore').mockImplementation(async params => {
        stash = params.stashSchema;
        await prisma.$executeRawUnsafe(`CREATE SCHEMA "${stash}"`);
        await params.onPhase?.('applying');
        // pg_restore brought the backup's inventory: the safety snapshot's row is gone.
        await prisma.backupRecord.delete({ where: { id: (await safetyRow()).id } });
        throw new Error('tail failed');
      });
      try {
        await expect(restore()).rejects.toMatchObject({ outcome: 'closed-restored-incomplete' });
        // pg_restore brought the backup's session versions back: every earlier session ends, and the
        // administrators are told.
        expect(await floorRow()).not.toBeNull();
        expect(await prisma.notification.count({ where: { title: 'Ripristino incompleto' } })).toBeGreaterThan(0);
        // As after a crash (#311): storage held and maintenance kept until a restart completes the tail.
        expect(storageHoldReason()).toBe('tail-pending');
        expect(await readRestoreMarker()).toMatchObject({ kind: 'valid', marker: { phase: 'applying' } });
        await expect(appRouter.createCaller(createTestContext(signedInAfterRestore(admin.session))).maintenance.mode.end())
          .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      } finally {
        releaseStorageHoldForTests();
        if (stash) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${stash}" CASCADE`);
      }
    });

    it('restored, when the tail committed but its answer was lost: sessions end and the administrators are told', async () => {
      vi.spyOn(restorePipeline, 'applyStagedRestore').mockImplementation(async params => {
        await params.onPhase?.('applying');
        // The tail dropped the stash and put the safety row back, then the connection failed.
        throw new Error('connection lost at commit');
      });
      await expect(restore()).rejects.toMatchObject({ outcome: 'closed-restored-incomplete' });
      expect(await floorRow()).not.toBeNull();
      expect(await prisma.notification.count({ where: { title: 'Ripristino incompleto' } })).toBeGreaterThan(0);
    });

    it('restored with steps missing, when the file replay failed', async () => {
      vi.spyOn(restorePipeline, 'applyStagedRestore').mockImplementation(async params => {
        await params.onPhase?.('replaying');
        throw new Error('replay failed');
      });
      await expect(restore()).rejects.toMatchObject({ outcome: 'closed-restored-incomplete' });
      // The tail had ended every session, the restoring administrator's too: the outcome reaches
      // them as a notice, not only in the answer their tab no longer reads.
      const notices = await prisma.notification.findMany({ where: { title: 'Ripristino incompleto' } });
      expect(notices.length).toBeGreaterThan(0);
      expect(notices[0]?.message).toContain('alcuni passi successivi non sono terminati');
      expect(await floorRow()).not.toBeNull();
    });
  });

  it('tells the administrators a completed restore, once each', async () => {
    vi.spyOn(restorePipeline, 'applyStagedRestore').mockResolvedValue(RESTORE_TAIL);
    await expect(restore()).resolves.toMatchObject({ success: true });
    const notices = await prisma.notification.findMany({ where: { title: 'Ripristino completato' } });
    expect(notices.map(n => n.userId)).toContain(admin.user.id);
    expect(new Set(notices.map(n => n.userId)).size).toBe(notices.length);
    expect(notices[0]?.message).toContain('Tutte le sessioni sono state chiuse');
  });
});

describe('a restore that cannot write its state back (#308)', () => {
  it('stays closed and says so, still drops the cached verdicts, and reopens once the write-back succeeds', async () => {
    const save = vi.spyOn(configManager, 'saveConfig');
    await getRbacConfig(prisma); // warm
    const running = await restoreHeldInApply(async () => {
      await writeMaintenanceState(prisma, DEFAULT_STATE);
      await restoredSectionsDisabled();
      // The next settings write is the write-back.
      save.mockRejectedValueOnce(new Error('write failed'));
    });
    running.open();
    const result = await running.result;

    expect(result.authWarnings[0]).toBe(
      "Ripristino completato, ma l'istanza non è stata richiusa: nuovo tentativo ogni 30 secondi, controlla il log del server"
    );
    expect((await getRbacConfig(prisma)).disabledSections).toEqual(['product.pricing']);
    expect(refusedByRestoreLockdown('editor')).toBe(true);
    expect(await getMaintenanceState(prisma)).toMatchObject({ status: 'ACTIVE', message: 'Ripristino database in corso' });

    const caller = appRouter.createCaller(createTestContext(admin.session));
    await expect(restore()).rejects.toMatchObject({ code: 'CONFLICT', message: RESTORE_CLOSING });
    await expect(caller.maintenance.backup.create({ scope: 'DB' })).rejects.toMatchObject({ code: 'CONFLICT', message: RESTORE_CLOSING });
    await expect(caller.maintenance.mode.end()).rejects.toMatchObject({ code: 'CONFLICT', message: RESTORE_CLOSING });

    // The retry, run now instead of in 30 seconds.
    await expect(writeBackRestoreLockdown(prisma, createSilentLogger())).resolves.toBe(true);
    expect(refusedByRestoreLockdown('editor')).toBe(false);
    expect(await getMaintenanceState(prisma)).toMatchObject({ status: 'ACTIVE', message: 'Ripristino database in corso' });
    vi.spyOn(restorePipeline, 'applyStagedRestore').mockResolvedValue(RESTORE_TAIL);
    await expect(restore()).resolves.toMatchObject({ success: true, authWarnings: [] });
  });
});
