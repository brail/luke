import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';

import { CalendarEventNoteDialog } from '../CalendarEventNoteDialog';

/**
 * The note saves itself on blur and on Cmd+Enter while the user may still be writing. What is typed
 * during a save, or right after it, is neither replaced by the note read again nor shown as saved.
 */

const h = vi.hoisted(() => ({
  save: vi.fn(),
  /** The callback of the last render: the one TanStack Query calls, for a pending mutation too. */
  onSuccess: (): void => {},
}));

vi.mock('../../../../../lib/trpc', () => ({
  trpc: {
    useUtils: () => ({ seasonCalendar: { listMilestones: { invalidate: vi.fn() } } }),
    seasonCalendar: {
      upsertNote: {
        useMutation: (options: { onSuccess: () => void }) => {
          h.onSuccess = options.onSuccess;
          return { mutate: h.save, isPending: false };
        },
      },
    },
  },
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

const dialog = (initialNote: string) => (
  <CalendarEventNoteDialog open onClose={() => undefined} eventId="e1" eventTitle="Lancio" initialNote={initialNote} />
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.useRealTimers();
  h.save.mockReset();
});

test('the note opens with its text and is saved on Cmd+Enter', async () => {
  const screen = await render(dialog('Prima'));
  const note = screen.getByRole('textbox');
  await expect.element(note).toHaveValue('Prima');

  await note.fill('Seconda');
  await userEvent.keyboard('{Meta>}{Enter}{/Meta}');
  expect(h.save).toHaveBeenCalledExactlyOnceWith({ eventId: 'e1', body: 'Seconda' });
  h.onSuccess();
  await expect.element(screen.getByText('✓ salvato')).toBeVisible();

  await screen.rerender(dialog('Seconda'));
  await expect.element(note).toHaveValue('Seconda');
});

test('what is typed during a save stays, unsaved, when the answer and the note read again arrive', async () => {
  const screen = await render(dialog(''));
  const note = screen.getByRole('textbox');
  await note.fill('Uno');
  await userEvent.keyboard('{Meta>}{Enter}{/Meta}');
  await note.fill('Uno due');

  h.onSuccess();
  await screen.rerender(dialog('Uno'));

  await expect.element(note).toHaveValue('Uno due');
  await expect.element(screen.getByText('● non salvato')).toBeVisible();
  await userEvent.keyboard('{Meta>}{Enter}{/Meta}');
  expect(h.save).toHaveBeenLastCalledWith({ eventId: 'e1', body: 'Uno due' });
});

test('what is typed right after a save is still saved once its "saved" mark would have gone', async () => {
  const screen = await render(dialog(''));
  const note = screen.getByRole('textbox');
  await note.fill('Uno');
  await userEvent.keyboard('{Meta>}{Enter}{/Meta}');
  h.onSuccess();
  await screen.rerender(dialog('Uno'));
  await note.fill('Uno due');

  await vi.advanceTimersByTimeAsync(3_000);

  await expect.element(screen.getByText('● non salvato')).toBeVisible();
  await userEvent.keyboard('{Meta>}{Enter}{/Meta}');
  expect(h.save).toHaveBeenLastCalledWith({ eventId: 'e1', body: 'Uno due' });
});

test('a note changed elsewhere shows while nothing is being written', async () => {
  const screen = await render(dialog('Prima'));

  await screen.rerender(dialog('Dal telefono'));

  await expect.element(screen.getByRole('textbox')).toHaveValue('Dal telefono');
});
