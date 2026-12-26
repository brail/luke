# ADR-060 — Outbound Boundary: the Config Router Never Returns a Decrypted Value

## Status

Accepted

## Context

[ADR-050](050-outbound-boundary-audit-addresses-only-with-users-read.md) is the record of the outbound boundary for
sensitive data; it carries the decisions of
[ADR-034](034-outbound-boundary-for-sensitive-data-and-masked-configuration-reads.md) except its audit-read rule. One of
them let a caller read a decrypted configuration value: `config.viewValue`, in its raw mode, under `config:update` and
with an audit row.

No page ever called it. The configuration page shows the values that are not encrypted, and a secret is replaced, not
read back. An endpoint that returns any stored secret in the clear, and that nobody uses, is exposure without a purpose.
The owner decided to remove it with the other procedures nothing calls (#102, 2026-12-26). Removing it changes a
condition of ADR-034's exception for `AppConfig.value`, so it supersedes ADR-050
([ADR-047](047-documentation-architecture-decisions-in-force-index-by-area-and-short-records.md)).

## Decision

This record supersedes ADR-050 as a whole. Its decisions, and those of ADR-034 it carries, remain unchanged except for
the rule below.

- **The config router returns no decrypted value, whatever the caller's permission.** `config.viewValue` is removed.
  `config.list` and `config.getMultiple` return `null` for an encrypted key, and `config.exportJson` writes
  `[ENCRYPTED]`.
- **The integration settings keep their own rule.** They return no stored secret, only whether one is stored;
  `storage.getConfig` still returns the S3 access key decrypted, which identifies the account and grants nothing without
  its secret.

## Consequences

- An administrator who needs a stored secret takes it from where it was issued, or enters a new one.
- `config:update` no longer gates any read of a secret: it gates writes and the export.
- A page that must show a decrypted value needs a new decision, not a new mode of an existing procedure.
- Audit rows with the action `CONFIG_VIEW_VALUE` stay readable; nothing writes that action any more.
