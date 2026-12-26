# Microsoft Dynamics NAV integration

## Overview

Luke synchronizes data from **Microsoft Dynamics NAV** (SQL Server) into the
local PostgreSQL database. Synchronization is one-way (NAV → Luke). Vendors, brands
and seasons are read in full on every run.
Each entity runs on a schedule only once automatic sync has been enabled for it
(see Scheduler).

The code lives in the dedicated `@luke/nav` package (`packages/nav/`).

The same package also maintains the `nav_pf_*` (order portfolio) and
`nav_kimo_*` (KIMO-FASHION) analytics replicas, driven by
`portafoglioSyncScheduler.ts` and `kimoSyncScheduler.ts` in `apps/api/src/lib/`;
see [Order-portfolio and KIMO replicas](#order-portfolio-and-kimo-replicas).

---

## Architecture

```
┌────────────────────────────────────────────────────────────────────────┐
│  Microsoft Dynamics NAV (SQL Server)                                   │
│  Tables: [Company$Vendor], ...                                         │
└───────────────────────────┬────────────────────────────────────────────┘
                            │  mssql (TCP)
                            ▼
┌────────────────────────────────────────────────────────────────────────┐
│  packages/nav                                                          │
│  ┌─────────────────┐  ┌──────────────────────────────────────────────┐ │
│  │  client.ts      │  │  sync/                                       │ │
│  │  ConnectionPool │  │  vendors.ts  — full upsert                   │ │
│  │  singleton      │  │                NavVendor + Vendor            │ │
│  └─────────────────┘  │  brands.ts   — full upsert NavBrand + Brand  │ │
│                       │  seasons.ts  — full upsert NavSeason +       │ │
│                       │                Season                        │ │
│                       │  index.ts    — orchestration                 │ │
│                       │  utils.ts    — filters, batching, timeout    │ │
│                       └──────────────────────────────────────────────┘ │
│  ┌─────────────────┐                                                   │
│  │  config.ts      │  — reads NavDbConfig from AppConfig (Prisma)      │
│  └─────────────────┘                                                   │
└───────────────────────────┬────────────────────────────────────────────┘
                            │  Prisma
                            ▼
┌────────────────────────────────────────────────────────────────────────┐
│  PostgreSQL (local DB)                                                 │
│  nav_vendors           — local replica of NAV vendors                  │
│  nav_brands            — local replica of NAV brands                   │
│  nav_seasons           — local replica of NAV seasons                  │
│  vendors, brands,      — local master records, optionally NAV-linked   │
│    seasons                                                             │
│  nav_sync_filters      — filter and schedule configuration per entity  │
│  app_configs           — AppConfig keys (connection, global sync flag) │
└────────────────────────────────────────────────────────────────────────┘
```

---

## The `@luke/nav` package

### `config.ts`

Reads the NAV configuration from `AppConfig` (the `app_configs` table in the
local DB) and returns it as a typed `NavDbConfig` object.

```ts
interface NavDbConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  company: string;     // NAV table prefix, e.g. "ACME"
  readOnly: boolean;   // ApplicationIntent=ReadOnly (SQL Server AG)
}
```

> **Note**: `readOnly` tunes the connection for a SQL Server Always On
> availability group (read replica). It has nothing to do with enabling sync —
> that is `integrations.nav.syncEnabled`, which is not part of `NavDbConfig`
> and is read by the scheduler directly. The production NAV listener has no
> read-only routing, so NAV reads land on the primary whatever its value
> (owner check, 2026-12-04).

### `client.ts`

Singleton for the `mssql` `ConnectionPool`. It handles:
- Lazy initialization on first use
- Detection of a changed connection by `navConnectionChanged(prev, next)`
  (host, port, database, user, password, `readOnly`; not the company, which
  changes table names only) → the pool is invalidated and recreated. The NAV
  settings save uses the same function
- `connectingPromise`, to avoid race conditions between concurrent calls
- `closePool()`, to drop the pool after a connection-settings change (the API never closes it at
  shutdown, #347)

### `sync/vendors.ts`

Full sync of the `nav_vendors` table, as for brands and seasons:

1. Queries NAV: `[Company$Vendor]`, every run, with no modification-date
   watermark. `[Last Date Modified]` holds a date only and NAV writes a blank one
   as 1753-01-01, so a differential read missed vendors (#107); the table is small
2. Applies the entity's `NavSyncFilter` inside that query, as an `IN` /
   `NOT IN` predicate on `[No_]`
3. Stores `[Last Date Modified]` as `navLastModified`, NAV's blank date as null
4. Upserts in batches of 100 records (`UPSERT_BATCH_SIZE`); each record upserts
   `nav_vendors` and the linked local `Vendor` (name and country code only,
   never `isActive`) in a single `prisma.$transaction`

### `sync/index.ts`

Sync orchestrator (`runNavSync`):
- Does not read `syncEnabled`: that switch is checked only by the scheduler, so
  a manual run is not subject to it
- Runs one entity — `vendor`, `brand` or `season` — as the scheduler and the
  manual trigger ask. All three are read in full: the brand and season tables
  expose no modification date, and the vendor's cannot drive a differential
  read (see `sync/vendors.ts`)
- Returns a `NavSyncReport` with execution times, counters and the filter mode.
  A row that fails is logged and counted in `errors`, not in `upserted`; an
  entity that fails as a whole (NAV unreachable, a failed query) throws, so the
  scheduler records `FAILURE` and notifies the admins, and the manual run
  answers a failure and audits it as `FAILURE`

### Brand and season link guard

`sync/brands.ts` and `sync/seasons.ts` upsert the `nav_brands` / `nav_seasons`
replica row, then the local master. Before creating a local brand or season they
look for a local row with the same `code` and no NAV link (`navBrandId` /
`navSeasonId` null). If one exists, the sync logs a warning
(`skip auto-create`) and creates nothing: an administrator links the existing
row to its NAV code by hand. On linked rows only `name` is updated — never
`isActive`, the logo or any other enriched field. The run report counts such a
row as `unlinked`, not as synchronized, and the NAV sync page names how many
were left unlinked.

---

## AppConfig — NAV keys

All keys live under the `integrations.nav.*` namespace:

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `integrations.nav.host` | string | — | SQL Server hostname/IP |
| `integrations.nav.port` | number | 1433 | TCP port; an unset port reads the default, a stored invalid one refuses the connection |
| `integrations.nav.database` | string | — | NAV database name |
| `integrations.nav.user` | string | — | SQL Server user |
| `integrations.nav.password` | string (encrypted) | — | SQL Server password (encrypted in the DB) |
| `integrations.nav.company` | string | — | NAV company name (table prefix) |
| `integrations.nav.readOnly` | boolean | true | `ApplicationIntent=ReadOnly`; a stored invalid value refuses the connection, as the port's does |
| `integrations.nav.syncEnabled` | boolean | true | Global switch for the scheduled vendor/brand/season sync; a stored invalid value stops it, with an error log on each tick; does not gate the manual sync |

The defaults of `port`, `readOnly` and `syncEnabled` live in
`APP_CONFIG_DEFAULTS` and apply when the row is absent. The development seed
(`apps/api/prisma/seed.ts`) writes `syncEnabled` `false`, with placeholder
connection values (host `192.168.1.32`, database `NAV_DATABASE`, and so on).
`entrypoint.sh` never runs the seed; on a database seeded by hand, replace them
or keep `syncEnabled` off. There is no interval key: the sync interval is
stored per entity in `NavSyncFilter` (see Scheduler).

---

## Scheduler

The file `apps/api/src/lib/navSyncScheduler.ts` registers two Fastify hooks:

- **`onReady`**: starts a fixed 60-second `setInterval` tick, and runs the
  first tick immediately. On each tick, for each entity (`vendor`, `brand`,
  `season`), it reads the entity's `NavSyncFilter` row and starts a sync only
  if `autoSyncEnabled` is true (default `false`) and at least `intervalMinutes`
  (default 30) have passed since that entity's last attempt, its stored
  `lastSyncAt`. A scheduled run writes it whatever the outcome; a manual run
  does not. Kept in the database rather than in memory, the cadence survives a
  restart, is shared across instances and follows a restore: an attempt older
  than the interval, or none, is due at the next tick, and one in the future
  counts as due. A run kept out by the pool gate, the lock or a restore records
  nothing, so it runs at the next tick. An entity without a filter row is never
  scheduled
- **`preClose`**: clears the timer; the connection pool stays open until the process exits, so a
  run still going keeps it (#347)

A per-entity `isRunning` flag prevents overlapping scheduled runs of the same
entity within one process, and a `SchedulerLock` row (`nav-sync:<entity>`) does
the same across API instances. The manual sync (`integrations.nav.sync.run`)
takes the same lock, and answers `CONFLICT` while a sync of that entity is
running. The lock row expires after 15 minutes only if its holder dies: while a
sync runs, the holder renews it every 5 minutes, so a sync longer than that
keeps its exclusion.

Every user of the shared pool — the three master-data syncs, the portfolio and
KIMO replica runs (scheduled and manual) and the NAV reads of the UI — runs
through the pool gate (`apps/api/src/lib/navPoolGate.ts`), outside the scheduler
lock. Saving the NAV connection with a changed connection or company closes the
gate and waits up to 30 seconds for the running users before it writes; it
closes the pool only after the new values are committed (not on a company
change alone), then opens the gate. While the gate is closed a manual sync
or a NAV read answers `CONFLICT`
(`Configurazione NAV in aggiornamento: riprova tra poco`) without taking a lock,
and a scheduled tick skips the run until the next tick. If the running users
outlast the bound — a long replica run — the save is
refused before writing (`Sincronizzazione NAV in corso: riprova al termine`).
The gate is per process: another API instance closes its own pool when it reads
the new settings.

If `integrations.nav.host` is not configured, the scheduler skips the tick
silently, without logging errors (expected behavior on a fresh install). With
the host set and another connection field missing, a due run is skipped too
and no failure is recorded: the first skip warns once and tells the admins
once that the scheduled syncs are suspended (`Sincronizzazioni NAV sospese`,
deduplicated across schedulers and restarts for six hours), then nothing until
the configuration is complete again. A stored value its schema refuses, or one
that does not decrypt, still lets the run start and report its failure
(`navReadyForScheduledRun`, also used by the portfolio and KIMO replica
schedulers). The master-data scheduler also skips the tick when
`integrations.nav.syncEnabled` is `false` or holds a value the registry refuses. A seeded
database carries the placeholder host, so there only `syncEnabled` stops the
scheduler.

---

## Database models

All four NAV sync models live in `packages/db/prisma/catalog.prisma`.
`NavBrand` (`nav_brands`) and `NavSeason` (`nav_seasons`) replicate the NAV
brand and season tables, keyed by the NAV `Code`; local `Brand.navBrandId` and
`Season.navSeasonId` link to them (`onDelete: SetNull`). A season date NAV leaves
blank (`1753-01-01`) is stored as `null` (ADR-035 (superseded by ADR-036), §External dates).

### `NavVendor`

```prisma
model NavVendor {
  navNo      String  @id // No_ from NAV
  name       String  // Name
  name2      String? // Name 2
  searchName String? // Search Name
  firstName  String? // First Name
  lastName   String? // Last Name

  address     String? // Address
  address2    String? // Address 2
  postCode    String? // Post Code
  city        String? // City
  county      String? // County
  countryCode String? // Country_Region Code

  phoneNo  String? // Phone No_
  faxNo    String? // Fax No_
  email    String? // E-Mail
  homePage String? // Home Page
  contact  String? // Contact

  vendorType String? // Vendor Type

  navLastModified DateTime? // Last Date Modified (NAV blank date stored as null)
  syncedAt        DateTime  // timestamp of the last sync

  vendor Vendor? // linked local vendor record

  @@index([name])
  @@index([syncedAt])
  @@index([navLastModified])
  @@map("nav_vendors")
}
```

### `NavSyncFilter`

```prisma
model NavSyncFilter {
  id              String    @id @default(cuid())
  entity          String    // e.g. "vendor"
  mode            String    // "all" | "whitelist" | "exclude"
  navNos          String[]  // list of selected/excluded NAV codes
  active          Boolean   @default(true)
  note            String?
  autoSyncEnabled Boolean   @default(false) // scheduler syncs this entity
  intervalMinutes Int       @default(30)    // automatic sync interval
  updatedAt       DateTime  @updatedAt
  lastSyncStatus  String?   // "SUCCESS" | "FAILURE" of the last scheduled run
  lastSyncError   String?
  lastSyncAt      DateTime?

  @@unique([entity])
  @@index([entity, active])
  @@map("nav_sync_filters")
}
```

### `CollectionLayoutRow` → `Vendor` → `NavVendor` relation

The `supplier` field (free text) was removed and first replaced with a direct
FK to `NavVendor` (migration `20260323220000_vendor_fk_on_collection_row`). The
next migration moved the row onto the local vendor registry and dropped that
column, so a collection row now reaches NAV through `Vendor`:

```prisma
// CollectionLayoutRow (collection.prisma)
vendorId    String?
vendor      Vendor? @relation(fields: [vendorId], references: [id], onDelete: Restrict)

// Vendor (catalog.prisma)
navVendorId String?    @unique
navVendor   NavVendor? @relation(fields: [navVendorId], references: [navNo], onDelete: SetNull)
```

Migrations: `20260324100000_add_vendors_table`; `20261213210420_restrict_row_vendor_delete` turned the row's
`onDelete` from `SetNull` to `Restrict`: a vendor a row uses cannot be deleted (deactivate it instead), and
`vendors.hardDelete` answers with the number of rows (#343).

---

## Sync filters

Each entity supports three filter modes, configurable from the UI in
`Impostazioni › Sincronizzazione NAV`:

| Mode | Behavior |
|------|----------|
| `all` | All NAV records are synchronized |
| `whitelist` | Only the codes in the `navNos` list are synchronized |
| `exclude` | All records except those in `navNos` |

The codes are the NAV `No_` for vendors and `Code` for brands and seasons.

Filters are applied inside the NAV query, as an `IN` / `NOT IN` predicate, not
after the records have been fetched. An entity with no filter row, with
`active = false`, or with an empty whitelist is skipped entirely. A filter takes
at most `INPUT_LIST_MAX.navCodes` codes: each is a parameter of one SQL Server
request, which allows 2,100.

---

## Permissions / RBAC

| Permission | Use |
|------------|-----|
| `config:read` | Read the NAV configuration and sync status, run the live preview, test the connection |
| `config:update` | Save the configuration, save filters and the sync schedule, run a manual master-data sync (`integrations.nav.sync.run`) |
| `sales:read` | Read the order-portfolio and KIMO replica sync state (`sales.statistics.portafoglio.getSyncState`, `sales.statistics.kimo.getSyncState`) |
| `sales:sync` | Start a manual order-portfolio or KIMO replica sync (`sales.statistics.portafoglio.triggerSync`, `sales.statistics.kimo.triggerSync`); only `admin` holds it |
| `vendors:read` | List the vendors of the local NAV replica (`integrations.nav.vendors.list`) |
| `brands:create` or `brands:update` | List the replica's NAV brands not yet linked to a local brand, for the link picker of the brand create and edit dialog (`integrations.nav.brands.list`) |
| `seasons:create` or `seasons:update` | List the replica's NAV seasons not yet linked to a local season, for the link picker of the season create and edit dialog (`integrations.nav.seasons.list`) |

RBAC sections:

| Section | Group | Default admin | Default editor/viewer |
|---------|-------|---------------|-----------------------|
| `admin.brands` | `Amministrazione` | ✓ | ✗ |
| `admin.seasons` | `Amministrazione` | ✓ | ✗ |
| `settings.nav_sync` | `Impostazioni` | ✓ | ✗ |
| `settings.nav` | `Impostazioni` | ✓ | ✗ |

---

## UI

### NAV connection page (`/settings/nav`)

Menu entry `Impostazioni › Microsoft NAV`. SQL Server connection configuration: host, port, database, user, password,
company, and the `readOnly` and `syncEnabled` flags.

### NAV sync page (`/settings/nav-sync`)

Menu entry `Impostazioni › Sincronizzazione NAV`. One tab per entity (`Fornitori`, `Brand`, `Stagioni`), each with:

- **Sync criterion** (`Criterio di sincronizzazione`): mode selection
  (all/whitelist/exclude), interactive whitelist/blacklist, and the automatic
  sync schedule (on/off and interval)
- **Run sync** (`Esegui sync`): starts an on-demand manual sync, with feedback
  on records synchronized and duration, the rows left unlinked and the rows that
  failed; a sync that fails shows the failure. Disabled until a criterion has
  been saved
- **NAV preview**: live query against the NAV SQL Server, with text search and
  checkboxes to manage the selection; shown only in whitelist/exclude mode

The page also has `Portafoglio Vendite` and `KIMO-FASHION` tabs for the
analytics replicas, described below.

### Order-portfolio and KIMO replicas

- **What they hold.** `nav_pf_*` is the order portfolio that sales statistics
  and the Excel export read; `nav_kimo_*` holds the KIMO-FASHION baskets behind
  the KIMO report. `syncPortafoglioNow` and `syncKimoNow` in `@luke/nav` refresh
  them.
- **Schedule.** Each has a `NavSyncFilter` row (`entity` `portafoglio` or
  `kimo`), created when its tab's schedule is saved (`Salva Configurazione`,
  `integrations.nav.sync.saveSyncSchedule`). Its scheduler reads `autoSyncEnabled`
  and `intervalMinutes` on every tick, counts the interval from the last attempt
  stored on the sales-header state row (the later of `lastSyncedAt` and
  `failedAt`, so a manual run moves it too), as the master-data scheduler does,
  and runs under a scheduler lock
  (`portafoglio-sync`, `kimo-sync`); `mode` and `navNos` do not apply. The tab's
  manual sync calls `sales.statistics.portafoglio.triggerSync` or
  `sales.statistics.kimo.triggerSync`, which take the same lock and answer
  `CONFLICT` while a sync runs on any instance. They read the NAV configuration
  first: incomplete, they answer `PRECONDITION_FAILED` (a value that does not
  decrypt, `BAD_REQUEST`) and start nothing, so no failure is recorded on the
  state row and no admin is told. A run that failed or threw (NAV unreachable,
  a query failed) answers `INTERNAL_SERVER_ERROR`; the scheduler has recorded
  and notified it. A lock that cannot be taken or released answers
  `PRECONDITION_FAILED`
  (`Sync portafoglio non disponibile al momento: riprova tra poco`, `KIMO` for
  the other). The manual run is audited
  as `PORTAFOGLIO_SYNC_RUN` or `KIMO_SYNC_RUN` (`targetType` `NavSync`):
  `SUCCESS` with its duration and rows upserted, `FAILURE` when it failed or
  could not run, the unconfigured refusal included; a run turned away with
  `CONFLICT` leaves no row.
- **Scope.** The portfolio sync reads the sales documents (header, lines,
  header extension) of the active seasons only, orders and returns (document
  types 1 and 5); lines and extensions take their header's filter. KIMO has no
  season filter.
  Each of the three records in `scope` the seasons its rowversion covers: when
  a season becomes active, the table is read again from rowversion 0, so the
  orders it already held are not left below the position. With no active
  season the run queries NAV for nothing and records an empty scope, keeping
  the positions, and its attempt (`lastSyncedAt` on the header row, so the
  interval still applies); a season activated again is then read from 0 too.
- **Rows that enter through another table.** Every page of sales headers also
  reads that page's lines and extensions again by document number, whatever
  their rowversion: a header moved into an active season brings lines whose own
  rowversion is below the lines' position. After the lines, the items they
  reference that the item replica lacks are fetched by number (an article
  ordered again on a new line keeps its old rowversion); an item NAV does not
  hold is asked again on the next run.
- **Pre-aggregated tables.** `nav_pf_date_prenotazione` (reservation dates) and
  `nav_pf_ddt_picking` (DDT quantities) are read per batch of 2 000 document
  numbers of the replica's headers; each batch replaces its documents' rows in
  one transaction, so a line whose aggregate NAV no longer returns loses its row.
- **Documents NAV no longer holds (#124 b).** After the tables, each run
  compares the active seasons with NAV, reading keys only: one statement of the
  sales headers (types 1 and 5, active seasons) with their lines (`LEFT JOIN`).
  A replica header missing from it is read again by number with no season
  filter: if NAV still holds it, it moved to an inactive season and is updated
  and kept; otherwise it is removed. Lines NAV no longer lists for a header in
  scope, lines and extensions left without a header (other document types
  included), and the pre-aggregated rows of removed documents go too; lines and
  extensions NAV lists for a header the run has not copied yet stay. Everything
  is written in one transaction; a failed NAV read removes nothing and fails the
  run. Rows of inactive seasons stay. **Until enabled the run only counts**:
  the transaction is rolled back, and the counts go to the log
  (`nav-pf reconciliation done`, with `mode: report`) and to the manual sync's
  message. Enabling it is a code change, after the counts are measured on the
  RC and in production.
- **Position.** Each table's last SQL Server rowversion is kept in
  `nav_pf_sync_state`, keyed by the PostgreSQL table name (`nav_pf_*` or
  `nav_kimo_*`); the portfolio's small lookup tables are re-read in full. Each
  page — 1 000 sales headers with their lines and extensions, or 3 000 rows of
  the other tables — is written with its position in one PostgreSQL
  transaction (120 s timeout): a run that stops keeps the pages it committed
  and the next one resumes after them. `rowCount` (`Righe ultimo sync`) is the
  number of rows the table's own read wrote in the last run (lines and
  extensions read again through their headers are not counted). A run
  reads the rows above that rowversion and below `MIN_ACTIVE_ROWVERSION()` taken
  when the run starts, so a transaction still open in NAV cannot commit a row
  below the new position. Two consequences: a transaction left open in NAV holds
  every replica at its rowversion until it ends (the debug log of each table
  shows `heldBack`); and the bound is exact only on the primary — with
  `readOnly` routing reads to an Always On readable secondary, that replica's
  `MIN_ACTIVE_ROWVERSION()` does not see transactions still open on the primary.
  Luke reads the primary (owner decision, #107). Deleting a table's
  row there makes the next run read that table from the start; the rows already
  replicated stay, since every table write is an upsert (only the
  reconciliation above removes rows).
- **Timeouts.** Each NAV request carries its own `requestTimeout`: 300 s for the
  replica reads, 60 s for the master-data sync and the settings previews.
- **Reads.** Statistics, the portfolio and KIMO Excel exports, their salesperson
  filters and the dashboard's weekly sales read only the replicas, never NAV
  (#253). They serve a season once the last portfolio run that completed every
  step covered it (`completedScope` on the `nav_pf_sales_header` row, dated by
  `completedAt` in the same write); a brand with no order in such a season is an
  empty report. The KIMO report also needs a completed KIMO run (`completedAt`
  on the `nav_kimo_sales_header` row): its baskets have no season. Before that the
  exports refuse with a text saying the data is not synced yet, the filters show
  it and offer no salesperson, and the widget says the data is being updated; when
  the last run failed instead (`failedAt`, set by the scheduler for a step's
  error or a throw, cleared by the next completed run), the text says the sync is not completing and to contact an
  administrator. The page and the widget ask again every minute in both cases. An
  inactive season is refused with its own text: the sync covers only active
  seasons. A served season stays served after a failed run (owner #128 b): the
  page and the widget show when the last completed run ended and, when a later
  run failed, that the data may be partly behind; downloads stay on. The API
  composes these answers (`apps/api/src/lib/replicaAvailability.ts`); no error
  text is stored for the readers.
- **Which lines the portfolio reads.** As NAV's own report: a line counts only
  when its colour exists in the line's variant group, its item exists with the
  colour in the item's variant group, and a SKU (configurator relation 3) of the
  model has the colour; a line naming a SKU is not read as its model. Item
  attributes are the item's own; carry-over and must-buy come from the lowest SKU
  number of the model and colour. Two smaller differences from SQL Server
  remain: PostgreSQL compares codes case- and trailing-space-sensitively, and
  stores quantities and amounts as floating point.

### Collection Layout — vendor combobox

In the row create/edit drawer, the `Fornitore` field is a combobox that loads
the active vendors of the local vendor registry (`trpc.vendors.list`), not the
NAV replica. It displays `nickname ?? name`, with a `— Nessuno —` option to
clear the selection. The saved value is `vendorId` (FK → `vendors.id`).

---

## Running in development

To test without a real NAV:
- Leave `syncEnabled = false` in AppConfig
- The vendor dropdown shows only the vendors already in the local registry
  (`vendors`); no seed populates it, so create them by hand in
  `Amministrazione › Fornitori`

To test with a real NAV:
1. Configure and save the connection in `Impostazioni › Microsoft NAV`
2. Check the connection with the `Test Connessione` button: it verifies SQL
   Server authentication, database access and that at least one
   `[Company$...]` table exists
3. Enable `syncEnabled` and save (needed only for scheduled runs)
4. In `Impostazioni › Sincronizzazione NAV`, save a sync criterion for the
   entity, then run a manual sync
