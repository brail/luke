/**
 * The gate in front of the shared NAV pool (#107). Every user of the pool — the scheduled and manual
 * syncs, the replica runs and the user-facing NAV reads — runs through `runOnNavPool`, from reading the
 * NAV settings to its last query. A change of those settings closes the gate, waits for the running
 * users and only then replaces the pool, so it never closes the pool under a running query and no user
 * started on the old settings reopens it afterwards.
 *
 * Process-local, like `createSerialQueue` (ADR-011): another instance closes its own pool when it
 * reads the new settings.
 */

import { createSerialQueue } from './serialQueue';

/** How long a settings change waits for the running users before it gives up and writes nothing. */
const NAV_DRAIN_TIMEOUT_MS = 30_000;

/**
 * Changes to the NAV connection settings, one at a time: `integrations.nav.saveConfig` runs its whole
 * body, from reading the previous values to reopening the gate, through this queue, so two overlapping
 * saves never reopen the gate under each other.
 */
export const navConfigChanges = createSerialQueue();

/** What `runOnNavPool` answers, without running the job, while a settings change holds the gate. */
export const NAV_POOL_CLOSED = Symbol('NAV pool gate closed');

const running = new Set<Promise<unknown>>();
let closed = false;

/**
 * Runs `job` as a user of the NAV pool, tracked until it settles.
 *
 * @returns The job's result; `NAV_POOL_CLOSED`, without running it, while a settings change holds the gate.
 */
export function runOnNavPool<T>(job: () => Promise<T>): Promise<T | typeof NAV_POOL_CLOSED> {
  if (closed) return Promise.resolve(NAV_POOL_CLOSED);
  const run = job();
  running.add(run);
  const done = () => running.delete(run);
  run.then(done, done);
  return run;
}

/** The users of the pool running now: the shutdown waits for them (#347). */
export function navPoolUsers(): number {
  return running.size;
}

/**
 * Closes the gate and waits for the running users. Call `resumeNavPool()` afterwards, in a `finally`.
 *
 * @returns `true` once they have all settled; `false` if some still run after `timeoutMs`, with the gate
 *   open again and those users still tracked.
 */
export async function pauseNavPool(timeoutMs = NAV_DRAIN_TIMEOUT_MS): Promise<boolean> {
  closed = true;
  let timer: NodeJS.Timeout | undefined;
  const drained = await Promise.race([
    Promise.allSettled(running).then(() => true),
    new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    }),
  ]);
  clearTimeout(timer);
  if (!drained) closed = false;
  return drained;
}

/** Opens the gate again after `pauseNavPool()`. */
export function resumeNavPool(): void {
  closed = false;
}
