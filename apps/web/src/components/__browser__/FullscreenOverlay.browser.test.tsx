import { useState } from 'react';
import { toast, Toaster } from 'sonner';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';

import { FullscreenOverlay } from '../FullscreenOverlay';
import { Button } from '../ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';

const maintenance = vi.hoisted(() => ({ locked: false }));
vi.mock('../../hooks/useMaintenanceLocked', () => ({ useMaintenanceLocked: () => maintenance.locked }));

beforeEach(() => {
  maintenance.locked = false;
});

/**
 * The collection layout and the calendar show their table over the whole page. Escape pressed in a
 * popover, a drawer or a confirm opened from it closed the fullscreen too, and Tab reached the page
 * behind it (#111). The overlay is a modal dialog: Escape closes only the topmost layer, and the
 * focus stays inside.
 */

function Page() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button">Dietro</button>
      <span>{open ? 'aperto' : 'chiuso'}</span>
      <FullscreenOverlay open={open} onOpenChange={setOpen} title="Collection Layout" meta={<span>Intestazione</span>}>
        <Popover>
          <PopoverTrigger asChild>
            <Button>Filtro</Button>
          </PopoverTrigger>
          <PopoverContent>
            <input aria-label="Cerca" />
          </PopoverContent>
        </Popover>
        <Button>Azione</Button>
      </FullscreenOverlay>
    </>
  );
}

test('Escape in a popover closes the popover only; the next one closes the overlay', async () => {
  const screen = await render(<Page />);

  await screen.getByRole('button', { name: 'Filtro' }).click();
  await expect.element(screen.getByRole('textbox', { name: 'Cerca' })).toBeVisible();

  await userEvent.keyboard('{Escape}');
  await expect.element(screen.getByRole('textbox', { name: 'Cerca' })).not.toBeInTheDocument();
  await expect.element(screen.getByRole('dialog', { name: 'Collection Layout' })).toBeVisible();

  await userEvent.keyboard('{Escape}');
  await expect.element(screen.getByRole('dialog', { name: 'Collection Layout' })).not.toBeInTheDocument();
  await expect.element(screen.getByText('chiuso')).toBeVisible();
});

test('Tab never leaves the overlay for the page behind it', async () => {
  const screen = await render(<Page />);
  const dialog = screen.getByRole('dialog', { name: 'Collection Layout' });
  await expect.element(dialog).toBeVisible();

  // The page behind is out of reach for assistive technology too, so focus is checked on the DOM.
  expect(screen.getByRole('button', { name: 'Dietro' }).query()).toBeNull();
  for (let i = 0; i < 6; i++) {
    await userEvent.tab();
    expect(document.activeElement?.textContent).not.toBe('Dietro');
    expect(dialog.element().contains(document.activeElement)).toBe(true);
  }
});

test('closing it gives the focus back to the control that opened it', async () => {
  function Opener() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <Button onClick={() => setOpen(true)}>Espandi</Button>
        <FullscreenOverlay open={open} onOpenChange={setOpen} title="Calendario">
          <Button>Azione</Button>
        </FullscreenOverlay>
      </>
    );
  }
  const screen = await render(<Opener />);
  const opener = screen.getByRole('button', { name: 'Espandi' });

  await opener.click();
  await expect.element(screen.getByRole('dialog', { name: 'Calendario' })).toBeVisible();
  await userEvent.keyboard('{Escape}');

  await expect.element(opener).toHaveFocus();
});

test('steps aside while the maintenance lock screen covers the page, and comes back after it', async () => {
  const screen = await render(<Page />);
  await expect.element(screen.getByRole('dialog', { name: 'Collection Layout' })).toBeVisible();

  maintenance.locked = true;
  await screen.rerender(<Page />);
  await expect.element(screen.getByRole('dialog', { name: 'Collection Layout' })).not.toBeInTheDocument();

  maintenance.locked = false;
  await screen.rerender(<Page />);
  await expect.element(screen.getByRole('dialog', { name: 'Collection Layout' })).toBeVisible();
});

test('a toast shown over it can be used, and does not close it', async () => {
  const undo = vi.fn();
  // This tier loads no Tailwind: the one utility the root layout gives its Toaster is defined here.
  const utility = document.head.appendChild(document.createElement('style'));
  utility.textContent = '.pointer-events-auto { pointer-events: auto; }';
  onTestFinished(() => utility.remove());
  // As mounted in the root layout.
  const screen = await render(
    <>
      <Page />
      <Toaster className="pointer-events-auto" />
    </>
  );
  await expect.element(screen.getByRole('dialog', { name: 'Collection Layout' })).toBeVisible();

  toast('Riga eliminata', { action: { label: 'Annulla', onClick: undo } });
  await screen.getByRole('button', { name: 'Annulla' }).click();

  expect(undo).toHaveBeenCalled();
  await expect.element(screen.getByRole('dialog', { name: 'Collection Layout' })).toBeVisible();
});
