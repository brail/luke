'use client';

import { useState } from 'react';

import type { RouterOutputs } from '@luke/api';

import { ConfirmDialog } from '../../../../components/ConfirmDialog';
import { PermissionButton } from '../../../../components/PermissionButton';
import { SectionCard } from '../../../../components/SectionCard';
import { useFormatDate } from '../../../../hooks/useFormatDate';

type HeldDeletion = RouterOutputs['integrations']['google']['getHeldDeletions'][number];

/**
 * The Google Calendar deletions the brake holds, one row per season calendar: nothing is deleted
 * until an administrator confirms the set shown (ADR-054, #110). Nothing when no set is held.
 */
export function GoogleHeldDeletions({
  held,
  canConfirm,
  onConfirm,
  isPending,
}: {
  held: HeldDeletion[];
  canConfirm: boolean;
  onConfirm: (unit: { calendarId: string; digest: string }) => void;
  isPending: boolean;
}) {
  const fmt = useFormatDate();
  const [confirming, setConfirming] = useState<HeldDeletion | null>(null);
  if (held.length === 0) return null;

  return (
    <SectionCard
      title="Eliminazioni in attesa di conferma"
      description="Copie di eventi che Luke eliminerebbe da Google Calendar: sono troppe per farlo senza la conferma di un amministratore."
    >
      <ul className="space-y-3">
        {held.map(unit => (
          <li key={unit.calendarId} className="flex items-center justify-between gap-4 text-sm">
            <div className="space-y-1">
              <p className="font-medium">{unit.label}</p>
              <p className="text-muted-foreground">
                {unit.count} copie · in attesa dal {fmt.dateTime(unit.heldAt)}
              </p>
            </div>
            <PermissionButton
              hasPermission={canConfirm}
              tooltip="Solo un amministratore può confermare le eliminazioni"
              variant="destructive"
              size="sm"
              disabled={isPending}
              onClick={() => setConfirming(unit)}
            >
              Conferma eliminazioni
            </PermissionButton>
          </li>
        ))}
      </ul>
      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={open => !open && setConfirming(null)}
        title="Conferma eliminazioni"
        description={
          confirming
            ? `Elimina ${confirming.count} copie di eventi da Google Calendar per ${confirming.label}. Gli eventi restano in Luke.`
            : ''
        }
        confirmText="Elimina da Google"
        isLoading={isPending}
        onConfirm={() => {
          if (confirming) onConfirm({ calendarId: confirming.calendarId, digest: confirming.digest });
          setConfirming(null);
        }}
      />
    </SectionCard>
  );
}
