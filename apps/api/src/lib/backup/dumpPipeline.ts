/**
 * Full-system backup engine: pg_dump (+ optionally storage files) → tar → gzip → AES-256-GCM
 * envelope encryption → streamed upload to the "backups" bucket.
 *
 * Pure engine layer: takes a PrismaClient and a pre-created `BackupRecord` id (status PENDING),
 * does the work, and leaves the record COMPLETED or FAILED. No tRPC Context, no audit logging —
 * callers (routers, scheduler) own request context and are responsible for `logAudit`. This keeps
 * the engine runnable standalone (CLI/script) and testable without fabricating a fake request.
 */

import { randomUUID } from 'crypto';
import { mkdir } from 'fs/promises';
import { join } from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { createGzip } from 'zlib';

import { APP_STORAGE_BUCKETS, type IStorageProvider } from '@luke/core';
import type { BackupScope, BackupStatus, BackupTrigger, PrismaClient } from '@luke/db';

import { getStorageProvider } from '../../storage';
import { releaseIdentity } from '../appVersion';
import { getBackupRetentionDays } from '../configManager';
import { toErrorMessage } from '../error';

import { addFileEntry, addStreamEntry, createArchivePacker } from './archiveFormat';
import { AUDIT_STAGE_EXCLUDE_ARG } from './auditStage';
import { createBackupCipher, generateDek, wrapDek } from './crypto';
import { parseDatabaseUrl, runPgBinary } from './pgConnection';
import { removeWorkDir, tempRoot } from './workDirs';

import type { BackupWorkClaim } from './exclusion';
import type { PgConnectionParts } from './pgConnection';
import type { FastifyBaseLogger } from 'fastify';

/** Matches both `ctx.logger` (router callers) and `fastify.log` (scheduler callers). */
export type BackupLogger = FastifyBaseLogger;

/** The states a backup record leaves; `COMPLETED` and `FAILED` are final: no write changes them (#349). */
export const UNFINISHED_BACKUP_STATUSES: BackupStatus[] = ['PENDING', 'RUNNING'];

/** Storage key of a backup's encrypted blob — the writer (here) and the deleter (router) must agree on this. */
export function backupBlobKey(backupId: string): string {
  return `${backupId}.enc`;
}

/** Storage key of a backup's sidecar metadata — see module docstring on `BackupSidecarMeta`. */
export function backupMetaKey(backupId: string): string {
  return `${backupId}.meta.json`;
}

/**
 * Deletes a backup's encrypted blob + sidecar metadata from storage (both keys, in parallel).
 * Does not touch the `BackupRecord` row — callers decide whether/when to remove that, and
 * whether a storage-delete failure should still be treated as best-effort (manual delete) or
 * should abort so the row survives for a retry (scheduled retention pruning).
 */
export async function deleteBackupBlob(provider: IStorageProvider, backupId: string): Promise<void> {
  await Promise.all([
    provider.delete({ bucket: 'backups', key: backupBlobKey(backupId) }),
    provider.delete({ bucket: 'backups', key: backupMetaKey(backupId) }),
  ]);
}

/** Sidecar metadata written next to the encrypted blob — the disaster-recovery safety net if `BackupRecord` itself is lost. */
export interface BackupSidecarMeta {
  version: 1;
  backupId: string;
  scope: BackupScope;
  algorithm: 'aes-256-gcm';
  ivHex: string;
  authTagHex: string;
  wrappedDekHex: string;
  checksumSha256: string;
  appVersion: string | null;
  schemaMigrationName: string | null;
  createdAt: string;
}

/**
 * Runs `pg_dump` (custom format, compressed) directly to a local file via `--file`.
 * `db` defaults to this instance's own database — the migration bridge and a non-production
 * restore point it at their disposable databases instead.
 */
export async function dumpDatabaseToFile(destPath: string, db: PgConnectionParts = parseDatabaseUrl()): Promise<void> {
  await runPgBinary('pg_dump', [
    '--format=custom',
    '--no-owner',
    '--no-privileges',
    // Keep audit staging schemas out of every backup — see auditStage.ts.
    AUDIT_STAGE_EXCLUDE_ARG,
    '--host', db.host,
    '--port', db.port,
    '--username', db.user,
    '--dbname', db.database,
    '--file', destPath,
  ], db.password);
}

/** Appends every object from every app-facing bucket (never `backups` itself) as `files/<bucket>/<key>` tar entries. */
async function addAllStorageFiles(
  pack: ReturnType<typeof createArchivePacker>,
  provider: IStorageProvider
): Promise<number> {
  let fileCount = 0;
  for (const bucket of APP_STORAGE_BUCKETS) {
    let cursor: string | undefined;
    do {
      const page = await provider.list({ bucket, cursor, limit: 200 });
      for (const item of page.items) {
        const { stream } = await provider.get({ bucket, key: item.key });
        await addStreamEntry(pack, `files/${bucket}/${item.key}`, item.size, stream);
        fileCount += 1;
      }
      cursor = page.nextCursor;
    } while (cursor);
  }
  return fileCount;
}

// This instance's own applied-migrations state only ever advances at boot (entrypoint.sh's
// `migrate deploy`, before the server starts listening) or with a restore, which rewrites
// `_prisma_migrations` and forgets the cache (`forgetLatestMigrationName`). A transient failure is
// never cached (returns null for that call only), so it can't poison every later call.
let cachedLatestMigrationName: string | null | undefined;
// Bumped by every forget: a read begun before one does not store its result after it.
let latestMigrationGeneration = 0;

/** Forgets the cached migration name: a restore rewrote `_prisma_migrations` (#311). */
export function forgetLatestMigrationName(): void {
  latestMigrationGeneration++;
  cachedLatestMigrationName = undefined;
}

/**
 * Reads the name of the most recently applied Prisma migration, or `null` if unavailable.
 * Exported for reuse by the restore/import compatibility check (`maintenance.backup.router.ts`) —
 * comparing this against a backup's stored `schemaMigrationName` is how a cross-schema restore
 * gets flagged before it can silently corrupt the database.
 */
export async function getLatestMigrationName(prisma: PrismaClient): Promise<string | null> {
  if (cachedLatestMigrationName !== undefined) return cachedLatestMigrationName;
  const generation = latestMigrationGeneration;
  try {
    const rows = await prisma.$queryRaw<{ migration_name: string }[]>`
      SELECT migration_name FROM "_prisma_migrations"
      WHERE finished_at IS NOT NULL
      ORDER BY finished_at DESC
      LIMIT 1
    `;
    const name = rows[0]?.migration_name ?? null;
    if (generation === latestMigrationGeneration) cachedLatestMigrationName = name;
    return name;
  } catch {
    return null;
  }
}

/** Computes a retention cutoff `retentionDays` from now — shared by fresh backups and imports. */
export function computeBackupExpiresAt(retentionDays: number): Date {
  return new Date(Date.now() + retentionDays * 24 * 60 * 60 * 1000);
}

/**
 * Creates a PENDING `BackupRecord` ready for `runBackupJob` — shared by manual `create`, the
 * pre-restore safety snapshot, and the scheduler's automatic runs. `expiresAt` is frozen at the
 * retention window in effect right now, so a later change to `backup.retentionDays` only affects
 * backups created after the change.
 *
 * `PRE_RESTORE_SAFETY`/`PRE_MIGRATION_SAFETY` snapshots are the exception: `expiresAt` stays
 * `null` (never auto-expires). Each is a disaster-recovery safety net for one specific operation
 * (a restore, or a migration bridge run), not a routine backup — if an admin lowers
 * `backup.retentionDays` for cost/space reasons, that shouldn't silently shorten the window in
 * which the operation can still be undone. They're only ever removed by an explicit manual delete.
 *
 * `owner` is the backup work that runs the record: it owns the id before the row exists, so the tick's
 * reaper never fails it while that work runs (#349). `null` only for the restore's safety snapshot,
 * created and finished inside the restore, while the backup tick is refused.
 */
export async function createPendingBackupRecord(
  prisma: PrismaClient,
  params: {
    scope: BackupScope;
    trigger: BackupTrigger;
    createdById?: string;
    label?: string;
    /** Set only by the migration bridge — the original backup this one was derived from. */
    sourceBackupId?: string;
  },
  owner: BackupWorkClaim | null
): Promise<{ id: string }> {
  const expiresAt = params.trigger === 'PRE_RESTORE_SAFETY' || params.trigger === 'PRE_MIGRATION_SAFETY'
    ? null
    : computeBackupExpiresAt(await getBackupRetentionDays(prisma));

  const id = randomUUID();
  owner?.own(id);
  return prisma.backupRecord.create({
    data: {
      id,
      filename: '', // popolato da runBackupJob al completamento
      scope: params.scope,
      trigger: params.trigger,
      status: 'PENDING',
      createdById: params.createdById ?? null,
      label: params.label ?? null,
      sourceBackupId: params.sourceBackupId ?? null,
      expiresAt,
    },
    select: { id: true },
  });
}

export interface RunBackupJobParams {
  prisma: PrismaClient;
  backupId: string;
  scope: BackupScope;
  logger: BackupLogger;
  /** DB to `pg_dump` from. Default: this instance's own database. The migration bridge overrides
   *  this to point at its disposable temp database instead. */
  sourceConnection?: PgConnectionParts;
  /** Overrides the auto-detected `schemaMigrationName`. Needed whenever `sourceConnection` isn't
   *  this instance's own database — querying `_prisma_migrations` on `prisma` would otherwise
   *  report the wrong value (this instance's schema, not the dumped DB's). */
  schemaMigrationNameOverride?: string | null;
}

/**
 * Records a job's failure on its row, if the row is not already `COMPLETED` or `FAILED`: those states
 * are final (#349). Never throws: the row itself may be the source of the failure, and the log is
 * then the only record (#311).
 */
export async function markBackupFailed(prisma: PrismaClient, backupId: string, message: string, logger: BackupLogger): Promise<void> {
  await prisma.backupRecord.updateMany({
    where: { id: backupId, status: { in: UNFINISHED_BACKUP_STATUSES } },
    data: { status: 'FAILED', errorMessage: message.slice(0, 2000) },
  }).then(
    ({ count }) => { if (count === 0) logger.warn({ backupId }, 'Backup: failure not recorded, the record had already ended'); },
    (err: unknown) => { logger.error({ backupId, err }, 'Backup: the failure could not be recorded on its row'); },
  );
}

/**
 * Executes a backup job end-to-end for a pre-created `BackupRecord` (status PENDING).
 * Never throws — all failures are captured on the record itself (status FAILED, errorMessage)
 * so a fire-and-forget caller doesn't need to handle rejections.
 */
export async function runBackupJob(params: RunBackupJobParams): Promise<void> {
  const { prisma, backupId, scope, logger, sourceConnection, schemaMigrationNameOverride } = params;
  const workDir = join(tempRoot('backup-tmp'), backupId);

  try {
    // From `PENDING`, or `RUNNING` as the migration bridge hands its record over; never from a final state.
    const { count } = await prisma.backupRecord.updateMany({
      where: { id: backupId, status: { in: UNFINISHED_BACKUP_STATUSES } },
      data: { status: 'RUNNING' },
    });
    if (count === 0) {
      logger.warn({ backupId }, 'Backup: not run, the record had already ended');
      return;
    }
    await mkdir(workDir, { recursive: true, mode: 0o700 });

    const dumpPath = join(workDir, 'db.dump');
    logger.info({ backupId }, 'Backup: starting pg_dump');
    await dumpDatabaseToFile(dumpPath, sourceConnection);

    const provider = await getStorageProvider(prisma);
    const pack = createArchivePacker();
    const dek = generateDek();
    const { iv, cipher } = createBackupCipher(dek);
    const gzip = createGzip();

    // Awaited with the upload below: a failure at any stage rejects the job instead of escaping as an
    // uncaught exception, and an upload failure flows back to `pack`.
    const archived = pipeline(pack, gzip, cipher);

    const blobKey = backupBlobKey(backupId);
    const uploadPromise = provider.put({
      bucket: 'backups',
      key: blobKey,
      originalName: blobKey,
      contentType: 'application/octet-stream',
      size: 0, // unknown ahead of time — neither provider relies on this for correctness
      stream: cipher,
      bypassSizeLimit: true,
    });

    logger.info({ backupId, scope }, 'Backup: assembling the tar archive');
    let fileCount = 0;
    const packPromise = (async () => {
      await addFileEntry(pack, 'db.dump', dumpPath);
      if (scope === 'DB_AND_FILES') {
        fileCount = await addAllStorageFiles(pack, provider);
      }
      pack.finalize();
    })().catch((err: Error) => {
      pack.destroy(err); // a file that cannot be read ends the chain, and the upload, with it
      throw err;
    });

    const [, , uploadResult] = await Promise.all([packPromise, archived, uploadPromise]);

    // Only safe to read now: getAuthTag() requires cipher.final() to have run, which happens
    // once the upload has consumed the cipher's entire output (its readable side has ended).
    const authTag = cipher.getAuthTag();

    const appVersion = releaseIdentity();
    const schemaMigrationName = schemaMigrationNameOverride !== undefined
      ? schemaMigrationNameOverride
      : await getLatestMigrationName(prisma);

    const sidecar: BackupSidecarMeta = {
      version: 1,
      backupId,
      scope,
      algorithm: 'aes-256-gcm',
      ivHex: iv.toString('hex'),
      authTagHex: authTag.toString('hex'),
      wrappedDekHex: wrapDek(dek),
      checksumSha256: uploadResult.checksumSha256,
      appVersion,
      schemaMigrationName,
      createdAt: new Date().toISOString(),
    };

    const sidecarBuffer = Buffer.from(JSON.stringify(sidecar, null, 2), 'utf8');
    const metaKey = backupMetaKey(backupId);
    await provider.put({
      bucket: 'backups',
      key: metaKey,
      originalName: metaKey,
      contentType: 'application/json',
      size: sidecarBuffer.length,
      stream: Readable.from(sidecarBuffer),
    });

    // Only from `RUNNING`: a record failed meanwhile stays failed, and its file goes with it (#349).
    const completed = await prisma.backupRecord.updateMany({
      where: { id: backupId, status: 'RUNNING' },
      data: {
        status: 'COMPLETED',
        filename: blobKey,
        sizeBytesEncrypted: BigInt(uploadResult.size),
        checksumSha256: uploadResult.checksumSha256,
        ivHex: sidecar.ivHex,
        authTagHex: sidecar.authTagHex,
        wrappedDekHex: sidecar.wrappedDekHex,
        appVersion,
        schemaMigrationName,
        fileCount: scope === 'DB_AND_FILES' ? fileCount : null,
        completedAt: new Date(),
      },
    });
    if (completed.count === 0) {
      logger.warn({ backupId }, 'Backup: finished, but the record had already ended: left as it was');
      return;
    }

    logger.info({ backupId, fileCount, sizeBytes: uploadResult.size }, 'Backup: completed');
  } catch (err) {
    // The error object, not its message: an AggregateError's own message is empty (#49), and
    // pino serializes the stack and the inner errors. Credentials travel in the child's environment
    // (PGPASSWORD, DATABASE_URL), never in its arguments, so none reaches this error.
    const message = toErrorMessage(err);
    logger.error({ backupId, err }, 'Backup: failed');
    await markBackupFailed(prisma, backupId, message, logger);
  } finally {
    await removeWorkDir(workDir, logger);
  }
}
