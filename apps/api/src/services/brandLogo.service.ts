import { TRPCError } from '@trpc/server';

import { logAudit } from '../lib/auditLog';
import { runInBackground } from '../lib/backgroundWork';
import { deleteStoredFilesAfterCommit } from '../storage/storedFileCleanup';

import { ingestImageAsset } from './asset.service';

import type { Context } from '../lib/trpc';

/**
 * Uploads a brand logo to the pending bucket without linking it to any brand.
 * The caller must confirm the upload via the brand save flow.
 *
 * @returns Public URL and file object ID for the pending logo.
 * @throws {TRPCError} BAD_REQUEST if the file type or magic bytes are invalid.
 */
export async function uploadTempBrandLogo(
  ctx: Context,
  params: {
    file: {
      filename: string;
      mimetype: string;
      stream: NodeJS.ReadableStream;
      size: number;
    };
  }
): Promise<{ publicUrl: string; fileObjectId: string }> {
  const result = await ingestImageAsset(ctx, {
    kind: 'brand-logo',
    file: params.file,
    pending: true,
  });

  await logAudit(ctx, {
    action: 'BRAND_PENDING_LOGO_UPLOADED',
    targetType: 'FileObject',
    targetId: result.fileObjectId,
    result: 'SUCCESS',
    metadata: { filename: result.originalName, size: params.file.size, contentType: params.file.mimetype },
  });

  return { publicUrl: result.publicUrl, fileObjectId: result.fileObjectId };
}

/**
 * Uploads a new logo for an existing brand, updates the brand record, and schedules
 * asynchronous deletion of the previous logo file.
 *
 * @returns Public URL, bucket name, and storage key of the new logo.
 * @throws {TRPCError} BAD_REQUEST if the file is invalid. NOT_FOUND if the brand does not exist.
 */
export async function uploadBrandLogo(
  ctx: Context,
  params: {
    brandId: string;
    file: {
      filename: string;
      mimetype: string;
      stream: NodeJS.ReadableStream;
      size: number;
    };
  }
): Promise<{ publicUrl: string; bucket: string; key: string }> {
  // Brand existence is checked before uploading (not after): a confirmed (non-pending)
  // upload for a brand that turns out not to exist would leave an orphaned FileObject
  // the reaper never touches — it only sweeps *pending* files (see `setupTempFileCleanup`
  // in `server.ts`).
  const brand = await ctx.prisma.brand.findUnique({ where: { id: params.brandId } });

  if (!brand) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Brand non trovato' });
  }

  const result = await ingestImageAsset(ctx, { kind: 'brand-logo', file: params.file });

  await ctx.prisma.brand.update({
    where: { id: params.brandId },
    data: { logoKey: result.key },
  });

  if (brand.logoKey) {
    const files = [{ bucket: 'brand-logos' as const, key: brand.logoKey }];
    runInBackground('stored-file-cleanup', () => deleteStoredFilesAfterCommit(ctx, files));
  }

  await logAudit(ctx, {
    action: 'BRAND_LOGO_UPLOADED',
    targetType: 'Brand',
    targetId: params.brandId,
    result: 'SUCCESS',
    metadata: {
      filename: result.originalName,
      originalFilename: params.file.filename,
      size: params.file.size,
      contentType: params.file.mimetype,
      oldLogoKey: brand.logoKey,
    },
  });

  return { publicUrl: result.publicUrl, bucket: result.bucket, key: result.key };
}
