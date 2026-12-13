/**
 * Storage service layer — factory and high-level file management functions.
 *
 * Instantiates the active storage provider (local FS or S3-compatible) from AppConfig,
 * then exposes provider-agnostic operations that combine provider I/O with
 * FileObject DB persistence and audit logging.
 */

import { createHash, randomUUID  } from 'crypto';
import { homedir } from 'os';
import { basename, join } from 'path';
import { Readable } from 'stream';

import { TRPCError } from '@trpc/server';


import {
  AppConfigRegistry,
  localStorageConfigSchema,
  s3StorageConfigSchema,
  sanitizeFileName,
  StorageObjectNotFoundError,
  type IStorageProvider,
  type S3StorageConfig,
  type StorageBucket,
  type StorageType,
  type StoredObjectMeta,
} from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { logAudit, type AuditContext } from '../lib/auditLog';
import { storageHoldReason } from '../lib/backup/restoreMarker';
import {
  UnreadableStoredConfigError,
  getConfig,
  getConfigOrDefault,
  getStoredConfigOrDefault,
} from '../lib/configManager';
import { ServiceUnavailableError } from '../lib/error';
import { streamToBuffer } from '../lib/imageUpload';


import { LocalFsProvider } from './providers/local';
import { S3Provider } from './providers/s3';

import type { Context } from '../lib/trpc';

/** Singleton instance of the active storage provider. */
let providerInstance: IStorageProvider | null = null;
// Promise-based init lock: concurrent callers await the same initialisation
let providerInitPromise: Promise<IStorageProvider> | null = null;

/**
 * The local storage root: the configured `storage.local.basePath` with a leading `~/` expanded,
 * or `~/.luke/storage` when unset. The fallback is not in `APP_CONFIG_DEFAULTS` because
 * `homedir()` is not a constant. Every reader of the setting goes through here — the temp-file
 * reaper used to read it raw, and with a `~/…` value it swept a directory that does not exist.
 */
export function resolveLocalBasePath(configured: string | null): string {
  const raw = configured || join(homedir(), '.luke', 'storage');
  return raw.startsWith('~/') ? join(homedir(), raw.slice(2)) : raw;
}

/**
 * Instantiates a LocalFsProvider configured from AppConfig values.
 *
 * @returns Initialized LocalFsProvider ready for use.
 */
export async function loadLocalProvider(prisma: PrismaClient): Promise<LocalFsProvider> {
  // `publicBaseUrl`/`enableProxy` are deliberately not read here: the provider does not use them,
  // URL building reads them from AppConfig itself in `lib/storageUrl.ts`.
  const [rawBasePathConfig, maxFileSizeMB] = await Promise.all([
    getConfig(prisma, 'storage.local.basePath'),
    getConfigOrDefault(prisma, 'storage.local.maxFileSizeMB'),
  ]);

  const basePath = resolveLocalBasePath(rawBasePathConfig);

  const config = localStorageConfigSchema.parse({ basePath, maxFileSizeMB });

  const provider = new LocalFsProvider(config);
  await provider.init();
  return provider;
}

/**
 * Instantiates an S3Provider configured from AppConfig values.
 *
 * @returns Initialized S3Provider ready for use.
 */
export async function loadS3Provider(prisma: PrismaClient): Promise<S3Provider> {
  return connectS3Provider(await readS3Config(prisma));
}

/**
 * Builds an S3Provider and runs its `init`, the first call that reaches S3: kept apart from
 * reading the settings so the connection test can tell S3's failures from the database's.
 */
export async function connectS3Provider(config: S3StorageConfig): Promise<S3Provider> {
  const provider = new S3Provider(config);
  await provider.init();
  return provider;
}

/** Reads and validates the S3 settings from AppConfig; reaches nothing outside the database. */
export async function readS3Config(prisma: PrismaClient): Promise<S3StorageConfig> {
  const [endpoint, port, useSSL, accessKey, secretKey, region, publicBaseUrl, presignedPutTtl, presignedGetTtl] =
    await Promise.all([
      getConfigOrDefault(prisma, 'storage.s3.endpoint'),
      getConfigOrDefault(prisma, 'storage.s3.port'),
      getConfigOrDefault(prisma, 'storage.s3.useSSL'),
      getConfig(prisma, 'storage.s3.accessKey'),
      getConfig(prisma, 'storage.s3.secretKey'),
      getConfigOrDefault(prisma, 'storage.s3.region'),
      getConfig(prisma, 'storage.s3.publicBaseUrl'),
      getConfigOrDefault(prisma, 'storage.s3.presignedPutTtl'),
      getConfigOrDefault(prisma, 'storage.s3.presignedGetTtl'),
    ]);

  // No credential fallback. There used to be one — `accessKey || 's3admin'`, `secretKey ||
  // 's3adminpwd'` — applied unconditionally, production images included. `prisma/seed.ts` writes
  // both rows, so it was dead code everywhere except the one state that most deserves an error:
  // S3 selected and its credentials missing, where it silently connected with a guessable
  // credential instead of saying so. `getSmtpConfig` refuses an incomplete SMTP config for the
  // same reason; there is no argument for the two credential-bearing integrations to differ.
  if (!accessKey || !secretKey) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Credenziali S3 non configurate: inserisci access key e secret key e salva.',
    });
  }

  return s3StorageConfigSchema.parse({
    endpoint,
    port,
    useSSL,
    accessKey,
    secretKey,
    region,
    publicBaseUrl: publicBaseUrl || undefined,
    presignedPutTtl,
    presignedGetTtl,
  });
}

/**
 * Reads `storage.type`, refusing a stored value outside the registry instead of
 * falling back to the `local` default. 2.1.6 installs store `minio`: the fallback
 * put every upload and derivative on the API's own disk while the real store's
 * files looked missing (rc.1). No row still means the default.
 *
 * @throws {Error} When a stored value is not one of the registry's storage types.
 */
async function readStorageType(prisma: PrismaClient): Promise<StorageType> {
  try {
    return await getStoredConfigOrDefault(prisma, 'storage.type');
  } catch (error) {
    if (!(error instanceof UnreadableStoredConfigError)) throw error;
    throw new Error(
      `Invalid AppConfig 'storage.type': the stored value does not decrypt or is not one of ${AppConfigRegistry['storage.type'].options.join(', ')}. ` +
        'Set the storage type in Impostazioni → Storage.',
      { cause: error },
    );
  }
}

/**
 * Returns the singleton storage provider, initializing it on first call.
 *
 * Concurrent callers during initialization await the same promise to avoid
 * creating multiple provider instances.
 *
 * @returns The active IStorageProvider (local FS or S3-compatible).
 * @throws {Error} When `storage.type` holds a value outside the registry.
 * @throws {ServiceUnavailableError} While storage is held after an interrupted restore.
 */
export async function getStorageProvider(
  prisma: PrismaClient
): Promise<IStorageProvider> {
  // After an interrupted restore the database may hold the backup's storage settings (#311): no
  // provider, cached or new, until a restart deals with it.
  if (storageHoldReason()) throw new ServiceUnavailableError('maintenance', { message: 'Storage held after an interrupted restore' });
  if (providerInstance) {
    return providerInstance;
  }

  if (!providerInitPromise) {
    providerInitPromise = (async () => {
      const storageType = await readStorageType(prisma);

      let provider: IStorageProvider;
      if (storageType === 's3') {
        provider = await loadS3Provider(prisma);
      } else {
        provider = await loadLocalProvider(prisma);
      }

      providerInstance = provider;
      return provider;
    })().catch(err => {
      // A transient error (malformed JSON, volume not mounted at boot)
      // must not break storage for the rest of the process's lifecycle:
      // without a reset, every subsequent call would reuse this same
      // already-rejected promise even after the cause has been fixed.
      providerInitPromise = null;
      throw err;
    });
  }

  return providerInitPromise;
}

/**
 * Resets the singleton provider, forcing re-initialization on the next call.
 * Intended for testing and config-reload scenarios.
 */
export function resetStorageProvider(): void {
  providerInstance = null;
  providerInitPromise = null;
}

/** Minimal shape `putObject`/`putDerivativeObject`'s Prisma `create()` results satisfy — enough to build a `StoredObjectMeta`. */
type FileObjectRow = {
  id: string;
  bucket: string;
  key: string;
  originalName: string;
  size: number;
  contentType: string;
  checksumSha256: string;
  createdBy: string;
  createdAt: Date;
  parentId: string | null;
  variant: string | null;
  width: number | null;
  height: number | null;
};

/** Shared by every function that turns a `FileObject` row into the public `StoredObjectMeta` shape — one place to keep in sync when either type gains a field. */
function toStoredObjectMeta(row: FileObjectRow): StoredObjectMeta {
  return {
    id: row.id,
    bucket: row.bucket as StorageBucket,
    key: row.key,
    originalName: row.originalName,
    size: row.size,
    contentType: row.contentType,
    checksumSha256: row.checksumSha256,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    parentId: row.parentId,
    variant: row.variant,
    width: row.width,
    height: row.height,
  };
}

/**
 * Uploads a file to the active storage provider and persists its metadata to the DB.
 *
 * Sanitizes the filename before upload and computes a SHA-256 checksum.
 * Creates a FileObject record (unconfirmed when `pending: true`) and writes an audit log entry.
 *
 * @returns Metadata of the stored object, including its generated key and checksum.
 */
export async function putObject(
  ctx: Context,
  params: {
    bucket: StorageBucket;
    originalName: string;
    contentType?: string;
    size: number;
    stream: NodeJS.ReadableStream;
    /** If true, confirmedAt = null (file is pending confirmation before linking to an entity) */
    pending?: boolean;
    /** Explicit key to use instead of provider-generated (e.g. a derivative's deterministic key from `buildVariantKey`). */
    key?: string;
    /** Asset pipeline fields — set only when this row is part of the master/derivative tree (see `asset.service.ts`). */
    parentId?: string;
    variant?: string;
    pipelineVersion?: number;
    width?: number;
    height?: number;
  }
): Promise<StoredObjectMeta> {
  const provider = await getStorageProvider(ctx.prisma);

  // Sanitize file name
  const sanitizedName = sanitizeFileName(params.originalName);

  // Upload via the provider
  const { key, checksumSha256, size } = await provider.put({
    bucket: params.bucket,
    originalName: sanitizedName,
    contentType: params.contentType || 'application/octet-stream',
    size: params.size,
    stream: params.stream,
    key: params.key,
  });

  // Save metadata to DB
  const fileObject = await ctx.prisma.fileObject.create({
    data: {
      id: randomUUID(),
      bucket: params.bucket,
      key,
      originalName: sanitizedName,
      size,
      contentType: params.contentType || 'application/octet-stream',
      checksumSha256,
      createdBy: ctx.session?.user.id || 'system',
      confirmedAt: params.pending ? null : new Date(),
      parentId: params.parentId,
      variant: params.variant,
      pipelineVersion: params.pipelineVersion,
      width: params.width,
      height: params.height,
    },
  });

  // Log audit
  await logAudit(ctx, {
    action: 'FILE_UPLOADED',
    targetType: 'FileObject',
    targetId: fileObject.id,
    result: 'SUCCESS',
    metadata: {
      bucket: params.bucket,
      key,
      size,
      originalName: sanitizedName,
    },
  });

  return toStoredObjectMeta(fileObject);
}

/**
 * Writes one derivative (thumb/card/export) of a master `FileObject` — used by the
 * asset pipeline (`asset.service.ts`, both the sync-in-request variant and the
 * background derivative worker). Takes `prisma` directly rather than a full
 * `Context`: the background worker has no HTTP request to build one from. No
 * per-call audit entry — the master's own upload audit entry already covers this
 * upload; a derivative isn't an independent user action.
 *
 * `masterConfirmedAt` is mirrored onto the derivative rather than always confirming
 * it immediately: if the master is still a *pending* upload (not yet linked to an
 * entity), its derivative must stay pending too, so `confirmPendingFile` confirms
 * both together — otherwise a pending upload that's later abandoned would leave a
 * confirmed derivative behind for the reaper to never touch (it only reaps
 * masters, see `setupTempFileCleanup` in `server.ts`).
 */
export async function putDerivativeObject(
  prisma: PrismaClient,
  params: {
    bucket: StorageBucket;
    /** Deterministic key from `buildVariantKey` — never provider-generated. */
    key: string;
    parentId: string;
    variant: string;
    pipelineVersion: number;
    contentType: string;
    buffer: Buffer;
    width: number | null;
    height: number | null;
    createdBy: string;
    masterConfirmedAt: Date | null;
  }
): Promise<StoredObjectMeta> {
  const provider = await getStorageProvider(prisma);

  const { key, checksumSha256, size } = await provider.put({
    bucket: params.bucket,
    originalName: params.variant,
    contentType: params.contentType,
    size: params.buffer.byteLength,
    stream: Readable.from(params.buffer),
    key: params.key,
  });

  const fileObject = await prisma.fileObject.create({
    data: {
      id: randomUUID(),
      bucket: params.bucket,
      key,
      originalName: params.variant,
      size,
      contentType: params.contentType,
      checksumSha256,
      createdBy: params.createdBy,
      confirmedAt: params.masterConfirmedAt,
      parentId: params.parentId,
      variant: params.variant,
      pipelineVersion: params.pipelineVersion,
      width: params.width,
      height: params.height,
    },
  });

  return toStoredObjectMeta(fileObject);
}

/**
 * Deletes a file from storage and the DB by bucket and key, without requiring its FileObject ID.
 *
 * Used to clean up old file versions (e.g. brand logo, row picture) when only the key
 * extracted from a saved URL is available. Its derivatives' objects go first, the master's last,
 * then the `FileObject` row (its derivative rows cascade) with a `FILE_DELETED` audit entry, written
 * only when a row exists. A provider delete of a missing object succeeds; any other failure throws
 * before the row is deleted, so the file stays recorded and a later delete or the storage sweep
 * finds it again. Callers that must not fail catch and log it.
 *
 * @param ctx - What it uses: a tRPC `Context` is one, and so is an operational script's
 *   `{ prisma, logger }` (`sweep-stored-files`), whose audit rows carry no actor.
 */
export async function deleteObjectByKey(
  ctx: AuditContext & { prisma: PrismaClient },
  params: { bucket: StorageBucket; key: string }
): Promise<void> {
  const provider = await getStorageProvider(ctx.prisma);

  // Looked up before the physical delete so its derivatives can be found while the master row
  // still exists — the FK's onDelete:Cascade would otherwise remove derivative *rows* the moment
  // the master row disappears below, without ever touching their physical objects.
  const fileObject = await ctx.prisma.fileObject.findFirst({
    where: { bucket: params.bucket, key: params.key },
  });

  if (fileObject) {
    const derivatives = await ctx.prisma.fileObject.findMany({
      where: { parentId: fileObject.id },
      select: { bucket: true, key: true },
    });
    for (const derivative of derivatives) {
      // A FileObject's bucket is written only through IStorageProvider, which takes a StorageBucket.
      await provider.delete({ bucket: derivative.bucket as StorageBucket, key: derivative.key });
    }
  }

  await provider.delete({ bucket: params.bucket, key: params.key });

  if (fileObject) {
    await ctx.prisma.fileObject.delete({ where: { id: fileObject.id } });

    await logAudit(ctx, {
      action: 'FILE_DELETED',
      targetType: 'FileObject',
      targetId: fileObject.id,
      result: 'SUCCESS',
      metadata: {
        bucket: params.bucket,
        key: params.key,
        originalName: fileObject.originalName,
      },
    });
  }
}

/**
 * Reads a whole object from storage into a Buffer.
 *
 * @throws {StorageObjectNotFoundError} If no object has that key; another error for any other failure.
 */
export async function readObjectBuffer(prisma: PrismaClient, bucket: StorageBucket, key: string): Promise<Buffer> {
  const provider = await getStorageProvider(prisma);
  return streamToBuffer((await provider.get({ bucket, key })).stream);
}

/**
 * Reads a file from storage as a Buffer, identified by bucket and key.
 *
 * Used internally for PDF/XLSX exports where no session context is available.
 * Returns `null` and logs a warning only when no object has that key: any other failure
 * (no provider, a backend outage) throws, so callers never mistake it for a missing file.
 */
export async function readFileBuffer(
  prisma: PrismaClient,
  bucket: StorageBucket,
  key: string,
  logger?: { warn: (obj: object, msg: string) => void },
): Promise<Buffer | null> {
  try {
    return await readObjectBuffer(prisma, bucket, key);
  } catch (err) {
    if (!(err instanceof StorageObjectNotFoundError)) throw err;
    logger?.warn({ err, bucket, key }, 'readFileBuffer: file not found');
    return null;
  }
}

/**
 * Copies a photo from `collection-row-pictures` into the immutable
 * `collection-row-pictures-revisions` bucket for the ISO 9001 quality register.
 *
 * Deduplicates via SHA-256 against its own earlier copies only (`createdBy: 'system'`,
 * confirmed): if one matches, returns its key without re-uploading (CAS semantics via DB
 * lookup). Rows from any other writer are ignored, since their checksum may be client-declared.
 *
 * If the enclosing revision transaction rolls back after this call, the copied file
 * becomes an orphan in storage. This is acceptable because the content is identical
 * (same SHA-256) and produces no logical duplicates.
 *
 * @returns The storage key of the immutable copy.
 * @throws {StorageObjectNotFoundError} If the source object is gone; another error if it cannot be
 *   read or the copy cannot be written.
 */
export async function copyToImmutableBucket(prisma: PrismaClient, sourceKey: string): Promise<string> {
  // Read source file — the master (or its already-normalized bytes if it went
  // through the asset pipeline), never a derivative: this is the ISO 9001 quality
  // register, which preserves full quality, not a downsized preview.
  const [buffer, sourceFileObject] = await Promise.all([
    readObjectBuffer(prisma, 'collection-row-pictures', sourceKey),
    prisma.fileObject.findFirst({
      where: { bucket: 'collection-row-pictures', key: sourceKey },
      select: { contentType: true },
    }),
  ]);
  // Real content-type from the source's own FileObject row — never assumed. A
  // hardcoded 'image/jpeg' here previously mislabeled every PNG/WebP row picture
  // copied into the immutable register.
  const contentType = sourceFileObject?.contentType ?? 'application/octet-stream';

  // Compute sha256 for dedup
  const sha256 = createHash('sha256').update(buffer).digest('hex');

  // Dedup against this function's own copies only (`createdBy: 'system'`, confirmed): any other
  // row in the bucket may carry a checksum a client declared, and reusing it would put someone
  // else's bytes in the register.
  const existing = await prisma.fileObject.findFirst({
    where: {
      bucket: 'collection-row-pictures-revisions',
      checksumSha256: sha256,
      createdBy: 'system',
      confirmedAt: { not: null },
    },
    select: { key: true },
  });
  if (existing) {
    return existing.key;
  }

  // Not found — upload to immutable bucket
  const originalName = sanitizeFileName(basename(sourceKey)) || 'picture.jpg';
  const provider = await getStorageProvider(prisma);
  const stream = Readable.from(buffer);
  const { key } = await provider.put({
    bucket: 'collection-row-pictures-revisions',
    originalName,
    contentType,
    size: buffer.byteLength,
    stream,
  });

  // Persist FileObject record
  await prisma.fileObject.create({
    data: {
      id: randomUUID(),
      bucket: 'collection-row-pictures-revisions',
      key,
      originalName,
      size: buffer.byteLength,
      contentType,
      checksumSha256: sha256,
      createdBy: 'system',
      confirmedAt: new Date(),
    },
  });

  return key;
}
