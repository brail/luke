import { beforeEach, expect, test, vi } from 'vitest';
import { renderHook } from 'vitest-browser-react';

import { AppContextProvider, useAppContext } from '../AppContextProvider';

/**
 * `needsSetup` opens the window that asks for a brand and a season. It opens when the API says there
 * is none, stays open while the context is asked for again (the query has neither data nor error
 * then), and closes once there is one.
 */

const h = vi.hoisted(() => ({ query: {} as { data?: unknown; error?: unknown; isLoading: boolean } }));

vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { user: { id: 'u1' } } }) }));
vi.mock('../../lib/trpc', () => ({ trpc: { context: { get: { useQuery: () => h.query } } } }));

const loading = { data: undefined, error: null, isLoading: true };
const refused = (code: string) => ({ data: undefined, error: { data: { code } }, isLoading: false });
const chosen = { data: { brand: { id: 'b1' }, season: { id: 's1' } }, error: null, isLoading: false };

beforeEach(() => {
  h.query = loading;
});

test('the setup opens without a context, stays through a new request and closes with one', async () => {
  const { result, rerender } = await renderHook(() => useAppContext(), { wrapper: AppContextProvider });
  expect(result.current).toMatchObject({ needsSetup: false, isLoading: true });

  h.query = refused('PRECONDITION_FAILED');
  await rerender();
  expect(result.current.needsSetup).toBe(true);

  h.query = loading;
  await rerender();
  expect(result.current.needsSetup).toBe(true);

  h.query = chosen;
  await rerender();
  expect(result.current).toMatchObject({ needsSetup: false, brand: { id: 'b1' }, season: { id: 's1' } });
});

test('another error does not open the setup, nor close it', async () => {
  h.query = refused('INTERNAL_SERVER_ERROR');
  const { result, rerender } = await renderHook(() => useAppContext(), { wrapper: AppContextProvider });
  expect(result.current.needsSetup).toBe(false);

  h.query = refused('PRECONDITION_FAILED');
  await rerender();
  h.query = refused('INTERNAL_SERVER_ERROR');
  await rerender();
  expect(result.current.needsSetup).toBe(true);
});
