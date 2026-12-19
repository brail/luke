/**
 * The exports colour a margin status with the web's light-theme status tokens, copied as hex because
 * pdfmake and ExcelJS cannot read a CSS variable (`MARGIN_STATUS_EXPORT_COLORS`). This keeps the copy
 * from drifting: a token changed in `globals.css` fails here until the export palette follows (#136).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { MARGIN_STATUS_EXPORT_COLORS } from '../src/lib/export/marginColors';

const GLOBALS_CSS = fileURLToPath(new URL('../../web/src/app/globals.css', import.meta.url));

/** The light theme's value of `--<name>` (the `:root` block), as `#RRGGBB`. */
function lightToken(name: string): string {
  const css = readFileSync(GLOBALS_CSS, 'utf8');
  const root = css.slice(css.indexOf(':root'), css.indexOf('}', css.indexOf(':root')));
  const match = new RegExp(`--${name}:\\s*([\\d.]+)\\s+([\\d.]+)%\\s+([\\d.]+)%`).exec(root);
  if (!match) throw new Error(`--${name} not found in the light theme of ${GLOBALS_CSS}`);
  const [h, s, l] = match.slice(1).map(Number);
  // HSL → RGB, as CSS defines it.
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const channel = (n: number) => {
    const k = (n + h / 30) % 12;
    const value = l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(value * 255).toString(16).padStart(2, '0');
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`.toUpperCase();
}

describe('MARGIN_STATUS_EXPORT_COLORS', () => {
  it.each([
    ['green', 'status-good'],
    ['yellow', 'status-warning'],
    ['red', 'status-critical'],
  ] as const)('%s text is the light --%s token', (status, token) => {
    expect(MARGIN_STATUS_EXPORT_COLORS[status].text).toBe(lightToken(token));
  });
});
