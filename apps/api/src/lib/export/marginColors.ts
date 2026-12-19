import { roundMarginPct, type MarginStatus } from '@luke/core';

/**
 * How every export colours a margin status. The text is the web's light-theme status token
 * (`--status-good`, `--status-warning`, `--status-critical`, `apps/web/src/app/globals.css`), the fill
 * its 100-level tint. pdfmake and ExcelJS take colours, not CSS variables: this is the export side of
 * the screen's `MARGIN_STATUS_TEXT_CLASS` (`apps/web/src/app/(app)/product/_shared/pricingCalc.ts`).
 */
export const MARGIN_STATUS_EXPORT_COLORS: Record<MarginStatus, { text: string; fill: string }> = {
  green: { text: '#15803D', fill: '#DCFCE7' },
  yellow: { text: '#D97706', fill: '#FEF3C7' },
  red: { text: '#B91C1C', fill: '#FEE2E2' },
};

/** A margin fraction as a workbook cell holds it, formatted `0.0%`: the screen's one-decimal rounding, once. */
export function marginCellValue(margin: number): number {
  return roundMarginPct(margin) / 100;
}

/** An export colour as ExcelJS takes it: `#FEF3C7` → `FEF3C7`. */
export function excelColor(hex: string): string {
  return hex.slice(1);
}
