/**
 * One chart series key per distinct value, by position (`series_0`, `series_1`, …). A key becomes a
 * CSS variable (`--color-<key>`), so it must be an identifier; a slug of the value is not one-to-one
 * ("PREMIUM+" and "PREMIUM-" both slug to `premium_`, #111).
 */
export function chartSeriesKeys(values: readonly string[]): Map<string, string> {
  const keys = new Map<string, string>();
  for (const value of values) {
    if (!keys.has(value)) keys.set(value, `series_${keys.size}`);
  }
  return keys;
}
