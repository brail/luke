/**
 * A restore and backup work exclude each other, and while a restore runs the instance stays closed
 * whatever the database says, until the restore has written its state back (#308).
 *
 * The procedure is driven with spies, as `backupRestorePreflight` does (the real restore would
 * replace the worker database). `applyStagedRestore` is held open by a gate, during which the test
 * writes what the restored data would hold: the backup's maintenance state (inactive) and its users
 * and settings. Real HTTP pipeline through `inject`: global limiter, tRPC adapter and raw routes.
 */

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
import * as restorePipeline from '../src/lib/backup/restorePipeline';
import { runBackupSchedulerTick } from '../src/lib/backupScheduler';
import * as configManager from '../src/lib/configManager';
import { setGlobalErrorHandler } from '../src/lib/error';
import { globalRateLimitOptions } from '../src/lib/globalRateLimit';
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
import { createContext } from '../src/lib/trpc';
import { appRouter, type AppRouter } from '../src/routers/index';
import { registerBackupImportRoute } from '../src/routes/backupImport';
import brandLogoRoutes from '../src/routes/brandLogo.routes';
import { isSseSessionLive, registerSseRoute } from '../src/routes/sse';

import { TEST_USER_PASSWORD, createCallerWithIP, createCallerWithSession, createSilentLogger, createTestContext, createTestUser, setupTestDb } from './helpers';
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
    await guardMaintenance(prisma, guardedTick)();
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

  it('a restore that stops before its apply reopens the instance as it was', async () => {
    vi.spyOn(maintenanceMode, 'forceLogoutNonAdmins').mockRejectedValueOnce(new Error('revoke failed'));
    const apply = vi.spyOn(restorePipeline, 'applyStagedRestore');

    await expect(restore()).rejects.toThrow('revoke failed');
    expect(apply).not.toHaveBeenCalled();
    expect(refusedByRestoreLockdown('editor')).toBe(false);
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
