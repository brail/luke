'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { Plus, Trash2, Star } from 'lucide-react';
import React, { useState } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';

import type { RouterOutputs } from '@luke/api';
import {
  MerchandisingSpecsheetInputSchema,
  SPECSHEET_COMPONENT_SECTIONS,
  type SpecsheetComponentSection,
  buildSpecsheetImageUploadUrl,
} from '@luke/core';

import { ConfirmDialog } from '../../../../../components/ConfirmDialog';
import { StoredImage } from '../../../../../components/StoredImage';
import { Badge } from '../../../../../components/ui/badge';
import { Button } from '../../../../../components/ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../../../../components/ui/collapsible';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../../../../components/ui/dialog';
import { FileDropZone } from '../../../../../components/ui/file-drop-zone';
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
} from '../../../../../components/ui/form';
import { Input } from '../../../../../components/ui/input';
import { useStorageUpload } from '../../../../../hooks/useStorageUpload';
import { trpc } from '../../../../../lib/trpc';
import { getTrpcErrorMessage } from '../../../../../lib/trpcErrorMessages';
import { cn } from '../../../../../lib/utils';

type MerchandisingRow = RouterOutputs['merchandisingPlan']['listRows'][number];

const SECTION_LABELS: Record<SpecsheetComponentSection, string> = {
  UPPER: 'Upper',
  LINING: 'Lining',
  ACCESSORIES: 'Accessories',
  SOLE: 'Sole',
  OTHER: 'Altro',
};

interface EditableComponent {
  id?: string;
  partNumber: string;
  component: string;
  material: string;
  color: string;
  pantoneNotes: string;
  order: number;
  section: SpecsheetComponentSection;
}

interface SpecsheetHeaderFormData {
  madeIn: string;
  supplierName: string;
  notes: string;
}

/**
 * The three header fields, taken from the specsheet input. Core marks them optional and nullable;
 * the form holds plain strings so the inputs stay controlled, and maps empties back to null on
 * submit. Declared rather than inferred so the narrowing is not at the mercy of `.extend()`
 * inference through the composed schema.
 */
const SpecsheetHeaderFormSchema: z.ZodType<SpecsheetHeaderFormData, SpecsheetHeaderFormData> =
  MerchandisingSpecsheetInputSchema.extend({
    madeIn: z.string(),
    supplierName: z.string(),
    notes: z.string(),
  });

const EMPTY_HEADER: SpecsheetHeaderFormData = { madeIn: '', supplierName: '', notes: '' };

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  row: MerchandisingRow;
  canUpdate: boolean;
  onSaved: () => void;
}

/**
 * Modal for managing the specsheet of a merchandising plan row.
 *
 * Groups components by `SpecsheetComponentSection` (UPPER, SOLE, LINING, …).
 * Supports adding, editing, reordering, and deleting components, as well as
 * photo upload per component. Mutations are gated by `canUpdate`.
 *
 * @param row - The merchandising row whose specsheet is being edited.
 * @param onSaved - Called after any successful mutation to trigger a parent refetch.
 */
export function SpecsheetModal({ open, onOpenChange, row, canUpdate, onSaved }: Props) {
  const utils = trpc.useUtils();

  const { data: specsheet } = trpc.merchandisingPlan.getSpecsheet.useQuery(
    { rowId: row.id },
    { enabled: open }
  );

  // Header state
  const form = useForm<SpecsheetHeaderFormData>({
    resolver: zodResolver(SpecsheetHeaderFormSchema),
    defaultValues: EMPTY_HEADER,
    // Filled when the specsheet arrives, and again only if its stored values change.
    values: specsheet ? {
      madeIn: specsheet.madeIn ?? '',
      supplierName: specsheet.supplierName ?? '',
      notes: specsheet.notes ?? '',
    } : undefined,
  });

  // Components state (flat list, grouped by section at render time)
  const [components, setComponents] = useState<EditableComponent[]>([]);

  // Sections collapsed state
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  // The image whose deletion awaits confirmation: it cannot be undone (#303).
  const [deletingImageId, setDeletingImageId] = useState<string | null>(null);

  const { upload: uploadImage, isUploading: uploadingImage } = useStorageUpload({
    url: specsheet ? buildSpecsheetImageUploadUrl(specsheet.id) : '',
  });

  // The stored components, when they change: an image added or removed reads the specsheet again with
  // the same ones (structural sharing keeps their array), and must not undo the edits.
  const [loadedComponents, setLoadedComponents] = useState<NonNullable<typeof specsheet>['components']>();
  if (specsheet && specsheet.components !== loadedComponents) {
    setLoadedComponents(specsheet.components);
    setComponents(
      specsheet.components.map(c => ({
        id: c.id,
        partNumber: c.partNumber ?? '',
        component: c.component,
        material: c.material ?? '',
        color: c.color ?? '',
        pantoneNotes: c.pantoneNotes ?? '',
        order: c.order,
        section: c.section as SpecsheetComponentSection,
      }))
    );
  }

  const upsertSpecsheetMutation = trpc.merchandisingPlan.upsertSpecsheet.useMutation({
    onError: (err: unknown) => toast.error(getTrpcErrorMessage(err)),
  });

  const upsertComponentsMutation = trpc.merchandisingPlan.upsertComponents.useMutation({
    onError: (err: unknown) => toast.error(getTrpcErrorMessage(err)),
  });

  const setDefaultImageMutation = trpc.merchandisingPlan.setDefaultImage.useMutation({
    onSuccess: () => utils.merchandisingPlan.getSpecsheet.invalidate({ rowId: row.id }),
    onError: (err: unknown) => toast.error(getTrpcErrorMessage(err)),
  });

  const deleteImageMutation = trpc.merchandisingPlan.deleteImage.useMutation({
    onSuccess: () => {
      utils.merchandisingPlan.getSpecsheet.invalidate({ rowId: row.id });
      onSaved();
    },
    onError: (err: unknown) => toast.error(getTrpcErrorMessage(err)),
  });
  // One image action at a time: a default set on an image being deleted only races its removal.
  const imageActionPending = setDefaultImageMutation.isPending || deleteImageMutation.isPending;

  // `component` is the one required field on a BOM row (MerchandisingComponentInputSchema), and
  // nothing here used to check it: an unnamed row reached the server and the whole batch came back
  // rejected with a raw validation error.
  const unnamedComponents = components.filter(c => !c.component.trim()).length;

  const handleSave = async (header: SpecsheetHeaderFormData) => {
    if (unnamedComponents > 0) {
      toast.error(
        unnamedComponents === 1
          ? 'Un componente non ha un nome — compilalo prima di salvare'
          : `${unnamedComponents} componenti non hanno un nome — compilali prima di salvare`
      );
      return;
    }

    try {
      // 1. Upsert specsheet header
      const ss = await upsertSpecsheetMutation.mutateAsync({
        rowId: row.id,
        madeIn: header.madeIn || null,
        supplierName: header.supplierName || null,
        notes: header.notes || null,
      });

      // 2. Replace the components
      await upsertComponentsMutation.mutateAsync({
        specsheetId: ss.id,
        components: components.map((c, i) => ({
          section: c.section,
          partNumber: c.partNumber || null,
          component: c.component,
          material: c.material || null,
          color: c.color || null,
          pantoneNotes: c.pantoneNotes || null,
          order: i,
        })),
      });
    } catch {
      return; // Each mutation's `onError` has said why; the dialog keeps what was typed.
    }

    toast.success('Specsheet salvata');
    utils.merchandisingPlan.getSpecsheet.invalidate({ rowId: row.id });
    onSaved();
    onOpenChange(false);
  };

  const addComponent = (section: SpecsheetComponentSection) => {
    const sectionComponents = components.filter(c => c.section === section);
    setComponents(prev => [
      ...prev,
      {
        partNumber: '',
        component: '',
        material: '',
        color: '',
        pantoneNotes: '',
        order: sectionComponents.length,
        section,
      },
    ]);
  };

  const removeComponent = (index: number) => {
    setComponents(prev => prev.filter((_, i) => i !== index));
  };

  const updateComponent = (index: number, field: keyof EditableComponent, value: string) => {
    setComponents(prev =>
      prev.map((c, i) => (i === index ? { ...c, [field]: value } : c))
    );
  };

  const handleImageUpload = async (file: File) => {
    if (!specsheet) return;
    try {
      await uploadImage(file);
      utils.merchandisingPlan.getSpecsheet.invalidate({ rowId: row.id });
      onSaved();
      toast.success('Immagine caricata');
    } catch (err: unknown) {
      toast.error(getTrpcErrorMessage(err));
    }
  };

  const isSaving =
    upsertSpecsheetMutation.isPending || upsertComponentsMutation.isPending;

  // Raggruppa componenti per section
  const componentsBySection = SPECSHEET_COMPONENT_SECTIONS.reduce(
    (acc, section) => {
      acc[section] = components
        .map((c, originalIndex) => ({ ...c, originalIndex }))
        .filter(c => c.section === section);
      return acc;
    },
    {} as Record<SpecsheetComponentSection, (EditableComponent & { originalIndex: number })[]>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-5xl max-h-[90vh] flex flex-col overflow-hidden p-0"> {/* vh: no Tailwind scale equivalent for viewport-relative height */}
        {/* Fixed header */}
        <DialogHeader className="px-6 pt-6 pb-4 border-b shrink-0">
          <DialogTitle className="text-base">
            <span className="font-mono">{row.articleCode}</span>
            {' · '}
            <span>{row.styleDescription}</span>
            {' · '}
            <span className="text-muted-foreground">
              {row.colorCode} {row.colorDescription}
            </span>
          </DialogTitle>
          <p className="text-xs text-muted-foreground mt-1">
            {row.productCategory}
            {row.pricingParameterSet && ` · ${row.pricingParameterSet.name}`}
          </p>
        </DialogHeader>

        <Form {...form}>
          {/* flex, not the usual grid: this DialogContent overrides its own layout with
              `flex flex-col overflow-hidden p-0`, and the form has to stay transparent to it. */}
          <form onSubmit={form.handleSubmit(handleSave)} className="flex min-h-0 flex-1 flex-col">
        {/* Scrollable body */}
        <div className="flex-1 overflow-y-auto">
          {/* Footer info + general notes */}
          <div className="px-6 py-4 border-b grid grid-cols-3 gap-3">
            <FormField
              control={form.control}
              name="madeIn"
              render={({ field }) => (
                <FormItem className="space-y-1">
                  <FormLabel className="text-xs">Made In</FormLabel>
                  <FormControl>
                    <Input
                      placeholder="es. Italy"
                      disabled={!canUpdate || isSaving}
                      className="h-8 text-sm"
                      {...field}
                    />
                  </FormControl>
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="supplierName"
              render={({ field }) => (
                <FormItem className="space-y-1">
                  <FormLabel className="text-xs">Fornitore</FormLabel>
                  <FormControl>
                    <Input disabled={!canUpdate || isSaving} className="h-8 text-sm" {...field} />
                  </FormControl>
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="notes"
              render={({ field }) => (
                <FormItem className="space-y-1">
                  <FormLabel className="text-xs">Note specsheet</FormLabel>
                  <FormControl>
                    <Input disabled={!canUpdate || isSaving} className="h-8 text-sm" {...field} />
                  </FormControl>
                </FormItem>
              )}
            />
          </div>

          {/* Columns: Gallery | BOM */}
          <div className="grid grid-cols-[280px_1fr] divide-x">
            {/* Image gallery */}
            <div className="p-4 space-y-3">
              <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
                Immagini
              </p>

              {specsheet && specsheet.images.length > 0 ? (
                <div className="space-y-2">
                  {specsheet.images.map(img => (
                    <div key={img.id} className="relative group rounded-md overflow-hidden border">
                      <StoredImage
                        src={img.url ?? ''}
                        alt={img.caption ?? ''}
                        className="w-full object-cover max-h-40"
                      />
                      <div className="absolute top-1 right-1 flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                        {!img.isDefault && canUpdate && (
                          <button
                            type="button"
                            title="Imposta come default"
                            onClick={() => setDefaultImageMutation.mutate({ id: img.id })}
                            disabled={imageActionPending}
                            className="bg-background/90 rounded p-1 hover:bg-background"
                          >
                            <Star className="h-3 w-3" />
                          </button>
                        )}
                        {canUpdate && (
                          <button
                            type="button"
                            title="Elimina immagine"
                            onClick={() => setDeletingImageId(img.id)}
                            disabled={imageActionPending}
                            className="bg-background/90 rounded p-1 hover:bg-background text-destructive"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                      {img.isDefault && (
                        <div className="absolute top-1 left-1">
                          <Badge variant="default" className="text-xs py-0 px-1">
                            <Star className="h-2.5 w-2.5 mr-0.5" />
                            Default
                          </Badge>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">Nessuna immagine</p>
              )}

              {canUpdate && specsheet && (
                <FileDropZone
                  onFile={handleImageUpload}
                  accept={['image/png', 'image/jpeg', 'image/webp']}
                  maxSizeMB={10}
                  disabled={uploadingImage}
                  className="w-full rounded-md border border-dashed py-2 text-center text-sm text-muted-foreground hover:border-primary/50 hover:bg-muted/30"
                >
                  {uploadingImage ? 'Caricamento…' : "Trascina qui un'immagine"}
                </FileDropZone>
              )}

              {!specsheet && canUpdate && (
                <p className="text-xs text-muted-foreground">
                  Salva prima la specsheet per abilitare l&apos;upload immagini.
                </p>
              )}
            </div>

            {/* BOM by section */}
            <div className="p-4 space-y-2 overflow-y-auto">
              <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
                BOM
              </p>

              {SPECSHEET_COMPONENT_SECTIONS.map(section => {
                const sectionComponents = componentsBySection[section];
                const isOpen = !collapsed[section];

                return (
                  <Collapsible
                    key={section}
                    open={isOpen}
                    onOpenChange={open =>
                      setCollapsed(prev => ({ ...prev, [section]: !open }))
                    }
                  >
                    <div className="border rounded-md">
                      <CollapsibleTrigger className="w-full flex items-center justify-between px-3 py-2 text-sm font-medium hover:bg-muted/50 rounded-md">
                        <div className="flex items-center gap-2">
                          <span>{SECTION_LABELS[section]}</span>
                          <Badge variant="secondary" className="text-xs">
                            {sectionComponents.length}
                          </Badge>
                        </div>
                        <span className="text-muted-foreground text-xs">
                          {isOpen ? '▲' : '▼'}
                        </span>
                      </CollapsibleTrigger>

                      <CollapsibleContent>
                        <div className="border-t">
                          {sectionComponents.length > 0 && (
                            <div className="overflow-x-auto">
                              <table className="w-full text-xs">
                                <thead>
                                  <tr className="border-b bg-muted/30">
                                    <th className="text-left px-2 py-1 font-medium w-12">Part</th>
                                    <th className="text-left px-2 py-1 font-medium">Component *</th>
                                    <th className="text-left px-2 py-1 font-medium">Material</th>
                                    <th className="text-left px-2 py-1 font-medium">Color</th>
                                    <th className="text-left px-2 py-1 font-medium">Pantone</th>
                                    {canUpdate && <th className="w-8" />}
                                  </tr>
                                </thead>
                                <tbody>
                                  {sectionComponents.map(c => (
                                    <tr key={c.originalIndex} className="border-b last:border-0">
                                      <td className="px-1 py-0.5">
                                        <Input
                                          className="h-6 text-xs px-1"
                                          value={c.partNumber}
                                          onChange={e =>
                                            updateComponent(c.originalIndex, 'partNumber', e.target.value)
                                          }
                                          disabled={!canUpdate}
                                        />
                                      </td>
                                      <td className="px-1 py-0.5">
                                        <Input
                                          // 120px: readable minimum width for a free-text specsheet component name; no exact scale match
                                          className={cn(
                                            'h-6 text-xs px-1 min-w-[120px]',
                                            !c.component.trim() && 'border-destructive'
                                          )}
                                          value={c.component}
                                          onChange={e =>
                                            updateComponent(c.originalIndex, 'component', e.target.value)
                                          }
                                          aria-invalid={!c.component.trim()}
                                          title={!c.component.trim() ? 'Il nome del componente è obbligatorio' : undefined}
                                          disabled={!canUpdate}
                                        />
                                      </td>
                                      <td className="px-1 py-0.5">
                                        <Input
                                          className="h-6 text-xs px-1"
                                          value={c.material}
                                          onChange={e =>
                                            updateComponent(c.originalIndex, 'material', e.target.value)
                                          }
                                          disabled={!canUpdate}
                                        />
                                      </td>
                                      <td className="px-1 py-0.5">
                                        <Input
                                          className="h-6 text-xs px-1"
                                          value={c.color}
                                          onChange={e =>
                                            updateComponent(c.originalIndex, 'color', e.target.value)
                                          }
                                          disabled={!canUpdate}
                                        />
                                      </td>
                                      <td className="px-1 py-0.5">
                                        <Input
                                          className="h-6 text-xs px-1"
                                          value={c.pantoneNotes}
                                          onChange={e =>
                                            updateComponent(c.originalIndex, 'pantoneNotes', e.target.value)
                                          }
                                          disabled={!canUpdate}
                                        />
                                      </td>
                                      {canUpdate && (
                                        <td className="px-1 py-0.5">
                                          <button
                                            type="button"
                                            onClick={() => removeComponent(c.originalIndex)}
                                            className="text-destructive hover:text-destructive/80"
                                          >
                                            <Trash2 className="h-3 w-3" />
                                          </button>
                                        </td>
                                      )}
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          )}

                          {canUpdate && (
                            <div className="px-3 py-2">
                              <button
                                type="button"
                                onClick={() => addComponent(section)}
                                className="text-xs text-primary flex items-center gap-1 hover:underline"
                              >
                                <Plus className="h-3 w-3" />
                                Aggiungi componente
                              </button>
                            </div>
                          )}
                        </div>
                      </CollapsibleContent>
                    </div>
                  </Collapsible>
                );
              })}
            </div>
          </div>
        </div>

        {/* Fixed footer */}
        <DialogFooter className="px-6 py-4 border-t shrink-0">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={isSaving}>
            Annulla
          </Button>
          {canUpdate && (
            <Button type="submit" disabled={isSaving}>
              {isSaving ? 'Salvataggio…' : 'Salva'}
            </Button>
          )}
        </DialogFooter>
          </form>
        </Form>

        {/* Outside the header form; rendered in its own portal, nested over this dialog. */}
        <ConfirmDialog
          open={!!deletingImageId}
          onOpenChange={next => { if (!next) setDeletingImageId(null); }}
          title="Elimina immagine"
          description="Sei sicuro di voler eliminare questa immagine della specsheet? L'operazione è irreversibile."
          confirmText="Elimina"
          cancelText="Annulla"
          actionType="delete"
          onConfirm={() => { if (deletingImageId) deleteImageMutation.mutate({ id: deletingImageId }); }}
          isLoading={deleteImageMutation.isPending}
        />
      </DialogContent>
    </Dialog>
  );
}
