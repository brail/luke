import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { renderHook } from 'vitest-browser-react';

import { useMenuPreferences } from '../useMenuPreferences';

/**
 * The sidebar's open groups: what this browser stored shows at once, the server's answer replaces it,
 * and what the user clicks wins over both, whenever the answer lands. Clicks are saved 2 s after the
 * last one, or on leaving.
 */

const h = vi.hoisted(() => ({ states: undefined as Record<string, boolean> | undefined, save: vi.fn(), failSave: () => {} }));

vi.mock('../../lib/trpc', () => ({
  trpc: {
    users: {
      preferences: {
        menu: {
          get: { useQuery: () => ({ data: h.states }) },
          set: {
            useMutation: (options?: { onError?: () => void }) => {
              h.failSave = () => options?.onError?.();
              return { mutate: h.save };
            },
          },
        },
      },
    },
  },
}));

const ALL_OPEN = { vendite: true, prodotto: true };
const ALL_CLOSED = { vendite: false, prodotto: false };
const stored = (key: string) => window.localStorage.getItem(`luke-menu-${key}`);

beforeEach(() => {
  window.localStorage.clear();
  h.states = undefined;
  h.save.mockClear();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
});

test('with nothing stored every group is open', async () => {
  const { result } = await renderHook(() => useMenuPreferences());

  expect(result.current.menuStates).toEqual(ALL_OPEN);
});

test('the browser\'s states show until the server answers, whose states then replace and refresh them', async () => {
  window.localStorage.setItem('luke-menu-vendite', 'false');
  const { result, rerender } = await renderHook(() => useMenuPreferences());
  expect(result.current.menuStates).toEqual({ ...ALL_OPEN, vendite: false });

  h.states = { vendite: true, prodotto: false };
  await rerender();
  expect(result.current.menuStates).toEqual({ ...ALL_OPEN, prodotto: false });
  expect([stored('vendite'), stored('prodotto')]).toEqual(['true', 'false']);
});

test('opening a group closes the others, closing one leaves them', async () => {
  const { result, act } = await renderHook(() => useMenuPreferences());

  await act(() => result.current.toggleMenu('prodotto', false));
  expect(result.current.menuStates).toEqual({ ...ALL_OPEN, prodotto: false });

  await act(() => result.current.toggleMenu('vendite', true));
  expect(result.current.menuStates).toEqual({ ...ALL_CLOSED, vendite: true });
  expect([stored('vendite'), stored('prodotto')]).toEqual(['true', 'false']);
});

test('a click made before the server answers is kept, in the browser too', async () => {
  const { result, rerender, act } = await renderHook(() => useMenuPreferences());
  await act(() => result.current.toggleMenu('vendite', false));

  h.states = { vendite: true, prodotto: false };
  await rerender();

  expect(result.current.menuStates).toEqual({ ...ALL_OPEN, vendite: false, prodotto: false });
  expect([stored('vendite'), stored('prodotto')]).toEqual(['false', 'false']);
});

test('clicks are saved once, 2 s after the last', async () => {
  h.states = ALL_CLOSED;
  const { result, act } = await renderHook(() => useMenuPreferences());
  await act(() => result.current.toggleMenu('vendite', true));
  vi.advanceTimersByTime(1500);
  await act(() => result.current.toggleMenu('prodotto', true));
  vi.advanceTimersByTime(1500);
  expect(h.save).not.toHaveBeenCalled();

  vi.advanceTimersByTime(500);
  expect(h.save.mock.calls).toEqual([[{ ...ALL_CLOSED, prodotto: true }]]);
});

test('a click not saved yet is saved on leaving the app or the page', async () => {
  h.states = ALL_CLOSED;
  const { result, act, unmount } = await renderHook(() => useMenuPreferences());
  await act(() => result.current.toggleMenu('vendite', true));
  window.dispatchEvent(new Event('beforeunload'));
  expect(h.save).toHaveBeenLastCalledWith({ ...ALL_CLOSED, vendite: true });

  h.save.mockClear();
  await act(() => result.current.toggleMenu('prodotto', true));
  await unmount();
  expect(h.save).toHaveBeenCalledWith({ ...ALL_CLOSED, prodotto: true });
});

test('leaving without a click saves nothing: the browser\'s states would replace the server\'s', async () => {
  const { unmount } = await renderHook(() => useMenuPreferences());
  await unmount();

  expect(h.save).not.toHaveBeenCalled();
});

test('a click whose save failed is saved again on leaving', async () => {
  h.states = ALL_CLOSED;
  const { result, act, unmount } = await renderHook(() => useMenuPreferences());
  await act(() => result.current.toggleMenu('vendite', true));
  vi.advanceTimersByTime(2000);
  h.failSave();
  h.save.mockClear();

  await unmount();
  expect(h.save).toHaveBeenCalledWith({ ...ALL_CLOSED, vendite: true });
});
