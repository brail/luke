import type { Prisma } from '@luke/db';

import { lockUserEmail } from './emailHelpers';

interface IdentityRow {
  provider: string;
  providerId: string;
}

/**
 * The LOCAL identity a password of this account lives on: the one filed under its current username,
 * which is how local sign-in finds it (`authenticateLocal`). Every reader and writer of a local
 * password goes through this rule. The credential may not exist yet: a forced local access writes none.
 */
export function localIdentityOf<I extends IdentityRow>(user: { username: string; identities: I[] }): I | undefined {
  return user.identities.find(identity => identity.provider === 'LOCAL' && identity.providerId === user.username);
}

/** `localIdentityOf`, when it holds a password: the account can sign in locally. */
export function localCredentialOf<I extends IdentityRow & { localCredential: object | null }>(
  user: { username: string; identities: I[] }
): (I & { localCredential: NonNullable<I['localCredential']> }) | undefined {
  const identity = localIdentityOf(user);
  // `as`: narrowed by the check, which TypeScript does not carry through the generic.
  return identity?.localCredential ? (identity as I & { localCredential: NonNullable<I['localCredential']> }) : undefined;
}

/** Whether the email check of a local sign-in passes: verification off, or the address verified. */
export function emailAdmitsLocal(requireEmailVerification: boolean, emailVerifiedAt: Date | null): boolean {
  return !requireEmailVerification || emailVerifiedAt !== null;
}

/**
 * `localIdentityOf` the account as it is under its row lock (`lockUserEmail`), held until the
 * caller's transaction commits: the username and the identities are read after the lock, so a rename or
 * a revocation meanwhile is done, or waits.
 */
export async function lockLocalIdentity(tx: Prisma.TransactionClient, userId: string): Promise<{ id: string } | undefined> {
  await lockUserEmail(tx, userId);
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { username: true, identities: { select: { id: true, provider: true, providerId: true } } },
  });
  return user ? localIdentityOf(user) : undefined;
}
