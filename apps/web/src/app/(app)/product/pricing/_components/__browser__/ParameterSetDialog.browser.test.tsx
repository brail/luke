import { type ComponentProps } from 'react';
import { expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';

import { ParameterSetDialog } from '../ParameterSetDialog';

/**
 * The panel hands the edit dialog its set rebuilt on every render, and it re-renders whenever the
 * session is refetched, which next-auth does each time the tab regains focus. The dialog reset its
 * form whenever that object changed identity, so switching windows wiped the edits in progress.
 * Its decimals are saved as typed: an English browser dropped the comma of "0,80", and an emptied
 * field took its stored value back, so that "5" replaced by "8" read 58 (#356).
 */

type Props = ComponentProps<typeof ParameterSetDialog>;
type ParameterSet = NonNullable<Props['initialData']>;

const leather: ParameterSet = {
  isDefault: true,
  name: 'Pelle',
  countryCode: 'IT',
  purchaseCurrency: 'USD',
  sellingCurrency: 'EUR',
  qualityControlPercent: 5,
  transportInsuranceCost: 2.5,
  duty: 12,
  exchangeRate: 1.07,
  italyAccessoryCosts: 0.3,
  tools: 1,
  retailMultiplier: 2.5,
  optimalMargin: 50,
};

/** Spreads the set anew on every call, as the panel does on every render. */
function dialog(props: Partial<Props> = {}) {
  return (
    <ParameterSetDialog
      open
      mode="edit"
      initialData={{ ...leather }}
      onOpenChange={vi.fn()}
      onSubmit={vi.fn()}
      {...props}
    />
  );
}

test('an edit survives a re-render that passes an equal set', async () => {
  const screen = await render(dialog());
  await screen.getByLabelText('Nome variante *').fill('Pelle rivista');

  await screen.rerender(dialog());

  await expect.element(screen.getByLabelText('Nome variante *')).toHaveValue('Pelle rivista');
});

test('every opening starts from the data it is given', async () => {
  const screen = await render(dialog());
  const name = screen.getByLabelText('Nome variante *');
  await name.fill('Pelle rivista');
  await expect.element(screen.getByRole('switch')).toBeChecked();

  await screen.rerender(dialog({ open: false }));
  await screen.rerender(dialog({ initialData: { ...leather, isDefault: false, name: 'Tessuto' } }));
  await expect.element(name).toHaveValue('Tessuto');
  await expect.element(screen.getByRole('switch')).not.toBeChecked();

  await screen.rerender(dialog({ open: false }));
  await screen.rerender(dialog({ mode: 'create', initialData: undefined }));
  await expect.element(name).toHaveValue('');
});

test('the company multiplier follows the margin being typed', async () => {
  const screen = await render(dialog());
  const margin = screen.getByLabelText('Margine Ottimale (%)');
  const multiplier = () => screen.getByText('= 1 / (1 − margine%)').element().previousElementSibling?.textContent;
  expect(multiplier()).toBe('×2.0000');

  await margin.fill('75');
  await expect.poll(multiplier).toBe('×4.0000');
  await margin.clear();
  await expect.poll(multiplier).toBe('—');

  await screen.rerender(dialog({ open: false }));
  await screen.rerender(dialog());
  await expect.poll(multiplier).toBe('×2.0000');
});

/** Every decimal field, with a text only a field that takes both separators reads as the number. */
const DECIMALS = [
  ['Controllo Qualità (%)', 'qualityControlPercent', '4,5', 4.5],
  ['Trasporto + Assicurazione', 'transportInsuranceCost', '0,80', 0.8],
  ['Dazio (%)', 'duty', '12.25', 12.25],
  ['Tasso di Cambio', 'exchangeRate', '1,0725', 1.0725],
  ['Costi Accessori Italia', 'italyAccessoryCosts', '0.35', 0.35],
  ['Stampi', 'tools', '0', 0],
  ['Moltiplicatore Retail', 'retailMultiplier', '2,48', 2.48],
  ['Margine Ottimale (%)', 'optimalMargin', '52,5', 52.5],
] as const;

test('every decimal is saved as typed, with a comma or a point, 0 included', async () => {
  const onSubmit = vi.fn();
  const screen = await render(dialog({ onSubmit }));
  for (const [label, , typed] of DECIMALS) {
    const field = screen.getByLabelText(label);
    await userEvent.tripleClick(field);
    await userEvent.keyboard(typed);
    await expect.element(field).toHaveDisplayValue(typed);
  }
  await screen.getByRole('button', { name: 'Salva modifiche' }).click();

  const saved = Object.fromEntries(DECIMALS.map(([, name, , value]) => [name, value]));
  await expect.poll(() => onSubmit.mock.calls[0]?.[0]).toMatchObject(saved);
});

test('an emptied field stays empty: the stored value does not come back under what is typed', async () => {
  const screen = await render(dialog());
  const field = screen.getByLabelText('Controllo Qualità (%)');
  await field.click();
  await userEvent.keyboard('{End}{Backspace}');
  await expect.element(field).toHaveDisplayValue('');

  await userEvent.keyboard('8');
  await expect.element(field).toHaveDisplayValue('8');
});

test('an empty field and a refused 0 say why, and nothing is saved', async () => {
  const onSubmit = vi.fn();
  const screen = await render(dialog({ onSubmit }));
  await userEvent.clear(screen.getByLabelText('Dazio (%)'));
  await screen.getByLabelText('Tasso di Cambio').fill('0');
  await screen.getByRole('button', { name: 'Salva modifiche' }).click();

  await expect.element(screen.getByText('Campo obbligatorio')).toBeVisible();
  await expect.element(screen.getByText('Il tasso di cambio deve essere positivo')).toBeVisible();
  expect(onSubmit).not.toHaveBeenCalled();
});
