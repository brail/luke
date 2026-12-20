import { beforeEach, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import BrandsPage from '../page';

/**
 * The brand table pages (#108): it shows every loaded page and, while one follows, how many brands
 * it shows and a button for the next page, instead of presenting the first page as the whole list.
 */

const h = vi.hoisted(() => ({
  pages: [] as Array<{ items: Array<{ id: string; name: string }> }>,
  hasNextPage: true,
  fetchNextPage: vi.fn(),
}));

vi.mock('../../../../../lib/trpc', () => {
  const mutation = { useMutation: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }) };
  return {
    trpc: {
      useUtils: () => ({}),
      brand: {
        list: {
          useInfiniteQuery: () => ({
            data: { pages: h.pages },
            isLoading: false,
            error: null,
            refetch: vi.fn(),
            hasNextPage: h.hasNextPage,
            isFetchingNextPage: false,
            fetchNextPage: h.fetchNextPage,
          }),
        },
        purgePreview: { useQuery: () => ({ data: undefined, error: null }) },
        ...Object.fromEntries(['create', 'update', 'remove', 'restore', 'unlink', 'purge', 'hardDelete'].map(n => [n, mutation])),
      },
    },
  };
});
vi.mock('../../../../../contexts/AppContextProvider', () => ({ useAppContext: () => ({ brand: null }) }));
vi.mock('../../../../../contexts/useInvalidateContext', () => ({ useInvalidateContext: () => () => undefined }));
vi.mock('../../../../../hooks/usePermission', () => ({ usePermission: () => ({ can: () => true }) }));
vi.mock('../_components/BrandDialogWithPermissions', () => ({ BrandDialogWithPermissions: () => null }));
vi.mock('../_components/BrandTableWithPermissions', () => ({
  BrandTableWithPermissions: ({ brands }: { brands: Array<{ id: string; name: string }> }) => (
    <ul>{brands.map(b => <li key={b.id}>{b.name}</li>)}</ul>
  ),
}));

const brands = (from: number, to: number) => ({
  items: Array.from({ length: to - from + 1 }, (_, i) => ({ id: `b${from + i}`, name: `Brand ${from + i}` })),
});

beforeEach(() => {
  h.fetchNextPage.mockClear();
  h.hasNextPage = true;
  h.pages = [brands(1, 2)];
});

test('while a page follows it says how many brands it shows and asks for the next one', async () => {
  const screen = await render(<BrandsPage />);

  await expect.element(screen.getByText('2 mostrati')).toBeInTheDocument();
  await screen.getByRole('button', { name: 'Carica altri' }).click();

  expect(h.fetchNextPage).toHaveBeenCalledOnce();
});

test('the table holds every loaded page, and no button after the last', async () => {
  h.pages = [brands(1, 2), brands(3, 3)];
  h.hasNextPage = false;
  const screen = await render(<BrandsPage />);

  await expect.element(screen.getByText('Brand 3')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Carica altri' }).query()).toBeNull();
});
