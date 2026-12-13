/**
 * Fastify plugin for the generic storage asset proxy.
 *
 * Endpoint:
 *  - GET  /uploads/:bucket/*  — Internal asset proxy; streams from the active provider (local FS
 *                               or S3-compatible). No session check here: the Next.js
 *                               `/api/uploads/[...path]` route authenticates upstream, and this
 *                               route relies on the API being unreachable from outside.
 *
 * Out of the global rate limiter (`config: { rateLimit: false }`): every picture on a page
 * is one request, and a photo-heavy collection layout spent the whole budget on one uncached load,
 * leaving every other request from that browser to a 429. Safe because the only caller is the
 * authenticated web route and responses carry an immutable one-year browser cache (`private`: no
 * shared cache may keep a file served behind a session). Residual: a signed-in user can pull
 * objects with no ceiling, each buffered here and in the web route (at most `maxFileSizeMB`);
 * keys are server-generated, so nothing can be enumerated.
 *
 * Uploads go through the per-asset-kind `/upload/*` routes in `src/routes/` (the presigned
 * `storage.requestUpload`/`confirmUpload` pair remains, with no web caller).
 */


import type { StorageBucket } from '@luke/core';
import { APP_STORAGE_BUCKETS } from '@luke/core';
import { type PrismaClient } from '@luke/db';

import { ServiceUnavailableError } from '../lib/error';
import { getStorageProvider } from '../storage';

import type { FastifyInstance } from 'fastify';

/**
 * Registers the storage asset proxy route on the Fastify instance.
 */
export async function storagePlugin(
  fastify: FastifyInstance,
  options: { prisma: PrismaClient }
) {
  const { prisma } = options;

  /**
   * GET /uploads/:bucket/*
   * Authenticated proxy for storage assets — works with both the local provider and S3-compatible storage.
   * Authentication happens in the Next.js route handler; this route is internal-only.
   * Replaces the old fastify-static: works for any provider (local/S3).
   */
  fastify.get<{
    Params: { bucket: string; '*': string };
  }>('/uploads/:bucket/*', { config: { rateLimit: false } }, async (request, reply) => {
    const { bucket, '*': key } = request.params;

    if (!bucket || !key) {
      reply.code(400).send({ error: 'Bad Request' });
      return;
    }

    // Allowlist, not denylist: only public application buckets pass through this generic
    // proxy (there is no per-bucket RBAC below). Internal/sensitive buckets like "backups"
    // stay excluded by default — a future private bucket doesn't require remembering to add a
    // carve-out here. "backups" is served exclusively through the passphrase-protected backup
    // export route (`routes/backupExportDownload.ts`).
    if (!(APP_STORAGE_BUCKETS as readonly string[]).includes(bucket)) {
      reply.code(403).send({ error: 'Forbidden' });
      return;
    }

    // Block path traversal: reject empty, '.' and '..' segments. Character filtering happens in
    // the Next.js proxy and in the local provider (`isPathSafe`).
    const segments = key.split('/');
    if (segments.some(s => s === '..' || s === '.' || s === '')) {
      reply.code(400).send({ error: 'Bad Request' });
      return;
    }

    try {
      const provider = await getStorageProvider(prisma);
      const { stream, contentType } = await provider.get({
        bucket: bucket as StorageBucket,
        key,
      });

      // Buffer the stream to avoid ERR_STREAM_WRITE_AFTER_END when AWS SDK
      // SdkStream errors mid-pipe after headers are already sent.
      const chunks: Buffer[] = [];
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as unknown as ArrayBuffer));
      }
      const buffer = Buffer.concat(chunks);

      reply.header('Content-Type', contentType || 'application/octet-stream');
      reply.header('Content-Length', buffer.length);
      reply.header('Cache-Control', 'private, max-age=31536000, immutable');
      reply.send(buffer);
    } catch (err) {
      // Storage held after an interrupted restore (#311): unavailable, not missing.
      if (err instanceof ServiceUnavailableError) {
        reply.code(503).send({ error: 'Service Unavailable' });
        return;
      }
      fastify.log.warn({ err, bucket, key }, 'Storage GET failed');
      reply.code(404).send({ error: 'Not Found' });
    }
  });
}
