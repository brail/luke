'use client';

import { AlertTriangle, ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import React, { useState } from 'react';
import { toast } from 'sonner';

import {
  CollectionAlertThresholdsSchema,
  type AlertBand,
  type AlertBandEmphasis,
  type AlertOutcomeBand,
  type CollectionAlertThresholds,
  markedLabel,
} from '@luke/core';

import { SectionCard } from '../../../../components/SectionCard';
import { SettingsFormShell } from '../../../../components/settings/SettingsFormShell';
import { Badge } from '../../../../components/ui/badge';
import { Button } from '../../../../components/ui/button';
import { Input } from '../../../../components/ui/input';
import { Label } from '../../../../components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../../../components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../../../components/ui/table';
import { usePermission } from '../../../../hooks/usePermission';
import { bandBadgeStyle, isHexColor } from '../../../../lib/alertBandStyle';
import { numberInputProps } from '../../../../lib/numberInput';
import { trpc } from '../../../../lib/trpc';
import { cn } from '../../../../lib/utils';
import { uuidV4 } from '../../../../lib/uuid';

const EMPTY_BAND: AlertBand = {
  minDaysToDeadline: 0,
  maxDaysToDeadline: null,
  color: '#6B7280',
  label: 'Nuova banda',
  emphasis: 'outline',
};

/** Visual weight of a band's badge — the second severity axis next to color, so more than ~4
 * bands stay distinguishable. Mirrors `AlertBandEmphasisSchema` in @luke/core. */
const EMPHASIS_OPTIONS: { value: AlertBandEmphasis; label: string }[] = [
  { value: 'outline', label: 'Contorno' },
  { value: 'soft', label: 'Tenue' },
  { value: 'solid', label: 'Pieno' },
];

/** Column widths shared by the two tables (range bands and outcomes), so the two sections of the
 * page read as a single grid instead of two unrelated forms. */
// Column widths are hand-tuned to align two separate tables (Bande/Fasi) into one visual grid —
// none map to the Tailwind spacing scale by design; `preview` happens to coincide with `w-40`.
const COL = {
  days: 'w-[104px]', // see grid comment above
  label: 'min-w-[180px]', // see grid comment above
  color: 'w-[164px]', // see grid comment above
  emphasis: 'w-[148px]', // see grid comment above
  preview: 'w-40',
  actions: 'w-[116px]', // see grid comment above
};

/** Swatch + hex of the same band: two inputs on the same value, always side by side. */
function ColorField({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (color: string) => void;
  disabled: boolean;
}) {
  return (
    <div className="flex items-center gap-2">
      <Input
        type="color"
        aria-label="Colore"
        className="h-9 w-9 shrink-0 p-1"
        // Native field accepts only #RRGGBB: a value pasted mid-typing would turn black,
        // so while invalid it shows the default gray.
        // Same predicate `bandBadgeStyle` uses to decide if it can render the color.
        value={isHexColor(value) ? value : '#6B7280'}
        disabled={disabled}
        onChange={e => onChange(e.target.value)}
      />
      <Input
        aria-label="Colore esadecimale"
        value={value}
        disabled={disabled}
        onChange={e => onChange(e.target.value)}
        className="h-9 font-mono text-xs"
      />
    </div>
  );
}

function EmphasisSelect({
  value,
  onChange,
  disabled,
}: {
  value: AlertBandEmphasis;
  onChange: (emphasis: AlertBandEmphasis) => void;
  disabled: boolean;
}) {
  return (
    <Select value={value} disabled={disabled} onValueChange={v => onChange(v as AlertBandEmphasis)}>
      <SelectTrigger className="h-9" aria-label="Intensità">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {EMPHASIS_OPTIONS.map(o => (
          <SelectItem key={o.value} value={o.value}>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Preview of the badge as the end user will see it: colour and emphasis are runtime values
 * (hex from AppConfig), not design tokens, so the legibility of the combination can only be checked
 * by looking at it. */
function BandPreview({ color, emphasis, label }: { color: string; emphasis: AlertBandEmphasis; label: string }) {
  return (
    <Badge variant="outline" className="max-w-full truncate" style={bandBadgeStyle({ color, emphasis })}>
      {label || 'Banda'}
    </Badge>
  );
}

/**
 * The three cells that define how a band looks, plus its preview. Identical between the range band
 * table and the outcome one — the widths in `COL` already promise that the two read as a single
 * grid, and a promise kept by copy-paste breaks at the first touch-up to only one of them.
 */
function BandAppearanceCells({
  band,
  disabled,
  onPatch,
}: {
  band: { label: string; color: string; emphasis: AlertBandEmphasis };
  disabled: boolean;
  onPatch: (patch: Partial<{ label: string; color: string; emphasis: AlertBandEmphasis }>) => void;
}) {
  return (
    <>
      <TableCell className="py-2">
        <Input
          aria-label="Etichetta"
          className="h-9"
          value={band.label}
          disabled={disabled}
          onChange={e => onPatch({ label: e.target.value })}
        />
      </TableCell>
      <TableCell className="py-2">
        <ColorField value={band.color} disabled={disabled} onChange={color => onPatch({ color })} />
      </TableCell>
      <TableCell className="py-2">
        <EmphasisSelect value={band.emphasis} disabled={disabled} onChange={emphasis => onPatch({ emphasis })} />
      </TableCell>
      <TableCell className="py-2">
        <BandPreview color={band.color} emphasis={band.emphasis} label={band.label} />
      </TableCell>
    </>
  );
}

/** Editor for one ordered list of bands (the global default, or one phase's override). */
function BandSetEditor({
  bands,
  onChange,
  disabled,
}: {
  bands: AlertBand[];
  onChange: (bands: AlertBand[]) => void;
  disabled: boolean;
}) {
  // The `bands` prop only changes as echo of our own `onChange` — each
  // instance is dedicated to default bands or a single phase (keyed
  // upstream with `key={phaseValue}`), never swapped with a different set at
  // runtime — so an id generated once on startup never needs
  // external re-syncing. It exists only for the React key: with `index`,
  // `moveBand`/`removeBand` would jump focus and local state (e.g. open select)
  // to the wrong row after reordering or removal.
  const [ids, setIds] = useState(() =>
    bands.map(() => uuidV4())
  );

  const updateBand = (index: number, patch: Partial<AlertBand>) => {
    onChange(bands.map((b, i) => (i === index ? { ...b, ...patch } : b)));
  };

  const moveBand = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= bands.length) return;
    const next = [...bands];
    [next[index], next[target]] = [next[target], next[index]];
    onChange(next);

    const nextIds = [...ids];
    [nextIds[index], nextIds[target]] = [nextIds[target], nextIds[index]];
    setIds(nextIds);
  };

  const removeBand = (index: number) => {
    onChange(bands.filter((_, i) => i !== index));
    setIds(ids.filter((_, i) => i !== index));
  };

  const addBand = () => {
    onChange([...bands, { ...EMPTY_BAND }]);
    setIds([...ids, uuidV4()]);
  };

  return (
    <div className="space-y-3">
      <div className="rounded-md border border-border">
        {/* `Table` brings its own `overflow-auto` wrapper: min-width makes the table
            scroll on narrow viewports instead of squeezing inputs to unusability. */}
        <Table className="min-w-[880px]">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className={COL.days}>Da (gg)</TableHead>
              <TableHead className={COL.days}>A (gg)</TableHead>
              <TableHead className={COL.label}>Etichetta</TableHead>
              <TableHead className={COL.color}>Colore</TableHead>
              <TableHead className={COL.emphasis}>Intensità</TableHead>
              <TableHead className={COL.preview}>Anteprima</TableHead>
              <TableHead className={cn(COL.actions, 'text-right')}>
                <span className="sr-only">Azioni</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {bands.map((band, index) => (
              <TableRow key={ids[index] ?? index} className="hover:bg-transparent">
                <TableCell className="py-2">
                  <Input
                    type="number"
                    aria-label="Da giorni"
                    className="h-9"
                    disabled={disabled}
                    {...numberInputProps(band.minDaysToDeadline, v => updateBand(index, { minDaysToDeadline: v }))}
                  />
                </TableCell>
                <TableCell className="py-2">
                  <Input
                    type="number"
                    aria-label="A giorni"
                    // Empty is an allowed value (no upper limit), not a field to fill:
                    // the placeholder tells you where needed, not in the header.
                    placeholder="unlimited"
                    className="h-9"
                    value={band.maxDaysToDeadline === null || Number.isNaN(band.maxDaysToDeadline) ? '' : band.maxDaysToDeadline}
                    disabled={disabled}
                    onChange={e =>
                      updateBand(index, {
                        // A number input reports '' for unparseable text too: only a truly empty field is "no limit".
                        maxDaysToDeadline: e.target.value === '' && !e.target.validity.badInput ? null : e.target.valueAsNumber,
                      })
                    }
                  />
                </TableCell>
                <BandAppearanceCells
                  band={band}
                  disabled={disabled}
                  onPatch={patch => updateBand(index, patch)}
                />
                <TableCell className="py-2">
                  <div className="flex justify-end gap-0.5">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      aria-label="Sposta su"
                      disabled={disabled || index === 0}
                      onClick={() => moveBand(index, -1)}
                    >
                      <ArrowUp size={14} />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      aria-label="Sposta giù"
                      disabled={disabled || index === bands.length - 1}
                      onClick={() => moveBand(index, 1)}
                    >
                      <ArrowDown size={14} />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 text-destructive hover:text-destructive"
                      aria-label="Rimuovi banda"
                      disabled={disabled || bands.length <= 1}
                      onClick={() => removeBand(index)}
                    >
                      <Trash2 size={14} />
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled}
        onClick={addBand}
      >
        <Plus size={14} className="mr-1" />
        Aggiungi banda
      </Button>
    </div>
  );
}

/**
 * The two outcome badges (completed on time / late) in one table, with the same columns as the
 * range bands. They have no day interval — completion is a state, not a distance from a
 * deadline — so the first column says *when* they apply instead of asking for a number.
 */
function OutcomeBandsTable({
  completedBand,
  completedLateBand,
  onChange,
  disabled,
}: {
  completedBand: AlertOutcomeBand;
  completedLateBand: AlertOutcomeBand;
  onChange: (key: 'completedBand' | 'completedLateBand', band: AlertOutcomeBand) => void;
  disabled: boolean;
}) {
  const rows = [
    {
      key: 'completedBand' as const,
      band: completedBand,
      title: 'Conclusa in tempo',
      description: "Entro la scadenza dell'ultima milestone legata a una fase attiva",
    },
    {
      key: 'completedLateBand' as const,
      band: completedLateBand,
      title: 'Conclusa in ritardo',
      description: 'Dopo quella scadenza',
    },
  ];

  return (
    <div className="rounded-md border border-border">
      {/* min-width forces horizontal scroll on narrow viewports instead of squeezing inputs unusably */}
      <Table className="min-w-[760px]">
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead>Esito</TableHead>
            <TableHead className={COL.label}>Etichetta</TableHead>
            <TableHead className={COL.color}>Colore</TableHead>
            <TableHead className={COL.emphasis}>Intensità</TableHead>
            <TableHead className={COL.preview}>Anteprima</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map(({ key, band, title, description }) => (
            <TableRow key={key} className="hover:bg-transparent">
              <TableCell className="py-2">
                <div className="font-medium">{title}</div>
                <div className="text-xs text-muted-foreground">{description}</div>
              </TableCell>
              <BandAppearanceCells
                band={band}
                disabled={disabled}
                onPatch={patch => onChange(key, { ...band, ...patch })}
              />
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

export default function CollectionControlPage() {
  const { can } = usePermission();
  const canUpdate = can('config:update');

  const [thresholds, setThresholds] = useState<CollectionAlertThresholds | null>(null);
  const [newOverridePhase, setNewOverridePhase] = useState<string>('');

  const utils = trpc.useUtils();
  const { data: existing, isPending, error, refetch } = trpc.phaseAlert.thresholds.useQuery();
  // Retired phases too: an override saved on one keeps its label, marked, instead of the raw code (#251).
  const { data: phases } = trpc.phase.list.useQuery({ includeInactive: true });

  const [loaded, setLoaded] = useState<CollectionAlertThresholds>();
  if (existing && existing !== loaded) {
    setLoaded(existing);
    setThresholds(existing);
  }

  const updateMutation = trpc.phaseAlert.updateThresholds.useMutation({
    onSuccess: () => {
      toast.success('Soglie alert salvate con successo');
      // The screen already shows the saved values from local state, but the query cache still
      // holds the old ones: leaving and coming back inside the 60s staleTime would seed the form
      // from them again.
      void utils.phaseAlert.thresholds.invalidate();
    },
    onError: err => {
      toast.error('Errore durante il salvataggio', { description: err.message });
    },
  });

  const patchThresholds = (fn: (t: CollectionAlertThresholds) => CollectionAlertThresholds) => {
    setThresholds(prev => (prev ? fn(prev) : prev));
  };

  const setDefaultBands = (bands: AlertBand[]) => patchThresholds(t => ({ ...t, default: { bands } }));

  const setOverrideBands = (phaseValue: string, bands: AlertBand[]) =>
    patchThresholds(t => ({
      ...t,
      perPhaseOverride: { ...t.perPhaseOverride, [phaseValue]: { bands } },
    }));

  const removeOverride = (phaseValue: string) =>
    patchThresholds(t => {
      const { [phaseValue]: _removed, ...rest } = t.perPhaseOverride ?? {};
      return { ...t, perPhaseOverride: rest };
    });

  const addOverride = () => {
    if (!newOverridePhase) return;
    patchThresholds(t => ({
      ...t,
      perPhaseOverride: {
        ...t.perPhaseOverride,
        [newOverridePhase]: { bands: t.default.bands.map(b => ({ ...b })) },
      },
    }));
    setNewOverridePhase('');
  };

  const handleSave = () => {
    if (!thresholds) return;
    const parsed = CollectionAlertThresholdsSchema.safeParse(thresholds);
    if (!parsed.success) {
      toast.error('Configurazione non valida', {
        description: parsed.error.issues[0]?.message,
      });
      return;
    }
    updateMutation.mutate(parsed.data);
  };

  const availablePhasesForOverride = (phases ?? []).filter(
    p => p.isActive && !(p.value in (thresholds?.perPhaseOverride ?? {}))
  );

  return (
    <SettingsFormShell
      title="Alert Calendario/Fasi"
      description="Configura le bande di criticità (giorni alla scadenza) usate dal motore di alert del calendario e delle fasi collezione"
      isPending={isPending}
      error={error}
      hasData={!!existing}
      onRetry={() => void refetch()}
    >
      {thresholds && (
        <>
          <SectionCard
            title="Bande di default"
            description="Applicate a ogni fase priva di un override specifico"
          >
            <BandSetEditor
              bands={thresholds.default.bands}
              onChange={setDefaultBands}
              disabled={!canUpdate}
            />
          </SectionCard>

          <SectionCard
            title="Esito al completamento"
            description="Badge mostrato quando una riga viene marcata come conclusa, a seconda di come la data di conclusione si colloca rispetto all'ultima milestone pianificata"
          >
            <OutcomeBandsTable
              completedBand={thresholds.completedBand}
              completedLateBand={thresholds.completedLateBand}
              onChange={(key, band) => patchThresholds(t => ({ ...t, [key]: band }))}
              disabled={!canUpdate}
            />
          </SectionCard>

          <SectionCard
            title="Override per fase"
            description="Sostituiscono le bande di default per una fase specifica (Phase.value)"
          >
            <div className="space-y-6">
              {Object.entries(thresholds.perPhaseOverride ?? {}).map(([phaseValue, set]) => {
                const phase = (phases ?? []).find(p => p.value === phaseValue);
                return (
                  <div key={phaseValue} className="space-y-2 rounded-md border border-border p-4">
                    <div className="flex items-center justify-between">
                      <h4 className="font-medium">{phase ? markedLabel('phase', phase) : phaseValue}</h4>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={!canUpdate}
                        onClick={() => removeOverride(phaseValue)}
                      >
                        <Trash2 size={14} className="mr-1" />
                        Rimuovi override
                      </Button>
                    </div>
                    <BandSetEditor
                      bands={set.bands}
                      onChange={bands => setOverrideBands(phaseValue, bands)}
                      disabled={!canUpdate}
                    />
                  </div>
                );
              })}

              {canUpdate && availablePhasesForOverride.length > 0 && (
                <div className="flex items-end gap-3">
                  <div className="flex-1 space-y-1">
                    <Label>Aggiungi override per fase</Label>
                    <Select value={newOverridePhase} onValueChange={setNewOverridePhase}>
                      <SelectTrigger>
                        <SelectValue placeholder="Seleziona una fase" />
                      </SelectTrigger>
                      <SelectContent>
                        {availablePhasesForOverride.map(p => (
                          <SelectItem key={p.value} value={p.value}>
                            {p.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <Button type="button" variant="outline" disabled={!newOverridePhase} onClick={addOverride}>
                    <Plus size={14} className="mr-1" />
                    Aggiungi
                  </Button>
                </div>
              )}
            </div>
          </SectionCard>

          <div className="flex items-center justify-between rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-300">
            <div className="flex items-center gap-2">
              <AlertTriangle size={16} />
              <span>
                Le bande sono valutate nell&apos;ordine mostrato: la prima il cui intervallo
                contiene i giorni alla scadenza vince.
              </span>
            </div>
          </div>

          <div className="flex justify-end">
            <Button type="button" disabled={!canUpdate || updateMutation.isPending} onClick={handleSave}>
              {updateMutation.isPending ? 'Salvataggio...' : 'Salva Configurazione'}
            </Button>
          </div>
        </>
      )}
    </SettingsFormShell>
  );
}
