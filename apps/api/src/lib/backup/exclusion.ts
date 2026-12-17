/**
 * What a restore excludes (#248, #308, #311). A restore copies the backup inventory aside and puts
 * it back after `pg_restore`: a backup row written, or a backup deleted, in between would be lost or
 * come back without its file, and a dump taken meanwhile would capture a partly restored database.
 * Other work reads and writes the database the restore replaces: scheduled ticks, manual runs,
 * detached writers.
 *
 * Admission: a restore's claim stops new work at once — a claim asked while it waits or runs is
 * refused, a nested one too (no inherited admission). It then waits up to `RESTORE_ADMISSION_WAIT_MS`
 * for the work already running, and is refused (and released) when that work outlives the bound.
 * Backup work is the exception both ways: it runs alongside other backup work, and a restore asked
 * while it runs is refused at once.
 *
 * Work that writes the database claims (`WorkKind`): ticks and manual runs through
 * `withSchedulerLock`, detached writers through `runInBackground`. Writes a request awaits are not
 * claimed: the restore waits for those later, once it holds the instance closed (`inFlightWrites.ts`).
 * Detached work a request starts claims too, reads included (a change notice resolves its audience):
 * one asked while a restore keeps work out is dropped, logged (#345).
 *
 * Shutdown (#347): from `beginShutdownRefusals()` backup work and restores are refused; other claims
 * are still taken (work started by running work is waited for), and the shutdown reads them all
 * (`claimsSnapshot`) until they end or its budget runs out.
 *
 * Backup records (#349): a backup-work claim owns the records its work creates (`BackupWorkClaim.own`),
 * from before each row exists until the claim is released; the backup tick's reaper fails only the
 * unfinished records no claim owns (`liveBackupRecords`).
 *
 * In memory, not in the database: the restored database replaces any lock kept in it, and
 * production runs one API replica (ADR-011). A restart ends the guarded work together with its guard.
 * Check-and-set is synchronous, so two claims on the one event loop never both succeed.
 */
// ponytail: per-process guard, one API replica; move it outside the restored database (e.g. a file lock on the backup volume) if the API ever runs more than one replica

import { TRPCError } from '@trpc/server';

import { restoreWriteBackPending } from '../maintenanceMode';
import { settledWithin } from '../settledWithin';

import type { SchedulerName } from '../schedulerLock';

/** Ends a claim; calling it again does nothing. */
type Release = () => void;

/**
 * A share of backup work. `own(id)` makes a backup record live until the claim is released: the tick's
 * reaper never fails a live record (#349). Call it before the record's row exists.
 */
export type BackupWorkClaim = Release & { own(id: string): void };

/** Backup work refused because a restore runs. */
export const RESTORE_RUNNING = 'Un ripristino è in corso: riprova quando è terminato';

/** Refused because a restore has not yet written its maintenance state back (it retries on its own). */
export const RESTORE_CLOSING = "Il ripristino precedente sta ancora richiudendo l'istanza: riprova tra qualche minuto";

/** A restore refused because another one runs. */
export const RESTORE_ALREADY_RUNNING = 'Un ripristino è già in corso';

/** A restore refused because backup work runs. */
export const BACKUP_WORK_RUNNING = "Un'operazione sui backup è in corso: riprova il ripristino quando è terminata";

/** Backup work refused because the server is shutting down. */
export const BACKUP_SHUTTING_DOWN = 'Il server si sta arrestando: riprova quando è ripartito';

/** A restore refused because the server is shutting down. */
export const RESTORE_SHUTTING_DOWN = 'Il server si sta arrestando: riprova il ripristino quando è ripartito';

/** How long a restore waits for the work already running before it is refused. */
const RESTORE_ADMISSION_WAIT_MS = 60_000;

/** A restore refused because the work it waits for still runs after `RESTORE_ADMISSION_WAIT_MS`. */
function workStillRunning(kinds: Iterable<WorkKind>): string {
  // By scheduler, without the entity or calendar a kind names after its colon.
  const names = [...new Set([...kinds].map(kind => kind.split(':')[0]))];
  return `Lavori in background ancora in corso dopo ${RESTORE_ADMISSION_WAIT_MS / 1000} secondi (${names.join(', ')}): ripristino annullato, riprova tra qualche minuto`;
}

/** Work a restore waits for, named as its refusal lists it: a scheduler, or a detached writer. */
export type WorkKind =
  | SchedulerName
  | 'calendar-notifications'
  | 'maintenance-notice'
  | 'password-reset'
  | 'stored-file-cleanup'
  | 'temp-cleanup'
  | 'verification-email';

let restoring = false;
/** Set once the shutdown begins: backup work and restores are refused from then on. */
let shuttingDown = false;
/** The backup work holding a claim: a restore is refused at once while any runs. */
let backupWork = 0;
/** The other work holding a claim, as claims per kind: a restore waits for it. */
const running = new Map<WorkKind, number>();
/** Wakes a waiting restore once the last claim on other work ends. */
let allWorkEnded: (() => void) | null = null;
const keys = new Set<string>();
/** The backup records the backup work holding a claim owns (`BackupWorkClaim.own`). */
const liveRecords = new Set<string>();

function once(release: () => void): Release {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
  };
}

/** Why a restore keeps other work out, or `null` when none waits, runs or is still closing the instance. */
export function restoreRefusal(): string | null {
  if (restoreWriteBackPending()) return RESTORE_CLOSING;
  return restoring ? RESTORE_RUNNING : null;
}

/**
 * Takes a share of the work a restore waits for, or answers why not: a restore waits, runs or is
 * still closing the instance.
 */
export function tryClaimWork(kind: WorkKind): Release | string {
  const refusal = restoreRefusal();
  if (refusal !== null) return refusal;
  running.set(kind, (running.get(kind) ?? 0) + 1);
  return once(() => {
    const left = (running.get(kind) ?? 1) - 1;
    if (left > 0) running.set(kind, left);
    else running.delete(kind);
    if (running.size === 0) allWorkEnded?.();
  });
}

/**
 * Takes a share of backup work, or answers why not: a restore waits, runs or is still closing the
 * instance, or the server shuts down. With `key`, also takes that key alone (two migration bridges of one backup share its
 * temporary database), or answers `key.busy` while it is held. A restore asked while it is held is
 * refused at once.
 */
export function tryClaimBackupWork(key?: { id: string; busy: string }): BackupWorkClaim | string {
  const refusal =
    restoreRefusal() ?? (shuttingDown ? BACKUP_SHUTTING_DOWN : null) ?? (key && keys.has(key.id) ? key.busy : null);
  if (refusal !== null) return refusal;
  backupWork++;
  if (key) keys.add(key.id);
  /** `null` once released. */
  let owned: string[] | null = [];
  const release = once(() => {
    backupWork--;
    if (key) keys.delete(key.id);
    for (const id of owned ?? []) liveRecords.delete(id);
    owned = null;
  });
  return Object.assign(release, {
    own(id: string) {
      // A released claim would keep the record live, never reaped, until the process ends.
      if (owned === null) throw new Error('A released backup-work claim cannot own a record');
      owned.push(id);
      liveRecords.add(id);
    },
  });
}

/** The backup records owned by backup work still running in this process (`BackupWorkClaim.own`). */
export function liveBackupRecords(): ReadonlySet<string> {
  return liveRecords;
}

/** `tryClaimBackupWork` for a procedure: refuses with `CONFLICT`, saying why. */
export function claimBackupWork(key?: { id: string; busy: string }): BackupWorkClaim {
  const claim = tryClaimBackupWork(key);
  if (typeof claim === 'string') throw new TRPCError({ code: 'CONFLICT', message: claim });
  return claim;
}

/** Refuses with `CONFLICT` while a restore runs or is still closing the instance: maintenance commands. */
export function assertNoRestore(): void {
  const refusal = restoreRefusal();
  if (refusal) throw new TRPCError({ code: 'CONFLICT', message: refusal });
}

/** From now on backup work and restores are refused (`BACKUP_SHUTTING_DOWN`, `RESTORE_SHUTTING_DOWN`). */
export function beginShutdownRefusals(): void {
  shuttingDown = true;
}

/** Admits backup work and restores again, after a test's shutdown. */
export function resetShutdownRefusalsForTests(): void {
  shuttingDown = false;
}

/** The claims held now, read in one synchronous turn: per kind, and the backup work. */
export function claimsSnapshot(): { running: [WorkKind, number][]; backupWork: number } {
  return { running: [...running], backupWork };
}

/**
 * Takes the restore alone: refused with `CONFLICT` while the server shuts down, while another
 * restore waits, runs or is still closing the instance, and at once while backup work runs. Otherwise stops new work at once and
 * waits for the work already running; refused, and released, when it still runs after
 * `RESTORE_ADMISSION_WAIT_MS`.
 */
export async function claimRestore(): Promise<Release> {
  const refusal =
    shuttingDown ? RESTORE_SHUTTING_DOWN
    : restoreWriteBackPending() ? RESTORE_CLOSING
    : restoring ? RESTORE_ALREADY_RUNNING
    : backupWork > 0 ? BACKUP_WORK_RUNNING
    : null;
  if (refusal) throw new TRPCError({ code: 'CONFLICT', message: refusal });
  restoring = true;
  const release = once(() => {
    restoring = false;
  });

  if (running.size === 0) return release;
  try {
    const ended = new Promise<void>(resolve => { allWorkEnded = resolve; });
    if (!(await settledWithin(ended, RESTORE_ADMISSION_WAIT_MS))) {
      const kinds = [...running.keys()];
      release();
      throw new TRPCError({ code: 'CONFLICT', message: workStillRunning(kinds) });
    }
  } finally {
    allWorkEnded = null;
  }
  return release;
}
