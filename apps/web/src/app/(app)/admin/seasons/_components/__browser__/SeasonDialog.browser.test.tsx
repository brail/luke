import { expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { SeasonDialog } from '../SeasonDialog';

import type { ComponentProps } from 'react';

/**
 * The season dialog loads the NAV seasons only for its link picker, which only whoever can create
 * or edit a season uses. The picker and the `Stagione attiva` switch show the form's values: the
 * season's own at each opening, then what the user picks.
 */

interface Hoisted {
  held: Set<string>;
  navEnabled: unknown;
  navSeasons: { navCode: string; description: string }[];
}
const h = vi.hoisted((): Hoisted => ({ held: new Set(), navEnabled: undefined, navSeasons: [] }));

vi.mock('../../../../../../hooks/usePermission', () => ({
  usePermission: () => ({ can: (permission: string) => h.held.has(permission) }),
}));
vi.mock('../../../../../../lib/trpc', () => ({
  trpc: {
    integrations: {
      nav: {
        seasons: {
          list: {
            useQuery: (_input: unknown, options?: { enabled?: boolean }) => {
              h.navEnabled = options?.enabled;
              return { data: h.navSeasons };
            },
          },
        },
      },
    },
  },
}));

test.each([
  ['read only', ['seasons:read'], false],
  ['create alone', ['seasons:read', 'seasons:create'], true],
  ['update alone', ['seasons:read', 'seasons:update'], true],
] as const)('the NAV link picker loads its list with %s: %s', async (_name, held, enabled) => {
  h.held = new Set(held);
  h.navEnabled = undefined;
  const screen = await render(<SeasonDialog open onOpenChange={vi.fn()} onSubmit={vi.fn()} isLoading={false} />);
  await expect.element(screen.getByRole('dialog')).toBeVisible();
  expect(h.navEnabled).toBe(enabled);
});

test('the NAV link and the active switch follow the user, and each opening starts from its season', async () => {
  h.held = new Set(['seasons:read', 'seasons:update']);
  h.navSeasons = [{ navCode: 'FW26', description: 'Inverno 26' }];
  const onSubmit = vi.fn();
  type Season = NonNullable<ComponentProps<typeof SeasonDialog>['season']>;
  // Only the fields the dialog reads.
  const season = (fields: Partial<Season>) => ({ id: 's1', code: 'I26', year: 2026, name: 'Inverno', navSeasonId: null, isActive: true, ...fields }) as Season;
  const dialog = (open: boolean, value: Season) => (
    <SeasonDialog open={open} season={value} onOpenChange={vi.fn()} onSubmit={onSubmit} isLoading={false} />
  );
  const first = season({});
  const screen = await render(dialog(true, first));
  const link = screen.getByRole('combobox');
  const active = screen.getByRole('switch', { name: 'Stagione attiva' });

  await expect.element(link).toHaveTextContent('Nessun collegamento NAV');
  await link.click();
  await screen.getByRole('option', { name: /FW26/ }).click();
  await expect.element(link).toHaveTextContent('FW26 — Inverno 26');
  await active.click();
  await expect.element(active).not.toBeChecked();
  await screen.getByRole('button', { name: 'Aggiorna' }).click();
  await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ navSeasonId: 'FW26', isActive: false })));

  await screen.rerender(dialog(false, first));
  await screen.rerender(dialog(true, season({ id: 's2' })));
  await expect.element(link).toHaveTextContent('Nessun collegamento NAV');
  await expect.element(active).toBeChecked();
});
