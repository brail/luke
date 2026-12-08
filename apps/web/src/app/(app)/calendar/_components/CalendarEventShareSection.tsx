'use client';

import { useState } from 'react';

import { Checkbox } from '../../../../components/ui/checkbox';
import { Label } from '../../../../components/ui/label';
import { trpc } from '../../../../lib/trpc';
import { getTrpcErrorMessage } from '../../../../lib/trpcErrorMessages';

/** The personal shares the event dialog's save adds and removes (#256). */
export interface ShareDelta {
  grant: string[];
  revoke: string[];
}

export const NO_SHARE_CHANGE: ShareDelta = { grant: [], revoke: [] };

export const hasShareChange = (delta: ShareDelta) => delta.grant.length > 0 || delta.revoke.length > 0;

interface Person { id: string; username: string; firstName: string; lastName: string }

interface Props {
  /** The event's planning group, the dialog's choice at creation: nothing is shown without one. */
  planningGroupId?: string;
  /** The dialog's draft functions: who they reach is not offered. */
  visibilityFunctionIds: string[];
  /** The event being edited; none at creation. */
  eventId?: string;
  delta: ShareDelta;
  onChange: (delta: ShareDelta) => void;
  disabled?: boolean;
}

function displayName(u: { firstName: string; lastName: string; username: string }) {
  const full = [u.firstName, u.lastName].filter(Boolean).join(' ');
  return full || u.username;
}

/**
 * "Condivisa con" section of the event dialog: who the event is shared with by name, outside its
 * functions, among those with access to its brand. It saves nothing itself: it edits the dialog's share
 * delta, which the dialog's one `Salva` sends with the event (#256). The candidates
 * (`listGrantCandidates`) follow the draft functions and may arrive in any order, so the delta is kept
 * against each person's saved share, never rebuilt from an answer; a person the user ticked stays listed
 * even once a draft function reaches them, so the pending share can still be undone.
 */
export function CalendarEventShareSection({ planningGroupId, visibilityFunctionIds, eventId, delta, onChange, disabled = false }: Props) {
  const { data: candidates, isLoading, error } = trpc.seasonCalendar.listGrantCandidates.useQuery(
    // Sorted: the answer does not depend on the order the functions were ticked in.
    { planningGroupId: planningGroupId ?? '', visibilityFunctionIds: [...visibilityFunctionIds].sort(), eventId },
    // The list changes with every function ticked: keep the previous one on screen meanwhile.
    { enabled: !!planningGroupId, placeholderData: previous => previous },
  );
  // Everyone ever listed, so a pending grant keeps its name once an answer leaves them out.
  const [known, setKnown] = useState<Map<string, Person>>(new Map());
  if (candidates?.some(c => !known.has(c.id))) {
    setKnown(prev => new Map([...prev, ...candidates.map(c => [c.id, c] as const)]));
  }

  const savedShare = new Set((candidates ?? []).filter(c => c.alreadyGranted).map(c => c.id));
  const listed = new Set((candidates ?? []).map(c => c.id));
  const rows = [...listed, ...delta.grant.filter(id => !listed.has(id))].flatMap(id => known.get(id) ?? []);
  const isShared = (id: string) => delta.grant.includes(id) || (savedShare.has(id) && !delta.revoke.includes(id));

  // A saved share flips in `revoke`, any other person in `grant`: ticking again undoes the change.
  const toggle = (id: string) => {
    const key = savedShare.has(id) ? 'revoke' : 'grant';
    const ids = delta[key];
    onChange({ ...delta, [key]: ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id] });
  };

  if (!planningGroupId || isLoading) return null;

  return (
    <div className="space-y-1.5">
      <Label>Condivisa con</Label>
      <p className="text-xs text-muted-foreground">
        Dà accesso a una persona specifica anche se non appartiene a nessuna delle funzioni sopra — solo tra chi ha già accesso a questo brand.
      </p>
      {error ? (
        <p className="text-xs text-destructive">{getTrpcErrorMessage(error)}</p>
      ) : rows.length === 0 && visibilityFunctionIds.length === 0 ? (
        <p className="text-xs text-muted-foreground">Scegli prima a quali funzioni è visibile l&apos;evento.</p>
      ) : rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">Nessuno da aggiungere: chi ha accesso a questo brand vede già l&apos;evento.</p>
      ) : (
        <div className="max-h-40 divide-y overflow-y-auto rounded-md border">
          {rows.map(u => (
            <label key={u.id} className="flex cursor-pointer items-center gap-2 px-2.5 py-1.5 text-sm hover:bg-muted/40">
              <Checkbox checked={isShared(u.id)} onCheckedChange={() => toggle(u.id)} disabled={disabled} />
              <span className="flex-1 truncate">{displayName(u)}</span>
              <span className="text-xs text-muted-foreground">{u.username}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}
