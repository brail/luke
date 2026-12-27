# @luke/core

<!-- luke-docs:start:overview -->
Shared, runtime-neutral contracts for the Luke monorepo: Zod schemas and their inferred types, role and section-access rules, AppConfig keys and defaults, pricing and date utilities, storage contracts, asset metadata, and URL builders. The package is safe for browser consumers through its main entry point; cryptographic and database-backed RBAC helpers live behind the separate `@luke/core/server` entry point.
<!-- luke-docs:end:overview -->

## Used By

<!-- luke-docs:start:dependents -->
- `@luke/web` (`apps/web`) — form schemas, shared types, permission evaluation, storage contracts and API URL builders
- `@luke/api` (`apps/api`) — request validation, AppConfig contracts, RBAC, pricing, storage, server-only secret helpers and the outbound policy (`initOutboundPolicy`, `assertOutboundAllowed`, `outboundFetch`)
- `@luke/calendar` (`packages/calendar`) — the `initials` text helper that prefixes synchronized Google event titles and participates in their content hashes, the calendar-day helpers, `calcBackoffDelay` and `isTransientNetworkError` for its retry, `toErrorMessage` for the connection test's error text, and `assertOutboundAllowed('google')` in its client builders
- `@luke/nav` (`packages/nav`) — `toErrorMessage` for the connection-test steps' and the sync runs' error text, and `assertOutboundAllowed('nav')` before a pool opens
<!-- luke-docs:end:dependents -->

## Main Exports

<!-- luke-docs:start:exports -->
### Schemas and configuration

| Area | Representative exports |
|------|------------------------|
| Identity and authentication | `UserSchema`, `UserProfileSchema`, password-reset and email-verification schemas, LDAP and mail schemas |
| Runtime configuration | `AppConfigRegistry`, `APP_CONFIG_DEFAULTS`, `AppConfigKey`, `parseConfigValue`, `validateConfigValue` |
| Catalog and pricing | `BrandInputSchema`, `SeasonInputSchema`, `VendorInputSchema`, `PricingParameterSetInputSchema`, `PricingModeSchema`, `PRICING_CURRENCIES` |
| Collection and merchandising | `CollectionLayoutRowInputSchema`, `CollectionGroupInputSchema`, revision schemas, merchandising-plan and specsheet schemas |
| Calendar, company and platform | season-calendar, company, dashboard, notification, backup, audit-log, maintenance and feedback schemas |

### RBAC and section access

| Symbol | Description |
|--------|-------------|
| `hasPermission` / `expandRole` | Evaluate a `resource:action` permission or expand a role into its effective permission set |
| `Permission`, `Resource`, `Action` | Typed permission vocabulary derived from the central resource and action declarations |
| `effectiveSectionAccess` | Resolve section visibility: a leaf through the kill switch, user override, role defaults and permission fallback; a parent from its children (ADR-027) |
| `sectionPermissionHeld` | Whether a role holds the permission `SECTION_TO_PERMISSION` maps a section to: what an override or a role default may turn on (ADR-043), and the resolver's permission fallback |
| `refusedRoleDefaults`, `SectionPermissionMissingError` | The `(role, leaf)` pairs a role-defaults map turns on without the leaf's permission (ADR-043), and the error `setRbacSectionDefaultsTx` throws with that list before it writes |
| `isGloballyDisabled` | Layer 0: whether the kill switch covers a section or any section it is nested under; shared by the resolver and the access dialogs |
| `sectionAccessDefaultsSchema`, `SectionDefault` | The stored per-role section defaults: partial over roles and sections, `'enabled'`, `'disabled'` or `'auto'` |
| `parentSectionOf`, `childSectionsOf`, `ancestorSectionsOf`, `isLeafSection` | The section tree, derived from the dot notation of `sectionEnum` |
| `sectionEnum`, `SECTION_TO_PERMISSION`, `SECTION_ACCESS_DEFAULTS` | The three declarations that must move together when a navigation section is added |

### Utilities and storage

| Area | Representative exports |
|------|------------------------|
| Network URLs | `buildApiUrl`, `buildTrpcUrl`, upload and download URL builders |
| Dates and pricing | date formatting and working-day helpers, `priceForward`, `priceInverse`, `landedCostBreakdown`, `retailMargin`, `classifyMargin`, `meetsTargetMargin`, `suggestRetailPrice`, `calcMaxSupplierCost`, `formatCompanyMultiplier` |
| Storage | `IStorageProvider`, `APP_STORAGE_BUCKETS`, `isValidBucket`, local and S3 configuration schemas, asset kinds and variants |
| Sanitisation | `sanitizeFileName`, `isPathSafe`, text and Zod helpers |
| Error text | `toErrorMessage` (a readable message from any caught value), `withoutQueryArguments` (a Prisma error's text without the query values it renders) |
| Retry | `calcBackoffDelay` (exponential back-off), `isTransientNetworkError` / `isTransientNetworkCode` (a network failure or timeout a retry can change, read on the error and two `cause` levels) |
| Runtime | `isDevelopment`, `isProduction`, `getApiBaseUrl`, `tlsVerificationOffProblem` (the boot-time refusal of `NODE_TLS_REJECT_UNAUTHORIZED=0` that apps/api and apps/web share, ADR-046) |

### Additional entry points

- `@luke/core/server` exports the master-key secret derivation helpers and the AppConfig-backed RBAC cache (`getRbacConfig`, which reads the stored role defaults per entry and merges them per section over the static table; `mergeSectionAccessDefaults`; `setRbacConfigWarningHandler`), and the outbound policy (ADR-058: `OUTBOUND_FAMILIES`, `initOutboundPolicy`, `assertOutboundAllowed`, `outboundFetch`, `OutboundRefusedError`, the test seam `resetOutboundPolicyForTests`), kept on `globalThis` so every copy of the module reads one policy, and `LUKE_DATA_DIR`, the API's data directory (`~/.luke`). It is server-only and must never be imported by a client component.
- There is no other entry point (ADR-037): the date helpers (`CalendarDate`, `calendarDateIn`, `formatInstant`, `formatCalendarDate`, …) are in the main entry.
<!-- luke-docs:end:exports -->

## Key Concepts

<!-- luke-docs:start:concepts -->
- **One schema, shared by every caller.** A contract is defined here once and imported by the API and web workspaces; request handlers and forms must not maintain parallel Zod definitions.
- **Every list a procedure accepts has a maximum.** Use `boundedArray(item, max)` with a limit from `INPUT_LIST_MAX`, or the set's size for a closed set; `apps/api/test/inputArrayBounds.spec.ts` refuses an unbounded one.
- **AppConfig has one registry.** `AppConfigRegistry` defines every runtime key and its validation. Defaults live in `APP_CONFIG_DEFAULTS`, and structured values use the shared JSON-schema helper so `safeParse` reports malformed JSON instead of leaking an exception.
- **RBAC has two coordinated layers.** Static `resource:action` permissions answer whether an operation is allowed; dot-notation section access answers whether a navigation area is visible. Adding a section requires updating `sectionEnum`, `SECTION_TO_PERMISSION` and `SECTION_ACCESS_DEFAULTS` together.
- **Browser-safe and server-only surfaces are separate.** The main entry point contains no Node-only crypto. Secrets derived from the master key and the database-backed RBAC configuration are available only from `@luke/core/server`.
- **URLs and storage vocabulary are constructed, not copied.** Call the exported URL builders instead of assembling application paths, and derive bucket decisions from `APP_STORAGE_BUCKETS` rather than repeating the list.
- **Dependency direction stays downward.** The package has no dependency on an application workspace or on Prisma; callers inject runtime infrastructure where a shared contract needs it.
<!-- luke-docs:end:concepts -->

## Usage Example

<!-- luke-docs:start:example -->
```typescript
import { BrandInputSchema, buildApiUrl, hasPermission } from '@luke/core';
import { getNextAuthSecret } from '@luke/core/server';

const input = BrandInputSchema.parse({
  code: 'LUKE',
  name: 'Luke',
});

if (hasPermission({ role: 'admin' }, 'brands:create')) {
  const endpoint = buildApiUrl('/trpc/brand.create');
  void endpoint;
}

// Server-only: never import this entry point from a client component.
const nextAuthSecret = getNextAuthSecret();

void input;
void nextAuthSecret;
```
<!-- luke-docs:end:example -->
