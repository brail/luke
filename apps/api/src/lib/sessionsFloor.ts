/**
 * The instant every earlier session ended at: a session is valid only if its login came after
 * it (`isWithinSessionLifetime`). Set by a restore once its tail commits (`endEverySession`) and loaded
 * at start (`loadSessionsNotBefore`). Process state, as ADR-011's single instance assumes: another
 * process learns it at its next start.
 */

let notBefore: number | null = null;

/** Unix seconds every earlier session ended at, or `null` when no restore set one. */
export function sessionsNotBefore(): number | null {
  return notBefore;
}

/** Sets it: `endEverySession` and `loadSessionsNotBefore`. `null` only in tests. */
export function setSessionsNotBefore(seconds: number | null): void {
  notBefore = seconds;
}
