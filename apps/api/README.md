# apps/api — Luke Backend

<!-- luke-docs:start:overview -->
Luke's backend: Fastify + tRPC + Prisma on PostgreSQL. It serves every tRPC procedure behind the dashboard — collection layout, pricing, milestone calendar, NAV sales statistics, user and company management — on the `/trpc` endpoint, plus the plain HTTP health and readiness probes documented below. It also owns the cross-cutting controls: granular `Resource:Action` RBAC, an audit log on every mutation, local/LDAP authentication selected by `auth.strategy` in AppConfig, and the security baseline (Helmet headers, per-IP and per-account rate limiting, HKDF-SHA256 derived secrets, multi-layer `tokenVersion` session revocation).
<!-- luke-docs:end:overview -->

## LDAP resilience and authentication fallback

`src/lib/ldapClient.ts` owns the resilient LDAP client; its settings come from
`auth.ldap.resilience.*` in AppConfig.

An operation is retried with exponential backoff only while a retry can change
its outcome: a network failure (a refused or reset connection, an unreachable
network, a DNS lookup that may succeed later, a timeout), or the directory
answering `busy` (51) or `unavailable` (52). Any other LDAP result — a rejected
password, a missing entry, an exceeded time limit — is an answer and is final.
Any other failure — a refused certificate, an unknown host, a local error — ends
as no usable answer after one attempt. A network failure is told by its Node
error code; ldapts's own connection failures carry none and are told by their
wording, which `test/ldap.resilience.spec.ts` pins against the installed
version. A search filter is parsed before anything is sent.

The circuit breaker guards one step: the service-account bind that opens every
login. That bind carries nothing about the person logging in, so nothing a
caller types can move the breaker; the search, the user's own bind and the group
lookup are never counted, in either direction. With the defaults in
`APP_CONFIG_DEFAULTS` (`packages/core/src/schemas/config.ts`) it opens after five consecutive service
binds without a usable answer, and a service bind the directory answers — a
refusal included — zeroes the count. While it is open a login is refused before
any connection. After the ten-second cooldown it is half-open: one login at a
time is let through as a probe and every other is refused;
`halfOpenMaxAttempts` probes the directory answers — a refusal included — close
it (one by default), and a probe without a usable answer reopens it. There is one breaker per directory URL for
the whole process, shared by the client every login creates.

Two consequences of guarding that step alone:

- **The service account is a setup requirement.** Without both a bind DN and a
  bind password the directory is searched anonymously, the first thing sent
  already carries the username, and there is nothing for the breaker to guard:
  it never opens, during an outage every login waits out its own timeouts, and
  the outage is answered as wrong credentials (see the table below).
- A failure past the service bind — the bind answered, the search hanging —
  leaves the breaker closed. Each login waits out its own timeouts.

| Condition | Client behavior |
|-----------|-----------------|
| Circuit open and cooldown not elapsed, or half-open with a probe in flight | `SERVICE_UNAVAILABLE` (`LdapUnavailableError`), nothing sent |
| Invalid credentials during a bind (49) | `UNAUTHORIZED`, without retry |
| Any other directory result except 51 and 52 | The ldapts error, without retry |
| A search filter that does not parse | `BAD_REQUEST`, before anything is sent |
| No answer, or 51/52, on every attempt | `SERVICE_UNAVAILABLE` (`LdapUnavailableError`), the last error as its cause |
| Any other failure (a refused certificate, an unknown host, a local error) | `SERVICE_UNAVAILABLE` (`LdapUnavailableError`) after one attempt, the error as its cause |

**TLS.** Every ldapts client — sign-in, readiness and the two settings tests —
is built from `ldapClientOptions` (`src/lib/ldapTls.ts`; Semgrep
`luke-ldap-client-options`). Over `ldaps://` the server's certificate is always
verified, `rejectUnauthorized: true` set explicitly so
`NODE_TLS_REJECT_UNAUTHORIZED` cannot turn it off, and the host name in the URL
must match the certificate. A directory whose certificate no public CA issued
(self-signed, or from an enterprise CA) is trusted through
`auth.ldap.trustedCertificates`: PEM certificates, in addition to the public
CAs, each parsed as X.509 before it is stored. Over `ldap://` no TLS option is
passed and a stored certificate is not used. A TLS failure of the service bind
counts toward the breaker like any other unusable answer; the settings tests
name an untrusted certificate, a host name mismatch and an expired one with
fixed texts.

`src/services/auth.service.ts` selects `local-only`, `ldap-only`, `local-first`
or `ldap-first` using `auth.strategy`. `src/lib/ldapAuth.ts` runs the LDAP half
of a login, and what it does with a failure depends on whether the username has
been sent to the directory yet:

| Where the LDAP login stopped | `authenticateViaLdap` | Public answer when nobody is authenticated | Signed-in answer (`me.changeEmail`) | Audit `reason` |
|------------------------------|-----------------------|--------------------------------------------|-------------------------------------|----------------|
| Before the username is sent: incomplete configuration, a stored value that does not decrypt, breaker open, service-account bind refused or left without an answer | throws | `UNAUTHORIZED` | `SERVICE_UNAVAILABLE` | `ldap_unavailable` |
| From the search on: no entry, a search or user bind the directory refused | returns a refusal | `UNAUTHORIZED` | `UNAUTHORIZED` | `invalid_credentials` |
| From the search on: a search or user bind left without a usable answer, a search filter that does not parse | returns a refusal | `UNAUTHORIZED` | `SERVICE_UNAVAILABLE` | `ldap_unavailable` |
| LDAP disabled | returns a refusal | `UNAUTHORIZED` | `UNAUTHORIZED` | `invalid_credentials` |
| After the directory verified the password: the username, in any case, belongs to a deactivated account, or to an account without this LDAP identity, which is never linked to it | returns a refusal | `UNAUTHORIZED` | `UNAUTHORIZED` | `account_refused` |
| After the directory verified the password, at a first sign-in: the entry's `mail` already belongs to another account, never linked by address | returns a refusal (with the holder's id) | `FORBIDDEN`, marker `LDAP_EMAIL_IN_USE` (the login page shows `LDAP_EMAIL_IN_USE_MESSAGE`) | `FORBIDDEN`, marker `LDAP_EMAIL_IN_USE` | `email_in_use`, metadata `emailHolderId` |
| After the directory verified the password: the user record could not be written | throws `LdapUserNotWrittenError` | `SERVICE_UNAVAILABLE` | `SERVICE_UNAVAILABLE` | `ldap_unavailable` |

A caller with no session is told nothing about the application's state before
the password is proven: every public `UNAUTHORIZED` above is one answer, the
same text (`SIGN_IN_REFUSED_MESSAGE` in `@luke/core`) for a wrong password, an
unknown user, a full per-account bucket and an LDAP outage, and the audit row
records, with its `errorCode`, what it was. Only the last row needs the
password, so only it is answered `SERVICE_UNAVAILABLE` in public among the LDAP
cases; outside them, no valid strategy stored is answered the same for every
account. Every `SERVICE_UNAVAILABLE` here carries `data.unavailableReason:
'auth_unavailable'` (`ServiceUnavailableError` in `src/lib/error.ts`), whose
text the web shows. A signed-in
user re-proving their own password (`verifyCredentials` in `signedIn` mode) is
told what went wrong; `me.changeEmail` refuses an LDAP account before the proof,
so that column applies to an account whose password reaches the directory
through a strategy's fallback. When nobody was authenticated because of an
`ldap_unavailable`, the administrators get an in-app notice, at most once per
six hours (`notifyDeduped`, key `auth.ldap_unavailable`).

Every failure, thrown or returned, counts as no LDAP login, so each strategy's
local fallback applies first: under `ldap-first` and `local-first` a user with a
LOCAL credential and the right password logs in while LDAP is down, and the
table describes the answer only when nobody was authenticated. This is not a
guarantee that local fallback happens only during an LDAP outage. Local fallback
still requires an active Luke account, a LOCAL identity with a stored credential
and a valid local password. Disabling only the directory account does not
necessarily disable that local access path.

A bind proves a password only if it is a simple bind of a named entry: an empty
password is refused before anything is sent, and an entry whose DN is empty or
is the name of a SASL mechanism is never bound as. The group lookup decides only
the role of a user created at first login, so its failure — or that of the
service-account rebind before it — does not fail the login.

On the web side the answers given once the password is proven reach the login
page as the `code` of the Auth.js sign-in result, thrown by
`apps/web/src/lib/loginAuthorize.ts`: `pending` and `pending_email`,
`email_unverified`, `maintenance` (the `MAINTENANCE_ACTIVE` marker), and
`unavailable` (the last row above). `throttled`, for a request limit — the
caller's own per-IP bucket or the global limiter (ADR-051) — is written by the route wrapper (`app/api/auth/[...nextauth]/route.ts`,
through `throttledSignIn` in `lib/loginThrottleContext.ts`) together with the
`429`; the page shows it, like `credentials`, with `SIGN_IN_REFUSED_MESSAGE`.

Under `ldap-only` the directory decides every login, with one exception: once
LDAP has not authenticated them, an administrator with a LOCAL credential can
log in with it. The `AUTH_LOGIN` row records it as `provider: 'local'` with
`strategy: 'ldap-only'`, and the administrators get an in-app notification (best
effort: muted for whoever turned the category off). There is no condition on why
LDAP refused, because a directory answering from the wrong subtree cannot be
told from an unknown user. Nobody else has a local path: a non-administrator's
correct local password is refused as a wrong one would be, before any check that
could answer differently, and audited as `local_login_not_allowed` — a reason that
replaces the LDAP one, while the row keeps its `errorCode`.

What this costs: under `ldap-only` a local administrator password is always a
live login path, for every administrator who has one — the seeded account, one
given local access on purpose, a local account later promoted — and nothing done
in the directory revokes it. LDAP provisioning creates no LOCAL credential.

**Setup requirement.** Before choosing `ldap-only`, make sure at least one
administrator can log in locally: active, approved, with a verified email when
`auth.requireEmailVerification` is on, and a local password somebody knows. A
forced local access writes no password: it counts once its reset link has been
used, which creates the credential. The strategy
save of the LDAP settings page (`integrations.auth.saveStrategy`) refuses
`ldap-only` with LDAP disabled, and when no administrator is active, approved,
verified where required and holds a LOCAL credential under their current
username; the LDAP connection save refuses turning LDAP off under `ldap-only`.
Both checks run in the save's own
transaction under the last-admin lock (`saveAuthConfig`), the only application
writer of `auth.strategy` and `auth.ldap.enabled`: Maintenance → Config refuses
both keys. A change that can take an administrator out of that count (address,
verification, local access, role, state, username) waits for the lock and is
not refused, so the check holds when the strategy is saved, not later.

While LDAP authenticates nobody and no such administrator exists, nobody can get
in. Changing the `auth.strategy` row in the database (it is read on every login)
restores the local fallback to the users who hold a LOCAL credential, but gives
nobody a password: that is what the command below is for.

## Recovering administrator access

When no administrator can sign in, `db:grant-local-access` issues a single-use
password-reset link for one named administrator, from a shell in the API
container. It is also how a new installation gets its first password: the seed
creates the `admin` account with no password. On a new installation `app.baseUrl`
still holds `http://localhost:3000`: set it first, or open the printed path on the
installation's own HTTPS address.

```bash
node dist-scripts/scripts/grant-local-access.js --username <administrator> --dry-run
node dist-scripts/scripts/grant-local-access.js --username <administrator>
```

It prints the target database (host, port, name — never credentials), the
account it found, the application origin the link points to and what issuing
it does, then asks for the username to be typed back; `--yes` replaces that
confirmation in a non-interactive run, and without a terminal and without
`--yes` it refuses. `--dry-run` runs every check and writes nothing.

**The link is a credential.** Whoever opens it first sets that administrator's
password, so whoever can read the terminal output — scrollback, a recorded
console session, a shared screen — can take the account. It is printed once,
on standard output, and nowhere else: not in the logs, the audit row or the
notification. Open it directly, over HTTPS, and clear the terminal afterwards.
It works once, for 30 minutes. When `app.baseUrl` is not stored, or is not an
http(s) URL, only the path is printed, to be opened on the application's host.

What it does, in one transaction with its audit row: it creates the LOCAL
identity if the account has none (no password: the link creates it), deletes the
account's other reset tokens — every reset link sent before stops working, even
if the new one is never used — and issues the new one. The password and the open
sessions change only when the link is used, through the normal reset page,
which applies the password policy and signs out every session. Under `ldap-only`
the administrator then signs in through the break-glass path above; under the
other strategies, through the local one. Every issuance writes a
`USER_LOCAL_ACCESS_FORCED` row (`source: 'cli'`) and notifies the administrators
in-app — best effort: muted for whoever turned the category off, and a failed
notification is only reported on standard error.

What it never does: create an administrator, change a role, reactivate, approve
or verify; the seed does not reactivate an account either. It refuses an unknown
username, a non-administrator, a deactivated account, and a LOCAL identity it
cannot use (left under an old username by a rename, or belonging to another
account). An account pending approval, or with
an unverified email while `auth.requireEmailVerification` is on, is refused
unless `--anyway` is given; the link is then issued, but the sign-in keeps being
refused until that state is changed. A deactivated account must be reactivated
before the command will run at all; approval and verification can be changed
before or after. Each is a decision of its own, made in the database and
recorded nowhere else:

```sql
UPDATE users SET "isActive" = true WHERE username = '<administrator>';
UPDATE users SET "pendingApproval" = false WHERE username = '<administrator>';
UPDATE users SET "emailVerifiedAt" = now() WHERE username = '<administrator>';
```

## Password reset and email verification audit events

These action names are recorded for the password-reset and email-verification
flows, by the authentication service (`src/services/auth.service.ts`) unless the
table names another emitter:

| Action | Flow |
|--------|------|
| `PASSWORD_RESET_REQUESTED` | Password-reset requests |
| `PASSWORD_CHANGED` | Password-reset confirmation |
| `EMAIL_VERIFICATION_SENT` | Email-verification requests; emitted by `src/lib/emailHelpers.ts` |
| `EMAIL_VERIFIED` | Email-verification confirmation |
| `USER_LOCAL_ACCESS_FORCED` | A reset link issued to give an account local access. Written by `users.forceLocalAccess` (success and failure), and by `db:grant-local-access` (`source: 'cli'`) only for a link it issued: a refusal, a dry run or a rolled-back attempt writes no row |

These names do not imply success: inspect the audit row's `result` and available
metadata, such as `reason`. Failure paths also use these actions, with two
exceptions: a wrong password on `auth.resendVerification` is recorded as
`AUTH_LOGIN_FAILED`, like a failed login, and its refusal of an address already
verified writes no row. A generic
success response to a password-reset request does not prove that an email was
sent; the service deliberately avoids disclosing whether the account exists.

## Access audit and retention

Every change to who can reach what records its before and after, written in the
same transaction as the change, so the change is not saved without its row:

| Action | Written by | Metadata |
|--------|-----------|----------|
| `USER_ACCESS_CHANGED` | `users.create`, `users.update` (when the role or active state changes), `users.softDelete` (when the user was active), `users.approvePending`, LDAP provisioning at a first login (no actor) | `oldRole`/`newRole`, `oldIsActive`/`newIsActive`, `oldPendingApproval`/`newPendingApproval` — only what changed; a creation has only the `new*` keys |
| `COMPANY_TEAM_CREATED` | `company.team.create` | `name`, `functionId`, `brandIds`, `isActive` |
| `COMPANY_TEAM_UPDATED` | `company.team.update` | `oldBrandIds`/`newBrandIds`, `oldIsActive`/`newIsActive` — only what changed |
| `COMPANY_TEAM_DELETED` | `company.team.delete` | `functionId`, `brandIds`, and `userIds`: the members whose access the deletion ends |
| `COMPANY_TEAM_MEMBER_ADDED` / `_REMOVED` | `company.team.addMembers` / `removeMembers`, `users.approvePending` | `teamId`, `userId`; `role` when added |
| `COMPANY_TEAM_MEMBER_ROLE_UPDATED` | `company.team.updateMemberRole` | `teamId`, `userId`, `oldRole`, `newRole` |
| `CALENDAR_EVENT_USER_VISIBILITY_GRANTED` / `_REVOKED` | `seasonCalendar.createMilestone` / `updateMilestone` with `grantUserIds` / `revokeUserIds` (#256), in the save's transaction — only the shares really created or removed | `eventId`, `userId`; `confirmedHidesFromCaller` on `_REVOKED` when the saver removes their own share past the #199 prompt |
| `CALENDAR_EVENT_VISIBILITY_CHANGED` | `seasonCalendar.createMilestone`, `updateMilestone` (when the set changes), `applyTemplate` and `cloneFromBrandSeason` (per event created with functions), `deleteMilestone(s)` (per event deleted) | `oldVisibilityFunctionIds`/`newVisibilityFunctionIds`, sorted; `eventDeleted` on a deletion, which also ends the event's per-person shares |
| `SECTION_ACCESS_UPDATED` | `sectionAccess.set`, `users.approvePending` (one per override); target `UserSectionAccess` `${userId}:${section}` | `targetUserId`, `section`, `enabled` (`null`: the override was removed) |
| `CONFIG_UPSERT` on `rbac.sectionAccessDefaults` | `sectionAccess.setRoleDefaults` | `sectionAccessDefaults`: the whole stored map |
| `CONFIG_UPSERT` on `app.sections.disabled` | `config.set` / `update` / `importJson`, through `saveSectionsDisabled` | `sectionsDisabled`: the whole list |
| `CONFIG_UPSERT` on `auth.strategy` | `integrations.auth.saveStrategy`; a refused `ldap-only` is a FAILURE row | `key`, `strategy`, `errorCode` on a refusal |
| `CONFIG_DELETE` | `config.delete`, through `deleteConfig`; target the key | `key` |

These actions are in `CRITICAL_AUDIT_ACTIONS` (`src/lib/auditLog.ts`): the
retention sweep keeps them for `auditLog.criticalRetentionDays` instead of
`auditLog.retentionDays`. `USER_CREATE`, `USER_DELETE` and `USER_APPROVED` keep the
default retention: the access change each makes is in the rows above. A row is
written through the `tx` option of `logAudit` or `logAuditMany` (several rows in
one insert); the Semgrep rule `luke-audit-row-transaction` refuses either inside a
`$transaction` callback without it. A row written through `tx` that cannot be stored
fails the transaction, whatever its action: the change it records is not committed
and the caller gets the error (#304). Outside a transaction only a critical or
`required` row does.

The initial access snapshot (`src/lib/accessSnapshot.ts`) is the state these rows are folded
over: one `ACCESS_SNAPSHOT` row per user, team, membership, per-person share, event with functions
and section override, and one per section config key, each with the target and metadata of the
row that creates it (`newRole`/`newIsActive`/`newPendingApproval` for a user; the section
defaults resolved over the static table, and the kill switch, as the application reads them), no
actor, one transaction. It is
written at start-up while no `ACCESS_SNAPSHOT` row exists — the first start of 3.1.0, a fresh
install — and again after retention or a restore removed it, since the history before it is gone
with it. A failure is logged (`Initial access snapshot failed`) and retried at the next start.
An answer for a date needs the snapshot and every change since: once retention removes either, the
dates before the next snapshot are out of reach (a grant history of its own is #221).

A reader folds the configuration rows by key: an absent key is its default
(`APP_CONFIG_DEFAULTS`, and the static section defaults for
`rbac.sectionAccessDefaults`), and `CONFIG_DELETE` returns the key to it. Rows
written before 3.1.0 have other shapes (a kill switch cut to 32 characters, no
target on a delete, an override keyed by its row) and are not folded.

Not covered: the seed and `db:*` scripts (the RBAC migration scripts included), a
backup restore (it replaces the whole database, and has its own critical row,
`BACKUP_RESTORE`), a user's hard delete removing their section overrides by cascade
(its own row, `USER_HARD_DELETE`), a brand purge removing team brand scopes by cascade (the purge has
its own row, `BRAND_PURGE`), and a purge deleting a brand's or season's calendar
events (`BRAND_PURGE` / `SEASON_PURGE`).

## Transactional email

`src/lib/mailer.ts` sends three kinds of mail with the SMTP settings in
AppConfig: a password-reset link, an email-verification link and the approval
notice of a pending LDAP account. Each body is a plain-text template in
`src/templates/` (`reset.txt`, `verify.txt`, `approved.txt`) plus a branded HTML
version built in `mailer.ts`. The maintenance notices (scheduled and ended) and
the daily calendar digest go through the same `sendEmail` / `sendBulkEmail`,
with bodies built in code.

- **Password reset** — for an active account with a usable LOCAL identity.
  `auth.requestPasswordReset` answers the same generic message at once, whether
  or not the address exists, and issues and sends the link in the background
  ([OPERATIONS.md — Buckets](../../OPERATIONS.md#buckets): its two rate limits). The link
  `{app.baseUrl}/auth/reset?token=…` works once, for 30 minutes; using it sets
  the password (creating the local credential if the account has none), signs
  out every session and makes any other reset link of the account stop working,
  as a password change from the profile, or by an administrator, does. A new
  request, or an admin's forced local access, revokes the earlier links: only the
  newest works.
- **Email verification** — any active account with a real, unverified address
  can get a link: a signed-in user for their own address
  (`auth.requestEmailVerification`), an administrator for any user
  (`auth.requestEmailVerificationAdmin`), and a login refused for an unverified
  email, with the password just entered (`auth.resendVerification`). The link
  `{app.baseUrl}/auth/verify?token=…` works once, for 24 hours, and issuing one
  deletes the account's earlier verification links. A link is also mailed
  automatically after `me.changeEmail` and `auth.submitPendingEmail`, and on an
  LDAP sign-in that creates the account or changes its address from a directory
  entry that carries a real address. An
  administrator creating a user sends nothing.
- **Tokens** — 32 random bytes, mailed as 64 hex characters; only their SHA-256
  hash is stored (`UserToken`). A used token is deleted; an expired one is
  refused but stays in the table.
- **Address change** — changing an account's address (`me.changeEmail`, which
  asks for the current password and refuses an LDAP account,
  `auth.submitPendingEmail`, an administrator's `users.update`, or the LDAP
  sign-in realignment) deletes every pending reset and verification
  link of the account, in the same transaction. A link is issued for the address
  the account holds when it is written, and a reset requested for an address the
  account no longer holds sends nothing.
- **Required verification** — with `auth.requireEmailVerification` set to
  `true`, a local login with an unverified address is refused and the login
  page offers a new link. LDAP logins are not subject to it. The key defaults to
  `false`; a stored value the registry refuses, or one that does not decrypt, is
  read as `true` and logged as a warning.

SMTP keys: `smtp.host`, `smtp.port` (default `587`; a stored value the registry
refuses is refused, not replaced), `smtp.secure` (TLS from the first byte
when `true`, STARTTLS otherwise), `smtp.user`, `smtp.pass` (stored encrypted)
and `smtp.from`; every link starts with `app.baseUrl`, whose default — and
seeded value — is `http://localhost:3000`, so set the public origin before
relying on email links. They are set on the mail
settings page (`integrations.mail.*`), which can also send a test email — to
the address given, or to `smtp.from` when none is. Rate limits on these flows
are in [OPERATIONS.md — Buckets](../../OPERATIONS.md#buckets). Deliverability
depends on the sending domain's SPF, DKIM and DMARC records, an operator task.

## User provisioning and administrator protections

An LDAP login creates the Luke user on first sign-in and, on every later one,
updates `firstName` and `lastName` from the directory (`src/lib/ldapAuth.ts`)
and moves the stored email to the entry's valid `mail` when it differs
(`realignEmail`): unverified, the reset and verification links revoked and an
`EMAIL_CHANGED` row (`actorId` null, reason `ldap_sync`) written in one
transaction under the last-admin lock, the verification link mailed after the
commit (a failed send changes nothing). An address another account holds is not
taken: the stored one stays, a FAILURE row (`ldap_sync_email_in_use`) is
written and the sign-in goes on. An entry without a valid `mail` leaves the
stored address alone. The role is never overwritten after creation. The account
is found by its LDAP identity, compared without case (the directory binds `Alice`
and `alice` as one person, #266); among accounts left differing only in case the
exact one wins. It creates the account only when no Luke account holds the
username in any case: an existing account without that LDAP identity, or a
deactivated one, is refused (`account_refused`) and never linked. First sign-ins
in different cases serialize on a transaction-scoped advisory lock on
`lower(username)`. A directory `mail` another account holds is never linked: the
first sign-in is refused (`email_in_use`, table above); an address Luke makes
itself (`<username>@ldap.local`) that is already held becomes
`ldap-<uuid>@ldap.local`. `users.approvePending` refuses a pending user whose
address is still synthetic (`PRECONDITION_FAILED`): the user gives one from the
pending screen, an administrator gives one in the approval itself (`email`,
`*:*`; an `EMAIL_CHANGED` row with reason `admin_approval`, the verification
link mailed after the commit), or the request is rejected. The approval never
replaces an address the user already gave. For an LDAP account `users.update` refuses changes to the fields the
directory owns — username, first and last name, password (`getLockedFields` in
`@luke/core`, with `resolveEffectiveProvider`: an external identity wins over
LOCAL whatever the row order). An administrator may still set an LDAP account's
email, for a directory without mail, which a later sign-in rewrites when the
directory has one; on the user's own profile it is locked too
(`getSelfLockedFields`: `me.changeEmail` answers `FORBIDDEN` before any password
proof). There is no separate sync job.

`users.*` refuses, for the caller's own account: deactivating it (update or
soft delete), changing its role, setting its password through the admin path
(`me.changePassword` is the route, and it asks for the current password) and
deleting it permanently. Demoting, deactivating or deleting an administrator is
refused when it would leave no active, approved administrator able to reach user
management (`assertNotLastAdminWithSettingsAccess` in `src/lib/lastAdminGuard.ts`,
serialized by an advisory lock). An administrator still pending approval cannot
sign in, so it does not count, and removing one is not refused.

The same definition chooses every other set of users by state — the recipients
of a broadcast, a count, the candidates a picker offers: `APPROVED_USER_WHERE`
and `APPROVED_ADMIN_WHERE` in `src/lib/approvedUsers.ts`, active and not pending
approval. Semgrep rule `luke-user-selection-approved` refuses the filter written
inline in such a query.

## Security headers

`src/lib/helmet.ts` is the single Helmet configuration; `server.ts` applies it
with the environment name derived from `NODE_ENV` (`development`, `production`,
anything else `test`).

| Header | Value | Development | Test | Production |
| --- | --- | --- | --- | --- |
| `X-Content-Type-Options` | `nosniff` | ✅ | ✅ | ✅ |
| `Referrer-Policy` | `no-referrer` | ✅ | ✅ | ✅ |
| `X-DNS-Prefetch-Control` | `off` | ✅ | ✅ | ✅ |
| `X-Frame-Options` | `DENY` | ✅ | ✅ | ✅ |
| `Content-Security-Policy` | `default-src 'none'; frame-ancestors 'none'; base-uri 'none'` | ❌ | ✅ | ✅ |
| `Strict-Transport-Security` | `max-age=15552000` (180 days, no subdomains: the RC is served on one of production's) | ❌ | ❌ | ✅ |

The CSP is the minimal one for a JSON-only API. `test/security.headers.spec.ts`
pins the test-environment set — the base headers, the CSP, no HSTS — and a
snapshot of the configuration. It builds its own Fastify instance with
`buildHelmetConfig('test')` (`test/helpers.ts`), so it proves that configuration,
not the development or production one, and not its wiring in `server.ts`:

```bash
pnpm --filter @luke/api test security.headers.spec.ts
```

## Running the API locally

```bash
pnpm --filter @luke/api dev     # tsx watch, reads apps/api/.env
pnpm --filter @luke/api test    # unit tests
pnpm --filter @luke/api build   # dist/ and dist-scripts/ (never while pnpm dev runs)
```

**Set `NODE_ENV=development` in `apps/api/.env` yourself.** The `dev` script is
`tsx watch --env-file=.env --import ./src/instrument.ts`; nothing sets the variable for you, `apps/api/.env`
is gitignored, and `isDevelopment()` compares with `'development'` exactly. Left
unset, the local API runs as neither development nor production: CSP on, `info`
logs without pino-pretty, and the global rate limits at their production values
(100 requests per minute per address, 300 per user) with no loopback exemption. The symptom is not a clear error but sporadic 429s,
which the browser shows as failed requests and the end-to-end suite as failed
logins.

## Health and readiness

| Endpoint | Answers | Used by |
| --- | --- | --- |
| `/healthz` | `200` with `{ status, timestamp }`; checks nothing | the API container healthcheck in `docker-compose.prod.yml` and `docker-compose.rc.yml`, the health Docker and Portainer report — keep it |
| `/livez` | `200` while the process runs | liveness, for an orchestrator that wants one |
| `/readyz` | `200` when every readiness check passes, `503` otherwise | readiness |
| `/api/health` | `200` with status, timestamp and uptime; no version or environment, as no route answers them before sign-in | manual checks |
| `/` | discovery payload listing the endpoints | — |

`/readyz` runs its checks in parallel (`src/observability/readiness.ts`):
`database` (a `SELECT 1`), `secrets` (derives `api.jwt`) and `ldap` (a
connection when LDAP is enabled; skipped, `ok`, when LDAP is disabled or the
instance may not call LDAP, ADR-058). The response carries each
check's status, `ok` or `failed`; a failed check's reason goes to the API log
(`Readiness check failed`), never to the response:

```json
{
  "status": "ready",
  "timestamp": "2026-01-01T00:00:00.000Z",
  "checks": { "database": "ok", "secrets": "ok", "ldap": "ok" }
}
```

The secrets check fails only when secret derivation fails. It does **not** detect
a missing or replaced master key: `getMasterKey` creates a new key when the file
is absent, and the probe derives `api.jwt` without being able to tell one key
from another. See [ADR-020](../../docs/decisions/020-master-key-scope-and-rotation-limits.md).

### Bootstrap fail-fast

The process exits with code 1 when any of these fails at startup:

1. `initInstance` when `server.ts` loads — `LUKE_INSTANCE_ROLE` other than
   `production` or `non-production`, or `LUKE_OUTBOUND_ALLOW` malformed, or set on
   production (`src/lib/instanceRole.ts`, ADR-058);
2. `createTrustProxy` while the Fastify instance is built — in production,
   `LUKE_TRUSTED_PROXY_CIDR` missing or invalid;
3. `assertEnvPolicy()` — in production, a forbidden variable in the environment
   (see the environment table below), or `NODE_TLS_REJECT_UNAUTHORIZED=0`;
4. `checkBootstrapDependencies` — `prisma.$connect()`, `validateMasterKey()` and
   `deriveSecret('api.jwt')`;
5. `validateCriticalConfig` — in production, a key in `CRITICAL_CONFIG_KEYS`
   missing or invalid (elsewhere it logs a warning).

**Known limit — this is not a guarantee that the master key is the expected one.**
`validateMasterKey()` only checks that the key file is 32 bytes, and when the
file is **absent** `getMasterKey()` creates a new one, so the check passes. A lost
or replaced master key therefore does not stop startup here; it surfaces later as
decryption failures at the point of use, or at boot only when a key listed in
`CRITICAL_CONFIG_KEYS` is itself stored encrypted, since `validateCriticalConfig`
reads those through the decrypting reader. See
[ADR-020](../../docs/decisions/020-master-key-scope-and-rotation-limits.md).

## Raw HTTP routes

Besides `/trpc` and the probes, the API registers plain Fastify routes for
streamed bodies. Every browser-facing one lives under `/upload/` (POST) or
`/download/` (GET), the two prefixes the web forwards wholesale — except
`/api/sse`, which the web forwards by name. `test/rawRouteProxy.spec.ts` fails
the build on a route registered outside them that is not on its short list of
exempt paths (the probes, `/`, `/api/sse`, `/uploads/:bucket/*`). They use three
authentication models:

| Route | Authentication |
| --- | --- |
| `POST /upload/brand-logo/temp`, `/upload/company-logo`, `/upload/collection-row-picture/temp`, `/upload/collection-row-picture/:rowId`, `/upload/specsheet-image/:specsheetId`, `/upload/backup-import` | Bearer API token plus the route's permission (`requireSessionWithPermission` in `src/lib/auth.ts`) |
| `GET /download/season-calendar/{ical,pdf,xlsx}` | Bearer API token (`authenticateRequest`), then the caller's brand and function scope |
| `GET /download/audit-log`, `/download/backup/:id/export` | A signed download token in the query string, issued by a tRPC procedure and valid for 5 minutes (`src/utils/downloadToken.ts`), because a plain browser navigation cannot send an `Authorization` header; `/download/audit-log` reads its requester again before streaming (ADR-050 (superseded by ADR-060)) |
| `GET /api/sse` | A single-use 60-second ticket from `notifications.getSseTicket`, carrying the caller's session; the stream re-checks that session before every heartbeat and ends when it is revoked, or 12 hours after its login ([ADR-039 (superseded by ADR-052)](../../docs/decisions/039-session-revocation-tokenversion-and-absolute-lifetime.md)); a revocation pushes `session-revoked` and ends the user's streams at once ([ADR-052](../../docs/decisions/052-session-revocation-pushed-and-one-sign-out-signal.md)) |

Upload routes stop keeping a file at the size in `ASSET_KINDS` for their asset
kind and answer 413. They store one file: send no other part, except the
specsheet image's optional `caption`, because an extra part is refused with 400
or ignored, depending on the route and its position. `/upload/backup-import` has
no size limit of its own, only the request timeout, and its `passphrase` and
`label` fields must come before the file.

`GET /uploads/:bucket/*` (`src/plugins/storageUpload.ts`) checks no session: it
is reached only by the web's authenticated `/api/uploads/[...path]` proxy over
the internal network.

## Configuration

Runtime configuration lives in the `AppConfig` table. `src/lib/configManager.ts` reads it and
validates each key against `AppConfigRegistry` (`packages/core/src/schemas/config.ts`); admins
edit it from the settings pages through tRPC. Environment variables carry only the bootstrap
values in the environment table below, and no configuration file is read. Rationale:
[ADR-018](../../docs/decisions/018-runtime-configuration-and-bootstrap-environment.md).

### Hardening & Shutdown semantics

- Logging: every API logger but the tracing bootstrap one (`src/instrument.ts`) is a child of one root (`src/lib/logger.ts`), Fastify's included — one level (`LOG_LEVEL`), pino-pretty in development, an `err` serializer (pino's standard one — message, stack and the cause chain — with the top-level error's cause chain written once, so a wrapper that already ends with its cause's text does not repeat it) and `redact` on credential keys (`password`, `secret`, `token`, `bindDN`, …) up to two levels down and two levels inside a logged error. A value inside a message or a stack is text, which no key can match — except the arguments a Prisma error renders, values included: every line of the root logger (a `streamWrite` hook, `src/lib/queryArguments.ts`) and `toErrorMessage` drop them, keeping the call and the reason (`withoutQueryArguments` in `@luke/core`). Outside development Prisma prints no error of its own, so none reaches stdout past the root logger: each one reaches its caller, which logs it. In development Prisma's own log (`query`, `info`, `warn`, `error`) still prints each failed request whole.
- Global error handling: Fastify's `setErrorHandler` logs each failure once, whole, with the `traceId` from the `x-luke-trace-id` header. In production the messages are generic, and no stack reaches a response.
- tRPC error responses: which message reaches the client, per status and environment, is in [OPERATIONS.md — Error responses](../../OPERATIONS.md#error-responses). The tRPC `onError` in `src/server.ts` logs each failed call once (`logTrpcError` in `src/lib/error.ts`): an `INTERNAL_SERVER_ERROR` whole — message, stack and the cause chain, or the exception itself when tRPC wrapped it — and any other code, a 4xx or an expected 5xx such as maintenance's `SERVICE_UNAVAILABLE` (a `ServiceUnavailableError`, whose reason reaches the client as `data.unavailableReason`), as its code and message (plus the cause's message when it adds one), without a stack.
- Error text: what is stored or shown (audit rows, sync status, admin results) comes from `toErrorMessage` (`src/lib/error.ts`), never `instanceof Error ? .message : …` by hand (`.semgrep/rules/error-message-by-hand.yml`). A log line of an unexpected failure passes the error whole as `err`, once, where the error ends: a site that rethrows it as a cause, or retries, logs its message, and so does an expected refusal (an expired token, a directory refusing a login). No module builds its own pino instance (`.semgrep/rules/single-root-logger.yml`).
- Function visibility: a company function's rows on calendar events and template items are written only by `src/services/functionVisibility.service.ts`, which locks the functions and refuses an inactive one in the same transaction (#237, #241); a direct insert elsewhere in `src/` fails `.semgrep/rules/function-visibility-writer.yml`. The database refuses the same states for any writer, deactivation and uncancel included (triggers of migration `20261111120000_company_function_active_triggers`, SQLSTATE `LK001`, #242); where the API writes, `refuseOnInactiveFunction` (`src/lib/error.ts`) turns that refusal into PRECONDITION_FAILED.
- Retired phases: a retired phase receives no work (#251). The database refuses a row, an active event or a template item newly put on one, a row reopened or an event uncancelled on one, and the retirement of a phase still in use (triggers of migration `20261203000000_phase_active_triggers`, SQLSTATE `LK002`); where the API writes, `refuseOnRetiredPhase` (`src/lib/error.ts`) turns that refusal into PRECONDITION_FAILED, and `phase.remove` into CONFLICT. A completed row on a retired phase is reopened onto an active one in the same write (`rows.setCompleted` with `phaseId`).
- Process guards (`src/lib/gracefulShutdown.ts`, the only shutdown path, #347): `SIGTERM`/`SIGINT` first refuse backup work and restores, clear a pending maintenance write-back retry and mark every response not yet started to close its connection after it; then close Fastify — `preClose` hooks stop the scheduler timers and end the SSE streams (a stream still opening gets 503) before Fastify waits for the connections — and wait, polling every 25 ms, until the close resolved and nothing runs: claimed work (scheduler ticks from their maintenance read, `runInBackground` tasks, backup work), HTTP requests and tRPC procedures in flight whatever happened to their client (`countRequests`, registered first, and `countProcedure` in `src/lib/inFlightWrites.ts`), NAV pool users, a running write-back retry, SSE heartbeat checks. The wait ends 3.5 s after the signal at the latest, with one `warn` naming what was left. The calendar notices still buffered are then sent (none while a restore runs), until 4.5 s after the signal: those not confirmed sent — still buffered, in flight at the end, or failed — are named, by calendar, in one `warn`, and are not persisted. Telemetry then gets 2 s, and the process exits — 0 after a drained signal shutdown whose notice flush ended in time, 1 after the deadline, a notice flush cut by its end, a failed close or a fatal error. It never disconnects Prisma nor closes the NAV pool: the exit ends the connections and Postgres rolls back what a cut transaction left, as after a hard stop. Accepted residuals, cut the same way with no data at risk: the global rate limiter's detached reads (a configuration refresh, a session check raced against its timeout), and a response already streaming on a keep-alive connection (the deadline exit). `uncaughtException`/`unhandledRejection` log at `fatal` and join the same shutdown, whose exit is then 1. `src/instrument.ts` registers no signal handler of its own.
- Timeouts: `requestTimeout` is 6 minutes, aligned with the Next.js proxy timeout and the NAV pool, and `connectionTimeout` is disabled. The LDAP client relies on its own operation timeouts; it does not abort a request in flight.

## tRPC Routers

<!-- luke-docs:start:trpc-routers -->
| Namespace | Description |
|-----------|-------------|
| `auditLog.*` | Audit trail lookups — "last modified" per entity and the full export page; other users' addresses only with `users:read` (ADR-050 (superseded by ADR-060)) |
| `auth.*` | Login, API token refresh, logout (ends every session of the caller), password reset, email verification (own address, by an administrator, or from the login page with the password), and the email a pending LDAP account submits with its password |
| `brand.*` | Brand management (CRUD, soft delete, logo upload, hard delete, purge of an inactive test brand with its data) |
| `catalog.*` | Master Brand/Season lists for context selection, filtered by the user's allowlist |
| `collectionCatalog.*` | Collection catalog items |
| `collectionLayout.*` | Collection plan — layout, groups, rows, quotations (saved with the row), drag-and-drop ordering |
| `collectionLayoutRevision.*` | Collection plan revisions (ISO 9001 snapshots) |
| `company.*` | Company profile, functions, teams and brand scopes |
| `config.*` | AppConfig keys — centralized runtime configuration |
| `context.*` | Current user context (active brand/season) |
| `dashboard.*` | Dashboard widgets — KPI data, season progress, weekly sales |
| `editLock.*` | Planning wizard session lock (acquireMany/renew/release) |
| `feedback.*` | Internal feedback system |
| `holidays.*` | National holidays and vendor closure periods |
| `integrations.auth.*` | LDAP configuration and connection test |
| `integrations.google.*` | Google Workspace configuration, OAuth 2.0 authorization flow, connection test and Google Calendar sync status |
| `integrations.mail.*` | SMTP configuration and test email delivery |
| `integrations.nav.*` | NAV configuration, manual sync trigger, sync logs |
| `maintenance.backup.*` | Backup and restore of the application database |
| `maintenance.mode.*` | Maintenance mode (write lock, user-facing banner) |
| `me.*` | Current user: profile, self-service email change (with the current password), password change, time zone, session revocation, daily greeting |
| `merchandisingPlan.*` | Merchandising plan — specsheets, components, images |
| `notifications.*` | User notifications and notification preferences |
| `phase.*` | Unified Phase catalog (row production status + calendar) |
| `phaseAlert.*` | Phase saturation alert engine — computed on demand, nothing persisted |
| `phaseHistory.*` | Phase transition history for the predictive stagnation dashboard |
| `planningGroup.*` | PlanningGroup CRUD — scoping for CalendarEvent and CollectionLayoutRow |
| `pricing.*` | Pricing engine — parameter sets, forward/inverse/margin calculation |
| `public.*` | Public endpoints, no authentication |
| `sales.*` | Order portfolio statistics and the KIMO sales+returns report (NAV replicas `nav_pf_*` / `nav_kimo_*`) |
| `season.*` | Season management (CRUD, soft delete, hard delete, purge of an inactive test season with its data) |
| `seasonCalendar.*` | Seasonal milestone calendar, planning groups, templates and Google sync |
| `sectionAccess.*` | RBAC section visibility: per-user overrides and per-role defaults |
| `storage.*` | Upload slots and FileObject confirmation (presigned S3 uploads), S3 connection test, storage configuration |
| `system.*` | Manual calendar digest trigger (sends the caller their own digest) |
| `users.*` | User management — merge of `core` (CRUD), `admin` (pending LDAP user approval, session revocation, email-verification override, local-access bypass) and `preferences.*` |
| `vendors.*` | Vendor management (CRUD, soft delete, restore, NAV unlink, hard delete) |
<!-- luke-docs:end:trpc-routers -->

## Internal Packages

<!-- luke-docs:start:internal-deps -->
- `@luke/core` — Zod schemas, RBAC permissions and section access (`hasPermission`; the `requirePermission` middleware itself lives in `src/lib/permissions.ts`), `AppConfigRegistry` and `APP_CONFIG_DEFAULTS`, URL and storage utilities, server-only crypto (`@luke/core/server`)
- `@luke/db` — Prisma schema, migrations, generated client and `createPrismaClient`; every Prisma type is imported from here, never from `@prisma/client`
- `@luke/nav` — NAV sync layer: `runNavSync`, `testNavConnection`, plus the dedicated order-portfolio and KIMO sync/query entry points (`syncPortafoglioNow`, `syncKimoNow`, `PORTAFOGLIO_STATE_TABLE`, `KIMO_STATE_TABLE`, `queryPortafoglioFromPg`, `queryKimoFromPg`); `lib/replicaAvailability.ts` composes from their state rows what the sales reports and the weekly-sales widget answer (#319)
- `@luke/calendar` — Google Calendar sync and iCal feed generation
<!-- luke-docs:end:internal-deps -->

## Environment Variables

<!-- luke-docs:start:env -->
| Variable | Type | Default | Description |
|----------|------|---------|-------------|
| `DATABASE_URL` | connection URL | — | PostgreSQL connection string. Required. |
| `PORT` | number | `3001` | Server listen port |
| `HOST` | address | `0.0.0.0` | Server bind address |
| `NODE_ENV` | enum | unset | Runtime mode: `development` or `production`. Any other value, or none, runs as neither — see [Running the API locally](#running-the-api-locally); `test` also registers a test-only error route |
| `LUKE_CORS_ALLOWED_ORIGINS` | comma-separated list | — | Allowed CORS origins outside development; in development every origin is reflected and the variable is ignored. Unset, `localhost:3000` and `:5173` are allowed when `NODE_ENV` is neither development nor production, and no origin in production |
| `LUKE_TRUSTED_PROXY_CIDR` | comma-separated addresses/ranges | — | The range the reverse proxy speaks from. `X-Forwarded-*` is honoured only at hop 0 and only from inside this range, so `keyBy: 'ip'` rate limits and audit rows cannot be steered by a forged header. Missing or invalid in production, the server refuses to start (`src/lib/trustProxy.ts`) |
| `LUKE_INSTANCE_ROLE` | enum | `production` | `production` or `non-production` (the RC). A backup restore on a non-production instance writes none of the backup's mail, NAV, Google, GitHub and LDAP settings and keeps its own storage (`src/lib/backup/nonProductionRestore.ts`). Any other value refuses to start (`src/lib/instanceRole.ts`) |
| `LUKE_OUTBOUND_ALLOW` | list | — | Non-production only: the families of outside systems the instance may call, comma-separated (`mail`, `ldap`, `nav`, `google`, `github`, `storage`, `public-data`); unset allows none. Set on production, or with an unknown family, it refuses to start (`src/lib/instanceRole.ts`, ADR-058) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | URL | — | OTLP trace collector. Tracing stays off while this is empty |
| `OTEL_ENABLED` | boolean | `true` | Set to `false` to disable tracing even with an endpoint configured (`src/instrument.ts`) |
| `LOG_LEVEL` | enum | `warn` in production, `info` otherwise | Pino level of the root logger (`src/lib/logger.ts`): Fastify and every module logger. In production the modules' `info` lines (an LDAP login, a sent email) need `LOG_LEVEL=info`. The tracing bootstrap logger (`src/instrument.ts`) reads it too, with `info` as its default |
| `APP_VERSION` | string | absent | Release identity injected at build time as a Docker `ARG`/`ENV` from the git tag in CI. Not a secret, and never read from AppConfig so a running image cannot disagree with itself about which release it is. Absent means "no release identity"; display surfaces fall back to `dev` (`src/lib/appVersion.ts`) |

At boot, `assertEnvPolicy()` in `src/lib/envPolicy.ts` checks that no forbidden variable is present (blocked patterns: `SMTP_*`, `LDAP_*`, `JWT_*`, `NEXTAUTH_*`, `*_SECRET`, `*_PASSWORD`, `*_API_KEY`, `*_TOKEN`) and that `NODE_TLS_REJECT_UNAUTHORIZED` is not `0`, the value with which Node skips TLS certificate verification by default. In production the server refuses to start (exit 1); elsewhere it warns. Everything else belongs in AppConfig (database), not in the environment.
<!-- luke-docs:end:env -->

### Local trace collector

For an API process running on the host, this disposable collector exposes OTLP
gRPC and the Jaeger UI on loopback. It follows the
[Jaeger all-in-one example](https://www.jaegertracing.io/docs/2.21/getting-started/)
with only the two ports needed here:

```bash
docker run --rm --name luke-jaeger \
  -p 127.0.0.1:4317:4317 \
  -p 127.0.0.1:16686:16686 \
  cr.jaegertracing.io/jaegertracing/jaeger:2.21.0
```

Set `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4317` in the API process
environment and leave `OTEL_ENABLED` unset or set to `true`. Both scripts preload
the instrumentation bootstrap before the server: `start` with `--require` on
`src/instrument.ts`'s compiled output, `dev` with tsx's `--import` on the source
(tsx's `--require` cannot load this import graph: startup fails with
`ERR_METHOD_NOT_IMPLEMENTED`).

Open `http://localhost:16686` to inspect traces for service `@luke/api`.
The collector uses transient in-memory storage: stopping it loses the traces.

Span exception events carry an error's message and stack whole, past the root
logger's cleaning — the query values a Prisma error renders included. Keep OTLP
export to a local, disposable collector until those events get the same cleaning
(#104): the production and RC stacks set no `OTEL_*` variable.
This command is documentation-verified, not an end-to-end tracing smoke test.

## Database

<!-- luke-docs:start:database -->
PostgreSQL through Prisma. The schema, the migrations and the generated client all live in `@luke/db` (`packages/db/prisma/*.prisma`, a flat multi-file layout split by domain); what stays here is the seed and the domain `db:*` scripts, which apply business rules and import `apps/api/src/`.

```bash
pnpm --filter @luke/db prisma:studio    # Open Prisma Studio in the browser
pnpm --filter @luke/api db:seed         # Initial seed; reads DATABASE_URL from the shell, not apps/api/.env
pnpm --filter @luke/api db:bootstrap    # Development only: reset the database, then seed admin and base config
```

Creating a migration is a workflow of its own, not a single command: see [`docs/prisma-migration-workflow.md`](../../docs/prisma-migration-workflow.md). Run any `prisma` CLI command from `packages/db/`, the only directory that resolves config, schema and migrations together. In production `entrypoint.sh` runs `prisma migrate deploy` before the server starts; the migrations are version-controlled in `packages/db/prisma/migrations/`.

**81 models**, grouped by the schema file that owns them:

- `identity.prisma` — `User`, `Identity`, `LocalCredential`, `UserToken`, `UserSectionAccess`, `UserPreference`
- `platform.prisma` — `AppConfig`, `AuditLog`, `FileObject`, `EditLock`, `SchedulerLock`, `BackupRecord`, `Notification`, `NotificationPreference`, `NotificationDedupKey`, `DashboardConfig`, `DashboardTask`, `FeedbackSubmission`, `IntegrationStatus` (the last outcome of each Google Calendar operation)
- `catalog.prisma` — `Brand`, `Season`, `Vendor`, `PricingParameterSet`, `NavSyncFilter`, `NavVendor`, `NavBrand`, `NavSeason`
- `collection.prisma` — `CollectionLayout`, `CollectionGroup`, `CollectionLayoutRow`, `CollectionRowQuotation`, `CollectionRowPhaseHistory`, `CollectionCatalogItem`, and the four `*Revision` snapshot models
- `merchandising.prisma` — `MerchandisingPlan`, `MerchandisingPlanRow`, `MerchandisingSpecsheet`, `MerchandisingComponent`, `MerchandisingImage`
- `calendar.prisma` — `SeasonCalendar`, `PlanningGroup`, `CalendarEvent`, `MilestoneTemplate`, `MilestoneTemplateItem`, `Phase`, `HolidayCountry`, `Holiday`, `VendorClosurePeriod`, `GoogleCalendarBinding`, `GoogleEventMapping`, `CalendarDigestDelivery` (one row per daily digest email); `CalendarEventVisibility` and `MilestoneTemplateItemVisibility` grant company-function visibility, while `CalendarEventUserVisibility` and `CalendarEventPersonalNote` are per-user
- `company.prisma` — `CompanyProfile`, `CompanyFunction`, `CompanyTeam`, `CompanyTeamMembership`, `CompanyTeamBrandScope`
- `nav-analytics.prisma` — the `NavPf*` order-portfolio replica and `NavKimoSalesHeader` / `NavKimoSalesLine`

`schema.prisma` itself holds only the `generator` and `datasource` blocks.
<!-- luke-docs:end:database -->

### Concurrent writes

A write derived from a read must hold what it read until it commits (`CLAUDE.md`, Development
Patterns 3): under READ COMMITTED a `$transaction` alone holds nothing. The shapes in use (#249):

- **The condition is on the row being written**: a conditional write, the condition in the
  `where`, then its count, or Prisma's P2025 (`isRecordNotFound`): `cancelMilestone`, a reorder's
  `updateMany` with `groupId`.
- **The check spans statements on one row**: lock the row first, then read it again under the
  lock: the bill of materials save, `uncancelMilestone`. A plain lock by id goes through `lockRow`
  (`src/lib/rowLock.ts`), in mode `UPDATE` when the row is about to be deleted or its new children
  must wait; the Semgrep rule `luke-row-lock-by-hand` refuses one written by hand. The SQL stays at
  the call site only for a lock that also reads a column (`assignUser`, `lockUserEmail`), shares the
  row or takes several.
- **The invariant spans rows**: an advisory lock (`acquireLastAdminLock`,
  `acquireCalendarFreezeLock`) or one parent row. Collection layout writers that place rows or
  groups, or write several, run in `inLayoutTransaction`: the edit lock check for a user (a named
  exemption, such as a revision, skips it), then one lock per layout, its brand and season first (the order `purge` takes them), with a 15 s timeout. A single-row writer takes only
  `lockRow`, and nothing takes the layout lock after a row lock. A revision marks every row of the
  layout revised first, which holds them, then reads its snapshot.
- **A source the transaction copies but does not write**: lock what the copy depends on
  `FOR SHARE` (the target parameter sets of a copy from season), or, for a snapshot across several
  reads, read it in one `RepeatableRead` read-only transaction, which needs no retry. No code does
  the latter yet.
- **A lock held by another session, which may not exist yet**: the planning wizard's edit lock
  (`editLock.service.ts`, #305). While another user holds a live lock on a season calendar or a
  collection layout, no write it covers commits: each guarded write checks it with `assertUnlocked`
  as the first statement of its own transaction, holding the entity's advisory key shared;
  `acquireLocks` takes it exclusive, retrying (`pg_try_advisory_xact_lock`) instead of queueing.
  Writes never wait on each other through it, and a write waits only for an acquire that already
  holds the key (a few lock-row writes); an acquire retries for up to 10 s while writes are in flight,
  holding up none of them, then answers CONFLICT (also when a write in flight waits that long on
  another lock). A renew takes no key: it only extends a live lock its caller holds. A lock past its
  TTL blocks no one and the holder's own writes pass. Every write on the planning models (calendars,
  planning groups, events and their visibilities, collection groups and rows) runs on a `GuardedTx`,
  minted only by `guardedTransaction` or by `exemptTransaction` with a named reason (revisions,
  create-if-absent, row completion, the catalog purge); `.semgrep/rules/planning-write-guarded.yml`
  refuses a write on any other client (#340). A user's hard delete and a template deletion reach planning
  rows only through database cascades, outside the lock.
- **Not** `Serializable` or `RepeatableRead` for read → validate → write: there is no retry helper.

Locks are taken in one order wherever they combine: the edit lock check (`assertUnlocked`) first in
every write it guards, then parents before children (brand and season, then layout, then row; last-admin and AppConfig write locks, then user row, then credential or links). An audit row written through `tx` fails the change with it
(#304). Every held site has a concurrency test: `whileHeld` (`test/helpers/heldTransaction.ts`)
holds the lock on its own connection, proves the other side waits on it, commits a competing write
and checks what the waiter did; holding a parent and then a child in `meanwhile` proves the lock
order, since a writer that took them the other way round would deadlock.

Backup work and Google Calendar sync (#110) are kept apart from restores in the API process, not in
the database (`src/lib/backup/exclusion.ts`, #308): `pg_restore` replaces any lock kept there.

### Calendar event save

The event dialog saves once (#256): `seasonCalendar.createMilestone` / `updateMilestone` write the event, its functions and the personal shares the dialog changed (`grantUserIds`, `revokeUserIds`, never the whole list) in one transaction, under the event's row lock, with the access-history rows and the event's own `CALENDAR_EVENT_CREATE` / `_UPDATE` row. What runs after the commit — SSE, notices, the Google sync request — is caught and logged per effect and cannot turn a saved change into a failure. The share picker, `listGrantCandidates`, follows the dialog's draft functions and requires `season_calendar:update`, the permission of the save it serves.

### All-day event dates

An all-day event is stored at the UTC midnight of its date. The API refuses any write that would leave an all-day row off midnight — moving only one end of a row already stored that way included — and refuses to clone one; older clients wrote the local midnight of whoever entered the event. `db:fix-allday-dates` rereads every all-day row in `Europe/Rome` and moves it to the UTC midnight of that day — the day a user in Rome picked, wrong only for a row entered from another zone — then resyncs the affected Google calendars (`--no-sync` skips that); run it outside a restore, and a calendar with a pass already running, or under maintenance, is published by the sweep instead. Read the `--dry-run` list before applying it, and run it before users edit on a web that reads the stored date: changing such a row's dates in the event form writes the dates it shows, a day early for a row entered in Rome; a save that leaves them alone keeps them. The image pins `TZ=UTC`, so in the API container the compiled script takes the zone on its own command line:

```bash
pnpm --filter @luke/api db:fix-allday-dates --dry-run                        # development
TZ=Europe/Rome node dist-scripts/scripts/fix-allday-event-dates.js --dry-run   # API container
```

### Calendar date range

Calendar values must lie in the bounds set by ADR-035 (superseded by ADR-036), §Bounds, outside which the calendar-date
helpers throw: calendar days from 1900-01-01 to 9999-12-30 (a planning group's `anchorDate`, a
holiday's and a vendor closure's days, an all-day event's days at UTC midnight), timed event
instants in [1900-01-02, 9999-12-30), and event baselines as any instant whose UTC day is an
accepted day. Migrations `20260929224334_calendar_dates_in_supported_years` and
`20261012220000_user_timezone_and_calendar_date_bounds` enforce them with CHECK constraints,
validated when they are added — on a database holding a row out of range, `migrate deploy` fails
and `entrypoint.sh` stops the API from starting. Count such rows before deploying; every count must
be 0:

```sql
SELECT count(*) AS events_out_of_range FROM calendar_events WHERE NOT (
  CASE WHEN "allDay"
    THEN "startAt" >= '1900-01-01' AND "startAt" < '9999-12-31' AND ("endAt" IS NULL OR ("endAt" >= '1900-01-01' AND "endAt" < '9999-12-31'))
    ELSE "startAt" >= '1900-01-02' AND "startAt" < '9999-12-30' AND ("endAt" IS NULL OR ("endAt" >= '1900-01-02' AND "endAt" < '9999-12-30'))
  END
  AND ("baselineStartAt" IS NULL OR ("baselineStartAt" >= '1900-01-01' AND "baselineStartAt" < '9999-12-31'))
  AND ("baselineEndAt" IS NULL OR ("baselineEndAt" >= '1900-01-01' AND "baselineEndAt" < '9999-12-31')));
SELECT count(*) AS groups_out_of_range FROM planning_groups WHERE "anchorDate" IS NOT NULL AND "anchorDate" NOT BETWEEN '1900-01-01' AND '9999-12-30';
SELECT count(*) AS holidays_out_of_range FROM holidays WHERE "startDate" NOT BETWEEN '1900-01-01' AND '9999-12-30' OR "endDate" NOT BETWEEN '1900-01-01' AND '9999-12-30';
SELECT count(*) AS closures_out_of_range FROM vendor_closure_periods WHERE "startDate" NOT BETWEEN '1900-01-01' AND '9999-12-30' OR "endDate" NOT BETWEEN '1900-01-01' AND '9999-12-30';
```

A row out of range was typed wrong (a year entered as `26`): correct its date by hand. If a
migration has already failed, correct the rows, mark it rolled back with `prisma migrate resolve
--rolled-back <migration>` (from `packages/db/`, against that database) and deploy again.

### Operational scripts

The `db:*` scripts in `scripts/` run in development through pnpm, with their
arguments right after the script name — pnpm passes a literal `--` through, and
every script that takes flags rejects it, as it does any unknown flag; all but `db:nav-reset` read `apps/api/.env`, and that
one takes the environment of the shell. The image compiles them to
`dist-scripts/`, so in the API container — the database publishes no port — the
same script runs as `node dist-scripts/scripts/<file>.js`. Never run `db:bootstrap`
there: the image contains it, and it resets the database with no production
guard (`db:nav-reset` refuses to run in production).

| pnpm script | File | Purpose |
|---|---|---|
| `db:check-config-rows` | `check-config-rows.ts` | Read-only report: AppConfig rows the registry no longer declares, stored values their schema refuses, and whether `app.baseUrl` is stored |
| `db:encrypt-secret-config` | `encrypt-secret-config.ts` | Encrypts in place the `SECRET_CONFIG_KEYS` rows an earlier release stored in plaintext, one audit row per key; refuses without the API's master key; `--dry-run` lists them |
| `db:grant-local-access` | `grant-local-access.ts` | Single-use reset link for an administrator — see [Recovering administrator access](#recovering-administrator-access) |
| `db:repair-auto-revision-photos` | `repair-auto-revision-photos.ts` | One-shot repair of automatic-revision photos; dry run first, then `--apply` |
| `db:sweep-stored-files` | `sweep-stored-files.ts` | Report of the image-bucket files no record names, older than the grace period (`--grace-hours`, default 24); `--apply` deletes them — see [OPERATIONS.md](../../OPERATIONS.md#sweeping-stored-files-no-record-names) |
| `db:fix-allday-dates` | `fix-allday-event-dates.ts` | Moves all-day events to UTC midnight — see [All-day event dates](#all-day-event-dates) |
| `db:migrate-storage` | `migrate-storage.ts` | Copies every file from one storage provider to another, keeping bucket and key; dry run unless `--apply` |
| `db:backfill-asset-derivatives` | `backfill-asset-derivatives.ts` | Generates the thumb/card/export derivatives of image masters uploaded before the asset pipeline |
| `db:complete-stranded-rows` | `complete-stranded-rows.ts` | Closes collection rows left open on a deactivated phase |
| `db:harden-google-acl` | `harden-google-calendar-acl.ts` | Runs one Google Calendar reader reconcile now (the API also runs it every 10 minutes): readers and the read-only domain rule on every provisioned calendar |
| `db:migrate-rbac-section-key` | `migrate-rbac-controllo-to-control.ts` | Renames the stored section key `product.controllo` to `product.control` |
| `db:bootstrap` | `dev-bootstrap.ts` | Development only: resets the database, then seeds the administrator and the base configuration, and prints the link that sets the administrator's password |
| `db:nav-reset` | `nav-reset.ts` | Development only: restores the "NAV connection just configured" state |

## NAV Sync

<!-- luke-docs:start:nav -->
NAV sync runs through `packages/nav`, which talks to SQL Server directly via `mssql`. Its configuration lives in AppConfig under `integrations.nav.*`, with the password stored encrypted — no environment variable, and `packages/nav` never imports from `apps/api`: the config arrives injected as a `GetConfigFn`.

The pattern is a **one-way NAV → Luke sync**. Each entity has a `nav_*` replica table faithful to NAV and an enriched local table (`vendors`, `brands`, `seasons`). The sync never writes back to NAV, never touches `isActive`, and never reactivates an entity that was disabled by hand.

Synchronized entities: **Vendor** (full sync), **Brand** (full sync), **Season** (full sync), **order portfolio** (`nav_pf_*` replica behind sales statistics), **KIMO** (`nav_kimo_*` replica behind the sales+returns report). Each entity is synced on its own (one `runNavSync` call per master-data entity, with failed rows counted in `errors`), so one failure does not block the others.

Triggers: manually from `/settings/nav-sync` in the frontend — `integrations.nav.sync.run` for Vendor/Brand/Season, `sales.statistics.portafoglio.triggerSync` for the order portfolio, `sales.statistics.kimo.triggerSync` for KIMO — and through `navSyncScheduler.ts`, `portafoglioSyncScheduler.ts` and `kimoSyncScheduler.ts`. Their per-entity intervals are stored in `NavSyncFilter` rows. Every run, scheduled or manual, takes a `SchedulerLock` row so two instances cannot sync the same entity concurrently. Every NAV pool user also runs through the process-local pool gate (`src/lib/navPoolGate.ts`), which a NAV settings save drains before writing; see [`docs/nav-integration.md`](../../docs/nav-integration.md), Scheduler.

Table naming, NAV-side details and the decisions behind them: [`docs/nav-integration.md`](../../docs/nav-integration.md).
<!-- luke-docs:end:nav -->

## Storage

<!-- luke-docs:start:storage -->
The storage layer is abstracted behind `IStorageProvider` (from `@luke/core`). The active provider is selected by `storage.type` in AppConfig — `local` or `s3` — with no environment variable and no rebuild. Files are never handled outside a provider implementation, and destination paths are always produced by the builder functions rather than assembled by hand.

**Two-phase upload**: the file is written as a pending `FileObject` (`confirmedAt = null`); confirmation happens in the same Prisma transaction that creates the owning entity. Abandoned pending files are reclaimed by the periodic cleanup (`setupTempFileCleanup` in `src/server.ts`).

**Valid buckets** are declared once, in `APP_STORAGE_BUCKETS` (`packages/core/src/storage/types.ts`); `isValidBucket()` in `packages/core/src/storage/config.ts` derives from that tuple and additionally admits the internal `backups` bucket. The list is deliberately not repeated here — a second copy would drift from the type that gates it.

Images are served through the Next.js proxy `/api/uploads/[...path]`, so the buckets stay private and are never exposed directly.
<!-- luke-docs:end:storage -->

### Provider implementation status

The storage factory in `src/storage/index.ts` implements local filesystem and
S3-compatible storage. `SambaStorageProvider` and `GDriveStorageProvider` are
unimplemented extension ideas, not available providers.

The legacy `storage.smb` and `storage.drive` AppConfig keys still have
registered Zod schemas. No dedicated procedure writes them any more, though the
generic `config.*` write procedures still accept them (`storage` is an allowed
prefix and both keys are registered), and no storage provider or web UI reads
them. Storage configuration (local / S3) goes through
`storage.getConfig`/`saveConfig`.
