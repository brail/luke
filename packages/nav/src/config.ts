import { APP_CONFIG_DEFAULTS, AppConfigRegistry, type AppConfigValue } from '@luke/core';
import type { PrismaClient } from '@luke/db';

/**
 * Connection parameters for the NAV SQL Server database.
 */
export interface NavDbConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  company: string;
  /**
   * Sets ApplicationIntent=ReadOnly on the mssql connection.
   * Useful with a SQL Server Availability Group (reads from the secondary replica).
   */
  readOnly: boolean;
}

/**
 * Signature compatible with `getConfig()` from `apps/api/src/lib/configManager.ts`.
 * Injected from the outside so this package does not depend on `apps/api`.
 */
export type GetConfigFn = (prisma: PrismaClient, key: string) => Promise<string | null>;

/**
 * Checks the NAV company name for safe use in SQL Server table identifiers, which cannot be
 * parameterized: the allowlist is the one defence, and it admits no `]` that could close the
 * bracketed identifier, so the name is returned unchanged.
 *
 * @throws {Error} When the company name contains characters outside `[A-Za-z0-9 _\-.]`.
 */
export function sanitizeCompany(company: string): string {
  if (!/^[A-Za-z0-9 _\-.]+$/.test(company)) {
    throw new Error(
      `Invalid NAV company name: "${company}". Only letters, digits, spaces and the characters _ - . are allowed.`,
    );
  }
  return company;
}

/** The NAV keys read through their registry schema, whose stored value can be refused. */
export type NavValidatedKey = 'integrations.nav.port' | 'integrations.nav.readOnly';

/**
 * A required `integrations.nav.*` key is missing, or a stored value fails its schema (`invalidKey`):
 * what an admin can fix by saving the settings.
 */
export class NavConfigIncompleteError extends Error {
  constructor(readonly invalidKey?: NavValidatedKey) {
    super(
      invalidKey
        ? `Invalid NAV configuration: the stored ${invalidKey} fails its schema.`
        : 'Incomplete NAV configuration: check the integrations.nav.* keys in AppConfig.',
    );
    this.name = 'NavConfigIncompleteError';
  }
}

/** A stored value through its registry schema, over its declared default; refused, never replaced. */
function readValidated<K extends NavValidatedKey>(key: K, stored: string | null): AppConfigValue<K> {
  const parsed = AppConfigRegistry[key].safeParse(stored ?? APP_CONFIG_DEFAULTS[key]);
  if (!parsed.success) throw new NavConfigIncompleteError(key);
  // safeParse on a key union widens `data` to every member's output; the schema is the one for `key`.
  return parsed.data as AppConfigValue<K>;
}

/**
 * Reads all NAV connection parameters from AppConfig via the injected `getConfig` function, which
 * decrypts whatever is stored encrypted. An unset `port` or `readOnly` reads its declared default.
 *
 * @throws {NavConfigIncompleteError} When any required key (`host`, `database`, `user`, `password`,
 *   `company`) is missing, or the stored `port` or `readOnly` fails its schema (refused, never replaced).
 */
export async function getNavDbConfig(
  prisma: PrismaClient,
  getConfig: GetConfigFn,
): Promise<NavDbConfig> {
  const [host, port, database, user, password, company, readOnly] =
    await Promise.all([
      getConfig(prisma, 'integrations.nav.host'),
      getConfig(prisma, 'integrations.nav.port'),
      getConfig(prisma, 'integrations.nav.database'),
      getConfig(prisma, 'integrations.nav.user'),
      getConfig(prisma, 'integrations.nav.password'),
      getConfig(prisma, 'integrations.nav.company'),
      getConfig(prisma, 'integrations.nav.readOnly'),
    ]);

  if (!host || !database || !user || !password || !company) {
    throw new NavConfigIncompleteError();
  }
  return {
    host,
    port: readValidated('integrations.nav.port', port),
    database,
    user,
    password,
    company,
    readOnly: readValidated('integrations.nav.readOnly', readOnly),
  };
}
