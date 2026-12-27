import { expect, it, vi } from 'vitest';

import type { PrismaClient } from '@luke/db';

import { exportAuthor } from '../personReference';

/** The author every export prints: one rule, whatever the file. */
it.each([
  ['first and last name', { firstName: 'Ada', lastName: 'Rossi', username: 'ada' }, 'Ada Rossi'],
  ['the username without a first name', { firstName: '', lastName: 'Rossi', username: 'ada' }, 'ada'],
  ['the username without any name', { firstName: '', lastName: '', username: 'ada' }, 'ada'],
  ["the session's username when the row is gone", null, 'session-name'],
])('is %s', async (_case, row, author) => {
  // Only the one read `exportAuthor` makes.
  const prisma = { user: { findUnique: vi.fn().mockResolvedValue(row) } } as unknown as PrismaClient;

  expect(await exportAuthor(prisma, { id: 'u1', username: 'session-name' })).toBe(author);
});
