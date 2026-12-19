'use client';

import { type ComponentProps, useState } from 'react';

import { Input } from './ui/input';

/** Digits with an optional decimal part, `.` or `,` as the separator. */
const DECIMAL = /^(\d+([.,]\d*)?|[.,]\d+)$/;

/** The positive number `text` spells, or `null` (empty, zero, negative, not a number). */
function parsePositive(text: string): number | null {
  const trimmed = text.trim();
  if (!DECIMAL.test(trimmed)) return null;
  const value = Number(trimmed.replace(',', '.'));
  return value > 0 ? value : null;
}

type DecimalInputProps = Omit<ComponentProps<typeof Input>, 'value' | 'onChange' | 'type' | 'inputMode'> & {
  value: number | null | undefined;
  onValueChange: (value: number | null) => void;
};

/**
 * A field for a positive amount. While it is edited it shows what was typed — the "0" of "0.80"
 * included — as long as that text spells `value`, and hands `onValueChange` the positive number it
 * spells, or `null`; text that is not a number is never handed on, so it cannot clear a value. Any
 * other time it shows `value`, a value set from outside included. A field that parsed every
 * keystroke into a number emptied itself on that "0" (#111). Accepts `.` and `,` as the separator.
 */
export function DecimalInput({ value, onValueChange, onFocus, onBlur, 'aria-invalid': ariaInvalid, ...props }: DecimalInputProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const current = value ?? null;
  const shown = draft !== null && parsePositive(draft) === current ? draft : current === null ? '' : String(current);
  const noValue = shown.trim() !== '' && parsePositive(shown) === null;

  return (
    <Input
      {...props}
      type="text"
      inputMode="decimal"
      value={shown}
      aria-invalid={noValue || ariaInvalid === true || ariaInvalid === 'true'}
      onFocus={e => {
        setDraft(shown);
        onFocus?.(e);
      }}
      onChange={e => {
        const text = e.target.value;
        setDraft(text);
        const trimmed = text.trim();
        if (trimmed === '' || DECIMAL.test(trimmed)) onValueChange(parsePositive(trimmed));
      }}
      onBlur={e => {
        setDraft(null);
        onBlur?.(e);
      }}
    />
  );
}
