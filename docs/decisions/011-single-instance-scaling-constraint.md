# ADR-011 — Single-Instance Constraint and Process-Local State

## Status

Accepted

## Context

`docker-compose.prod.yml` runs a single `api` container (no `deploy.replicas`, no load balancer in front). This is not a temporary limit: much of the application state lives in `Map`s/Node module variables, shared implicitly by virtue of being in the same process. With 2+ API replicas that state stops being shared — each instance sees only its own half, silently.

Inventory of the process-local state (not exhaustive, but it covers everything that would break with N>1):

| State | File | Breakage with N>1 |
|---|---|---|
| Rate limit store | `apps/api/src/lib/ratelimit.ts` | The effective limit becomes N× the configured one (each instance counts on its own) |
| Idempotency cache | `apps/api/src/lib/idempotency.ts` | A retry routed to another instance causes double execution |
| SSE connections + ticket | `apps/api/src/lib/sseStore.ts` | The worst case: an event emitted by instance A does not reach an SSE client connected to instance B |
| tokenVersion cache (ADR-009) | `apps/api/src/lib/tokenVersionCache.ts` | Force-logout does not propagate to the other instances until the local TTL expires |
| RBAC config cache | `packages/core/src/server/rbacConfig.ts` | `invalidateRbacCache()` invalidates only the local cache; the other instances serve stale permissions |
| Presence store | `apps/api/src/lib/presenceStore.ts` | Partial "online users" view, depending on which instance the last heartbeat landed on |
| Calendar notification buffer | `apps/api/src/lib/notifications.ts` (`calendarBuffer`, `dedupLastSentAt`) | Dedup breaks halfway: duplicate notifications if the same event touches different instances |

Already scale-out-safe (persisted in Postgres, not in memory): `EditLock` (ADR — see `packages/db/prisma/schema.prisma`), NextAuth sessions (`strategy: 'jwt'`, stateless by design).

Separate but related: 7 tick-based schedulers (`backupScheduler`, `calendarDigestScheduler`, `kimoSyncScheduler`, `maintenanceModeScheduler`, `milestoneDeadlineScheduler`, `navSyncScheduler`, `portafoglioSyncScheduler`) had only an in-memory `isRunning` guard: enough to prevent double execution within the same process, but with 2 instances it would have allowed two backups, two NAV syncs, two email digests running concurrently on the same data.

## Decision

**The API is single-instance by design.** We do not introduce cross-process coordination infrastructure (Redis or similar) to scale horizontally until there is a concrete, measured reason (see the triggers below) — the cost (a new service, a new failure mode, a double dev/prod code path, password management outside the Env Policy) is not justified by the current load (tens of internal users).

**Exception already fixed**: the risk of concurrent double execution on the schedulers was closed anyway, because it is a latent bug independent of scaling (one distracted `replicas: 2` in Portainer is enough to trigger it) — see `apps/api/src/lib/schedulerLock.ts` (`withSchedulerLock`). A DB-row lock (table `SchedulerLock`, same idiom as `EditLock`: `expiresAt` as a safety net for crashes, explicit release on the normal path) — not a real scaling requirement, so it does not contradict the decision above.

Everything else in the table remains **explicitly unhandled**: if someone sets more API replicas without first addressing this ADR, the behaviour will be degraded in silent ways (not a crash), listed above.

## Consequences

- **Forbidden** to set `replicas > 1` for the `api` service in `docker-compose.prod.yml`/Portainer without first resolving the inventory above (at minimum: SSE and rate limiting, the two most visible to the user)
- Vertical scaling (more CPU/RAM on the same container) remains fully supported and requires no change
- If Redis (or an equivalent) is introduced for scaling in the future, the schedulers in `apps/api/src/lib/schedulerLock.ts` do NOT have to be migrated — the DB-row lock remains valid and simpler; Redis would be needed only for SSE/rate limiting/idempotency/presence
- Review this ADR before every infrastructure decision that touches `replicas`, load balancers, or sticky sessions

### Concrete triggers for revisiting this decision

Until one of these is true and measured (not hypothesised), do not introduce Redis:

1. HA / zero-downtime deploy is needed → multiple API replicas
2. The single container's CPU is saturated, measured under real load
3. A real job queue is needed (retry/backoff/dead-letter/observability) — today the schedulers are fire-and-forget with log-and-continue
4. Node in cluster mode (multi-worker) on the same VM

## Errata

Appended under [ADR-030](030-documentation-architecture-canonical-language-and-historical-records.md); the sections above are unchanged.

- **2026-10-05 — Context, the process-local state inventory, the calendar notification buffer row.** `dedupLastSentAt` no longer exists: since `bffc50e7` notification dedup is persisted in the `NotificationDedupKey` table. Only `calendarBuffer` is still held in memory.
- **2026-10-05 — Context, the scale-out-safe list.** `EditLock` and `SchedulerLock` are declared in `packages/db/prisma/platform.prisma` since the schema split (`301b3c10`); `schema.prisma` holds only the generator and datasource blocks.
- **2026-10-05 — Consequences, trigger 3, "today the schedulers are fire-and-forget with log-and-continue".** One scheduler no longer is: since `83e0e5d7` the calendar digest records each delivery in `CalendarDigestDelivery`, with a lease, at most three attempts with a backoff, and a logged terminal `ABANDONED` state. It is a delivery record for that one job, not a job queue, and the trigger is not met; the reasoning is in Appendix Z, §Z.4, of the [monorepo audit ledger](../LUKE_MONOREPO_AUDIT_2026-08-30.md). The other schedulers are still fire-and-forget.
- **2026-10-18 — Context, the process-local state inventory.** The pending Google OAuth flows (`pendingOAuthStates` in `apps/api/src/routers/integrations.google.router.ts`) are process-local too: with N>1, or after a restart, an authorization that returns to another instance is refused and the admin connects again.
- **2026-11-27 — Context, the process-local state inventory.** The guards that keep one restore at a time, and one migration bridge at a time per source backup (`running` in `apps/api/src/routers/maintenance.backup.router.ts`, #248), are process-local too: with N>1 each instance would accept its own restore. They are not in the database on purpose — `pg_restore --clean` replaces it.
- **2026-12-01 — Context, the process-local state inventory, and the 2026-11-27 entry above.** Those guards moved to `apps/api/src/lib/backup/exclusion.ts` and now also keep backup work (create, migration bridge, delete, import, the scheduler's tick) and a restore apart (#308). A running restore's lockdown is process-local too (`restoreLockdown` in `apps/api/src/lib/maintenanceMode.ts`): it keeps the instance in maintenance while `pg_restore` replaces the stored state; with N>1 another instance would follow the stored state.
- **2026-12-06 — Context, the process-local state inventory.** The Google Calendar sync (#110) keeps process-local state in `apps/api/src/services/googleCalendarSync.service.ts`: the changes waiting for a calendar's next pass and the pass draining them (`pending`, `drains`), the events that failed last (`failedLastPass`), where the next sweep starts (`sweepStart`), and the deletion sets the brake holds with their confirmations (`heldDeletions`). With N>1 a confirmation reaches only the instance that holds the set, and each instance keeps its own order; a restart forgets them all, and the next sweep holds again and publishes what was waiting. Passes over one calendar stay serialized across instances by the `google-sync:<id>` lock.
- **2026-12-06 — Context, the process-local state inventory, and the entry above.** The Google Calendar sync also keeps when each season calendar's copies were last audited (`auditedAt`, #110 K1a3a): with N>1 each instance keeps its own hourly audit clock, and a restart makes every calendar audit again at its next full pass.
- **2026-12-13 — Context, the process-local state inventory.** A restore forgets the process-local copies of the data it replaced through one list, `RESTORE_RESETS` in `apps/api/src/lib/backup/restoreResets.ts` (#311): only in the process that ran it, so with N>1 the other instances keep serving theirs. Its last entry deletes every `scheduler_locks` row whose name is not running in that process: with N>1 it would also take the leases of ticks running on other instances.
- **2026-12-13 — Context, the process-local state inventory.** At every start, after the restore recovery, `sweepBackupLeftovers` (`apps/api/src/lib/backup/backupLeftovers.ts`, #311) removes `~/.luke/backup-tmp`, `restore-tmp` and `bridge-tmp` and drops the temporary databases their entries name (`luke_bridge_…`, `luke_restore_staging`), assuming no backup work runs anywhere: with N>1 sharing the volume or the database, a starting instance would remove another instance's running work.
- **2026-12-17 — Context, the process-local state inventory, and the entry above.** Right after `sweepBackupLeftovers`, every start marks `FAILED` each backup record still `PENDING` or `RUNNING`, whatever its age (`failInterruptedBackups` in `apps/api/src/lib/backupScheduler.ts`, #347), assuming no backup runs anywhere: with N>1, a starting instance would fail a backup another instance is running, and that backup's final write would then mark it `COMPLETED` again.
- **2026-12-17 — Context, the process-local state inventory, and the entry above.** The hourly backup tick's reaper (`failInterruptedBackups` with `liveBackupRecords()` in `apps/api/src/lib/backupScheduler.ts`, #349) marks `FAILED` every `PENDING` or `RUNNING` backup record that no backup work in its own process owns, whatever its age; the ownership set (`liveRecords` in `apps/api/src/lib/backup/exclusion.ts`) is process-local. With N>1 an instance's tick would fail a backup another instance is running, and that backup's final write, which now requires `RUNNING`, would then leave it `FAILED` with its file uploaded.
