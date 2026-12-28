import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';

import type { MaintenanceModeView } from '@luke/core';

import { FullscreenOverlay } from '../../FullscreenOverlay';
import { expectSubmitsSignOut } from '../../system/__browser__/expectSubmitsSignOut';
import { Dialog, DialogContent, DialogTitle } from '../../ui/dialog';
import { Sheet, SheetContent, SheetTitle } from '../../ui/sheet';
import { MaintenanceGate } from '../MaintenanceGate';

import type { ReactNode } from 'react';

/**
 * During an active window the lock screen covers every page for a signed-in user who cannot bypass
 * maintenance, except the login form, the password reset link and the sign-out confirmation. The
 * lock screen links to the login form and signs out with `Esci` (#238). Signed out, no state
 * reaches the gate (`useMaintenanceStatus`, tested on its own). It is the top modal layer: a dialog
 * open when the window starts kept the focus and the pointer, and nothing could be used (#355).
 */

const h = vi.hoisted(() => ({ pathname: '/dashboard', locked: true }));

vi.mock('next/navigation', () => ({ usePathname: () => h.pathname }));
// `__esModule`: `next/link` is CommonJS, and once pre-bundled its default import goes through an
// interop that would otherwise hand the component this whole object.
vi.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, className }: { href: string; children: ReactNode; className?: string }) => (
    <a href={href} className={className}>{children}</a>
  ),
}));
vi.mock('../../../hooks/usePermission', () => ({ usePermission: () => ({ can: () => false }) }));
vi.mock('../../../hooks/useMaintenanceStatus', () => ({
  useMaintenanceStatus: () => ({ state: h.locked ? ACTIVE : { ...ACTIVE, status: 'INACTIVE' }, isLoading: false }),
}));
// Shows nothing to a viewer who cannot bypass maintenance; its mutation hooks are not under test.
vi.mock('../MaintenanceBanner', () => ({ MaintenanceBanner: () => null }));

const ACTIVE: MaintenanceModeView = {
  status: 'ACTIVE',
  scheduledAt: null,
  activatedAt: '2030-01-15T09:00:00.000Z',
  message: null,
  warningsSent: [],
};

afterEach(() => {
  h.pathname = '/dashboard';
  h.locked = true;
});

test('covers an ordinary page, with a link to the login form for administrators', async () => {
  const screen = await render(<MaintenanceGate />);

  await expect.element(screen.getByRole('heading', { name: 'Sistema in manutenzione' })).toBeVisible();
  await expect.element(screen.getByRole('link', { name: 'Accesso amministratori' })).toHaveAttribute('href', '/login');
});

test.each(['/login', '/auth/reset', '/logout'])('leaves %s uncovered', async pathname => {
  h.pathname = pathname;
  const screen = await render(<MaintenanceGate />);

  expect(screen.getByRole('heading', { name: 'Sistema in manutenzione' }).query()).toBeNull();
});

test('signs out from the lock screen', async () => {
  const screen = await render(<MaintenanceGate />);

  await expectSubmitsSignOut(screen.getByRole('button', { name: 'Esci' }));
});

const note = <input aria-label="Nota" />;
const MODALS: Record<string, ReactNode> = {
  dialog: <Dialog open><DialogContent aria-describedby={undefined}><DialogTitle>Modifica</DialogTitle>{note}</DialogContent></Dialog>,
  sheet: <Sheet open><SheetContent aria-describedby={undefined}><SheetTitle>Modifica</SheetTitle>{note}</SheetContent></Sheet>,
  'fullscreen overlay': <FullscreenOverlay open onOpenChange={() => {}} title="Modifica">{note}</FullscreenOverlay>,
};

test.each(Object.keys(MODALS))('over an open %s it can be used, and what was typed is there after the window', async kind => {
  const page = () => <><MaintenanceGate />{MODALS[kind]}</>;
  h.locked = false;
  const screen = await render(page());
  await userEvent.type(screen.getByRole('textbox', { name: 'Nota' }), 'bozza');

  h.locked = true;
  await screen.rerender(page());
  const title = screen.getByRole('heading', { name: 'Sistema in manutenzione' });
  await expect.element(title).toBeVisible();

  // Whoever was typing goes on: neither Enter signs out nor Escape closes anything.
  const submitted = vi.fn((event: Event) => event.preventDefault());
  document.addEventListener('submit', submitted, true);
  await userEvent.keyboard('{Enter}{Escape}');
  document.removeEventListener('submit', submitted, true);
  expect(submitted).not.toHaveBeenCalled();
  await expect.element(title).toBeVisible();

  const signOut = screen.getByRole('button', { name: 'Esci' });
  await userEvent.tab();
  await expect.element(signOut).toHaveFocus();
  await expectSubmitsSignOut(signOut);

  h.locked = false;
  await screen.rerender(page());
  await expect.element(title).not.toBeInTheDocument();
  const field = screen.getByRole('textbox', { name: 'Nota' });
  await expect.element(field).toHaveValue('bozza');
  await expect.element(field).toHaveFocus();
});

test('a dialog that opens during the window stays below it', async () => {
  const page = (late: boolean) => <><MaintenanceGate />{late && MODALS.dialog}</>;
  const screen = await render(page(false));
  await expect.element(screen.getByRole('heading', { name: 'Sistema in manutenzione' })).toBeVisible();

  await screen.rerender(page(true));
  await expect.poll(() => document.querySelector('[aria-label="Nota"]')).not.toBeNull();

  const signOut = screen.getByRole('button', { name: 'Esci' });
  await userEvent.tab();
  await expect.element(signOut).toHaveFocus();
  await expectSubmitsSignOut(signOut);
});
