/**
 * Fire-and-forget work a request starts without waiting for it: derivative generation after an
 * upload, the cleanup of a replaced logo, a password reset's mail, maintenance notices. Each task
 * is tracked until it settles, so shutdown can wait for it before disconnecting the database
 * (`gracefulShutdown.ts`), and the tests instead of letting one test's work land in the next
 * (`backgroundWorkIdle`).
 */

import { setImmediate } from 'timers/promises';

import { tryClaimWork, type WorkKind } from './backup/exclusion';
import { rootLogger } from './logger';

/** Tasks `runInBackground` started that have not settled. */
const pendingTasks = new Set<Promise<unknown>>();

/**
 * Runs `task` on the next turn of the event loop, after the caller has returned, unless a restore
 * keeps detached work out (#311): then the task does not run at all, and its work is left to whoever
 * picks it up later (logged). Its claim (`kind`) is taken now and held until the task settles, so a
 * restore asked meanwhile waits for it. The task handles and logs its own errors; one that escapes
 * it, thrown or rejected, is logged here with its kind, and never left in the set.
 */
export function runInBackground(kind: WorkKind, task: () => Promise<unknown>): void {
  const claim = tryClaimWork(kind);
  if (typeof claim === 'string') {
    rootLogger.warn({ kind }, 'Detached work not started: a restore keeps it out');
    return;
  }
  const pending: Promise<void> = setImmediate()
    .then(task)
    .then(
      () => {},
      (err: unknown) => { rootLogger.error({ err, kind }, 'Detached work failed'); }
    )
    .finally(() => {
      pendingTasks.delete(pending);
      claim();
    });
  pendingTasks.add(pending);
}

/**
 * Resolves once every task `runInBackground` started has settled, those started meanwhile
 * included, and throws if they are still running after `timeoutMs`. Shutdown passes what is left
 * of its close budget. In the tests, a task still running after its test writes rows the next
 * test's `TRUNCATE` deadlocks on, and re-creates storage directories under the next test's base
 * path; the default stays below vitest's default hook timeout (10 s), so a stuck task fails with
 * this message, not a generic timeout.
 */
export async function backgroundWorkIdle(timeoutMs = 5_000): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<true>(resolve => { timer = setTimeout(resolve, timeoutMs, true); });
  try {
    while (pendingTasks.size > 0) {
      if (await Promise.race([Promise.all(pendingTasks).then(() => false), timedOut])) {
        throw new Error(`${pendingTasks.size} background task(s) still running after ${timeoutMs} ms`);
      }
    }
  } finally {
    clearTimeout(timer);
  }
}
