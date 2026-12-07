'use client';

import { useState } from 'react';

import type { RouterOutputs } from '@luke/api';
import { GOOGLE_CALENDARS_UNIT } from '@luke/core';

import { ConfirmDialog } from '../../../../components/ConfirmDialog';
import { PermissionButton } from '../../../../components/PermissionButton';
import { SectionCard } from '../../../../components/SectionCard';
import { useFormatDate } from '../../../../hooks/useFormatDate';

type HeldDeletion = RouterOutputs['integrations']['google']['getHeldDeletions'][number];

/** What a held set deletes, counted: a season calendar's event copies, or the calendar GC's calendars. */
const sizeOf = (held: HeldDeletion) =>
  held.unit === GOOGLE_CALENDARS_UNIT ? `${held.count} calendari` : `${held.count} copie`;

/** What confirming a held set does, in the dialog. */
const consequenceOf = (held: HeldDeletion) =>
  held.unit === GOOGLE_CALENDARS_UNIT
    ? `Elimina da Google ${held.count} calendari che Luke non usa più. Nessun dato di Luke cambia.`
    : `Elimina ${held.count} copie di eventi da Google Calendar per ${held.label}. Gli eventi restano in Luke.`;

/**
 * The Google Calendar deletions the brake holds: one row per season calendar's event copies, one
 * for the calendars the GC would delete. Nothing is deleted until an administrator confirms the set
 * shown (ADR-054, #110). Nothing when no set is held.
 */
export function GoogleHeldDeletions({
  held,
  canConfirm,
  onConfirm,
  isPending,
}: {
  held: HeldDeletion[];
  canConfirm: boolean;
  onConfirm: (unit: { unit: string; digest: string }) => void;
  isPending: boolean;
}) {
  const fmt = useFormatDate();
  const [confirming, setConfirming] = useState<HeldDeletion | null>(null);
  if (held.length === 0) return null;

  return (
    <SectionCard
      title="Eliminazioni in attesa di conferma"
      description="Copie di eventi o calendari che Luke eliminerebbe da Google Calendar: sono troppi per farlo senza la conferma di un amministratore."
    >
      <ul className="space-y-3">
        {held.map(unit => (
          <li key={unit.unit} className="flex items-center justify-between gap-4 text-sm">
            <div className="space-y-1">
              <p className="font-medium">{unit.label}</p>
              <p className="text-muted-foreground">
                {sizeOf(unit)} · in attesa dal {fmt.dateTime(unit.heldAt)}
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
        description={confirming ? consequenceOf(confirming) : ''}
        confirmText="Elimina da Google"
        isLoading={isPending}
        onConfirm={() => {
          if (confirming) onConfirm({ unit: confirming.unit, digest: confirming.digest });
          setConfirming(null);
        }}
      />
    </SectionCard>
  );
}
