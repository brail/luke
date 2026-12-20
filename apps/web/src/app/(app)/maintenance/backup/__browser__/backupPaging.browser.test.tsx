import { beforeEach, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import type { BackupRecord } from '@luke/core';

import BackupPage from '../page';

/**
 * The backup table pages (#108): past the first 50 backups it offers the next page instead of
 * presenting the first one as the whole list, shows every loaded page, and keeps polling while a
 * backup on any loaded page is still running.
 */

type InfiniteOptions = {
  refetchInterval: (query: { state: { data?: { pages: Array<{ items: BackupRecord[] }> } } }) => number | false;
};

const h = vi.hoisted(() => ({
  pages: [] as Array<{ items: BackupRecord[] }>,
  hasNextPage: true,
  fetchNextPage: vi.fn(),
  options: undefined as InfiniteOptions | undefined,
}));

vi.mock('../../../../../lib/trpc', () => {
  const mutation = { useMutation: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }) };
  return {
    trpc: {
      useUtils: () => ({}),
      maintenance: {
        backup: {
          list: {
            useInfiniteQuery: (_input: unknown, options: InfiniteOptions) => {
              h.options = options;
              return {
                data: { pages: h.pages },
                isLoading: false,
                hasNextPage: h.hasNextPage,
                isFetchingNextPage: false,
                fetchNextPage: h.fetchNextPage,
              };
            },
          },
          checkRestoreCompatibility: { useQuery: () => ({ data: undefined }) },
          create: mutation,
          delete: mutation,
          restore: mutation,
          runMigrationBridge: mutation,
          prepareExport: mutation,
        },
      },
    },
  };
});
vi.mock('../../../../../hooks/usePermission', () => ({ usePermission: () => ({ can: () => true }) }));
vi.mock('../../../../../hooks/useFormatDate', () => ({
  useFormatDate: () => new Proxy({}, { get: () => () => '—' }),
}));
vi.mock('../../../../../components/maintenance/BackupCreateDialog', () => ({ BackupCreateDialog: () => null }));
vi.mock('../../../../../components/maintenance/BackupExportDialog', () => ({ BackupExportDialog: () => null }));
vi.mock('../../../../../components/maintenance/BackupImportDialog', () => ({ BackupImportDialog: () => null }));
vi.mock('../../../../../components/maintenance/BackupScheduleCard', () => ({ BackupScheduleCard: () => null }));
vi.mock('../../../../../components/maintenance/RestoreConfirmDialog', () => ({ RestoreConfirmDialog: () => null }));

const backup = (n: number, status: BackupRecord['status'] = 'COMPLETED'): BackupRecord => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  filename: `backup-${n}.enc`,
  scope: 'DB',
  trigger: 'MANUAL',
  status,
  label: `Backup ${n}`,
  sourceBackupId: null,
  sizeBytesEncrypted: '1024',
  checksumSha256: null,
  fileCount: null,
  appVersion: null,
  schemaMigrationName: null,
  errorMessage: null,
  createdById: null,
  startedAt: '2026-06-01T08:00:00.000Z',
  completedAt: '2026-06-01T08:01:00.000Z',
  createdAt: '2026-06-01T08:00:00.000Z',
});

const page = (from: number, to: number) => ({ items: Array.from({ length: to - from + 1 }, (_, i) => backup(from + i)) });

beforeEach(() => {
  h.fetchNextPage.mockClear();
  h.hasNextPage = true;
  h.pages = [page(1, 50)];
});

test('past the first page it offers the next one, and asks for it', async () => {
  const screen = await render(<BackupPage />);

  await expect.element(screen.getByText('50 mostrati')).toBeInTheDocument();
  await screen.getByRole('button', { name: 'Carica altri' }).click();

  expect(h.fetchNextPage).toHaveBeenCalledOnce();
});

test('shows the backups of every loaded page, row 51 included, and no button after the last', async () => {
  h.pages = [page(1, 50), page(51, 52)];
  h.hasNextPage = false;
  const screen = await render(<BackupPage />);

  await expect.element(screen.getByText('Backup 51')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Carica altri' }).query()).toBeNull();
});

test('keeps polling while a backup on a later page is unfinished', async () => {
  await render(<BackupPage />);
  const refetchInterval = h.options!.refetchInterval;

  const done = { pages: [page(1, 50), page(51, 52)] };
  const running = { pages: [page(1, 50), { items: [backup(51, 'RUNNING')] }] };

  expect([refetchInterval({ state: { data: done } }), refetchInterval({ state: { data: running } })]).toEqual([false, 3000]);
});
