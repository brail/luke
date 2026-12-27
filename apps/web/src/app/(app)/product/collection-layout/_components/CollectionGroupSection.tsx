'use client';

import {
  DndContext,
  DragOverlay,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import { SortableContext, arrayMove, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { AlertTriangle, ArrowDown, ArrowUp, ArrowUpDown, Check, ChevronDown, ChevronRight, Copy, FileText, GripVertical, ImageIcon, ListFilter, Pencil, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { type CSSProperties, type HTMLAttributes, type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';

import type { RouterOutputs } from '@luke/api';
import {
  COLLECTION_GENDER,
  formatMarginPct,
  type CollectionColumnKey,
  markedLabel,
  roundMarginPct,
} from '@luke/core';

import { ConfirmDialog } from '../../../../../components/ConfirmDialog';
import { PermissionButton } from '../../../../../components/PermissionButton';
import { PhaseBadge } from '../../../../../components/PhaseBadge';
import { StoredImage } from '../../../../../components/StoredImage';
import { Badge } from '../../../../../components/ui/badge';
import { Button } from '../../../../../components/ui/button';
import { Checkbox } from '../../../../../components/ui/checkbox';
import {
  Command,
  CommandGroup,
  CommandItem,
  CommandList,
} from '../../../../../components/ui/command';
import { Input } from '../../../../../components/ui/input';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '../../../../../components/ui/popover';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../../../../components/ui/table';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '../../../../../components/ui/tooltip';
import { useCatalog } from '../../../../../hooks/useCatalog';
import { isRowCatalogField, ROW_CATALOG_TYPE, type RowCatalogField } from '../../../../../lib/catalogOptions';
import { matchesCriticality } from '../../../../../lib/criticalityBands';
import { compareSortValues, type SortValue } from '../../../../../lib/sortValues';
import { trpc } from '../../../../../lib/trpc';
import { getTrpcErrorMessage } from '../../../../../lib/trpcErrorMessages';
import { cn } from '../../../../../lib/utils';
import {
  MARGIN_STATUS_TEXT_CLASS,
  computeRowMargin,
  computeWeightedMargin,
  resolveVendorName,
} from '../../_shared/pricingCalc';
import { usePhaseCatalog } from '../_hooks/usePhaseCatalog';
import { useSeasonPhaseOrder } from '../_hooks/useSeasonPhaseOrder';

import { CriticalityBandBadge, formatCompletionTooltip, formatCriticalityTooltip } from './CriticalityBadge';

import type { PricingParameterSet } from '../../_shared/pricingCalc';
import type { DragEndEvent, DragStartEvent } from '@dnd-kit/core';

// ─── Types ────────────────────────────────────────────────────────────────────

type CollectionLayoutData = NonNullable<RouterOutputs['collectionLayout']['get']>;
type CollectionGroupData = CollectionLayoutData['groups'][number];
type CollectionRowData = CollectionGroupData['rows'][number];

// ─── Row photo with fallback ──────────────────────────────────────────────────

// 88x110px: fixed row-photo thumbnail size (and its placeholder/empty-state below), reused as-is
// wherever a collection row's photo is shown so the table layout never shifts; no scale equivalent.
function RowPhoto({ src, alt }: { src: string; alt: string }) {
  // The picture that failed, not a flag: another one is tried.
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (failedSrc === src) return ( // 88x110px: see comment on RowPhoto above
    <div className="h-[88px] w-[110px] rounded border border-dashed flex items-center justify-center bg-muted/30">
      <ImageIcon className="h-4 w-4 text-muted-foreground" />
    </div>
  );
  return (
    <StoredImage
      src={src}
      alt={alt}
      className="h-[88px] w-[110px] rounded object-contain border bg-muted/5" // 88x110px: see comment on RowPhoto above
      onError={() => setFailedSrc(src)}
    />
  );
}

// ─── Filterable header (sort + filter popover) ────────────────────────────────

interface FilterOption { value: string; label: string; }

/** Sortable columns compared on the row field of the same name, as stored. */
type FieldSortColumn = keyof Pick<CollectionRowData, 'line' | 'article' | 'designer' | 'gender' | 'skuForecast' | 'qtyForecast'>;

/**
 * Every column a header can sort by. A header whose key is neither a row field nor handled by the
 * comparator fails `tsc`: "supplier" used to read a field the row does not have and sorted by '' (#111).
 */
type SortColumn = 'margin' | 'progress' | 'supplier' | RowCatalogField | FieldSortColumn;

interface FilterableHeaderProps {
  col: SortColumn;
  label: string;
  type: 'enum' | 'text' | 'number';
  sortCol: SortColumn | null;
  sortDir: 'asc' | 'desc';
  onSort: (col: SortColumn) => void;
  filterValue?: string;
  onFilter: (col: string, value: string | null) => void;
  options?: FilterOption[];
  allowNone?: boolean;
  className?: string;
  operator?: 'gte' | 'lte';
  onOperatorChange?: (col: string, op: 'gte' | 'lte') => void;
}

function FilterableHeader({
  col, label, type, sortCol, sortDir, onSort,
  filterValue, onFilter, options = [], allowNone, className,
  operator = 'gte', onOperatorChange,
}: FilterableHeaderProps) {
  const [open, setOpen] = useState(false);
  const sortActive = sortCol === col;
  const filterActive = !!filterValue;

  const handleEnumSelect = (value: string | null) => {
    onFilter(col, value);
    setOpen(false);
  };

  return (
    <TableHead className={className}>
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          className={cn(
            'flex items-center gap-1 text-xs font-medium transition-colors hover:text-foreground',
            sortActive ? 'text-foreground' : 'text-muted-foreground'
          )}
          onClick={() => onSort(col)}
        >
          {label}
          {sortActive
            ? sortDir === 'asc'
              ? <ArrowUp className="h-3 w-3" />
              : <ArrowDown className="h-3 w-3" />
            : <ArrowUpDown className="h-3 w-3 opacity-40" />}
        </button>

        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className={cn(
                'ml-0.5 h-5 w-5',
                filterActive ? 'text-primary' : 'text-muted-foreground/40 hover:text-muted-foreground'
              )}
              onClick={e => e.stopPropagation()}
            >
              <ListFilter className="h-3 w-3" />
            </Button>
          </PopoverTrigger>

          {type === 'enum' && (
            <PopoverContent align="start" className="w-44 p-0">
              <Command>
                <CommandList>
                  <CommandGroup>
                    <CommandItem onSelect={() => handleEnumSelect(null)}>
                      <Check className={cn('mr-2 h-4 w-4', !filterValue ? 'opacity-100' : 'opacity-0')} />
                      Tutti
                    </CommandItem>
                    {allowNone && (
                      <CommandItem onSelect={() => handleEnumSelect('_none')}>
                        <Check className={cn('mr-2 h-4 w-4', filterValue === '_none' ? 'opacity-100' : 'opacity-0')} />
                        <span className="text-muted-foreground">— Nessuno —</span>
                      </CommandItem>
                    )}
                    {options.map(opt => (
                      <CommandItem key={opt.value} onSelect={() => handleEnumSelect(opt.value)}>
                        <Check className={cn('mr-2 h-4 w-4', filterValue === opt.value ? 'opacity-100' : 'opacity-0')} />
                        {opt.label}
                      </CommandItem>
                    ))}
                  </CommandGroup>
                </CommandList>
              </Command>
            </PopoverContent>
          )}

          {type === 'text' && (
            <PopoverContent align="start" className="w-48 p-2">
              <Input
                autoFocus
                placeholder="Filtra…"
                value={filterValue === '_none' ? '' : (filterValue ?? '')}
                onChange={e => onFilter(col, e.target.value || null)}
                className="h-8 text-sm"
              />
              <Button
                variant="ghost"
                size="xs"
                className={cn(
                  'mt-1 w-full justify-start px-2',
                  filterValue === '_none' ? 'text-primary font-medium' : 'text-muted-foreground'
                )}
                onClick={() => onFilter(col, filterValue === '_none' ? null : '_none')}
              >
                — Nessuno —
              </Button>
              {filterValue && filterValue !== '_none' && (
                <Button
                  variant="ghost"
                  size="xs"
                  className="w-full justify-start px-2 text-muted-foreground"
                  onClick={() => onFilter(col, null)}
                >
                  Rimuovi filtro
                </Button>
              )}
            </PopoverContent>
          )}

          {type === 'number' && (
            <PopoverContent align="start" className="w-40 p-2">
              <div className="flex items-center gap-1.5">
                {onOperatorChange ? (
                  <button
                    type="button"
                    className="text-xs font-mono text-muted-foreground hover:text-foreground w-5 shrink-0 text-center"
                    onClick={() => onOperatorChange(col, operator === 'gte' ? 'lte' : 'gte')}
                  >
                    {operator === 'gte' ? '≥' : '≤'}
                  </button>
                ) : (
                  <span className="text-xs text-muted-foreground shrink-0">≥</span>
                )}
                <Input
                  autoFocus
                  type="number"
                  min={0}
                  placeholder="0"
                  value={filterValue ?? ''}
                  onChange={e => onFilter(col, e.target.value || null)}
                  onFocus={e => e.target.select()}
                  className="h-8 text-sm"
                />
              </div>
              {filterValue && (
                <Button
                  variant="ghost"
                  size="xs"
                  className="mt-1 w-full justify-start px-2 text-muted-foreground"
                  onClick={() => onFilter(col, null)}
                >
                  Rimuovi filtro
                </Button>
              )}
            </PopoverContent>
          )}
        </Popover>
      </div>
    </TableHead>
  );
}

// ─── Drag handle ─────────────────────────────────────────────────────────────

interface DragHandleProps {
  listeners: Record<string, unknown> | undefined;
}

function DragHandle({ listeners }: DragHandleProps) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          {...(listeners as HTMLAttributes<HTMLSpanElement>)}
          className="cursor-grab active:cursor-grabbing text-muted-foreground/40 hover:text-muted-foreground inline-flex"
          onClick={e => e.stopPropagation()}
        >
          <GripVertical className="h-4 w-4" />
        </span>
      </TooltipTrigger>
      <TooltipContent>Trascina per riordinare</TooltipContent>
    </Tooltip>
  );
}

// ─── Sortable row wrapper ─────────────────────────────────────────────────────

interface SortableRowProps {
  id: string;
  disabled: boolean;
  children: (listeners: Record<string, unknown> | undefined) => ReactNode;
  onClick: () => void;
}

function SortableRow({ id, disabled, children, onClick }: SortableRowProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled,
  });
  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.4 : 1,
  };
  return (
    <TableRow
      ref={setNodeRef}
      style={style}
      {...attributes}
      className="cursor-pointer hover:bg-muted/30"
      onClick={onClick}
    >
      {children(disabled ? undefined : listeners as Record<string, unknown>)}
    </TableRow>
  );
}

// ─── Constants ────────────────────────────────────────────────────────────────

const NOTE_FIELDS: { key: keyof CollectionRowData; label: string }[] = [
  { key: 'styleNotes',    label: 'Stile' },
  { key: 'materialNotes', label: 'Materiale' },
  { key: 'colorNotes',    label: 'Colore' },
  { key: 'toolingNotes',  label: 'Tooling' },
];

const GENDER_OPTIONS: FilterOption[] = COLLECTION_GENDER.map(v => ({ value: v, label: v }));

// ─── Helpers ─────────────────────────────────────────────────────────────────

function skuRatioVariant(actual: number, budget: number | null | undefined) {
  if (!budget) return null;
  const ratio = actual / budget;
  if (ratio >= 1) return 'destructive' as const;
  if (ratio >= 0.9) return 'warning' as const;
  return 'muted' as const;
}

// ─── Props ────────────────────────────────────────────────────────────────────

interface CollectionGroupSectionProps {
  group: CollectionGroupData;
  canUpdate: boolean;
  hiddenColumns: CollectionColumnKey[];
  parameterSets: PricingParameterSet[];
  searchQuery?: string;
  /** Band names the page's criticality filter keeps (#53), `NO_CRITICALITY` for rows with no band; empty keeps every row. */
  criticalityFilter: readonly string[];
  onAddRow: (groupId: string) => void;
  onEditRow: (row: CollectionRowData) => void;
  onDuplicateRow: (row: CollectionRowData) => void;
  onDeleteRow: (rowId: string, lineName: string) => void;
  onRenameGroup: (group: CollectionGroupData) => void;
  onDeleteGroup: (groupId: string, groupName: string) => void;
  isDeletingRow?: boolean;
  /** A duplicate is being saved: Duplica waits, or a quick second click would make a second copy. */
  isDuplicatingRow?: boolean;
  onFilteredRowIdsChange?: (ids: string[]) => void;
  /** Row ids selected for bulk actions (e.g. "assign to planning group"), lifted to the parent page. */
  selectedRowIds: Set<string>;
  onToggleRowSelection: (rowId: string) => void;
  onSelectAllRows: (ids: string[], checked: boolean) => void;
}

// ─── Component ────────────────────────────────────────────────────────────────

/**
 * Collapsible section rendering one collection group's rows in a sortable table.
 *
 * Supports column-level filtering, multi-column sorting, dnd-kit row
 * reordering, and inline margin colouring via `computeRowMargin`. Notifies
 * the parent of the currently visible row IDs via `onFilteredRowIdsChange`.
 *
 * @param group - The collection group and its rows to render.
 * @param hiddenColumns - Column keys excluded from rendering.
 * @param parameterSets - Pricing parameter sets used for margin calculation.
 * @param searchQuery - Free-text filter applied across row fields.
 * @param onFilteredRowIdsChange - Called whenever the visible row set changes.
 */
export function CollectionGroupSection({
  group,
  canUpdate,
  hiddenColumns,
  parameterSets,
  searchQuery = '',
  criticalityFilter,
  onAddRow,
  onEditRow,
  onDuplicateRow,
  onDeleteRow,
  onRenameGroup,
  onDeleteGroup,
  isDeletingRow = false,
  isDuplicatingRow = false,
  onFilteredRowIdsChange,
  selectedRowIds,
  onToggleRowSelection,
  onSelectAllRows,
}: CollectionGroupSectionProps) {
  const [isExpanded, setIsExpanded] = useState(true);
  const [deleteRow, setDeleteRow] = useState<CollectionRowData | null>(null);
  const [deleteGroupConfirm, setDeleteGroupConfirm] = useState(false);

  const { phaseById } = usePhaseCatalog();
  const { all: catalogItems, label: catalogLabel } = useCatalog();
  const { rank: seasonRank, phaseFilterOptions } = useSeasonPhaseOrder(group.collectionLayoutId);

  // Single batched fetch for the whole group's layout, instead of one query per row.
  const { data: criticalityList } = trpc.phaseAlert.criticalityForLayout.useQuery(
    { collectionLayoutId: group.collectionLayoutId },
    { staleTime: 60 * 1000 }
  );
  const criticalityByRowId = useMemo(
    () => new Map((criticalityList ?? []).map(c => [c.rowId, c])),
    [criticalityList]
  );

  // Per-group sort/filter state
  const [sortCol, setSortCol] = useState<SortColumn | null>(null);
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [columnFilters, setColumnFilters] = useState<Record<string, string>>({});
  // The active phases, then the retired ones these rows hold, and the one the filter is set to: their
  // rows stay findable, and an applied filter keeps its option once no row holds it (#251).
  const phaseOptions = useMemo(() => {
    const held = group.rows.flatMap(r => (r.phaseId ? [r.phaseId] : []));
    const applied = columnFilters.progress && columnFilters.progress !== '_none' ? [columnFilters.progress] : [];
    return phaseFilterOptions([...held, ...applied]).map(p => ({ value: p.id, label: p.label }));
  }, [phaseFilterOptions, group.rows, columnFilters.progress]);
  const [columnFilterOperators, setColumnFilterOperators] = useState<Record<string, 'gte' | 'lte'>>({});

  // Drag-and-drop state
  const [localRowOrder, setLocalRowOrder] = useState<string[]>(() => group.rows.map(r => r.id));
  const [draggingId, setDraggingId] = useState<string | null>(null);

  // Reset order when rows are added/removed (not just reordered)
  const [orderedRows, setOrderedRows] = useState(group.rows);
  if (group.rows !== orderedRows) {
    setOrderedRows(group.rows);
    const nextIds = group.rows.map(r => r.id);
    const shown = new Set(localRowOrder);
    if (nextIds.length !== shown.size || !nextIds.every(id => shown.has(id))) setLocalRowOrder(nextIds);
  }

  const utils = trpc.useUtils();
  const reorderMutation = trpc.collectionLayout.rows.reorder.useMutation();

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

  const handleDragStart = useCallback((e: DragStartEvent) => {
    setDraggingId(String(e.active.id));
  }, []);

  const handleDragEnd = useCallback((e: DragEndEvent) => {
    setDraggingId(null);
    const { active, over } = e;
    if (!over || active.id === over.id) return;
    // One reorder at a time: a request's error handling runs only for the latest call, so a drop
    // while one is in flight would leave a refused order on screen. The row snaps back.
    if (reorderMutation.isPending) return;
    // The request goes next to the state update, never inside it: React may run an updater twice.
    const before = localRowOrder;
    const from = before.indexOf(String(active.id));
    const to = before.indexOf(String(over.id));
    // A row gone from the order meanwhile: `arrayMove` would read -1 as the last place and save it.
    if (from < 0 || to < 0) return;
    const newOrder = arrayMove(before, from, to);
    setLocalRowOrder(newOrder);
    reorderMutation.mutate(
      { groupId: group.id, orderedIds: newOrder },
      {
        // A refusal (the group's rows changed meanwhile) says so and reloads the rows, so the
        // next drag sends the current set.
        onError: err => {
          setLocalRowOrder(before);
          toast.error(getTrpcErrorMessage(err));
          void utils.collectionLayout.get.invalidate();
        },
      },
    );
  }, [group.id, localRowOrder, reorderMutation, utils]);

  const hasActiveFilters = !!sortCol || Object.keys(columnFilters).length > 0;

  const resetFilters = () => {
    setSortCol(null);
    setSortDir('asc');
    setColumnFilters({});
    setColumnFilterOperators({});
  };

  const handleOperatorChange = (col: string, op: 'gte' | 'lte') => {
    setColumnFilterOperators(prev => ({ ...prev, [col]: op }));
  };

  const handleSort = (col: SortColumn) => {
    if (sortCol === col) {
      if (sortDir === 'asc') {
        setSortDir('desc');
      } else {
        setSortCol(null);
        setSortDir('asc');
      }
    } else {
      setSortCol(col);
      setSortDir('asc');
    }
  };

  const handleFilter = (col: string, value: string | null) => {
    setColumnFilters(prev => {
      if (!value) {
        const { [col]: _, ...rest } = prev;
        return rest;
      }
      return { ...prev, [col]: value };
    });
  };

  const hasCriticalityFilter = criticalityFilter.length > 0;
  const isDndMode = !hasActiveFilters && !searchQuery && !hasCriticalityFilter;

  const filteredRows = useMemo(() => {
    const textMatch = (v: string | null | undefined, f: string) => {
      if (f === '_none') return !v || v.trim() === '';
      return (v ?? '').toLowerCase().includes(f.toLowerCase());
    };
    const enumMatch = (v: string | null | undefined, f: string) =>
      f === '_none' ? !v : v === f;
    const numberMatch = (v: number, f: string, op: 'gte' | 'lte' = 'gte') => {
      const t = Number(f);
      return isNaN(t) || (op === 'gte' ? v >= t : v <= t);
    };

    let baseRows: CollectionRowData[];
    if (isDndMode) {
      const orderMap = new Map(localRowOrder.map((id, i) => [id, i]));
      baseRows = [...group.rows].sort((a, b) => (orderMap.get(a.id) ?? 0) - (orderMap.get(b.id) ?? 0));
    } else {
      baseRows = group.rows;
    }

    let rows = baseRows.filter(row => {
      const vendorName = resolveVendorName(row.vendor, null);
      if (searchQuery && !textMatch(row.line, searchQuery) && !textMatch(vendorName, searchQuery)) return false;
      // Until the bands load (or if they fail) nothing is known to be in or out: the filter waits.
      if (criticalityList && !matchesCriticality(criticalityFilter, criticalityByRowId.get(row.id)?.band.label)) return false;
      if (columnFilters.line && !textMatch(row.line, columnFilters.line)) return false;
      if (columnFilters.article && !textMatch(row.article, columnFilters.article)) return false;
      if (columnFilters.supplier && !textMatch(vendorName, columnFilters.supplier)) return false;
      if (columnFilters.productCategory && !enumMatch(row.productCategory, columnFilters.productCategory)) return false;
      if (columnFilters.designer && !textMatch(row.designer, columnFilters.designer)) return false;
      if (columnFilters.gender && !enumMatch(row.gender, columnFilters.gender)) return false;
      if (columnFilters.strategy && !enumMatch(row.strategy, columnFilters.strategy)) return false;
      if (columnFilters.status && !enumMatch(row.status, columnFilters.status)) return false;
      if (columnFilters.styleStatus && !enumMatch(row.styleStatus, columnFilters.styleStatus)) return false;
      if (columnFilters.progress && !enumMatch(row.phaseId, columnFilters.progress)) return false;
      if (columnFilters.pricePositioning && !enumMatch(row.pricePositioning, columnFilters.pricePositioning)) return false;
      if (columnFilters.skuForecast && !numberMatch(row.skuForecast ?? 0, columnFilters.skuForecast)) return false;
      if (columnFilters.qtyForecast && !numberMatch(row.qtyForecast ?? 0, columnFilters.qtyForecast)) return false;
      if (columnFilters.margin) {
        const m = computeRowMargin(row, parameterSets);
        const threshold = Number(columnFilters.margin);
        const op = columnFilterOperators.margin ?? 'gte';
        if (!m || isNaN(threshold)) return false;
        // On the margin as the column shows it (`formatMarginPct`): a row reading 52.0% passes "≥ 52".
        const shown = roundMarginPct(m.margin);
        if (op === 'gte' ? shown < threshold : shown > threshold) return false;
      }
      return true;
    });

    if (sortCol) {
      rows = [...rows].sort((a, b) => {
        let va: SortValue;
        let vb: SortValue;
        if (sortCol === 'margin') {
          va = computeRowMargin(a, parameterSets)?.margin ?? -Infinity;
          vb = computeRowMargin(b, parameterSets)?.margin ?? -Infinity;
        } else if (sortCol === 'progress') {
          // Column key stays 'progress' for saved user column-visibility prefs; underlying field is phaseId.
          // In season order (#159); a row with no phase first, as before.
          va = a.phaseId ? seasonRank(a.phaseId) : -1;
          vb = b.phaseId ? seasonRank(b.phaseId) : -1;
        } else if (sortCol === 'supplier') {
          va = resolveVendorName(a.vendor, '');
          vb = resolveVendorName(b.vendor, '');
        } else if (isRowCatalogField(sortCol)) {
          // By the label shown, not the stored value (#245).
          const type = ROW_CATALOG_TYPE[sortCol];
          va = a[sortCol] ? catalogLabel(type, a[sortCol]) : '';
          vb = b[sortCol] ? catalogLabel(type, b[sortCol]) : '';
        } else {
          va = a[sortCol];
          vb = b[sortCol];
        }
        const cmp = compareSortValues(va, vb);
        return sortDir === 'asc' ? cmp : -cmp;
      });
    }

    return rows;
  }, [group.rows, localRowOrder, searchQuery, columnFilters, columnFilterOperators, sortCol, sortDir, parameterSets, seasonRank, isDndMode, catalogLabel, criticalityFilter, criticalityList, criticalityByRowId]);

  useEffect(() => {
    onFilteredRowIdsChange?.(filteredRows.map(r => r.id));
  }, [filteredRows, onFilteredRowIdsChange]);

  const skuTotal = group.rows.reduce((sum, r) => sum + (r.skuForecast ?? 0), 0);
  const qtyTotal = group.rows.reduce((sum, r) => sum + (r.qtyForecast ?? 0), 0);
  const skuVariant = skuRatioVariant(skuTotal, group.skuBudget);
  const groupWeightedMargin = computeWeightedMargin(group.rows, parameterSets);

  const show = (key: CollectionColumnKey) => !hiddenColumns.includes(key);

  const sortProps = { sortCol, sortDir, onSort: handleSort };
  const filterProps = { onFilter: handleFilter };
  const operatorProps = { onOperatorChange: handleOperatorChange };

  return (
    <div className="border rounded-lg overflow-hidden">
      {/* Group header */}
      <div className="flex items-center justify-between px-4 py-3 bg-muted/30 border-b">
        <button
          type="button"
          className="flex items-center gap-2 text-left flex-1 min-w-0"
          onClick={() => setIsExpanded(v => !v)}
        >
          {isExpanded
            ? <ChevronDown className="h-4 w-4 text-muted-foreground shrink-0" />
            : <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />}
          <span className="font-semibold text-sm">{group.name}</span>
          <span className="text-xs text-muted-foreground">{group.rows.length} righe</span>
          {skuVariant ? (
            <span className={cn(
              'inline-flex items-center gap-1 text-xs font-medium',
              skuVariant === 'destructive' ? 'text-destructive' : skuVariant === 'warning' ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground'
            )}>
              · {skuTotal} / {group.skuBudget} SKU
              {skuVariant === 'destructive' && <AlertTriangle className="h-3.5 w-3.5" />}
            </span>
          ) : (
            <span className="text-xs text-muted-foreground">· {skuTotal} SKU</span>
          )}
          <span className="text-xs text-muted-foreground">· {qtyTotal} paia</span>
          {groupWeightedMargin !== null && (
            <span className="text-xs text-muted-foreground">
              · mrg {formatMarginPct(groupWeightedMargin)}
            </span>
          )}
        </button>

        <div className="flex items-center gap-1 shrink-0">
          {hasActiveFilters && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="xs"
                  className="px-2 text-primary gap-1"
                  onClick={e => { e.stopPropagation(); resetFilters(); }}
                >
                  <RotateCcw className="h-3 w-3" />
                  Filtri attivi
                </Button>
              </TooltipTrigger>
              <TooltipContent>Reset filtri e ordinamento</TooltipContent>
            </Tooltip>
          )}
          {canUpdate && (
            <>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="sm" onClick={() => onAddRow(group.id)}>
                    <Plus className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Aggiungi riga</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="sm" onClick={() => onRenameGroup(group)}>
                    <Pencil className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Modifica gruppo</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-destructive hover:text-destructive"
                    onClick={() => setDeleteGroupConfirm(true)}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Elimina gruppo</TooltipContent>
              </Tooltip>
            </>
          )}
        </div>
      </div>

      {/* Table */}
      {isExpanded && (
        <div>
          {group.rows.length === 0 && !hasActiveFilters && !searchQuery ? (
            <div className="py-8 text-center text-sm text-muted-foreground">
              Nessuna riga in questo gruppo.{' '}
              {canUpdate && (
                <button
                  type="button"
                  className="underline underline-offset-2 hover:text-foreground"
                  onClick={() => onAddRow(group.id)}
                >
                  Aggiungine una.
                </button>
              )}
            </div>
          ) : (
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragStart={handleDragStart}
              onDragEnd={handleDragEnd}
            >
              <Table className="min-w-max">
                <TableHeader>
                  <TableRow className="bg-muted/10">
                    <TableHead className="w-8">
                      <Checkbox
                        checked={filteredRows.length > 0 && filteredRows.every(r => selectedRowIds.has(r.id))}
                        onCheckedChange={checked => onSelectAllRows(filteredRows.map(r => r.id), !!checked)}
                      />
                    </TableHead>
                    <TableHead className="w-8 text-center">#</TableHead>
                  {show('foto') && <TableHead className="w-24">Foto</TableHead>}

                  <FilterableHeader col="line" label="Linea" type="text" {...sortProps} {...filterProps} filterValue={columnFilters.line} />

                  {show('article') && (
                    <FilterableHeader col="article" label="Articolo" type="text" {...sortProps} {...filterProps} filterValue={columnFilters.article} allowNone />
                  )}

                  {show('gender') && (
                    <FilterableHeader col="gender" label="Gender" type="enum" {...sortProps} {...filterProps} filterValue={columnFilters.gender} options={GENDER_OPTIONS} />
                  )}
                  {show('supplier') && (
                    <FilterableHeader col="supplier" label="Fornitore" type="text" {...sortProps} {...filterProps} filterValue={columnFilters.supplier} className="w-36" />
                  )}
                  {show('productCategory') && (
                    <FilterableHeader col="productCategory" label="Categoria" type="enum" {...sortProps} {...filterProps} filterValue={columnFilters.productCategory} options={catalogItems('productCategory')} />
                  )}
                  {show('strategy') && (
                    <FilterableHeader col="strategy" label="Strategy" type="enum" {...sortProps} {...filterProps} filterValue={columnFilters.strategy} options={catalogItems('strategy')} allowNone />
                  )}
                  {show('status') && (
                    <FilterableHeader col="status" label="Status" type="enum" {...sortProps} {...filterProps} filterValue={columnFilters.status} options={catalogItems('lineStatus')} />
                  )}
                  {show('styleStatus') && (
                    <FilterableHeader col="styleStatus" label="Style St." type="enum" {...sortProps} {...filterProps} filterValue={columnFilters.styleStatus} options={catalogItems('styleStatus')} allowNone />
                  )}
                  {show('progress') && (
                    <FilterableHeader col="progress" label="Fase" type="enum" {...sortProps} {...filterProps} filterValue={columnFilters.progress} options={phaseOptions} allowNone />
                  )}
                  {show('designer') && (
                    <FilterableHeader col="designer" label="Designer" type="text" {...sortProps} {...filterProps} filterValue={columnFilters.designer} />
                  )}
                  {show('pricePositioning') && (
                    <FilterableHeader col="pricePositioning" label="Posizionamento" type="enum" {...sortProps} {...filterProps} filterValue={columnFilters.pricePositioning} options={catalogItems('pricePositioning')} allowNone />
                  )}

                  <FilterableHeader col="skuForecast" label="SKU" type="number" {...sortProps} {...filterProps} filterValue={columnFilters.skuForecast} className="text-right" />

                  {show('qtyForecast') && (
                    <FilterableHeader col="qtyForecast" label="Qty" type="number" {...sortProps} {...filterProps} filterValue={columnFilters.qtyForecast} className="text-right" />
                  )}
                  {show('margin') && (
                    <FilterableHeader col="margin" label="Mrg %" type="number" {...sortProps} {...filterProps} filterValue={columnFilters.margin} operator={columnFilterOperators.margin ?? 'gte'} {...operatorProps} className="text-right w-20 whitespace-nowrap" />
                  )}
                  <TableHead className="w-24" />
                </TableRow>
              </TableHeader>
                <SortableContext
                  items={localRowOrder}
                  strategy={verticalListSortingStrategy}
                  disabled={!isDndMode || !canUpdate}
                >
                  <TableBody>
                    {filteredRows.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={20} className="py-8 text-center text-sm text-muted-foreground">
                          {hasActiveFilters || hasCriticalityFilter
                            ? 'Nessuna riga corrisponde ai filtri applicati.'
                            : 'Nessuna riga corrisponde alla ricerca.'}
                        </TableCell>
                      </TableRow>
                    )}
                    {filteredRows.map((row, idx) => {
                      const rowPhase = row.phaseId ? phaseById.get(row.phaseId) : null;

                      return (
                        <SortableRow
                          key={row.id}
                          id={row.id}
                          disabled={!isDndMode || !canUpdate}
                          onClick={() => onEditRow(row)}
                        >
                          {(listeners) => (<>
                            <TableCell className="w-8" onClick={e => e.stopPropagation()}>
                              <Checkbox
                                checked={selectedRowIds.has(row.id)}
                                onCheckedChange={() => onToggleRowSelection(row.id)}
                              />
                            </TableCell>
                            <TableCell className="text-center text-xs text-muted-foreground w-8">
                              {isDndMode && canUpdate ? (
                                <DragHandle listeners={listeners} />
                              ) : hasActiveFilters ? (
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <span>{idx + 1}</span>
                                  </TooltipTrigger>
                                  <TooltipContent>Disattiva ordinamento per usare drag-and-drop</TooltipContent>
                                </Tooltip>
                              ) : (
                                <span>{idx + 1}</span>
                              )}
                            </TableCell>
                      {show('foto') && (
                        <TableCell className="py-1 px-2">
                          {row.pictureUrl ? (
                            <RowPhoto src={row.pictureUrl} alt={row.line} />
                          ) : (
                            <div className="h-[88px] w-[110px] rounded border border-dashed flex items-center justify-center bg-muted/30"> {/* 88x110px: matches RowPhoto's placeholder size, see comment there */}
                              <ImageIcon className="h-4 w-4 text-muted-foreground" />
                            </div>
                          )}
                        </TableCell>
                      )}
                      <TableCell className="font-medium text-sm">{row.line}</TableCell>
                      {show('article') && (
                        <TableCell className="text-sm text-muted-foreground">{row.article ?? '—'}</TableCell>
                      )}
                      {show('gender') && (
                        <TableCell className="text-sm text-muted-foreground">{row.gender}</TableCell>
                      )}
                      {show('supplier') && (
                        <TableCell className="w-36 text-sm text-muted-foreground">
                          <span className="block truncate">
                            {resolveVendorName(row.vendor, '—')}
                          </span>
                        </TableCell>
                      )}
                      {show('productCategory') && (
                        <TableCell className="text-sm text-muted-foreground">{catalogLabel('productCategory', row.productCategory)}</TableCell>
                      )}
                      {show('strategy') && (
                        <TableCell>
                          {row.strategy && (
                            <Badge variant="outline" className="text-xs">
                              {catalogLabel('strategy', row.strategy)}
                            </Badge>
                          )}
                        </TableCell>
                      )}
                      {show('status') && (
                        <TableCell>
                          <Badge variant="outline" className="text-xs">
                            {catalogLabel('lineStatus', row.status)}
                          </Badge>
                        </TableCell>
                      )}
                      {show('styleStatus') && (
                        <TableCell>
                          {row.styleStatus && (
                            <Badge variant="outline" className="text-xs">
                              {catalogLabel('styleStatus', row.styleStatus)}
                            </Badge>
                          )}
                        </TableCell>
                      )}
                      {show('progress') && (
                        <TableCell>
                          <div className="flex flex-col items-start gap-0.5">
                            {rowPhase && <PhaseBadge label={markedLabel('phase', rowPhase)} color={rowPhase.color} />}
                            {(() => {
                              const criticality = criticalityByRowId.get(row.id);
                              if (!criticality) return null;
                              return (
                                <CriticalityBandBadge
                                  band={criticality.band}
                                  tooltip={criticality.state === 'completed'
                                    ? formatCompletionTooltip(criticality)
                                    : formatCriticalityTooltip(criticality)}
                                  className="text-[10px] px-1.5 py-0" // below Tailwind's text-xs (12px) floor; dense criticality badge
                                />
                              );
                            })()}
                          </div>
                        </TableCell>
                      )}
                      {show('designer') && (
                        <TableCell className="text-sm text-muted-foreground">{row.designer}</TableCell>
                      )}
                      {show('pricePositioning') && (
                        <TableCell>
                          {row.pricePositioning && (
                            <Badge variant="outline" className="text-xs">{catalogLabel('pricePositioning', row.pricePositioning)}</Badge>
                          )}
                        </TableCell>
                      )}
                      <TableCell className="text-right font-medium tabular-nums text-sm">
                        {row.skuForecast}
                      </TableCell>
                      {show('qtyForecast') && (
                        <TableCell className="text-right tabular-nums text-sm text-muted-foreground">
                          {row.qtyForecast}
                        </TableCell>
                      )}
                      {show('margin') && (
                        <TableCell className="text-right tabular-nums text-sm w-20">
                          {(() => {
                            const m = computeRowMargin(row, parameterSets);
                            if (!m) return <span className="text-muted-foreground/40">—</span>;
                            return (
                              <span className={MARGIN_STATUS_TEXT_CLASS[m.marginStatus]}>
                                {formatMarginPct(m.margin)}
                              </span>
                            );
                          })()}
                        </TableCell>
                      )}
                      <TableCell onClick={e => e.stopPropagation()}>
                        <div className="flex items-center justify-end gap-1">
                          {(() => {
                            const filledNotes = NOTE_FIELDS.filter(f => !!row[f.key]);
                            if (filledNotes.length === 0) return null;
                            return (
                              <Popover>
                                <PopoverTrigger asChild>
                                  <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-foreground">
                                    <FileText className="h-3.5 w-3.5" />
                                  </Button>
                                </PopoverTrigger>
                                <PopoverContent align="end" className="w-72 p-3">
                                  <p className="text-xs font-medium text-muted-foreground mb-2">Note — {row.line}</p>
                                  <div className="space-y-2">
                                    {filledNotes.map(f => (
                                      <div key={f.key}>
                                        <p className="text-xs font-medium">{f.label}</p>
                                        <p className="text-sm text-muted-foreground whitespace-pre-wrap">{row[f.key] as string}</p>
                                      </div>
                                    ))}
                                  </div>
                                </PopoverContent>
                              </Popover>
                            );
                          })()}
                          {/* Both stay visible without the permission, disabled with an
                              explanation — the pattern CLAUDE.md prescribes for table actions.
                              Duplicate used to disappear entirely, which left a viewer no way to
                              learn the action exists. */}
                          <PermissionButton
                            hasPermission={canUpdate}
                            tooltip="Non hai i permessi per duplicare righe"
                            infoTooltip="Duplica"
                            variant="ghost"
                            size="sm"
                            disabled={isDuplicatingRow}
                            onClick={() => onDuplicateRow(row)}
                          >
                            <Copy className="h-3.5 w-3.5" />
                          </PermissionButton>
                          <PermissionButton
                            hasPermission={canUpdate}
                            tooltip="Non hai i permessi per eliminare righe"
                            infoTooltip="Elimina"
                            variant="ghost"
                            size="sm"
                            className="text-destructive hover:text-destructive"
                            onClick={() => setDeleteRow(row)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </PermissionButton>
                        </div>
                      </TableCell>
                          </>)}
                        </SortableRow>
                      );
                    })}
                  </TableBody>
                </SortableContext>
              </Table>
              <DragOverlay>
                {draggingId && (() => {
                  const dragRow = group.rows.find(r => r.id === draggingId);
                  if (!dragRow) return null;
                  return (
                    <table className="w-full">
                      <tbody>
                        <tr className="bg-background border shadow-lg">
                          <td className="px-4 py-2 text-sm font-medium">{dragRow.line}</td>
                        </tr>
                      </tbody>
                    </table>
                  );
                })()}
              </DragOverlay>
            </DndContext>
          )}
        </div>
      )}

      <ConfirmDialog
        open={!!deleteRow}
        onOpenChange={open => { if (!open) setDeleteRow(null); }}
        title="Elimina riga"
        description={`Sei sicuro di voler eliminare la riga "${deleteRow?.line}"? Questa operazione è irreversibile.`}
        confirmText="Elimina"
        cancelText="Annulla"
        actionType="delete"
        onConfirm={() => {
          if (deleteRow) onDeleteRow(deleteRow.id, deleteRow.line);
          setDeleteRow(null);
        }}
        isLoading={isDeletingRow}
      />

      <ConfirmDialog
        open={deleteGroupConfirm}
        onOpenChange={setDeleteGroupConfirm}
        title="Elimina gruppo"
        description={`Sei sicuro di voler eliminare il gruppo "${group.name}" e tutte le sue righe (${group.rows.length})? Questa operazione è irreversibile.`}
        confirmText="Elimina"
        cancelText="Annulla"
        actionType="delete"
        onConfirm={() => {
          onDeleteGroup(group.id, group.name);
          setDeleteGroupConfirm(false);
        }}
      />
    </div>
  );
}
