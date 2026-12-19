# Upgrading from 3.0 to 3.1

Procedure for moving a stack from `3.0.x` to `3.1.0`: the RC stack with each candidate first, then
production with the stable tag. It runs on the Docker host that serves the Portainer stacks, with
a shell there. This guide grows with the 3.1 release train: every change that asks something of
the operator adds its step here.

What 3.1 changes for the operator so far:

- **The web image carries no public address.** The browser calls the API on the page's own
  origin, so the image no longer bakes a hostname or a scheme. The GitHub repository variables
  `PUBLIC_HOSTNAME` and `RC_PUBLIC_HOSTNAME` are no longer read by 3.1; delete them only once 3.1.0
  is on `main`, whose 3.0 workflow still reads them for a hotfix. The stack's
  `NEXTAUTH_URL` takes its scheme from the optional stack variable `PUBLIC_SCHEME` (default
  `http`): nothing to set while the site is served over plain HTTP (`OPERATIONS.md`, "Release
  build variables").
- **Credentials are always stored encrypted.** Every writer now encrypts the configuration keys
  that hold a credential, but a row an earlier release stored in plaintext stays so until it is
  rewritten: step 4 encrypts those rows once.
- **A collection row's picture belongs to the row.** Replacing or removing a picture now deletes
  the row's previous file: step 2 checks that no stored picture is shared or missing first.
- **Deleting a record deletes its stored files.** Deleting a collection row or group, a specsheet
  image or a merchandising plan row removes its files after the commit, unless another record still
  names them. Files left by earlier deletes stay until step 6 sweeps them.
- **A season calendar has no status any more.** 3.1 drops the column: step 2 lists the calendars an
  earlier release archived.
- **Access changes are recorded from 3.1 on.** The first start of 3.1 writes the initial access
  snapshot to the audit log (`Fotografia iniziale degli accessi`), the state the later changes are
  read against: nothing to run. A start where it fails logs `Initial access snapshot failed` and
  serves all the same; the next start writes it.
- **A user's email is stored in one form.** 3.1 stores every address trimmed, lowercase and
  printable ASCII, and the database refuses any other. The migration rewrites existing rows and
  refuses — changing nothing, so the API container does not start — when two users (active,
  inactive or pending) would share an address once lowercased, or an address is not printable
  ASCII: step 2 lists them.
- **A rename keeps local sign-in.** Before 3.1, renaming a user left its local password filed under
  the old username, so the user could no longer sign in with it. 3.1 moves it with the rename, and
  the migration moves the ones left behind where the owner is unambiguous; step 2 lists any it
  leaves.
- **Signing out always works.** Every page offers `Esci` — error pages and the maintenance lock
  screen included — as a plain form post that needs no JavaScript, and `/logout` signs out from
  any state. When the API cannot end the sessions (maintenance, a request limit, an error), the
  browser session is cleared anyway and the login page says that other devices stay signed in
  until their sessions expire (ADR-048 (superseded by ADR-052)). Nothing to run.
- **A revocation shows at once.** Signing out everywhere, a password change, an administrator
  revoking, deactivating or deleting a user, or maintenance's forced sign-out now signs the user's
  open tabs out within about a second (ADR-052); an idle tab no longer checks its session every
  10 seconds. Nothing to run.
- **Request limits count per user.** The API's global limit counts a signed-in user's requests for
  that user — profile, token refresh and sign-out in their own lane — and only requests without a
  session per address (ADR-051). The numbers are the optional `rateLimit.global` key; without it the
  defaults apply. A refused request answers `TOO_MANY_REQUESTS` with the seconds to wait
  (`retryAfterSeconds`; the old `statusCode`/`retryAfter` body is gone). Nothing to run.
- **The NAV replicas are read again once.** The migration sets every order-portfolio and KIMO
  replica position to 0, so the first syncs after the update read those tables in full (rows are
  updated, none removed; `docs/nav-integration.md`, "Order-portfolio and KIMO replicas"). Until the
  first portfolio sync completes, the portfolio and KIMO Excel exports refuse with a text saying the
  data is not synced yet, their salesperson filters offer nobody, and the dashboard's weekly sales
  say the data is being updated: Luke no longer reads NAV directly for them (#253). With the
  portfolio's automatic sync off, press `Aggiorna ora` in `Sincronizzazione NAV` ›
  `Portafoglio Vendite` after the update; nothing else to run.
- **The KIMO report waits for a completed KIMO sync.** Its basket tables, already populated by 3.0,
  carry no completion record yet: the KIMO Excel export and its salesperson filter say the KIMO data
  is not synced yet until the first KIMO sync after the update completes (#319). With KIMO's
  automatic sync off, press `Aggiorna ora` in `Sincronizzazione NAV` › `KIMO-FASHION` after the
  update. When a replica sync keeps failing, the reports say so and ask to contact an
  administrator; a season already served stays served, with the time of its last completed sync and
  a notice that the data may be partly behind.
- **Google Calendar sync failures are visible.** The `Google Workspace` settings page shows each
  sync operation's last success and last failure, and a failure notifies the administrators. In
  production, step 5 moves the sync to a dedicated mailbox.
- **Google Calendar sync catches up by itself.** A sweep every 10 minutes publishes what a change's
  own sync missed, creating at most 5 new Google calendars per sweep, and removes the copies of
  events unpublished or taken off a function, with an audit row (`GOOGLE_EVENTS_AUTO_DELETE`). Once
  an hour it also checks Luke's copies on Google: leftovers are removed, copies deleted by hand come
  back, and the first check after the update writes Luke's labels onto events written before it. A
  set of removals too large for one calendar waits for an administrator's `Conferma eliminazioni`
  on the `Google Workspace` settings page. A restore asked for while a sync runs waits up to a
  minute for it, and is refused, to be retried a few minutes later, when the sync takes longer.
- **Google calendar titles stay current, and a gone calendar comes back.** A renamed function,
  or a changed brand or season code, reaches the calendar's title at the next sweep. A bound calendar deleted in Google,
  or no longer visible to Luke's account, is recreated after two sweeps and shared again with its
  readers (several at once wait for `Conferma`).
- **Google calendars Luke no longer uses are cleaned up.** Every sweep, Luke writes its token onto
  the calendars it made before this update, adopts a calendar a crash left unbound, and deletes one
  whose brand and season or function is gone, or that duplicates a bound one (more than 3 at once,
  or fewer on a small installation, wait for `Conferma eliminazioni`). Calendars Luke made before tokens and no longer binds are only
  listed, under `Pulizia dei calendari` on the `Google Workspace` settings page: after the update,
  read that card to see how many there are.
- **The RC calls only the outside systems its stack allows.** On an instance started with
  `LUKE_INSTANCE_ROLE=non-production`, every outbound call is refused unless its family is listed
  in `LUKE_OUTBOUND_ALLOW` (ADR-058). The RC stack sets it from `LUKE_RC_OUTBOUND_ALLOW`, default
  `storage,public-data`: before updating the RC, add in Portainer every family it really uses
  (`ldap` to sign in through the directory or test LDAPS, `mail` only with its own mail server),
  or those calls fail. Production has nothing to set and must not set the variable: 3.1 refuses to
  start with it.

## 1. Shell variables

Set these in one shell on the Docker host; every command below uses them.

```bash
STACK=luke; SUFFIX=          # production
# STACK=luke-rc; SUFFIX=-rc  # the RC stack
svc() { docker ps -q --filter "label=com.docker.compose.project=$STACK" --filter "label=com.docker.compose.service=$1$SUFFIX"; }
PG=$(svc postgres); API=$(svc api)
```

## 2. Before the update: picture keys, archived calendars and email addresses (read-only)

Both queries must return no rows. A row they list keeps its picture on 3.1 only after a decision,
taken row by row before the update: usually clearing its `pictureKey`, which leaves the row
without a picture.

```bash
docker exec -i "$PG" psql -U luke -d luke <<'SQL'
-- a picture key held by more than one row
SELECT "pictureKey", count(*) FROM collection_layout_rows
WHERE "pictureKey" IS NOT NULL GROUP BY 1 HAVING count(*) > 1;
-- a picture key with no stored file
SELECT r.id, r."pictureKey" FROM collection_layout_rows r
LEFT JOIN file_objects f ON f.bucket = 'collection-row-pictures' AND f.key = r."pictureKey"
WHERE r."pictureKey" IS NOT NULL AND f.id IS NULL;
SQL
```

This query lists the calendars an earlier release archived. A row it returns blocks nothing, but the
calendar loses its archived state and its deadline notices resume on 3.1:

```bash
docker exec -i "$PG" psql -U luke -d luke <<'SQL'
SELECT b.code AS brand, s.code AS season FROM season_calendars c
JOIN brands b ON b.id = c."brandId" JOIN seasons s ON s.id = c."seasonId"
WHERE c.status = 'ARCHIVED';
SQL
```

From the first 3.1 candidate that carries this migration on, the column is gone and the query fails
with `column c.status does not exist`: nothing is left to check.

These two queries must return no rows, on the RC and on production: the migration refuses on the
same rows. Fix a row they list by hand before the update — change one of the two addresses, or
correct the address that is not printable ASCII:

```bash
docker exec -i "$PG" psql -U luke -d luke <<'SQL'
-- an address that is not printable ASCII once trimmed
SELECT id, email FROM users WHERE btrim(email) !~ '^[!-~]+$';
-- users sharing an address once lowercased, inactive and pending included
SELECT lower(btrim(email)), array_agg(id) FROM users GROUP BY 1 HAVING count(*) > 1;
SQL
```

## 3. Backup and update

Take a backup and check that it completed (`Manutenzione` › `Backup & Restore`) — after step 2's
email fixes: a backup taken before 3.1 that still holds two addresses differing only by case, or an
address outside printable ASCII, cannot be restored on 3.1, because the restore replays the migration
and the migration refuses. Then update the stack as every release does (`README.md`, "Deployment"): its Git reference and `LUKE_VERSION`
together, then redeploy.

Once the stack runs 3.1, this query lists the local passwords the migration left under another
username, where the owner was not unambiguous (two local identities for one user, a swap between
two users). Nothing blocks, but those users cannot sign in locally until each row is resolved:

```bash
docker exec -i "$PG" psql -U luke -d luke <<'SQL'
SELECT u.id, u.username, i.id AS identity, i."providerId" FROM identities i JOIN users u ON u.id = i."userId"
WHERE i.provider = 'LOCAL' AND i."providerId" <> u.username;
SQL
```

For each user listed, keep the one local identity whose password the user knows, file it under the
username (`UPDATE identities SET "providerId" = '<username>' WHERE id = '<identity>'`) and delete the
others (`DELETE FROM identities WHERE id = '<identity>'`, which removes their password too). A swap
needs a temporary name for one of the two. Then run the query again: it returns no rows.

## 4. After the update: encrypt the stored credentials

Inside the API container, which holds the master key the rows are encrypted with. The dry run
lists the rows it would encrypt, by key; the second command encrypts them, one audit row per key.

```bash
docker exec "$API" node dist-scripts/scripts/encrypt-secret-config.js --dry-run
docker exec "$API" node dist-scripts/scripts/encrypt-secret-config.js
```

It prints keys and counts, never a value, and a second run finds nothing. It refuses, writing
nothing, when the container has no master key file or the key decrypts none of the rows already
encrypted. It exits 1 when a row needs attention: a value its schema refuses, a row changed while
it ran, or a write that failed; fix the row or re-run. Run it again after restoring a backup taken
before this step.

## 5. After the update, production only: the Google Calendar identity

Skip this step on the RC stack: it is a copy of production with real addresses, and never
connects the Google mailbox.

If the sync impersonates a user through a service account without domain-wide delegation, every
event change fails with `unauthorized_client`, and the events stay out of Google. Move it to an
OAuth user with a mailbox dedicated to Luke
([Choosing a mode](google-calendar-setup.md#choosing-a-mode)). On the `Google Workspace` page:

1. Turn off `Sincronizzazione Google Calendar` and click `Salva Configurazione`.
2. Still in the service-account mode, clear `Impersonazione utente (DWD — opzionale)` and save:
   the other mode leaves the service-account fields stored, and a later switch back would
   impersonate again.
3. Choose `Account utente OAuth (collega virtuale)`, enter the OAuth client ID and secret
   ([Option B](google-calendar-setup.md#option-b--oauth-user)) and save.
4. Click `Connetti account Google` and sign in as the dedicated mailbox.
5. Click `Test Connessione`: it must succeed.
6. Turn on `Sincronizzazione Google Calendar` and save.
7. Push the events the failing sync left behind: on the calendar page, select each brand and
   season with events to publish in the header and run `Altre azioni` › `Sincronizza`, which syncs
   every event of that season. A message with failures (`falliti`) means part of it did not reach
   Google; `Stato sincronizzazione` on the `Google Workspace` page shows the error.
   `Sincronizzazione già in corso: le modifiche saranno pubblicate a breve` means a pass is already
   running for that season. The sweep publishes the rest by itself, at most 5 new calendars every
   10 minutes: with a new mailbox every calendar is new, so a large backlog takes several sweeps.
   If the service account had already made calendars, the new mailbox cannot see them: after two
   sweeps (about 20 minutes) the `Google Workspace` page lists them under
   `Calendari Google da ricreare` in `Eliminazioni in attesa di conferma`. Click `Conferma`: Luke
   makes new calendars in the mailbox and shares them with their readers, who get Google's share
   email ([ADR-055](decisions/055-google-calendar-a-binding-whose-calendar-is-gone-is-rebound-braked.md)).
   The old calendars stay in the readers' lists with their old events until removed by hand.
8. Check that the calendars (`Luke • <brand> • <season> • <function>`) appear in the dedicated
   mailbox's Google Calendar, and that `Stato sincronizzazione` shows a success for
   `Sincronizzazione eventi`.

## 6. After the update: stored files no record names

Inside the API container. The first command reports, per image bucket, the files no record names
that are older than 24 hours, with sample keys, and writes nothing; read it, then the second deletes
them, with their `FileObject` rows and audit entries (`OPERATIONS.md`, "Sweeping stored files no
record names").

```bash
docker exec "$API" node dist-scripts/scripts/sweep-stored-files.js
docker exec "$API" node dist-scripts/scripts/sweep-stored-files.js --apply
```

It exits 1 while an orphan is left: after the report, when it found some; after `--apply`, when a
delete failed (the log names it). The revisions bucket is never swept.

## 7. Rollback

- 3.1 adds database migrations: going back to 3.0 means restoring the database from the backup of
  step 3 as well as the stack's Git reference and `LUKE_VERSION`, as in
  [the 2.1.6 → 3.0 upgrade](upgrade-2.1-to-3.0.md#10-rollback). Between two 3.1 candidates, a
  later candidate's migrations stay applied (`docker-compose.rc.yml`, header).
- Keep the master key (`luke_api_data` volume): never decrypt the rows back to plaintext. A 3.0
  image may store a credential in plaintext again.
- Roll back the API and the web together.
- After the switch to HTTPS, a web image older than `3.1.0-rc.1` brings mixed content back: it
  bakes `http://<hostname>`.
