import { afterEach, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { CloneBrandSeasonDialog } from '../CloneBrandSeasonDialog';

/**
 * The groups offered to clone are those of the picked brand and season: they are asked for once both
 * are picked, a changed source drops the ticks of the previous one, and a reopened dialog is empty.
 */

const h = vi.hoisted(() => {
  const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  return {
    BRAND_A: id(1), BRAND_B: id(2), SEASON: id(3), GROUP: id(4),
    clone: vi.fn(),
    /** The input of the last enabled `planningGroup.list` read. */
    groupsInput: undefined as unknown,
  };
});

vi.mock('../../../../../lib/trpc', () => {
  // One object per query result, reused across renders as react-query keeps a settled result stable.
  const brands = { data: [{ id: h.BRAND_A, name: 'Brand A' }, { id: h.BRAND_B, name: 'Brand B' }] };
  const seasons = { data: [{ id: h.SEASON, name: 'Inverno', year: 2026 }] };
  const groups = { data: [{ id: h.GROUP, name: 'Gruppo A', isDefault: false, _count: { events: 3 } }] };
  const none = { data: undefined };
  return {
    trpc: {
      catalog: { brands: { useQuery: () => brands }, seasons: { useQuery: () => seasons } },
      planningGroup: {
        list: {
          useQuery: (input: unknown, options: { enabled: boolean }) => {
            if (!options.enabled) return none;
            h.groupsInput = input;
            return groups;
          },
        },
      },
      seasonCalendar: { cloneFromBrandSeason: { useMutation: () => ({ mutateAsync: h.clone, isPending: false }) } },
    },
  };
});
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

afterEach(() => {
  h.clone.mockReset();
  h.groupsInput = undefined;
});

const dialog = (open = true) => (
  <CloneBrandSeasonDialog open={open} onClose={() => undefined} onCloned={() => undefined} targetBrandId="tb" targetSeasonId="ts" />
);

type Screen = Awaited<ReturnType<typeof render>>;

async function pick(screen: Screen, field: string, option: string) {
  await screen.getByRole('combobox', { name: field }).click();
  await screen.getByRole('option', { name: option }).click();
}

test('the groups follow the picked source, and a changed source drops the ticks', async () => {
  h.clone.mockResolvedValue({ milestonesCreated: 3 });
  const screen = await render(dialog());
  const group = screen.getByRole('checkbox');

  await pick(screen, 'Brand sorgente', 'Brand A');
  expect(group.elements()).toHaveLength(0);
  await pick(screen, 'Stagione sorgente', 'Inverno 2026');
  await group.click();
  await expect.element(group).toBeChecked();
  expect(h.groupsInput).toEqual({ brandId: h.BRAND_A, seasonId: h.SEASON });

  await pick(screen, 'Brand sorgente', 'Brand B');
  await expect.element(group).not.toBeChecked();
  expect(h.groupsInput).toEqual({ brandId: h.BRAND_B, seasonId: h.SEASON });

  await group.click();
  await screen.getByRole('button', { name: 'Clona' }).click();
  await vi.waitFor(() => expect(h.clone).toHaveBeenCalledTimes(1));
  expect(h.clone.mock.calls[0]?.[0]).toMatchObject({ sourceBrandId: h.BRAND_B, sourceSeasonId: h.SEASON, sourcePlanningGroupIds: [h.GROUP] });
});

test('reopened, the dialog holds no source and no group', async () => {
  const screen = await render(dialog());
  await pick(screen, 'Brand sorgente', 'Brand A');
  await pick(screen, 'Stagione sorgente', 'Inverno 2026');
  await screen.getByRole('checkbox').click();

  await screen.rerender(dialog(false));
  await screen.rerender(dialog());

  await expect.element(screen.getByRole('combobox', { name: 'Brand sorgente' })).toHaveTextContent('Seleziona brand');
  expect(screen.getByRole('checkbox').elements()).toHaveLength(0);
});
