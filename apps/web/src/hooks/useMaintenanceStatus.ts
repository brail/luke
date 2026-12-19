'use client';

import { useSession } from 'next-auth/react';

import { useSseFallbackPoll, useSseMessage } from '../contexts/SseProvider';
import { trpc } from '../lib/trpc';

/**
 * Returns the current maintenance-mode state to a signed-in user, refreshed on the shared SSE
 * connection's `maintenance-mode` push (`SseProvider`) and when the stream (re)opens, and polled
 * every 2 minutes only while the stream is down (ADR-052).
 *
 * `maintenance.mode.getStatus` needs a session (ADR-042 (superseded by ADR-049)), so without one nothing is asked and no
 * state is returned — a cached answer from before a logout included — and an SSE message is
 * ignored.
 *
 * `follow: false` only reads the answer the following instance (`MaintenanceGate`, mounted once)
 * keeps fresh: no poll, no refetch on a push, none on mount.
 */
export function useMaintenanceStatus({ follow = true }: { follow?: boolean } = {}) {
  const signedIn = useSession().status === 'authenticated';
  const poll = useSseFallbackPoll();
  const statusQuery = trpc.maintenance.mode.getStatus.useQuery(undefined, {
    enabled: signedIn,
    // During a window a user who cannot bypass it gets no stream: this poll shows its end.
    refetchInterval: follow ? poll : false,
    staleTime: follow ? undefined : Infinity,
  });

  useSseMessage<{ type: string }>(data => {
    if (follow && signedIn && (data.type === 'maintenance-mode' || data.type === 'connected')) {
      void statusQuery.refetch();
    }
  });

  return signedIn
    ? { state: statusQuery.data, isLoading: statusQuery.isLoading }
    : { state: undefined, isLoading: false };
}
