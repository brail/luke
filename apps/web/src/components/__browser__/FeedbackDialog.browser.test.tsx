import { expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { FeedbackDialog } from '../FeedbackDialog';

/** The examples in the fields are those of the picked type, and a reopened dialog is back on `Bug`. */

vi.mock('../../lib/trpc', () => ({
  trpc: { feedback: { submit: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) } } },
}));

const dialog = (open = true) => <FeedbackDialog open={open} onOpenChange={() => undefined} />;

test('the examples follow the picked type, and start over when the dialog reopens', async () => {
  const screen = await render(dialog());
  const title = screen.getByLabelText('Titolo');
  await expect.element(title).toHaveAttribute('placeholder', 'Es. Il prezzo non si salva');

  await screen.getByRole('combobox', { name: 'Tipo' }).click();
  await screen.getByRole('option', { name: /Suggerimento/ }).click();
  await expect.element(title).toHaveAttribute('placeholder', 'Es. Aggiungere export PDF');

  await screen.rerender(dialog(false));
  await screen.rerender(dialog());
  await expect.element(title).toHaveAttribute('placeholder', 'Es. Il prezzo non si salva');
});
