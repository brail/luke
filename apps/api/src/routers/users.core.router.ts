/**
 * Core CRUD procedures for users
 * list, getById, create, update, softDelete, hardDelete
 */

import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { CreateUserInputSchema, Roles, UpdateUserInputSchema, UserHardDeleteInputSchema, UserIdSchema, getLockedFields, hasPermission, privilegedUserUpdateFields, resolveEffectiveProvider } from '@luke/core';
import type { LockedFields, Role } from '@luke/core';
import { invalidateRbacCache } from '@luke/core/server';
import { Prisma } from '@luke/db';

import { APPROVED_USER_WHERE } from '../lib/approvedUsers';
import { logAudit } from '../lib/auditLog';
import { withAuditLog } from '../lib/auditMiddleware';
import { getConfigOrDefault } from '../lib/configManager';
import { lockUserEmail, revokeUserLinks } from '../lib/emailHelpers';
import { FOREIGN_KEYS, isUniqueViolation, refuseOnForeignKey, toErrorCode, toErrorMessage } from '../lib/error';
import { withIdempotency } from '../lib/idempotencyTrpc';
import { acquireLastAdminLock, assertNotLastAdminWithSettingsAccess } from '../lib/lastAdminGuard';
import { createNotification } from '../lib/notifications';
import { hashPassword } from '../lib/password';
import { can, logAccessDenied, requirePermission } from '../lib/permissions';
import { PERSON_REFERENCE_ORDER, PERSON_REFERENCE_SELECT } from '../lib/personReference';
import { getOnlineUserIds, updatePresence } from '../lib/presenceStore';
import { withRateLimit } from '../lib/ratelimit';
import { revokingTransaction } from '../lib/sessionRevocation';
import { router, protectedProcedure, selfProcedure } from '../lib/trpc';
import { LocalAccessRefused, prepareLocalIdentityLocked } from '../services/localAccess.service';
import { assertPasswordMeetsPolicy } from '../services/passwordPolicy.service';
import { acquireCalendarVisibilityLock, CALENDAR_VISIBILITY_EXCLUSIVE_TX, refuseIfLastPersonOnEvents } from '../services/seasonCalendar.service';
import { deleteUserHandler } from '../services/users.service';

/** A password set on an account whose LOCAL identity is filed under another username (#229). */
const LOCAL_IDENTITY_MISFILED =
  "L'accesso locale di questo utente è registrato con un altro username: ripristinalo prima di impostare la password";
/** A first password on an account whose username another account's LOCAL identity holds. */
const LOCAL_IDENTITY_TAKEN =
  "Un accesso locale di un altro account usa già lo username di questo utente: va prima liberato dall'amministratore di sistema.";

export const usersCoreRouter = router({
  /**
   * Lists all non-pending users with optional filters, sorting, and offset pagination; includes online presence status.
   *
   * @auth {users:read}
   * @input {optional: { page, limit, search, role, sortBy, sortOrder }}
   * @output {{ users: User[], total: number, page: number, limit: number, totalPages: number }}
   */
  list: protectedProcedure
    .use(requirePermission('users:read'))
    .input(
      z
        .object({
          page: z.number().int().min(1).default(1),
          limit: z.number().int().min(1).max(100).default(10),
          search: z.string().optional(),
          role: z.enum(Roles).optional(),
          sortBy: z
            .enum([
              'email',
              'username',
              'firstName',
              'lastName',
              'role',
              'isActive',
              'emailVerifiedAt',
              'createdAt',
              'lastLoginAt',
              'provider',
            ])
            .default('createdAt'),
          sortOrder: z.enum(['asc', 'desc']).default('desc'),
        })
        .optional()
    )
    .query(async ({ ctx, input }) => {
      const {
        page = 1,
        limit = 10,
        search,
        role,
        sortBy = 'createdAt',
        sortOrder = 'desc',
      } = input || {};
      const skip = (page - 1) * limit;

      const where: Prisma.UserWhereInput = { pendingApproval: false };

      const term = search?.trim();
      if (term) {
        where.OR = [
          { email: { contains: term, mode: 'insensitive' } },
          { username: { contains: term, mode: 'insensitive' } },
          { firstName: { contains: term, mode: 'insensitive' } },
          { lastName: { contains: term, mode: 'insensitive' } },
        ];
      }

      if (role) {
        where.role = role;
      }

      const selectFields = {
        id: true,
        email: true,
        username: true,
        firstName: true,
        lastName: true,
        role: true,
        isActive: true,
        emailVerifiedAt: true,
        createdAt: true,
        updatedAt: true,
        // Null means the account has never completed a login — the users table renders that
        // as an explicit "Mai" rather than an empty cell.
        lastLoginAt: true,
        identities: {
          select: {
            id: true,
            provider: true,
            // NO providerId (no screen shows it), NO localCredential, NO metadata
          },
        },
      } satisfies Prisma.UserSelect;

      let users: Prisma.UserGetPayload<{ select: typeof selectFields }>[];
      let total: number;

      if (sortBy === 'provider') {
        // Provider isn't a sortable DB column (it's derived from the first
        // linked identity): sorting correctly needs the entire result set,
        // not just the page — otherwise the ordering only holds within the
        // already-extracted page, not globally.
        const all = await ctx.prisma.user.findMany({ where, select: selectFields });
        all.sort((a, b) => {
          // A user may hold more than one identity (e.g. after `forceLocalAccess`) — sort/display
          // by the effective (external-first) provider, not an arbitrary/unordered `[0]`.
          const providerA = resolveEffectiveProvider(a.identities);
          const providerB = resolveEffectiveProvider(b.identities);
          const comparison = providerA.localeCompare(providerB);
          // `id` breaks ties, as in the database sort below: the pages hold one order.
          return (sortOrder === 'asc' ? comparison : -comparison) || a.id.localeCompare(b.id);
        });
        total = all.length;
        users = all.slice(skip, skip + limit);
      } else {
        const [pageUsers, count] = await ctx.prisma.$transaction([
          ctx.prisma.user.findMany({
            where,
            skip,
            take: limit,
            select: selectFields,
            // `lastLoginAt` is nullable and Postgres sorts NULLs first on DESC, which would
            // put every never-logged-in account above the most recently active ones.
            // `id` breaks ties: users sharing the sort value keep one order across the offset pages.
            orderBy: [
              sortBy === 'lastLoginAt' ? { lastLoginAt: { sort: sortOrder, nulls: 'last' } } : { [sortBy]: sortOrder },
              { id: 'asc' },
            ],
          }),
          ctx.prisma.user.count({ where }),
        ]);
        users = pageUsers;
        total = count;
      }

      const onlineIds = getOnlineUserIds();

      return {
        users: users.map(u => ({ ...u, isOnline: onlineIds.has(u.id) })),
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      };
    }),

  /**
   * The users a picker offers — the team member picker (#252): every approved user
   * (`APPROVED_USER_WHERE`) as a person reference, the whole set, no paging. The audit log's actor
   * filter, which also keeps past actors, reads `auditLog.actorOptions`.
   *
   * @auth {users:read}
   * @output {{ id, username, firstName, lastName }[]} — by last name, first name, id.
   */
  listOptions: protectedProcedure
    .use(requirePermission('users:read'))
    .query(({ ctx }) =>
      ctx.prisma.user.findMany({
        where: APPROVED_USER_WHERE,
        select: PERSON_REFERENCE_SELECT,
        orderBy: PERSON_REFERENCE_ORDER,
      }),
    ),

  /**
   * Creates a new user with a local identity and hashed password within a transaction.
   *
   * @auth {users:create}
   * @input {CreateUserInputSchema}
   * @output {User (without sensitive fields)}
   */
  create: protectedProcedure
    .use(requirePermission('users:create'))
    .use(withRateLimit('userMutations'))
    .input(CreateUserInputSchema)
    .use(withIdempotency())
    .use(withAuditLog('USER_CREATE', 'User'))
    .mutation(async ({ input, ctx }) => {
      // Verify that email and username don't already exist
      const existingUser = await ctx.prisma.user.findFirst({
        where: {
          OR: [{ email: input.email }, { username: input.username }],
        },
      });

      if (existingUser) {
        throw new TRPCError({
          code: 'CONFLICT',
          message:
            existingUser.email === input.email
              ? 'Email già esistente'
              : 'Username già esistente',
        });
      }

      await assertPasswordMeetsPolicy(ctx.prisma, input.password);

      const passwordHash = await hashPassword(input.password);
      // A new user reads dates in the business zone until they choose another (ADR-035 (superseded by ADR-036), §New users).
      const timezone = await getConfigOrDefault(ctx.prisma, 'app.defaultTimezone');

      // Create user, identity, and credential in a transaction
      let result;
      try {
        result = await ctx.prisma.$transaction(async tx => {
          // Create user
          const user = await tx.user.create({
            data: {
              email: input.email,
              username: input.username,
              firstName: input.firstName || '',
              lastName: input.lastName || '',
              role: input.role,
              timezone,
              isActive: true,
              pendingApproval: true,
            },
          });

          // Create local identity
          const identity = await tx.identity.create({
            data: {
              userId: user.id,
              provider: 'LOCAL',
              providerId: input.username,
            },
          });

          // Create local credential
          await tx.localCredential.create({
            data: {
              identityId: identity.id,
              passwordHash,
            },
          });

          await logAudit(ctx, {
            action: 'USER_ACCESS_CHANGED',
            targetType: 'User',
            targetId: user.id,
            result: 'SUCCESS',
            metadata: { newRole: user.role, newIsActive: user.isActive },
          }, { tx });

          return user;
        });
      } catch (err) {
        // The uniqueness check above has a race window: a second concurrent
        // request with the same email/username can arrive here before this
        // transaction commits. The DB constraint still holds — here we
        // translate the P2002 into the same CONFLICT as the non-race path,
        // instead of letting it surface as a generic 500.
        if (isUniqueViolation(err, 'users_email_key', 'users_username_key', 'identities_provider_providerId_key')) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Email o username già esistente',
            cause: err,
          });
        }
        throw err;
      }

      // Audit logging handled automatically by the withAuditLog middleware

      // Email sending handled via a post-creation UI dialog
      return {
        id: result.id,
        email: result.email,
        username: result.username,
        firstName: result.firstName,
        lastName: result.lastName,
        role: result.role,
        isActive: result.isActive,
        createdAt: result.createdAt,
        updatedAt: result.updatedAt,
      };
    }),

  /**
   * Updates an existing user's fields, enforcing role/self-modification guards and uniqueness constraints.
   *
   * @auth {users:update}
   * @input {UpdateUserInputSchema}
   * @output {User (without sensitive fields)}
   */
  update: protectedProcedure
    .use(requirePermission('users:update'))
    .use(withRateLimit('userMutations'))
    .input(UpdateUserInputSchema)
    .use(withIdempotency())
    .use(withAuditLog('USER_UPDATE', 'User'))
    .mutation(async ({ input, ctx }) => {
      // `password` is destructured separately from `updateData`: Prisma's `User` has no
      // `password` column (it lives in `LocalCredential.passwordHash` via `Identity`),
      // leaving it inside `updateData` would break `Prisma.UserUpdateInput` at compile time.
      const { id, password, ...updateData } = input;

      // Verify the user exists, with identities
      const existingUser = await ctx.prisma.user.findUnique({
        where: { id },
        include: {
          identities: true,
        },
      });

      if (!existingUser) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Utente non trovato',
        });
      }

      // No identity at all is a valid state: the seeded administrator has none until its first
      // password (`resolveEffectiveProvider([])` is LOCAL). `existingUser` may hold more than one
      // identity (e.g. after `forceLocalAccess` granted a LOCAL identity alongside an existing LDAP
      // one) — `resolveEffectiveProvider` picks the external one deterministically instead of
      // trusting an arbitrary/unordered `identities[0]`.
      const lockedFields = getLockedFields(resolveEffectiveProvider(existingUser.identities));
      const attemptedLockedFields = Object.keys(updateData).filter(field =>
        lockedFields.includes(field as LockedFields)
      );
      if (password !== undefined && lockedFields.includes('password')) {
        attemptedLockedFields.push('password');
      }

      if (attemptedLockedFields.length > 0) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Campo ${attemptedLockedFields.join(', ')} sincronizzato esternamente e non modificabile`,
        });
      }

      // Protection: prevent self-deactivation
      if (
        updateData.isActive === false &&
        existingUser.id === ctx.session.user.id
      ) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Non puoi disattivare il tuo stesso account',
        });
      }

      // Protection: prevent self role-modification
      if (updateData.role && existingUser.id === ctx.session.user.id) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Non puoi modificare il tuo stesso ruolo',
        });
      }

      // Protection: password reset restricted to admin (`*:*`) — `users:update` (the
      // permission for this entire procedure) can be held without `*:*`; without this
      // guard such a holder could take over any account, including an admin's, by resetting
      // its password and authenticating as it.
      if (
        password !== undefined &&
        !can(ctx, '*:*')
      ) {
        logAccessDenied(ctx, { deniedPermissions: ['*:*'] });
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Solo un amministratore può reimpostare la password di un utente',
        });
      }

      // Protection: prevent resetting one's own password from this endpoint — an admin
      // who wants to change their own password uses `me.changePassword` (which requires
      // the current password, a security property this admin-to-admin path doesn't have
      // and must not bypass).
      if (password !== undefined && existingUser.id === ctx.session.user.id) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Usa "Cambia password" nel tuo profilo per modificare la tua password',
        });
      }

      // Protection: on someone else's account, `users:update` alone may change
      // only the fields explicitly classified as editor-permitted. Everything
      // else in the update schema is privileged and needs `*:*`.
      //
      // The privileged set is *derived* from the schema, not enumerated here, so
      // a field added to `UpdateUserInputSchema` is denied by default rather than
      // writable until someone classifies it. That default is the point: this
      // guard originally named the sensitive fields, which fixed the email
      // takeover but left every future field permit-by-omission.
      //
      // Compared against the stored value rather than tested for presence: the
      // edit dialog submits the whole record, so an unchanged field must remain
      // an ordinary save.
      const attemptedPrivilegedFields = privilegedUserUpdateFields().filter(
        field => updateData[field] !== undefined && updateData[field] !== existingUser[field]
      );
      if (
        attemptedPrivilegedFields.length > 0 &&
        !can(ctx, '*:*')
      ) {
        logAccessDenied(ctx, { deniedPermissions: ['*:*'] });
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: `Solo un amministratore può modificare: ${attemptedPrivilegedFields.join(', ')}`,
        });
      }

      // An unchanged username (the edit dialog sends the whole record) is not written at all: the save
      // then takes no rename lock, and cannot revert a rename that commits in the meantime.
      if (updateData.username === existingUser.username) delete updateData.username;

      // If updating email or username, verify they don't already exist
      if (updateData.email || updateData.username) {
        const conflictingUser = await ctx.prisma.user.findFirst({
          where: {
            AND: [
              { id: { not: id } },
              {
                OR: [
                  ...(updateData.email ? [{ email: updateData.email }] : []),
                  ...(updateData.username
                    ? [{ username: updateData.username }]
                    : []),
                ],
              },
            ],
          },
        });

        if (conflictingUser) {
          if (conflictingUser.email === updateData.email) {
            throw new TRPCError({
              code: 'CONFLICT',
              message: 'Email già esistente',
            });
          }
          if (conflictingUser.username === updateData.username) {
            throw new TRPCError({
              code: 'CONFLICT',
              message: 'Username già esistente',
            });
          }
        }
      }

      if (password !== undefined) await assertPasswordMeetsPolicy(ctx.prisma, password);

      // Hash outside the transaction (argon2 is CPU-bound, it must not hold a
      // DB transaction open). Zod has applied the static prefilter and the line
      // above the configured policy, so `password` is `undefined` or acceptable.
      const passwordHash =
        password !== undefined ? await hashPassword(password) : undefined;

      // One answer to "did the address change" for its three effects: unverified, links revoked,
      // the user notified.
      const emailChanged = updateData.email !== undefined && updateData.email !== existingUser.email;

      // A role change or a deactivation must invalidate already-issued tokens.
      // Without the bump, `verifyTokenVersion` keeps passing and
      // `requirePermission` reads the role from the JWT claim, never from the
      // database: the demotion had no effect until the token expired — and
      // `auth.refreshToken`, which re-signed from that same claim, kept
      // postponing it indefinitely. A demoted admin stayed admin forever.
      // Read inside the transaction (not from `existingUser`, computed earlier):
      // a concurrent promotion/demotion on the same user must not be able to
      // skip either this bump or the last-admin guard below.
      let txResult;
      try {
        txResult = await revokingTransaction(ctx.prisma, async (tx, revoke) => {
          // A role or active-state change is recorded with its "before" (#222), and a rename moves
          // the LOCAL identity filed under the username it replaces (#229): lock so `current` is the
          // value the write replaces — the last-admin advisory lock first, then the user row, the
          // order of every path that takes both. Every update takes them, a rare admin write: role,
          // state, username and address all feed the break-glass count a strategy change reads under
          // that lock (#246).
          await acquireLastAdminLock(tx);
          await lockUserEmail(tx, id);
          const current = await tx.user.findUnique({
            where: { id },
            select: { role: true, isActive: true, username: true },
          });
          // Deleted since the read above, by a deletion that held the lock first: nothing to update.
          if (!current) throw new TRPCError({ code: 'NOT_FOUND', message: 'Utente non trovato' });

          if (
            updateData.role !== undefined &&
            updateData.role !== current.role &&
            !can(ctx, '*:*')
          ) {
            logAccessDenied(ctx, { deniedPermissions: ['*:*'] });
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'Solo un amministratore può modificare il ruolo di un utente',
            });
          }

          // An identity change revokes sessions for the same reason a role or
          // password change does: after it, the account is reachable by a
          // different person through account recovery, so tokens issued to the
          // previous holder must stop being honoured.
          const changesIdentity = attemptedPrivilegedFields.length > 0;

          const revokesSessions =
            (updateData.role !== undefined && updateData.role !== current.role) ||
            (updateData.isActive !== undefined &&
              updateData.isActive !== current.isActive) ||
            passwordHash !== undefined ||
            changesIdentity;

          const removesAdminPrivilege =
            current.role === 'admin' &&
            ((updateData.role !== undefined && updateData.role !== 'admin') ||
              updateData.isActive === false);

          if (removesAdminPrivilege) {
            await assertNotLastAdminWithSettingsAccess(
              tx,
              id,
              "Non puoi rimuovere i privilegi amministrativi dall'ultimo amministratore del sistema"
            );
          }

          // The guard above + `getLockedFields`/`resolveEffectiveProvider` guarantee that, if we
          // get here with `passwordHash` set, the account signs in locally: its LOCAL identity, or none
          // at all (the seeded administrator). Read under the row lock, not from `existingUser`: a
          // revocation may have removed it since. Created when missing, and the credential created
          // when the identity has none yet (a forced local access writes none), as a reset does.
          if (passwordHash !== undefined) {
            try {
              await prepareLocalIdentityLocked(tx, id);
            } catch (err) {
              if (err instanceof LocalAccessRefused) {
                throw new TRPCError({ code: 'PRECONDITION_FAILED', message: LOCAL_IDENTITY_MISFILED, cause: err });
              }
              // Another account's LOCAL identity holds this username, left there by a rename before 3.1:
              // not the rename conflict the outer catch answers. Logged with the ids to resolve it.
              if (isUniqueViolation(err, 'identities_provider_providerId_key')) {
                ctx.logger.warn({ userId: id, username: current.username }, 'users.update: a LOCAL identity of another account holds the username');
                throw new TRPCError({ code: 'PRECONDITION_FAILED', message: LOCAL_IDENTITY_TAKEN, cause: err });
              }
              throw err;
            }
            const localIdentity = await tx.identity.findFirstOrThrow({
              where: { userId: id, provider: 'LOCAL' },
              select: { id: true },
            });
            await tx.localCredential.upsert({
              where: { identityId: localIdentity.id },
              create: { identityId: localIdentity.id, passwordHash },
              update: { passwordHash, updatedAt: new Date() },
            });
          }

          const updated = await tx.user.update({
            where: { id },
            data: {
              ...updateData,
              updatedAt: new Date(),
              // A new address inherits nothing from the one it replaces: the
              // recovery flow trusts `email`, and `requireEmailVerification`
              // gates on this column, so carrying the old timestamp over would
              // leave the account verified for an address nobody proved.
              // `me.update` and `me.changeEmail` already do this on the
              // self-service paths; this was the one cross-user path that did
              // not.
              ...(emailChanged ? { emailVerifiedAt: null } : {}),
              ...(revokesSessions ? { tokenVersion: revoke.user(id) } : {}),
            },
          });

          // Local sign-in finds the LOCAL identity by the current username, so it follows the rename
          // (#229): one conditional write, under the row lock above. None moved is fine (an
          // external-only account). One already filed under the new name belongs to another
          // account: the unique index refuses it, answered below.
          if (updateData.username !== undefined && updateData.username !== current.username) {
            await tx.identity.updateMany({
              where: { userId: id, provider: 'LOCAL', providerId: current.username },
              data: { providerId: updated.username },
            });
          }

          // The links mailed to the old address die with it, after the address UPDATE (lock
          // order: the user row, then its links — see `issueUserToken`).
          if (emailChanged) {
            await revokeUserLinks(tx, id);
          }
          // A reset link mailed before the administrator set this password must not undo it. Reset
          // links only: a kept address keeps its verification links.
          if (passwordHash !== undefined) {
            await tx.userToken.deleteMany({ where: { userId: id, type: 'RESET' } });
          }

          // In the transaction: an access change is never saved without its row.
          const roleChanged = updated.role !== current.role;
          const activeChanged = updated.isActive !== current.isActive;
          if (roleChanged || activeChanged) {
            await logAudit(ctx, {
              action: 'USER_ACCESS_CHANGED',
              targetType: 'User',
              targetId: id,
              result: 'SUCCESS',
              metadata: {
                oldRole: roleChanged ? current.role : undefined,
                newRole: roleChanged ? updated.role : undefined,
                oldIsActive: activeChanged ? current.isActive : undefined,
                newIsActive: activeChanged ? updated.isActive : undefined,
              },
            }, { tx });
          }

          return { updated, revokesSessions, current };
        });
      } catch (err) {
        // Same race window as the check above: a second request with the
        // same email/username can commit between the findFirst and this
        // update. The DB constraint still holds — we translate the P2002
        // into the same CONFLICT as the non-race path.
        if (isUniqueViolation(err, 'identities_provider_providerId_key')) {
          // No user holds the name (the pre-check above would have said so): another account's LOCAL
          // identity does, left there by a rename before 3.1. Logged with the ids to resolve it.
          ctx.logger.warn({ userId: id, username: updateData.username }, 'users.update: a LOCAL identity already holds the new username');
          throw new TRPCError({
            code: 'CONFLICT',
            message: "Un accesso locale di un altro account usa già questo username: va prima liberato dall'amministratore di sistema.",
            cause: err,
          });
        }
        if (isUniqueViolation(err, 'users_email_key', 'users_username_key')) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Email o username già esistente',
            cause: err,
          });
        }
        throw err;
      }
      const { updated: updatedUser, current } = txResult;

      // The mutation is already committed: a notification failure must not
      // masquerade as a failure of the update itself.
      if (updateData.role && updateData.role !== current.role) {
        invalidateRbacCache();
        try {
          await createNotification(ctx.prisma, {
            userId: input.id,
            category: 'WORKFLOW',
            title: 'Ruolo aggiornato',
            message: `Il tuo ruolo è cambiato da "${current.role}" a "${updateData.role}"`,
            data: { oldRole: current.role, newRole: updateData.role },
          });
        } catch (err) {
          ctx.logger.error({ err, userId: input.id }, 'Role change notification failed after a successful update');
        }
      }

      if (emailChanged) {
        try {
          await createNotification(ctx.prisma, {
            userId: input.id,
            category: 'WORKFLOW',
            title: 'Email aggiornata',
            message: `L'indirizzo email del tuo account è stato cambiato in "${updateData.email}" da un amministratore`,
            data: { newEmail: updateData.email },
          });
        } catch (err) {
          ctx.logger.error({ err, userId: input.id }, 'Email change notification failed after a successful update');
        }
      }

      if (typeof updateData.isActive === 'boolean' && updateData.isActive !== current.isActive) {
        try {
          await createNotification(ctx.prisma, {
            userId: input.id,
            category: 'WORKFLOW',
            title: updateData.isActive ? 'Account attivato' : 'Account disattivato',
            message: updateData.isActive ? 'Il tuo account è stato attivato' : 'Il tuo account è stato disattivato',
            data: { isActive: updateData.isActive },
          });
        } catch (err) {
          ctx.logger.error({ err, userId: input.id }, 'Active status change notification failed after a successful update');
        }
      }

      if (passwordHash !== undefined) {
        // Dedicated audit entry (in addition to the generic USER_UPDATE from the
        // `withAuditLog` middleware) — `USER_PASSWORD_RESET_BY_ADMIN` is in
        // `CRITICAL_AUDIT_ACTIONS`, so `logAudit` here rethrows if the write fails
        // instead of swallowing it, same pattern as `PASSWORD_CHANGED` in
        // `auth.service.ts`.
        await logAudit(ctx, {
          action: 'USER_PASSWORD_RESET_BY_ADMIN',
          targetType: 'User',
          targetId: id,
          result: 'SUCCESS',
          metadata: { resetBy: ctx.session.user.id },
        });
        try {
          await createNotification(ctx.prisma, {
            userId: input.id,
            category: 'WORKFLOW',
            title: 'Password reimpostata',
            message: 'La tua password è stata reimpostata da un amministratore',
          });
        } catch (err) {
          ctx.logger.error({ err, userId: input.id }, 'Password reset notification failed after a successful update');
        }
      }

      // Audit logging handled automatically by the withAuditLog middleware

      return {
        id: updatedUser.id,
        email: updatedUser.email,
        username: updatedUser.username,
        firstName: updatedUser.firstName,
        lastName: updatedUser.lastName,
        role: updatedUser.role,
        isActive: updatedUser.isActive,
        createdAt: updatedUser.createdAt,
        updatedAt: updatedUser.updatedAt,
      };
    }),

  /**
   * Soft-deletes a user by setting isActive to false without removing the record.
   *
   * @auth {users:delete}
   * @input {UserIdSchema}
   * @output {void}
   */
  softDelete: protectedProcedure
    .use(requirePermission('users:delete'))
    .use(withRateLimit('userMutations'))
    .input(UserIdSchema)
    .use(withAuditLog('USER_DELETE', 'User'))
    .mutation(deleteUserHandler),

  /**
   * Presence heartbeat: updates the online timestamp for the currently authenticated user.
   *
   * @auth {authenticated}
   * @input {none}
   * @output {{ ok: true }}
   */
  heartbeat: selfProcedure.mutation(({ ctx }) => {
    updatePresence(ctx.session.user.id);
    return { ok: true };
  }),

  /**
   * Permanently deletes a user and all cascade relations; blocked for self or last remaining admin.
   *
   * A wrong or missing `confirmPhrase` is rejected in input validation, so it never reaches this
   * body and never reaches the audit log — the same as any other malformed field.
   *
   * @auth {users:delete}
   * @input {UserHardDeleteInputSchema} — user UUID plus the typed confirmation.
   * @output {{ success: true, message: string }}
   */
  hardDelete: protectedProcedure
    .use(requirePermission('users:delete'))
    .use(withRateLimit('userMutations'))
    .input(UserHardDeleteInputSchema)
    .mutation(async ({ input, ctx }) => {
      const user = await ctx.prisma.user.findUnique({
        where: { id: input.id },
      });

      if (!user) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Utente non trovato',
        });
      }

      // Protection: prevent permanent self-deletion
      if (user.id === ctx.session.user.id) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Non puoi eliminare definitivamente il tuo stesso account',
        });
      }

      // Hard delete: deletes user and all relations (cascade)
      try {
        const deletedSnapshot = await revokingTransaction(ctx.prisma, async (tx, revoke) => {
          // The guard's lock before the role is read, as in `update`: the role read is the one the
          // deletion acts on.
          await acquireLastAdminLock(tx);
          // Before the admin guard, which locks the user's row: an event update by this user holds the
          // visibility lock shared and may then need that row (its audit and share rows reference it).
          await acquireCalendarVisibilityLock(tx, 'exclusive');
          const current = await tx.user.findUnique({
            where: { id: input.id },
            select: { role: true, email: true, username: true },
          });
          // Deleted meanwhile by another deletion that held the lock first.
          if (!current) throw new TRPCError({ code: 'NOT_FOUND', message: 'Utente non trovato' });
          if (hasPermission({ role: current.role as Role }, '*:*')) {
            await assertNotLastAdminWithSettingsAccess(
              tx,
              input.id,
              "Non puoi eliminare definitivamente l'ultimo amministratore del sistema"
            );
          }

          await refuseIfLastPersonOnEvents(tx, input.id);
          // The layout revisions a user authored stay in the history (Restrict): their foreign key
          // refuses, at any moment, with an answer instead of a 500 (#343).
          await refuseOnForeignKey(
            FOREIGN_KEYS.layoutRevisionAuthor,
            () => new TRPCError({
              code: 'PRECONDITION_FAILED',
              message: "L'utente ha creato revisioni del collection layout, che restano nello storico: disattivalo invece di eliminarlo definitivamente.",
            }),
            () => tx.user.delete({ where: { id: input.id } })
          );
          // The user is gone: their open tabs sign out now, not at their next call.
          revoke.ended(input.id);

          return current;
        }, CALENDAR_VISIBILITY_EXCLUSIVE_TX);

        // Log SUCCESS after a successful delete — snapshot read inside the
        // transaction (not the outer pre-transaction one): reflects the
        // actually-deleted state even if a concurrent update on the same
        // user happened in the meantime.
        await logAudit(ctx, {
          action: 'USER_HARD_DELETE',
          targetType: 'User',
          targetId: input.id,
          result: 'SUCCESS',
          metadata: {
            deletedEmail: deletedSnapshot.email,
            deletedUsername: deletedSnapshot.username,
            deletedRole: deletedSnapshot.role,
          },
        });

        return { success: true, message: 'Utente eliminato definitivamente' };
      } catch (error) {
        // Log FAILURE in catch
        await logAudit(ctx, {
          action: 'USER_HARD_DELETE',
          targetType: 'User',
          targetId: input.id,
          result: 'FAILURE',
          metadata: {
            errorCode: toErrorCode(error),
            errorMessage: toErrorMessage(error).substring(0, 100),
          },
        });
        throw error;
      }
    }),
});
