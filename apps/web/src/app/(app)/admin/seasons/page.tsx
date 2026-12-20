'use client';

import React, { useState } from 'react';
import { toast } from 'sonner';

import { HARD_DELETE_CONFIRM_PHRASE } from '@luke/core';

import { ConfirmDialog } from '../../../../components/ConfirmDialog';
import { CreateActionButton } from '../../../../components/CreateActionButton';
import { LoadMoreButton } from '../../../../components/LoadMoreButton';
import { PageHeader } from '../../../../components/PageHeader';
import { SectionCard } from '../../../../components/SectionCard';
import { Checkbox } from '../../../../components/ui/checkbox';
import { Input } from '../../../../components/ui/input';
import { Label } from '../../../../components/ui/label';
import { useInvalidateContext } from '../../../../contexts/useInvalidateContext';
import { usePermission } from '../../../../hooks/usePermission';
import { trpc } from '../../../../lib/trpc';
import { getTrpcErrorMessage } from '../../../../lib/trpcErrorMessages';
import { PurgeConfirmDialog } from '../_components/PurgeConfirmDialog';

import { SeasonDialog } from './_components/SeasonDialog';
import { SeasonTable } from './_components/SeasonTable';

import type { SeasonFormData, SeasonItem } from './_components/SeasonDialog';

export default function SeasonsPage() {
  const [searchTerm, setSearchTerm] = useState('');
  const [includeInactive, setIncludeInactive] = useState(false);
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [editingSeason, setEditingSeason] = useState<SeasonItem | null>(null);
  const [deletingSeason, setDeletingSeason] = useState<SeasonItem | null>(null);
  const [unlinkingSeason, setUnlinkingSeason] = useState<SeasonItem | null>(null);
  const [hardDeletingSeason, setHardDeletingSeason] = useState<SeasonItem | null>(null);
  const [purgingSeason, setPurgingSeason] = useState<SeasonItem | null>(null);
  const { can } = usePermission();

  const seasonsQuery = trpc.season.list.useInfiniteQuery(
    { search: searchTerm || undefined, isActive: includeInactive ? undefined : true },
    { getNextPageParam: lastPage => lastPage.nextCursor ?? undefined },
  );
  const { isLoading, error, refetch } = seasonsQuery;
  const seasons: SeasonItem[] = seasonsQuery.data?.pages.flatMap(page => page.items) ?? [];

  const getErrorMessage = (error: unknown) =>
    getTrpcErrorMessage(error, {
      CONFLICT: 'Stagione con questo codice già esistente',
      NOT_FOUND: 'Stagione non trovata',
    });

  const utils = trpc.useUtils();
  const invalidateContext = useInvalidateContext();

  const invalidate = () => {
    utils.season.list.invalidate();
    invalidateContext(); // refreshes context.get, catalog.brands, catalog.seasons (ContextSelector)
  };

  const createMutation = trpc.season.create.useMutation({
    onSuccess: () => {
      invalidate();
      setIsDialogOpen(false);
      setEditingSeason(null);
      toast.success('Stagione creata con successo');
    },
    onError: error => toast.error(getErrorMessage(error)),
  });

  const updateMutation = trpc.season.update.useMutation({
    onSuccess: () => {
      invalidate();
      setIsDialogOpen(false);
      setEditingSeason(null);
      toast.success('Stagione aggiornata con successo');
    },
    onError: error => toast.error(getErrorMessage(error)),
  });

  const removeMutation = trpc.season.remove.useMutation({
    onSuccess: () => {
      invalidate();
      toast.success('Stagione disattivata');
    },
    onError: error => toast.error(getErrorMessage(error)),
  });

  const restoreMutation = trpc.season.restore.useMutation({
    onSuccess: season => {
      invalidate();
      toast.success(`Stagione "${season.code}" riattivata`);
    },
    onError: error => toast.error(getTrpcErrorMessage(error)),
  });

  const unlinkMutation = trpc.season.unlink.useMutation({
    onSuccess: season => {
      invalidate();
      setUnlinkingSeason(null);
      toast.success(`Stagione "${season.code}" scollegata da NAV e disattivata`);
    },
    onError: error => toast.error(getTrpcErrorMessage(error)),
  });

  const purgePreview = trpc.season.purgePreview.useQuery(
    { id: purgingSeason?.id ?? '' },
    // A refusal (reactivated, linked to NAV meanwhile) is an answer, not a fault to retry.
    { enabled: !!purgingSeason, retry: false }
  );
  const purgeMutation = trpc.season.purge.useMutation({
    onSuccess: () => {
      // Closed first, so the preview of what no longer exists is not fetched again.
      setPurgingSeason(null);
      // It deletes layouts, calendars, plans and sets under it too: every cached list may hold them.
      void utils.invalidate();
      toast.success('Stagione eliminata con i suoi dati');
    },
    onError: error => {
      toast.error(getTrpcErrorMessage(error));
    },
  });

  const hardDeleteMutation = trpc.season.hardDelete.useMutation({
    onSuccess: () => {
      invalidate();
      setHardDeletingSeason(null);
      toast.success('Stagione eliminata definitivamente');
    },
    onError: error => toast.error(getTrpcErrorMessage(error)),
  });

  const handleCreate = () => {
    setEditingSeason(null);
    setIsDialogOpen(true);
  };

  const handleEdit = (season: SeasonItem) => {
    setEditingSeason(season);
    setIsDialogOpen(true);
  };

  const handleDelete = (season: SeasonItem) => {
    setDeletingSeason(season);
  };

  const handleFormSubmit = async (data: SeasonFormData) => {
    if (editingSeason) {
      await updateMutation.mutateAsync({ id: editingSeason.id, data });
    } else {
      await createMutation.mutateAsync(data);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader title="Stagioni" description="Gestione delle stagioni" />

      <SectionCard title="Ricerca e Filtri" description="Cerca e filtra le stagioni del sistema">
        <div className="flex items-end gap-4">
          <div className="flex-1">
            <Label htmlFor="search">Cerca stagione</Label>
            <Input
              id="search"
              placeholder="Codice o nome stagione..."
              value={searchTerm}
              onChange={e => setSearchTerm(e.target.value)}
            />
          </div>
          <div className="flex items-center gap-2 pb-0.5">
            <Checkbox
              id="includeInactive"
              checked={includeInactive}
              onCheckedChange={v => setIncludeInactive(!!v)}
            />
            <Label htmlFor="includeInactive" className="cursor-pointer">
              Mostra disattivate
            </Label>
          </div>
          <CreateActionButton
            label="Nuova Stagione"
            onClick={handleCreate}
            canCreate={can('seasons:create')}
            resourceName="stagione"
            isLoading={createMutation.isPending}
          />
        </div>
      </SectionCard>

      <SectionCard title="Stagioni" description="Lista completa delle stagioni configurate">
        <SeasonTable
          seasons={seasons}
          isLoading={isLoading}
          error={error}
          onEdit={handleEdit}
          onDelete={handleDelete}
          onRestore={season => restoreMutation.mutate({ id: season.id })}
          onUnlink={setUnlinkingSeason}
          onHardDelete={setHardDeletingSeason}
          onPurge={setPurgingSeason}
          onRetry={() => refetch()}
        />
        <LoadMoreButton shown={seasons.length} {...seasonsQuery} />
      </SectionCard>

      <ConfirmDialog
        open={!!deletingSeason}
        onOpenChange={open => { if (!open) setDeletingSeason(null); }}
        title="Disattiva stagione"
        description={`Sei sicuro di voler disattivare la stagione "${deletingSeason?.code}"? Potrà essere riattivata in seguito.`}
        confirmText="Disattiva"
        cancelText="Annulla"
        actionType="disable"
        onConfirm={() => { if (deletingSeason) removeMutation.mutate({ id: deletingSeason.id }); }}
        isLoading={removeMutation.isPending}
      />

      <ConfirmDialog
        open={!!unlinkingSeason}
        onOpenChange={open => { if (!open) setUnlinkingSeason(null); }}
        title="Scollega da NAV"
        description={`Sei sicuro di voler scollegare "${unlinkingSeason?.code}" da NAV? La stagione verrà disattivata e il codice NAV "${unlinkingSeason?.navSeasonId}" tornerà disponibile per la sincronizzazione automatica.`}
        confirmText="Scollega e disattiva"
        cancelText="Annulla"
        actionType="delete"
        onConfirm={() => { if (unlinkingSeason) unlinkMutation.mutate({ id: unlinkingSeason.id }); }}
        isLoading={unlinkMutation.isPending}
      />

      <ConfirmDialog
        open={!!hardDeletingSeason}
        onOpenChange={open => { if (!open) setHardDeletingSeason(null); }}
        title="Elimina stagione definitivamente"
        description={`Sei sicuro di voler eliminare "${hardDeletingSeason?.code}"? Questa operazione è irreversibile.`}
        confirmText="Elimina definitivamente"
        cancelText="Annulla"
        actionType="hardDelete"
        confirmPhrase={HARD_DELETE_CONFIRM_PHRASE}
        onConfirm={phrase => {
          if (hardDeletingSeason && phrase) hardDeleteMutation.mutate({ id: hardDeletingSeason.id, confirmPhrase: phrase });
        }}
        isLoading={hardDeleteMutation.isPending}
      />

      <PurgeConfirmDialog
        open={!!purgingSeason}
        onOpenChange={open => { if (!open) setPurgingSeason(null); }}
        kind="season"
        name={purgingSeason?.name ?? ''}
        preview={purgePreview.data}
        previewError={purgePreview.error}
        onConfirm={confirmName => {
          if (purgingSeason) purgeMutation.mutate({ id: purgingSeason.id, confirmName });
        }}
        isLoading={purgeMutation.isPending}
      />

      <SeasonDialog
        open={isDialogOpen}
        onOpenChange={open => {
          setIsDialogOpen(open);
          if (!open) setEditingSeason(null);
        }}
        season={editingSeason}
        onSubmit={handleFormSubmit}
        isLoading={createMutation.isPending || updateMutation.isPending}
      />
    </div>
  );
}
