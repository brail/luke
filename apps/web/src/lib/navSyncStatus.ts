import type { useFormatDate } from '../hooks/useFormatDate';

/** A replica report's notice after a failed run: informative only, the data stays served (#319, owner #128 b). */
export const SYNC_BEHIND_TEXT = "L'ultima sincronizzazione non è riuscita: i dati potrebbero essere in parte non aggiornati.";

/**
 * The "next sync" label of a NAV replica card: when the API dates the next automatic run (one interval after the
 * last attempt, a failed one included: #320); nothing without a schedule or before the first run.
 */
export function nextSyncLabel(
  state: { nextSyncAt: Date | string | null } | null | undefined,
  fmt: Pick<ReturnType<typeof useFormatDate>, 'relative'>,
): string | null {
  if (!state?.nextSyncAt) return null;
  const nextSync = new Date(state.nextSyncAt);
  return nextSync.getTime() - Date.now() < 60_000 ? 'imminente' : fmt.relative(nextSync, { ahead: true });
}
