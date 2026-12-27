import { type ComponentProps } from 'react';
import { expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';

import { MerchandisingRowDialog } from '../MerchandisingRowDialog';

/** The seven prices of a plan row are saved as typed: in an English browser the comma of "0,80" was lost, and 80 saved. */

vi.mock('../../../../../../lib/trpc', () => ({
  trpc: { pricing: { parameterSets: { list: { useQuery: () => ({ data: [] }) } } } },
}));

type Props = ComponentProps<typeof MerchandisingRowDialog>;

// The fields the form reads; the rest of the router output is irrelevant here.
const row = {
  order: 0, articleCode: 'S7BUCK15', styleDescription: 'Buck', colorCode: '001', colorDescription: 'Nero', gender: 'MAN',
  productCategory: 'BOOT', targetFobPrice: '20', firstOfferPrice: null,
} as unknown as NonNullable<Props['row']>;

const PRICES = [
  ['FOB target', 'targetFobPrice', '0,80', 0.8],
  ['Prima offerta', 'firstOfferPrice', '0.80', 0.8],
  ['Offerta finale', 'finalOfferPrice', '19,5', 19.5],
  ['Retail IT', 'retailTargetIt', '129,90', 129.9],
  ['Wholesale IT', 'wholesaleIt', '52.38', 52.38],
  ['Retail EU', 'retailTargetEu', '139', 139],
  ['Wholesale EU', 'wholesaleEu', '56,1', 56.1],
] as const;

const dialog = (onSubmit: Props['onSubmit']) => (
  <MerchandisingRowDialog
    open mode="edit" row={row} planId="p" brandId="b" seasonId="s"
    onOpenChange={vi.fn()} onSubmit={onSubmit} isLoading={false} canUpdate
  />
);

test.each(['0', '€ 12,50'])('"%s" is refused with a reason, and does not empty the stored price', async typed => {
  const onSubmit = vi.fn();
  const screen = await render(dialog(onSubmit));
  const field = screen.getByLabelText('FOB target');
  await field.fill(typed);
  await screen.getByRole('button', { name: 'Salva', exact: true }).click();

  await expect.element(field).toHaveAttribute('aria-invalid', 'true');
  await expect.element(screen.getByText('Inserisci un prezzo maggiore di zero')).toBeVisible();
  await expect.element(field).toHaveDisplayValue(typed);
  expect(onSubmit).not.toHaveBeenCalled();
});

test('every price is saved as typed, with a comma or a point', async () => {
  const onSubmit = vi.fn();
  const screen = await render(dialog(onSubmit));
  for (const [label, , typed] of PRICES) {
    const field = screen.getByLabelText(label);
    await userEvent.tripleClick(field);
    await userEvent.keyboard(typed);
    await expect.element(field).toHaveDisplayValue(typed);
  }
  await screen.getByRole('button', { name: 'Salva', exact: true }).click();

  await expect.poll(() => onSubmit.mock.calls[0]?.[0]).toMatchObject(Object.fromEntries(PRICES.map(([, name, , value]) => [name, value])));
});
