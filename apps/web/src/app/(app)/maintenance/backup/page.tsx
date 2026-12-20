'use client';

import { PackageOpen, RotateCcw, Trash2, Upload } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';

import { buildBackupExportDownloadUrl, isUnfinishedBackup, type BackupRecord, type RestoreOutcome } from '@luke/core';

import { ConfirmDialog } from '../../../../components/ConfirmDialog';
import { CreateActionButton } from '../../../../components/CreateActionButton';
import { LoadMoreButton } from '../../../../components/LoadMoreButton';
import { BackupCreateDialog, type BackupScopeChoice } from '../../../../components/maintenance/BackupCreateDialog';
import { BackupExportDialog } from '../../../../components/maintenance/BackupExportDialog';
import { BackupImportDialog } from '../../../../components/maintenance/BackupImportDialog';
import { BackupScheduleCard } from '../../../../components/maintenance/BackupScheduleCard';
import { RestoreConfirmDialog } from '../../../../components/maintenance/RestoreConfirmDialog';
import { PageHeader } from '../../../../components/PageHeader';
import { PermissionButton } from '../../../../components/PermissionButton';
import { SectionCard } from '../../../../components/SectionCard';
import { Badge } from '../../../../components/ui/badge';
import { Skeleton } from '../../../../components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../../../components/ui/table';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '../../../../components/ui/tooltip';
import { useFormatDate } from '../../../../hooks/useFormatDate';
import { usePermission } from '../../../../hooks/usePermission';
import { triggerUrlDownload } from '../../../../lib/download';
import { useIdempotentAction } from '../../../../lib/idempotencyKey';
import { trpc } from '../../../../lib/trpc';
import { getTrpcErrorMessage } from '../../../../lib/trpcErrorMessages';

const SCOPE_LABEL: Record<BackupRecord['scope'], string> = {
  DB: 'Solo DB',
  DB_AND_FILES: 'DB + file',
};

const TRIGGER_LABEL: Record<BackupRecord['trigger'], string> = {
  MANUAL: 'Manuale',
  SCHEDULED: 'Programmato',
  PRE_RESTORE_SAFETY: 'Snapshot di sicurezza',
  IMPORTED: 'Importato',
  PRE_MIGRATION_SAFETY: 'Snapshot pre-migrazione',
  MIGRATED: 'Migrato',
};

function StatusBadge({ status }: { status: BackupRecord['status'] }) {
  switch (status) {
    case 'COMPLETED':
      return <Badge variant="secondary">Completato</Badge>;
    case 'RUNNING':
      return <Badge>In corso…</Badge>;
    case 'PENDING':
      return <Badge variant="outline">In coda</Badge>;
    case 'FAILED':
      return <Badge variant="destructive">Fallito</Badge>;
  }
}

function formatSize(bytes: string | null): string {
  if (!bytes) return '—';
  const n = Number(bytes);
  if (!Number.isFinite(n)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = n;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

function formatDuration(startedAt: string, completedAt: string): string {
  const seconds = Math.round((new Date(completedAt).getTime() - new Date(startedAt).getTime()) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes}m ${rest}s`;
}

/** Recap toast shown once a backup transitions into COMPLETED — the detail isn't known until the job finishes. */
function showBackupRecap(backup: BackupRecord) {
  const parts = [
    SCOPE_LABEL[backup.scope],
    formatSize(backup.sizeBytesEncrypted),
    formatDuration(backup.startedAt, backup.completedAt ?? backup.startedAt),
  ];
  if (backup.scope === 'DB_AND_FILES' && backup.fileCount !== null) {
    parts.push(`${backup.fileCount} file`);
  }
  toast.success(backup.label ? `Backup completato — ${backup.label}` : 'Backup completato', {
    description: parts.join(' · '),
  });
}

/** What a failed restore says, by where it left the instance (#311). */
const RESTORE_OUTCOME_TEXT: Record<RestoreOutcome, string> = {
  'closed-unchanged':
    "Ripristino non riuscito: il database è rimasto com'era. L'istanza resta in manutenzione: controlla il log del server (se è fallito lo snapshot di sicurezza, il dettaglio è nella sua riga in elenco), poi terminala.",
  'closed-restored-incomplete':
    "Ripristino non completato: il database è stato ripristinato, ma alcuni passi successivi non sono terminati (elenco backup, impostazioni di storage o file). L'istanza resta in manutenzione: controlla il log del server prima di terminarla.",
};

export default function MaintenanceBackupPage() {
  const { can } = usePermission();
  const fmt = useFormatDate();
  const utils = trpc.useUtils();

  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<BackupRecord | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<BackupRecord | null>(null);
  const [exportTarget, setExportTarget] = useState<BackupRecord | null>(null);

  // Polling refetches every loaded page: a backup still running may sit past the first one.
  const backupsQuery = trpc.maintenance.backup.list.useInfiniteQuery(
    {},
    {
      getNextPageParam: lastPage => lastPage.nextCursor ?? undefined,
      refetchInterval: query => {
        const pages = query.state.data?.pages ?? [];
        return pages.some(p => p.items.some(i => isUnfinishedBackup(i.status))) ? 3000 : false;
      },
    },
  );
  const { data, isLoading } = backupsQuery;
  // Memoized: the recap effect below runs on a change of the list, not on every render.
  const items = useMemo(() => data?.pages.flatMap(page => page.items) ?? [], [data]);

  // Recap toast: fires once per backup the moment polling observes its PENDING/RUNNING → COMPLETED
  // transition. Detail (size, duration, file count) only exists once the job has actually finished.
  const previousStatusesRef = useRef<Map<string, BackupRecord['status']>>(new Map());
  useEffect(() => {
    for (const backup of items) {
      const previousStatus = previousStatusesRef.current.get(backup.id);
      if (previousStatus && previousStatus !== 'COMPLETED' && backup.status === 'COMPLETED') {
        showBackupRecap(backup);
      }
    }
    previousStatusesRef.current = new Map(items.map(i => [i.id, i.status]));
  }, [items]);

  const createMutation = trpc.maintenance.backup.create.useMutation({
    onSuccess: () => {
      toast.success('Backup avviato');
      setCreateOpen(false);
      void utils.maintenance.backup.list.invalidate();
    },
    onError: err => toast.error(getTrpcErrorMessage(err)),
  });

  const deleteMutation = trpc.maintenance.backup.delete.useMutation({
    onSuccess: () => {
      toast.success('Backup eliminato');
      void utils.maintenance.backup.list.invalidate();
    },
    onError: err => toast.error(getTrpcErrorMessage(err)),
  });

  const restoreMutation = trpc.maintenance.backup.restore.useMutation({
    onSuccess: result => {
      // A non-production instance (the RC) restores without production's outbound settings (#200).
      toast.success(result.neutralized ? 'Ripristino completato: impostazioni esterne di produzione rimosse' : 'Ripristino completato');
      if (result.authWarnings.length > 0) {
        // In the toast too: the restoring administrator may not be among the restored users notified.
        toast.warning(`Configurazione di accesso da verificare: ${result.authWarnings.join(' ')}`);
      }
      if (result.storageWarning) toast.warning(result.storageWarning);
      setRestoreTarget(null);
      void utils.maintenance.backup.list.invalidate();
    },
    onError: err => {
      // Production masks a failed restore's text. One that failed after closing the instance says
      // where it left it (`data.restoreOutcome`, #311) and keeps it closed, so refresh the
      // maintenance state too; any other failure left the instance open and untouched.
      void utils.maintenance.backup.list.invalidate();
      void utils.maintenance.mode.getStatus.invalidate();
      const outcome = err.data?.restoreOutcome;
      toast.error(outcome ? RESTORE_OUTCOME_TEXT[outcome] : getTrpcErrorMessage(err));
    },
  });

  // Invariant for the lifetime of the process (the migration file is in the image, the current
  // schema changes only at boot) — no session event really invalidates it, so no refetch beyond
  // the first one per backup.
  const { data: restoreCompat } = trpc.maintenance.backup.checkRestoreCompatibility.useQuery(
    { id: restoreTarget?.id ?? '' },
    { enabled: restoreTarget !== null, staleTime: Infinity }
  );

  const bridgeMutation = trpc.maintenance.backup.runMigrationBridge.useMutation({
    onSuccess: () => {
      toast.success('Migrazione avviata — segui il progresso nella tabella backup');
      setRestoreTarget(null);
      void utils.maintenance.backup.list.invalidate();
      // The existing recap toast (showBackupRecap above) alone covers the PENDING/RUNNING→COMPLETED
      // transition of the new "Migrato" backup — no extra code here.
    },
    onError: err => toast.error(getTrpcErrorMessage(err)),
  });

  // One key per backup or bridge request (#248): a retry after a lost answer replays it instead of
  // starting a second job. The page stays mounted, so each opening of a dialog is a new action.
  const createAction = useIdempotentAction(createMutation, { open: createOpen });
  const bridgeAction = useIdempotentAction(bridgeMutation, { open: restoreTarget !== null });

  const prepareExportMutation = trpc.maintenance.backup.prepareExport.useMutation({
    onSuccess: ({ token, filename }) => {
      if (!exportTarget) return;
      const url = buildBackupExportDownloadUrl(exportTarget.id, token);
      triggerUrlDownload(url, filename);
      setExportTarget(null);
    },
    onError: err => toast.error(getTrpcErrorMessage(err)),
  });

  const canCreate = can('maintenance:backup_create');
  const canDelete = can('maintenance:backup_delete');
  const canRestore = can('maintenance:backup_restore');
  const canExport = can('maintenance:backup_export');

  return (
    <div className="space-y-6">
      <PageHeader
        title="Backup & Disaster Recovery"
        description="Backup cifrati dell'intero database, opzionalmente con i file storage. Il ripristino sovrascrive il database attuale."
        actions={
          <div className="flex items-center gap-2">
            <PermissionButton
              hasPermission={canRestore}
              tooltip="Non hai i permessi per importare un backup"
              variant="outline"
              onClick={() => setImportOpen(true)}
            >
              <Upload className="mr-2 h-4 w-4" />
              Importa backup
            </PermissionButton>
            <CreateActionButton
              label="Crea backup"
              onClick={() => setCreateOpen(true)}
              canCreate={canCreate}
              resourceName="backup"
            />
          </div>
        }
      />

      <SectionCard title="Backup disponibili" description="Ordinati dal più recente">
        {isLoading ? (
          <div className="space-y-2">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : items.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nessun backup ancora creato.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Data</TableHead>
                <TableHead>Contenuto</TableHead>
                <TableHead>Origine</TableHead>
                <TableHead>Stato</TableHead>
                <TableHead>Dimensione</TableHead>
                <TableHead className="text-right">Azioni</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map(backup => (
                <TableRow key={backup.id}>
                  <TableCell>
                    {fmt.dateTime(backup.createdAt)}
                  </TableCell>
                  <TableCell>
                    {SCOPE_LABEL[backup.scope]}
                    {backup.scope === 'DB_AND_FILES' && backup.fileCount !== null && (
                      <span className="text-muted-foreground"> ({backup.fileCount} file)</span>
                    )}
                    {backup.label && <p className="text-xs text-muted-foreground">{backup.label}</p>}
                  </TableCell>
                  <TableCell>{TRIGGER_LABEL[backup.trigger]}</TableCell>
                  <TableCell>
                    <StatusBadge status={backup.status} />
                    {backup.status === 'FAILED' && backup.errorMessage && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span className="ml-1 cursor-help text-xs text-muted-foreground underline decoration-dotted">
                            dettagli
                          </span>
                        </TooltipTrigger>
                        <TooltipContent className="max-w-sm">{backup.errorMessage}</TooltipContent>
                      </Tooltip>
                    )}
                  </TableCell>
                  <TableCell>{formatSize(backup.sizeBytesEncrypted)}</TableCell>
                  <TableCell className="text-right space-x-1">
                    <PermissionButton
                      hasPermission={canExport && backup.status === 'COMPLETED'}
                      tooltip={
                        !canExport
                          ? 'Non hai i permessi per esportare un backup'
                          : 'Il backup non è ancora completato'
                      }
                      variant="ghost"
                      size="icon"
                      onClick={() => setExportTarget(backup)}
                    >
                      <PackageOpen className="h-4 w-4" />
                    </PermissionButton>
                    <PermissionButton
                      hasPermission={canRestore && backup.status === 'COMPLETED'}
                      tooltip={
                        !canRestore
                          ? 'Non hai i permessi per ripristinare un backup'
                          : 'Il backup non è ancora completato'
                      }
                      variant="ghost"
                      size="icon"
                      onClick={() => setRestoreTarget(backup)}
                    >
                      <RotateCcw className="h-4 w-4" />
                    </PermissionButton>
                    <PermissionButton
                      hasPermission={canDelete && !isUnfinishedBackup(backup.status)}
                      tooltip={
                        !canDelete
                          ? 'Non hai i permessi per eliminare un backup'
                          : 'Il backup è ancora in corso'
                      }
                      variant="ghost"
                      size="icon"
                      onClick={() => setDeleteTarget(backup)}
                    >
                      <Trash2 className="h-4 w-4" />
                    </PermissionButton>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        <LoadMoreButton shown={items.length} {...backupsQuery} />
      </SectionCard>

      <BackupScheduleCard />

      <BackupCreateDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        isLoading={createMutation.isPending}
        onConfirm={({ scope, label }: { scope: BackupScopeChoice; label?: string }) =>
          createAction.submit({ scope, label })
        }
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={open => !open && setDeleteTarget(null)}
        title="Elimina backup"
        description="Il file cifrato verrà rimosso definitivamente dallo storage. Questa azione non è reversibile."
        actionType="delete"
        isLoading={deleteMutation.isPending}
        onConfirm={() => deleteTarget && deleteMutation.mutate({ id: deleteTarget.id })}
      />

      <RestoreConfirmDialog
        open={restoreTarget !== null}
        onOpenChange={open => !open && setRestoreTarget(null)}
        backup={restoreTarget}
        compat={restoreCompat}
        isLoading={restoreMutation.isPending}
        onConfirm={fields =>
          restoreTarget && restoreMutation.mutate({ id: restoreTarget.id, ...fields })
        }
        isBridging={bridgeMutation.isPending}
        onRunMigrationBridge={() =>
          restoreTarget && bridgeAction.submit({ id: restoreTarget.id, acknowledgeMigrationBridge: true })
        }
      />

      <BackupExportDialog
        open={exportTarget !== null}
        onOpenChange={open => !open && setExportTarget(null)}
        isLoading={prepareExportMutation.isPending}
        onConfirm={({ passphrase }) =>
          exportTarget && prepareExportMutation.mutate({ id: exportTarget.id, passphrase })
        }
      />

      <BackupImportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        onImported={() => void utils.maintenance.backup.list.invalidate()}
      />
    </div>
  );
}
