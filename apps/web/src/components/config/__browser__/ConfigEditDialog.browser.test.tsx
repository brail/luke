import { expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { ConfigEditDialog } from '../ConfigEditDialog';

/** What the dialog opens with: the stored value, or nothing for a value stored encrypted. */

const dialog = (config?: { key: string; value?: string; isEncrypted: boolean }) => (
  <ConfigEditDialog config={config} onOpenChange={vi.fn()} onSave={vi.fn()} />
);

test.each([
  ['a plain value', { key: 'app.name', value: 'Luke', isEncrypted: false }, 'app.name', 'Luke'],
  ['an encrypted value, left blank', { key: 'smtp.pass', value: '••••', isEncrypted: true }, 'smtp.pass', ''],
  ['a new key', undefined, '', ''],
])('it opens on %s', async (_case, config, key, value) => {
  const screen = await render(dialog(config));

  await expect.element(screen.getByLabelText('Chiave')).toHaveValue(key);
  await expect.element(screen.getByLabelText('Valore', { exact: true })).toHaveValue(value);
});
