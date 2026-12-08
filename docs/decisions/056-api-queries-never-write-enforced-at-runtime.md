# ADR-056 — API Queries Never Write, Enforced at Runtime

## Status

Accepted

## Context

A tRPC query is the API's GET. HTTP defines GET as safe (RFC 9110 §9.2.1): a client, a prefetch or a
viewer may send it without changing anything. #156 (box `query-must-not-write`) and #110 (item 12)
found three queries that wrote:

- `seasonCalendar.getOrCreate` and `planningGroup.list` created the brand+season calendar and its
  default planning group whenever they did not find them. A viewer opening the calendar page wrote
  rows, with no audit row, and those rows then counted as references against deleting the brand or
  the season;
- `company.profile.get` created the company profile on first read.

All three wrote through a service or a helper, not in the handler itself. A static rule over handler
bodies (a Semgrep pattern on writes and `getOrCreate*` names) would have missed them had the helpers
been named otherwise.

The owner chose, on 2026-12-06 (#156), among: keeping the writes with a reasoned exception; a
Semgrep rule; a runtime guard; both. A Codex round reviewed the plan; its findings are applied below.

## Decision

1. **Queries read.** `seasonCalendar.get` (renamed from `getOrCreate`; its only caller, apps/web,
   moved in the same commit) answers `null` when the calendar does not exist; `planningGroup.list`
   answers `[]`; `company.profile.get` answers the empty profile without storing it, and
   `company.profile.update` creates the row.
2. **Creation is a mutation.** `seasonCalendar.create` (`season_calendar:update`) creates the
   calendar and its default group in one transaction: `createMany … skipDuplicates` on the
   `(brandId, seasonId)` unique key, which holds the check until commit; the audit row
   `SEASON_CALENDAR_CREATE` only when this call created it. A repeated or concurrent call returns the
   existing calendar and writes nothing. A missing brand or season is `NOT_FOUND`. The calendar page
   shows a notice with `Crea calendario` when the calendar is missing; the grid stays. Every path that
   creates a calendar (this mutation, the clone, a collection-layout row that needs the default group)
   goes through one function, which always adds the default group: reads no longer repair a calendar
   missing it.
3. **A runtime guard.** A tRPC middleware on `publicProcedure`, the root of every procedure builder,
   runs each query in an `AsyncLocalStorage` scope (`apps/api/src/lib/readOnlyQuery.ts`). A Prisma
   query extension on the API client (`withReadOnlyQueries`, applied in `server.ts` and in the
   integration suite's client) refuses, inside the scope, every operation except:
   - model reads (`findUnique*`, `findFirst*`, `findMany`, `count`, `aggregate`, `groupBy`);
   - `$queryRaw` and `$queryRawUnsafe` (the NAV replica reads in `packages/nav`, with bound values)
     whose SQL starts with `SELECT` or `WITH` and carries no `INSERT`, `UPDATE`, `DELETE`, `MERGE`,
     `TRUNCATE` or `INTO` outside literals, quoted identifiers, comments and a `FOR [NO KEY] UPDATE`
     row lock.

   The list is an allowlist: an operation Prisma adds later is refused until someone decides it.
   An audit row records a read and changes no state: `logAudit` writes it outside the scope
   (`outsideReadOnlyScope`), so the guard names no model, and a direct `auditLog` write from a
   query, which would skip `logAudit`'s metadata allowlist, is refused.
   The refusal is an error, a 500: a programming error. It holds in every environment. The scope
   ends with the query, so work that outlives it (a timer started during it) is not read-only.

## Consequences

- A query that writes fails in the integration suite, which runs on the guarded client and calls
  every procedure except those `UNCOVERED_NAMESPACES` declares (the procedure-coverage gate),
  wherever the write is made.
- A path the suite does not reach, an uncovered procedure included, fails in production with a 500
  instead of writing: fail closed.
- Not caught: a `SELECT` that calls a SQL function which writes (none exists), and a write a query
  starts without awaiting it that runs after the query has ended (none exists).
- Opening the calendar page no longer creates a calendar; a brand or season nobody planned no
  longer gains references that block its deletion.
- Not chosen: a second connection pool whose sessions run `default_transaction_read_only`, which
  would let Postgres refuse every write, raw SQL and writing functions included, without a lexical
  check. It costs a second pool and routing each query's client; the lexical check's gaps above are
  accepted instead. A direction if the raw reads in queries grow.
- `apps/api/src/lib/readOnlyQuery.ts` holds one type assertion: a query extension changes no client
  shape, so the guarded client is still typed `PrismaClient`.
