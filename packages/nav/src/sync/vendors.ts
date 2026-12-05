import type { PrismaClient, Prisma } from '@luke/db';

import { sanitizeCompany } from '../config.js';

import { buildNavSyncFilter, buildWhereClause, createSyncRequest, navDateOrNull, processInBatches } from './utils.js';

import type { NavDbConfig } from '../config.js';
import type mssql from 'mssql';
import type { Logger } from 'pino';

/**
 * Outcome of a single entity sync run.
 */
export interface SyncResult {
  entity: string;
  upserted: number;
  /**
   * Rows replicated but not linked: a local entity already holds the code with no NAV link, so the
   * user must link it (brand and season; always 0 for vendors).
   */
  unlinked: number;
  /** Rows that failed one by one: logged and left out of `upserted`. */
  errors: number;
  skipped: boolean;
  filterMode: string;
}

/** How many Prisma upserts to execute in parallel per batch. */
const UPSERT_BATCH_SIZE = 100;

/**
 * Syncs `[COMPANY$Vendor]` from NAV into the `nav_vendors` Postgres table,
 * and creates or updates the corresponding local `Vendor` record.
 *
 * Always performs a full sync of the filtered selection, as brand and season do: the table is small,
 * and `[Last Date Modified]` cannot drive a correct differential read (#107, `docs/nav-integration.md`).
 *
 * Soft-deleted vendors are never reactivated by the sync.
 *
 * @returns `SyncResult` with the count of successfully upserted records
 */
export async function syncVendors(
  pool: mssql.ConnectionPool,
  prisma: PrismaClient,
  config: NavDbConfig,
  logger: Logger,
): Promise<SyncResult> {
  const entity = 'vendor';

  const filter = await prisma.navSyncFilter.findUnique({ where: { entity } });
  const filterResult = buildNavSyncFilter(filter, logger, entity, 'No_');

  if (filterResult.shouldSkip) {
    return { entity, upserted: 0, unlinked: 0, errors: 0, skipped: true, filterMode: filterResult.filterMode };
  }

  const { filterMode, filterPredicates, bindParams } = filterResult;
  const whereClause = buildWhereClause(filterPredicates);

  const tableName = `[${sanitizeCompany(config.company)}$Vendor]`;
  const request = createSyncRequest(pool);
  bindParams(request);

  const result = await request.query<{
    'No_': string;
    'Name': string;
    'Name 2': string | null;
    'Search Name': string | null;
    'First Name': string | null;
    'Last Name': string | null;
    'Address': string | null;
    'Address 2': string | null;
    'Post Code': string | null;
    'City': string | null;
    'County': string | null;
    'Country_Region Code': string | null;
    'Phone No_': string | null;
    'Fax No_': string | null;
    'E-Mail': string | null;
    'Home Page': string | null;
    'Contact': string | null;
    'Vendor Type': string | null;
    'Last Date Modified': Date | null;
  }>(`
    SELECT
      [No_], [Name], [Name 2], [Search Name],
      [First Name], [Last Name],
      [Address], [Address 2], [Post Code], [City], [County], [Country_Region Code],
      [Phone No_], [Fax No_], [E-Mail], [Home Page], [Contact],
      [Vendor Type], [Last Date Modified]
    FROM ${tableName}
    ${whereClause}
  `);

  const rows = result.recordset;

  if (rows.length === 0) {
    logger.info({ entity, filterMode, upserted: 0 }, 'NAV sync: no records to update');
    return { entity, upserted: 0, unlinked: 0, errors: 0, skipped: false, filterMode };
  }

  const syncedAt = new Date();

  let errors = 0;
  await processInBatches(rows, UPSERT_BATCH_SIZE, async row => {
    const navNo = row['No_'];
    const name = row['Name'] ?? '';

    try {
      const data = {
        name,
        name2: row['Name 2'] ?? null,
        searchName: row['Search Name'] ?? null,
        firstName: row['First Name'] ?? null,
        lastName: row['Last Name'] ?? null,
        address: row['Address'] ?? null,
        address2: row['Address 2'] ?? null,
        postCode: row['Post Code'] ?? null,
        city: row['City'] ?? null,
        county: row['County'] ?? null,
        countryCode: row['Country_Region Code'] ?? null,
        phoneNo: row['Phone No_'] ?? null,
        faxNo: row['Fax No_'] ?? null,
        email: row['E-Mail'] ?? null,
        homePage: row['Home Page'] ?? null,
        contact: row['Contact'] ?? null,
        vendorType: row['Vendor Type'] ?? null,
        navLastModified: navDateOrNull(row['Last Date Modified']),
        syncedAt,
      };

      const countryCode = row['Country_Region Code'] ?? null;

      // Atomic: NAV replica + local master data in a single transaction.
      await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        await tx.navVendor.upsert({
          where: { navNo },
          create: { navNo, ...data },
          update: data,
        });

        // Upsert local Vendor master: create if not exist, update name and countryCode.
        // NEVER touch isActive or enriched fields — a soft-deleted vendor
        // is not reactivated by sync.
        await tx.vendor.upsert({
          where: { navVendorId: navNo },
          create: { name, countryCode, navVendorId: navNo, isActive: true },
          update: { name, countryCode },
        });
      });
    } catch (err) {
      errors++;
      logger.error({ entity, navNo, err }, 'NAV sync: vendor upsert error');
    }
  });

  const upserted = rows.length - errors;
  logger.info({ entity, filterMode, upserted, errors }, 'NAV sync: completed');
  return { entity, upserted, unlinked: 0, errors, skipped: false, filterMode };
}
