# @luke/calendar

<!-- luke-docs:start:overview -->
Google Calendar integration for Luke's season calendars: the authenticated Google client, calendar and ACL provisioning, the idempotent milestone sync engine, and the iCal (`.ics`) feed generator. The synchronisation is one-way — Luke milestones are pushed to Google, nothing is ever read back into Luke.

Google Cloud project, service account and Workspace configuration: [`docs/google-calendar-setup.md`](../../docs/google-calendar-setup.md).
<!-- luke-docs:end:overview -->

## Used By

<!-- luke-docs:start:dependents -->
- `@luke/api` (`apps/api`) — the `integrations.google.*` router (connection test and OAuth authorization flow), `services/googleCalendarSync.service.ts` (which builds the `SyncContext` over Prisma and is called from the `seasonCalendar.*` and `planningGroup.rename` routers and by the `google-sync` sweep, `lib/googleSyncScheduler.ts`), the `GET /download/season-calendar/ical` export route, and the `harden-google-calendar-acl` maintenance script

`apps/web` does not depend on this package: it reaches the same functionality through tRPC and the download route.
<!-- luke-docs:end:dependents -->

## Main Exports

<!-- luke-docs:start:exports -->
### Client and OAuth

| Symbol | Type | Description |
|--------|------|-------------|
| `createGoogleCalendarClient(config)` | function | Initialises the per-process singleton client from a `CalendarConfig` — Workspace service account, with optional impersonation, or a user OAuth refresh token — and keeps it, with its access token, while the configuration is unchanged. Every other Google call in the package resolves the client through it |
| `setGoogleFetchImplementation(fetch \| undefined)` | function | Test seam: routes every Google request, API and token, through the given `fetch`; the request bounds stay as in production |
| `testGoogleConnection(config)` | function | Validates a configuration by listing one calendar on a throwaway client, leaving the singleton untouched; resolves on success and throws Google's or the network's error unchanged, so the caller decides what a user may read of it |
| `generateOAuthUrl(clientId, clientSecret, redirectUri, state)` | function | Builds the Google consent URL with `access_type=offline` and `prompt=consent`, so a refresh token is returned every time, and carries the flow's `state`, which Google returns with the code |
| `exchangeOAuthCode(clientId, clientSecret, redirectUri, code)` | function | Exchanges the authorization code for a refresh token and the authenticated account's email (`null` when Google's answer has none); throws `MissingRefreshTokenError` when Google returns no refresh token |
| `MissingRefreshTokenError` | class | Thrown by `exchangeOAuthCode` when Google's answer carries no refresh token; the account has to be authorized again with consent |
| `getGoogleIdentity()` | function | Luke's Google identity: the active client's primary calendar id, lower-cased — the `dataOwner` Google reports on every calendar the identity creates. Read once per client build through `withRetry`; a failed read is not kept |

### Calendars and ACL

| Symbol | Type | Description |
|--------|------|-------------|
| `buildCalendarSummary(brandCode, seasonCode, sectionLabel)` | function | Composes the calendar display name — `Luke • {brand} • {season} • {section}` |
| `createCalendar(summary, description?)` / `deleteCalendar(id)` | function | Creates a Google Calendar, returning `{ id, summary }` and throwing when the API returns no id, and permanently deletes one, idempotent on a 404 or 410 |
| `calendarToken(token)` / `parseCalendarToken(description)` | function | Writes and reads the description of a calendar Luke provisions: a note, then `luke:<ownerTag>:<seasonCalendarId>:<functionId>`; `null` when there is no token |
| `ownedByLuke(entry, identity, ownerTag)` | function | Whether a calendar is Luke's: its token carries the owner tag **and** its `dataOwner` is Luke's identity. Anything missing is not Luke's (ADR-054) |
| `listOwnedCalendars()` | function | Every calendar the identity owns in its calendar list, hidden ones included, all pages; unfiltered |
| `patchCalendar(id, { summary?, description? })` | function | Replaces a calendar's title, description or both (`calendars.patch`): the calendar GC brings a bound calendar's title and token back to what Luke would write today |
| `calendarReachable(id)` | function | Whether the calendar answers the active identity (`calendars.get`): `false` on 404 (deleted, or never visible to this identity), any other failure thrown |
| `syncCalendarAcl(id, expectedEmails)` | function | Brings the calendar's ACL to what Luke grants from one read of every ACL page: the user-scoped `reader` rules become exactly `expectedEmails` (addresses compared ignoring case, a rule removed by its Google id; an expected reader who already holds a user `writer` or `owner` rule is left as is; an expected address not listed at all is looked up with `acl.get`, so an alias of an account that already reads keeps that rule — matched by `etag` — instead of being inserted again) and the Workspace `domain:` rule is pinned to `freeBusyReader`. Inserts send Google's share email (`sendNotifications: true`). Each reader change runs on its own, so one refusal does not stop the rest, and a lookup in doubt never suspends a removal; a refused domain downgrade is thrown. Returns `AclSyncResult` — counts, the addresses inserted, the refused or unresolved changes, and the rules it does not manage (see Key Concepts) |
| `googleErrorStatus(err)` | function | HTTP status of a Google API error, `undefined` for a network error |
| `withRetry(fn, maxAttempts?)` | function | The package's only retry layer (see Key Concepts) |
| `isRetryableGoogleError(err)` | function | Whether a retry can change the answer (what `withRetry` retries): a network failure or timeout, 408, 429, 5xx, a rate-limit 403. The sync ends a pass on it and on any other error without an HTTP status (a local failure), and skips one event on a refusal |

### Events

| Symbol | Type | Description |
|--------|------|-------------|
| `createEvent(calendarId, eventId, input)` | function | Creates an event under the id the caller chose; Google answers 409 `duplicate` when the id is taken, a deleted event's included |
| `googleEventIdFor(ownerTag, eventId, functionId, generation)` / `GOOGLE_EVENT_ID_GENERATIONS` | function / constant | The id of a pair's copy, generation 0 to 7: hex SHA-256, stable across runs, inside Google's id alphabet |
| `updateEvent(calendarId, eventId, input)` | function | Replaces the whole event body — this is an `events.update`, not a patch |
| `deleteEvent(calendarId, eventId, etag?)` | function | Deletes an event — with `etag`, only while it is that version (`If-Match`; a 412 answers `false` and the event stays); idempotent on a 410, or a 404 while its calendar still answers, so a re-run, or an event deleted by hand on Google, succeeds. A 404 for a calendar the caller can no longer reach is rethrown |
| `listEvents(calendarId)` / `ListedEvent` | function / type | Every live event of a calendar, all pages: id, etag and private labels (empty when it carries none) — what the event audit compares with Luke |

### Sync engine

| Symbol | Type | Description |
|--------|------|-------------|
| `syncMilestone(milestone, ctx)` | function | Writes one milestone to every calendar it should appear in (`desiredFunctionIds`): each copy under its pair's id series (see Key Concepts), updated in place, a mapping that sits in another calendar than the pair's binding moved, an unchanged content hash skipped, a cancelled milestone with no copy not written, and a copy whose Luke event was deleted meanwhile (`upsertMapping` answers `false`) deleted again. It writes only: copies no calendar should show any more are the caller's (`undesiredMappings`). Returns whether it called Google, so a caller tells a sync that reached Google from one with nothing to change. A pair whose calendar itself answers 404 is skipped: the other pairs are written, then `GoogleCalendarUnreachableError` names it (ADR-055) |
| `desiredFunctionIds(milestone)` | function | The functions whose calendars should show the milestone: its visibility when published externally, none otherwise |
| `undesiredMappings(milestone, mappings)` | function | The mappings whose copy no calendar should show any more (unpublished, or a function that left the visibility): the caller deletes them, through one choke point |
| `functionsToWrite(milestone, mappings, boundCalendarIds)` | function | The functions `syncMilestone` has something to write for, decided without Google: a desired pair unbound, unmapped (unless cancelled), mapped in another calendar, or with another hash |
| `GoogleEventIdsExhaustedError` | class | Thrown when every generation of a pair's id is refused: a permanent failure, reported |
| `GoogleCalendarUnreachableError` | class | Thrown when a calendar itself answers 404 to a write (deleted, or not visible to this identity), checked with `calendarReachable`; carries `calendars`, each a `googleCalendarId` and, from `syncMilestone`, its `functionId` (ADR-055) |
| `computeContentHash(milestone)` | function | First 32 hex characters of a SHA-256 over the fields that reach the Google event, with `visibilityFunctionIds` sorted so the hash does not move with array order |

### iCal

| Symbol | Type | Description |
|--------|------|-------------|
| `generateIcal(milestones, calendarName, prodId?)` | function | Renders an RFC 5545 `.ics` feed from `ICalMilestone[]` — all-day events as plain dates with the exclusive `DTEND` (the day after the last day), timed events in UTC, a cancelled milestone as `STATUS:CANCELLED` |

### Types

| Symbol | Type | Description |
|--------|------|-------------|
| `CalendarConfig` | type | Discriminated union on `mode`: `service_account` (email, private key, optional impersonation) or `oauth_user` (client id, secret, refresh token) — both carrying `workspaceDomain` |
| `GoogleCalendarClient` | type | Alias for the googleapis `calendar_v3.Calendar` instance |
| `EventInput` | type | The event body the package writes: title, optional description, `startAt`/`endAt`, `allDay`, the `labels` every write carries (`lukeOwner`, `lukeEvent`, `lukeFunction`, `lukeHash`), and `confirmed` \| `cancelled` |
| `MilestoneForSync` | type | The milestone fields the engine needs — including `publishExternally`, `visibilityFunctionIds` and `planningGroupName`, whose initials prefix the Google event title |
| `SyncContext` | type | Every database read and write the engine performs, injected as callbacks: `getOrCreateBinding`, `getMappings`, `upsertMapping` (`false` when the Luke event no longer exists), plus the brand and season codes, the instance's `ownerTag` and a `logger` for warnings |
| `GoogleCalendarBindingRecord` / `GoogleEventMappingRecord` | type | The persisted section → calendar binding, and the per-function milestone → event mapping that carries the stored `contentHash` |
| `ICalMilestone` | type | The narrower milestone shape the iCal generator consumes |
<!-- luke-docs:end:exports -->

## Key Concepts

<!-- luke-docs:start:concepts -->
- **Nothing is imported from `apps/api`, and nothing from Prisma.** The only workspace dependency is `@luke/core`; the runtime dependencies are `googleapis` and `ical-generator`. Every database read and write the sync engine needs arrives as a callback on `SyncContext`, which is what keeps the engine pure and unit-testable without a database.
- **The client is a per-process singleton, and it must be initialised first.** `createGoogleCalendarClient` stores the configuration and every other function resolves the client through an internal `getClient()` that throws when it was never called. `apps/api` re-reads the `integrations.google.*` AppConfig keys and calls it at the start of each sync run: an unchanged configuration keeps the active client and its access token, a changed one replaces it.
- **Every write is idempotent and labelled (ADR-054).** A copy's id is `googleEventIdFor(ownerTag, eventId, functionId, n)`, so a create whose answer was lost, or two syncs racing, end in one event: an insert answered 409 `duplicate` is an update of the existing id, and an id Google refuses but no longer has moves to the next generation, up to 8. Each write carries private extended properties naming its owner tag, event, function and hash. A provisioned calendar carries `luke:<ownerTag>:<seasonCalendarId>:<functionId>` in its description and counts as Luke's only when Google also reports Luke's identity as its `dataOwner` (`ownedByLuke`).
- **Skipping comes from a stored content hash, not from reading Google back.** `syncMilestone` compares `computeContentHash(milestone)` against the hash saved on the mapping and skips the calendar entirely when they match, so a re-run costs no Google write. The hash covers the group-initials prefix actually rendered into the title, so renaming a planning group is a real change and does re-sync.
- **One calendar per company function, one mapping per milestone and function.** A milestone fans out to every calendar in `visibilityFunctionIds`, and the binding for a function is provisioned on first use. Dropping a function from that list, or setting `publishExternally` to false, is a deletion the caller makes: `undesiredMappings` names the copies, and `apps/api` deletes them through one choke point.
- **The domain ACL rule has to be pinned down explicitly.** Google auto-creates a `domain:<workspaceDomain>` rule on every calendar made inside a Workspace, inherited from the org's default sharing setting, and Google applies the *most permissive* rule matching a user — so an org default of "edit" would silently override the per-user `reader` grants. `syncCalendarAcl` downgrades it to `freeBusyReader` on every call, at provisioning and on every reader reconcile; nothing changes when no domain rule exists or it is already read-only.
- **Luke manages only user-scoped `reader` rules** (and pins the domain rule). `syncCalendarAcl` never changes any other rule; it returns them in `unmanaged` for the caller to report, and leaves removing access Luke never granted to the Workspace admin. Which rules count is documented on `unmanagedRules` in `src/google/acl.ts`.
- **Requests are bounded, and `withRetry` is the only retry layer.** Every request, the token requests of both auth modes and the OAuth code exchange included, is aborted after 30 s; the googleapis client and the auth clients never retry on their own, so one call's attempts stay countable. Every Google call in `syncMilestone`, in the ACL functions and in `testGoogleConnection` runs through `withRetry`: three attempts with exponential back-off (500 ms, 1 s) on network errors and timeouts, 408, 5xx, 429 and a 403 whose reason is a rate limit. Any other 4xx, and any other error without an HTTP status (`isTransientNetworkError` from `@luke/core` decides what counts as a network failure), is rethrown immediately — a rejected request will not become valid by being sent again.
<!-- luke-docs:end:concepts -->

## Usage Example

<!-- luke-docs:start:example -->
```typescript
import {
  createGoogleCalendarClient,
  generateIcal,
  syncMilestone,
  type CalendarConfig,
  type MilestoneForSync,
  type SyncContext,
} from '@luke/calendar';

/**
 * Publishes one milestone to every Google Calendar `desiredFunctionIds` names,
 * then renders the same milestone as a downloadable iCal feed.
 */
export async function publishMilestone(
  config: CalendarConfig,
  milestone: MilestoneForSync,
  ctx: SyncContext,
): Promise<string> {
  // The singleton has to exist before any Google call. apps/api builds `config`
  // from the `integrations.google.*` AppConfig keys on every sync run.
  createGoogleCalendarClient(config);

  // Fans out over desiredFunctionIds(milestone): a no-op wherever the stored
  // content hash still matches. Copies to remove are the caller's (undesiredMappings).
  await syncMilestone(milestone, ctx);

  return generateIcal(
    [{ ...milestone, brandCode: ctx.brandCode }],
    `Luke · ${ctx.brandCode} · ${ctx.seasonCode}`,
  );
}
```
<!-- luke-docs:end:example -->
