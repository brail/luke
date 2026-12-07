# ADR-054 — Google Calendar Sync: Owned, Labelled and Convergent

## Status

Accepted

## Context

Luke copies calendar events to one Google calendar per (season calendar, function) pair. Before
this record, every write assumed it ran alone and that each answer arrived (#110):

- `events.insert` let Google choose the id. A retried insert whose first answer was lost made a
  second event that no mapping pointed at.
- Two syncs of one event (a create followed by a quick edit, or `Sincronizza` during an edit) both
  saw no mapping and both created.
- `getOrCreateBinding` read the binding, created a calendar, then upserted. Two provisioners made
  two calendars. The loser's calendar kept its readers and no reconcile ever reached it again.

A request on the wire cannot be recalled, and Google offers no fencing. Exclusion through a lock
alone cannot be made complete. The design review (K1a, revisions 1–4, Codex rounds 1–2, an
independent review of revision 3) settled on writes that are idempotent and labelled, plus a
reconciler that compares Google with Luke and repairs both ways. The owner accepted revision 4
(D3–D17) and its residual risks 1–11 on 2026-12-06. The probes run that day on the RC account
(K1a0) confirmed Google's behaviour in production's authentication mode, a service account without
impersonation:

- re-inserting a deleted event's id answers 409 `duplicate`;
- an update revives a deleted event;
- `dataOwner` of a calendar the identity creates is its primary calendar's id;
- a calendar another account shares is not in the identity's calendar list;
- ownership cannot be transferred to the identity.

## Decision

- **Owner tag.** `integrations.google.ownerTag` is a UUID that identifies this instance in Google.
  It is an identifier, not an authenticator: every calendar reader can see it.

  `ensureGoogleOwnerTag` (`apps/api/src/services/googleCalendarSync.service.ts`) is its only writer.
  It mints the tag at first use through an insert that skips an existing row, then reads the stored
  value back, so concurrent first uses keep one tag. A mint writes a system `CONFIG_UPSERT` audit
  row. A mint while provisioned bindings exist also tells the admins: this is expected once, after
  the update that introduces the tag; at any other time it means the tag was lost.

  A stored value that is not a UUID fails the sync and is never replaced. The key has no default and
  is not secret. It is in `DEDICATED_WRITERS` and `UNDELETABLE_CONFIG_KEYS`. It is also in
  `INSTANCE_CONFIG_KEYS`, so a non-production restore keeps the RC's own tag, and an RC without one
  mints its own instead of writing as production.
- **Ownership.** Luke's identity is the id of the client's primary calendar (`getGoogleIdentity`),
  read once per client build. A calendar is Luke's (`ownedByLuke`) only when both hold:
  - its description token carries the owner tag;
  - Google reports the identity as its `dataOwner`.

  A token is text anyone with write access could copy; `dataOwner` is Google's. Anything missing,
  or an identity that cannot be read, means not Luke's (fail closed). Every adoption, and every
  later automatic deletion, passes through this predicate.
- **Event ids.** Each (event, function) pair has a series of ids:
  `id(n) = hex sha256(ownerTag:eventId:functionId:n)`, for n = 0 to 7
  (`googleEventIdFor`, `GOOGLE_EVENT_ID_GENERATIONS`). Every write carries the private extended
  properties `lukeOwner`, `lukeEvent`, `lukeFunction` and `lukeHash`.

  A write tries the ids in order, from a starting generation:
  1. Insert the event under `id(n)`.
  2. If Google answers 409 `duplicate`, the id exists: an earlier run wrote it, and its answer may
     have been lost. Update the event under `id(n)` instead.
  3. If that id is gone (Google refuses the insert but no longer has the event), move to `n + 1`.
  4. Past generation 7, the write fails permanently and is reported.

  An insert may therefore be retried safely. Without a mapping, the writes start at generation 0.
  A mapping in the bound calendar is updated in place; if its event is gone, the writes start at
  the mapping's generation, or at 0 for an id from before this record. A cancelled event with no
  mapping is not written.
- **Stale mappings.** A mapping in another calendar than the pair's binding is moved, whatever its
  hash. The old copy is deleted best effort (a failure is warned), the event is written in the bound
  calendar from generation 0, and the mapping is overwritten. The mapping is written after Google.
  If the Luke event was deleted meanwhile, the foreign key refuses the mapping and the copy just
  written is deleted.
- **Calendars.** A calendar Luke provisions carries the token
  `luke:<ownerTag>:<seasonCalendarId>:<functionId>` in its description (`calendarToken`).

  To provision a pair, Luke lists the calendars its identity owns (hidden ones included, all pages)
  and adopts the lowest id that is Luke's and carries the pair's token. Only if none exists does it
  create one. The lookup and the insert are retried together, never the insert alone, so a lost
  insert answer is adopted on the next attempt.

  The binding is inserted if absent and then read back. If the row names another calendar, the
  runner deletes the calendar it created (never an adopted one) and uses the row's. If the ACL
  cannot be reconciled, only a calendar created in that call is deleted.
- **Convergence.** A pass compares what Google holds with what Luke wants and repairs both ways. It
  deletes only what `ownedByLuke` and the event labels prove is Luke's. It never deletes during
  maintenance or a restore. A run whose deletions exceed a threshold is held until an administrator
  confirms it. This lands in K1a2 and K1a3 (#110); until then the per-event sync above runs on the
  existing callers.

Rejected alternatives:

- **Exclusion by lock or lease alone** (revisions 1–2). A request already sent cannot be recalled,
  and Google offers no fencing token. A lease stays an efficiency measure.
- **An outbox with an idempotent consumer.** It covers events only, and still needs a reconciler for
  calendars and for losses.
- **A per-calendar revision counter.** It helps latency only with two replicas, and needs a
  migration.
- **Trusting the token alone for ownership.** Anyone with write access to a calendar's description
  could make Luke adopt, or later delete, a calendar that is not its own.

## Consequences

- A lost answer or two concurrent syncs end in one Google event per pair and one calendar per pair.
- Events and calendars made before this record carry no label or token. They keep working through
  their mappings and bindings, and they are never adopted. The reconciler reports unlabelled
  unmapped events and orphan legacy calendars; their cleanup is a later, separate decision (owner
  decisions D6 and D16). Legacy calendars Luke's identity cannot list are reported and never deleted
  (K1a0, owner answer (ii)).
- A pair whose ids Google keeps refusing exhausts its 8 generations and fails permanently, reported.
- A full clone of production (database, master key and Google account) is indistinguishable from
  production. Only the deletion brake limits a mass deletion from such a clone.
- A restore of a backup taken before this record brings no tag. A new tag is minted, and the admins
  are told.
- Each client build reads the primary calendar once. Each provisioning reads the owned calendar
  list once.

## Errata

Appended under [ADR-030](030-documentation-architecture-canonical-language-and-historical-records.md); the sections above are unchanged.

- **2026-12-06 — Decision, Convergence, "until then the per-event sync above runs on the existing callers".** K1a2a (#110) replaced the per-event sync on those callers: a change asks for a pass over its calendar, a 10-minute sweep passes over the calendars, and the deletions a pass decides go through one choke point that re-reads maintenance. The threshold brake and the comparison with what Google holds land in K1a2b and K1a3.
- **2026-12-06 — Errata, the entry above, "the threshold brake and the comparison with what Google holds land in K1a2b and K1a3".** The brake landed in `37a7c878` (K1a2b). The comparison of events with Google landed in K1a3a: once an hour per calendar, and at every `Sincronizza`, a full pass lists the bound Google calendars before reading the database, deletes through the brake (with `If-Match`) the labelled copies no mapping names, and rewrites mapped copies that are missing or whose labels differ, which labels the events written before the owner tag at their first audit. The collection of Google calendars and its reports (legacy orphan calendars included) have not shipped yet.
- **2026-12-07 — Errata, the entry above, "the collection of Google calendars and its reports … have not shipped yet".** They shipped in K1a3b: every sweep, with credentials only, the calendar GC lists the identity's calendars before reading the database, writes this instance's token on bound calendars Luke owns whose description lacks it, adopts or deletes unbound calendars Luke owns under its tag (deletions through the calendar brake, held as one unit `calendars`, audited `GOOGLE_CALENDAR_AUTO_DELETE`), and reports the rest on the settings page (`integrations.google.getCleanupReport`). A purge no longer waits for its Google deletes: the GC and the event audit remove what they leave. The one-off cleanup of legacy orphan calendars has not shipped.
- **2026-12-07 — Consequences, "Events and calendars made before this record carry no label or token … and they are never adopted."** Those still in use do not stay unlabelled: the event audit (K1a3a) writes the labels of every mapped copy at its first audit, and the calendar GC (K1a3b) writes the token on every bound calendar Luke's identity owns (design revision 4, approved by the owner on 2026-12-06). Neither is adopted: they were already mapped or bound. Unlabelled unmapped events and unbound legacy calendars stay as stated: reported, their cleanup a separate decision.
