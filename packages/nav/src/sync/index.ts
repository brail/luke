import type { NavMasterDataEntity } from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { getPool } from '../client.js';
import { getNavDbConfig, type GetConfigFn } from '../config.js';

import { syncBrands } from './brands.js';
import { syncSeasons } from './seasons.js';
import { syncVendors, type SyncResult } from './vendors.js';

import type { Logger } from 'pino';


/**
 * Summary returned by `runNavSync` after one entity's sync run.
 */
export interface NavSyncReport {
  startedAt: Date;
  completedAt: Date;
  result: SyncResult;
}

/** The master-data entities and their sync, run one at a time by the scheduler and the manual trigger. */
const SYNCS = { vendor: syncVendors, brand: syncBrands, season: syncSeasons } satisfies Record<NavMasterDataEntity, unknown>;

/**
 * Runs the NAV sync of one master-data entity.
 *
 * Accepts a `PrismaClient` and the `getConfig` function from `configManager`
 * via dependency injection so this package does not depend on `apps/api`.
 *
 * A row that fails is counted in the result's `errors` and logged; an entity that fails as a whole
 * (NAV unreachable, a failed query) throws, so the caller reports a failure, never an empty success.
 *
 * @param prisma - Prisma client used to read AppConfig and write local tables
 * @param getConfig - Config accessor injected from `apps/api/src/lib/configManager`
 * @param logger - The caller's logger (the API passes `navLogger`, a child of its root logger)
 * @param entity - The entity to sync
 * @returns Report with the entity's counts and timing
 * @throws Whatever the configuration read, the connection or the NAV query throws
 */
export async function runNavSync(
  prisma: PrismaClient,
  getConfig: GetConfigFn,
  logger: Logger,
  entity: NavMasterDataEntity,
): Promise<NavSyncReport> {
  const startedAt = new Date();
  logger.info({ entity }, 'NAV sync: starting');

  const config = await getNavDbConfig(prisma, getConfig);
  const pool = await getPool(config);
  const result = await SYNCS[entity](pool, prisma, config, logger);

  const completedAt = new Date();
  logger.info(
    { entity, upserted: result.upserted, errors: result.errors, skipped: result.skipped, durationMs: completedAt.getTime() - startedAt.getTime() },
    'NAV sync: completed',
  );

  return { startedAt, completedAt, result };
}
