/**
 * Prisma client construction for one-shot CLI scripts.
 *
 * A named re-export rather than its own construction: `createPrismaClient` in
 * `@luke/db` already is the single constructor, adapter and all, and it already
 * refuses to build without a connection string. This module stays because the
 * scripts read better naming what kind of client they open, and because the
 * default it documents — `DATABASE_URL`, the script's own environment — is a
 * decision about scripts rather than about the database package.
 */

import { createPrismaClient, type PrismaClient } from '@luke/db';

import { initInstance } from '../../src/lib/instanceRole.js';

/**
 * Creates a Prisma client for a CLI script, after setting the process's instance role and outbound
 * policy from `LUKE_INSTANCE_ROLE` / `LUKE_OUTBOUND_ALLOW` (#309), as the server does at boot: every
 * script opens its client here first, so none reaches an outbound adapter (storage, Google, mail)
 * outside the instance's allowance.
 *
 * @param connectionString - Database URL. Default: `DATABASE_URL`.
 * @throws If the URL is not defined — better an explicit error here than a
 *   connection to an unintended database.
 */
export function createScriptPrismaClient(
  connectionString = process.env.DATABASE_URL
): PrismaClient {
  initInstance({ role: process.env.LUKE_INSTANCE_ROLE, outboundAllow: process.env.LUKE_OUTBOUND_ALLOW });
  return createPrismaClient({ connectionString });
}
