'use client';

import { AlertCircle, BarChart2, Download, LoaderCircle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import type { RouterOutputs } from '@luke/api';

import { PageHeader } from '../../../../components/PageHeader';
import { SectionCard } from '../../../../components/SectionCard';
import { Alert, AlertDescription, AlertTitle } from '../../../../components/ui/alert';
import { Button } from '../../../../components/ui/button';
import { Input } from '../../../../components/ui/input';
import { Label } from '../../../../components/ui/label';
import { Progress } from '../../../../components/ui/progress';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../../../components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../../components/ui/tabs';
import { useAppContext } from '../../../../contexts/AppContextProvider';
import { useFormatDate } from '../../../../hooks/useFormatDate';
import { triggerDownload } from '../../../../lib/download';
import { nextSyncLabel, SYNC_BEHIND_TEXT } from '../../../../lib/navSyncStatus';
import { trpc } from '../../../../lib/trpc';
import { getTrpcErrorMessage } from '../../../../lib/trpcErrorMessages';

// ─── Types ────────────────────────────────────────────────────────────────────

interface Filters {
  salespersonCode: string;
  customerCode: string;
}

const EMPTY_FILTERS: Filters = { salespersonCode: '', customerCode: '' };

/** Why the replica cannot serve the season yet; the KIMO filters answer the same shape. */
type ReportUnavailable = RouterOutputs['sales']['statistics']['portafoglio']['getFilters']['unavailable'];
/** When one half of a served report last completed a sync, and whether a later run failed (#319). */
type ReportFreshness = RouterOutputs['sales']['statistics']['kimo']['getFilters']['freshness'][number];

/**
 * A failed filters read leaves the season's availability unknown: the download stays off and says why, rather
 * than looking available until the server refuses it.
 */
function syncStateUnknown(error: unknown): string | null {
  return error ? getTrpcErrorMessage(error, { default: 'Impossibile verificare lo stato della sincronizzazione' }) : null;
}

const SOURCE_LABEL: Record<ReportFreshness['source'], string> = { orders: 'Ordini', basket: 'Carrelli' };

/**
 * The last completed sync of each half (no date for a half covered before it was recorded) and a notice for
 * each half whose later run failed: informative only, the download stays on (owner #128 b). A one-half report
 * names no source.
 */
function freshnessText(
  freshness: ReportFreshness[],
  fmt: Pick<ReturnType<typeof useFormatDate>, 'dateTime' | 'relative'>,
): { completed: string | null; behind: string[] } {
  const prefix = (f: ReportFreshness) => (freshness.length > 1 ? `${SOURCE_LABEL[f.source]}: ` : '');
  const dates = freshness.flatMap(f => {
    if (!f.completedAt) return [];
    const at = new Date(f.completedAt);
    return [`${prefix(f)}${fmt.dateTime(at)} (${fmt.relative(at)})`];
  });
  return {
    completed: dates.length ? `Ultima sincronizzazione completa: ${dates.join(' · ')}` : null,
    behind: freshness.filter(f => f.behind).map(f => `${prefix(f)}${SYNC_BEHIND_TEXT}`),
  };
}

// ─── Progress bar hook ────────────────────────────────────────────────────────

function useProgressBar() {
  const [progress, setProgress] = useState(0);
  const [progressPhase, setProgressPhase] = useState<'query' | 'excel'>('query');
  const progressRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const TICK = 300;

  const start = () => {
    setProgress(0);
    setProgressPhase('query');
    const startTime = Date.now();
    let phase: 'query' | 'excel' = 'query';

    progressRef.current = setInterval(() => {
      const elapsed = Date.now() - startTime;

      if (phase === 'query') {
        const next = 60 * (1 - Math.exp(-elapsed / 4_000));
        if (next >= 59) {
          phase = 'excel';
          setProgressPhase('excel');
        }
        setProgress(Math.min(next, 60));
      } else {
        const phase2Elapsed = elapsed - 4_000 * Math.log(1 / (1 - 59 / 60));
        const next = 60 + 30 * (1 - Math.exp(-Math.max(0, phase2Elapsed) / 8_000));
        setProgress(Math.min(next, 90));
      }
    }, TICK);
  };

  const stop = (success: boolean) => {
    if (progressRef.current) {
      clearInterval(progressRef.current);
      progressRef.current = null;
    }
    if (success) {
      setProgress(100);
      setTimeout(() => setProgress(0), 800);
    } else {
      setProgress(0);
    }
  };

  useEffect(() => () => { if (progressRef.current) clearInterval(progressRef.current); }, []);

  return { progress, progressPhase, start, stop };
}

// ─── FilterSection component ──────────────────────────────────────────────────

interface FilterSectionProps {
  filters: Filters;
  onFiltersChange: (f: Filters) => void;
  salespersons: { code: string; name: string }[];
  isLoading: boolean;
  isDownloading: boolean;
  /** Why the salesperson list could not be loaded; the code can still be typed. */
  loadError?: string;
}

function FilterSection({
  filters,
  onFiltersChange,
  salespersons,
  isLoading,
  isDownloading,
  loadError,
}: FilterSectionProps) {
  return (
    <SectionCard title="Filtri" description="Filtra per agente o cliente (opzionale)">
      <div className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="salesperson">Agente (Salesperson)</Label>
          {salespersons.length > 0 ? (
            <Select
              value={filters.salespersonCode}
              onValueChange={value => onFiltersChange({ ...filters, salespersonCode: value })}
              disabled={isLoading}
            >
              <SelectTrigger id="salesperson">
                <SelectValue placeholder="Tutti gli agenti" />
              </SelectTrigger>
              <SelectContent>
                {salespersons.map(sp => (
                  <SelectItem key={sp.code} value={sp.code}>
                    {sp.code} — {sp.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <Input
              id="salesperson"
              placeholder="Codice agente (es. 1184)"
              value={filters.salespersonCode}
              onChange={e => onFiltersChange({ ...filters, salespersonCode: e.target.value })}
              disabled={isLoading}
            />
          )}
          {loadError && <p className="text-sm text-destructive">{loadError}</p>}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="customer">Cliente (Sell-to)</Label>
          <Input
            id="customer"
            placeholder="Codice cliente (es. C06995)"
            value={filters.customerCode}
            onChange={e => onFiltersChange({ ...filters, customerCode: e.target.value })}
            disabled={isLoading}
          />
        </div>
      </div>

      {(filters.salespersonCode || filters.customerCode) && (
        <div className="mt-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onFiltersChange(EMPTY_FILTERS)}
            disabled={isDownloading}
          >
            Rimuovi filtri
          </Button>
        </div>
      )}
    </SectionCard>
  );
}

// ─── DownloadSection component ────────────────────────────────────────────────

interface DownloadSectionProps {
  label: string;
  /** Why the season cannot be exported yet, as the server words it; the download stays off. */
  unavailable: string | null;
  freshness: { completed: string | null; behind: string[] };
  nextSyncLabel: string | null;
  enabled: boolean;
  isDownloading: boolean;
  progress: number;
  progressPhase: 'query' | 'excel';
  filters: Filters;
  brand: { code: string } | null;
  season: { code: string } | null;
  onDownload: () => void;
}

function DownloadSection({
  label,
  unavailable,
  freshness,
  nextSyncLabel,
  enabled,
  isDownloading,
  progress,
  progressPhase,
  filters,
  brand,
  season,
  onDownload,
}: DownloadSectionProps) {
  return (
    <SectionCard
      title="Download Excel"
      description={`Genera il file xlsx con ${label} per il contesto corrente.`}
    >
      {unavailable && (
        <Alert variant="destructive" className="mb-4">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>Sync non disponibile</AlertTitle>
          <AlertDescription>{unavailable}</AlertDescription>
        </Alert>
      )}

      {freshness.behind.length > 0 && (
        <Alert className="mb-4">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>
            {freshness.behind.map(line => <p key={line}>{line}</p>)}
          </AlertDescription>
        </Alert>
      )}

      {(freshness.completed || nextSyncLabel) && (
        <p className="mb-3 text-xs text-muted-foreground">
          {freshness.completed}
          {freshness.completed && nextSyncLabel && ' · '}
          {nextSyncLabel && <>prossimo sync {nextSyncLabel}</>}
        </p>
      )}

      <div className="flex items-center gap-3">
        <Button
          onClick={onDownload}
          disabled={!enabled || !!unavailable || isDownloading}
          className="gap-2"
        >
          {isDownloading ? (
            <>
              <LoaderCircle size={16} className="animate-spin" />
              Generazione in corso…
            </>
          ) : (
            <>
              <Download size={16} />
              Scarica Excel
            </>
          )}
        </Button>

        {brand && season && (
          <span className="text-sm text-muted-foreground">
            {brand.code} · {season.code}
            {filters.salespersonCode && ` · Agente: ${filters.salespersonCode}`}
            {filters.customerCode && ` · Cliente: ${filters.customerCode}`}
          </span>
        )}
      </div>

      {isDownloading && (
        <div className="mt-4 space-y-1.5">
          <Progress value={progress} className="h-2 transition-all duration-300" />
          <p className="text-xs text-muted-foreground">
            {progressPhase === 'query'
              ? 'Lettura dati da PostgreSQL…'
              : 'Generazione file Excel…'}
          </p>
        </div>
      )}
    </SectionCard>
  );
}

// ─── Reports ──────────────────────────────────────────────────────────────────

/** What differs between the two reports. */
const REPORTS = {
  portafoglio: { label: 'il portafoglio ordini completo', error: 'Errore durante il download del portafoglio' },
  kimo: { label: 'le vendite SO e i basket KIMO-FASHION non assegnati', error: 'Errore durante il download Kimo' },
} as const;

/**
 * While the replica has not yet served a season, ask again every minute until a sync completes, also while
 * it is failing, so an administrator's fix shows without navigation. The query argument, never this
 * call's own `data` (read before it exists); an inactive season never syncs, so it is not polled.
 */
const pollWhilePending = (query: { state: { data?: { unavailable: ReportUnavailable } } }) => {
  const reason = query.state.data?.unavailable?.reason;
  return reason === 'pending' || reason === 'failing' ? 60_000 : false;
};

/**
 * One report's filters, availability and download, as `ReportTab` shows them. Called by the page for
 * both reports, not by the tab, which is unmounted while the other is open: the filters and a running
 * download outlive a change of tab. `source` never changes for a call.
 */
function useReport(source: keyof typeof REPORTS) {
  const { brand, season, isLoading: contextLoading } = useAppContext();
  const fmt = useFormatDate();
  const utils = trpc.useUtils();
  const report = trpc.sales.statistics[source];
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const progress = useProgressBar();
  const enabled = !!brand?.id && !!season?.id;

  const { data, isLoading, error } = report.getFilters.useQuery(
    { brandId: brand?.id ?? '', seasonId: season?.id ?? '' },
    { enabled, retry: false, refetchInterval: pollWhilePending },
  );
  const { data: syncState } = report.getSyncState.useQuery(undefined, { refetchInterval: 60_000 });

  const downloadMutation = report.download.useMutation({
    onSuccess: result => {
      triggerDownload(result.data, result.filename, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      progress.stop(true);
      const secs = (result.queryDurationMs / 1000).toFixed(1);
      toast.success(`Download completato — ${result.rowCount.toLocaleString('it-IT')} righe in ${secs} s`);
    },
    onError: err => {
      progress.stop(false);
      // A download refused because the season became unavailable shows its reason on the page too.
      if (err.data?.code === 'PRECONDITION_FAILED') void utils.sales.statistics[source].getFilters.invalidate();
      toast.error(getTrpcErrorMessage(err, { PRECONDITION_FAILED: true, default: REPORTS[source].error }));
    },
  });

  const onDownload = () => {
    if (!brand?.id || !season?.id) return;
    progress.start();
    downloadMutation.mutate({
      brandId: brand.id,
      seasonId: season.id,
      salespersonCode: filters.salespersonCode || undefined,
      customerCode: filters.customerCode || undefined,
    });
  };

  return {
    filterSection: {
      filters,
      onFiltersChange: setFilters,
      salespersons: data?.salespersons ?? [],
      isLoading: contextLoading || isLoading,
      loadError: error ? getTrpcErrorMessage(error, { default: 'Impossibile caricare gli agenti' }) : undefined,
      isDownloading: downloadMutation.isPending,
    },
    downloadSection: {
      label: REPORTS[source].label,
      unavailable: data?.unavailable?.message ?? syncStateUnknown(error),
      freshness: freshnessText(data?.freshness ?? [], fmt),
      nextSyncLabel: nextSyncLabel(syncState, fmt),
      enabled,
      isDownloading: downloadMutation.isPending,
      progress: progress.progress,
      progressPhase: progress.progressPhase,
      filters,
      brand,
      season,
      onDownload,
    },
  };
}

function ReportTab({ filterSection, downloadSection }: ReturnType<typeof useReport>) {
  return (
    <>
      <FilterSection {...filterSection} />
      <DownloadSection {...downloadSection} />
    </>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

export default function StatisticsPage() {
  const { brand, season, isLoading: contextLoading } = useAppContext();
  const portafoglio = useReport('portafoglio');
  const kimo = useReport('kimo');

  if (!(brand?.id && season?.id) && !contextLoading) {
    return (
      <div className="flex flex-col items-center justify-center h-64 gap-3 text-muted-foreground">
        <BarChart2 size={48} className="opacity-30" />
        <p className="text-sm">Seleziona un brand e una stagione per accedere alle statistiche.</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Estrazione Statistiche Vendite"
        description={
          brand && season
            ? `${brand.name} — ${season.name}`
            : 'Estrazioni del portafoglio ordini e dati KIMO-FASHION'
        }
      />

      <Tabs defaultValue="portafoglio">
        <TabsList className="mb-4">
          <TabsTrigger value="portafoglio">Portafoglio Ordini</TabsTrigger>
          <TabsTrigger value="kimo">Vendite + Bidone Kimo</TabsTrigger>
        </TabsList>

        <TabsContent value="portafoglio" className="space-y-4">
          <ReportTab {...portafoglio} />
        </TabsContent>
        <TabsContent value="kimo" className="space-y-4">
          <ReportTab {...kimo} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
