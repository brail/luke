import { beforeEach, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import NotificationsPage from '../page';

/** The history pages (#108): it says how many notifications it shows and loads the next page on request. */

const h = vi.hoisted(() => ({ hasNextPage: true, fetchNextPage: vi.fn() }));

vi.mock('../../../../hooks/useNotificationCenter', () => ({
  useNotificationCenter: () => ({
    notifications: [{ id: 'n1' }, { id: 'n2' }],
    hasNextPage: h.hasNextPage,
    isFetchingNextPage: false,
    isLoading: false,
    fetchNextPage: h.fetchNextPage,
    refetch: vi.fn(),
  }),
}));
vi.mock('../../../../components/NotificationRow', () => ({
  NotificationRow: ({ notification }: { notification: { id: string } }) => <p>{notification.id}</p>,
}));
vi.mock('../../../../lib/trpc', () => ({
  trpc: { notifications: { markAsRead: { useMutation: () => ({ mutate: vi.fn() }) } } },
}));

beforeEach(() => {
  h.hasNextPage = true;
  h.fetchNextPage.mockClear();
});

test('while a page follows it says how many notifications it shows and asks for the next one', async () => {
  const screen = await render(<NotificationsPage />);

  await expect.element(screen.getByText('2 mostrati')).toBeInTheDocument();
  await screen.getByRole('button', { name: 'Carica altri' }).click();

  expect(h.fetchNextPage).toHaveBeenCalledOnce();
});

test('no button after the last page', async () => {
  h.hasNextPage = false;
  const screen = await render(<NotificationsPage />);

  await expect.element(screen.getByText('n2')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Carica/ }).query()).toBeNull();
});
