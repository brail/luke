import { useState } from 'react';
import { expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';

import { DecimalInput } from '../DecimalInput';

/**
 * A cost field parsed on every keystroke turned the leading "0" of "0.80" into an empty field, so a
 * value below 1 could not be typed (#111). `DecimalInput` keeps the typed text while the field is
 * being edited and hands its caller the number, `null` when empty and `NaN` for any other text, so that
 * what cannot be read is refused by the form instead of passing for an empty field (#356).
 */

function Harness({ onValue, initial = null }: { onValue: (value: number | null) => void; initial?: number | null }) {
  const [value, setValue] = useState<number | null>(initial);
  return (
    <>
      <DecimalInput
        aria-label="Costo"
        value={value}
        onValueChange={next => {
          setValue(next);
          onValue(next);
        }}
      />
      <button type="button" onClick={() => setValue(12.5)}>
        Imposta
      </button>
    </>
  );
}

test.each([
  { typed: '0.80', expected: 0.8 },
  { typed: '0,80', expected: 0.8 },
  { typed: '12', expected: 12 },
  { typed: '0', expected: 0 },
])('typing "$typed" keeps the text and gives $expected', async ({ typed, expected }) => {
  const onValue = vi.fn();
  const screen = await render(<Harness onValue={onValue} />);
  const field = screen.getByRole('textbox', { name: 'Costo' });

  await userEvent.type(field, typed);

  await expect.element(field).toHaveValue(typed);
  expect(onValue).toHaveBeenLastCalledWith(expected);
});

test.each(['abc', '-3', '€ 12,50', '1.250,00'])('"%s" is handed on as no number, stays after the field is left and is marked', async typed => {
  const onValue = vi.fn();
  const screen = await render(<Harness onValue={onValue} initial={3} />);
  const field = screen.getByRole('textbox', { name: 'Costo' });
  await expect.element(field).toHaveAttribute('aria-invalid', 'false');

  await field.fill(typed);
  await userEvent.tab();

  await expect.element(field).toHaveValue(typed);
  await expect.element(field).toHaveAttribute('aria-invalid', 'true');
  expect(onValue).toHaveBeenLastCalledWith(NaN);

  await screen.getByRole('button', { name: 'Imposta' }).click();
  await expect.element(field).toHaveValue('12.5');
});

test.each([',80', '.80'])('"%s" typed over a value replaces it, though it starts with a separator', async typed => {
  const onValue = vi.fn();
  const screen = await render(<Harness onValue={onValue} initial={20} />);
  const field = screen.getByRole('textbox', { name: 'Costo' });
  await userEvent.tripleClick(field);
  await userEvent.keyboard(typed);

  await expect.element(field).toHaveValue(typed);
  expect(onValue).toHaveBeenLastCalledWith(0.8);
});

test('shows a value set from outside while the field is being edited', async () => {
  const screen = await render(<Harness onValue={vi.fn()} initial={3} />);
  const field = screen.getByRole('textbox', { name: 'Costo' });
  await userEvent.type(field, '4');
  await expect.element(field).toHaveValue('34');

  // Set without taking the focus from the field, as a form reset would.
  await screen.getByRole('button', { name: 'Imposta' }).element().dispatchEvent(new MouseEvent('click', { bubbles: true }));

  await expect.element(field).toHaveFocus();
  await expect.element(field).toHaveValue('12.5');
});

test('clearing the field gives no value', async () => {
  const onValue = vi.fn();
  const screen = await render(<Harness onValue={onValue} initial={3} />);
  const field = screen.getByRole('textbox', { name: 'Costo' });

  await userEvent.clear(field);

  await expect.element(field).toHaveValue('');
  expect(onValue).toHaveBeenLastCalledWith(null);
});

test('shows a value set from outside once the field is left', async () => {
  const screen = await render(<Harness onValue={vi.fn()} initial={3} />);
  const field = screen.getByRole('textbox', { name: 'Costo' });
  await expect.element(field).toHaveValue('3');

  await screen.getByRole('button', { name: 'Imposta' }).click();

  await expect.element(field).toHaveValue('12.5');
});
