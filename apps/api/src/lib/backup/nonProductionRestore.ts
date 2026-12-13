/**
 * A restore on a non-production instance (`LUKE_INSTANCE_ROLE=non-production`, the RC) never writes
 * production's outbound settings into its database (#200).
 *
 * Before anything live is touched, the staged dump is restored into a disposable staging database
 * of the same server, neutralized there, and dumped again; only that dump reaches the live
 * `pg_restore`. In the staging copy:
 * - the outbound families (`OUTBOUND_CONFIG_PREFIXES`: mail, NAV, Google, GitHub, LDAP) are removed;
 * - the instance's own storage, base URL, legacy NextAuth secret and Google owner tag replace the
 *   backup's (so the RC never writes to Google as production), rows copied
 *   as stored (same master key, so the ciphertext stays readable); a key this instance lacks stays absent;
 * - production's Google calendar and event ids are removed;
 * - `ldap-only` becomes `local-only` (LDAP is gone; owner decision 2026-11-30); other strategies stay;
 * - maintenance is written ACTIVE, the state the restore puts the instance in.
 *
 * What this guarantees is that no outbound row of production reaches the live database. It does not
 * keep maintenance ACTIVE through a crash in the middle of the live `pg_restore` (#308).
 *
 * Needs `CREATEDB` for the API's database role (as the migration bridge does) and disk for the
 * staging database and a second dump.
 */

import { join } from 'path';

import type { AppConfigKey, MaintenanceModeState } from '@luke/core';
import { createPrismaClient, type Prisma, type PrismaClient } from '@luke/db';

import { saveConfig } from '../configManager';
import { MAINTENANCE_STATE_KEY } from '../maintenanceMode';

import { dumpDatabaseToFile, type BackupLogger } from './dumpPipeline';
import { buildPostgresUrl, dropDatabase, parseDatabaseUrl, recreateDatabase, type PgConnectionParts } from './pgConnection';
import { restoreDatabaseFromFile, STORAGE_CONFIG_PREFIX, type StagedRestore } from './restorePipeline';

/** Every dot-ended prefix of a registry key (`'integrations.'`, `'integrations.nav.'`, …): a typo fails `tsc`. */
type KeyPrefix<K extends string> = K extends `${infer Head}.${infer Tail}` ? `${Head}.` | `${Head}.${KeyPrefix<Tail>}` : never;
type AppConfigKeyPrefix = KeyPrefix<AppConfigKey>;

/** Key prefixes of the settings that reach outside systems: removed from a non-production restore. */
export const OUTBOUND_CONFIG_PREFIXES = [
  'smtp.', 'integrations.nav.', 'integrations.google.', 'integrations.github.', 'auth.ldap.',
] as const satisfies readonly AppConfigKeyPrefix[];

/** Key prefixes that stay this instance's own: its storage. */
export const INSTANCE_CONFIG_PREFIXES = [STORAGE_CONFIG_PREFIX] as const satisfies readonly AppConfigKeyPrefix[];

/**
 * Single keys that stay this instance's own. Every registry key is either in one of these lists or
 * declared restored as is, in the spec (`backupRestoreNonProduction.integration.spec.ts`): a new key
 * fails it until someone decides whether it reaches outside systems.
 */
export const INSTANCE_CONFIG_KEYS = ['app.baseUrl', 'auth.nextAuthSecret', 'integrations.google.ownerTag'] as const satisfies readonly AppConfigKey[];

/** The staging database's name: one at a time, under the restore's own `claim`. */
export const RESTORE_STAGING_DATABASE = 'luke_restore_staging';

/** What a non-production restore removed from, or replaced in, the backup: reported to the caller. */
export interface NeutralizationReport {
  readonly removedKeys: readonly string[];
  readonly copiedKeys: readonly string[];
  readonly clearedTables: readonly ('google_event_mappings' | 'google_calendar_bindings')[];
}

const configWhere = (prefixes: readonly string[], keys: readonly string[] = []): Prisma.AppConfigWhereInput => ({
  OR: [...prefixes.map(prefix => ({ key: { startsWith: prefix } })), { key: { in: [...keys] } }],
});
const INSTANCE_CONFIG_WHERE = configWhere(INSTANCE_CONFIG_PREFIXES, INSTANCE_CONFIG_KEYS);

/** Applies the policy described in the module comment to the staging copy. */
async function neutralize(
  staging: PrismaClient,
  live: PrismaClient,
  maintenance: MaintenanceModeState
): Promise<NeutralizationReport> {
  const outboundWhere = configWhere(OUTBOUND_CONFIG_PREFIXES);
  const removed = await staging.appConfig.findMany({ where: outboundWhere, select: { key: true } });
  await staging.appConfig.deleteMany({ where: outboundWhere });

  // The whole family first, so a key this instance lacks is absent rather than production's.
  const own = await live.appConfig.findMany({
    where: INSTANCE_CONFIG_WHERE,
    select: { key: true, value: true, isEncrypted: true },
  });
  await staging.appConfig.deleteMany({ where: INSTANCE_CONFIG_WHERE });
  await staging.appConfig.createMany({ data: own });

  const [mappings, bindings] = await staging.$transaction([
    staging.googleEventMapping.deleteMany(),
    staging.googleCalendarBinding.deleteMany(),
  ]);

  // Plain rows only: a strategy stored encrypted under production's key cannot be read here, and is
  // reported after the restore instead.
  await staging.appConfig.updateMany({
    where: { key: 'auth.strategy', value: 'ldap-only', isEncrypted: false },
    data: { value: 'local-only' },
  });
  await saveConfig(staging, MAINTENANCE_STATE_KEY, JSON.stringify(maintenance), false);

  return {
    removedKeys: removed.map(r => r.key).sort(),
    copiedKeys: own.map(r => r.key).sort(),
    clearedTables: [
      ...(mappings.count > 0 ? ['google_event_mappings' as const] : []),
      ...(bindings.count > 0 ? ['google_calendar_bindings' as const] : []),
    ],
  };
}

/**
 * Neutralizes a staged restore for a non-production instance: restores its dump into the staging
 * database, applies the policy there, dumps it next to the original and drops the staging database.
 * Touches nothing live; any failure throws before the live restore starts.
 *
 * @param maintenance - The state the restore activates, written into the copy.
 * @returns The staged restore pointing at the neutralized dump, and what was changed.
 */
export async function neutralizeStagedRestore(params: {
  prisma: PrismaClient;
  staged: StagedRestore;
  maintenance: MaintenanceModeState;
  logger: BackupLogger;
}): Promise<{ staged: StagedRestore; neutralized: NeutralizationReport }> {
  const { prisma, staged, maintenance, logger } = params;
  const mainDb = parseDatabaseUrl();
  const stagingDb: PgConnectionParts = { ...mainDb, database: RESTORE_STAGING_DATABASE };

  // A staging database left by a crashed run would hold a full copy of a backup: dropped first.
  await recreateDatabase(mainDb, RESTORE_STAGING_DATABASE, logger);
  let staging: PrismaClient | undefined;
  try {
    staging = createPrismaClient({ connectionString: buildPostgresUrl(stagingDb) });
    await restoreDatabaseFromFile(staged.dumpPath, { db: stagingDb, clean: false });
    const neutralized = await neutralize(staging, prisma, maintenance);
    const dumpPath = join(staged.workDir, 'neutralized.dump');
    await dumpDatabaseToFile(dumpPath, stagingDb);
    logger.info(neutralized, 'Restore: production settings removed from the staged copy');
    return { staged: { ...staged, dumpPath }, neutralized };
  } finally {
    // Its connections first; a failure to close them must not skip the drop nor hide the real error.
    await staging?.$disconnect().catch(err => logger.error({ err }, 'Restore: closing the staging database connections failed'));
    await dropDatabase(mainDb, RESTORE_STAGING_DATABASE, logger);
  }
}
