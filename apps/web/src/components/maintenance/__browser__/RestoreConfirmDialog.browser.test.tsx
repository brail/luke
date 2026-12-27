import { type ComponentProps } from 'react';
import { expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { RestoreConfirmDialog } from '../RestoreConfirmDialog';

/**
 * The restore cannot be undone, so its confirmation belongs to one backup and one opening: the typed
 * phrase and the choices never carry over to the next.
 */

vi.mock('../../../hooks/useFormatDate', () => ({ useFormatDate: () => ({ zone: 'Europe/Rome', date: String, dateTime: String }) }));

type Props = ComponentProps<typeof RestoreConfirmDialog>;

// Only the fields the dialog reads.
const backup = (id: string, scope: 'DB' | 'DB_AND_FILES') =>
  ({ id, scope, filename: `${id}.enc`, label: id, createdAt: '2026-12-01T10:00:00.000Z', schemaMigrationName: 'm1' }) as unknown as Props['backup'];
const compat = { classification: 'SAME', pendingMigrations: [], currentSchemaMigrationName: 'm1' } as unknown as Props['compat'];

const dialog = (target: Props['backup']) => (
  <RestoreConfirmDialog open={target !== null} onOpenChange={vi.fn()} backup={target} compat={compat} onConfirm={vi.fn()} onRunMigrationBridge={vi.fn()} />
);

test.each([
  ['the same backup', backup('b1', 'DB_AND_FILES')],
  ['another backup', backup('b2', 'DB_AND_FILES')],
])('confirmed for one backup, it asks again when it opens on %s', async (_case, next) => {
  const screen = await render(dialog(backup('b1', 'DB_AND_FILES')));
  const phrase = screen.getByRole('textbox');
  const confirm = screen.getByRole('button', { name: 'Conferma ripristino' });
  const files = screen.getByRole('switch', { name: 'Ripristina anche i file (loghi, foto, allegati)' });
  await expect.element(files).toBeChecked();
  await files.click();
  await phrase.fill('RIPRISTINA');
  await expect.element(confirm).toBeEnabled();

  await screen.rerender(dialog(null));
  await screen.rerender(dialog(next));

  await expect.element(phrase).toHaveValue('');
  await expect.element(confirm).toBeDisabled();
  await expect.element(files).toBeChecked();
});
