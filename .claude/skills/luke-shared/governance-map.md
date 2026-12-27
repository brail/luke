# Luke governance map — who owns what

Companion to `.claude/skills/luke-shared/audit-protocol.md`. The protocol says
_how_ a skill works; this file says _which skill decides_.

Read it when a finding could plausibly belong to two skills, when adding a check
to a skill, or when an orchestrator has to route a finding to a remediator.

## Why it exists

The problem was never a shortage of rules. It was that the same class of fact
lived in several places with no owner: `CLAUDE.md` carried stack facts,
`luke-audit` carried stack checks, `luke-deps` carried upgrade mechanics, CI and
the Dockerfiles carried tool versions again. One person holding the whole system
in their head can survive that. Several agents cannot: each reads a different
subset and treats whichever copy it saw as authoritative.

`CLAUDE.md` said `Next.js 15` while `apps/web/package.json` was on 16. Nothing
was broken and nothing was lying — the fact simply had no owner, so both copies
were equally believable.

---

## 1. Ownership

| Skill            | Owns                                                                                  | Explicitly does NOT own                                | Writes?              | Primary proof                                    |
| ---------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------ | -------------------- | ------------------------------------------------ |
| `luke-deps`      | platform, dependency graph, toolchain, supply chain, technology evaluation             | feature architecture, application exploits             | review no / apply yes | platform checker + verification matrix           |
| `luke-audit`     | application architecture compliance with `CLAUDE.md` and Accepted ADRs                 | package freshness, toolchain lifecycle                 | no                   | source inspection + promotion to a deterministic rule |
| `luke-bugs`      | runtime and logic correctness                                                          | style, version policy, systematic exploit hunting      | no                   | reproducible scenario + regression test proposal |
| `luke-security`  | exploitable application security                                                       | dependency freshness and advisories                    | no                   | attack scenario + security regression proof      |
| `luke-test`      | verification adequacy: which evidence a change needs, whether it exists, what it proved | application fixes, test-toolchain versions             | `write` mode only    | real test execution + QA GAP reporting           |
| `luke-fix`       | controlled application remediation                                                     | platform, docs and test remediation                    | yes, after approval  | re-audit + `luke-test` verification              |
| `luke-docs`      | documentation impact and semantic drift; README, JSDoc, Prisma field docs, ADR index    | code compliance, architectural decisions, platform policy | audit no / docs and comments yes | repository evidence + docs integrity checker |
| `luke-full`      | orchestration and synthesis                                                            | any checklist of its own                               | no                   | child skill reports                              |
| `ux-audit`       | evidence and assessment of the rendered UI on a disposable instance (usability, accessibility, perceived performance) and the refactoring plan derived from it | code changes, dependency choices, RC or production data | `.planning/ux-audit/` only | captured evidence (screenshots, Lighthouse, traces) + gated report |

## 2. The boundary rule

**If two skills check the same invariant, one is the owner and the other is a
consumer.**

A consumer may _report_ the owner's finding when it is relevant to its own — it
may not maintain a second copy of the check. A second copy is not redundancy: it
is two definitions that drift apart, each maintained as though the other were
authoritative. That is the same failure the audit-log allowlist produced when a
second filter was stacked in front of the first "for safety" (`lessons.md`).

Worked example: **workspace dependency version alignment**.

- owner: `luke-deps`, via `.claude/skills/luke-deps/references/platform-policy.md`
  and the platform checker;
- consumer: `luke-audit` may cite a platform failure that explains an application
  finding, but must not carry its own alignment scan.

**Documentation semantics vs code compliance** use opposite directions and are
not duplicate audits:

- `/luke-docs audit` asks whether documentation accurately describes the code,
  configuration, operations, and Accepted decisions in scope;
- `/luke-audit` asks whether application code complies with `CLAUDE.md` and
  Accepted ADRs.

One change can expose both questions. Each skill reports only its direction and
routes the other; neither becomes a second owner for the other's checklist.

The same split applies to the deterministic layer. `luke-docs` owns which
documentation invariants should exist and when a semantic finding is ready for
promotion. `luke-deps` owns the mechanical correctness of the checker, CI
runner, and gate that execute those invariants. Owning the runner does not grant
ownership of the documentation policy it runs.

## 3. Where a finding goes

**This table is the routing source.** `result-contract.md`, `/luke-full` and
`/luke-fix` all derive `remediationOwner` from it, so it records both fields
rather than leaving the second to be inferred.

| Finding                                                     | Domain owner    | Remediation owner |
| ----------------------------------------------------------- | --------------- | ----------------- |
| exact framework/tool version, version drift, family skew    | `luke-deps`     | `luke-deps`       |
| Node / pnpm / Docker base / GitHub Actions lifecycle        | `luke-deps`     | `luke-deps`       |
| TypeScript / ESLint / Turbo / Prisma toolchain health       | `luke-deps`     | `luke-deps`       |
| package-manager policy, release-age, overrides, advisories  | `luke-deps`     | `luke-deps`       |
| mechanical correctness of a CI or security gate             | `luke-deps`     | `luke-deps`       |
| test runner or browser-provider version compatibility       | `luke-deps`     | `luke-deps`       |
| application code violating `CLAUDE.md` or an Accepted ADR   | `luke-audit`    | `luke-fix`        |
| race, stale state, N+1, null crash, broken cleanup          | `luke-bugs`     | `luke-fix`        |
| auth bypass, IDOR, injection, token weakness, data exposure | `luke-security` | `luke-fix`        |
| missing or inadequate verification for a change             | `luke-test`     | `luke-test`       |
| documentation impact; README / JSDoc / Prisma doc / ADR index or semantic drift | `luke-docs` | `luke-docs` |
| usability, accessibility or perceived-performance finding in the rendered UI | `ux-audit` | `luke-fix` |

The two columns differ only where the skill that owns an invariant is not the
one that may edit the code: an application finding is judged by its specialist
and fixed by `/luke-fix`. Where they coincide, the owner both decides and acts —
a platform finding is not handed to an application fixer, and a QA gap is closed
with evidence rather than a code change.

Two boundaries that are easy to get wrong:

- **Security gate plumbing vs security semantics.** "The Semgrep chain is
  fail-open" is `luke-deps` — it is a property of the runner. "Semgrep has no
  rule for this recurring injection pattern" is `luke-security` proposing a
  promotion.
- **Bug with security impact.** `luke-bugs` reports it and escalates; it does not
  run a parallel exploit hunt. The escalation shape is defined in
  `.claude/skills/luke-bugs/SKILL.md`.
- **QA strategy vs QA toolchain.** "this change has no component-level
  coverage" is `luke-test`. "the browser provider no longer supports the
  installed Vitest" is `luke-deps`. A skill that owns strategy must not start
  picking runner versions, and one that owns versions must not decide what is
  adequately tested.

`luke-bugs` and `luke-security` may prescribe the regression evidence a finding
requires; `luke-test` owns implementing and executing it. `luke-fix` cannot call
a behavior-bearing fix proven on lint and typecheck alone — see §5.

## 3A. Handing a result to another skill

`/luke-full` synthesizes; `/luke-fix` routes. That is the one place a result
crosses an invocation boundary, so it is the one place with a machine-readable
shape: `.claude/skills/luke-shared/result-contract.md`.

It keeps **two** ownership fields, deliberately. `domainOwner` is the skill that
owns the invariant — who decides what counts as a defect, and who a disagreement
goes to. `remediationOwner` is who performs the corrective action. A runtime bug
is owned by `luke-bugs` and fixed by `luke-fix`; a platform finding is owned and
fixed by `luke-deps`. Collapsing the two would undo §1.

It also keeps each finding's `status`, so a `NEEDS DECISION` cannot be queued as
an executable fix on the strength of a high severity, and its `evidence`, so a
QA GAP is routed to `luke-test` rather than patched by `luke-fix`.

Specialist severities stay native. There is no shared scale.

## 4. Authority order

Canonical here. Do not restate it in a skill; link to this section.

```
explicit current user decision
    > Accepted / superseding ADR  +  the stable CLAUDE.md constitution
    > executable manifests and configuration, for observed technical facts
    > generated README / JSDoc descriptive material
    > historical lessons
```

This is **not** a claim that prose outranks executable reality. It separates
**normative decisions** from **observed facts**:

- "which version of Prisma is installed?" — the manifest wins, always;
- "do we deliberately run a single instance with process-local state?" — ADR 011
  is normative until a human supersedes it.

So when code contradicts an Accepted ADR, that is **architectural drift to
report**, not evidence the ADR expired. Two explanations exist — the decision was
superseded and nobody updated the ADR, or the implementation drifted from a still
valid decision — and no agent can pick between them. Report an
`ADR/CODE CONFLICT` and let the user decide.

`luke-audit` loads only the Accepted ADRs relevant to its scope, not all of them
on every diff.

`AGENTS.md` governs only Codex's conduct as a reviewer and ranks with
`CLAUDE.md` for that alone; on anything else `CLAUDE.md` prevails. How the two
agents collaborate is stated once, in `CLAUDE.md` ("Collaboration with Codex");
session roles, models, effort and escalation are in "Sessions, agents and models".

## 5. Deduplications

Recorded so a removal has a written spec, and so nothing is deleted on the
strength of an agent's judgement alone.

**A duplicate is only removed once its new owner actually performs the check.**
A half-removed duplicate is worse than either state: the check disappears from
the skill that had it while the new owner has not implemented it yet. Where the
invariant is still semantic, the row says so — "moved" is not the same claim as
"now deterministic".

### Done

| Was duplicated                                    | Removed from  | Owner now       | Enforcement                                                                 |
| ------------------------------------------------- | ------------- | --------------- | --------------------------------------------------------------------------- |
| dependency version mismatch across manifests      | `luke-audit`  | `luke-deps`     | **deterministic** — P1 in `tools/scripts/check-platform-integrity.ts`        |
| `npm install` / `yarn` in an executable workflow  | `luke-audit`  | `luke-deps`     | **semantic** — `/luke-deps platform` §10; the checker only sees a tracked foreign lockfile (P3), never the textual half |
| systematic IDOR / rate-limit / secret-exposure hunt | `luke-bugs` | `luke-security` | **semantic** — handoff via `Security escalation: YES`; no deterministic owner |
| raw-SQL exception list restated in the skill      | `luke-audit`  | `CLAUDE.md`     | **normative source** — the skill points at the policy instead of copying it  |
| numeric 0–100 health score                        | `luke-full`   | categorical state | **synthesis rule** — four states with the rule that fires stated; no score to reintroduce |
| ADR `Status` mutation on a code contradiction     | `luke-docs`   | user decision   | **normative source** — contradiction reports `ADR/CODE CONFLICT` and changes nothing |
| framework versions in README templates            | `luke-docs`   | manifests       | **live authority** — templates name a technology, never its version          |
| ADR index completeness left to a generation pass  | `luke-docs`   | `check-docs-integrity` | **deterministic** — every tracked ADR indexed once, every entry resolving, no duplicate number. Not ADR discovery: `luke-audit` reads the files directly |
| README-rooted documentation reachability left to semantic review | `luke-docs` | `check-docs-integrity` | **deterministic** — every tracked and present Markdown document outside `.claude/**` is reachable from `README.md`; no exceptions |
| owned documentation index surfaces and ADR title reuse | `luke-docs` | `check-docs-integrity` | **deterministic** — the generated docs hub links the ADR index exactly once and no individual ADR; index titles match numbered ADR H1s; ordinary documents may cite any number of ADRs |
| ADR citations naming a decision that does not exist, or a superseded one without its marker | `luke-docs` | `check-docs-integrity` | **deterministic** — every `ADR-\d{3}` in a tracked file (docs, skills, source comments; `CHANGELOG.md` and the checker's own fixtures excepted) names a tracked and present ADR; a citation of a superseded ADR (by number or path) carries `(superseded by ADR-HHH)` with HHH the chain head, outside history paths. Whether the cited clause still holds stays a reading |
| supported Markdown heading-fragment resolution | `luke-docs` | `check-docs-integrity` | **deterministic** — inline links to same-file or tracked Markdown headings, including directory indexes; parser limits and custom-HTML-anchor gap documented in `tools/README.md` |
| tRPC permission middleware and session-only reads | `luke-audit` | `.semgrep/rules/procedure-requires-permission.yml`, `.semgrep/rules/session-procedure-read-only.yml`, `.semgrep/rules/query-mutating-permission.yml` (rule 5 marker), `apps/api/src/lib/readOnlyQuery.ts` (ADR-056, runtime) | **deterministic** for permission middleware presence, rejection of `sessionProcedure` mutations/subscriptions and writes inside queries (refused at runtime, proven by the integration suite); **semantic** for what that guard leaves open (a SQL function that writes, work outliving the query, procedures in `UNCOVERED_NAMESPACES`), the remaining procedure contracts, `nosemgrep` reasons and permission choice (`luke-audit`) |
| session revocation through `revokingTransaction` (ADR-052) | `luke-audit` | `.semgrep/rules/session-revocation-helper.yml` | **deterministic** for a literal `tokenVersion: { increment }` outside `apps/api/src/lib/sessionRevocation.ts` and the tests; **semantic** for a non-literal `tokenVersion` write, a `revoke.user(id)` spent on another row, a deactivation or deletion without `revoke.ended`, and `nosemgrep` reasons |
| missing `onDelete` / FK index on a Prisma relation | `luke-audit` | platform checker P13 (`luke-deps`) | **deterministic** for `onDelete` presence and an index the FK columns lead; **semantic** for the `Cascade` justification comment and filtered-column indexes, which stay in `luke-audit` |
| unused files, exports and dependencies | `luke-audit` | `pnpm check:dead-code` (`knip.jsonc`) | **deterministic**, within the limits its header states; `luke-fix` removes the code, `luke-deps` the dependencies |
| canonical-language regression detection | `luke-docs` | `check-docs-integrity` | **deterministic** for a closed list of Italian tokens, elisions and stressed endings on every prose line of every tracked Markdown document outside `.claude/**`, archived paths included; **semantic** for Italian made of other words, for skill prose, and for whether quoted text is product UI, which stay with review and `luke-docs audit` |
| one README for every workspace | `luke-docs` | `check-docs-integrity` | **deterministic** — every directory matched by the `packages:` globs in `pnpm-workspace.yaml` that holds a tracked `package.json` has a tracked `README.md`; discovery fails closed on a missing, unparseable or unsupported glob list and on zero discovered workspaces |

The `requirePermission` + unheld-check write case stayed in `luke-bugs` rather
than moving: it is a check-then-act race whose defect is the checked condition
not being held until the write (`CLAUDE.md` rule 3), not an attacker primitive.

### Pending

None.

### Known limit

One-owner-per-invariant is **not itself machine-enforced**. `check:drift`
validates paths, symbols and execution contracts; it does not understand what a
checklist item means, so nothing stops a future edit from reintroducing a
duplicate. The control here is this file plus review — level 4, honestly
labelled.
