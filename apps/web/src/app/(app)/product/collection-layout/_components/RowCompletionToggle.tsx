'use client';

import { CheckCircle2, RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { PermissionButton } from '../../../../../components/PermissionButton';
import { trpc } from '../../../../../lib/trpc';
import { getTrpcErrorMessage } from '../../../../../lib/trpcErrorMessages';
import { usePhaseCatalog } from '../_hooks/usePhaseCatalog';

import { RowCompletionDialog } from './RowCompletionDialog';

interface Props {
  rowId: string;
  isCompleted: boolean;
  /** The row's saved phase: a completed row on a retired one is reopened onto an active one (#251). */
  phaseId: string | null | undefined;
  canUpdate: boolean;
  /** Refetches the layout and the alert queries — the badge and the dashboards both read from them. */
  onChanged: () => void;
}

/**
 * "Concludi riga" / "Riapri" in the drawer Planning band. Completion is an explicit state the
 * alert engine cannot infer: a row stopped at the last phase has *reached* it, not finished.
 * Once completed it shows the frozen outcome instead of the countdown and stops generating delay
 * notifications.
 *
 * Both directions go through `RowCompletionDialog`, which demands a reason: they write
 * immediately, outside the drawer's buffered Save, and they are the only actions that fix or
 * cancel an outcome. Before completing, `completionPreview` is queried to learn which phases the
 * row is skipping — the list feeds the warning and, if the user proceeds, `force`.
 */
export function RowCompletionToggle({ rowId, isCompleted, phaseId, canUpdate, onChanged }: Props) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const { phaseById, phasePickerOptions } = usePhaseCatalog();
  const onRetiredPhase = isCompleted && phaseById.get(phaseId ?? '')?.isActive === false;
  const utils = trpc.useUtils();

  // Only when completing, and only with the dialog open: reopening skips nothing, and a row open
  // in the drawer must not pay for a query that only serves whoever presses the button.
  const { data: preview } = trpc.phaseAlert.completionPreview.useQuery(
    { rowId },
    { enabled: dialogOpen && !isCompleted, staleTime: 60 * 1000 }
  );
  const missingPhases = preview?.missingPhases ?? [];

  const mutation = trpc.collectionLayout.rows.setCompleted.useMutation({
    onSuccess: (_data, variables) => {
      toast.success(variables.completed ? 'Riga conclusa' : 'Riga riaperta');
      setDialogOpen(false);
      onChanged();
    },
    onError: error => {
      toast.error('Operazione non riuscita', { description: getTrpcErrorMessage(error) });
      // The catalog is cached: a phase retired since it loaded shows the reopen choice once refetched.
      void utils.phase.list.invalidate();
    },
  });

  return (
    <div className="flex items-center gap-2">
      <PermissionButton
        type="button"
        variant="outline"
        size="sm"
        hasPermission={canUpdate}
        tooltip={`Non hai i permessi per ${isCompleted ? 'riaprire' : 'concludere'} una riga`}
        disabled={mutation.isPending}
        onClick={() => setDialogOpen(true)}
      >
        {isCompleted ? <RotateCcw size={14} className="mr-1" /> : <CheckCircle2 size={14} className="mr-1" />}
        {isCompleted ? 'Riapri' : 'Concludi riga'}
      </PermissionButton>

      <RowCompletionDialog
        open={dialogOpen}
        mode={isCompleted ? 'reopen' : 'complete'}
        missingPhases={missingPhases}
        reopenOnto={onRetiredPhase ? phasePickerOptions() : undefined}
        isPending={mutation.isPending}
        onClose={() => setDialogOpen(false)}
        onConfirm={(note, targetPhaseId) =>
          mutation.mutate({
            rowId,
            completed: !isCompleted,
            note,
            phaseId: targetPhaseId,
            // The real list is recalculated by the server: here `force` only declares the warning was
            // viewed and accepted.
            ...(missingPhases.length > 0 ? { force: true } : {}),
          })
        }
      />
    </div>
  );
}
