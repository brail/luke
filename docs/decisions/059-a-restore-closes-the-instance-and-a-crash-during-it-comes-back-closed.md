# ADR-059 — A Restore Closes the Instance, and a Crash During It Comes Back Closed

## Status

Accepted

## Context

A backup restore replaces the whole database while the API runs. Before #311 it ran `pg_restore`
statement by statement, so a failure could leave a database neither the backup's nor the instance's.
It took its safety snapshot before closing the instance, so other roles could still write after the
snapshot. Its maintenance state lived only in process memory, so a crash during the restore reopened
the instance on whatever `pg_restore` had left. Background work ran into the restore. The steps after
`pg_restore` could stop half-way, and the backup's storage settings could move the instance to another
store.

On 2026-12-13 the owner approved the design below, after two independent reviews.

## Decision

1. **Once the close is stored, the instance stays closed.** A restore first stops new background work
   and waits up to a minute for work already running, then for writes other requests have in flight.
   Only then does it store maintenance as active, sign the other roles out and take the safety
   snapshot. From that point every exit, a failed snapshot included, leaves maintenance active until
   an administrator ends it, and the answer says whether the database is unchanged or restored with
   steps missing.
2. **The restore and its tail are atomic.** `pg_restore` runs in one transaction. The steps after it
   are a second transaction: the activity log merged back if asked, the backup inventory and the
   instance's storage settings put back, maintenance stored, the stash dropped.
3. **A restore never moves the instance to another store.** The `storage.*` settings stay the
   instance's on every role. When the backup's differ, the answer and a notice to the administrators
   say so.
4. **A marker on the API's volume records the restore.** `~/.luke/restore-in-progress.json`, beside
   the master key, holds the restore's phase (`closed`, `applying`, `replaying`, `finished`), its
   stash and safety snapshot, the image's latest migration and the maintenance state. It is written atomically before
   the close is stored, and before `pg_restore` starts. Only ending maintenance removes it, and ending
   is refused if it cannot.
5. **A restart with the marker comes back closed and tells.** Before the configuration is validated,
   the API holds the lockdown and reads the state from the database. It writes the maintenance state
   back, and writes the outcome's audit row and the administrators' notice once, in one transaction.
   It never replays files. A pending tail is completed at boot only with a readable marker, by the
   image that wrote it. The entrypoint refuses to start an image with another latest migration while
   the tail may be pending. While the database may hold the backup's storage settings (tail
   pending, state unknown, marker unreadable), no storage provider is served and maintenance cannot
   end.
6. **The waits are bounded.** Background work and in-flight writes are each awaited for up to a
   minute. Past that the restore is refused and the instance stays open.
7. **Pre-session mutations other than sign-in are refused during a restore.** A password reset or an
   email verification asked then is not carried out.
8. **Accepted residual:** the administrators' own writes and sign-in rows during a restore. Maintenance
   roles stay signed in to run and watch it.

## Consequences

- A restore is no longer a reason to inspect the database by hand after a crash: the instance stays
  closed and its notice says what it holds, and what to do when that cannot be determined
  (`OPERATIONS.md`, "Interrupted restore").
- An administrator ends maintenance after every restore, completed or not.
- After a disaster recovery from a database-only backup whose files live in another store, the
  administrator re-enters the storage settings. That also changes where the retained backup inventory
  and the safety snapshot are read from.
- An upgrade while a restore's tail may be pending waits for the previous image to complete it.
- A failure in the running process that leaves the tail pending, or the state unknown, holds storage
  and maintenance in the same way until a restart.
- The marker is per volume and the waits are per process: the single-instance constraint stands
  ([ADR-011](011-single-instance-scaling-constraint.md)).

## Errata

Appended under [ADR-030](030-documentation-architecture-canonical-language-and-historical-records.md); the sections above are unchanged.

- **2026-12-28 — Decision 4, "Only ending maintenance removes it".** Since the commit that adds this entry, a restore refused before its close is stored, because its marker could not be prepared or written, also removes a marker that reached the disk. It removes only one that carries its own `restoreId`. Once the close is stored, only ending maintenance removes the marker, as decided.
