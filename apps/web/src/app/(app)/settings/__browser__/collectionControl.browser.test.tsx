import { beforeEach, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import CollectionControlPage from '../collection-control/page';

/**
 * An emptied "Da (gg)" used to be saved as 0 (`parseInt('') || 0`) and a decimal one truncated,
 * moving the band's start without asking. Both are now refused on save with a message.
 */

const h = vi.hoisted(() => {
  let cached: { override: unknown; result: unknown } | undefined;
  const state = {
    mutate: vi.fn(),
    toastError: vi.fn(),
    perPhaseOverride: undefined as Record<string, unknown> | undefined,
    thresholdsResult: (base: object) => {
      if (!cached || cached.override !== state.perPhaseOverride) {
        cached = {
          override: state.perPhaseOverride,
          result: { data: { ...base, perPhaseOverride: state.perPhaseOverride }, isPending: false, error: null, refetch: vi.fn() },
        };
      }
      return cached.result;
    },
  };
  return state;
});

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('sonner', () => ({ toast: { error: h.toastError, success: vi.fn() } }));
vi.mock('../../../../hooks/usePermission', () => ({ usePermission: () => ({ can: () => true }) }));
vi.mock('../../../../lib/trpc', () => {
  const thresholds = {
    default: { bands: [{ minDaysToDeadline: 5, maxDaysToDeadline: null, color: '#15803D', label: 'In tempo', emphasis: 'outline' }] },
    completedBand: { color: '#15803D', label: 'Concluso', emphasis: 'solid' },
    completedLateBand: { color: '#B91C1C', label: 'Concluso in ritardo', emphasis: 'solid' },
  };
  return {
    trpc: {
      useUtils: () => ({ phaseAlert: { thresholds: { invalidate: vi.fn() } } }),
      phaseAlert: {
        // One result object per fixture: the page copies it into state on each new reference.
        thresholds: { useQuery: () => h.thresholdsResult(thresholds) },
        updateThresholds: { useMutation: () => ({ mutate: h.mutate, isPending: false }) },
      },
      phase: {
        list: {
          useQuery: () => ({
            data: [
              { id: 'p0', value: 'DESIGN', label: 'Design', isActive: true },
              { id: 'p1', value: 'ARCHIVIO', label: 'Archivio', isActive: false },
            ],
          }),
        },
      },
    },
  };
});

beforeEach(() => {
  h.mutate.mockClear();
  h.toastError.mockClear();
  h.perPhaseOverride = undefined;
});

// Emptied: `parseInt` made it 0. Decimal: `parseInt` truncated it, `valueAsNumber` keeps it for the schema.
test.each([['an emptied', ''], ['a decimal', '1.5']])('%s band start is refused with a message, not saved', async (_, typed) => {
  const screen = await render(<CollectionControlPage />);
  await screen.getByRole('spinbutton', { name: 'Da giorni' }).fill(typed);
  await screen.getByRole('button', { name: 'Salva Configurazione' }).click();

  expect(h.mutate).not.toHaveBeenCalled();
  expect(h.toastError).toHaveBeenCalledWith('Configurazione non valida', {
    description: 'I giorni di ogni fascia devono essere numeri interi',
  });
});

test('an override saved on a retired phase is headed by its label, marked, not by its code (#251)', async () => {
  h.perPhaseOverride = { ARCHIVIO: { bands: [{ minDaysToDeadline: 5, maxDaysToDeadline: null, color: '#15803D', label: 'In tempo', emphasis: 'outline' }] } };
  const screen = await render(<CollectionControlPage />);

  await expect.element(screen.getByRole('heading', { name: 'Archivio (non attiva)' })).toBeVisible();
});

test('a new override is offered on the active phases only, not on a retired one (#251)', async () => {
  const screen = await render(<CollectionControlPage />);

  await screen.getByRole('combobox').filter({ hasText: 'Seleziona una fase' }).click();

  await expect.element(screen.getByRole('option', { name: 'Design' })).toBeVisible();
  expect(screen.getByRole('option').elements().map(o => o.textContent)).not.toContain('Archivio');
});

test('the thresholds being edited stay on a re-render, and follow the stored ones when they change', async () => {
  const screen = await render(<CollectionControlPage />);
  const days = screen.getByRole('spinbutton', { name: 'Da giorni' });
  await days.fill('9');
  await screen.rerender(<CollectionControlPage />);
  await expect.element(days).toHaveValue(9);

  h.perPhaseOverride = {};
  await screen.rerender(<CollectionControlPage />);
  await expect.element(days).toHaveValue(5);
});
