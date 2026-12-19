import { useState } from 'react';
import { expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';

import { DecimalInput } from '../DecimalInput';

/**
 * A cost field parsed on every keystroke turned the leading "0" of "0.80" into an empty field, so a
 * value below 1 could not be typed (#111). `DecimalInput` keeps the typed text while the field is
 * being edited and hands its caller a positive number or `null`.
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
])('typing "$typed" keeps the text and gives $expected', async ({ typed, expected }) => {
  const onValue = vi.fn();
  const screen = await render(<Harness onValue={onValue} />);
  const field = screen.getByRole('textbox', { name: 'Costo' });

  await userEvent.type(field, typed);

  await expect.element(field).toHaveValue(typed);
  expect(onValue).toHaveBeenLastCalledWith(expected);
});

test.each(['0', 'abc', '-3'])('"%s" is no value, and the text stays as typed', async typed => {
  const onValue = vi.fn();
  const screen = await render(<Harness onValue={onValue} />);
  const field = screen.getByRole('textbox', { name: 'Costo' });

  await userEvent.type(field, typed);

  await expect.element(field).toHaveValue(typed);
  expect(onValue.mock.calls.every(([value]) => value === null)).toBe(true);
});

test('text that is not a number never replaces a value: the field goes back to it', async () => {
  const onValue = vi.fn();
  const screen = await render(<Harness onValue={onValue} initial={3} />);
  const field = screen.getByRole('textbox', { name: 'Costo' });

  await userEvent.type(field, 'x');

  await expect.element(field).toHaveValue('3');
  expect(onValue).not.toHaveBeenCalled();
});

test('marks text that gives no value as invalid while it is edited', async () => {
  const screen = await render(<Harness onValue={vi.fn()} />);
  const field = screen.getByRole('textbox', { name: 'Costo' });

  await userEvent.type(field, '0');
  await expect.element(field).toHaveAttribute('aria-invalid', 'true');

  await userEvent.type(field, '.8');
  await expect.element(field).toHaveAttribute('aria-invalid', 'false');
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
