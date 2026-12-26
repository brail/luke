# Google Calendar Integration Setup

Luke pushes season-calendar milestones to Google Calendar. The integration is
configured in AppConfig from the `Google Workspace` settings page
(`/settings/google`) by a user with `config:update`; no environment variable
configures it. It supports two authentication modes: a **service account**,
optionally impersonating a Workspace user through domain-wide delegation, or an
**OAuth user** account connected from the settings page. Luke's own UI labels
below are quoted as code, as they appear in the product, which is in Italian;
Google's are in bold.

## Choosing a mode

Use an **OAuth user** with a mailbox dedicated to Luke (for example
`luke-calendar@<domain>`): Luke then acts on that mailbox only, and the calendars
it creates belong to it. A service account that impersonates a user needs
domain-wide delegation, and delegation cannot be limited to one mailbox: it grants
the Calendar scope for every user of the domain to whoever holds the key. Without
it, impersonating a user fails with `unauthorized_client`. A service account
without impersonation needs no delegation, but the calendars then belong to the
service account, outside the Workspace.

Choose the identity before the first sync. Calendars belong to the identity that
created them: after a switch of mode, account or impersonated user, the new
identity cannot write to the calendars created under the previous one, so the sync
of their events fails, and Luke cannot move them.

## Prerequisites

- Google Cloud project with billing enabled
- The Google Workspace domain the calendars belong to
- Admin access to the Google Workspace domain, if you use domain-wide delegation

In both modes, enable the API first: Google Cloud Console → APIs & Services →
Library → search for **Google Calendar API** → Enable.

## Option A — Service account

### 1. Create a service account

1. Go to [Google Cloud Console](https://console.cloud.google.com/) → IAM & Admin → Service Accounts
2. Click **Create Service Account**
   - Name: `luke-calendar-sync`
   - Description: `Luke season calendar Google sync`
3. Click **Create and Continue** → skip optional roles → **Done**

### 2. Generate a JSON key

1. Click the service account → **Keys** tab → **Add Key** → **Create new key** → JSON
2. Download the JSON file. Keep it secure and never commit it.

### 3. Configure domain-wide delegation (optional)

Required only when Luke should act as a Workspace user rather than as the service
account itself — that is, when you set an email to impersonate in step 4.

1. Google Admin Console → Security → API Controls → Domain-wide Delegation
2. Add the service account's **Client ID** with scope:
   ```
   https://www.googleapis.com/auth/calendar
   ```

### 4. Configure Luke

On the `Google Workspace` page, choose the `Service Account (tecnico)` mode and paste
the JSON key file: the page extracts `client_email` and `private_key` from it.
Enter the Workspace domain and, optionally, the user to impersonate; turn on
`Sincronizzazione Google Calendar`; then click `Salva Configurazione`. The
private key is stored encrypted in AppConfig.

## Option B — OAuth user

1. In Google Cloud Console → APIs & Services → Credentials, create an OAuth client
   ID of type **Web application**.
2. Add the authorized redirect URI `<web origin>/api/google/oauth/callback`. The
   settings page displays the exact value for the current origin.
3. On the `Google Workspace` page, choose the `Account utente OAuth (collega virtuale)` mode,
   enter the client ID, the client secret and the Workspace domain, turn on
   `Sincronizzazione Google Calendar`, and click `Salva Configurazione`.
4. Click `Connetti account Google` and complete Google's consent screen. Luke
   requests offline access and stores the resulting refresh token, encrypted,
   together with the connected account's email. `Disconnetti` removes the token.

## Verify

Click `Test Connessione` on the settings page (`integrations.google.testConnection`,
which requires `config:read`). It uses the stored credentials to list one
calendar, and reports either success or a fixed text: what is missing (the
domain, the service-account credentials, or the OAuth connection), or why Google
refused the connection. Google's own reply is never shown; it is in the API's
`Google Workspace test connection failed` log line. The test and the sync
authenticate the same way, impersonation included: a test that reports a missing
domain-wide delegation (Google's `unauthorized_client`) means the sync fails too.

Once a sync has run, the `Stato sincronizzazione` block on the same page shows,
for each operation (`Sincronizzazione eventi`, `Lettori dei calendari`,
`Eliminazioni`, `Pulizia dei calendari`), the time of its last success and of its last failure, with the
failure's message; a stored credential Luke cannot read counts as a failure too.
An operation that has neither failed nor sent Google a request is not listed: a
sync with nothing to change sends none. A failure also notifies the
administrators in the app, at most once every 6 hours per operation, with a link
to this page.

## When the sync runs

The sync runs only when calendar sync is enabled
(`integrations.google.calendarSync.enabled`) **and** the domain and the
credentials of the selected mode are all configured. If any of them is missing,
the sync is skipped without an error. An event is synced right after it is
created, edited, rescheduled, cancelled or restored, after a template is applied
or a calendar cloned, and after its planning group is renamed (the group's
initials prefix its title). Changes arriving while a calendar's sync runs are
gathered into one more pass.

The API also sweeps every calendar 30 seconds after it starts and then every
10 minutes, after the calendar GC (below): whatever a change's own sync missed (a restart, Google unreachable,
another sync busy on the calendar, maintenance) reaches Google there. A pass skips
an event Google refuses and writes the rest; Google unreachable ends the pass, and
the event that failed is tried last next time. Each sweep creates at most 5 new
Google calendars and starts no calendar after 5 minutes: the first sweeps after an
upgrade may need several rounds to publish a large backlog. An event that needs more
new calendars than the sweep may still create gets those it may, and is published by
the sweep that completes them.

`Altre azioni` › `Sincronizza` on the calendar page (`seasonCalendar.triggerSync`,
which requires `season_calendar:sync`) runs one pass over every event of the brand
and season selected in the header. While a pass already runs for that calendar it
answers `Sincronizzazione già in corso: le modifiche saranno pubblicate a breve`.

No sync pass starts during maintenance or while a restore runs, and a pass's removals
wait until maintenance ends: `Sincronizza` is refused with the reason, the restore's own or
`Manutenzione attiva: la sincronizzazione riprende al termine`. A restore asked for
while a sync runs is refused with
`Una sincronizzazione con Google Calendar è in corso: riprova il ripristino tra qualche minuto`.

## Architecture

- **Luke is the source of truth for events**: Luke writes them to Google and
  reads them back only to audit its own copies (below). It also reads calendar permissions: the sync lists each calendar's access
  rules to keep its readers in step, and reads the domain rule to restrict it.
- **Calendar ownership** follows the identity Luke authenticates as: the service
  account, the impersonated user, or the connected OAuth account. Readers are the
  active administrators plus the active members of an active team that holds both
  the calendar's company function and its brand; users pending approval read
  nothing. They are added as `reader`, and Google emails each new reader that the
  calendar was shared with them; a pass that changes nothing sends nothing. A domain-wide
  rule is downgraded to `freeBusyReader`.
- **Reader reconcile**: the API brings every provisioned calendar's readers back
  to that rule 30 seconds after it starts and then every 10 minutes, whenever
  Google credentials are configured, even with event sync turned off. A change in
  Luke (a member leaving a team, a team losing a brand or being deactivated, a user
  deactivated or with a new address) reaches Google within 10 minutes.
  `db:harden-google-acl` runs one pass immediately. Luke changes only user-scoped
  `reader` rules: any other rule (a group, another domain, public access, a
  `writer`, a second owner) is left as it is and reported in the API log, for the
  Workspace admin to review. A Luke address that is an alias of a Google account
  already reading the calendar (Google lists the account's primary address) is
  recognised and not added again. If the same address is added on two passes in a
  row, Google did not keep it: the API log warns and the sync status shows a
  `Lettori dei calendari` failure.
- **Deleting a purged calendar** also needs only the credentials. The purge answers
  without waiting for Google: its calendars and copies are deleted right after. A
  calendar Google refuses to delete is logged by id, recorded as an `Eliminazioni`
  failure, and removed by the next calendar GC; a copy, by the next event audit. A calendar or event already gone from
  Google, deleted there by hand for example, counts as deleted: here, and when the
  sync removes an event (unpublished, or a function taken off its visibility). An
  event in a calendar Luke can no longer reach (another identity owns it) is not:
  that removal is recorded as a failure, and tried again by the next pass.
- **Removals the sync decides** (an event unpublished, or a function taken off its
  visibility) are made by the pass, after re-reading the maintenance state: under
  maintenance they wait for a later pass. Each pass that removes copies logs their
  ids and writes a system audit row `GOOGLE_EVENTS_AUTO_DELETE` with their count
  and reason (`no-longer-published`, or `audit` for what the event audit found).
- **The event audit** compares each season calendar's Google calendars with Luke
  once an hour (in a pass over all its events, such as the 10-minute sweep's), at
  every `Sincronizza`, and at every such pass while removals wait for an administrator. It lists the
  events first, then reads Luke, and acts only on events carrying this instance's
  labels: a copy of an event no longer in Luke, or a second copy of the same pair,
  is removed (as a removal the sync decides, with the same brake), and only if it
  has not changed on Google since the listing; a copy deleted by hand, or whose
  labels differ from what Luke recorded, is written again. A copy edited by hand on
  Google keeps its labels and is not detected: it is corrected when the event next
  changes in Luke. Events Luke
  did not write are left as they are; those without labels are counted in the API
  log. A calendar Google refuses to list is skipped and recorded as a
  `Sincronizzazione eventi` failure.
- **Many removals wait for an administrator.** A pass that would remove more than
  10 copies from one season calendar, or at least 3 that are more than 20% of its
  copies, removes none of them. After the next full pass (the 10-minute sweep or
  `Sincronizza`) the administrators are told
  (`Google Calendar: eliminazioni in attesa di conferma`), and the `Google Workspace`
  settings page lists the set under `Eliminazioni in attesa di conferma`;
  `Sincronizza` reports how many wait. `Conferma eliminazioni` (administrators
  only) releases the set shown, once, and its removal runs at once; a set that
  changed since it was shown is refused with
  `Le eliminazioni in attesa sono cambiate: ricarica la pagina`. The confirmation is
  audited (`GOOGLE_CLEANUP_CONFIRMED`). Held sets and confirmations live in the API
  process: after a restart the next sweep holds the set again.
- **The calendar GC** runs at every sweep, whenever Google credentials are
  configured, even with event sync turned off. It lists the calendars Luke's
  identity owns first, then reads Luke. A calendar bound to a company function is
  never deleted. When Luke's identity owns it, the GC keeps its title and token
  current: a renamed function, brand code or season code reaches the title at the
  next sweep, and a description without this instance's token (made before tokens,
  edited, or another instance's) is replaced.
  A calendar carrying this instance's token, owned by Luke's identity and bound to
  nothing is deleted when its brand and season or its function are gone, or when
  another calendar is already bound for them (a leftover of two syncs at once);
  otherwise, once two GCs in a row found it unbound, it is adopted: shared with its
  readers and bound. If the calendar bound for them is gone (below), the others
  are left alone. Each deletion is logged and audited as the system's
  (`GOOGLE_CALENDAR_AUTO_DELETE`, reason `owner-gone` or `unbound-duplicate`). More
  than 3 deletions, or at least 2 that are more than 20% of the calendars Luke owns,
  wait for an administrator as one set, `Calendari Google`, under
  `Eliminazioni in attesa di conferma`; once confirmed, the next sweep deletes them
  (within 10 minutes). A GC failure is recorded as `Pulizia dei calendari`.
- **A bound calendar that is gone**
  ([ADR-055](decisions/055-google-calendar-a-binding-whose-calendar-is-gone-is-rebound-braked.md)):
  when a bound calendar is not among Luke's, the GC asks Google for it. One that
  answers (Luke has only write access, or it was removed from the list) is only
  reported. One that answers 404 — deleted in Google, or owned by another account
  after a change of Google identity: Google answers both alike — is recreated
  once two GCs in a row found it so: the binding and its mappings go (audit
  `GOOGLE_CALENDAR_REBIND`), and the next pass makes a new calendar, shares it with
  its readers (Google emails each of them) and writes its events. More than 3, at
  least 2 that are more than 20% of the bindings, or every binding gone (a wrong
  identity or credential), wait as one set, `Calendari Google da ricreare`, for
  `Conferma` (audited `GOOGLE_REBIND_CONFIRMED`). The administrators are told why
  (`Google Calendar: calendari da ricreare`). Meanwhile the sync leaves that
  function's events alone and records one failure naming the calendar
  (`Calendario Google non raggiungibile: …`), in `Sincronizzazione eventi` and in
  `Lettori dei calendari`. An old calendar still owned by another account keeps its
  old events for whoever still reads it.
- **The GC report**: the `Pulizia dei calendari` card on the `Google Workspace`
  settings page lists, after each check, what the GC found and left unchanged:
  calendars carrying this instance's token but owned by another account, bound
  calendars Luke's identity does not own, bindings whose calendar answers but is
  not among Luke's, calendars event copies point at with no binding, and calendars Luke made
  before tokens (named `Luke • …`, owned by Luke, without a token, bound to
  nothing). It also lists the bindings whose calendar is gone, until they are
  recreated as described above. The same lists are logged when they change.
  Nothing in the other lists is removed automatically; the report lives in the API process, and the card is not shown
  after a restart until the next sweep.
- **An event deleted by hand on Google** comes back at the next event audit
  (within the hour, or at once with `Sincronizza`): Luke is the source of truth for
  what it publishes.
- **One calendar** per season calendar (brand × season) and company function,
  named `Luke • {brandCode} • {seasonCode} • {function name}`.
- **Idempotent sync** ([ADR-054](decisions/054-google-calendar-sync-owned-labelled-and-convergent.md)):
  a content hash comparison prevents redundant API calls. Each event Luke writes
  has an id derived from the instance's owner tag, the event and the function, and
  carries private properties naming them, so a lost answer or two syncs at once
  end in one event. Each calendar Luke creates carries
  `Gestito da Luke — non modificare · luke:<tag>:<calendar>:<function>` in its
  description: do not edit it. On a calendar bound to a function the next calendar
  GC writes it back; on any other, Luke no longer recognises the calendar as its
  own. A calendar counts as Luke's only when Google also reports Luke's identity
  as its owner.
- **Owner tag**: `integrations.google.ownerTag` is created by the first sync after
  the update that introduces it; the administrators are told once
  (`Google Calendar: nuovo identificativo di istanza`). The same notice at any
  other time means the tag was lost, for example by a restore, and is worth a
  look. The tag cannot be edited or deleted from the settings.
- **Retry**: each Google request times out after 30 s. Sync, reader reconcile,
  connection test and deletions retry up to three attempts with exponential
  backoff (500 ms, then 1 s) on network errors, timeouts, 408, 5xx, 429 and
  rate-limit 403 responses; other 4xx responses, and any other error without an
  HTTP status, are not retried. Deletions run at most five at a time.

## Troubleshooting

| Error | Cause | Fix |
|-------|-------|-----|
| `403 forbidden` on calendar ops | Google Calendar API not enabled | Enable Google Calendar API in Cloud Console |
| `401 unauthorized` | Invalid private key or client email, or a revoked OAuth token | Paste the JSON key again on the `Google Workspace` page, or reconnect the OAuth account |
| `unauthorized_client` | The service account impersonates a user without domain-wide delegation for the Calendar scope | Move to an OAuth user with a dedicated mailbox ([Choosing a mode](#choosing-a-mode)), or add the delegation (option A, step 3) |
