'use client';

import { Calendar, CalendarClock, CalendarPlus, RefreshCw, Copy, Plus, List, GanttChart, CalendarRange, CalendarDays, Maximize2, Minimize2, ChevronDown, Check, MoreHorizontal, Snowflake } from 'lucide-react';
import { useState, useMemo, useCallback } from 'react';
import { toast } from 'sonner';

import { markedLabel, type CalendarDate } from '@luke/core';

import { ConfirmDialog } from '../../../components/ConfirmDialog';
import { FullscreenOverlay } from '../../../components/FullscreenOverlay';
import { PermissionButton } from '../../../components/PermissionButton';
import { PermissionMenuItem } from '../../../components/PermissionMenuItem';
import { Badge } from '../../../components/ui/badge';
import { Button } from '../../../components/ui/button';
import { Card, CardContent } from '../../../components/ui/card';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../../../components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '../../../components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../../components/ui/tooltip';
import { useAppContext } from '../../../contexts/AppContextProvider';
import { useFormatDate } from '../../../hooks/useFormatDate';
import { usePermission } from '../../../hooks/usePermission';
import { trpc } from '../../../lib/trpc';
import { getTrpcErrorMessage } from '../../../lib/trpcErrorMessages';
import { cn } from '../../../lib/utils';

import { ApplyTemplateDialog } from './_components/ApplyTemplateDialog';
import { CalendarEventDayView } from './_components/CalendarEventDayView';
import { CalendarEventDialog } from './_components/CalendarEventDialog';
import { CalendarEventGantt } from './_components/CalendarEventGantt';
import { CalendarEventMonthView } from './_components/CalendarEventMonthView';
import { CalendarEventNoteDialog } from './_components/CalendarEventNoteDialog';
import { CalendarEventTimeline } from './_components/CalendarEventTimeline';
import { CalendarEventWeekView } from './_components/CalendarEventWeekView';
import { CalendarLinkOpener } from './_components/CalendarLinkOpener';
import { CloneBrandSeasonDialog } from './_components/CloneBrandSeasonDialog';
import { ExportButton } from './_components/ExportButton';
import { FreezePlanningGroupWizard } from './_components/FreezePlanningGroupWizard';
import { GoogleCalendarSubscribeDialog } from './_components/GoogleCalendarSubscribeDialog';
import { ManagePlanningGroupsDialog } from './_components/ManagePlanningGroupsDialog';
import { NoCalendarNotice } from './_components/NoCalendarNotice';
import { PlanningWizard } from './_components/PlanningWizard/PlanningWizard';
import { SelectPlanningGroupDialog } from './_components/SelectPlanningGroupDialog';
import { useHolidays } from './_components/useHolidays';
import { useCalendarViewNavigation } from './useCalendarViewNavigation';
import { assignBrandColors, expectedDates, isStaleListError, keepOffered, matchesFunctionFilter, resolveBrandColor } from './utils';

import type { CalendarEventItem } from './_components/types';

export default function CalendarPage() {
  const { brand, season, isLoading: contextLoading } = useAppContext();
  const { can } = usePermission();
  const { view, viewDate, setView, setViewDate, setViewAndDate, linkTarget, clearLinkTarget } = useCalendarViewNavigation();
  // The calendar views read in the reader zone and wait for it; without a `?date=` they show today there.
  const fmt = useFormatDate();
  const { zone } = fmt;
  const viewDay = viewDate ?? fmt.today;

  const [selectedBrandIds, setSelectedBrandIds] = useState<string[]>([]);
  const [hiddenFunctionIds, setHiddenFunctionIds] = useState<string[]>([]);
  const [activeEventId, setActiveEventId] = useState<string | null>(null);
  const [noteEventId, setNoteEventId] = useState<string | null>(null);
  /** The new event being created: its first day and, from the day view, its start time; `null` when none is. */
  const [createAt, setCreateAt] = useState<{ date?: CalendarDate; time?: string } | null>(null);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [cloneOpen, setCloneOpen] = useState(false);
  const [manageGroupsOpen, setManageGroupsOpen] = useState(false);
  const [subscribeOpen, setSubscribeOpen] = useState(false);
  /** Set by ApplyTemplateDialog's onApplied — drives the automatic post-apply wizard. */
  const [postApplyWizard, setPostApplyWizard] = useState<{ planningGroupId: string; events: CalendarEventItem[] } | null>(null);
  // Which planning-group picker is open — freeze and unfreeze share the same picker dialog,
  // they only differ in title/filter/target once a group is chosen.
  const [pickerAction, setPickerAction] = useState<'freeze' | 'unfreeze' | 'amend' | null>(null);
  // Which group the picker resolved to, and what to do with it — freeze steps through a wizard,
  // unfreeze just confirms, but there's only ever one active target regardless of which.
  const [activeGroupAction, setActiveGroupAction] = useState<{ type: 'freeze' | 'unfreeze' | 'amend'; groupId: string } | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const contextBrandId = brand?.id ?? null;
  const enabled = !!contextBrandId && !!season?.id;

  // The context brand joins the selection when it changes, once: the user may then remove it. Adjusted
  // while rendering, so the events' query never runs for the selection without it.
  const [seededBrandId, setSeededBrandId] = useState<string | null>(null);
  if (contextBrandId !== seededBrandId) {
    setSeededBrandId(contextBrandId);
    if (contextBrandId && !selectedBrandIds.includes(contextBrandId)) setSelectedBrandIds([...selectedBrandIds, contextBrandId]);
  }

  // Every brand the filter may offer this season, retired ones with a calendar in it included (#252).
  const { data: offeredBrands } = trpc.seasonCalendar.filterBrands.useQuery({ seasonId: season?.id ?? '' }, { enabled });
  const chosenBrandIds = useMemo(() => keepOffered(selectedBrandIds, offeredBrands), [selectedBrandIds, offeredBrands]);
  const { data: functionsData } = trpc.company.function.list.useQuery({ includeInactive: true }, { enabled });

  // Unrestricted name lookup — an event's `visibilities` can name a function the current user
  // doesn't belong to (e.g. shared with Sourcing+Prodotto, user is only in Prodotto), and that
  // still needs a readable label, not a raw id. Inactive functions included: an event can still
  // carry one, and needs its name and a chip (#199).
  const functionsById = useMemo(
    () => Object.fromEntries((functionsData ?? []).map(f => [f.id, f.name])),
    [functionsData]
  );

  const { data: calendar, isLoading: calendarLoading } = trpc.seasonCalendar.get.useQuery(
    { brandId: contextBrandId ?? '', seasonId: season?.id ?? '' },
    { enabled }
  );

  const { data: rawMilestones, isLoading: milestonesLoading, isFetching: milestonesFetching, refetch } = trpc.seasonCalendar.listMilestones.useQuery(
    { seasonId: season?.id ?? '', brandIds: chosenBrandIds },
    // On again for this query (off app-wide in `lib/trpc.tsx`): each event's `dateLocked` is a
    // server snapshot, and a deadline reached while the tab was in the background must lock the drag.
    { enabled: enabled && chosenBrandIds.length > 0, refetchOnWindowFocus: true }
  );
  // TS2589: RouterOutputs type is excessively deep — as unknown breaks instantiation before re-narrowing
  const milestones = rawMilestones as unknown as CalendarEventItem[] | undefined;

  // Filter chips are scoped to functions actually present on the (already access-controlled)
  // events, not every function in the company — a chip for a function with zero visible events
  // here would just be dead UI. `listMilestones` already restricts the underlying data
  // (`eventVisibilityWhere`); this only shapes which chips are worth showing.
  const availableFunctions = useMemo(() => {
    const presentIds = new Set((milestones ?? []).flatMap(m => m.visibilities.map(v => v.functionId)));
    return (functionsData ?? [])
      .filter(f => presentIds.has(f.id))
      .map(f => ({ id: f.id, name: f.name }));
  }, [functionsData, milestones]);

  // The chips remember what the user hid, not what is shown: a function that appears later, say on
  // an event just shared with it, starts shown, so that event does not vanish right after saving.
  const selectedFunctionIds = useMemo(
    () => availableFunctions.filter(f => !hiddenFunctionIds.includes(f.id)).map(f => f.id),
    [availableFunctions, hiddenFunctionIds]
  );

  const { data: syncStatus } = trpc.seasonCalendar.getSyncStatus.useQuery(
    { calendarId: calendar?.id ?? '' },
    { enabled: !!calendar?.id }
  );

  const utils = trpc.useUtils();
  /** Refetches milestones and invalidates the criticality caches — an event's phase/date change
   * affects the alert engine, so the collection layout badges must update without a page reload. */
  const refetchAfterEventChange = () => {
    void refetch();
    utils.phaseAlert.invalidate();
  };
  /** Unfreeze flips PlanningGroup.frozenAt, which drives seasonState/showFreezeInBar and the
   * freeze/unfreeze picker's filter — without this they'd stay on stale data until reload. (Freeze
   * invalidates the same query itself, in FreezePlanningGroupWizard, since it's shared by two
   * callers here.) */
  const refetchAfterFreezeChange = () => {
    refetchAfterEventChange();
    void utils.planningGroup.list.invalidate();
  };

  const triggerSyncMutation = trpc.seasonCalendar.triggerSync.useMutation({
    onSuccess: data => {
      if (data.status === 'queued') {
        toast.info('Sincronizzazione già in corso: le modifiche saranno pubblicate a breve');
      } else if (data.errors > 0) {
        toast.error(`Sincronizzazione completata con errori: ${data.synced} ok, ${data.errors} falliti`);
      } else {
        toast.success(`Sincronizzazione completata: ${data.synced} evento/i sincronizzati`);
      }
      if (data.status === 'done' && data.held > 0) {
        toast.warning(`${data.held} eliminazioni in attesa di conferma di un amministratore`);
      }
      refetchAfterEventChange();
    },
    // A restore or maintenance refuses the sync with its own reason (`CONFLICT`).
    onError: err => toast.error(getTrpcErrorMessage(err, { CONFLICT: true })),
  });

  // Invalidated here too, not only through SSE: the stream may be disconnected.
  const createCalendarMutation = trpc.seasonCalendar.create.useMutation({
    onSuccess: (created, input) => {
      toast.success('Calendario creato');
      utils.seasonCalendar.get.setData(input, created);
      void utils.planningGroup.list.invalidate(input);
    },
    onError: err => toast.error(getTrpcErrorMessage(err)),
  });

  const updateEventMutation = trpc.seasonCalendar.updateMilestone.useMutation({
    onSuccess: () => refetchAfterEventChange(),
    onError: err => {
      toast.error(getTrpcErrorMessage(err));
      // A drag the list was out of date for: refresh, so it shows what the server holds.
      if (isStaleListError(err)) refetchAfterEventChange();
    },
  });

  const handleEventUpdate = (id: string, data: { startAt?: string; endAt?: string | null }) => {
    // The move was computed from this list: it names the dates it saw.
    const seen = milestones?.find(m => m.id === id);
    if (!seen) return;
    updateEventMutation.mutate({ id, data: { ...data, endAt: data.endAt ?? undefined }, expected: expectedDates(seen) });
  };

  const deleteEventsMutation = trpc.seasonCalendar.deleteMilestones.useMutation({
    onSuccess: () => refetchAfterEventChange(),
    onError: err => {
      toast.error(getTrpcErrorMessage(err));
      // Refused because the list is stale (an event cancelled, frozen or hidden meanwhile): show the current one.
      if (isStaleListError(err)) refetchAfterEventChange();
    },
  });

  const unfreezeMutation = trpc.seasonCalendar.unfreezePlanningGroup.useMutation({
    onSuccess: () => { toast.success('Pianificazione scongelata'); setActiveGroupAction(null); refetchAfterFreezeChange(); },
    onError: err => toast.error(getTrpcErrorMessage(err, { CONFLICT: 'Il gruppo non è congelato' })),
  });

  const amendMutation = trpc.seasonCalendar.amendPlanningGroupFreeze.useMutation({
    onSuccess: data => {
      toast.success(data.amendedCount > 0 ? `Baseline assegnata a ${data.amendedCount} fase/i aggiunta/e dopo il congelamento` : 'Nessuna fase da aggiornare — tutti gli eventi hanno già una baseline');
      setActiveGroupAction(null);
      refetchAfterFreezeChange();
    },
    onError: err => toast.error(getTrpcErrorMessage(err, { CONFLICT: 'Il gruppo non è congelato' })),
  });

  const canUpdate = can('season_calendar:update');
  const canFreeze = can('season_calendar:freeze');

  // ─── Planning vs maintenance state ───────────────────────────────────────
  // Derived from PlanningGroup.frozenAt (no new endpoint — planningGroup.list already returns it
  // for the group-management dialog). "Planning" means at least one group has events not yet
  // frozen; "maintenance" means every group with events is frozen.
  const { data: planningGroups } = trpc.planningGroup.list.useQuery(
    { brandId: contextBrandId ?? '', seasonId: season?.id ?? '' },
    { enabled }
  );
  const groupsWithEvents = (planningGroups ?? []).filter(g => g._count.events > 0);
  const unfrozenGroupsWithEvents = groupsWithEvents.filter(g => !g.frozenAt);
  const seasonState: 'not-started' | 'planning' | 'maintenance' =
    groupsWithEvents.length === 0 ? 'not-started'
      : unfrozenGroupsWithEvents.length > 0 ? 'planning'
        : 'maintenance';
  const mostRecentFreeze = groupsWithEvents
    .map(g => g.frozenAt)
    .filter((d): d is string => !!d)
    .sort((a, b) => new Date(b).getTime() - new Date(a).getTime())[0] ?? null;
  const showFreezeInBar = seasonState === 'planning';

  const handleDayClickTimed = useCallback((date: CalendarDate, time: string) => setCreateAt({ date, time }), []);
  const onDayClickTimedProp = canUpdate ? handleDayClickTimed : undefined;

  const handleCellClick = useCallback((date: CalendarDate) => setCreateAt({ date }), []);
  const onCellClickProp = canUpdate ? handleCellClick : undefined;
  const handleDayNumberClick = useCallback((date: CalendarDate) => setViewAndDate('day', date), [setViewAndDate]);
  const handleWeekNumberClick = useCallback((monday: CalendarDate) => setViewAndDate('week', monday), [setViewAndDate]);

  const filteredMilestones = useMemo(() => {
    if (!milestones) return [];
    // Every chip hidden shows only the events everyone sees, not every event.
    return milestones.filter(m => matchesFunctionFilter(m, selectedFunctionIds));
  }, [milestones, selectedFunctionIds]);

  /** Group badges only earn their visual cost when the current view actually mixes >1 planning
   * group — the common case (a single group) would otherwise show a redundant label on every chip. */
  const showGroupBadge = useMemo(
    () => new Set(filteredMilestones.map(m => m.planningGroupId)).size > 1,
    [filteredMilestones]
  );

  const { holidays: holidayDates, failed: holidaysFailed } = useHolidays();

  // From every event, not only those the function chips show: a notification link may open a hidden one.
  const activeEvent = useMemo(
    () => milestones?.find(m => m.id === activeEventId) ?? null,
    [milestones, activeEventId]
  );

  const noteEvent = useMemo(
    () => filteredMilestones.find(m => m.id === noteEventId) ?? null,
    [filteredMilestones, noteEventId]
  );

  const canEditActiveEvent = canUpdate && (!activeEvent?.brandId || activeEvent.brandId === contextBrandId);

  const allBrands = useMemo(() => offeredBrands ?? [], [offeredBrands]);
  const multiBrandAvailable = allBrands.length > 1;
  const brandColorMap = useMemo(() => assignBrandColors(allBrands), [allBrands]);

  const selectBrand = useCallback((brandId: string) => {
    setSelectedBrandIds(prev => (prev.includes(brandId) ? prev : [...prev, brandId]));
  }, []);

  const toggleBrand = (brandId: string) => {
    setSelectedBrandIds(prev => prev.includes(brandId) ? prev.filter(id => id !== brandId) : [...prev, brandId]);
  };

  if (!enabled && !contextLoading) {
    return (
      <Card>
        <CardContent>
          <div className="flex flex-col items-center gap-2 py-12 text-muted-foreground">
            <Calendar size={32} />
            <p>Seleziona un brand e una stagione per visualizzare il calendario</p>
          </div>
        </CardContent>
      </Card>
    );
  }

  const actionBar = (
    <div className="flex gap-2 items-center">
      <PermissionButton hasPermission={canUpdate} tooltip="Non hai i permessi per creare eventi" size="sm" onClick={() => setCreateAt({})} disabled={!calendar}>
        <Plus size={14} className="mr-1" />Nuovo evento
      </PermissionButton>
      {showFreezeInBar && (
        <PermissionButton hasPermission={canFreeze} tooltip="Non hai i permessi per congelare la pianificazione" size="sm" variant="outline" onClick={() => setPickerAction('freeze')} disabled={!calendar}>
          <Snowflake size={14} className="mr-1" />Congela pianificazione
        </PermissionButton>
      )}
      <div className="flex border rounded-md overflow-hidden">
        <Button variant={view === 'month' ? 'default' : 'ghost'} size="sm" className="rounded-none border-0" onClick={() => setView('month')} title="Mese"><CalendarDays size={14} /></Button>
        <Button variant={view === 'gantt' ? 'default' : 'ghost'} size="sm" className="rounded-none border-0" onClick={() => setView('gantt')} title="Gantt"><GanttChart size={14} /></Button>
        <Button variant={view === 'week' ? 'default' : 'ghost'} size="sm" className="rounded-none border-0" onClick={() => setView('week')} title="Settimana"><CalendarRange size={14} /></Button>
        <Button variant={view === 'day' ? 'default' : 'ghost'} size="sm" className="rounded-none border-0" onClick={() => setView('day')} title="Giorno"><CalendarClock size={14} /></Button>
        <Button variant={view === 'list' ? 'default' : 'ghost'} size="sm" className="rounded-none border-0" onClick={() => setView('list')} title="Lista"><List size={14} /></Button>
      </div>
      <ExportButton seasonId={season?.id ?? ''} brandIds={chosenBrandIds} view={view} viewDate={viewDay} disabled={!season?.id} />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm" title="Altre azioni"><MoreHorizontal size={14} /></Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onClick={() => setSubscribeOpen(true)} disabled={!calendar}>
            <CalendarPlus size={13} className="mr-2" />Iscriviti ai calendari Google
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <PermissionMenuItem hasPermission={canUpdate} tooltip="Non hai i permessi per clonare un calendario" onClick={() => setCloneOpen(true)} disabled={!calendar}>
            <Copy size={13} className="mr-2" />Clona da…
          </PermissionMenuItem>
          <PermissionMenuItem hasPermission={canUpdate} tooltip="Non hai i permessi per applicare un template" onClick={() => setTemplateOpen(true)} disabled={!calendar}>
            Applica template
          </PermissionMenuItem>
          <PermissionMenuItem hasPermission={canUpdate} tooltip="Non hai i permessi per gestire i gruppi di pianificazione" onClick={() => setManageGroupsOpen(true)} disabled={!calendar}>
            Gruppi di pianificazione
          </PermissionMenuItem>
          {!showFreezeInBar && (
            <PermissionMenuItem hasPermission={canFreeze} tooltip="Non hai i permessi per congelare la pianificazione" onClick={() => setPickerAction('freeze')} disabled={!calendar}>
              <Snowflake size={13} className="mr-2" />Congela pianificazione
            </PermissionMenuItem>
          )}
          <PermissionMenuItem hasPermission={canFreeze} tooltip="Non hai i permessi per aggiornare il congelamento" onClick={() => setPickerAction('amend')} disabled={!calendar}>
            <Snowflake size={13} className="mr-2" />Aggiorna congelamento
          </PermissionMenuItem>
          <PermissionMenuItem hasPermission={can('season_calendar:unfreeze')} tooltip="Solo un admin può scongelare la pianificazione" onClick={() => setPickerAction('unfreeze')} disabled={!calendar}>
            <Snowflake size={13} className="mr-2" />Forza scongelamento (admin)
          </PermissionMenuItem>
          <DropdownMenuSeparator />
          <PermissionMenuItem
            hasPermission={can('season_calendar:sync')}
            tooltip="Non hai i permessi per sincronizzare il calendario"
            onClick={() => calendar && triggerSyncMutation.mutate({ calendarId: calendar.id })}
            disabled={!calendar || triggerSyncMutation.isPending}
          >
            <RefreshCw size={13} className={cn('mr-2', triggerSyncMutation.isPending && 'animate-spin')} />Sincronizza
          </PermissionMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );

  const allFnsSelected = selectedFunctionIds.length === availableFunctions.length;
  const someFnsSelected = selectedFunctionIds.length > 0 && !allFnsSelected;

  const filterStrip = (
    <div className="flex items-center gap-3 mb-3 flex-wrap">
      {multiBrandAvailable && (
        <div className="flex items-center gap-1.5 flex-wrap">
          {allBrands.map(b => {
            const selected = chosenBrandIds.includes(b.id);
            const isContext = b.id === contextBrandId;
            return (
              <button
                key={b.id}
                type="button"
                onClick={() => toggleBrand(b.id)}
                className={cn(
                  'flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs border transition-all',
                  selected
                    ? 'border-transparent text-white font-medium'
                    : 'border-border bg-background text-muted-foreground hover:text-foreground',
                  isContext && selected && 'ring-1 ring-offset-1 ring-primary/40',
                  !b.isActive && 'opacity-50',
                )}
                style={selected ? { background: resolveBrandColor(b.id, brandColorMap) } : undefined}
              >
                {/* Selected state uses a translucent white overlay dot (theme-independent by design); unselected uses the brand's own dynamic color */}
                <span
                  className={cn('w-2 h-2 rounded-full shrink-0', selected && 'bg-white/60')}
                  style={selected ? undefined : { background: resolveBrandColor(b.id, brandColorMap) }}
                />
                {markedLabel('brand', { label: b.name, isActive: b.isActive })}
              </button>
            );
          })}
          <div className="w-px h-4 bg-border" />
        </div>
      )}

      {availableFunctions.length > 0 && (
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="outline" size="xs" className="gap-1.5">
              <span className={cn(someFnsSelected && 'text-primary font-medium')}>
                Visualizza
                {someFnsSelected
                  ? ` · ${selectedFunctionIds.length}/${availableFunctions.length}`
                  : allFnsSelected
                    ? ` · tutte`
                    : ''}
              </span>
              <ChevronDown size={12} className="text-muted-foreground" />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-52 p-2">
            {!allFnsSelected && (
              <>
                <button
                  type="button"
                  className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs text-muted-foreground hover:bg-muted transition-colors mb-1"
                  onClick={() => setHiddenFunctionIds([])}
                >
                  Seleziona tutte
                </button>
                <div className="border-t mb-1" />
              </>
            )}
            {availableFunctions.map(fn => {
              const checked = selectedFunctionIds.includes(fn.id);
              return (
                <button
                  key={fn.id}
                  type="button"
                  className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-sm hover:bg-muted transition-colors"
                  onClick={() => setHiddenFunctionIds(prev =>
                    checked ? [...prev, fn.id] : prev.filter(id => id !== fn.id)
                  )}
                >
                  <Check size={12} className={cn('shrink-0 text-primary', !checked && 'opacity-0')} />
                  {fn.name}
                </button>
              );
            })}
          </PopoverContent>
        </Popover>
      )}

      {syncStatus && (
        <span className="text-xs text-muted-foreground ml-auto">
          {syncStatus.totalSynced} sincronizzati
          {syncStatus.lastSyncedAt && (
            <> · {fmt.dateTime(syncStatus.lastSyncedAt)}</>
          )}
        </span>
      )}
    </div>
  );

  const calendarBody = (
    <div>
      {calendar === null && brand && season && (
        <NoCalendarNotice
          brandName={brand.name}
          seasonName={season.name}
          canCreate={canUpdate}
          isCreating={createCalendarMutation.isPending}
          onCreate={() => createCalendarMutation.mutate({ brandId: brand.id, seasonId: season.id })}
        />
      )}
      {filterStrip}
      {holidaysFailed && (
        <p role="alert" className="mb-3 text-sm text-destructive">Festività non caricate: riprova più tardi.</p>
      )}
      <Card>
        <CardContent className="p-0">
          {calendarLoading || milestonesLoading || !zone || !viewDay ? (
            <div className="py-12 text-center text-muted-foreground">Caricamento…</div>
          ) : view === 'week' ? (
            <CalendarEventWeekView
              milestones={filteredMilestones}
              viewDate={viewDay}
              zone={zone}
              onViewDateChange={setViewDate}
              onEventClick={id => setActiveEventId(id)}
              onNoteClick={id => setNoteEventId(id)}
              onEventUpdate={handleEventUpdate}
              onDayClick={onCellClickProp}
              onDayNumberClick={handleDayNumberClick}
              activeBrandId={contextBrandId ?? undefined}
              canUpdate={canUpdate}
              brandColorMap={brandColorMap}
              holidayDates={holidayDates}
              showGroupBadge={showGroupBadge}
            />
          ) : view === 'month' ? (
            <CalendarEventMonthView
              milestones={filteredMilestones}
              viewDate={viewDay}
              zone={zone}
              onViewDateChange={setViewDate}
              onEventClick={id => setActiveEventId(id)}
              onNoteClick={id => setNoteEventId(id)}
              onEventUpdate={handleEventUpdate}
              onDayClick={onCellClickProp}
              onDayNumberClick={handleDayNumberClick}
              onWeekNumberClick={handleWeekNumberClick}
              activeBrandId={contextBrandId ?? undefined}
              canUpdate={canUpdate}
              brandColorMap={brandColorMap}
              holidayDates={holidayDates}
              showGroupBadge={showGroupBadge}
            />
          ) : view === 'day' ? (
            <CalendarEventDayView
              milestones={filteredMilestones}
              viewDate={viewDay}
              zone={zone}
              onViewDateChange={setViewDate}
              onEventClick={id => setActiveEventId(id)}
              onNoteClick={id => setNoteEventId(id)}
              onEventUpdate={handleEventUpdate}
              onDayClick={onDayClickTimedProp}
              activeBrandId={contextBrandId ?? undefined}
              canUpdate={canUpdate}
              brandColorMap={brandColorMap}
              showGroupBadge={showGroupBadge}
            />
          ) : filteredMilestones.length === 0 ? (
            <div className="py-12 text-center text-muted-foreground">
              <Calendar size={32} className="mx-auto mb-2 opacity-40" />
              <p>Nessun evento per i filtri selezionati</p>
              {canUpdate && calendar && (
                <Button variant="outline" size="sm" className="mt-3" onClick={() => setCreateAt({})}>
                  <Plus size={14} className="mr-1" />Crea il primo evento
                </Button>
              )}
            </div>
          ) : view === 'gantt' ? (
            <CalendarEventGantt
              milestones={filteredMilestones}
              zone={zone}
              onEventClick={id => setActiveEventId(id)}
              onNoteClick={id => setNoteEventId(id)}
              onEventUpdate={handleEventUpdate}
              onDayClick={onCellClickProp}
              activeBrandId={contextBrandId ?? undefined}
              functionsById={functionsById}
              canUpdate={canUpdate}
              brandColorMap={brandColorMap}
              holidayDates={holidayDates}
              showGroupBadge={showGroupBadge}
            />
          ) : (
            <CalendarEventTimeline
              milestones={filteredMilestones}
              zone={zone}
              onEventClick={id => setActiveEventId(id)}
              onNoteClick={id => setNoteEventId(id)}
              onDayClick={onCellClickProp}
              onBulkDelete={ids => deleteEventsMutation.mutate({ ids })}
              activeBrandId={contextBrandId ?? undefined}
              functionsById={functionsById}
              canUpdate={canUpdate}
              brandColorMap={brandColorMap}
              showGroupBadge={showGroupBadge}
            />
          )}
        </CardContent>
      </Card>
    </div>
  );

  const seasonStateCopy: Record<typeof seasonState, { label: string; tooltip: string }> = {
    'not-started': {
      label: 'Pianificazione da iniziare',
      tooltip: 'Nessun gruppo di pianificazione ha ancora eventi. Applica un template o crea eventi per iniziare.',
    },
    planning: {
      label: 'In pianificazione',
      tooltip: `${unfrozenGroupsWithEvents.length} di ${groupsWithEvents.length} gruppi con eventi non ancora congelati — la pianificazione è ancora in corso.`,
    },
    maintenance: {
      label: 'Congelata — manutenzione',
      tooltip: `Tutti i gruppi con eventi sono congelati${mostRecentFreeze ? ` — ultimo congelamento il ${fmt.date(mostRecentFreeze)}` : ''}. Modifiche ora sono manutenzione, non pianificazione iniziale.`,
    },
  };
  const seasonStateBadge = season && (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge variant={seasonState === 'maintenance' ? 'secondary' : 'outline'} className="cursor-help">
          {seasonStateCopy[seasonState].label}
        </Badge>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">
        {seasonStateCopy[seasonState].tooltip}
      </TooltipContent>
    </Tooltip>
  );

  return (
    <>
      <div className="mb-6 flex items-center justify-between">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-bold whitespace-nowrap">Calendario Stagionale</h1>
            {seasonStateBadge}
          </div>
          {season && <p className="text-muted-foreground mt-1">{season.name}{season.year ? ` · ${season.year}` : ''}</p>}
        </div>
        <div className="flex gap-2 items-center">
          {actionBar}
          <Button variant="outline" size="sm" onClick={() => setIsFullscreen(true)} title="Espandi"><Maximize2 size={14} /></Button>
        </div>
      </div>

      {enabled && (
        <CalendarLinkOpener
          target={linkTarget}
          brandId={contextBrandId}
          seasonId={season.id}
          selectedBrandIds={selectedBrandIds}
          events={milestones}
          isFetching={milestonesFetching}
          refetch={refetch}
          onSelectBrand={selectBrand}
          onOpenEvent={setActiveEventId}
          onDone={clearLinkTarget}
        />
      )}

      {!isFullscreen && calendarBody}

      <FullscreenOverlay
        open={isFullscreen}
        onOpenChange={setIsFullscreen}
        title="Calendario Stagionale"
        meta={
          <>
            {seasonStateBadge}
            {season && <span className="text-sm text-muted-foreground">{season.name}{season.year ? ` · ${season.year}` : ''}</span>}
          </>
        }
        actions={
          <>
            {actionBar}
            <Button variant="ghost" size="sm" onClick={() => setIsFullscreen(false)} title="Riduci"><Minimize2 size={14} /></Button>
          </>
        }
      >
        {calendarBody}
      </FullscreenOverlay>

      {/* Event detail / edit dialog */}
      {activeEvent && (
        <CalendarEventDialog
          open={!!activeEventId}
          onClose={() => setActiveEventId(null)}
          onSaved={refetchAfterEventChange}
          onDeleted={() => { setActiveEventId(null); refetchAfterEventChange(); }}
          brandId={contextBrandId ?? ''}
          seasonId={season?.id ?? ''}
          event={activeEvent}
          existingMilestones={milestones ?? []}
          readOnly={!canEditActiveEvent}
        />
      )}

      {/* Create dialog */}
      {calendar && createAt && (
        <CalendarEventDialog
          open
          onClose={() => setCreateAt(null)}
          onSaved={() => { setCreateAt(null); refetchAfterEventChange(); }}
          brandId={contextBrandId ?? ''}
          seasonId={season?.id ?? ''}
          existingMilestones={milestones ?? []}
          defaultDate={createAt.date}
          defaultTime={createAt.time}
        />
      )}

      {/* Personal note dialog */}
      {noteEvent && (
        <CalendarEventNoteDialog
          key={noteEvent.id}
          open={!!noteEventId}
          onClose={() => setNoteEventId(null)}
          eventId={noteEvent.id}
          eventTitle={noteEvent.title}
          initialNote={noteEvent.notes?.[0]?.body ?? ''}
        />
      )}

      {calendar && templateOpen && (
        <ApplyTemplateDialog
          open={templateOpen}
          onClose={() => setTemplateOpen(false)}
          onApplied={(createdEvents, planningGroupId) => {
            setTemplateOpen(false);
            void refetch();
            // All of them may be outside the user's functions: nothing to walk through then.
            if (createdEvents.length > 0) setPostApplyWizard({ planningGroupId, events: createdEvents });
          }}
          brandId={contextBrandId ?? ''}
          seasonId={season?.id ?? ''}
        />
      )}

      {calendar && manageGroupsOpen && (
        <ManagePlanningGroupsDialog
          open={manageGroupsOpen}
          onClose={() => setManageGroupsOpen(false)}
          calendarId={calendar.id}
          brandId={contextBrandId ?? ''}
          seasonId={season?.id ?? ''}
        />
      )}

      {/* Automatic wizard, triggered right after a template is applied to a planning group */}
      {calendar && postApplyWizard && zone && (
        <PlanningWizard
          open
          zone={zone}
          onClose={() => setPostApplyWizard(null)}
          onFrozen={() => { setPostApplyWizard(null); refetchAfterEventChange(); }}
          calendarId={calendar.id}
          planningGroupId={postApplyWizard.planningGroupId}
          brandId={contextBrandId ?? ''}
          seasonId={season?.id ?? ''}
          events={postApplyWizard.events}
          holidayDates={holidayDates}
          holidaysFailed={holidaysFailed}
        />
      )}

      {/* Manual freeze/unfreeze: pick a planning group, then either confirm (unfreeze) or step
          through the freeze wizard (events are already set, no stepping needed there). */}
      {pickerAction && (
        <SelectPlanningGroupDialog
          open
          onClose={() => setPickerAction(null)}
          onSelect={group => {
            setActiveGroupAction({ type: pickerAction, groupId: group.id });
            setPickerAction(null);
          }}
          brandId={contextBrandId ?? ''}
          seasonId={season?.id ?? ''}
          title={
            pickerAction === 'freeze' ? 'Congela quale gruppo di pianificazione?'
              : pickerAction === 'amend' ? 'Aggiorna il congelamento di quale gruppo?'
                : 'Scongelare quale gruppo di pianificazione?'
          }
          // amend shares unfreeze's branch here on purpose: both only make sense on an already-frozen group
          filter={pickerAction === 'freeze' ? g => !g.frozenAt && g._count.events > 0 : g => !!g.frozenAt}
          emptyMessage={pickerAction === 'freeze' ? 'Nessun gruppo con eventi da congelare' : 'Nessun gruppo congelato'}
        />
      )}
      {activeGroupAction?.type === 'freeze' && zone && (
        <FreezePlanningGroupWizard
          open
          zone={zone}
          onClose={() => setActiveGroupAction(null)}
          onFrozen={() => { setActiveGroupAction(null); refetchAfterEventChange(); }}
          planningGroupId={activeGroupAction.groupId}
          milestones={filteredMilestones.filter(m => m.planningGroupId === activeGroupAction.groupId)}
        />
      )}

      {subscribeOpen && (
        <GoogleCalendarSubscribeDialog
          open={subscribeOpen}
          onClose={() => setSubscribeOpen(false)}
          calendarId={calendar?.id}
        />
      )}

      {calendar && cloneOpen && season && (
        <CloneBrandSeasonDialog
          open={cloneOpen}
          onClose={() => setCloneOpen(false)}
          onCloned={() => { setCloneOpen(false); void refetch(); }}
          targetBrandId={contextBrandId ?? ''}
          targetSeasonId={season.id}
        />
      )}

      <ConfirmDialog
        open={activeGroupAction?.type === 'unfreeze'}
        onOpenChange={v => { if (!v) setActiveGroupAction(null); }}
        title="Forzare lo scongelamento del gruppo di pianificazione?"
        description="Azzera la baseline congelata di tutti gli eventi del gruppo — lo scostamento piano/realtà misurato finora andrà perso. Operazione riservata agli amministratori, da usare solo per correggere un congelamento fatto per errore."
        confirmText="Forza scongelamento"
        cancelText="Annulla"
        actionType="warning"
        isLoading={unfreezeMutation.isPending}
        onConfirm={() => activeGroupAction && unfreezeMutation.mutate({ planningGroupId: activeGroupAction.groupId })}
      />

      <ConfirmDialog
        open={activeGroupAction?.type === 'amend'}
        onOpenChange={v => { if (!v) setActiveGroupAction(null); }}
        title="Aggiornare il congelamento del gruppo di pianificazione?"
        description="Assegna una baseline alle fasi/eventi aggiunti dopo il congelamento originale, usando le loro date correnti. Gli eventi già congelati e la data di congelamento del gruppo non vengono toccati."
        confirmText="Aggiorna congelamento"
        cancelText="Annulla"
        actionType="warning"
        isLoading={amendMutation.isPending}
        onConfirm={() => activeGroupAction && amendMutation.mutate({ planningGroupId: activeGroupAction.groupId })}
      />
    </>
  );
}
