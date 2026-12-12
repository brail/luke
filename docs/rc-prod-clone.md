# Cloning PROD into RC before a release

Procedure for validating a `vX.Y.Z-rc.N` tag against real production data — not
just an empty or stale RC database — **before** promoting it to a stable release.

## Why not a direct database clone

The obvious "pull" approach would be a Docker network shared between the prod and
RC stacks, a read-only Postgres role on prod, and prod's master key copied to the
RC volume so that encrypted `AppConfig` values stay readable. Rejected because:

- prod's master key (`~/.luke/secret.key`) must never leave its volume. It is the
  root of trust of the whole application: it is the root of every HKDF-derived
  secret (ADR-020 lists them) and decrypts every secret in `AppConfig`. Copying it to RC
  means that compromising RC includes compromising prod;
- it needs a Docker network shared between two otherwise isolated stacks;
- it needs a prod Postgres credential stored in RC's configuration.

The flow below is the only way to refresh the RC. It goes through each instance's
own API, never copies prod's master key, and restores on an RC that runs
`LUKE_INSTANCE_ROLE=non-production`, so the restore removes production's outbound
settings before the RC's database is touched (`OPERATIONS.md`, "Restore drill on
the RC", which also covers a refresh the RC keeps). It needs prod on 3.0.0 or later,
which serves the export download route.

An RC refreshed by an early version of `scripts/refresh-rc-db.sh`, the retired
direct-dump script, may still hold prod's key in its `api_rc_data` volume. Check
once, on the Docker host:

```bash
docker exec <prod-api-container> sha256sum /root/.luke/secret.key
docker exec <rc-api-container> sha256sum /root/.luke/secret.key
```

If the two hashes match, delete RC's copy
(`docker exec <rc-api-container> rm /root/.luke/secret.key`) and restart the RC
API: it generates a new key on boot, and RC's sessions and RC's own backups are
lost. After the next refresh, reading an encrypted prod setting on RC logs
`Config decryption error`: that is the expected sign that the keys differ.

## The alternative: the existing backup, export and import system

`apps/api/src/lib/backup/` already implements the invariant this needs: a portable
`.lukebak` package whose DEK is re-wrapped with a passphrase (Argon2id) instead of
the server's master key — decryptable on any instance, without any master key
crossing the boundary between prod and RC.

`scripts/rc-prod-clone.ts` orchestrates this flow over HTTP and tRPC, through the
same APIs an administrator would use from the dashboard, with no extra privileged
access:

1. Log into PROD (`auth.login`; credentials prompted at runtime, never stored).
2. Create a fresh `DB` backup, or reuse an existing one with `--backup-id`.
3. `maintenance.backup.prepareExport` with a passphrase the script generates at
   random (never printed, never reused), then download the `.lukebak` package from
   the short-lived signed link.
4. Log into RC and upload the package to `/upload/backup-import`.
5. `checkRestoreCompatibility` on the schema:
   - **OLDER** → `runMigrationBridge` applies this release's pending migrations in
     a disposable temporary database, **without touching RC's real database**.
     This is the step that concretely proves the migrations apply cleanly to real
     production data.
   - **SAME** → proceed straight to the restore.
   - **NEWER_OR_UNKNOWN** → hard stop, no bypass (the same rule the product itself
     enforces).
6. Interactive confirmation (skippable with `--yes`), then `backup.restore` on RC's
   real database.

No shared network, no prod Postgres credential in RC, no master key leaving its
volume: only an encrypted file and a one-off generated passphrase cross the
boundary, and both are discarded at the end of the run.

## Prerequisites

- The backup system available on both instances (prod and RC).
- An admin account on **prod** with `maintenance:read`, `maintenance:backup_create`
  and `maintenance:backup_export`.
- An admin account on **RC** with `maintenance:read` and
  `maintenance:backup_restore`.
- `@luke/api` and `@trpc/client` installed at the root (`pnpm install`).
- The RC API running with `LUKE_INSTANCE_ROLE=non-production` (`docker-compose.rc.yml`), so the
  restore removes production's outbound settings, and cut off from outside systems
  (`LUKE_RC_EGRESS_OFF=true`, checked as `OPERATIONS.md`, "Restore drill on the RC", describes)
  as a second barrier.

## Usage

```bash
pnpm rc:clone --prod-url https://luke.example.com --rc-url http://rc.luke.febos.local
```

Options:

| Flag | Default | Notes |
|---|---|---|
| `--backup-id <id>` | creates a new backup | reuses an already completed PROD backup |
| `--label <text>` | `rc-clone-<timestamp>` | label of the created or imported backup |
| `--restore-files` | `false` | also replicates storage objects (buckets) |
| `--wipe-audit-log` | `false` | by default RC's current audit log is preserved |
| `--yes` | `false` | skips the interactive pre-restore confirmation |

`--prod-url` and `--rc-url` are always required, with no equivalent environment
variables: the direct `process.env` rule in `.semgrep/rules/no-direct-env.yml`
covers the root `scripts/` directory.

Username and password are prompted interactively, and the password is never
echoed. Never pass them as command-line arguments: they would end up in the shell
history.

## Known limitations

- On an RC with `LUKE_INSTANCE_ROLE=non-production` the restore removes the mail,
  NAV, Google, GitHub and LDAP settings and keeps the RC's own storage, base URL,
  NextAuth secret and Google owner tag, so nothing encrypted with **prod's** master
  key is left to fail and the RC never writes to Google as production (an RC
  without a tag mints its own, ADR-054); set mail (towards a test sink only: the RC's users are real people with
  real addresses), NAV, Google, GitHub and LDAP for RC again before relying on
  them, and allow each in the stack's `LUKE_RC_OUTBOUND_ALLOW`: the RC calls only
  the families it lists (ADR-058). Without `LUKE_INSTANCE_ROLE=non-production`, every encrypted `AppConfig` value stays encrypted
  at column level with prod's master key (independent of the backup's DEK, see
  `apps/api/src/lib/configManager.ts`) and throws at the point of use, not at
  boot: LDAP login, mail, S3 storage, NAV sync, Google sync and GitHub feedback
  fail on RC until reset by hand. The settings pages open with an unreadable
  credential marked, and saving a new value there repairs it.
- Only encrypted values are protected that way. A credential in
  `SECRET_CONFIG_KEYS` is always stored encrypted, but any other key is stored
  unencrypted unless an admin asked for encryption (a later save that does not
  say keeps the stored choice), and a credential an earlier
  release stored in plaintext stays so until `db:encrypt-secret-config` encrypts
  it; such a value works on RC as it does on prod. On an RC with
  `LUKE_INSTANCE_ROLE=non-production` the restore removes every outbound family
  (mail, NAV, Google, GitHub, LDAP), plaintext or not, before the RC's database is
  touched, and the script prints what it removed (#200). Without the variable the
  restore keeps prod's configuration and the script warns: then the network switch
  (`LUKE_RC_EGRESS_OFF=true`) is the only protection (the outbound allowance applies
  only to a non-production instance, and the RC stack, which sets it, does not start
  without the role).
- The script reads the whole `.lukebak` package into memory before uploading it
  (no streaming multipart client in scope). Acceptable for `DB`-only backups; to
  be revisited if the flow is ever extended to `DB_AND_FILES`. Past the script,
  apps/web streams the upload on to the API
  (`apps/web/src/app/upload/[...path]/route.ts`); before 3.1.0 its rewrite proxy
  kept only the first 10 MB of the body, so a larger package failed to import.

## Retired: `refresh-rc-db.sh`

The direct-dump script `scripts/refresh-rc-db.sh` was retired (#200) once an RC refresh
had run through `rc:clone` with the neutralizing restore. Its last version is in the parent of the commit that
deleted it: `git log --diff-filter=D -- scripts/refresh-rc-db.sh`.
