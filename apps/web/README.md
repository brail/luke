# apps/web — Luke Frontend

<!-- luke-docs:start:overview -->
Luke's web interface: Next.js with the App Router, shadcn/ui components on Tailwind CSS, and NextAuth sessions. It renders the whole management platform — collection plan, pricing, seasonal calendar, sales statistics, administration and maintenance — behind section-level RBAC, with light/dark theming and a Playwright end-to-end suite. Every backend call goes through tRPC with types imported from `@luke/api`; in a containerized deployment the browser reaches only Next.js, which forwards `/trpc`, `/download` and the SSE endpoint (`/api/sse`) to `apps/api` through the rewrites in `next.config.js`, and streams `/upload` through a route handler.
<!-- luke-docs:end:overview -->

## Main Routes

<!-- luke-docs:start:routes -->
Entry point:

- `/` — server component that redirects to `/dashboard` when a session exists, to `/login` otherwise

Authenticated group `(app)/`:

- `/dashboard` — per-user configurable widgets (KPI stats, season progress, clocks, forex, weekly sales, personal tasks)
- `/about` — application information: technology stack and running version
- `/admin/brands` — brand management
- `/admin/seasons` — season management
- `/admin/vendors` — internal vendor registry
- `/admin/calendar-configuration` — seasonal milestone calendar templates and template items
- `/admin/collection-layout-configuration` — collection catalog: configurable options for the collection layout
- `/admin/phase-catalog` — unified phase catalog shared by collection layout and calendar (description, duration, colour); the phase order comes from each planning group's deadlines
- `/calendar` — seasonal calendar with month, Gantt, week, day and list views, planning-group freeze and Google Calendar sync
- `/product/collection-layout` — collection plan (groups and rows, quotations, drag-and-drop ordering)
- `/product/collection-layout/revisions` — revision history, ISO 9001:2015 quality record
- `/product/collection-layout/revisions/[revisionId]` — a single immutable revision snapshot
- `/product/control` — phase planning, collection layout statistics and cluster MOQ coverage (`Criticità cluster`)
- `/product/merchandising-plan` — merchandising plan with specsheets and images
- `/product/pricing` — costs and prices engine (forward / inverse / margin)
- `/sales/statistics` — order portfolio statistics and KIMO sales extraction, served from the NAV replica
- `/settings/users` — user and role management, pending access requests
- `/settings/mail` — SMTP configuration with test email
- `/settings/ldap` — LDAP authentication with connection test, and a separate sign-in strategy card
- `/settings/storage` — storage provider (local filesystem / S3)
- `/settings/nav` — Microsoft NAV SQL Server connection
- `/settings/nav-sync` — NAV synchronization scheduling for master data, order portfolio and KIMO, with sync logs
- `/settings/google` — Google Workspace integration (service account or OAuth 2.0) and per-product toggles
- `/settings/company` — company profile, business time zone and organizational structure
- `/settings/collection-control` — calendar and phase alert thresholds
- `/maintenance/config` — AppConfig keys, the centralized runtime configuration
- `/maintenance/audit-log` — audit trail browsing and export
- `/maintenance/backup` — encrypted database backup and restore
- `/maintenance/mode` — maintenance mode (write lock, user banner)
- `/maintenance/import-export` — placeholder page for data import/export; the API procedures behind it are not implemented
- `/profile` — user profile, preferences and security settings
- `/notifications` — full notification history

Public group `(public)/`:

- `/login` — login page (local / LDAP); an LDAP account awaiting approval gets its notice, and
  the form for a missing email, in place; a login refused for an unverified email can ask for a
  new verification link
- `/auth/reset` — password reset through an emailed token
- `/auth/verify` — email address verification

Outside both groups:

- `/logout` — sign-out confirmation (`Esci`, `Annulla`), reachable in every state; the maintenance
  lock never covers it (ADR-048 (superseded by ADR-052))

Route handlers:

- `/api/auth/[...nextauth]` — NextAuth handler
- `/api/auth/force-logout` — server-side session teardown for a stale or revoked cookie, then redirect to `/login`
- `/api/auth/logout` — `POST` only, the one sign-out path: every `Esci` posts a native form here.
  It checks the request's origin, ends the API sessions within 5 seconds, always clears the browser
  session, and redirects (303) to `/login`, or `/login?signout=incomplete` when the API sessions
  could not be ended (ADR-048 (superseded by ADR-052))
- `/api/google/oauth/callback` — Google OAuth 2.0 callback
- `/api/uploads/[...path]` — authenticated proxy that streams stored files from the API, with per-segment path validation
- `/upload/[...path]` — streams every browser upload to the same API path, which authenticates it (`lib/uploadProxy.ts` says why it is not a rewrite)

Every other API path (`/trpc`, `/download`, `/api/sse`) is proxied to `apps/api` by the rewrites in `next.config.js`: the browser calls the API on the page's own origin.
<!-- luke-docs:end:routes -->

## Internal Dependencies

<!-- luke-docs:start:internal-deps -->
- `@luke/core` — runtime dependency: Zod schemas, shared types, RBAC helpers, URL builders and storage contracts. Listed in `transpilePackages` in `next.config.js`
- `@luke/api` — type-only devDependency: `AppRouter` plus the inferred `RouterOutputs` / `RouterInputs` types that give the tRPC client end-to-end typing. Resolved through the package's `exports` map to its emitted declarations, so nothing from it is bundled at runtime
<!-- luke-docs:end:internal-deps -->

## Environment Variables

<!-- luke-docs:start:env -->
| Variable | Description | Required |
|----------|-------------|----------|
| `INTERNAL_API_URL` | API base URL on the internal network (e.g. `http://api:3001`): the target of the `next.config.js` rewrites, generated at build time, and the base that SSR section guards and route handlers call directly. Unset, it is the local development API, `http://localhost:3001` | In containers, at build and run time |
| `NEXT_PUBLIC_FRONTEND_URL` | Initial value of the application base URL field (`app.baseUrl`) on the mail settings page, kept after load when none is stored or the read fails; a stored value replaces it, and one stored encrypted leaves the field empty, which keeps it on save. Nothing else reads it | No |
| `NEXTAUTH_URL` | Canonical frontend URL used by NextAuth for callbacks. Its scheme also decides the session cookie: `Secure` over `https`, not over `http` | In containers |
| `NEXTAUTH_SECRET` | NextAuth signing secret. `src/auth.ts` refuses to start in production without it; in development it is derived from the master key `~/.luke/secret.key` | In production |
| `NEXT_PUBLIC_APP_VERSION` | Build-time version metadata injected from the git tag; absent under `pnpm dev`, where the UI shows a development marker instead | No |
| `NEXT_PUBLIC_LUKE_DEBUG_UI` | Build-time flag: `true` turns on `debugLog`/`debugWarn`/`debugError` output (`src/lib/debug.ts`) in a production build; outside production they always log | No |

Everything else — SMTP, LDAP, storage, NAV, Google — lives in AppConfig in the database, never in environment variables.

In production the server refuses to start (exit 1) when `NODE_TLS_REJECT_UNAUTHORIZED` is `0`, which turns TLS certificate verification off by default; elsewhere it warns. The check runs in `src/instrumentation.ts`, Next's server-start hook (ADR-046).
<!-- luke-docs:end:env -->

## Security headers

Every path Next serves — pages, route handlers and the paths it proxies to the API — carries
`Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY`: no other site may show
Luke inside a frame. A production build also sends `Strict-Transport-Security: max-age=15552000`
(180 days, no subdomains), which browsers apply once the public URL is `https`. They come from
`headers()` in `next.config.js`, checked by `src/nextConfig.test.ts`; the reverse proxy does not need
to add them. The API's own headers are in
[apps/api/README.md](../api/README.md).

## Local Development

<!-- luke-docs:start:dev -->
```bash
# From the monorepo root — starts every workspace through Turbo
pnpm dev

# Frontend only
pnpm --filter @luke/web dev
```

The frontend serves `http://localhost:3000` and expects the API on `http://localhost:3001`.

Tests:

```bash
pnpm --filter @luke/web test          # Vitest unit tests
pnpm --filter @luke/web test:browser  # component tests in a real browser
pnpm --filter @luke/web test:e2e      # Playwright smoke suite
```
<!-- luke-docs:end:dev -->

The smoke suite runs against a running stack — `localhost` by default, a deployed one through
`PLAYWRIGHT_BASE_URL`, which also stops it from starting `pnpm dev` — and signs in as
`E2E_USERNAME` (default: the seeded `admin`) and `E2E_PASSWORD` (required: the password set through
the administrator's single-use link). Against a deployed stack a test waits
for the next window when the API's global limit is close, so specs import `test` from
`tests/support/smoke.ts`. The login limits are not waited for: a run logs in five times — `admin`
twice, the logout account twice, one wrong password — against 5 a minute per IP and 10 in 15 minutes per username, so leave a minute between two
runs and run at most five times in 15 minutes.
The logout test needs its own account
(`E2E_LOGOUT_USERNAME`/`E2E_LOGOUT_PASSWORD`; logout revokes all of that user's sessions): create
it once per environment, approved and, where `auth.requireEmailVerification` is on, with a
verified email — a `viewer` is enough. The test fails if unset.

## Client data refresh after mutations

tRPC mutations go through `useStandardMutation`
([`src/lib/useStandardMutation.ts`](src/lib/useStandardMutation.ts)), which runs
the mutation, shows the success or error toast and invalidates the affected
React Query caches through a named helper from `useRefresh()`
([`src/lib/refresh.ts`](src/lib/refresh.ts)):

```typescript
const refresh = useRefresh();
const saveConfigMutation = trpc.storage.saveConfig.useMutation();

const { mutate: saveConfig, isPending } = useStandardMutation({
  mutateFn: saveConfigMutation.mutateAsync,
  invalidate: refresh.storageConfig,
  onSuccessMessage: '…', // product UI text
  onErrorMessage: '…',
});
```

An `onSuccess` callback is available for logic that goes beyond the toast, such
as closing a dialog or navigating. `mutate` never rejects, so code that depends
on a success goes there, not after an `await`. A caller of
`mutateAsync` handles the refusal itself: awaited with no `catch`, it surfaces a
second time as an unhandled rejection.

`useRefresh()` provides these helpers:

| Helper | Invalidates |
|---|---|
| `me` | the current user's profile |
| `timeZone` | every cached query: a change of the user's time zone (profile or browser prompt) changes what some server reads return |
| `users` | the active and pending user lists, and the option lists naming users (`users.listOptions`, `auditLog.actorOptions`) |
| `storageConfig` | the storage configuration |
| `company` | the company functions and teams |

Prefer these helpers to manual `refetch()` calls and to ad-hoc `onSuccess`
invalidations. The React Query client in [`src/lib/trpc.tsx`](src/lib/trpc.tsx)
sets queries to a 60-second `staleTime` and no refetch on window focus, and
mutations to no retry, so a failed mutation is never resubmitted automatically.
A create a repeat would duplicate sends one `Idempotency-Key` per user action
([`src/lib/idempotencyKey.ts`](src/lib/idempotencyKey.ts), #248), so a retry
after a lost answer runs once; the tRPC links, which send such a call and the
essential ones unbatched, are in [`src/lib/trpcLinks.ts`](src/lib/trpcLinks.ts).
A query retries a network failure or a 5xx twice with jittered backoff, a 429
once after the server's `Retry-After` (up to a minute), and no other 4xx
([`src/lib/queryRetry.ts`](src/lib/queryRetry.ts)). When the network comes back,
the active, stale queries refetch once after a random wait of up to 5 s, in
place of React Query's `refetchOnReconnect`. Any query or mutation answering
`data.sessionEnded` signs the browser out once ([`src/lib/sessionEnd.ts`](src/lib/sessionEnd.ts),
ADR-052); no other `UNAUTHORIZED` does. While the SSE stream is down, the session
is checked when the tab becomes visible or the network returns (`SessionVerification`),
and notifications and the maintenance state poll every 2 minutes (`useSseFallbackPoll`).

## Error pages and components

- `src/app/not-found.tsx` (404), `src/app/error.tsx` (segment errors, with
  `retry`, which fetches the segment again), its copy inside the app shell
  `src/app/(app)/error.tsx` and `src/app/global-error.tsx` (root fallback) cover
  every route, so a new route inherits them without code. Signed-in users can report the problem
  from the 404 and error pages through `ReportIssueButton`, which opens
  `FeedbackDialog` and renders nothing without a session (`feedback.submit` is a
  protected procedure).
- `src/components/system/` holds the reusable pieces: `ErrorState` (structured
  error display with customizable slots), `RetryButton`, `ReportIssueButton` and
  `ErrorBoundary`, a class component that wraps a critical section — currently
  `settings/users` and `maintenance/config`.
- Production never shows a stack trace: the API masks internal errors (see
  [error responses](../../OPERATIONS.md#error-responses)) and these components
  show neutral messages.

## Settings page components

Configuration pages under `settings/` share the components in
`src/components/settings/`; their JSDoc documents the props:

| Component | Role |
|---|---|
| `SettingsFormShell` | Page wrapper: `PageHeader`, then the form behind `SettingsFormGate` |
| `SettingsFormGate` | Loading, error and retry gate for a form inside a card or tab: renders the form only after its stored values are read |
| `SettingsActions` | Save button (label via `saveLabel`) and optional test button, with pending states |
| `SensitiveField` | Credential input with a show/hide toggle that never displays the stored value |
| `UnreadableValueNotice` | Beside a field whose stored value this instance cannot decrypt: enter it again and save, or remove it where the page offers `Rimuovi` |
| `TestStatusBanner` | Connection-test result (`idle`, `success`, `error`), announced through `role="status"` |
| `KeyValueGrid` | Responsive two- or three-column grid for form fields |

Forms use React Hook Form with the shared Zod schema from `@luke/core`.
`settings/mail/page.tsx` is the reference page. A secret never travels back to
the browser: the API answers with a flag such as `hasBindPassword`, `hasSecretKey`
or, from `getPasswordState`, `hasPassword`. `SensitiveField` shows a masked
placeholder, and leaving the field blank keeps the stored value.
A stored value that does not decrypt, as after a restore under another master
key, does not stop the LDAP page, nor the storage, Google, mail and NAV pages for
their credentials: the field comes back blank and marked, and the test buttons ask
for the value again, as NAV's preview and manual sync do. On the LDAP page each test
asks only for the fields it reads, while LDAP sign-in and `/readyz` refuse any
unreadable LDAP value; an unreadable field there can also be removed with `Rimuovi`
(through `config.delete`, after a confirmation), except the URL, search base and
search filter, which LDAP needs. The LDAP page also holds `Certificati attendibili`
(PEM, for `ldaps://`): under it each stored certificate's subject, whether it is
self-signed and its expiry in the profile zone, and a note when the URL is
`ldap://`, where it is not used. On the LDAP, Google, mail
and NAV pages a blank save keeps the credential's row; the storage page refuses it
until the value is entered again. Google's refresh token has no field: the page asks
to connect the account again, or to disconnect it. The mail and NAV pages read their
other fields masked, as the company time-zone card does: such a field comes back
blank and unmarked. The other Google and storage fields and the collection-control
thresholds go through the decrypting readers and throw on such a row; their forms
store them in plaintext, so only a generic `config.*` write with `encrypt` set can
leave one encrypted.

## Dashboard widgets

`/dashboard` renders per-user widget cards; each user enables, orders and — for
configurable widgets — sets up their widgets in the customize sheet, saved
through `dashboard.saveConfig`.

| ID | Data source | Configurable |
|---|---|---|
| `kpi-stats` | Prisma counts: active brands and the collection rows of active brands and seasons, within the user's brands; active seasons and users | No |
| `season-progress` | Collection layout KPIs | No |
| `clocks` | `Intl.DateTimeFormat`, no API | Yes — IANA time zones |
| `forex` | `api.frankfurter.app` (ECB rates, no API key) | Yes — currency pairs |
| `weekly-sales` | NAV replica (`nav_pf_sales_header`, sync state `nav_pf_sync_state`) | No |
| `tasks` | `DashboardTask` | No |

To add a widget:

1. Add its ID to `WIDGET_IDS` in `packages/core/src/schemas/dashboard.ts`; a
   configurable widget also gets a settings schema there, beside
   `ClocksSettingsSchema` and `ForexSettingsSchema`.
2. Create `src/components/dashboard/widgets/<Name>Widget.tsx`.
3. Register a `WidgetDefinition` in `src/components/dashboard/widgetRegistry.ts`;
   a configurable widget also needs its editor in `DashboardCustomizeSheet.tsx`. A widget
   that shows a section's data sets `section`: it shows only to a user who sees that
   section and holds the permission `SECTION_TO_PERMISSION` maps it to.
4. If it needs data, add a procedure to `apps/api/src/routers/dashboard.ts`.
