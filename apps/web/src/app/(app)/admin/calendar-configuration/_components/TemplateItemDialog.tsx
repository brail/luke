'use client';

import { useEffect, useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { toast } from 'sonner';

import type { RouterOutputs } from '@luke/api';
import type { CalendarDaysRelevance } from '@luke/core';

import { CalendarDaysRelevanceSelect, NO_RELEVANCE_VALUE } from '../../../../../components/CalendarDaysRelevanceSelect';
import { NO_PHASE_VALUE, PhaseSelect } from '../../../../../components/PhaseSelect';
import { Button } from '../../../../../components/ui/button';
import { Checkbox } from '../../../../../components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../../../../components/ui/dialog';
import { Input } from '../../../../../components/ui/input';
import { Label } from '../../../../../components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../../../../components/ui/select';
import { Textarea } from '../../../../../components/ui/textarea';
import { pickablePhases } from '../../../../../lib/catalogOptions';
import { functionLabel, offeredFunctions } from '../../../../../lib/companyFunction';
import { useIdempotentAction } from '../../../../../lib/idempotencyKey';
import { suggestedTemplateOffset } from '../../../../../lib/templateOffset';
import { trpc } from '../../../../../lib/trpc';
import { getTrpcErrorMessage } from '../../../../../lib/trpcErrorMessages';
import { cn } from '../../../../../lib/utils';

type TemplateItem = RouterOutputs['seasonCalendar']['listTemplates'][number]['items'][number];

interface SiblingItem {
  id: string;
  title: string;
  phaseId: string | null;
  offsetDays: number;
}

interface Props {
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
  templateId: string;
  item?: TemplateItem | null;
  availableFunctions: { id: string; name: string; isActive: boolean }[];
  siblingItems?: SiblingItem[];
}

interface FormValues {
  title: string;
  phaseId: string;
  calendarDaysRelevance: string;
  visibilityFunctionIds: string[];
  offsetDays: number;
  durationDays: number;
  allDay: boolean;
  publishExternally: boolean;
  description: string;
}

/**
 * Dialog for adding or editing a milestone item within a calendar template.
 *
 * Includes an optional offset-calculator helper that computes the offsetDays
 * relative to another sibling item without creating a formal dependency.
 *
 * @param templateId - Parent template ID (used only in create mode).
 * @param item - Existing item to edit; omit for create mode.
 * @param availableFunctions - Every company function, inactive ones included: an inactive one is
 *   offered only where the item already has it, so it can be removed (the API refuses saving it, #237).
 * @param siblingItems - Other items in the same template, used by the offset calculator.
 */
export function TemplateItemDialog({ open, onClose, onSaved, templateId, item, availableFunctions, siblingItems = [] }: Props) {
  const isEdit = !!item;
  const offered = offeredFunctions(availableFunctions, item?.visibilities?.map(v => v.functionId) ?? []);
  const { register, handleSubmit, reset, setValue, control, formState: { errors } } = useForm<FormValues>();

  const [relItemId, setRelItemId] = useState('');
  const [relDelta, setRelDelta] = useState('0');

  // Retired phases too: an item saved on one keeps it listed, marked, instead of a blank picker (#251).
  const { data: phases = [] } = trpc.phase.list.useQuery({ includeInactive: true }, { staleTime: 5 * 60 * 1000 });
  const phaseOptions = pickablePhases(phases, item?.phaseId);

  /**
   * Whether the offset was set by hand — typed, or applied from the relative calculator — since the
   * dialog opened. Not `dirtyFields`: a typed 0 equals the default and would read as untouched.
   */
  const [offsetSetByHand, setOffsetSetByHand] = useState(false);

  /** A new item of a phase that declares a duration gets its offset proposed, until one is set by hand (#158). */
  const proposeOffset = (phaseId: string) => {
    if (isEdit || offsetSetByHand) return;
    const offset = suggestedTemplateOffset(siblingItems, phases.find(p => p.id === phaseId)?.durationDays);
    if (offset !== null) setValue('offsetDays', offset);
  };

  useEffect(() => {
    if (open) {
      setOffsetSetByHand(false);
      setRelItemId('');
      setRelDelta('0');
      reset({
        title: item?.title ?? '',
        phaseId: item?.phaseId ?? NO_PHASE_VALUE,
        calendarDaysRelevance: item?.calendarDaysRelevance ?? NO_RELEVANCE_VALUE,
        visibilityFunctionIds: item
          ? (item.visibilities?.map((v: NonNullable<TemplateItem['visibilities']>[number]) => v.functionId) ?? [])
          : [],
        offsetDays: item?.offsetDays ?? 0,
        durationDays: item?.durationDays ?? 1,
        allDay: item?.allDay ?? true,
        publishExternally: item?.publishExternally ?? true,
        description: item?.description ?? '',
      });
    }
  }, [open, item, reset]);

  const createMutation = trpc.seasonCalendar.createTemplateItem.useMutation({
    onSuccess: () => { toast.success('Item aggiunto'); onSaved(); },
    onError: err => toast.error(getTrpcErrorMessage(err)),
  });

  // One key per new item (#248): a retry after a lost answer replays instead of adding it twice. The
  // dialog stays mounted, so each opening is a new action.
  const { submit: submitCreate } = useIdempotentAction(createMutation, { open });

  const updateMutation = trpc.seasonCalendar.updateTemplateItem.useMutation({
    onSuccess: () => { toast.success('Item aggiornato'); onSaved(); },
    onError: err => toast.error(getTrpcErrorMessage(err)),
  });

  const isPending = createMutation.isPending || updateMutation.isPending;

  const onSubmit = (values: FormValues) => {
    const payload = {
      title: values.title.trim(),
      phaseId: values.phaseId === NO_PHASE_VALUE ? null : values.phaseId,
      calendarDaysRelevance: values.calendarDaysRelevance === NO_RELEVANCE_VALUE ? null : (values.calendarDaysRelevance as CalendarDaysRelevance) /* the select offers only CALENDAR_DAYS_RELEVANCE values besides the sentinel */,
      visibilityFunctionIds: values.visibilityFunctionIds,
      offsetDays: Number(values.offsetDays),
      durationDays: Number(values.durationDays),
      allDay: values.allDay,
      publishExternally: values.publishExternally,
      description: values.description.trim() || undefined,
    };
    if (isEdit) {
      updateMutation.mutate({ id: item.id, ...payload });
    } else {
      submitCreate({ templateId, ...payload });
    }
  };

  return (
    <Dialog open={open} onOpenChange={v => { if (!v) onClose(); }}>
      <DialogContent className="max-w-lg max-h-[90vh] p-0 gap-0 flex flex-col"> {/* vh: no Tailwind scale equivalent for viewport-relative height */}
        <DialogHeader className="px-6 py-4 border-b shrink-0">
          <DialogTitle>{isEdit ? 'Modifica item' : 'Nuovo item'}</DialogTitle>
        </DialogHeader>
        <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col flex-1 min-h-0">
          <div className="flex-1 min-h-0 overflow-y-auto px-6 py-4 space-y-4">
          <div className="space-y-1">
            <Label htmlFor="title">Titolo *</Label>
            <Input
              id="title"
              {...register('title', { required: 'Titolo obbligatorio' })}
              placeholder="es. Kickoff collezione"
            />
            {errors.title && <p className="text-xs text-destructive">{errors.title.message}</p>}
          </div>

          <div className="space-y-1">
            <Label>Fase</Label>
            <Controller
              name="phaseId"
              control={control}
              render={({ field }) => (
                <PhaseSelect value={field.value} onValueChange={value => { field.onChange(value); proposeOffset(value); }} phases={phaseOptions} />
              )}
            />
            <p className="text-xs text-muted-foreground">
              Propagata all&apos;evento generato quando il template viene applicato al calendario.
            </p>
          </div>

          <div className="space-y-1">
            <Label>Conteggio giorni scadenza</Label>
            <Controller
              name="calendarDaysRelevance"
              control={control}
              render={({ field }) => (
                <CalendarDaysRelevanceSelect value={field.value} onValueChange={field.onChange} />
              )}
            />
            <p className="text-xs text-muted-foreground">
              Propagato all&apos;evento generato quando il template viene applicato al calendario.
            </p>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="offsetDays">Offset giorni *</Label>
              <Input
                id="offsetDays"
                type="number"
                {...register('offsetDays', { required: true, valueAsNumber: true, onChange: () => setOffsetSetByHand(true) })}
              />
              <p className="text-xs text-muted-foreground">Giorni dall&apos;anchor date (negativo = prima). Una fase con durata lo propone.</p>
            </div>
            <div className="space-y-1">
              <Label htmlFor="durationDays">Durata giorni</Label>
              <Input
                id="durationDays"
                type="number"
                min={1}
                {...register('durationDays', { valueAsNumber: true, min: 1 })}
              />
              <p className="text-xs text-muted-foreground">1 = evento di un giorno singolo, N = N giorni consecutivi</p>
            </div>
          </div>

          {siblingItems.length > 0 && (() => {
            const relItem = siblingItems.find(i => i.id === relItemId);
            const delta = parseInt(relDelta, 10);
            const computed = relItem && !isNaN(delta) ? relItem.offsetDays + delta : null;
            return (
              <div className="rounded-md border px-3 py-2 space-y-2 bg-muted/20">
                <p className="text-xs font-medium text-muted-foreground">Calcola offset da altro item <span className="font-normal">(solo aiuto al calcolo, non crea una dipendenza)</span></p>
                <div className="flex items-center gap-2">
                  <Select value={relItemId} onValueChange={setRelItemId}>
                    <SelectTrigger size="sm" className="flex-1"><SelectValue placeholder="Scegli item…" /></SelectTrigger>
                    <SelectContent>
                      {siblingItems.map(s => (
                        <SelectItem key={s.id} value={s.id}>
                          {s.title} ({s.offsetDays >= 0 ? '+' : ''}{s.offsetDays}gg)
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Input
                    type="number"
                    value={relDelta}
                    onChange={e => setRelDelta(e.target.value)}
                    className="h-8 text-xs w-20"
                    placeholder="±gg"
                    disabled={!relItemId}
                  />
                  {computed !== null && (
                    <>
                      <span className="text-xs text-muted-foreground shrink-0">= {computed >= 0 ? '+' : ''}{computed}gg</span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-8 text-xs shrink-0"
                        onClick={() => { setOffsetSetByHand(true); setValue('offsetDays', computed); }}
                      >
                        Usa
                      </Button>
                    </>
                  )}
                </div>
              </div>
            );
          })()}

          <div className="space-y-2">
            <Label>Visibile a *</Label>
            <Controller
              name="visibilityFunctionIds"
              control={control}
              rules={{ validate: v => (v?.length ?? 0) > 0 || 'Seleziona almeno una funzione' }}
              render={({ field }) => (
                <div className="flex flex-wrap gap-3">
                  {offered.map(fn => {
                    const isChecked = field.value?.includes(fn.id) ?? false;
                    return (
                      <label key={fn.id} className="flex items-center gap-1.5 cursor-pointer">
                        <Checkbox
                          checked={isChecked}
                          onCheckedChange={() =>
                            field.onChange(
                              isChecked
                                ? field.value.filter((s: string) => s !== fn.id)
                                : [...(field.value ?? []), fn.id]
                            )
                          }
                        />
                        <span className={cn('text-sm', !fn.isActive && 'text-muted-foreground')}>{functionLabel(fn)}</span>
                      </label>
                    );
                  })}
                </div>
              )}
            />
            {errors.visibilityFunctionIds && (
              <p className="text-xs text-destructive">{errors.visibilityFunctionIds.message}</p>
            )}
          </div>

          <div className="flex items-center gap-2">
            <Controller
              name="allDay"
              control={control}
              render={({ field }) => (
                <Checkbox
                  id="allDay"
                  checked={field.value}
                  onCheckedChange={field.onChange}
                />
              )}
            />
            <Label htmlFor="allDay">Tutto il giorno</Label>
          </div>

          <div className="flex items-center gap-2">
            <Controller
              name="publishExternally"
              control={control}
              render={({ field }) => (
                <Checkbox
                  id="publishExternally"
                  checked={field.value}
                  onCheckedChange={field.onChange}
                />
              )}
            />
            <Label htmlFor="publishExternally">Pubblica su Google Calendar</Label>
          </div>

          <div className="space-y-1">
            <Label htmlFor="item-description">Descrizione</Label>
            <Textarea
              id="item-description"
              {...register('description')}
              placeholder="Descrizione opzionale"
              rows={2}
            />
          </div>
          </div>

          <DialogFooter className="px-6 py-4 border-t shrink-0">
            <Button type="button" variant="outline" onClick={onClose} disabled={isPending}>
              Annulla
            </Button>
            <Button type="submit" disabled={isPending}>
              {isPending ? 'Salvataggio…' : 'Salva'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
