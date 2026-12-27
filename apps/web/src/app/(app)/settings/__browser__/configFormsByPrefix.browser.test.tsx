import { afterEach, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import MailPage from '../mail/page';
import NavSettingsPage from '../nav/page';

/**
 * The mail and NAV forms read the first 100 config rows and looked their keys up in them: with more
 * rows than that (93 registry keys today) they opened blank. They now ask for their own prefix.
 */

const h = vi.hoisted(() => ({ baseUrlFails: false, save: vi.fn() }));

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { role: 'admin' }, accessToken: 't' } }),
}));
vi.mock('../../../../lib/trpc', () => {
  const mutation = { useMutation: () => ({ mutate: vi.fn(), isPending: false }) };
  const save = { useMutation: () => ({ mutate: h.save, isPending: false }) };
  const settled = { isPending: false, error: null, refetch: vi.fn() };
  const page = (items: { key: string; valuePreview: string }[]) => ({ ...settled, data: { items } });
  // One object per query, as React Query keeps it: the pages reset their form when `data` changes.
  const pages: Record<string, ReturnType<typeof page>> = {
    smtp: page([
      { key: 'smtp.host', valuePreview: 'smtp.example.test' },
      { key: 'smtp.port', valuePreview: '2525' },
      { key: 'smtp.from', valuePreview: 'luke@example.test' },
    ]),
    'integrations.nav': page([
      { key: 'integrations.nav.host', valuePreview: 'nav.example.test' },
      { key: 'integrations.nav.port', valuePreview: '1533' },
      { key: 'integrations.nav.database', valuePreview: 'NAVDB' },
      { key: 'integrations.nav.company', valuePreview: 'ACME' },
    ]),
    // Without a prefix, the first page holds 100 other rows, as on an install with many keys.
    '': page(Array.from({ length: 100 }, (_, i) => ({ key: `app.other${i}`, valuePreview: 'x' }))),
  };
  const baseUrl = { ...settled, data: [{ key: 'app.baseUrl', value: 'https://luke.example.test', found: true }] };
  const baseUrlFailed = { ...settled, data: undefined, error: new Error('rete') };
  const passwordState = { useQuery: () => ({ data: { hasPassword: true, passwordUnreadable: false } }) };
  const utils = {
    config: { invalidate: vi.fn() },
    integrations: {
      mail: { getPasswordState: { invalidate: vi.fn() } },
      nav: { getPasswordState: { invalidate: vi.fn() } },
    },
  };
  return {
    trpc: {
      useUtils: () => utils,
      config: {
        list: {
          useQuery: (input: { category?: string }) => pages[input.category ?? ''],
        },
        getMultiple: {
          useQuery: () => (h.baseUrlFails ? baseUrlFailed : baseUrl),
        },
      },
      integrations: {
        mail: { getPasswordState: passwordState, saveConfig: save, test: mutation },
        nav: { getPasswordState: passwordState, saveConfig: save, testConnection: mutation },
      },
    },
  };
});

afterEach(() => {
  h.baseUrlFails = false;
  h.save.mockClear();
});

test('the mail form shows the saved SMTP server', async () => {
  const screen = await render(<MailPage />);

  await expect.element(screen.getByLabelText(/^Host SMTP/)).toHaveValue('smtp.example.test');
  await expect.element(screen.getByLabelText(/^Porta/)).toHaveValue(2525);
});

test('the NAV form shows the saved server', async () => {
  const screen = await render(<NavSettingsPage />);

  await expect.element(screen.getByLabelText(/^Host/)).toHaveValue('nav.example.test');
  await expect.element(screen.getByLabelText(/^Porta/)).toHaveValue(1533);
});

// `parseInt('') || 587` (or 1433) put the default back while typing and saved it unasked.
test.each([
  ['mail', MailPage, /^Host SMTP/],
  ['NAV', NavSettingsPage, /^Host/],
])('the %s form refuses an emptied port with a message', async (_, Page, host) => {
  const screen = await render(<Page />);
  await expect.element(screen.getByLabelText(host)).toBeVisible();
  await screen.getByLabelText(/^Porta/).clear();
  await screen.getByRole('button', { name: 'Salva Configurazione' }).click();

  await expect.element(screen.getByText('Inserisci una porta tra 1 e 65535')).toBeVisible();
  expect(h.save).not.toHaveBeenCalled();
});

test('the mail form is not offered when the base URL cannot be read', async () => {
  // Saving it would write the fallback over the stored `app.baseUrl` the links use.
  h.baseUrlFails = true;
  const screen = await render(<MailPage />);

  await expect.element(screen.getByText('Errore nel caricamento')).toBeVisible();
  expect(screen.getByLabelText(/^Host SMTP/).elements()).toHaveLength(0);
});

// The test card sits outside the form and reads its values: the loaded ones, the typed ones, and the
// loaded ones again after `Reset`.
test('the mail test card follows the sender and the host of the form', async () => {
  const screen = await render(<MailPage />);
  const recipient = screen.getByLabelText('Email Destinatario (opzionale)');
  const testButton = screen.getByRole('button', { name: 'Test Connessione' });

  await expect.element(recipient).toHaveAttribute('placeholder', 'luke@example.test');
  await expect.element(testButton).toBeEnabled();

  await screen.getByLabelText(/^Host SMTP/).clear();
  await screen.getByLabelText(/^Indirizzo Mittente /).fill('new@example.test');
  await expect.element(recipient).toBeDisabled();
  await expect.element(testButton).toBeDisabled();
  await expect.element(screen.getByText('new@example.test', { exact: true })).toBeVisible();

  await screen.getByRole('button', { name: 'Reset' }).click();
  await expect.element(testButton).toBeEnabled();
  await expect.element(recipient).toHaveAttribute('placeholder', 'luke@example.test');
});

test('the NAV test card follows the host, database and company of the form', async () => {
  const screen = await render(<NavSettingsPage />);
  const testButton = screen.getByRole('button', { name: 'Test Connessione' });

  await expect.element(screen.getByText('[ACME$Vendor]')).toBeVisible();
  await expect.element(screen.getByText('NAVDB', { exact: true })).toBeVisible();

  await screen.getByLabelText(/^Host/).clear();
  await screen.getByLabelText(/^Company/).clear();
  await screen.getByLabelText(/^Database/).fill('OTHERDB');
  await expect.element(testButton).toBeDisabled();
  await expect.element(screen.getByText('[COMPANY$Vendor]')).toBeVisible();
  await expect.element(screen.getByText('OTHERDB', { exact: true })).toBeVisible();

  await screen.getByRole('button', { name: 'Reset' }).click();
  await expect.element(testButton).toBeEnabled();
  await expect.element(screen.getByText('[ACME$Vendor]')).toBeVisible();
});
