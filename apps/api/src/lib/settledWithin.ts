/**
 * Whether `promise` settles within `timeoutMs`; the timer is cleared either way. A rejection counts
 * as settled.
 */
export async function settledWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<false>(resolve => { timer = setTimeout(resolve, timeoutMs, false); });
  try {
    return await Promise.race([promise.then(() => true, () => true), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}
