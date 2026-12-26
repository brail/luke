import { QueryClient, QueryClientProvider, useMutation, type UseMutationOptions } from '@tanstack/react-query';
import { type ComponentType } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import BrandsPage from '../brands/page';
import SeasonsPage from '../seasons/page';
import VendorsPage from '../vendors/page';

/**
 * A save the server refuses is told once, by a toast, and leaves the dialog open with what was typed.
 * It used to surface a second time, as an unhandled rejection: the pages awaited `mutateAsync` with
 * nobody to catch it. The mutations here are React Query's own, refused by their `mutationFn`.
 */

const h = vi.hoisted(() => ({ toastError: vi.fn() }));

vi.mock('../../../../lib/trpc', () => {
  const refused = {
    useMutation: (options: UseMutationOptions<unknown, unknown, unknown>) =>
      useMutation({ ...options, mutationFn: () => Promise.reject(Object.assign(new Error('Rifiutato'), { data: { code: 'BAD_REQUEST' } })) }),
  };
  const router = {
    list: {
      useInfiniteQuery: () => ({
        data: { pages: [{ items: [] }] }, isLoading: false, error: null, refetch: vi.fn(),
        hasNextPage: false, isFetchingNextPage: false, fetchNextPage: vi.fn(),
      }),
    },
    purgePreview: { useQuery: () => ({ data: undefined, error: null }) },
    ...Object.fromEntries(['create', 'update', 'remove', 'restore', 'unlink', 'purge', 'hardDelete'].map(n => [n, refused])),
  };
  return { trpc: { useUtils: () => ({}), brand: router, season: router, vendors: router } };
});
vi.mock('../../../../contexts/AppContextProvider', () => ({ useAppContext: () => ({ brand: null, season: null }) }));
vi.mock('../../../../contexts/useInvalidateContext', () => ({ useInvalidateContext: () => () => undefined }));
vi.mock('../../../../hooks/usePermission', () => ({ usePermission: () => ({ can: () => true }) }));
vi.mock('sonner', () => ({ toast: { error: h.toastError, success: vi.fn(), info: vi.fn() } }));

/** Each dialog reduced to its contract with the page: open or not, and a submit. */
const { dialog } = vi.hoisted(() => ({
  dialog: ({ open, onSubmit }: { open: boolean; onSubmit: (data: object) => unknown }) =>
    open ? <button type="button" onClick={() => void onSubmit({ name: 'Nuovo' })}>Invia</button> : null,
}));
vi.mock('../brands/_components/BrandDialogWithPermissions', () => ({ BrandDialogWithPermissions: dialog }));
vi.mock('../seasons/_components/SeasonDialog', () => ({ SeasonDialog: dialog }));
vi.mock('../vendors/_components/VendorDialog', () => ({ VendorDialog: dialog }));
vi.mock('../brands/_components/BrandTableWithPermissions', () => ({ BrandTableWithPermissions: () => null }));
vi.mock('../seasons/_components/SeasonTable', () => ({ SeasonTable: () => null }));
vi.mock('../vendors/_components/VendorTable', () => ({ VendorTable: () => null }));

afterEach(() => h.toastError.mockClear());

test.each<[string, ComponentType, RegExp]>([
  ['brand', BrandsPage, /nuovo brand/i],
  ['season', SeasonsPage, /nuova stagione/i],
  ['vendor', VendorsPage, /nuovo fornitore/i],
])('a refused %s save toasts once, keeps the dialog open and rejects nowhere', async (_name, Page, create) => {
  const screen = await render(<QueryClientProvider client={new QueryClient()}><Page /></QueryClientProvider>);
  await screen.getByRole('button', { name: create }).click();

  await screen.getByRole('button', { name: 'Invia' }).click();

  await expect.poll(() => h.toastError.mock.calls.length).toBe(1);
  // Vitest fails the run on an unhandled rejection; the browser reports it in a later task.
  await new Promise(resolve => setTimeout(resolve, 50));
  await expect.element(screen.getByRole('button', { name: 'Invia' })).toBeInTheDocument();
});
