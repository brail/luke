import { logAudit } from '../lib/auditLog';

import { ingestImageAsset } from './asset.service';

import type { Context } from '../lib/trpc';

/**
 * Stores a brand logo as a pending file, linked to no brand: `brand.create` or `brand.update` links it.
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
