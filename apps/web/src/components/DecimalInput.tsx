'use client';

import { type ComponentProps, useState } from 'react';

import { Input } from './ui/input';

/** Digits with an optional decimal part, `.` or `,` as the separator. */
const DECIMAL = /^(\d+([.,]\d*)?|[.,]\d+)$/;

/** The number `text` spells: `null` when it is empty, `NaN` when it is not a decimal without a sign. */
function parseDecimal(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  return DECIMAL.test(trimmed) ? Number(trimmed.replace(',', '.')) : NaN;
}

type DecimalInputProps = Omit<ComponentProps<typeof Input>, 'value' | 'onChange' | 'type' | 'inputMode'> & {
  value: number | null | undefined;
  onValueChange: (value: number | null) => void;
};

/**
 * A field for a decimal, with `.` or `,` as the separator. A whole number takes
 * `<Input type="number">`, which in an English browser drops the comma of "0,80" and reads 80 (#356).
 *
 * It hands `onValueChange` the number typed, `null` only when it is empty, and `NaN` for a text that
 * is not a number: the caller refuses it, and a 0 where it must, so that neither passes for an empty
 * field. While it is edited it shows what was typed as long as that text spells `value`, so "0.", ","
 * and a value set from outside all show as they are (#111); a text that is no number stays after it.
 */
export function DecimalInput({ value, onValueChange, onBlur, 'aria-invalid': ariaInvalid, ...props }: DecimalInputProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const current = value ?? null;
  const stored = current === null || Number.isNaN(current) ? '' : String(current);
  const shown = draft !== null && Object.is(parseDecimal(draft), current) ? draft : stored;

  return (
    <Input
      {...props}
      type="text"
      inputMode="decimal"
      value={shown}
      aria-invalid={Number.isNaN(current) || (ariaInvalid ?? false)}
      onChange={e => {
        setDraft(e.target.value);
        onValueChange(parseDecimal(e.target.value));
      }}
      onBlur={e => {
        if (!Number.isNaN(current)) setDraft(null);
        onBlur?.(e);
      }}
    />
  );
}
