'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { Calculator } from 'lucide-react';
import { useState } from 'react';
import { type Control, type FieldPathByValue, useForm, useWatch } from 'react-hook-form';

import {
  calculateCompanyMultiplier,
  formatCompanyMultiplier,
  PricingParameterSetInputSchema,
  type PricingParameterSetInput,
  PRICING_CURRENCIES,
} from '@luke/core';

import { DecimalInput } from '../../../../../components/DecimalInput';
import { Badge } from '../../../../../components/ui/badge';
import { Button } from '../../../../../components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../../../../components/ui/dialog';
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '../../../../../components/ui/form';
import { Input } from '../../../../../components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../../../../components/ui/select';
import { Switch } from '../../../../../components/ui/switch';

interface ParameterSetDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialData?: PricingParameterSetInput & { id?: string; isDefault?: boolean };
  onSubmit: (data: PricingParameterSetInput, makeDefault?: boolean) => void;
  isLoading?: boolean;
  mode: 'create' | 'edit';
}

/**
 * Dialog for creating or editing a pricing parameter set.
 *
 * All fields are validated by `PricingParameterSetInputSchema`. Currencies are limited to
 * `PRICING_CURRENCIES`. The company multiplier is computed live from the optimal margin.
 *
 * The form is mounted once per opening and reads `initialData` only then: a parent re-render (the
 * session refetch when the tab regains focus) passes an equal but new object, and must not reset
 * what is being typed.
 *
 * @param props.initialData - Pre-filled values in edit mode.
 * @param props.onSubmit - Called with validated data and optional makeDefault flag.
 * @param props.mode - Controls dialog title and whether `isDefault` toggle is shown.
 */
export function ParameterSetDialog(props: ParameterSetDialogProps) {
  return props.open ? <ParameterSetForm {...props} /> : null;
}

const COST_FIELDS = [
  { name: 'qualityControlPercent', label: 'Controllo Qualità (%)', placeholder: 'es. 5' },
  { name: 'transportInsuranceCost', label: 'Trasporto + Assicurazione', placeholder: 'es. 2.50' },
  { name: 'duty', label: 'Dazio (%)', placeholder: 'es. 12' },
  { name: 'exchangeRate', label: 'Tasso di Cambio', placeholder: 'es. 1.07' },
  { name: 'italyAccessoryCosts', label: 'Costi Accessori Italia', placeholder: 'es. 0.30' },
  { name: 'tools', label: 'Stampi', placeholder: 'es. 1.00' },
] as const;

const MARGIN_FIELDS = [
  { name: 'retailMultiplier', label: 'Moltiplicatore Retail', placeholder: 'es. 2.50' },
  { name: 'optimalMargin', label: 'Margine Ottimale (%)', placeholder: 'es. 50' },
] as const;

/** One decimal parameter. */
function DecimalField({ control, name, label, placeholder, disabled }: {
  control: Control<PricingParameterSetInput>;
  name: FieldPathByValue<PricingParameterSetInput, number>;
  label: string;
  placeholder: string;
  disabled: boolean;
}) {
  return (
    <FormField
      control={control}
      name={name}
      render={({ field }) => (
        <FormItem>
          <FormLabel>{label}</FormLabel>
          <FormControl>
            <DecimalInput {...field} onValueChange={field.onChange} placeholder={placeholder} disabled={disabled} />
          </FormControl>
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

function ParameterSetForm({
  onOpenChange,
  initialData,
  onSubmit,
  isLoading = false,
  mode,
}: ParameterSetDialogProps) {
  const [makeDefault, setMakeDefault] = useState(initialData?.isDefault ?? false);

  const form = useForm<PricingParameterSetInput>({
    resolver: zodResolver(PricingParameterSetInputSchema),
    defaultValues: initialData ?? {
      name: '',
      countryCode: '',
    },
  });

  // Compute companyMultiplier live, over the range the schema accepts (0 included, as the panel
  // shows it); 0 only while the margin being typed is outside it or emptied (`null`).
  const optimalMargin = useWatch({ control: form.control, name: 'optimalMargin' });
  const companyMultiplier =
    optimalMargin != null && optimalMargin >= 0 && optimalMargin < 100
      ? calculateCompanyMultiplier(optimalMargin)
      : 0;

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[90vh] p-0 gap-0 flex flex-col"> {/* vh: no Tailwind scale equivalent for viewport-relative height */}
        <DialogHeader className="px-6 py-4 border-b shrink-0">
          <DialogTitle className="flex items-center gap-2">
            <Calculator className="h-5 w-5" />
            {mode === 'create'
              ? 'Nuova variante parametri'
              : 'Modifica parametri'}
          </DialogTitle>
        </DialogHeader>

        <Form {...form}>
          <form onSubmit={form.handleSubmit(data => onSubmit(data, makeDefault))} className="flex flex-col flex-1 min-h-0">
          <div className="flex-1 min-h-0 overflow-y-auto px-6 py-4 space-y-6">
            {/* Variant name + Country Code */}
            <div className="grid grid-cols-2 gap-4">
              <FormField
                control={form.control}
                name="name"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Nome variante *</FormLabel>
                    <FormControl>
                      <Input
                        placeholder="es. Pelle, Non Pelle, Tunisia..."
                        disabled={isLoading}
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="countryCode"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Paese di produzione *</FormLabel>
                    <FormControl>
                      <Input
                        placeholder="es. IT, CN, TR"
                        maxLength={2}
                        disabled={isLoading}
                        {...field}
                        value={field.value ?? ''}
                        onChange={e =>
                          field.onChange(e.target.value.toUpperCase())
                        }
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>

            {/* Set as default (edit only) */}
            {mode === 'edit' && (
              <div className="flex items-center justify-between rounded-md border px-4 py-3">
                <div className="space-y-0.5">
                  <p className="text-sm font-medium">Variante default</p>
                  <p className="text-xs text-muted-foreground">
                    {initialData?.isDefault
                      ? 'Questa variante è già quella di default'
                      : 'Seleziona per impostare questa variante come default'}
                  </p>
                </div>
                <Switch
                  checked={makeDefault}
                  onCheckedChange={setMakeDefault}
                  disabled={isLoading || initialData?.isDefault}
                />
              </div>
            )}

            {/* Currencies */}
            <div className="grid grid-cols-2 gap-4">
              <FormField
                control={form.control}
                name="purchaseCurrency"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Valuta acquisto</FormLabel>
                    <Select
                      onValueChange={field.onChange}
                      value={field.value}
                      disabled={isLoading}
                    >
                      <FormControl>
                        <SelectTrigger>
                          <SelectValue placeholder="Seleziona..." />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {PRICING_CURRENCIES.map(c => (
                          <SelectItem key={c} value={c}>
                            {c}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="sellingCurrency"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Valuta vendita</FormLabel>
                    <Select
                      onValueChange={field.onChange}
                      value={field.value}
                      disabled={isLoading}
                    >
                      <FormControl>
                        <SelectTrigger>
                          <SelectValue placeholder="Seleziona..." />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {PRICING_CURRENCIES.map(c => (
                          <SelectItem key={c} value={c}>
                            {c}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>

            <div className="border-t pt-4">
              <p className="text-sm font-medium text-muted-foreground mb-3">
                Costi e Tasse
              </p>
              <div className="grid grid-cols-2 gap-4">
                {COST_FIELDS.map(field => <DecimalField key={field.name} control={form.control} disabled={isLoading} {...field} />)}
              </div>
            </div>

            <div className="border-t pt-4">
              <p className="text-sm font-medium text-muted-foreground mb-3">
                Moltiplicatori e Margini
              </p>
              <div className="grid grid-cols-2 gap-4">
                {MARGIN_FIELDS.map(field => <DecimalField key={field.name} control={form.control} disabled={isLoading} {...field} />)}

                {/* Computed company multiplier (read-only) */}
                <div className="space-y-2">
                  <label className="text-sm font-medium leading-none">
                    Moltiplicatore Aziendale{' '}
                    <Badge variant="secondary" className="ml-1 text-xs">
                      calcolato
                    </Badge>
                  </label>
                  <div className="flex h-9 w-full items-center rounded-md border border-input bg-muted px-3 text-sm text-muted-foreground">
                    {companyMultiplier > 0 ? formatCompanyMultiplier(companyMultiplier) : '—'}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    = 1 / (1 − margine%)
                  </p>
                </div>
              </div>
            </div>
          </div>

            <DialogFooter className="px-6 py-4 border-t shrink-0">
              <Button
                type="button"
                variant="outline"
                onClick={() => onOpenChange(false)}
                disabled={isLoading}
              >
                Annulla
              </Button>
              <Button type="submit" disabled={isLoading}>
                {isLoading
                  ? 'Salvataggio...'
                  : mode === 'create'
                    ? 'Crea variante'
                    : 'Salva modifiche'}
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
