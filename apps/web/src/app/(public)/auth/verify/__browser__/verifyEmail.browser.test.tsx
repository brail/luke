import { StrictMode, type ReactNode } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import VerifyEmailPage from '../page';

/**
 * The page behind the link of the verification email. The token works once, so the page sends it
 * once, StrictMode's second run of the effects included: a second request would tell a user just
 * verified that the link is no longer valid.
 */

const h = vi.hoisted(() => ({ search: '', confirm: vi.fn() }));

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(h.search) }));
// `__esModule`: `next/link` is CommonJS, and once pre-bundled its default import goes through an
// interop that would otherwise hand the page this whole object as the component.
vi.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: ReactNode }) => <a href={href}>{children}</a>,
}));
vi.mock('../../../../../lib/trpc', () => ({
  // A new result object on every render, as TanStack's; `mutateAsync` keeps its identity.
  trpc: { auth: { confirmEmailVerification: { useMutation: () => ({ mutateAsync: h.confirm }) } } },
}));

const page = () => <StrictMode><VerifyEmailPage /></StrictMode>;

afterEach(() => {
  h.search = '';
  h.confirm.mockReset();
});

test('a link without a token says so and sends nothing', async () => {
  const screen = await render(page());

  await expect.element(screen.getByText('Verifica fallita')).toBeVisible();
  await expect.element(screen.getByText("Token di verifica mancante. Controlla il link nell'email.")).toBeVisible();
  expect(h.confirm).not.toHaveBeenCalled();
});

test('a valid token is sent once and confirmed', async () => {
  h.search = 'token=abc';
  let answer = (_: { message: string }) => {};
  h.confirm.mockReturnValue(new Promise(resolve => { answer = resolve; }));
  const screen = await render(page());
  await expect.element(screen.getByText('Verifica in corso...')).toBeVisible();

  answer({ message: 'Email verificata' });
  await expect.element(screen.getByText('Email verificata', { exact: true })).toBeVisible();
  await screen.rerender(page());

  await expect.element(screen.getByText('Verifica completata')).toBeVisible();
  expect(h.confirm.mock.calls).toEqual([[{ token: 'abc' }]]);
});

test('a refused token shows the failure and is not sent again', async () => {
  h.search = 'token=used';
  h.confirm.mockRejectedValue(new Error('refused'));
  const screen = await render(page());

  await expect.element(screen.getByText('Verifica fallita')).toBeVisible();
  await expect.element(screen.getByRole('alert')).toBeVisible();
  await screen.rerender(page());
  expect(h.confirm).toHaveBeenCalledTimes(1);
});
