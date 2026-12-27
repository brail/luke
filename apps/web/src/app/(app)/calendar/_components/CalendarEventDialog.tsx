'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';

import {
  calendarDateOf,
  calendarDaysBetween,
  CalendarEventBaseSchema,
  formatCalendarDate,
  MilestoneCancelInputSchema,
  MilestoneRescheduleInputSchema,
  type CalendarDate,
  type CalendarDaysRelevance,
  markedLabel,
} from '@luke/core';

import { CalendarDaysRelevanceSelect, NO_RELEVANCE_VALUE } from '../../../../components/CalendarDaysRelevanceSelect';
import { ChoiceDialog } from '../../../../components/ChoiceDialog';
import { ConfirmDialog } from '../../../../components/ConfirmDialog';
import { LastModifiedBy } from '../../../../components/LastModifiedBy';
import { PermissionButton } from '../../../../components/PermissionButton';
import { PhaseBadge } from '../../../../components/PhaseBadge';
import { NO_PHASE_VALUE, PhaseSelect } from '../../../../components/PhaseSelect';
import { PlanningGroupSelect } from '../../../../components/PlanningGroupSelect';
import { Badge } from '../../../../components/ui/badge';
import { Button } from '../../../../components/ui/button';
import { Checkbox } from '../../../../components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../../../components/ui/dialog';
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '../../../../components/ui/form';
import { Input } from '../../../../components/ui/input';
import { Textarea } from '../../../../components/ui/textarea';
import { useFormatDate, useFormZone } from '../../../../hooks/useFormatDate';
import { usePermission } from '../../../../hooks/usePermission';
import { pickablePhases } from '../../../../lib/catalogOptions';
import { functionLabel, offeredFunctions } from '../../../../lib/companyFunction';
import { useIdempotentAction } from '../../../../lib/idempotencyKey';
import {
  UNTOUCHED_SIDES,
  applyLinkedEdit,
  rangeFromEvent,
  rangeFromStart,
  resolveSide,
  toggleAllDay,
  type DateRangeState,
  type RangeSide,
} from '../../../../lib/linkedDateRange';
import { trpc } from '../../../../lib/trpc';
import { getTrpcErrorMessage } from '../../../../lib/trpcErrorMessages';
import { cn } from '../../../../lib/utils';
import { DELETE_BLOCK_REASON, eventDays, eventDeleteBlock, expectedDates, isStaleListError } from '../utils';

import { CalendarEventShareSection, hasShareChange, NO_SHARE_CHANGE, type ShareDelta } from './CalendarEventShareSection';
import { type CalendarEventItem } from './types';
import { useHideFromSaverPrompt } from './useHideFromSaverPrompt';

interface ExistingEvent {
  id: string;
  title: string;
  description?: string | null;
  startAt: Date | string;
  endAt?: Date | string | null;
  baselineStartAt?: Date | string | null;
  baselineEndAt?: Date | string | null;
  allDay: boolean;
  cancelledAt?: Date | string | null;
  cancelReason?: string | null;
  phaseId?: string | null;
  calendarDaysRelevance?: string | null;
  publishExternally: boolean;
  visibilities: { functionId: string }[];
  /** Its planning group: the share picker's scope (#256). */
  planningGroupId?: string;
  planningGroupName?: string;
  planningGroupFrozenAt?: Date | string | null;
  dateLocked?: boolean;
}

interface Props {
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
  brandId: string;
  seasonId: string;
  event?: ExistingEvent;
  existingMilestones?: CalendarEventItem[];
  /** The day a new event starts on. */
  defaultDate?: CalendarDate;
  /** The wall time a new timed event starts at; without one the new event is all-day. */
  defaultTime?: string;
  readOnly?: boolean;
  onDeleted?: () => void;
}

interface EventFormData {
  title: string;
  description: string;
  /** `NO_PHASE_VALUE` when no phase is linked — the select needs a non-empty sentinel. */
  phaseId: string;
  /** `NO_RELEVANCE_VALUE` when the deadline is counted in plain calendar days. */
  calendarDaysRelevance: string;
  planningGroupId: string;
  visibilityFunctionIds: string[];
  /** The shares this save adds and removes, sent with the event by the one `Salva` (#256). */
  shareDelta: ShareDelta;
  allDay: boolean;
  publishExternally: boolean;
  startDate: string;
  startTime: string;
  endDate: string;
  endTime: string;
}

/**
 * The form's own shape of a calendar event. It is not the mutation input: dates live here as the
 * `yyyy-mm-dd` + `hh:mm` pairs the inputs hold and are resolved to ISO instants on submit, and the
 * two selects use sentinels rather than null. Only the visibility list comes through from
 * `CalendarEventBaseSchema` untouched; title and description restate it with a user-facing message.
 */
const EventFormBaseSchema = CalendarEventBaseSchema
  .pick({ visibilityFunctionIds: true })
  .extend({
    title: z.string().min(1, 'Il titolo è obbligatorio').max(200, 'Massimo 200 caratteri'),
    description: z.string().max(2000, 'Massimo 2000 caratteri'),
    phaseId: z.string(),
    calendarDaysRelevance: z.string(),
    planningGroupId: z.string(),
    // Built by the share section, never typed: the server checks the ids.
    shareDelta: z.custom<ShareDelta>(),
    allDay: z.boolean(),
    publishExternally: z.boolean(),
    startDate: z.string().min(1, 'La data di inizio è obbligatoria'),
    startTime: z.string(),
    endDate: z.string(),
    endTime: z.string(),
  });

/**
 * The motivated-move form. It carries its own copy of the range: cancelling out of the move must
 * not leave the event's dates altered behind it.
 *
 * The dates are not picked from the endpoint's schema because they are not the same fields: it
 * takes two ISO datetimes, the form four inputs that `handleReschedule` recombines. `reason` is the
 * one rule both sides share, so it comes off the endpoint like the cancel form's does.
 */
const RescheduleFormSchema = MilestoneRescheduleInputSchema.pick({ reason: true }).extend({
  startDate: z.string().min(1, 'La nuova data di inizio è obbligatoria'),
  startTime: z.string(),
  endDate: z.string(),
  endTime: z.string(),
  allDay: z.boolean(),
});
type RescheduleFormData = z.infer<typeof RescheduleFormSchema>;

const CancelFormSchema = MilestoneCancelInputSchema.pick({ reason: true });
type CancelFormData = z.infer<typeof CancelFormSchema>;

/** The reschedule endpoint's field names, mapped back onto the form fields that produce them. */
const ISSUE_PATH_TO_FIELD: Record<string, 'startDate' | 'endDate' | 'reason' | undefined> = {
  startAt: 'startDate',
  endAt: 'endDate',
  reason: 'reason',
};

/** Label for how far the current start has moved from the frozen baseline start, or null if not frozen / unchanged. */
function describeBaselineDrift(event: ExistingEvent, zone: string): string | null {
  if (!event.baselineStartAt) return null;
  // The baseline carries no `allDay` of its own, so it is read as the event's current kind.
  const firstDay = (at: Date | string) => eventDays({ startAt: at, endAt: null, allDay: event.allDay }, zone)[0];
  const diff = calendarDaysBetween(firstDay(event.baselineStartAt), firstDay(event.startAt));
  if (diff === 0) return null;
  return diff > 0 ? `Spostato di ${diff}g rispetto al piano originale` : `Anticipato di ${-diff}g rispetto al piano originale`;
}

/**
 * Dialog for creating or editing a calendar milestone/event.
 *
 * In edit and create mode the dialog shows a single "Dettagli" form.
 * In read-only mode it renders a compact information card with no form fields.
 *
 * @param brandId - Brand of the calendar (used to resolve planning groups in create mode).
 * @param seasonId - Season of the calendar (used to resolve planning groups in create mode).
 * @param event - Existing event to edit; omit for create mode.
 * @param defaultDate - Date pre-filled in the start-date field on create.
 * @param defaultTime - Wall time pre-filled on create; without one the new event is all-day.
 * @param readOnly - When true renders a read-only info card instead of the form.
 * @param onDeleted - Called after the event is successfully deleted.
 */
export function CalendarEventDialog({
  open, onClose, onSaved, brandId, seasonId,
  event, existingMilestones = [], defaultDate, defaultTime, readOnly = false, onDeleted,
}: Props) {
  const isEdit = !!event;
  const defaultAllDay = !defaultTime;
  // Times are typed and read in the zone the dialog opened with (ADR-035 (superseded by ADR-036)); the read-only card
  // formats in the reader zone like the rest of the page.
  const zone = useFormZone();
  const fmt = useFormatDate();
  const isCancelled = !!event?.cancelledAt;
  const { can } = usePermission();

  // A phase event whose planning group is frozen and whose deadline has passed is locked: the backend
  // rejects title/phase/date edits (they'd rewrite what the frozen baseline committed to). Date moves
  // only via the motivated reschedule flow; title/phase have no such escape hatch — only unfreezing
  // the group lifts the lock. Evaluated by the server in the business time zone (`dateLocked`).
  const isDateLocked = !!event?.dateLocked;

  // A phase event whose planning group is frozen can't be hard-deleted — that would destroy the
  // frozen baseline. The backend rejects it (`eventDeleteBlock`, the rule a cancelled event also
  // falls under, which this dialog shows read-only); mirror it so the button doesn't look clickable
  // then fail with a toast. "Annulla evento" is the correct action instead.
  const isDeleteLocked = !!event && eventDeleteBlock(event) === 'frozen';

  // In a frozen group an event keeps its phase (#110): the backend refuses setting, changing or
  // clearing it, since a cleared phase would make a frozen phase event deletable.
  const isPhaseLocked = !!event?.planningGroupFrozenAt;

  // Retired phases too: an event saved on one still shows it (#251).
  const { data: phases = [] } = trpc.phase.list.useQuery({ includeInactive: true }, { staleTime: 5 * 60 * 1000 });
  // Every company function, not only those on the loaded events: an event can be made visible to a
  // function no event uses yet (#196). Inactive ones too, for the event that still has one (#199).
  const { data: allFunctions = [] } = trpc.company.function.list.useQuery({ includeInactive: true });
  const functionsById = useMemo(() => Object.fromEntries(allFunctions.map(f => [f.id, f])), [allFunctions]);
  const functions = useMemo(
    () => offeredFunctions(allFunctions, event?.visibilities.map(v => v.functionId) ?? []),
    [allFunctions, event]
  );
  const { data: planningGroups = [] } = trpc.planningGroup.list.useQuery(
    { brandId, seasonId },
    { enabled: open && !isEdit }
  );

  // The planning group is only asked for on create; in edit mode the event already belongs to one
  // and no selector is rendered, so requiring it would reject a submit with nowhere to show why.
  const schema = useMemo<z.ZodType<EventFormData, EventFormData>>(
    () =>
      isEdit
        ? EventFormBaseSchema
        : EventFormBaseSchema.extend({
            planningGroupId: z.string().min(1, 'Seleziona un gruppo di pianificazione'),
          }),
    [isEdit]
  );

  const form = useForm<EventFormData>({
    resolver: zodResolver(schema),
    defaultValues: {
      title: '', description: '', phaseId: NO_PHASE_VALUE, calendarDaysRelevance: NO_RELEVANCE_VALUE,
      planningGroupId: '', visibilityFunctionIds: [], shareDelta: NO_SHARE_CHANGE, allDay: defaultAllDay,
      publishExternally: true, startDate: '', startTime: '', endDate: '', endTime: '',
    },
  });
  const rescheduleForm = useForm<RescheduleFormData>({
    resolver: zodResolver(RescheduleFormSchema),
    defaultValues: { startDate: '', startTime: '', endDate: '', endTime: '', allDay: false, reason: '' },
  });
  const cancelForm = useForm<CancelFormData>({
    resolver: zodResolver(CancelFormSchema),
    defaultValues: { reason: '' },
  });

  // Which range sides the user has edited directly — interaction state, not form data, and one
  // tracker per range since the move dialog edits its own copy.
  const rangeTouched = useRef({ ...UNTOUCHED_SIDES });
  const rescheduleTouched = useRef({ ...UNTOUCHED_SIDES });

  const allDay = useWatch({ control: form.control, name: 'allDay' });
  const startTime = useWatch({ control: form.control, name: 'startTime' });
  const endTime = useWatch({ control: form.control, name: 'endTime' });
  const visibilityFunctionIds = useWatch({ control: form.control, name: 'visibilityFunctionIds' });
  const planningGroupId = useWatch({ control: form.control, name: 'planningGroupId' });
  const shareDelta = useWatch({ control: form.control, name: 'shareDelta' });
  const rescheduleAllDay = useWatch({ control: rescheduleForm.control, name: 'allDay' });
  const rescheduleStartTime = useWatch({ control: rescheduleForm.control, name: 'startTime' });
  const rescheduleEndTime = useWatch({ control: rescheduleForm.control, name: 'endTime' });

  const [deleteOpen, setDeleteOpen] = useState(false);
  // Closing with unsaved changes asks first (#256).
  const [leaving, setLeaving] = useState(false);
  // A save that would take the event out of the saver's own calendar asks first (#199).
  const hideFromSaver = useHideFromSaverPrompt('Salva comunque');
  const [cancelOpen, setCancelOpen] = useState(false);
  const [rescheduleOpen, setRescheduleOpen] = useState(false);

  // Defaults to the first group until the user picks one — fully derivable from `planningGroups`,
  // no need to sync it into state via an effect once the query resolves.
  const effectivePlanningGroupId = planningGroupId || planningGroups[0]?.id || '';

  // Phases already claimed by another active event in this group — the backend enforces this with a
  // partial unique index (planningGroupId, phaseId) WHERE cancelledAt IS NULL, so offering them here
  // would just fail on submit.
  const availablePhases = useMemo(() => {
    // In edit mode the group can't be changed (no selector rendered), so read it off the event's own
    // record in the already-fetched milestones list rather than adding a planningGroupId prop.
    const filterGroupId = isEdit
      ? existingMilestones.find(m => m.id === event.id)?.planningGroupId
      : effectivePlanningGroupId;
    const usedPhaseIds = new Set(
      existingMilestones
        .filter(m => m.planningGroupId === filterGroupId && !m.cancelledAt && m.phaseId && m.id !== event?.id)
        .map(m => m.phaseId)
    );
    // The event's own phase stays listed, marked, when retired: the picker would otherwise go blank on it.
    return pickablePhases(phases.filter(p => !usedPhaseIds.has(p.id)), event?.phaseId);
  }, [isEdit, existingMilestones, event, effectivePlanningGroupId, phases]);

  // Filled when the event, the opening, the clicked slot or the zone changes: the same event read
  // again must not reset what is being typed.
  const fillForm = useEffectEvent((zone: string) => {
    // An existing event is read in the dialog's zone so that resubmitting it unchanged writes the
    // same instants; a new one starts on the day (and, from the day view, the hour) the user clicked.
    const range = event
      ? rangeFromEvent(event.startAt, event.endAt, event.allDay, zone)
      : rangeFromStart(defaultDate ?? '', defaultTime ?? '09:00');
    rangeTouched.current = { ...UNTOUCHED_SIDES };
    form.reset({
      title: event?.title ?? '',
      description: event?.description ?? '',
      phaseId: event?.phaseId ?? NO_PHASE_VALUE,
      calendarDaysRelevance: event?.calendarDaysRelevance ?? NO_RELEVANCE_VALUE,
      planningGroupId: '',
      visibilityFunctionIds: event ? event.visibilities.map(v => v.functionId) : [],
      shareDelta: NO_SHARE_CHANGE,
      allDay: event?.allDay ?? defaultAllDay,
      publishExternally: event?.publishExternally ?? true,
      ...range,
    });
  });
  useEffect(() => {
    if (zone) fillForm(zone);
  }, [event?.id, open, defaultDate, defaultTime, zone]);

  const toggleVisible = (fnId: string) => {
    const next = visibilityFunctionIds.includes(fnId)
      ? visibilityFunctionIds.filter(k => k !== fnId)
      : [...visibilityFunctionIds, fnId];
    form.setValue('visibilityFunctionIds', next, { shouldValidate: true, shouldDirty: true });
  };

  /** Routes one range edit through the linked/clamp rule, then writes all four fields back. */
  const applyRange = (side: RangeSide, patch: Partial<DateRangeState>) => {
    const v = form.getValues();
    const { next, touched } = applyLinkedEdit(
      { startDate: v.startDate, startTime: v.startTime, endDate: v.endDate, endTime: v.endTime },
      side, patch, v.allDay, rangeTouched.current
    );
    rangeTouched.current = touched;
    // Dirty: a user's edit, which the leave confirmation must see (`reset` fills them clean).
    form.setValue('startDate', next.startDate, { shouldValidate: true, shouldDirty: true });
    form.setValue('startTime', next.startTime, { shouldDirty: true });
    form.setValue('endDate', next.endDate, { shouldDirty: true });
    form.setValue('endTime', next.endTime, { shouldDirty: true });
  };

  const applyRescheduleRange = (side: RangeSide, patch: Partial<DateRangeState>) => {
    const v = rescheduleForm.getValues();
    const { next, touched } = applyLinkedEdit(
      { startDate: v.startDate, startTime: v.startTime, endDate: v.endDate, endTime: v.endTime },
      side, patch, v.allDay, rescheduleTouched.current
    );
    rescheduleTouched.current = touched;
    rescheduleForm.setValue('startDate', next.startDate, { shouldValidate: true });
    rescheduleForm.setValue('startTime', next.startTime);
    rescheduleForm.setValue('endDate', next.endDate);
    rescheduleForm.setValue('endTime', next.endTime);
  };

  // The selector shows the first group until the user picks one; mirror that into form state, so
  // the value that gets validated and submitted is the one displayed as selected.
  useEffect(() => {
    if (!isEdit && !form.getValues('planningGroupId') && planningGroups[0]?.id) {
      form.setValue('planningGroupId', planningGroups[0].id, { shouldValidate: true });
    }
  }, [isEdit, planningGroups, form]);

  /** Seeds the move dialog from the event's current range, so it starts where the event is. */
  const openReschedule = () => {
    const v = form.getValues();
    rescheduleTouched.current = { ...UNTOUCHED_SIDES };
    rescheduleForm.reset({
      startDate: v.startDate, startTime: v.startTime,
      endDate: v.endDate, endTime: v.endTime,
      allDay: v.allDay, reason: '',
    });
    setRescheduleOpen(true);
  };

  const createMutation = trpc.seasonCalendar.createMilestone.useMutation({
    onSuccess: () => { toast.success('Evento creato'); onSaved(); onClose(); },
    onError: (err, variables) => {
      // Confirmed, the same action goes again under its key: a lost answer to it then replays.
      if (hideFromSaver.ask(err, () => resubmitCreate(variables, sent => ({ ...sent, confirmHidesFromCaller: true })))) return;
      toast.error(getTrpcErrorMessage(err));
    },
  });

  // One key per create (#248): a retry after a lost answer replays instead of creating the event
  // twice. The create dialog mounts only while open, so a new opening is a new action.
  const { submit: submitCreate, resubmit: resubmitCreate } = useIdempotentAction(createMutation);

  const utils = trpc.useUtils();
  const updateMutation = trpc.seasonCalendar.updateMilestone.useMutation({
    onSuccess: () => {
      toast.success('Evento aggiornato');
      // The share picker leaves out who sees the event through its functions, which may have
      // changed: stale for the next opening, not refetched by the dialog that is closing.
      void utils.seasonCalendar.listGrantCandidates.invalidate(undefined, { refetchType: 'none' });
      onSaved();
      onClose();
    },
    onError: (err, variables) => {
      if (hideFromSaver.ask(err, () => updateMutation.mutate({ ...variables, confirmHidesFromCaller: true }))) return;
      toast.error(getTrpcErrorMessage(err));
      if (isStaleListError(err)) void utils.seasonCalendar.listMilestones.invalidate();
    },
  });

  const deleteMutation = trpc.seasonCalendar.deleteMilestone.useMutation({
    onSuccess: () => {
      toast.success('Evento eliminato');
      setDeleteOpen(false);
      onClose();
      onDeleted?.();
    },
    onError: err => {
      toast.error(getTrpcErrorMessage(err));
      if (isStaleListError(err)) void utils.seasonCalendar.listMilestones.invalidate();
    },
  });

  const cancelMutation = trpc.seasonCalendar.cancelMilestone.useMutation({
    onSuccess: () => {
      toast.success('Evento annullato');
      setCancelOpen(false);
      cancelForm.reset();
      onSaved();
      onClose();
    },
    onError: err => {
      toast.error(getTrpcErrorMessage(err));
      if (isStaleListError(err)) void utils.seasonCalendar.listMilestones.invalidate();
    },
  });

  const uncancelMutation = trpc.seasonCalendar.uncancelMilestone.useMutation({
    onSuccess: () => {
      toast.success('Evento ripristinato');
      onSaved();
      onClose();
    },
    onError: err => toast.error(getTrpcErrorMessage(err)),
  });

  const rescheduleMutation = trpc.seasonCalendar.rescheduleMilestone.useMutation({
    onSuccess: () => {
      toast.success('Evento spostato');
      setRescheduleOpen(false);
      rescheduleForm.reset();
      onSaved();
      onClose();
    },
    onError: err => {
      toast.error(getTrpcErrorMessage(err));
      if (isStaleListError(err)) void utils.seasonCalendar.listMilestones.invalidate();
    },
  });

  /**
   * The four date/time fields are folded into two instants here, after the resolver has run, so the
   * object that goes on the wire is not the one the form validated. It is checked against the
   * endpoint's own schema before sending: otherwise an instant the fields accept but the endpoint
   * refuses comes back as a toast, which is exactly the divergence the shared schema is for.
   */
  const handleReschedule = (data: RescheduleFormData) => {
    if (!event || !zone) return;
    const startIso = resolveSide(data.startDate, data.startTime, data.allDay, zone, { at: event.startAt, allDay: event.allDay });
    const endIso = data.endDate ? resolveSide(data.endDate, data.endTime, data.allDay, zone, { at: event.endAt, allDay: event.allDay }) : undefined;
    if (startIso === null || endIso === null) {
      rescheduleForm.setError(startIso === null ? 'startDate' : 'endDate', {
        message: 'Data e ora non formano un istante valido',
      });
      return;
    }

    const parsed = MilestoneRescheduleInputSchema.safeParse({
      id: event.id, startAt: startIso, endAt: endIso, allDay: data.allDay, reason: data.reason, expected: expectedDates(event),
    });
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const field = ISSUE_PATH_TO_FIELD[String(issue.path[0])];
        if (field) rescheduleForm.setError(field, { message: issue.message });
      }
      return;
    }
    rescheduleMutation.mutate(parsed.data);
  };

  const isPending = createMutation.isPending || updateMutation.isPending;

  const handleSubmit = (data: EventFormData) => {
    if (!zone) return;
    // A side the user left as it was sends the stored instant back (`resolveSide`).
    const startIso = resolveSide(data.startDate, data.startTime, data.allDay, zone, event && { at: event.startAt, allDay: event.allDay });
    const endIso = data.endDate
      ? resolveSide(data.endDate, data.endTime, data.allDay, zone, event && { at: event.endAt, allDay: event.allDay })
      : undefined;
    if (startIso === null || endIso === null) {
      form.setError(startIso === null ? 'startDate' : 'endDate', {
        message: 'Data e ora non formano un istante valido',
      });
      return;
    }

    const payload = {
      title: data.title.trim(),
      description: data.description.trim() || undefined,
      phaseId: data.phaseId === NO_PHASE_VALUE ? null : data.phaseId,
      calendarDaysRelevance: data.calendarDaysRelevance === NO_RELEVANCE_VALUE ? null : (data.calendarDaysRelevance as CalendarDaysRelevance) /* the select offers only CALENDAR_DAYS_RELEVANCE values besides the sentinel */,
      visibilityFunctionIds: data.visibilityFunctionIds,
      startAt: startIso,
      endAt: endIso,
      allDay: data.allDay,
      publishExternally: data.publishExternally,
    };

    if (isEdit) {
      // Locked fields are disabled in the form so their state never actually diverges from `event`,
      // but omit them from the payload outright — updateMilestone treats a missing key as "don't
      // touch", the correct semantics for a field the user isn't allowed to change here. Date changes
      // only ever go through the motivated `rescheduleMilestone` flow (handleReschedule).
      const { title: _title, phaseId: _phaseId, startAt: _startAt, endAt: _endAt, allDay: _allDay, ...unlockedPayload } = payload;
      const updatePayload = isDateLocked ? unlockedPayload : payload;
      // The form was filled from `event`: its dates are what this save is based on.
      updateMutation.mutate({
        id: event.id, data: updatePayload, expected: expectedDates(event),
        grantUserIds: data.shareDelta.grant, revokeUserIds: data.shareDelta.revoke,
      });
    } else {
      submitCreate({ planningGroupId: data.planningGroupId, ...payload, grantUserIds: data.shareDelta.grant });
    }
  };

  // Not while a save runs: its outcome belongs to this dialog.
  const isDirty = form.formState.isDirty || hasShareChange(shareDelta);
  const leave = () => {
    if (isPending) return;
    if (isDirty) setLeaving(true);
    else onClose();
  };

  // Until the reader zone is known nothing here can be read or typed: the page opens the dialog
  // only from views that already waited for it.
  if (!zone) return null;

  if ((readOnly || isCancelled) && event) {
    const dateStr = formatCalendarDate(eventDays(event, zone)[0], {
      weekday: 'long', day: '2-digit', month: 'long', year: 'numeric',
    });
    const timeStr = !event.allDay ? fmt.time(event.startAt) : null;
    const phase = phases.find(p => p.id === event.phaseId);
    const relevanceLabel = event.calendarDaysRelevance
      ? { COMPANY: 'gg lavorativi (azienda)', VENDOR: 'gg lavorativi (fornitore)', BOTH: 'gg lavorativi (entrambi)' }[event.calendarDaysRelevance]
      : null;
    const baselineDrift = describeBaselineDrift(event, zone);
    return (
      <Dialog open={open} onOpenChange={v => { if (!v) onClose(); }}>
        <DialogContent className="sm:max-w-[480px]"> {/* px: dialog width tuned to this form's content; no exact Tailwind max-w scale match */}
          <DialogHeader>
            <DialogTitle className="leading-snug">{event.title}</DialogTitle>
            <LastModifiedBy targetType="CalendarEvent" targetId={event.id} />
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="flex flex-wrap gap-1.5">
              {phase && <PhaseBadge label={markedLabel('phase', phase)} color={phase.color} />}
              {relevanceLabel && <Badge variant="outline" className="text-muted-foreground">{relevanceLabel}</Badge>}
              {event.cancelledAt && <Badge variant="destructive">Annullato</Badge>}
              {event.planningGroupName && (
                <Badge variant="outline" className="text-muted-foreground">Gruppo: {event.planningGroupName}</Badge>
              )}
            </div>
            {event.cancelledAt && event.cancelReason && (
              <div>
                <p className="text-sm font-medium text-muted-foreground mb-1">Motivo annullamento</p>
                <p className="text-sm whitespace-pre-wrap">{event.cancelReason}</p>
              </div>
            )}
            <div>
              <p className="text-sm font-medium text-muted-foreground mb-1">Data</p>
              <p className="text-sm capitalize">{dateStr}{timeStr ? ` · ${timeStr}` : ''}</p>
              {event.endAt && (
                <p className="text-xs text-muted-foreground mt-0.5">
                  → {event.allDay ? formatCalendarDate(calendarDateOf(new Date(event.endAt)), {}) : fmt.date(event.endAt)}
                  {!event.allDay && ` · ${fmt.time(event.endAt)}`}
                </p>
              )}
              {baselineDrift && (
                <Badge variant="outline" className="mt-1.5 text-xs text-amber-700 border-amber-300 bg-amber-50">
                  {baselineDrift}
                </Badge>
              )}
            </div>
            {event.description && (
              <div>
                <p className="text-sm font-medium text-muted-foreground mb-1">Descrizione</p>
                <p className="text-sm whitespace-pre-wrap">{event.description}</p>
              </div>
            )}
            <div>
              <p className="text-sm font-medium text-muted-foreground mb-1">Visibile a</p>
              <div className="flex flex-wrap gap-1">
                {event.visibilities.map(v => {
                  const fn = functionsById[v.functionId];
                  return (
                    <Badge key={v.functionId} variant="outline" className="text-xs">
                      {fn ? functionLabel(fn) : v.functionId}
                    </Badge>
                  );
                })}
              </div>
            </div>
          </div>
          <DialogFooter>
            {event.cancelledAt && (
              <PermissionButton
                hasPermission={can('season_calendar:uncancel')}
                tooltip="Solo un admin può ripristinare un evento annullato"
                variant="outline" className="mr-auto"
                onClick={() => uncancelMutation.mutate({ id: event.id })}
                disabled={uncancelMutation.isPending}
              >
                {uncancelMutation.isPending ? 'Ripristino…' : 'Ripristina'}
              </PermissionButton>
            )}
            <Button variant="outline" onClick={onClose}>Chiudi</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  const editFormBaselineDrift = event ? describeBaselineDrift(event, zone) : null;

  return (
    <>
      <Dialog open={open} onOpenChange={v => { if (!v) leave(); }}>
        <DialogContent className="sm:max-w-[680px] max-h-[90vh] p-0 gap-0 flex flex-col"> {/* px/vh: dialog width tuned to content, vh cap has no Tailwind scale equivalent */}
          <DialogHeader className="px-6 py-4 border-b shrink-0">
            <DialogTitle className="flex items-center gap-2">
              {isEdit ? 'Modifica evento' : 'Nuovo evento'}
              {isEdit && event?.planningGroupName && (
                <Badge variant="outline" className="text-muted-foreground font-normal">Gruppo: {event.planningGroupName}</Badge>
              )}
            </DialogTitle>
            {isEdit && event?.id && (
              <LastModifiedBy targetType="CalendarEvent" targetId={event.id} />
            )}
          </DialogHeader>

          <Form {...form}>
          {/* flex, not the usual grid: this DialogContent overrides its own layout with
              `p-0 gap-0 flex flex-col`, and the form has to stay transparent to it. */}
          <form onSubmit={form.handleSubmit(handleSubmit)} className="flex min-h-0 flex-1 flex-col">
          <div className="flex-1 min-h-0 overflow-y-auto px-6 py-4 space-y-4">
            <FormField
              control={form.control}
              name="title"
              render={({ field }) => (
                <FormItem className="space-y-1.5">
                  <FormLabel>Titolo *</FormLabel>
                  <FormControl>
                    <Input placeholder="Nome dell'evento" disabled={isDateLocked || isPending} {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="phaseId"
              render={({ field }) => (
                <FormItem className="space-y-1.5">
                  <FormLabel>Fase</FormLabel>
                  <FormControl>
                    <PhaseSelect value={field.value} onValueChange={field.onChange} phases={availablePhases} disabled={isPhaseLocked} />
                  </FormControl>
                  <FormDescription className="text-xs">
                    {event?.planningGroupFrozenAt ? 'Gruppo congelato: la fase non si può cambiare. ' : null}
                    Collega l&apos;evento a una fase di produzione — necessario perché il motore di criticità delle righe collezione lo consideri come scadenza.
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="calendarDaysRelevance"
              render={({ field }) => (
                <FormItem className="space-y-1.5">
                  <FormLabel>Conteggio giorni scadenza</FormLabel>
                  <FormControl>
                    <CalendarDaysRelevanceSelect value={field.value} onValueChange={field.onChange} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            {!isEdit && (
              <FormField
                control={form.control}
                name="planningGroupId"
                render={({ field }) => (
                  <FormItem className="space-y-1.5">
                    <FormLabel>Gruppo di pianificazione *</FormLabel>
                    <FormControl>
                      <PlanningGroupSelect
                        value={field.value || effectivePlanningGroupId}
                        onValueChange={field.onChange}
                        groups={planningGroups}
                        placeholder="Seleziona gruppo…"
                      />
                    </FormControl>
                    <FormDescription className="text-xs">
                      Determina a quali righe di collezione si applica questo evento.
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
            )}

            <FormField
              control={form.control}
              name="visibilityFunctionIds"
              render={() => (
                <FormItem className="space-y-1.5">
                  <FormLabel>Visibile a *</FormLabel>
                  <div className="flex flex-wrap gap-3">
                    {functions.map(fn => (
                      <label key={fn.id} className="flex items-center gap-1.5 cursor-pointer">
                        <Checkbox checked={visibilityFunctionIds.includes(fn.id)} onCheckedChange={() => toggleVisible(fn.id)} />
                        <span className={cn('text-sm', !fn.isActive && 'text-muted-foreground')}>{functionLabel(fn)}</span>
                      </label>
                    ))}
                  </div>
                  <FormMessage />
                </FormItem>
              )}
            />

            <CalendarEventShareSection
              planningGroupId={isEdit ? event.planningGroupId : effectivePlanningGroupId}
              visibilityFunctionIds={visibilityFunctionIds}
              eventId={event?.id}
              delta={shareDelta}
              onChange={delta => form.setValue('shareDelta', delta)}
              disabled={readOnly || isPending}
            />

            <FormField
              control={form.control}
              name="allDay"
              render={({ field }) => (
                <FormItem className="flex flex-row items-center gap-2 space-y-0">
                  <FormControl>
                    {/* The end date crosses the exclusive/inclusive change (`toggleAllDay`). */}
                    <Checkbox checked={field.value} disabled={isDateLocked}
                      onCheckedChange={v => { form.setValue('endDate', toggleAllDay(form.getValues(), !!v).endDate); field.onChange(!!v); }} />
                  </FormControl>
                  <FormLabel className="cursor-pointer font-normal">Tutto il giorno</FormLabel>
                </FormItem>
              )}
            />

            <div className="grid grid-cols-2 gap-3">
              <FormField
                control={form.control}
                name="startDate"
                render={({ field }) => (
                  <FormItem className="space-y-1.5">
                    <FormLabel>Inizio *</FormLabel>
                    <FormControl>
                      <Input type="date" value={field.value} disabled={isDateLocked}
                        onChange={e => applyRange('start', { startDate: e.target.value })}
                        className="[&::-webkit-datetime-edit-fields-wrapper]:text-muted-foreground" />
                    </FormControl>
                    {!allDay && (
                      <Input type="time" value={startTime} disabled={isDateLocked}
                        onChange={e => applyRange('start', { startTime: e.target.value })}
                        className="[&::-webkit-datetime-edit-fields-wrapper]:text-muted-foreground" />
                    )}
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="endDate"
                render={({ field }) => (
                  <FormItem className="space-y-1.5">
                    <FormLabel>Fine</FormLabel>
                    <FormControl>
                      <Input type="date" value={field.value} disabled={isDateLocked}
                        onChange={e => applyRange('end', { endDate: e.target.value })}
                        className="[&::-webkit-datetime-edit-fields-wrapper]:text-muted-foreground" />
                    </FormControl>
                    {!allDay && (
                      <Input type="time" value={endTime} disabled={isDateLocked}
                        onChange={e => applyRange('end', { endTime: e.target.value })}
                        className="[&::-webkit-datetime-edit-fields-wrapper]:text-muted-foreground" />
                    )}
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
            {!allDay && <p className="text-xs text-muted-foreground">Orari in {zone}</p>}

            {isDateLocked && (
              <p className="text-xs text-amber-700">
                Evento di fase congelato e già passato: titolo e fase sono di sola lettura; la data si può cambiare solo con uno spostamento motivato («Sposta con motivazione»).
              </p>
            )}

            {editFormBaselineDrift && (
              <Badge variant="outline" className="text-xs text-amber-700 border-amber-300 bg-amber-50">
                {editFormBaselineDrift}
              </Badge>
            )}

            <FormField
              control={form.control}
              name="publishExternally"
              render={({ field }) => (
                <FormItem className="flex flex-row items-center gap-2 space-y-0">
                  <FormControl>
                    <Checkbox checked={field.value} onCheckedChange={v => field.onChange(!!v)} />
                  </FormControl>
                  <FormLabel className="cursor-pointer font-normal">Pubblica su Google Calendar</FormLabel>
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="description"
              render={({ field }) => (
                <FormItem className="space-y-1.5">
                  <FormLabel>Descrizione</FormLabel>
                  <FormControl>
                    <Textarea placeholder="Note opzionali…" className="resize-none text-sm" rows={3} {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          </div>

          <DialogFooter className="flex-wrap gap-y-2 px-6 py-4 border-t shrink-0">
            {isEdit && (
              <div className="mr-auto flex gap-2">
                {isDateLocked && !event.cancelledAt && (
                  <Button type="button" variant="outline" onClick={openReschedule} disabled={isPending}>
                    Sposta con motivazione
                  </Button>
                )}
                {!event.cancelledAt && (
                  // Amber classes match the baseline-drift badge convention already used in this file.
                  <Button type="button" variant="outline" onClick={() => { cancelForm.reset(); setCancelOpen(true); }} disabled={isPending}
                    className="text-amber-700 border-amber-300 hover:bg-amber-50 hover:text-amber-800">
                    Annulla evento
                  </Button>
                )}
                {onDeleted && (
                  <PermissionButton
                    hasPermission={!isDeleteLocked}
                    tooltip={DELETE_BLOCK_REASON.frozen}
                    type="button" variant="destructive" onClick={() => setDeleteOpen(true)} disabled={isPending}>
                    Elimina
                  </PermissionButton>
                )}
              </div>
            )}
            <Button type="button" variant="outline" onClick={leave} disabled={isPending}>Chiudi</Button>
            <Button type="submit" disabled={isPending}>
              {isPending ? 'Salvataggio…' : isEdit ? 'Salva' : 'Crea'}
            </Button>
          </DialogFooter>
          </form>
          </Form>
        </DialogContent>
      </Dialog>

      {hideFromSaver.prompt}

      <ChoiceDialog
        open={leaving}
        onOpenChange={next => { if (!next) setLeaving(false); }}
        title="Modifiche non salvate"
        description="L'evento ha modifiche non salvate. Vuoi salvarle prima di chiudere?"
        cancelText="Resta"
        secondaryText="Scarta"
        onSecondary={() => { setLeaving(false); onClose(); }}
        primaryText="Salva"
        onPrimary={() => { setLeaving(false); void form.handleSubmit(handleSubmit)(); }}
      />

      {isEdit && (
        <ConfirmDialog
          open={deleteOpen}
          onOpenChange={v => { if (!v) setDeleteOpen(false); }}
          title="Elimina evento"
          description={`Sei sicuro di voler eliminare "${event.title}"? Questa operazione è irreversibile.`}
          confirmText="Elimina"
          cancelText="Annulla"
          actionType="delete"
          onConfirm={() => deleteMutation.mutate({ id: event.id })}
          isLoading={deleteMutation.isPending}
        />
      )}

      {isEdit && (
        <Dialog
          open={cancelOpen}
          onOpenChange={v => { if (!v && !cancelMutation.isPending) setCancelOpen(false); }}
        >
          <DialogContent className="sm:max-w-[440px]"> {/* px: dialog width tuned to this form's content; no exact Tailwind max-w scale match */}
            <DialogHeader>
              <DialogTitle>Annulla evento</DialogTitle>
            </DialogHeader>
            <Form {...cancelForm}>
              <form
                onSubmit={cancelForm.handleSubmit(data =>
                  cancelMutation.mutate({ id: event.id, reason: data.reason })
                )}
                className="grid gap-4"
              >
                <div className="space-y-3 py-2">
                  <p className="text-sm text-muted-foreground">
                    L&apos;evento resta nello storico ma viene escluso dal motore di criticità. La motivazione è obbligatoria.
                  </p>
                  <FormField
                    control={cancelForm.control}
                    name="reason"
                    render={({ field }) => (
                      <FormItem className="space-y-1.5">
                        <FormLabel>Motivazione *</FormLabel>
                        <FormControl>
                          <Textarea
                            placeholder="Perché questo evento viene annullato…"
                            className="resize-none text-sm"
                            rows={3}
                            disabled={cancelMutation.isPending}
                            {...field}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </div>
                <DialogFooter>
                  <Button type="button" variant="outline" onClick={() => setCancelOpen(false)} disabled={cancelMutation.isPending}>
                    Indietro
                  </Button>
                  <Button type="submit" variant="destructive" disabled={cancelMutation.isPending}>
                    {cancelMutation.isPending ? 'Annullamento…' : 'Conferma annullamento'}
                  </Button>
                </DialogFooter>
              </form>
            </Form>
          </DialogContent>
        </Dialog>
      )}

      {isEdit && (
        <Dialog
          open={rescheduleOpen}
          onOpenChange={v => { if (!v && !rescheduleMutation.isPending) setRescheduleOpen(false); }}
        >
          <DialogContent className="sm:max-w-[440px]"> {/* px: dialog width tuned to this form's content; no exact Tailwind max-w scale match */}
            <DialogHeader>
              <DialogTitle>Sposta evento (motivato)</DialogTitle>
            </DialogHeader>
            <Form {...rescheduleForm}>
              <form onSubmit={rescheduleForm.handleSubmit(handleReschedule)} className="grid gap-4">
                <div className="space-y-3 py-2">
                  <p className="text-sm text-muted-foreground">
                    La baseline congelata resta invariata — la varianza continua a misurare il piano originale;
                    si aggiorna solo la scadenza operativa. La motivazione è obbligatoria.
                  </p>
                  <FormField
                    control={rescheduleForm.control}
                    name="allDay"
                    render={({ field }) => (
                      <FormItem className="flex flex-row items-center gap-2 space-y-0">
                        <FormControl>
                          <Checkbox checked={field.value}
                            onCheckedChange={v => { rescheduleForm.setValue('endDate', toggleAllDay(rescheduleForm.getValues(), !!v).endDate); field.onChange(!!v); }} />
                        </FormControl>
                        <FormLabel className="cursor-pointer font-normal">Tutto il giorno</FormLabel>
                      </FormItem>
                    )}
                  />
                  <div className="grid grid-cols-2 gap-3">
                    <FormField
                      control={rescheduleForm.control}
                      name="startDate"
                      render={({ field }) => (
                        <FormItem className="space-y-1.5">
                          <FormLabel>Nuovo inizio *</FormLabel>
                          <FormControl>
                            <Input type="date" value={field.value}
                              onChange={e => applyRescheduleRange('start', { startDate: e.target.value })} />
                          </FormControl>
                          {!rescheduleAllDay && (
                            <Input type="time" value={rescheduleStartTime}
                              onChange={e => applyRescheduleRange('start', { startTime: e.target.value })} />
                          )}
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={rescheduleForm.control}
                      name="endDate"
                      render={({ field }) => (
                        <FormItem className="space-y-1.5">
                          <FormLabel>Nuova fine</FormLabel>
                          <FormControl>
                            <Input type="date" value={field.value}
                              onChange={e => applyRescheduleRange('end', { endDate: e.target.value })} />
                          </FormControl>
                          {!rescheduleAllDay && (
                            <Input type="time" value={rescheduleEndTime}
                              onChange={e => applyRescheduleRange('end', { endTime: e.target.value })} />
                          )}
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>
                  {!rescheduleAllDay && <p className="text-xs text-muted-foreground">Orari in {zone}</p>}
                  <FormField
                    control={rescheduleForm.control}
                    name="reason"
                    render={({ field }) => (
                      <FormItem className="space-y-1.5">
                        <FormLabel>Motivazione *</FormLabel>
                        <FormControl>
                          <Textarea
                            placeholder="Perché la scadenza viene spostata…"
                            className="resize-none text-sm"
                            rows={3}
                            disabled={rescheduleMutation.isPending}
                            {...field}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </div>
                <DialogFooter>
                  <Button type="button" variant="outline" onClick={() => setRescheduleOpen(false)} disabled={rescheduleMutation.isPending}>
                    Indietro
                  </Button>
                  <Button type="submit" disabled={rescheduleMutation.isPending}>
                    {rescheduleMutation.isPending ? 'Spostamento…' : 'Conferma spostamento'}
                  </Button>
                </DialogFooter>
              </form>
            </Form>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
