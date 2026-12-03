'use client';

import { useCallback, useMemo } from 'react';

import { offeredPhases } from '../../../../../lib/catalogOptions';
import { trpc } from '../../../../../lib/trpc';

import { usePhaseCatalog } from './usePhaseCatalog';

/**
 * A layout's phases in season order (#159, `phaseAlert.seasonPhaseOrder`), for the views that span
 * its planning groups: the phases its calendar plans by their earliest deadline, then the other
 * active phases alphabetically. `rank` places any phase id — a retired phase no live event plans
 * sorts last —; `phaseFilterOptions(presentIds)` lists the active phases in that order, then the
 * retired ones the records hold, marked (#251); `phaseById` resolves any phase.
 */
export function useSeasonPhaseOrder(collectionLayoutId: string | undefined) {
  const { phaseById } = usePhaseCatalog();
  const { data: order } = trpc.phaseAlert.seasonPhaseOrder.useQuery(
    { collectionLayoutId: collectionLayoutId ?? '' },
    { enabled: !!collectionLayoutId, staleTime: 60 * 1000 },
  );

  const ranks = useMemo(() => new Map((order ?? []).map((phaseId, index) => [phaseId, index])), [order]);
  const rank = useCallback((phaseId: string) => ranks.get(phaseId) ?? Number.MAX_SAFE_INTEGER, [ranks]);
  const activeInOrder = useMemo(
    () => [...phaseById.values()].filter(p => p.isActive).sort((a, b) => rank(a.id) - rank(b.id)),
    [phaseById, rank]
  );
  const phaseFilterOptions = useCallback(
    (presentIds: Iterable<string>) => offeredPhases(activeInOrder, phaseById, presentIds, rank),
    [activeInOrder, phaseById, rank]
  );

  return { rank, phaseById, phaseFilterOptions };
}
