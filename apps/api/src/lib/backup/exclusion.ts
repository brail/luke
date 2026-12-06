/**
 * Backup work and restores exclude each other (#248, #308). A restore copies the backup inventory
 * aside and puts it back after `pg_restore`: a backup row written, or a backup deleted, in between
 * would be lost or come back without its file, and a dump taken meanwhile would capture a partly
 * restored database. Backup work (create, migration bridge, delete, import, the scheduler's tick)
 * runs alongside other backup work; a restore runs alone. A Google Calendar sync takes the same
 * claim (#110): it must not read a half-restored database and delete on Google what it misses.
 *
 * In memory, not in the database: the restored database replaces any lock kept in it, and
 * production runs one API replica (ADR-011). A restart ends the guarded work together with its guard.
 * Check-and-set is synchronous, so two claims on the one event loop never both succeed.
 */
// ponytail: per-process guard, one API replica; move it outside the restored database (e.g. a file lock on the backup volume) if the API ever runs more than one replica

import { TRPCError } from '@trpc/server';

import { restoreWriteBackPending } from '../maintenanceMode';

/** Ends a claim; calling it again does nothing. */
type Release = () => void;

/** Backup work refused because a restore runs. */
export const RESTORE_RUNNING = 'Un ripristino è in corso: riprova quando è terminato';

/** Refused because a restore has not yet written its maintenance state back (it retries on its own). */
export const RESTORE_CLOSING = "Il ripristino precedente sta ancora richiudendo l'istanza: riprova tra qualche minuto";

/** A restore refused because another one runs. */
export const RESTORE_ALREADY_RUNNING = 'Un ripristino è già in corso';

/** A restore refused because backup work runs. */
export const BACKUP_WORK_RUNNING = "Un'operazione sui backup è in corso: riprova il ripristino quando è terminata";

/** A restore refused because a Google Calendar sync runs (owner D13, #110). */
export const GOOGLE_SYNC_RUNNING =
  'Una sincronizzazione con Google Calendar è in corso: riprova il ripristino tra qualche minuto';

let restoring = false;
/** The work holding a claim, as the refusal a restore gets meanwhile: one entry per claim. */
const workRefusals: string[] = [];
const keys = new Set<string>();

function once(release: () => void): Release {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
  };
}

/** Why a restore keeps other work out, or `null` when none runs or is still closing the instance. */
function restoreRefusal(): string | null {
  if (restoreWriteBackPending()) return RESTORE_CLOSING;
  return restoring ? RESTORE_RUNNING : null;
}

/**
 * Takes a share of the work a restore excludes, or answers why not: a restore runs or is still
 * closing the instance. With `key`, also takes that key alone (two migration bridges of one backup
 * share its temporary database), or answers `key.busy` while it is held. A restore refused while
 * the claim is held is told `blocksRestoreAs` (default: backup work runs).
 */
export function tryClaimBackupWork(
  key?: { id: string; busy: string },
  blocksRestoreAs: string = BACKUP_WORK_RUNNING
): Release | string {
  const refusal = restoreRefusal() ?? (key && keys.has(key.id) ? key.busy : null);
  if (refusal !== null) return refusal;
  workRefusals.push(blocksRestoreAs);
  if (key) keys.add(key.id);
  return once(() => {
    workRefusals.splice(workRefusals.indexOf(blocksRestoreAs), 1);
    if (key) keys.delete(key.id);
  });
}

/** `tryClaimBackupWork` for a procedure: refuses with `CONFLICT`, saying why. */
export function claimBackupWork(key?: { id: string; busy: string }): Release {
  const claim = tryClaimBackupWork(key);
  if (typeof claim === 'string') throw new TRPCError({ code: 'CONFLICT', message: claim });
  return claim;
}

/** Refuses with `CONFLICT` while a restore runs or is still closing the instance: maintenance commands. */
export function assertNoRestore(): void {
  const refusal = restoreRefusal();
  if (refusal) throw new TRPCError({ code: 'CONFLICT', message: refusal });
}

/**
 * Takes the restore alone: refused with `CONFLICT` while another restore runs or is still closing the
 * instance, and while any backup work runs.
 */
export function claimRestore(): Release {
  const refusal =
    restoreWriteBackPending() ? RESTORE_CLOSING
    : restoring ? RESTORE_ALREADY_RUNNING
    : (workRefusals[0] ?? null);
  if (refusal) throw new TRPCError({ code: 'CONFLICT', message: refusal });
  restoring = true;
  return once(() => {
    restoring = false;
  });
}
