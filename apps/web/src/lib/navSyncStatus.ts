import type { useFormatDate } from '../hooks/useFormatDate';

/** A replica report's notice after a failed run: informative only, the data stays served (#319, owner #128 b). */
export const SYNC_BEHIND_TEXT = "L'ultima sincronizzazione non è riuscita: i dati potrebbero essere in parte non aggiornati.";

/**
 * The "next sync" label of a NAV replica card: with the replica's automatic sync on, when it is due after the
 * header table last synced; nothing before the first sync or without a schedule.
 */
export function nextSyncLabel(
  state:
    | {
        tables: { tableName: string; lastSyncedAt: Date | string | null }[];
        schedule: { autoSyncEnabled: boolean; intervalMinutes: number } | null;
      }
    | null
    | undefined,
  tableName: string,
  fmt: Pick<ReturnType<typeof useFormatDate>, 'relative'>,
): string | null {
  const lastSyncedAt = state?.tables.find(t => t.tableName === tableName)?.lastSyncedAt;
  const schedule = state?.schedule;
  if (!lastSyncedAt || !schedule?.autoSyncEnabled || !schedule.intervalMinutes) return null;
  const nextSync = new Date(new Date(lastSyncedAt).getTime() + schedule.intervalMinutes * 60_000);
  return nextSync.getTime() - Date.now() < 60_000 ? 'imminente' : fmt.relative(nextSync, { ahead: true });
}
