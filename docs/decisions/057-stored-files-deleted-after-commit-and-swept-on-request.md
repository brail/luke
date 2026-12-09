# ADR-057 — Stored Files Deleted After Commit, and Swept on Request

## Status

Accepted

## Context

A record names a stored file by its key in a known bucket ([ADR-031](031-key-based-storage-two-phase-upload-and-presigned-buckets.md)).
Removing the record did not always remove the file. Deleting a collection row, a group, a specsheet
image or a merchandising plan row, and clearing a brand logo, left the file in storage; replacing a
row picture or a logo, and purging a brand or season, already deleted it after the commit (#306).
Nothing found the files left behind: the cleanup that runs every 30 minutes (`setupTempFileCleanup`)
removes only pending uploads older than an hour, and `deleteObjectByKey` logged a failed object delete and deleted the record anyway, so a
file it failed to remove was named by nothing at all.

Keys can be shared: two rows may hold one picture key (a legacy duplicate), an automatic revision made
before 2026-09-26 can still name a live row picture, and two images can share a key. Deleting a file
another record names would break that record.

The owner chose, on 2026-12-09, a manual sweep (an operational script, report first) over a scheduled
job, and indexes on the key columns those reads filter on.

## Decision

1. **A write that removes the last reference to a stored file deletes the file after its commit.**
   Inside its transaction the writer reads the keys it removes — under the lock a cascade would take,
   so none is added meanwhile — and keeps those another record still names (rows and legacy revisions
   for row pictures, images for specsheet images), holding a per-key advisory lock until the commit so
   two writers removing the last two references cannot both keep the key (`filesNoLongerNamed`,
   `apps/api/src/storage/storedFileCleanup.ts`). After the commit, `deleteStoredFilesAfterCommit`
   deletes each file; a failure is logged and never fails the request. Every after-commit file delete
   goes through it: row, group, specsheet-image and plan-row deletes, row-picture and logo replaces and
   removals, the brand hard delete and the catalog purge.
2. **A failed object delete keeps the file recorded.** `deleteObjectByKey` deletes the derivatives'
   objects, then the master's, then the `FileObject` row with its `FILE_DELETED` audit entry; a
   provider failure throws before the row goes. A provider delete of a missing object succeeds.
3. **A manual sweep reconciles the image buckets.** This narrows ADR-031's "Cleanup of abandoned
   uploads": its automatic cleanup still never sweeps a confirmed file, and the manual sweep removes
   the confirmed files no record names. `apps/api/scripts/sweep-stored-files.ts`
   (`db:sweep-stored-files`) lists, in each `IMAGE_BUCKETS` bucket, the files no reference column names
   (`STORED_FILE_REFERENCES`, `apps/api/src/services/storageSweep.service.ts`), that are not pending
   uploads or derivatives of a kept file, and that are older than the grace period (24 hours,
   `--grace-hours`). It reports by default and writes nothing; `--apply` deletes each through
   `deleteObjectByKey` and writes one `STORAGE_ORPHAN_SWEEP` audit entry for the run. The operator runs
   it on the RC and after each upgrade (`OPERATIONS.md`).
4. **A new key column is classified before it ships.** `apps/api/test/storedFileReferences.spec.ts`
   fails until every `String` field named `key` or ending in `Key` is a sweep reference or excluded
   with its reason.
5. **Out of scope:** the immutable revisions bucket (its retention is the bucket policy's,
   `docs/storage-immutable-bucket.md`), `uploads`, `exports` and `assets` (no record names a key in
   them) and `backups` (its own retention).

## Consequences

- Removing a record no longer leaks its file, except where the after-commit delete fails; the sweep
  finds those, and the files leaked before this decision, once an operator runs it.
- A write that removes a shared key keeps the file, at the cost of reading the reference columns,
  indexed for it, and a short lock per key.
- A key column added without classifying it fails a test, rather than letting the sweep delete files
  in use.
- The sweep never runs on its own: leaks between runs stay until the next upgrade or a manual run.
