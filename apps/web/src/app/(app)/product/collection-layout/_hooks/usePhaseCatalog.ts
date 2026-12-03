'use client';

import { useCallback, useMemo } from 'react';

import type { RouterOutputs } from '@luke/api';

import { offeredPhases, pickablePhases } from '../../../../../lib/catalogOptions';
import { trpc } from '../../../../../lib/trpc';


export type Phase = RouterOutputs['phase']['list'][number];

/**
 * Fetches the Phase catalog, retired phases included, and derives what the collection-layout
 * components need. There is deliberately no bare list of the active phases: what to add to them
 * depends on where the list goes (#251).
 * - `phaseById` resolves any phase, retired ones included: a row that went through a phase later
 *   retired still references it, and without it would show a dash in place of data that exists.
 * - `phasePickerOptions(heldId)`: what a picker offers — the active phases, plus the record's own
 *   phase when retired, so the picker does not go blank on it.
 * - `phaseFilterOptions(presentIds)`: what a filter or a summary lists — the active phases, plus the
 *   retired ones the records hold, so their rows can still be found.
 */
export function usePhaseCatalog() {
  const { data: allPhases = [] } = trpc.phase.list.useQuery(
    { includeInactive: true },
    { staleTime: 5 * 60 * 1000 }
  );

  const phaseById = useMemo(() => new Map(allPhases.map(p => [p.id, p])), [allPhases]);
  const activePhases = useMemo(() => allPhases.filter(p => p.isActive), [allPhases]);

  const phasePickerOptions = useCallback((heldId?: string | null) => pickablePhases(allPhases, heldId), [allPhases]);
  const phaseFilterOptions = useCallback(
    (presentIds: Iterable<string>) => offeredPhases(activePhases, phaseById, presentIds),
    [activePhases, phaseById]
  );

  return { phaseById, phasePickerOptions, phaseFilterOptions };
}
