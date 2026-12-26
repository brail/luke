# Luke Project — Claude Rules

## Rules of engagement (before every change)

1. List the files you intend to modify and explain your approach
2. Wait for confirmation if you touch more than 3 files or any of: RBAC/section definitions,
   AppConfigRegistry, pricing logic, the Prisma schema (`packages/db/prisma/*.prisma`), the release
   workflow, crypto or auth
3. **Never `git commit` without explicit approval** — show the diff, ask for confirmation, wait for
   the go-ahead, then commit

## Sessions, agents and models

luke-lead was named luke-backlog until 2026-11-10; older issues and notes use that name.

- **luke-dev** handles code: mini-plans, implementation questions, commits and pushes.
- **luke-lead** handles everything else: owner questions, decisions, triage, issues,
  advisories and design. Design areas run as its subagents, never as separate sessions.
- Queue owner questions on luke-lead's local, gitignored board
  (`.planning/backlog/board.md`) and ask them in batches. A decision counts only once
  recorded there. Do not send acknowledgement messages between sessions.

**Decision rights**

- The owner decides principles and requirements, security and exposure, release content
  and hotfixes, user-visible behaviour with real trade-offs, irreversible or costly
  choices, approval of each design part, and residual risk.
- luke-lead decides direct consequences of owner decisions, reversible technical choices
  that follow known practice within approved principles, and triage into existing issues.
  It informs the owner, who can reverse those decisions.
- luke-dev decides how and when to write code within the approved plan.

**Findings outside the task**

Any session or agent, reviewers included, that notices something off outside its task — a rule
broken in more than one place, a repeated workaround, a check weaker than its neighbours — sends
luke-lead what, where and which rule; it does not fix it in place or widen the task. luke-lead
checks for an existing issue and commissions one read-only assessment per class: count, real risk
versus form, and whether Semgrep or ESLint can prevent recurrence, with its exceptions. It records
the count, correction list and guard in an issue, or why no action is needed. Small findings are
grouped; ongoing units are not interrupted. Only rule changes or accepted risks need an owner
decision brief.

**Models and effort**

| Role | Model | Effort |
| --- | --- | --- |
| Main sessions: luke-lead and luke-dev | Opus, configured in user settings | high |
| Design author | Fable | medium |
| Independent plan or design reviewer | Codex; when unavailable, a Claude model different from the author's | medium; high for security, auth and RBAC, migrations and irreversible choices |
| Verification of applied findings | Sonnet | medium |
| Search, web reading, logs and summaries | Haiku; Sonnet when exact quotes matter | low or medium for Haiku; medium for Sonnet |
| `/code-review` | Its configured model | medium |

Use the role definitions in `.claude/agents/` when delegating these roles.
A reviewer runs on a model different from the author's; the `plan-reviewer` definition
says how. Apply invocation overrides when the role requires them; changing the model alone
does not change its declared effort.

**Escalation**

A session does not change its own model; escalate through delegation.

- Start at the role's level. For known hard work — new-area architecture, migrations,
  intermittent or production bug diagnosis, or irreversible choices — start one step
  up the ladder and declare it in the brief or plan.
- After the first failure, check context and scope, then raise effort one level,
  capped at high. A failure includes red tests, an unresolved verification finding,
  or a high-severity finding left unfixed.
- After the second failure, delegate analysis to a Fable subagent at high.
  Code edits stay with the main implementation session. When needed, the Fable
  subagent prepares a patch in a separate worktree.
- After the third failure, stop and bring the task to the owner.
- Use xhigh only with a declared justification; use max only at the owner's request.
- Record each escalation's trigger and outcome in the task's brief or plan.
  Review this standard at the next stable graduation using that log.

## Collaboration with Codex

Codex reviews and Claude Code implements, unless the owner explicitly assigns implementation to
Codex; Codex's side of this contract is `AGENTS.md`.

- Propose a Codex round for plans touching RBAC and section access, `AppConfigRegistry` and
  persisted configuration, pricing, the Prisma schema and migrations, the release workflow, crypto
  or auth; for security fixes, behavior changes visible to users, and design choices with several
  viable options. Not for mechanical units the compiler or tests prove, translations, or
  documentation fixes outside the two instruction files.
- State in every plan whether Codex reviews it and why. At most one Codex round per unit of work, on
  its plan, in a fresh session; reviewing the implementation needs an owner request. After CHANGES
  REQUIRED, apply the findings and have an independent verifier, selected under "Sessions, agents
  and models", verify them; if that verification fails, the findings stay open until corrected and
  verified again — the round limit implies no approval. A second Codex round only when the findings
  changed the design, or the owner asks.
- Before a round, run `node scripts/codex-budget.mjs`, a live read of the Codex limits that
  costs no model usage, and record its line in the plan before and after the round, with the
  effort used and the number of findings. Only `go` starts Codex (usage allowed, at most 50% of
  the 5-hour window and 80% of the week). On `insufficient` with `offerWait`, offer the owner a
  wait and a new check. Otherwise on `insufficient`, or on `unknown` (also report that the probe
  needs attention), use an independent read-only Claude reviewer selected under "Sessions,
  agents and models". If Codex stops on a limit mid-round, that reviewer completes the review
  and the plan records it. If the owner explicitly asked for Codex, report the limitation before
  substituting.
- Run Codex through the plugin's rescue task (`codex:codex-rescue`, read-only) on the model in
  `~/.codex/config.toml`, at the effort set under "Sessions, agents and models". Pass effort
  through `task`'s `--effort` option; `/codex:review` does not accept it.
- Hand off by reference — the brief, paths, `git diff --stat`, the gates already run, the acceptance
  criteria — never a pasted transcript or full diff.
- Codex plans changes to `CLAUDE.md`; Claude Code checks the plan against the repository, then
  implements it. Claude Code drafts changes to `AGENTS.md` and Codex reviews them. When Codex is
  unavailable, Claude Code plans the `CLAUDE.md` change and an independent Claude reviewer, selected
  under "Sessions, agents and models", reviews it.

## Canonical Language and Documentation Impact

- Write all technical prose — documentation, repository instructions, source comments,
  developer-facing diagnostics and logs — in English, whatever the language of the conversation.
  Italian is allowed only in genuine product UI and end-user interaction, pending the i18n cycle:
  the audience decides, not the file the text sits in.
- Quote product UI text in documentation as a code span (`` `Salva` ``).
- Italian documentation is only ever derived from the English source; do not design a translation
  layout or pipeline before a derived translation is authorized.
- An Italian historical record is translated meaning-preservingly or retired, an owner decision per
  document; a retired record keeps an English entry in the index that listed it, with its last path
  and the commit that holds it.
- An Accepted ADR's Context, Decision and Consequences are never edited; its Status changes only for
  an authorized supersession or deprecation. A statement of fact about the repository it no longer
  matches gets a dated entry in its final `## Errata`; anything that changes what it decides, requires or rejects needs a
  new ADR.
- Before staging or requesting commit approval for a code change, report
  `Documentation impact: none` with evidence, or `Documentation impact: update required` with the
  affected material and why.
- For changes to architecture, public or API behavior, configuration, operations, release or
  deployment, developer workflows or repository structure, invoke `/luke-docs audit` automatically.
  The audit is read-only; documentation writes are reviewed separately.

Rationale:
[ADR-030 (superseded by ADR-047)](docs/decisions/030-documentation-architecture-canonical-language-and-historical-records.md).
Operational learning: [current lessons](lessons.md), [lessons archive](lessons-archive.md).

## Monorepo

```
apps/
  web/          → Next.js + shadcn/ui (frontend, port 3000)
  api/          → Fastify + tRPC + Prisma (backend, port 3001)
packages/
  core/         → @luke/core: schemas, RBAC, pricing, storage, crypto, URL utils
  db/           → @luke/db: Prisma schema, migrations, generated client, createPrismaClient
  nav/          → @luke/nav: NAV sync layer
  calendar/     → @luke/calendar: calendar domain, Google sync, ICS generation
  eslint-plugin-luke/ → custom ESLint rules
```

- **No version numbers in this file**: read them from the workspace manifests
  (`apps/*/package.json`, `packages/*/package.json`, the root `package.json` for `engines` and
  `packageManager`) and their configs. `/luke-deps platform` keeps them coherent.
- `pnpm dev` starts everything via Turbo. If the API fails with "Cannot find module
  @luke/core/dist", stop `pnpm dev` and run `pnpm --filter @luke/core build`; a stale Turbo cache
  can also leave a `dist` missing.
- `apps/web` resolves `@luke/api` to its `dist` declarations: the API's `dev:types` watch refreshes
  them while dev runs; with dev stopped, `pnpm --filter @luke/api build` does.
- Never run emitting builds or tests (`pnpm build`, `pnpm test`, `pnpm typecheck`, the pre-push
  hook) in a worktree where `pnpm dev` runs: an interrupted build leaves a partial `dist`. Use a
  second worktree, or stop dev. `scripts/assert-no-dev.sh` refuses for the pre-push hook and the
  root rebuild scripts; before `pnpm --filter <pkg> build` or a bare `turbo run`, run it yourself.

## Stack Constraints

- **Package manager**: pnpm only — never npm or yarn. `pnpm --filter <app> <script>` from the root,
  or `pnpm -C <dir>`.
- **ORM**: Prisma, owned by `@luke/db` — the schema (`packages/db/prisma/*.prisma`: one file per
  domain plus a `schema.prisma` header), the migrations, `prisma.config.ts` and the generated client
  all live there. Import every Prisma type from `@luke/db`, never from `@prisma/client`
  (`@luke/no-restricted-module-references`); construct a client only through `createPrismaClient`
  (`.semgrep/rules/prisma-client-instantiation.yml`). Run `prisma` CLI commands from `packages/db/`.
  Domain seeds and the `db:*` operational scripts stay in `@luke/api`. `apps/api` keeps
  `@prisma/client` as a devDependency: its emitted declarations need it
  (`DECLARATION_GRAPH_DEPENDENCIES` in `tools/scripts/check-platform-integrity.ts`).
- **Raw SQL** only in `packages/nav/src/`, never in application logic. Exceptions, each with a
  justifying comment: the health-probe `SELECT 1` (`observability/readiness.ts`); a
  transaction-scoped advisory lock (`pg_advisory_xact_lock`, e.g. `acquireLastAdminLock`) or a row
  lock (`SELECT … FOR UPDATE` to exclude other row locks, including a foreign-key check's
  `FOR KEY SHARE`, e.g. `lockUserEmail` in `apps/api/src/lib/emailHelpers.ts`, or
  `SELECT … FOR NO KEY UPDATE` to serialize writes
  without blocking that check, e.g. `lockRow`, or `SELECT … FOR SHARE` to keep a checked row
  unchanged until commit without blocking other holders of the same lock, e.g.
  `lockActiveFunctions`) inside an interactive `$transaction`;
  application-domain queries that need SQL the ORM cannot express (e.g. `DISTINCT ON` +
  `json_agg ... FILTER`) — always the `Prisma.sql`
  tagged template, never `$queryRawUnsafe`/`$executeRawUnsafe`.
- **API layer**: tRPC for all dashboard/UI routes; direct Prisma for AI agent queries.
  tRPC queries never write; creation belongs in a mutation. The runtime guard
  (`apps/api/src/lib/readOnlyQuery.ts`, ADR-056) allows model reads and SQL-checked raw reads;
  `logAudit` writes outside the scope; all other Prisma operations in query scope are refused.
- **Validation**: Zod schemas from `@luke/core` — never redefine inline. The catalog is
  `packages/core/src/schemas/`: check there before creating a new one.
- **TypeScript**: strict mode — no `any`, no type assertion without an explanatory comment.
- **URLs in frontend**: never hardcode `localhost:3001` in `apps/web/src` — use `buildApiUrl()`,
  `buildTrpcUrl()` from `@luke/core` (the package publishes only `.` and `./server`, ADR-037).
  Enforced by `.semgrep/rules/no-hardcoded-api-url.yml`.
- **Outside systems**: in `apps/api` and the packages, every call to a system outside the stack
  goes through its family's boundary — an adapter builder that begins with
  `assertOutboundAllowed('<family>')`, or `outboundFetch('<family>', …)` from `@luke/core/server`
  — never the global `fetch`, an HTTP or socket module, or a client built elsewhere, so a
  non-production instance calls only what `LUKE_OUTBOUND_ALLOW` lists (ADR-058). Every call is
  refused until `initInstance` runs: a script opens its client with `createScriptPrismaClient`,
  which calls it. A new transport library goes into `.semgrep/rules/outbound-boundary.yml`, which
  enforces the rule (`luke-outbound-*`); a new family also into `OUTBOUND_FAMILIES`.

## Development Patterns — Mandatory Rules

1. **`$transaction` for every multi-table write** — writes to 2+ related tables always go inside
   `prisma.$transaction(async tx => { ... })`
2. **Individual try/catch in sync batches** — in `syncAll()` and similar, every `await syncXxx()`
   has its own try/catch: one error must not block the others
3. **Check-then-act must hold** — "read → validate → write" needs something that keeps the checked
   condition true until the write commits: a database constraint, a conditional write
   (`updateMany`/`deleteMany` carrying the condition, then its count), or a lock
   (`pg_advisory_xact_lock`, as `acquireLastAdminLock`) inside a `$transaction`. A `$transaction`
   alone is not enough: under READ COMMITTED its read holds nothing. A foreign key counts only for
   the property it enforces, and its refusal gets the check's answer, not a 500
   (`refuseOnForeignKey` for a single-constraint write, or `isForeignKeyViolation` for
   explicit handling, in `apps/api/src/lib/error.ts`)
4. **Audit logging on every mutation** — create/update/delete/restore/unlink → `withAuditLog`
   (`apps/api/src/lib/auditMiddleware.ts`) or `logAudit()` (`apps/api/src/lib/auditLog.ts`).
   Metadata keys are typed against `SAFE_KEY_LIST`: adding one is a decision that it is safe to
   persist. `metadata` is a spread-free object literal (`@luke/audit-metadata-object-literal`):
   write `x: cond ? v : undefined`, never `...(cond && { x: v })`. A key whose value is a map goes
   in `MAP_VALUED_KEYS`. Pre-session flows (login, email verification, password reset) write
   `actorId: null` and must still set `targetId` to the `User.id`
5. **`requirePermission()` on every protected endpoint** — READ → `entity:read`, CREATE →
   `entity:create`, etc. General-purpose reads stay on `read`. A preview of the mutation it
   precedes requires that mutation's permission. A read serving only an administration
   create/edit dialog or one of its tabs requires that dialog's or tab's permission, which may
   belong to another resource. A picker shared by create and edit accepts either permission.
   Each preview and dialog-only read carries an in-chain `// Rule 5:` comment immediately
   after its permission middleware, naming the mutation or sole consumer and explaining the
   permission choice. `.semgrep/rules/query-mutating-permission.yml` checks for the marker on
   `protectedProcedure` queries gated by a literal permission whose action is not `read`,
   `read_all`, `view_revisions` or `export`; `*:*` is excluded. Other permission forms and the
   exception's justification are reviewed (`luke-audit`).
   An endpoint that works only on the caller's own data uses `selfProcedure`
   (`apps/api/src/lib/trpc.ts`); one whose check
   `requirePermission` cannot express, or that is open to every signed-in user by design, carries a
   reasoned `// nosemgrep`. `sessionProcedure` requires a valid session only: no maintenance guard,
   no permission, never writes. Use it only for reads every signed-in user needs during maintenance;
   each use carries a reasoned `// nosemgrep` and is listed in ADR-042 (superseded by ADR-049).
   ADR-049 explicitly retains that list. A further use requires a new ADR superseding the
   permissions record in force (`docs/decisions/in-force/permissions.md`).
   `.semgrep/rules/procedure-requires-permission.yml` checks for permission
   middleware on both builders unless suppressed; `.semgrep/rules/session-procedure-read-only.yml`
   rejects `sessionProcedure` mutations and subscriptions. Suppression reasons, writes inside queries
   and the remaining procedure contracts are reviewed (`luke-audit`)
6. **Explicit `onDelete` on every Prisma `@relation`** — default `onDelete: Restrict`; `Cascade`
   only if intentional and commented (P13 in `tools/scripts/check-platform-integrity.ts`)
7. **Never duplicate schema/types** — if it exists in `@luke/core`, import it from there
8. **Indexes on FKs and filtered columns** — every FK and every column used in a WHERE (`isActive`,
   `vendorId`, ...) → `@@index([field])`. P13 checks the FK half only
9. **One version per external dependency** across the workspace manifests (P1); after every upgrade,
   align them all
10. **Never `console.*`** — API: `logger.*` (Pino); Web: `debugLog`/`debugWarn`/`debugError` from
    `lib/debug.ts`
11. **Context-dependent queries: explicit params** — every tRPC procedure that depends on
    brand/season receives `brandId`/`seasonId` as explicit Zod inputs, never from `userPreference`
    server-side. The frontend passes them from `useAppContext()` with
    `enabled: !!brand?.id && !!season?.id`. Reference: `pricing.parameterSets.list`
12. **Credential checks → IP + account rate limits** — login, password checks, LDAP binds and other
    guessable secrets require `keyBy: 'ip'` and identity buckets before verification. Random 256-bit
    token checks require the IP bucket; an account bucket is optional. Reference: `login` +
    `loginByUsername` in `apps/api/src/lib/ratelimit.ts`
13. **Server-to-server web→api calls forward the real client IP** — every fetch `apps/web` makes to
    `apps/api` on behalf of a user sends `X-Forwarded-For` through `forwardedFor()`
    (`lib/clientIp.ts`), inline in the call's headers
    (`.semgrep/rules/server-api-call-forwarded-for.yml`); without it every `keyBy: 'ip'` bucket
    collapses onto the web container. A new `keyBy: 'ip'` bucket on such a path comes with a test
    proving per-client behavior (see `blocks valid credentials too` in
    `apps/api/test/ratelimit.integration.spec.ts`). The proxy trust boundary is
    `apps/api/src/lib/trustProxy.ts`: never broaden it, or expose apps/api directly, without review
14. **Code comments always in English** — `//`, `/** */`, Prisma `///`, **including domain terms**
    (`stagione` → season, `campionario` → collection/catalog, `reso` → return). Merge logic on
    existing comments: `.claude/skills/luke-docs/references/inline-rules.md`
15. **An allowlist that gates persisted or displayed data is bound to a type** — every
    hand-maintained list of permitted keys/values (`SAFE_KEY_LIST`, `PRICING_CURRENCIES`, storage
    buckets, ...) gets `as const` plus a derived union used in its consumers' signatures, so a value
    outside it fails `tsc`. Such filters fail closed and silently. Never stack a second allowlist in
    front of the authoritative one

### Soft delete pattern

- `remove()`: `isActive=false` — never hard delete; `restore()`: `isActive=true`
- `list()`: filters `isActive=true` by default; `includeInactive=true` for administration views
  (the phase catalog also returns retired phases on `phase_catalog:read` to label history, ADR-049).
- In record-based lists (filters, summaries, exports), include retired values present in the records
  and mark them inactive. Offer active values plus the record's held value in pickers
  (see `apps/web/src/lib/catalogOptions.ts`).
- Inactive row in a table: `className={!item.isActive ? 'opacity-50' : undefined}`

## Dates & Time Zones

Helpers in `packages/core/src/utils/dateUtils.ts`, schemas in `packages/core/src/schemas/dates.ts`.
Rationale: ADR-035 (superseded by ADR-036) and ADR-036.

- Use core date helpers and schemas; keep calendar days, instants and wall times distinct.
- Calendar days are zone-free; UTC-midnight storage is an encoding.
- Deadlines, lateness, working days, locks, deadline notices, weekly sales, calendar cloning, template
  application and the backup slot use `app.defaultTimezone`.
- Everything else a person reads or types — UI, exports (the audit export aside), emails, digests — uses
  the server-resolved profile zone; wait until it is available.
- The browser zone only proposes profile updates and dates instants before sign-in, naming the zone;
  world clocks name explicit zones.
- Shift days with core helpers; preserve instant precision and document DST behavior.
- Validate generated and external dates (holiday import, NAV, audit metadata) where they are written or
  read; a reader degrades one bad value instead of failing the whole result.
- Format instants through core with explicit zone and locale, calendar days without a zone; the audit
  export declares UTC, other exports name the profile zone.

## AppConfig System

All runtime configuration lives in the `AppConfig` table (Postgres KV), and `AppConfigRegistry` in
`packages/core/src/schemas/config.ts` is the **single source of truth**. Rationale: ADR-018.

- **Never `process.env.*` in application code** — read AppConfig with `getConfig`, `getTypedConfig`,
  `getConfigOrDefault` or `getStoredConfigOrDefault` (`apps/api/src/lib/configManager.ts`) or the
  tRPC config router. Env vars only for bootstrap
- **Every new config key goes in `AppConfigRegistry`** with its Zod schema, numeric bounds included.
  `saveConfig` and `saveConfigs` accept only `BatchConfigKey`: registry keys excluding
  `DEDICATED_WRITERS` in `apps/api/src/lib/configManager.ts`, refused at runtime too.
  They validate values before writing. Never widen a schema to accommodate a write:
  "not configured" is an absent key (`null` in a permitted `saveConfigs` batch, or
  `deleteConfig`), never `''`.
- **A form that writes several generic-writer keys calls `saveConfigs` once**, so a failure
  leaves the stored form as it was (`apps/api/test/configFormAtomicity.integration.spec.ts`).
  Keys with dedicated writers follow those writers' transaction contracts.
- `auth.strategy` and `auth.ldap.enabled` use `saveAuthConfig`
  (`apps/api/src/services/authConfig.service.ts`); the seed (`auth.strategy` only) and a full
  restore are operational exceptions. It validates the values, then reads, checks and writes in one
  transaction, taking `acquireLastAdminLock` before `acquireAppConfigWriteLock`. It refuses a
  resulting `ldap-only` configuration with LDAP disabled. When the batch writes `auth.strategy` as
  `ldap-only`, it also requires at least one break-glass administrator at commit, as counted by
  `countBreakGlassAdmins`: active, approved, with a LOCAL credential matching the current username
  and verified email when required. This is a check at the strategy write, not a permanent
  minimum. `saveConfig`, `saveConfigs` and the generic config writes refuse both keys
  (`setMultiple` and config import report them per entry), and the config router never deletes
  them (`UNDELETABLE_CONFIG_KEYS`); `deleteConfig` itself removes any key.
- Stored values are strings: `integerConfigSchema(Inner)` for integers, with integer and range
  validation in `Inner` — never bare `z.coerce.number()`; `booleanConfigSchema` for booleans;
  `jsonConfigSchema(Inner)` for JSON — never a bare `.transform(s => Inner.parse(JSON.parse(s)))`,
  which throws through `safeParse`
- **Defaults live once in `APP_CONFIG_DEFAULTS`**, in the stored string form; read such a key with
  `getConfigOrDefault`, never with a call-site fallback or coercion. It also falls back, with a
  warning, on a stored value the registry refuses; where that fallback would silently do the wrong
  thing (the storage provider's `storage.type`, `backup.schedule.scope`), read with
  `getStoredConfigOrDefault`, which throws `InvalidStoredConfigError` and leaves the caller to refuse
  the operation. Credentials have no default: their readers refuse to start (`loadS3Provider`,
  `getSmtpConfig`)
- `getConfig` always decrypts rows marked `isEncrypted`; it has no `decrypt` option. Typed and
  default readers use this behavior. Decryption errors propagate. Use masked reads
  (`getConfigsMasked`, `listConfigsPaged`) at outbound boundaries and when only existence is needed;
  never expose stored ciphertext or decrypted diagnostic values. For numbers and booleans use the
  typed readers, never `parseInt`/`=== 'true'` on a `getConfig` result
- `SECRET_CONFIG_KEYS` in `packages/core/src/schemas/config.ts`, bound to `AppConfigKey` with its
  derived `SecretConfigKey`, defines mandatory encryption. Every writer, including seeds and
  dedicated writers, must enforce it regardless of caller flags. Audit metadata, responses and
  import previews use the effective encryption decision. Validate plaintext before encryption.
- `PLAINTEXT_CONFIG_KEYS`, bound to `AppConfigKey` with its derived `PlaintextConfigKey`, defines
  keys that must remain plaintext for their non-decrypting readers; `storesEncrypted` ignores caller
  encryption flags for these keys.
- In `saveConfig` and `saveConfigs`, omitting `encrypt` preserves the stored encryption choice; a
  new key defaults to plaintext. Explicit flags remain subject to `SECRET_CONFIG_KEYS` and
  `PLAINTEXT_CONFIG_KEYS`. JSON imports retain their explicit encryption semantics.
- `CRITICAL_CONFIG_KEYS`: only `auth.strategy`. Add a key only if its absence must block boot

## Auth & Crypto — DO NOT TOUCH without an explicit request

- Master key: `~/.luke/secret.key` (32 bytes, mode 0600), auto-generated on first boot. Its scope,
  derived secrets and rotation limits: ADR-020
- Crypto utilities are **server-only** — import from `@luke/core/server`, never from `@luke/core`
  (throws in the browser)
- `packages/core/src/crypto/secrets.server.ts` — don't modify without a comment explaining the
  security intent

## RBAC & Section Access

Two distinct layers that must stay in sync.

**Layer 1 — Resource:Action** (`packages/core/src/auth/permissions.ts`): roles `admin` (`*:*`),
`editor`, `viewer`.

- Always `hasPermission(user, 'resource:action')` — never inline `user.role === 'admin'`
- Every protected tRPC endpoint: Development Patterns rule 5
- An admin-only operation on a resource another role holds through `resource:*`, a permanent
  delete, or one that acts on authorization itself (section access management) requires `*:*`
  (ADR-029 (superseded by ADR-049), ADR-038 (superseded by ADR-049),
  ADR-042 (superseded by ADR-049))
- Exception: permanent removal of pricing parameter sets requires `pricing:delete` (#130).
  Only admin currently holds it, through `*:*`; editor and viewer retain read-only pricing access.
- A person reference in another record exposes only `id`, `username`, `firstName`, `lastName`:
  use `PERSON_REFERENCE_SELECT` (`apps/api/src/lib/personReference.ts`). Reading another user's
  email, last login, presence or account status requires `users:read`.

**Layer 2 — Section visibility** (dot-notation: `product.pricing`, `settings.ldap`, ...):

- `effectiveSectionAccess()` resolves a leaf section by kill switch → user override → role default →
  RBAC fallback; a parent is on iff at least one of its children is, takes no override, and a parent in the
  kill switch disables its group. The role default is `SECTION_ACCESS_DEFAULTS` with
  `rbac.sectionAccessDefaults` merged over it per section (ADR-027)
- **New section = update THREE places in sync**: `sectionEnum`, `SECTION_TO_PERMISSION`,
  `SECTION_ACCESS_DEFAULTS` (all three roles)
- For resources mapped to leaf sections, every role holding a mutating permission must have at
  least one mapped leaf visible in `SECTION_ACCESS_DEFAULTS`; every default-visible leaf must
  have its mapped permission granted. `sectionHierarchy.test.ts` enforces this static invariant;
  runtime section overrides never grant resource permissions
  (ADR-038 (superseded by ADR-049), ADR-042 (superseded by ADR-049)).
  `applySectionOverride` (`apps/api/src/services/sectionAccess.service.ts`) is the shared path
  for `sectionAccess.set` and `users.approvePending`. It rejects leaf overrides `true` with
  `BAD_REQUEST` unless the target user's role holds the mapped permission
  (`sectionPermissionHeld`, `packages/core/src/rbac/effectiveAccess.ts`).
  `sectionAccess.setRoleDefaults` likewise rejects role defaults `enabled` without that permission.
  Disabling or reverting to auto needs no mapped permission; recovery guards still apply.
  Stored violations are logged at every API start, never automatically changed (ADR-043).
  The writers enforce this: when turning a leaf on, `setOverride` holds a `FOR SHARE` lock on
  the target user's row until commit; `setRbacSectionDefaultsTx` throws
  `SectionPermissionMissingError` before writing a refused map.
- Every role's non-mutating grant (`read`, `read_all`, `view_revisions`, `export`) must have a
  leaf on the same resource visible in `SECTION_ACCESS_DEFAULTS`, or a typed role/permission
  entry with a consumer reason in `READ_GRANT_EXCEPTIONS` in `sectionHierarchy.test.ts`.
  The administrator's `*:*` is declared there separately.
- `withSectionAccess` guards only a section without children (it throws when the procedure is
  built); `Resource:Action` stays the API boundary
- Dedicated RBAC writers: `saveSectionsDisabled` saves `app.sections.disabled` with its
  last-admin guard and critical audit row in one transaction; `setRbacSectionDefaultsTx`
  saves `rbac.sectionAccessDefaults` inside the caller's guarded transaction.
  `saveConfig` and `saveConfigs` refuse both keys, including batch removals;
  `deleteConfig` can still remove either.
- `saveSectionsDisabled` invalidates the RBAC cache after commit; `deleteConfig` does so
  after its transaction for an `rbac.*` key or `app.sections.disabled`.
  Callers of `setRbacSectionDefaultsTx` must invalidate after their transaction commits,
  as `sectionAccess.setRoleDefaults` does.

## LDAP

- Four strategies via `auth.strategy`: `local-first` | `ldap-first` | `local-only` | `ldap-only` —
  never hardcode
- Circuit breaker active (`auth.ldap.resilience.*`) — don't bypass the resilience wrapper
- Build every ldapts `Client` through `createLdapClient` (`apps/api/src/lib/ldapTls.ts`), which
  applies `ldapClientOptions` and the outbound check (ADR-058); never disable TLS certificate
  verification (a test fixture that must carries a reasoned `// nosemgrep`).
  `luke-ldap-client-options` and `luke-tls-verification-off` in
  `.semgrep/rules/ldap-client-tls-options.yml` enforce the options and the verification,
  `luke-outbound-boundary` the check.
- `auth.ldap.roleMapping`: JSON string mapping LDAP groups → Luke roles

## Pricing Engine

- Three modes in `PricingModeSchema`: `forward` | `inverse` | `margin`
- **Write reserved to admin** — `pricing:update` is not in the editor role. Never expose
  parameter-set mutations to the editor
- `PricingParameterSetInputSchema` defines all fields; calculations are always scoped to `brandId` +
  `seasonId`
- Currencies: only those in `PRICING_CURRENCIES` (`packages/core/src/schemas/pricing.ts`)

## Collection Layout

Two-level model: **Groups** contain **Rows**, independent ordering.

- At most `COLLECTION_COLUMNS_MAX_VISIBLE` toggleable columns visible at once, besides the
  always-visible `#`, `line`, `skuForecast`, `actions`; hidden by default:
  `COLLECTION_COLUMNS_DEFAULT_HIDDEN`
- Gender: `COLLECTION_GENDER`. Strategy, line status and the other dropdown values come from the
  `CollectionCatalogItem` catalog, progress from the phase catalog (`phaseId`) — never a hardcoded
  list; `COLLECTION_STRATEGY`/`COLLECTION_STATUS` are only the catalog's default values
- `skuBudget` belongs to the Group, `skuForecast` to the Row — don't swap them
- Photo upload: `buildCollectionRowPictureUploadUrl(rowId)` — never manual paths

## Storage Layer

- Never handle files outside an `IStorageProvider` implementation
- Valid buckets: `APP_STORAGE_BUCKETS` in `packages/core/src/storage/types.ts` is the only list
- Always use the URL builders in `@luke/core` — never construct `/upload/...` paths by hand
- `storage.local.enableProxy`: read from config, never hardcoded

## NAV / packages/nav

NAV table details and sync decisions: `docs/nav-integration.md`

- Table names: always `[${sanitizeCompany(config.company)}$TableName]`
- `packages/nav` does NOT import from `apps/api` — config is injected via `GetConfigFn`
- New sync modules: `buildNavSyncFilter` + `buildWhereClause` + `processInBatches` from
  `sync/utils.ts`, batches of 100, requests from `createSyncRequest`
- Wrap NAV replica + local upsert in `prisma.$transaction()` (Development Patterns rule 1)
- Never auto-reactivate soft-deleted entities during sync; sync only updates fields coming FROM NAV
  (typically `name`) — never `isActive` nor enriched fields
- New queries/types: `packages/nav/src/queries/` and `packages/nav/src/types/`
- `Brand.code` max 20 chars, `Season.code` max 10 chars (NAV nvarchar)
- DAB: only an LLM→NAV bridge, never the sync layer

## Frontend — apps/web

### shadcn/ui strict

- Only shadcn/ui components — never import Radix directly, never MUI. New components via CLI:
  `pnpm dlx shadcn@latest add <component>`
- Tailwind utility classes only — no `style={{}}`, no CSS modules. Arbitrary values (`w-[327px]`)
  only with a justifying comment
- Colors via CSS variables (`--background`, `--primary`, ...) — never hardcoded hex/rgb
- className always via `cn()` from `lib/utils`; multiple variants → CVA

### Mandatory UI Patterns

**Permission-aware UI** (consistent across all pages):

- Creation buttons: `<CreateActionButton>` — always visible, disabled + tooltip without the
  permission
- Table actions: Edit/Delete always visible, disabled + tooltip without the permission, message "You
  don't have permission to [action] [resource]". Always `<PermissionButton>`, or
  `<PermissionTooltip>` when the control is not a `Button` — never a hand-rolled wrapper
  (`@luke/no-unreachable-disabled-tooltip`)
- One tooltip per control; group only controls that share the exact same message — a group tooltip
  carries one message and changes the tab order
- `TooltipProvider` is mounted once, in `components/Providers.tsx` — never add another: a local one
  makes neighbouring tooltips re-wait the full delay
- Config pages (mail, storage, LDAP): save button gated on `can('config:update')`

**Delete confirmation**: always `<ConfirmDialog>` from `components/ConfirmDialog.tsx` — never
`globalThis.confirm()`.

**Paged tables and option lists**: never present a table's first page as the whole list.
Cursor-paged lists use `LoadMoreButton` (`components/LoadMoreButton.tsx`) for the loaded count
and `Carica altri` while more pages exist; numbered pagination remains allowed.
Pickers and filters read a whole-set source for eligible options or a server-side search that
visibly signals more results; never derive their options from a list's first page.

**Permission hooks**: `usePermission`: `can()`, `isAuthenticated()` — YES parentheses. There is no
role helper on purpose: check a permission, never a role name.

**Error handling**: `getTrpcErrorMessage(error, entityOverrides?)` from `lib/trpcErrorMessages.ts`.
For `SERVICE_UNAVAILABLE`, it selects the text from the server's `data.unavailableReason`,
with a neutral fallback for a missing or unknown reason; per-code overrides cannot replace it
(`TrpcErrorOverrides`).

**i18n (future)**: don't block current work on it, but keep dates, numbers and UI strings
extractable — no hardcoded strings deep in nested components.

**Import order**: groups builtin, external, internal (`@luke/**`, `@/**`), parent, sibling, index,
type — a blank line between groups, alphabetical within each. Enforced by `import-x/order` in
`eslint.config.mjs`. Run it from the package that owns the files (root-owned files from the
root), e.g. `pnpm -C apps/web exec eslint --fix <files>` with paths relative to it: ESLint reads
`apps/web`'s accepted debt (`eslint-suppressions.json`) only from the working directory.

## Env Policy — Firm Architectural Rule

`.env` allows ONLY infrastructural bootstrap. Everything else goes in AppConfig.

**Allowed in API `.env`**: `DATABASE_URL`, `PORT`, `HOST`, `NODE_ENV`, `LUKE_CORS_ALLOWED_ORIGINS`,
`LUKE_TRUSTED_PROXY_CIDR`, `OTEL_*`, `LOG_LEVEL`, `APP_VERSION`, `LUKE_INSTANCE_ROLE`,
`LUKE_OUTBOUND_ALLOW`. An invalid `LUKE_TRUSTED_PROXY_CIDR` stops apps/api at boot, and so does a
missing one in production (`apps/api/src/lib/trustProxy.ts`). `LUKE_INSTANCE_ROLE` — bootstrap
instance role (`production` or `non-production`); absence defaults to `production`, and any other
value refuses API startup before database access or scheduler startup
(`apps/api/src/lib/instanceRole.ts`). `LUKE_OUTBOUND_ALLOW` — bootstrap outbound allowance for a
`non-production` instance, read once at startup as a comma-separated list from
`OUTBOUND_FAMILIES`; absence allows none, and a malformed value, or any value on a `production`
instance, refuses API startup at the same point (same file); the allowance is never stored in
AppConfig or restored from a backup.

**Allowed in Web `.env`** (framework exceptions): `INTERNAL_API_URL`, `NEXT_PUBLIC_FRONTEND_URL`,
`NEXTAUTH_URL`, `NEXTAUTH_SECRET`, `NEXT_PUBLIC_APP_VERSION`, `NEXT_PUBLIC_LUKE_DEBUG_UI`.

`APP_VERSION` and `NEXT_PUBLIC_APP_VERSION` are build-time metadata injected as a Docker `ARG`/`ENV`
from the git tag in CI — never read from AppConfig.

**Forbidden in `.env`**: SMTP, LDAP, storage credentials, tokens, application passwords.
`assertEnvPolicy()` in `apps/api/src/lib/envPolicy.ts` blocks apps/api's boot in production on
`SMTP_*`, `LDAP_*`, `JWT_*`, `NEXTAUTH_*`, `*_SECRET`, `*_PASSWORD`, `*_API_KEY`, or `*_TOKEN`;
outside production, it logs a warning instead.

Both apps/api and the apps/web Node.js server refuse to start in production when
`NODE_TLS_REJECT_UNAUTHORIZED` is exactly `0`, which disables TLS certificate verification
by default; outside production, they log a warning instead. The value check and diagnostic
are shared through `@luke/core`. The API's name-based denylist does not apply to apps/web.

## Prisma Migration Workflow

Every physical datamodel change — a model, enum, field, relation, mapping, default, index or
constraint, in any `packages/db/prisma/*.prisma` file — requires a versioned migration. A change
confined to `generator`/`datasource` in `schema.prisma` does not, when `prisma migrate diff` proves
no physical difference. Workflow (temporary Postgres on port 5433 → `migrate dev` → `db push` on
5432 → commit the migration file): **`docs/prisma-migration-workflow.md`**

In production `entrypoint.sh` runs `prisma migrate deploy`. Never `prisma migrate reset` in
production.

## Versioning & Release

Rationale: `docs/decisions/033-release-identity-versioning-contract-and-release-trains.md`.
Procedure: `README.md` (Release), `tools/README.md`; mechanics: `tools/scripts/check-release-*.ts`.

**SemVer**: `patch` = fix/refactor/chore/migration without a feature; `minor` = new visible
functionality; `major` = breaking change to a supported compatibility contract.

**`!` / `BREAKING CHANGE` only for a contract supported across an upgrade**: the external API
surface; persisted data and migration compatibility; supported configuration (AppConfig keys and
their values, `.env` bootstrap); the deployment/upgrade contract (image tags, volumes, entrypoint
behaviour). A change whose callers all live in this repo and move in the same commit is `feat` or
`fix` — `apps/web` is not an outside client.

**Cutting a release**: `pnpm release:prepare <tag>` is the only entry point. You name the version;
one below the minimum bump the commits since the base require is refused, with no override. It
writes only `CHANGELOG.md`.

1. `pnpm release:prepare <tag>`
2. `git diff` — review the CHANGELOG section
3. `git commit -am "chore(release): notes for X.Y.Z"` (after approval)
4. Publish the commit before the tag — the provenance gate refuses a tag whose commit the remote
   line lacks. A candidate: `git push origin <train branch>`, then wait for its CI. A stable
   version: push it on `release/<tag>` and merge that pull request into `main` (merge commit;
   `main` takes no direct push)
5. `git tag <tag> && git push origin <tag>` — on the stable line the tag goes on the merge commit
   (`origin/main`); one tag per push, never `--tags`

Never commit an `## [Unreleased]` heading. `.husky/pre-push` is early feedback; `release.yml` decides.

**Release trains**:

- One target per train: `vX.Y.Z-rc.1`, `rc.2`, … then `vX.Y.Z`. The target is frozen at rc.1 and the
  counter advances by exactly one
- A breaking change that raises the minimum bump above the frozen target ends the train: no further
  candidate, no graduation. Its rc tags stay; the next train starts at the higher version
- A graduation publishes the last candidate's tree unchanged (`CHANGELOG.md` aside). A later change
  ships as another candidate first, in a commit that produces release notes — not only a default
  `Merge …`, a `style:` or a `chore(release)`
- Merge the train into `main` with a merge commit (never squash), then graduate. A change that
  reaches `main` before the stable tag goes back through the train: `git merge --no-ff main`, cut
  the next candidate, merge again

**Release flow**: push or PR → CI (`CI gate`; images built, never published); tag → provenance gate
→ tagged-tree check → CI → images → `ghcr.io` (`rc-latest` from the train, `latest` + `X.Y` from
`main`) → GitHub Release `Luke X.Y.Z` (stable tags only: the tag's CHANGELOG section) → manual
redeploy of the stack (nothing redeploys it automatically). Runtime images carry runtime
dependencies only (ADR-028). **NEVER delete the `luke_api_data` volume** — the master key lives
there.

**A `develop-X.Y` branch dies when its stable tag is cut**, not at the merge: never reactivate it or
backport onto it; the next cycle opens a new branch cut from `main`.

**When switching develop branch** (e.g. `develop-2.1` → `develop-2.2`): update the `branches` list
in `.github/workflows/ci.yml` (`push` and `pull_request`) and `env.RELEASE_TRAIN_BRANCH` in both
`.github/workflows/security.yml` and `.github/workflows/release.yml` — `pnpm check:workflows`
(inside `pnpm check:drift`) fails on a miss; security.yml's `push` pattern, `docs.yml` and
`dependabot.yml` need no edit. Merge these updates into `main` through a pull request first,
then create and push the new train branch from the updated `main`: the scheduled
`osv-weekly-release-train` job reads `RELEASE_TRAIN_BRANCH` from the default branch's
`security.yml`. Complete both steps before the next scheduled scan; the weekly job fails
if the configured branch is absent, while `check:workflows` only reports a note.
Delete the old branch locally. The owner deletes it from the remote right after its stable
tag is cut — ruleset 22082018 forbids deleting `develop-*` until the owner lifts that rule — so the
provenance gate stops accepting candidates from it.

**CI workflows**:

- On `main` and the active release train, a push confined to the documentation allowlist
  (`push.paths-ignore` in `ci.yml`) skips the `ci.yml` push run; `docs.yml` runs
  `pnpm check:drift` instead. Runtime evidence must come from a successful full CI run
  for the unchanged runtime tree. Pull requests still run full CI
- Change the allowlist and `tools/scripts/check-workflow-paths.ts` together; never a global pattern
  like `**.md`, never a path filter on `pull_request`. `CHANGELOG.md`, workflows, Markdown inside a
  source tree and test fixtures are not documentation: a fixture lives in its test tree, never under
  `docs/`
- `main` requires exactly `CI gate` and `Security gate`; never require them, or the path-filtered
  `Documentation drift`, on `develop-*` or `release/*`. A new CI job or PR-relevant scan goes in its
  gate's `needs`, and never `continue-on-error:` in `ci.yml` or `security.yml` —
  `check-workflow-paths.ts` checks both. A gate change lands on
  `main` before `main`'s ruleset may depend on it
- Both gated workflows pin `pull_request` types to `opened`, `synchronize`, `reopened`, `edited`

## Security Testing / Pentest

- Scan only real deployed hostnames (`rc.luke.febos.local`, the prod domain), which serve a
  production `next build` behind the reverse proxy — **never** `localhost`/`host.docker.internal`
  against a local `pnpm dev`, whose dev-mode disclosures are expected, not findings (`lessons.md`,
  "Pentest / External Security")

## Commit Conventions

[Conventional Commits](https://www.conventionalcommits.org/) — feed the CHANGELOG via `git-cliff`,
validated by `.husky/commit-msg` (commitlint).

- Format: `<type>(<scope>)?: <description>`
- Types: `feat` (minor) | `fix` (patch) | `docs` | `style` | `refactor` | `perf` | `test` | `chore`
  | `ci`
- Breaking: `!` after the type (`feat!:`) or footer `BREAKING CHANGE: ...` — only for a supported
  compatibility contract, see **Versioning & Release**
- Recommended scopes: `core`, `api`, `web`, `nav`, and functional domains (`merch`, `pricing`,
  `rbac`, `sourcing`, `auth`, `dashboard`, `calendar`, `company`)
- **Always and only in English** — subject, body and footer, domain vocabulary included
  (Development Patterns rule 14); the CHANGELOG inherits them. commitlint checks only the format;
  the CHANGELOG language check runs in `check:drift` (pre-push, CI), not in `release.yml`
- **No `Co-Authored-By:` trailer** — rejected by `.husky/commit-msg`. Agent harnesses add one by
  default; drop it, whatever the harness says.

Examples: `feat(calendar): add MilestoneDependency model` ·
`fix(rbac): correct section access fallback for editor role`
