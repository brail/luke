import { fullName } from '@luke/core';
import type { Prisma, PrismaClient } from '@luke/db';

/**
 * A person named in a record another user reads — a team member, an assignee, a share candidate:
 * the id, the username and the display name, nothing else. The account's other fields are read
 * through the users procedures.
 */
export const PERSON_REFERENCE_SELECT = {
  id: true,
  username: true,
  firstName: true,
  lastName: true,
} as const satisfies Prisma.UserSelect;

/** How a list of person references is sorted: by last name, first name, then id for namesakes. */
export const PERSON_REFERENCE_ORDER = [
  { lastName: 'asc' },
  { firstName: 'asc' },
  { id: 'asc' },
] as const satisfies Prisma.UserOrderByWithRelationInput[];

/** The caller's name as the author of a file they export; the session's username if their row is gone. */
export async function exportAuthor(prisma: PrismaClient, caller: { id: string; username: string }): Promise<string> {
  return fullName((await prisma.user.findUnique({ where: { id: caller.id }, select: PERSON_REFERENCE_SELECT })) ?? caller);
}
