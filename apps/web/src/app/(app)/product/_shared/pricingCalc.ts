'use client';

import type { RouterOutputs } from '@luke/api';
import {
  boundedWeightedMean,
  DEFAULT_OPTIMAL_MARGIN,
  OptionalPriceSchema,
  retailMargin,
  rowMargin,
  skuWeightedAverage,
  type MarginStatus,
} from '@luke/core';

/** Pricing parameter set as returned by the router. */
export type PricingParameterSet =
  RouterOutputs['pricing']['parameterSets']['list'][number];

/** Input for computeRowMargin — compatible with CollectionRow after the quotations migration. */
export interface MarginComputeInput {
  quotations?: Array<{
    pricingParameterSetId?: string | null;
    supplierQuotation?: number | null;
    retailPrice?: number | null;
    sku?: number | null;
  }>;
  qtyForecast: number | null;
}

/** The parameter set used as the margin-target reference for aggregate (non-row) views — the
 * season's default variant, falling back to the first one, falling back to a generic default
 * when no parameter sets exist yet. */
export function getReferenceOptimalMargin(parameterSets: PricingParameterSet[]): number {
  return (parameterSets.find(p => p.isDefault) ?? parameterSets[0])?.optimalMargin ?? DEFAULT_OPTIMAL_MARGIN;
}

/**
 * A row's margin and status (`rowMargin`): the SKU-weighted margin of its priced quotations,
 * unrounded as every margin is until `formatMarginPct` shows it, and the worst of their statuses,
 * each against its own parameter set's target — the layout PDF uses the same function.
 */
export function computeRowMargin(
  row: MarginComputeInput,
  parameterSets: PricingParameterSet[]
): { margin: number; isAboveTarget: boolean; marginStatus: MarginStatus } | null {
  const priced: Array<{ margin: number; optimalMargin: number; sku: number | null }> = [];
  for (const q of row.quotations ?? []) {
    if (!q?.pricingParameterSetId || !q?.supplierQuotation || !q?.retailPrice) continue;
    if (q.supplierQuotation <= 0 || q.retailPrice <= 0) continue;
    const ps = parameterSets.find(p => p.id === q.pricingParameterSetId);
    if (!ps) continue;
    priced.push({ margin: retailMargin(q.supplierQuotation, q.retailPrice, ps), optimalMargin: ps.optimalMargin, sku: q.sku ?? null });
  }

  const result = rowMargin(priced);
  return result && { margin: result.margin, isAboveTarget: result.status === 'green', marginStatus: result.status };
}

/**
 * Quantity-weighted average margin across multiple collection rows, unrounded, bounded by the rows
 * that carry a quantity (`boundedWeightedMean`). Returns null when no such row has a computable margin.
 */
export function computeWeightedMargin(
  rows: MarginComputeInput[],
  parameterSets: PricingParameterSet[]
): number | null {
  const weighted: Array<{ value: number; weight: number }> = [];
  for (const row of rows) {
    const m = computeRowMargin(row, parameterSets);
    const qty = row.qtyForecast ?? 0;
    // A row with no quantity weighs nothing, and must not widen the mean's bound either.
    if (m && qty > 0) weighted.push({ value: m.margin, weight: qty });
  }
  return weighted.length > 0 ? boundedWeightedMean(weighted) : null;
}

/**
 * Text colour of a margin status, on the theme's status tokens: the one colour map for margins.
 * A badge or bar takes its border and fill from it with `border-current`/`bg-current`.
 */
export const MARGIN_STATUS_TEXT_CLASS: Record<MarginStatus, string> = {
  green: 'text-status-good',
  yellow: 'text-status-warning',
  red: 'text-status-critical',
};

/** Chart fill colour (recharts) — the same hues as MARGIN_STATUS_TEXT_CLASS via CSS var. */
export const MARGIN_STATUS_CHART_COLOR: Record<MarginStatus, string> = {
  green: 'hsl(var(--status-good))',
  yellow: 'hsl(var(--status-warning))',
  red: 'hsl(var(--status-critical))',
};

export const MARGIN_STATUS_LABEL: Record<MarginStatus, string> = {
  green: 'In target',
  yellow: 'Vicino al target',
  red: 'Sotto target',
};

/** Input for computeRowRetailPrice — a subset of MarginComputeInput['quotations']. */
export interface RetailPriceComputeInput {
  quotations?: Array<{
    pricingParameterSetId?: string | null;
    retailPrice?: number | null;
    sku?: number | null;
  }>;
}

/**
 * SKU-weighted average retail price across a row's quotations (arithmetic mean fallback,
 * same weighting as computeRowMargin — kept consistent for comparability between the two).
 * `currency` is the sellingCurrency of the contributing parameter set(s); 'MISTO' if a row's
 * quotations span more than one sellingCurrency (rare, but sellingCurrency is per-parameter-set).
 * Returns null when the row has no quotation with a valid retailPrice.
 */
export function computeRowRetailPrice(
  row: RetailPriceComputeInput,
  parameterSets: PricingParameterSet[]
): { retailPrice: number; currency: string } | null {
  const computed: Array<{ value: number; sku: number | null; currency: string }> = [];

  for (const q of row.quotations ?? []) {
    if (!q?.pricingParameterSetId || !q?.retailPrice || q.retailPrice <= 0) continue;
    const ps = parameterSets.find(p => p.id === q.pricingParameterSetId);
    if (!ps) continue;
    computed.push({ value: q.retailPrice, sku: q.sku ?? null, currency: ps.sellingCurrency });
  }

  if (computed.length === 0) return null;

  const avg = skuWeightedAverage(computed);
  const currencies = new Set(computed.map(m => m.currency));
  const currency = currencies.size === 1 ? computed[0].currency : 'MISTO';

  return { retailPrice: Math.round(avg * 100) / 100, currency };
}

/** Minimal vendor shape needed for display — matches the `{id, name, nickname}` select used by
 * collectionLayout.get across the app. */
export interface VendorLike {
  id: string;
  name: string;
  nickname?: string | null;
}

/** Display name for a vendor — nickname takes precedence over the official name. `fallback` is
 * returned as-is (string or null) when there's no vendor, so callers can pick what an absent
 * vendor should read as (`'—'`, `'Senza fornitore'`, `null` for search/filter matching, ...). */
export function resolveVendorName<F extends string | null>(
  vendor: VendorLike | null | undefined,
  fallback: F
): string | F {
  return vendor ? (vendor.nickname ?? vendor.name) : fallback;
}

const NO_VENDOR_KEY = '__none__';

/** Groups rows by vendor (id, or a shared sentinel key for rows with no vendor), resolving the
 * display name once per group. Callers derive their own per-group sums from `.rows`. */
export function groupRowsByVendor<T extends { vendor?: VendorLike | null }>(
  rows: T[],
  noVendorLabel = 'Senza fornitore'
): Array<{ key: string; name: string; rows: T[] }> {
  const map = new Map<string, { key: string; name: string; rows: T[] }>();
  for (const row of rows) {
    const key = row.vendor?.id ?? NO_VENDOR_KEY;
    const existing = map.get(key);
    if (existing) {
      existing.rows.push(row);
    } else {
      map.set(key, { key, name: resolveVendorName(row.vendor, noVendorLabel), rows: [row] });
    }
  }
  return Array.from(map.values());
}

/** Shared sentinel for "no pricePositioning assigned" — used by both the retail-price
 * distribution chart and the positioning×margin crosstab so the two stay in sync. */
export const UNASSIGNED_POSITIONING_KEY = '__unassigned_positioning__';

/** A price that was typed and is none: 0, or a text that is no number (`NaN`). An empty one is not refused. */
export const isRefusedPrice = (price: number | null) => !OptionalPriceSchema.safeParse(price).success;
