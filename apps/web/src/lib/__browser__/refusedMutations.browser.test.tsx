import { QueryClient, QueryClientProvider, useMutation, type UseMutationOptions } from '@tanstack/react-query';
import { afterEach, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { useConfigQuery } from '../useConfigQuery';
import { useStandardMutation } from '../useStandardMutation';

/** The shared helpers report a refusal themselves, so a caller that ignores the outcome leaves no unhandled rejection. */

const h = vi.hoisted(() => ({ toastError: vi.fn() }));

vi.mock('../trpc', () => {
  const refused = {
    useMutation: (options: UseMutationOptions<unknown, unknown, unknown>) =>
      useMutation({ ...options, mutationFn: () => Promise.reject(new Error('Rifiutato')) }),
  };
  return {
    trpc: {
      useUtils: () => ({}),
      config: { list: { useQuery: () => ({ data: undefined, isLoading: false, error: null }) }, set: refused, update: refused, delete: refused },
    },
  };
});
vi.mock('sonner', () => ({ toast: { error: h.toastError, success: vi.fn() } }));

afterEach(() => h.toastError.mockClear());

function StandardMutation() {
  const { mutate, isPending } = useStandardMutation({
    mutateFn: (_input: string) => Promise.reject(new Error('Rifiutato')),
    onErrorMessage: 'Errore nel salvataggio',
  });
  return <button type="button" disabled={isPending} onClick={() => void mutate('x')}>Esegui</button>;
}

function ConfigDelete() {
  const { deleteConfig } = useConfigQuery();
  return <button type="button" onClick={() => void deleteConfig('auth.strategy')}>Esegui</button>;
}

test.each([
  ['useStandardMutation', StandardMutation],
  ['useConfigQuery deleteConfig', ConfigDelete],
])('%s: a refusal toasts once and rejects nowhere', async (_name, Component) => {
  const screen = await render(<QueryClientProvider client={new QueryClient()}><Component /></QueryClientProvider>);

  await screen.getByRole('button', { name: 'Esegui' }).click();

  await expect.poll(() => h.toastError.mock.calls.length).toBe(1);
  // Vitest fails the run on an unhandled rejection; the browser reports it in a later task.
  await new Promise(resolve => setTimeout(resolve, 50));
  await expect.element(screen.getByRole('button', { name: 'Esegui' })).toBeEnabled();
});
