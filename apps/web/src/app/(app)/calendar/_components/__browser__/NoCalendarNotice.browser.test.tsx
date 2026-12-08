import { expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { TooltipProvider } from '../../../../../components/ui/tooltip';
import { NoCalendarNotice } from '../NoCalendarNotice';

/**
 * A brand and season with no calendar: opening the page no longer creates one (#156), the notice
 * says so and `Crea calendario` does it. `delayDuration={0}`: the harness does not wait out the
 * production tooltip delay (see `PermissionControls.browser.test.tsx`).
 */
function renderNotice(props: { canCreate: boolean; isCreating?: boolean; onCreate?: () => void }) {
  return render(
    <TooltipProvider delayDuration={0}>
      <NoCalendarNotice
        brandName="ACME"
        seasonName="FW27"
        canCreate={props.canCreate}
        isCreating={props.isCreating ?? false}
        onCreate={props.onCreate ?? (() => undefined)}
      />
    </TooltipProvider>
  );
}

test('says the season has no calendar and creates it on click', async () => {
  const onCreate = vi.fn();
  const screen = await renderNotice({ canCreate: true, onCreate });

  await expect.element(screen.getByText("Per ACME · FW27 non c'è ancora un calendario.")).toBeVisible();
  await screen.getByRole('button', { name: 'Crea calendario' }).click();
  expect(onCreate).toHaveBeenCalledOnce();
});

test('without the permission the button is disabled and says why', async () => {
  const screen = await renderNotice({ canCreate: false });

  await expect.element(screen.getByRole('button', { name: 'Crea calendario' })).toBeDisabled();
  // The focusable wrapper `PermissionButton` puts around a denied button: a span, an HTMLElement.
  (screen.container.querySelector('span[tabindex="0"]') as HTMLElement).focus();
  await expect.element(screen.getByText('Non hai i permessi per creare il calendario')).toBeVisible();
});

test('while creating, the button is disabled', async () => {
  const screen = await renderNotice({ canCreate: true, isCreating: true });

  await expect.element(screen.getByRole('button', { name: 'Crea calendario' })).toBeDisabled();
});
