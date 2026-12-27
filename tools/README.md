# Repository Tooling

`tools/` contains repository-wide deterministic checks and their tests.
Application runtime code does not depend on this directory.

## Drift checks

Run the complete deterministic drift suite from the repository root:

```bash
pnpm check:drift
```

The command runs these eight checks in order and stops on the first failure:

| Checker                                                              | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`check-skill-integrity.ts`](scripts/check-skill-integrity.ts)       | Verifies paths, symbols, execution contracts, argument binding, the 500-line SKILL.md budget, no fan-out in Explore skills, existing skill invocations, writers citing protocol §7, and version-free templates of Claude skills; and the `.claude/agents/` role definitions (every expected role present — the four of CLAUDE.md and the three `ux-audit` auditors — `name` matches the file, `model` and `effort` declared, `tools` read-only).                                                                                                                                                                                                                                                          |
| [`check-docs-integrity.ts`](scripts/check-docs-integrity.ts)         | Verifies tracked Markdown markers, relative links and heading fragments, reachability from the repository README, a tracked README for every workspace declared by `pnpm-workspace.yaml`, the owned docs index surface, ADR index completeness and exact titles, and that every `ADR-NNN` citation in a tracked file names an existing ADR (`CHANGELOG.md` and the checker's own tests and fixtures excepted) and that a citation of a superseded ADR, by number or by path, carries `ADR-NNN (superseded by ADR-HHH)` naming the head of its chain (the decision records, `docs/archive/`, `lessons-archive.md`, migrations and the dated monorepo audit exempt), and that no prose line of a tracked Markdown document outside `.claude/` carries an Italian token — a regression guard, incomplete by construction; code spans are not read, so a quoted UI label stays on one line. |
| [`check-platform-integrity.ts`](scripts/check-platform-integrity.ts) | Verifies workspace, dependency, runtime, and security-tooling invariants, the Prisma relation invariants (explicit `onDelete`, an index each foreign key leads), that an emitting Turbo watch task depends on its own `build`, that no pnpm override pins an exact version and each cites its advisory, that each vitest config keeps its own module cache, and that an AppConfig key no source names is listed in `DEPRECATED_CONFIG_KEYS`. |
| [`check-override-consumers.ts`](scripts/check-override-consumers.ts) | After `pnpm install`: verifies that no pnpm override holds an installed or workspace consumer below the range it declares (an upward unlock is allowed).                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| [`check-tsconfig-integrity.ts`](scripts/check-tsconfig-integrity.ts) | Verifies the TypeScript configuration graph and runtime boundaries.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| [`check-workflow-branches.ts`](scripts/check-workflow-branches.ts)   | Verifies that CI, security, and release workflows agree on the active release train.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| [`check-workflow-paths.ts`](scripts/check-workflow-paths.ts)         | Verifies documentation routing, workflow path filters, and aggregate-gate structure.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| [`knip`](../knip.jsonc) (`pnpm check:dead-code`) | Refuses unused files, exports, types and dependencies in the whole workspace, what the internal packages export included. Exceptions are declared in `knip.jsonc`, or by a `@public` tag on a single export, each with its reason. Its header states what the check cannot see. |

The documentation and skill checkers derive their corpora from git rather than
from hand-maintained file inventories. Their shared git-path and reporting
behavior lives in [`scripts/lib/`](scripts/lib/).

Fragment validation covers inline Markdown links to headings in the tracked
corpus, including same-file links and directory README indexes. Fenced examples
and HTML comments are excluded. Reference-style links, HTML headings and
block-container headings are not parsed. Targets containing custom HTML anchors
are skipped as a documented parser limitation, not a per-file ignore mechanism.
Frozen historical documents remain subject to structural checks.

## Release gates

These scripts implement release contracts used by the preparation script,
GitHub Actions, or the pre-push hook:

| Checker                                                              | Contract                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`check-release-train.ts`](scripts/check-release-train.ts)           | Validates an explicitly named release target against the reachable stable line and the live RC train.                                                                                                                                              |
| [`check-release-provenance.ts`](scripts/check-release-provenance.ts) | Validates the tagged commit's git line and derives the registry tags it may publish.                                                                                                                                                               |
| [`check-release-tree.ts`](scripts/check-release-tree.ts)             | Verifies that the exact tagged tree contains release notes for its tag and, for a graduation, is its last candidate unchanged; with `--github-output`, emits those notes for the GitHub Release.                                                   |
| [`check-image-runtime.ts`](scripts/check-image-runtime.ts)           | Proves from inside each runtime image that the API store holds only its production closure and the web tree only what Next traced, then runs the native addons and a server smoke; run by CI's `images` job and by `release.yml` before each push. |

Use `pnpm release:prepare <tag>` for release preparation rather than invoking
these implementation scripts as a substitute for the supported workflow.

## Verification

The checker suites use throwaway git fixtures and live next to their
implementations as `*.test.ts` files.
Two suites cover contracts implemented outside this directory:
`check-app-version-contract.test.ts` pins the `apps/web` build-version wiring,
and `check-release-stable-line.test.ts` covers `scripts/release-prepare.sh`.
`pnpm test:tools` preloads `scripts/lib/isolateGitEnv.ts`, which removes the variables git uses to locate a
repository (`git rev-parse --local-env-vars`): hooks export them, and the fixtures must act on their
own temporary repositories.

```bash
pnpm lint:tools
pnpm typecheck:tools
pnpm test:tools
```
