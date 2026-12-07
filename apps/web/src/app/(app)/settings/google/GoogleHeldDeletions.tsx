'use client';

import { useState } from 'react';

import type { RouterOutputs } from '@luke/api';
import { GOOGLE_CALENDARS_UNIT, GOOGLE_REBIND_UNIT } from '@luke/core';

import { ConfirmDialog } from '../../../../components/ConfirmDialog';
import { PermissionButton } from '../../../../components/PermissionButton';
import { SectionCard } from '../../../../components/SectionCard';
import { useFormatDate } from '../../../../hooks/useFormatDate';

type HeldDeletion = RouterOutputs['integrations']['google']['getHeldDeletions'][number];

/** What a held set counts, what confirming it does (the dialog), and the button that confirms it. */
function describe(held: HeldDeletion) {
  if (held.unit === GOOGLE_REBIND_UNIT) {
    return {
      size: `${held.count} calendari da ricreare`,
      consequence: `Luke ricrea ${held.count} calendari Google spariti e li condivide di nuovo con i lettori, che ricevono l'avviso di condivisione di Google.`,
      confirm: 'Conferma',
      confirmText: 'Ricrea i calendari',
    };
  }
  if (held.unit === GOOGLE_CALENDARS_UNIT) {
    return {
      size: `${held.count} calendari`,
      consequence: `Elimina da Google ${held.count} calendari che Luke non usa più. Nessun dato di Luke cambia.`,
      confirm: 'Conferma eliminazioni',
      confirmText: 'Elimina da Google',
    };
  }
  return {
    size: `${held.count} copie`,
    consequence: `Elimina ${held.count} copie di eventi da Google Calendar per ${held.label}. Gli eventi restano in Luke.`,
    confirm: 'Conferma eliminazioni',
    confirmText: 'Elimina da Google',
  };
}

/**
 * What the brake holds: one row per season calendar's event copies, one for the calendars the GC
 * would delete, one for the gone calendars it would recreate. Nothing happens until an administrator
 * confirms the set shown (ADR-054, ADR-055, #110). Nothing when no set is held.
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
  const dialog = confirming && describe(confirming);

  return (
    <SectionCard
      title="Eliminazioni in attesa di conferma"
      description="Copie di eventi o calendari che Luke eliminerebbe da Google Calendar, o calendari spariti da ricreare: sono troppi per farlo senza la conferma di un amministratore."
    >
      <ul className="space-y-3">
        {held.map(unit => {
          const text = describe(unit);
          return (
          <li key={unit.unit} className="flex items-center justify-between gap-4 text-sm">
            <div className="space-y-1">
              <p className="font-medium">{unit.label}</p>
              <p className="text-muted-foreground">
                {text.size} · in attesa dal {fmt.dateTime(unit.heldAt)}
              </p>
            </div>
            <PermissionButton
              hasPermission={canConfirm}
              tooltip="Solo un amministratore può confermare"
              variant="destructive"
              size="sm"
              disabled={isPending}
              onClick={() => setConfirming(unit)}
            >
              {text.confirm}
            </PermissionButton>
          </li>
          );
        })}
      </ul>
      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={open => !open && setConfirming(null)}
        title={dialog ? dialog.confirm : ''}
        description={dialog ? dialog.consequence : ''}
        confirmText={dialog ? dialog.confirmText : ''}
        isLoading={isPending}
        onConfirm={() => {
          if (confirming) onConfirm({ unit: confirming.unit, digest: confirming.digest });
          setConfirming(null);
        }}
      />
    </SectionCard>
  );
}
