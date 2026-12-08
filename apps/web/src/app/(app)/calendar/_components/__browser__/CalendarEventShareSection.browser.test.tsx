import { expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { CalendarEventShareSection, NO_SHARE_CHANGE, type ShareDelta } from '../CalendarEventShareSection';

/**
 * "Condivisa con" saves nothing itself (#256): ticking edits the dialog's share delta — a person not
 * shared with is granted, a saved share is revoked, and undoing either takes it back out of the delta.
 */

const h = vi.hoisted(() => ({
  candidates: {
    data: [
      { id: '00000000-0000-4000-8000-0000000000a1', firstName: 'Anna', lastName: 'Rossi', username: 'anna', alreadyGranted: false },
      { id: '00000000-0000-4000-8000-0000000000a2', firstName: 'Bruno', lastName: 'Verdi', username: 'bruno', alreadyGranted: true },
    ],
    isLoading: false,
    error: null,
  },
}));

vi.mock('../../../../../lib/trpc', () => ({
  trpc: { seasonCalendar: { listGrantCandidates: { useQuery: () => h.candidates } } },
}));

const [ANNA, BRUNO] = h.candidates.data.map(c => c.id);

async function renderSection(delta: ShareDelta, onChange = vi.fn()) {
  const screen = await render(
    <CalendarEventShareSection planningGroupId="g1" visibilityFunctionIds={[]} eventId="e1" delta={delta} onChange={onChange} />
  );
  return { screen, onChange };
}

test('shows saved shares ticked, and saves nothing itself', async () => {
  const { screen } = await renderSection(NO_SHARE_CHANGE);

  await expect.element(screen.getByRole('checkbox', { name: /Bruno Verdi/ })).toBeChecked();
  await expect.element(screen.getByRole('checkbox', { name: /Anna Rossi/ })).not.toBeChecked();
  expect(screen.getByRole('button').query()).toBeNull();
});

test('ticking a person grants, unticking a saved share revokes', async () => {
  const { screen, onChange } = await renderSection(NO_SHARE_CHANGE);

  await screen.getByRole('checkbox', { name: /Anna Rossi/ }).click();
  expect(onChange).toHaveBeenLastCalledWith({ grant: [ANNA], revoke: [] });
  await screen.getByRole('checkbox', { name: /Bruno Verdi/ }).click();
  expect(onChange).toHaveBeenLastCalledWith({ grant: [], revoke: [BRUNO] });
});

test('undoing a pending change takes it out of the delta', async () => {
  const { screen, onChange } = await renderSection({ grant: [ANNA], revoke: [BRUNO] });

  await screen.getByRole('checkbox', { name: /Anna Rossi/ }).click();
  expect(onChange).toHaveBeenLastCalledWith({ grant: [], revoke: [BRUNO] });
  await screen.getByRole('checkbox', { name: /Bruno Verdi/ }).click();
  expect(onChange).toHaveBeenLastCalledWith({ grant: [ANNA], revoke: [] });
});
