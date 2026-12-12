# ADR-058 — Non-production Instances Refuse Outbound Calls Unless the Stack Allows Them

## Status

Accepted

## Context

A non-production instance (the RC) restores production backups. Two things kept it off production's
outside systems: a restore on an instance started with `LUKE_INSTANCE_ROLE=non-production` removes the
backup's mail, NAV, Google, GitHub and LDAP settings in a staging copy
(`apps/api/src/lib/backup/nonProductionRestore.ts`, #200), and the restore drill runs with the API's
network cut off (`LUKE_RC_EGRESS_OFF`). Both depend on how the settings arrive. Nothing in the code
refused a call if production's settings reached the instance another way: a manual copy, a
configuration import, a future integration (#309).

The owner decided on 2026-11-14 that the permission to call out must live in state a restore cannot
bring back: an allowance in the database would be restored with the data. On 2026-12-11 the owner
chose the design below, after an independent review of it.

## Decision

1. **The allowance is a bootstrap variable.** `LUKE_OUTBOUND_ALLOW` lists, comma-separated, the
   families of outside systems a non-production instance may call: `mail`, `ldap`, `nav`, `google`,
   `github`, `storage`, `public-data` (`OUTBOUND_FAMILIES` in `@luke/core/server`). It is read once
   at start, beside the role, by `initInstance` (`apps/api/src/lib/instanceRole.ts`), which the
   server and every script (through `createScriptPrismaClient`) call before anything connects.
   Unset on a non-production instance, no family is allowed. Production allows every family, and
   any value set there, empty included, stops the start, as an empty item or an unknown family does
   on a non-production instance. A file on the API's volume was the alternative; the variable sits
   where the role does, visible in the stack definition.
2. **Every adapter checks its family before it connects.** The check is the first statement of the
   function that builds the client: `createMailTransport` (`lib/mailer.ts`), `createLdapClient`
   (`lib/ldapTls.ts`), `openPool` (`packages/nav/src/client.ts`), the builders in
   `packages/calendar/src/google/client.ts`, the `S3Provider` constructor. GitHub and the public
   read services (exchange rates, public holidays, quotes) call `outboundFetch(family, …)`. A refusal
   throws `OutboundRefusedError`, or rejects where a network error would, so each caller's existing
   failure path applies. The public read services are a family like the others, not an exemption.
3. **Until a process sets the policy, every family is refused.** The policy is set once; a second
   setting throws. It is kept on `globalThis` under a registered symbol, so every copy of the module a
   process loads reads the same one. `resetOutboundPolicyForTests` exists for tests only.
4. **A configured but refused integration stays visible.** On the RC a refusal means outbound
   settings arrived outside the managed restore. Schedulers are not changed: a NAV replica records the
   failure and KIMO notifies the administrators, Google and GitHub sync log a failed run, a login
   under `ldap-first` or `local-first` falls back to the local password. Only the readiness LDAP probe
   reports a refusal as skipped, since a policy is not an outage.
5. **The guard is `.semgrep/rules/outbound-boundary.yml`.** `luke-outbound-boundary` refuses a
   client of a known library (nodemailer, ldapts, mssql, the S3 client, googleapis,
   google-auth-library) built in a function that does not begin with the check for that client's
   family: a wrong family, a conditional check, a check after the client or inside a `try` fail.
   `luke-outbound-fetch` refuses the global `fetch` and the HTTP and socket modules,
   `luke-outbound-runtime-load` a runtime `import()` or `require()` of the known libraries,
   `luke-outbound-family-literal` a family that is not a literal, `luke-outbound-test-seam` the test
   seam outside tests.
6. **The RC stack allows `storage,public-data`** (`docker-compose.rc.yml`, overridable as
   `LUKE_RC_OUTBOUND_ALLOW`): its own SeaweedFS, without which it serves no file, and the public
   read services. `ldap` is added to test LDAPS, `mail` only with the RC's own mail server.

## Consequences

- A restore, a configuration import or an administrator's setting cannot widen what an instance
  calls; changing the allowance means changing the stack and restarting.
- The allowance is per family, not per destination: an allowed family reaches whatever its
  settings name. Storage settings stay the instance's own through the managed restore, but a manual
  copy or an import can still point them elsewhere.
- The guard recognizes clients by library. A new transport library is not caught by name: the
  `/luke-deps evaluate` checklist asks whether a new dependency opens network connections, and if so
  its family, its boundary and its primitives go into the rule. Network isolation
  (`LUKE_RC_EGRESS_OFF`) remains the independent barrier for the drill.
- A refusal's message names the family and the variable; where a settings test shows its own fixed
  text, the reason is in the log only.
- The database connection, the OpenTelemetry exporter (configured by the operator in the bootstrap
  environment) and `apps/web` (whose server calls only apps/api) are outside the policy.
- The RC stack must carry the variable from the first image with this decision, or its storage is
  refused at start; the compose file ships it.
