'use client';

import { formatCalendarDate } from '@luke/core';

import { useAppContext } from '../../../contexts/AppContextProvider';
import { useFormatDate } from '../../../hooks/useFormatDate';
import { SYNC_BEHIND_TEXT } from '../../../lib/navSyncStatus';
import { trpc } from '../../../lib/trpc';
import { getTrpcErrorMessage } from '../../../lib/trpcErrorMessages';
import { cn } from '../../../lib/utils';
import { Card, CardContent, CardHeader, CardTitle } from '../../ui/card';
import { Skeleton } from '../../ui/skeleton';

/**
 * Dashboard widget showing a 7-day bar chart of order counts for the active brand/season context.
 *
 * Today's bar is highlighted with `bg-foreground`. Renders a placeholder when the context is
 * not active or no data is available, and a notice while the season's sales sync has not completed or is
 * failing (asked again every minute) or for an inactive season, which never syncs. Served, it shows the
 * last completed sync and, after a failed run, that the data may be partly behind (#319, owner #128 b).
 * Fetches from `dashboard.getWeeklySales`.
 */
export function WeeklySalesWidget() {
  const { brand, season } = useAppContext();
  const enabled = !!brand?.id && !!season?.id;
  const { data: weekly, isLoading, error } = trpc.dashboard.getWeeklySales.useQuery(
    { brandId: brand?.id ?? '', seasonId: season?.id ?? '' },
    // The query argument, never this call's own `data`, which does not exist yet when this is read.
    {
      enabled,
      refetchInterval: query => {
        const state = query.state.data?.state;
        return state === 'pending' || state === 'failing' ? 60_000 : false;
      },
    },
  );
  const data = weekly?.state === 'ready' ? weekly.days : undefined;

  // The bars are the business zone's last seven days; "Oggi" marks the one that is today for the
  // reader, in the profile zone the dashboard header uses — none, while the two zones disagree.
  const { today, dateTime } = useFormatDate();
  const isToday = (i: number) => data?.[i]?.date === today;
  const maxCount = data && data.length > 0 ? Math.max(...data.map(d => d.count), 1) : 1;

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base font-semibold">Vendite settimanali</CardTitle>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <div className="flex items-end gap-1 h-16">
            {Array.from({ length: 7 }).map((_, i) => (
              <Skeleton key={i} className="flex-1 rounded-sm" style={{ height: `${[60, 40, 80, 50, 70, 45, 65][i]}%` }} />
            ))}
          </div>
        ) : error && !weekly ? (
          <p className="text-sm text-destructive">
            {getTrpcErrorMessage(error, { INTERNAL_SERVER_ERROR: 'Impossibile caricare le vendite settimanali' })}
          </p>
        ) : weekly?.state === 'pending' ? (
          <p className="text-sm text-muted-foreground">
            Dati in aggiornamento: la sincronizzazione della stagione non è ancora completa.
          </p>
        ) : weekly?.state === 'failing' ? (
          <p className="text-sm text-destructive">Sincronizzazione non riuscita: contatta un amministratore.</p>
        ) : weekly?.state === 'inactive' ? (
          <p className="text-sm text-muted-foreground">La stagione non è attiva: nessun dato di vendita.</p>
        ) : !data || data.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nessun dato disponibile per il contesto corrente.</p>
        ) : (
          <div className="space-y-2">
            <div className="flex items-end gap-1 h-16">
              {data.map(({ date, count }, i) => {
                const pct = Math.max(4, Math.round((count / maxCount) * 100));
                return (
                  <div key={date} className="flex-1 flex flex-col items-center gap-0.5 group">
                    <div
                      className={cn(
                        'w-full rounded-sm transition-all',
                        isToday(i) ? 'bg-foreground' : 'bg-primary group-hover:bg-primary/80'
                      )}
                      style={{ height: `${pct}%` }}
                      title={`${count} ordini`}
                    />
                  </div>
                );
              })}
            </div>
            <div className="flex justify-between text-xs text-muted-foreground">
              {data.map(({ date, count }, i) => {
                return (
                  <div key={date} className="flex-1 text-center">
                    <div className={cn(isToday(i) && 'font-medium text-foreground')}>
                      {isToday(i) ? 'Oggi' : formatCalendarDate(date, { weekday: 'short' })}
                    </div>
                    <div className="font-medium text-foreground">{count}</div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
        {weekly?.state === 'ready' && (weekly.completedAt || weekly.behind) && (
          <div className="mt-2 space-y-0.5 text-xs text-muted-foreground">
            {weekly.completedAt && <p>Ultima sincronizzazione completa: {dateTime(new Date(weekly.completedAt))}</p>}
            {weekly.behind && <p>{SYNC_BEHIND_TEXT}</p>}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
