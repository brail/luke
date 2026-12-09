/**
 * Storage sweep (#306): the files in the application's image buckets that no record names any more —
 * left by deletes made before the stored-file clean-up existed, or by a clean-up that failed — and,
 * on request, their deletion. Run by `scripts/sweep-stored-files.ts`; report first.
 *
 * Swept: `IMAGE_BUCKETS`, where the application writes masters and derivatives and deletes them.
 * Not swept: the revisions bucket (immutable, its retention is the bucket policy's), `uploads`,
 * `exports` and `assets` (no record names a key in them) and `backups` (its own retention).
 */

import { IMAGE_BUCKETS, masterKeyStem, variantKeyMasterStem, type IStorageProvider, type StorageBucket } from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { logAudit } from '../lib/auditLog';
import { deleteObjectByKey, getStorageProvider } from '../storage';

import type { FastifyBaseLogger } from 'fastify';

type SweepLogger = Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;

/**
 * Every column that names a stored file, with the bucket the file is in. A new one goes here, or in
 * the exclusions of `test/storedFileReferences.spec.ts` with its reason: that test fails until it is
 * classified. A revision's `pictureKey` names its copy in the revisions bucket, or a live row picture
 * for an automatic revision made before 2026-09-26 (`repairAutoRevisionPhotos`).
 */
export const STORED_FILE_REFERENCES = [
  {
    model: 'Brand', field: 'logoKey', bucket: 'brand-logos',
    read: (prisma: PrismaClient) =>
      prisma.brand.findMany({ where: { logoKey: { not: null } }, select: { logoKey: true } }).then(r => r.map(x => x.logoKey)),
  },
  {
    model: 'CompanyProfile', field: 'logoKey', bucket: 'company-assets',
    read: (prisma: PrismaClient) =>
      prisma.companyProfile.findMany({ where: { logoKey: { not: null } }, select: { logoKey: true } }).then(r => r.map(x => x.logoKey)),
  },
  {
    model: 'CollectionLayoutRow', field: 'pictureKey', bucket: 'collection-row-pictures',
    read: (prisma: PrismaClient) =>
      prisma.collectionLayoutRow.findMany({ where: { pictureKey: { not: null } }, select: { pictureKey: true } }).then(r => r.map(x => x.pictureKey)),
  },
  {
    model: 'CollectionLayoutRowRevision', field: 'pictureKey', bucket: 'collection-row-pictures',
    read: (prisma: PrismaClient) =>
      prisma.collectionLayoutRowRevision.findMany({ where: { pictureKey: { not: null } }, select: { pictureKey: true }, distinct: ['pictureKey'] })
        .then(r => r.map(x => x.pictureKey)),
  },
  {
    model: 'MerchandisingImage', field: 'key', bucket: 'merchandising-specsheet-images',
    read: (prisma: PrismaClient) =>
      prisma.merchandisingImage.findMany({ where: { key: { not: null } }, select: { key: true } }).then(r => r.map(x => x.key)),
  },
] as const satisfies readonly { model: string; field: string; bucket: StorageBucket; read: (prisma: PrismaClient) => Promise<(string | null)[]> }[];

export const STORAGE_SWEEP_AUDIT_ACTION = 'STORAGE_ORPHAN_SWEEP';

/** A file the sweep found no record naming: its object (`size` set), its `FileObject` row, or both. */
type OrphanFile = { key: string; size: number | null; record: boolean };

export type BucketSweep = { bucket: StorageBucket; listed: number; orphans: OrphanFile[]; deleted: number; failed: number };

async function listAll(provider: IStorageProvider, bucket: StorageBucket) {
  const objects = new Map<string, { size: number; modifiedAt: Date }>();
  let cursor: string | undefined;
  do {
    const page = await provider.list({ bucket, cursor, limit: 1000 });
    for (const item of page.items) objects.set(item.key, { size: item.size, modifiedAt: item.modifiedAt });
    cursor = page.nextCursor;
  } while (cursor);
  return objects;
}

async function sweepBucket(
  prisma: PrismaClient,
  provider: IStorageProvider,
  logger: SweepLogger,
  bucket: StorageBucket,
  opts: { apply: boolean; cutoff: Date }
): Promise<BucketSweep> {
  // Listed first, references read after: a reference added during the listing is seen.
  const objects = await listAll(provider, bucket);
  const named = (await Promise.all(STORED_FILE_REFERENCES.filter(r => r.bucket === bucket).map(r => r.read(prisma))))
    .flat()
    .filter((key): key is string => key !== null);
  const records = await prisma.fileObject.findMany({
    where: { bucket },
    select: { key: true, parentId: true, confirmedAt: true, createdAt: true },
  });

  // Kept: a named key, a pending upload (the hourly reaper's), and every derivative stored under either.
  const keptMasters = new Set([...named, ...records.filter(r => r.confirmedAt === null).map(r => r.key)]);
  const keptStems = new Set([...keptMasters].map(masterKeyStem));
  const recordByKey = new Map(records.map(r => [r.key, r]));

  const orphans: OrphanFile[] = [];
  for (const key of new Set([...objects.keys(), ...recordByKey.keys()])) {
    const object = objects.get(key);
    const record = recordByKey.get(key);
    const masterStem = variantKeyMasterStem(key);
    if (keptMasters.has(key) || (masterStem !== null && keptStems.has(masterStem))) continue;
    // A derivative row goes with its master: deleting the master deletes it.
    if (record?.parentId) continue;
    const newest = Math.max(object?.modifiedAt.getTime() ?? 0, record?.createdAt.getTime() ?? 0);
    if (newest >= opts.cutoff.getTime()) continue;
    orphans.push({ key, size: object?.size ?? null, record: record !== undefined });
  }
  orphans.sort((a, b) => a.key.localeCompare(b.key));

  let deleted = 0;
  let failed = 0;
  if (opts.apply) {
    for (const orphan of orphans) {
      try {
        // A failed object delete throws before the row goes: the next run finds the file again.
        await deleteObjectByKey({ prisma, logger }, { bucket, key: orphan.key });
        deleted++;
      } catch (err) {
        failed++;
        logger.warn({ err, bucket, key: orphan.key }, 'Storage sweep: file not deleted');
      }
    }
  }
  return { bucket, listed: objects.size, orphans, deleted, failed };
}

/**
 * Finds, in every image bucket, the files no record names that are older than `graceHours`, and with
 * `apply` deletes each with its derivatives and `FileObject` row (one `FILE_DELETED` audit row per
 * recorded file), then writes one run row. Without `apply` it writes nothing. A failed delete is
 * counted, never stops the run.
 */
export async function sweepStorage(
  prisma: PrismaClient,
  logger: SweepLogger,
  opts: { apply: boolean; graceHours: number; runId: string; now?: Date }
): Promise<BucketSweep[]> {
  const provider = await getStorageProvider(prisma);
  const cutoff = new Date((opts.now ?? new Date()).getTime() - opts.graceHours * 3_600_000);
  const buckets: BucketSweep[] = [];
  for (const bucket of IMAGE_BUCKETS) buckets.push(await sweepBucket(prisma, provider, logger, bucket, { apply: opts.apply, cutoff }));

  if (opts.apply) {
    const failed = buckets.reduce((n, b) => n + b.failed, 0);
    await logAudit({ prisma, logger }, {
      action: STORAGE_SWEEP_AUDIT_ACTION,
      targetType: 'Storage',
      result: failed > 0 ? 'FAILURE' : 'SUCCESS',
      metadata: {
        runId: opts.runId,
        deletedCounts: Object.fromEntries(buckets.map(b => [b.bucket, b.deleted])),
      },
    });
  }
  return buckets;
}
