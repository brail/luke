# @luke/nav

<!-- luke-docs:start:overview -->

One-way synchronization layer from Microsoft Dynamics NAV (SQL Server) into Luke's PostgreSQL database: the mssql connection pool, the sync of vendors, brands and seasons (full), and the `nav_pf_*` / `nav_kimo_*` analytics replicas the sales statistics read from. It never writes to NAV.

NAV table details and the decisions behind them: [`docs/nav-integration.md`](../../docs/nav-integration.md).

<!-- luke-docs:end:overview -->

## Used By

<!-- luke-docs:start:dependents -->

- `@luke/api` (`apps/api`) — the `integrations.nav.*` router (connection test, manual sync, sync filters), the `sales.*` router and its statistics services, and the three background schedulers (`navSyncScheduler`, `portafoglioSyncScheduler`, `kimoSyncScheduler`)

<!-- luke-docs:end:dependents -->

## Main Exports

<!-- luke-docs:start:exports -->

### Connection and configuration

| Symbol | Type | Description |
|--------|------|-------------|
| `getNavDbConfig(prisma, getConfig)` | function | Reads the `integrations.nav.*` keys from AppConfig — password decrypted, everything else plain — into a `NavDbConfig`; throws `NavConfigIncompleteError` when a required key is missing or a stored port or `readOnly` fails its schema |
| `NavConfigIncompleteError` | class | What `getNavDbConfig` throws on a missing key, or on an invalid stored value named by `invalidKey`; a caller that answers an admin maps it to its own message |
| `sanitizeCompany(company)` | function | Validates the NAV company name against its allowlist (no `]`) and returns it unchanged, before it is interpolated into a `[COMPANY$Table]` identifier |
| `getPool(config)` / `closePool()` | function | Per-process mssql pool singleton: reconnects when `navConnectionChanged` says so — host, port, database, user, password or `readOnly`, not a company change alone — and shares one in-flight connect between concurrent callers |
| `navConnectionChanged(prev, next)` | function | Whether a pool built from `prev` cannot serve `next` (`null` = changed): the one definition for the pool and the NAV settings save |
| `testNavConnection(config)` | function | Three-step diagnostic on a throwaway pool — SQL Server authentication, `SELECT 1`, existence of at least one `[COMPANY$…]` table — used by the NAV settings UI |
| `createSyncRequest(pool, timeoutMs?)` | function | An mssql request bounded by its own `requestTimeout` (default 60 s; the replica reads pass 300 s) instead of the pool's 300 s |

### Master-data sync

| Symbol | Type | Description |
|--------|------|-------------|
| `runNavSync(prisma, getConfig, logger, entity)` | function | Syncs one master-data entity; failed rows are counted in `errors`, an entity that fails as a whole throws |
| `syncVendors` / `syncBrands` / `syncSeasons` | function | Per-entity sync: NAV read, `nav_*` replica upsert and local master upsert inside one transaction |
| `navDateOrNull(value)` | function | A NAV date, or `null` when the field is empty — missing, or NAV's blank date `1753-01-01`; the season sync stores `Starting Date` and `Ending Date` through it |

### Analytics replicas and reporting queries

| Symbol | Type | Description |
|--------|------|-------------|
| `syncPortafoglioNow(pool, company, prisma, logger, { prune? })` | function | Refreshes the `nav_pf_*` order-portfolio replica: rowversion-incremental tables, active-season scoping on the sales documents (a season entering the scope is read from 0), the small lookups read whole, the pre-aggregated tables replaced per batch of documents; reconciles the active seasons with NAV's keys (`prune`: `report` (default) counts and rolls back, `apply` removes) and returns the counts in `pruned`; records the seasons of a run that completed every step in `completedScope`, with its end in `completedAt` in the same write |
| `PORTAFOGLIO_STATE_TABLE` | constant | The `nav_pf_sync_state` row that records the portfolio run's outcome: `completedScope` and `completedAt` (the seasons and end of the last completed run), `failedAt` (written by the API's scheduler) |
| `syncKimoNow(pool, company, prisma, logger)` | function | Refreshes the `nav_kimo_*` KIMO-FASHION replica with the same rowversion pattern and sync-state table; records `completedAt` once both tables synced (a failed write of it fails the run) |
| `KIMO_STATE_TABLE` | constant | The `nav_pf_sync_state` row that records the KIMO run's outcome: `completedAt`, its completion marker, and `failedAt` |
| `queryPortafoglioFromPg(prisma, params)` | function | The order-portfolio dataset, read from the local `nav_pf_*` replica: the complete order lines (variant, item colour and a SKU of the model all present), with the item's own attributes and the lowest SKU number's carry-over and must-buy flags |
| `queryPortafoglioSalespersonCodes(prisma, { seasonCode, trademarkCode })` | function | Salespersons that replica report can return, read with the same order-line conditions it uses (shared SQL fragments) |
| `queryKimoFromPg(prisma, params)` | function | Sales-order and basket union report, read from `nav_pf_*` and `nav_kimo_*` |
| `queryKimoSalespersonCodes(prisma, { seasonCode, trademarkCode })` | function | Salespersons that report can return, read with the same sales-order and basket conditions it uses (shared SQL fragments) |

### Types

| Symbol | Type | Description |
|--------|------|-------------|
| `NavDbConfig` / `GetConfigFn` | type | Connection parameters, and the injected config-accessor signature that keeps this package free of any dependency on `apps/api` |
| `NavValidatedKey` | type | The stored keys whose value `getNavDbConfig` validates and can refuse (`integrations.nav.port`, `integrations.nav.readOnly`), carried by `NavConfigIncompleteError.invalidKey` |
| `NavConnectionStep` | type | One diagnostic step of `testNavConnection`: name, outcome, a fixed `message` for the admin, and the driver's error as `detail`, for the caller's log only |
| `NavSyncReport` / `SyncResult` | type | Run summary (`startedAt`, `completedAt`, `result`) and the per-entity outcome (`entity`, `upserted`, `unlinked`, `errors`, `skipped`, `filterMode`); `errors` counts rows that failed and were logged, `unlinked` counts NAV brands or seasons left unlinked because a local row already holds their code |
| `PortafoglioSyncResult` / `KimoSyncResult` | type | Replica sync outcome: per-table statistics, total duration, and the error message when the run failed |
| `TableSyncStats` | type | Rows upserted and elapsed time for a single replica table |
| `PortafoglioParams` / `PortafoglioRow` | type | Query filters — season and trademark mandatory, salesperson and customer optional — and the loosely typed result row |
| `KimoParams` / `KimoRow` | type | The same filters, and the typed row of the KIMO report |

<!-- luke-docs:end:exports -->

## Key Concepts

<!-- luke-docs:start:concepts -->

- **Nothing is imported from `apps/api`.** Configuration arrives through `GetConfigFn`, and the Prisma client is passed in by the caller. `@luke/db` supplies Prisma types and `@luke/core` the error text (`toErrorMessage`); the logger is the caller's too. The direction is enforced by two checks, not by convention: `tools/scripts/check-platform-integrity.ts` holds declared dependencies to the layer policy, and `@luke/no-undeclared-workspace-import` holds imports to what is declared.
- **Dual entity, and a soft delete the sync cannot undo.** Every synced entity has a `nav_*` replica faithful to NAV plus an enriched local master (`vendors`, `brands`, `seasons`). The sync writes only the fields that come from NAV — never `isActive`, never the enriched columns — so an entity deactivated by an administrator is never reactivated by a later run.
- **Table names are composed, never parameterized.** SQL Server cannot bind an identifier, so every table is built as `[${sanitizeCompany(config.company)}$TableName]` and `sanitizeCompany` rejects anything outside `[A-Za-z0-9 _\-.]`, `]` included: the allowlist is the one defence. `CLAUDE.md` places NAV SQL in this package, yet `apps/api` still queries NAV directly in one place, through `createSyncRequest`: the live previews in `routers/integrations.nav.router.ts`. Raw PostgreSQL here takes five unsafe calls, all with bound values: `$executeRawUnsafe` in `bulkUpsert`, whose identifiers come from the caller, and `$queryRawUnsafe` in `queryPortafoglioFromPg`, `queryPortafoglioSalespersonCodes`, `queryKimoFromPg` and `queryKimoSalespersonCodes`, whose values travel through `PgParams`.
- **Master data in full, replicas on a rowversion window.** Vendor, brand and season re-read their filtered selection on every run: the tables are small, and the vendor table's `[Last Date Modified]` (a date only, blank as 1753-01-01) could not drive a correct differential read (#107). The analytics replicas page on the SQL Server `rowversion` in chunks of 3 000 rows (1 000 for the sales headers, written with their lines and extensions), inside a window from the stored position up to `MIN_ACTIVE_ROWVERSION()` read once per run, so no transaction still open can later commit a row below the new position; they persist that position in `nav_pf_sync_state` after every page, in the page's PostgreSQL transaction, so a run that stops resumes after its last committed page. The season-scoped sales tables record the seasons their position covers (`scope`) and read again from 0 when a season enters it; each sales-header page also reads its lines and extensions again by document number, and items a line references but the replica lacks are fetched by number. The window compares the column with converted parameters, never a converted column, so an index on it can be used.
- **Batched writes; failures isolated per row only in the master sync.** Master upserts run in batches of 100, each row with its `nav_*` replica row and local master row in one `prisma.$transaction` and its own try/catch: one failing row is counted in `errors` and logged, never fatal to the run; an entity that fails as a whole throws from `runNavSync`. The analytics replicas are coarser. `bulkUpsert` writes 500 rows per statement, so one bad row rolls back its page and fails that table's run; earlier pages stay committed. KIMO has one try around header and lines, so a header failure skips the lines. The portfolio sync ends the cycle when the sales header fails; after it, the dependent and lookup tables run under `Promise.allSettled`, each failure logged on its own, and any failure fails the run, its message in the result's `error`.
- **One read path for the portfolio.** The Excel export reads only the local replica, through `queryPortafoglioFromPg`, and the salesperson filter through `queryPortafoglioSalespersonCodes`, which shares its line selection; `queryKimoFromPg` reads the replicas too but returns its own `KimoRow` shape. A season is served once the last portfolio run that completed every step covered it (`completedScope` on the `nav_pf_sales_header` row, dated by `completedAt`); the KIMO report also needs a completed KIMO run (`completedAt` on the `nav_kimo_sales_header` row). `apps/api/src/lib/replicaAvailability.ts` composes these answers; before that, while the sync is failing, and for an inactive season, `apps/api/src/routers/sales.ts` refuses the export with a text that says why (#253, #319). Statistics therefore keep working — on data as fresh as the last sync cycle — while NAV is unreachable.

<!-- luke-docs:end:concepts -->

## Usage Example

<!-- luke-docs:start:example -->

```typescript
import type { PrismaClient } from '@luke/db';
import type { Logger } from 'pino';
import {
  closePool,
  getNavDbConfig,
  runNavSync,
  testNavConnection,
  type GetConfigFn,
  type NavSyncReport,
} from '@luke/nav';

/** Verifies the NAV connection, then syncs vendors only. */
export async function resyncVendors(
  prisma: PrismaClient,
  getConfig: GetConfigFn,
  logger: Logger,
): Promise<NavSyncReport> {
  const config = await getNavDbConfig(prisma, getConfig);

  const { success, steps } = await testNavConnection(config);
  if (!success) {
    throw new Error(steps.filter(s => !s.ok).map(s => `${s.name}: ${s.message}`).join('; '));
  }

  // runNavSync resolves the configuration and the singleton pool itself.
  const report = await runNavSync(prisma, getConfig, logger, 'vendor');
  await closePool();

  // report.result: { entity: 'vendor', upserted, unlinked, errors, skipped, filterMode }
  return report;
}
```

<!-- luke-docs:end:example -->
