import { expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { TooltipProvider } from '../../../../../components/ui/tooltip';
import { GoogleHeldDeletions } from '../GoogleHeldDeletions';

/**
 * Settings → Google lists the Google Calendar deletions the brake holds, and only an administrator
 * releases one, after confirming the set shown (ADR-054, #110).
 */

// The time is written in the profile zone, which `useFormatDate` reads through tRPC.
vi.mock('../../../../../hooks/useFormatDate', () => ({
  useFormatDate: () => ({ dateTime: (value: string) => `[${value}]` }),
}));

// The API answers in JSON: the instant arrives as an ISO string.
const HELD = {
  unit: '7b0c9f9e-2f4e-4d8a-9a51-3f0f4c2b9a10',
  label: 'Acme · FW27',
  count: 14,
  digest: 'a'.repeat(64),
  heldAt: '2026-12-06T18:00:00.000Z',
};

function renderHeld(canConfirm: boolean, onConfirm = vi.fn(), held: object = HELD) {
  return render(
    <TooltipProvider>
      {/* Typed as the router's output (a Date); the wire carries the ISO string. */}
      <GoogleHeldDeletions held={[held as never]} canConfirm={canConfirm} onConfirm={onConfirm} isPending={false} />
    </TooltipProvider>
  );
}

test('a held set: its calendar, size and time', async () => {
  const screen = await renderHeld(true);

  await expect.element(screen.getByText('Acme · FW27')).toBeVisible();
  await expect.element(screen.getByText(`14 copie · in attesa dal [${HELD.heldAt}]`)).toBeVisible();
});

test('an administrator confirms the set shown, through the dialog', async () => {
  const onConfirm = vi.fn();
  const screen = await renderHeld(true, onConfirm);

  await screen.getByRole('button', { name: 'Conferma eliminazioni' }).click();
  await expect.element(screen.getByText(/Elimina 14 copie di eventi da Google Calendar per Acme · FW27/)).toBeVisible();
  await screen.getByRole('button', { name: 'Elimina da Google' }).click();

  expect(onConfirm).toHaveBeenCalledExactlyOnceWith({ unit: HELD.unit, digest: HELD.digest });
});

test('the calendar GC\'s set counts calendars, and says nothing in Luke changes', async () => {
  const onConfirm = vi.fn();
  const screen = await renderHeld(true, onConfirm, { ...HELD, unit: 'calendars', label: 'Calendari Google', count: 4 });

  await expect.element(screen.getByText(`4 calendari · in attesa dal [${HELD.heldAt}]`)).toBeVisible();
  await screen.getByRole('button', { name: 'Conferma eliminazioni' }).click();
  await expect.element(screen.getByText(/Elimina da Google 4 calendari che Luke non usa più/)).toBeVisible();
  await screen.getByRole('button', { name: 'Elimina da Google' }).click();

  expect(onConfirm).toHaveBeenCalledExactlyOnceWith({ unit: 'calendars', digest: HELD.digest });
});

test('the rebind set says the calendars are recreated and shared again, behind its own button', async () => {
  const onConfirm = vi.fn();
  const screen = await renderHeld(true, onConfirm, { ...HELD, unit: 'rebind', label: 'Calendari Google da ricreare', count: 2 });

  await expect.element(screen.getByText(`2 calendari da ricreare · in attesa dal [${HELD.heldAt}]`)).toBeVisible();
  await screen.getByRole('button', { name: 'Conferma', exact: true }).click();
  await expect.element(screen.getByText(/Luke ricrea 2 calendari Google spariti e li condivide di nuovo con i lettori/)).toBeVisible();
  await screen.getByRole('button', { name: 'Ricrea i calendari' }).click();

  expect(onConfirm).toHaveBeenCalledExactlyOnceWith({ unit: 'rebind', digest: HELD.digest });
});

test('without *:* the button is disabled and says why', async () => {
  const screen = await renderHeld(false);

  await expect.element(screen.getByRole('button', { name: 'Conferma eliminazioni' })).toBeDisabled();
  await screen.getByRole('button', { name: 'Conferma eliminazioni' }).hover({ force: true });
  await expect.element(screen.getByText('Solo un amministratore può confermare').first()).toBeVisible();
});

test('nothing when no set is held', async () => {
  const screen = await render(
    <GoogleHeldDeletions held={[]} canConfirm onConfirm={vi.fn()} isPending={false} />
  );

  expect(screen.container.textContent).toBe('');
});
