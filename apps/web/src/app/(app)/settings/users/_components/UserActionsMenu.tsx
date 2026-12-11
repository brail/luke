'use client';

import {
  MoreHorizontal,
  Edit,
  UserX,
  LogOut,
  Trash2,
  Mail,
  Settings2,
  Shield,
  KeyRound,
  Lock,
  X,
} from 'lucide-react';
import React from 'react';
import { toast } from 'sonner';

import { Button } from '../../../../../components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../../../../components/ui/dropdown-menu';
import { usePermission } from '../../../../../hooks/usePermission';
import { useRefresh } from '../../../../../lib/refresh';
import { trpc } from '../../../../../lib/trpc';
import { useStandardMutation } from '../../../../../lib/useStandardMutation';

import { UserListItem, UserActionHandlers } from './types';

interface UserActionsMenuProps {
  user: UserListItem;
  currentUserId: string;
  handlers: UserActionHandlers;
}

/**
 * Dropdown action menu for a single user row, with self-action guards.
 * @param user - The user the actions apply to.
 * @param currentUserId - ID of the currently logged-in user, used to block self-destructive actions.
 * @param handlers - Callbacks for each available action (edit, disable, hard-delete, revoke sessions, manage access, force/revoke local access).
 */
export function UserActionsMenu({
  user,
  currentUserId,
  handlers,
}: UserActionsMenuProps) {
  const isSelfAction = user.id === currentUserId;
  const refresh = useRefresh();
  const { can } = usePermission();

  const canUpdate = can('users:update');
  const canDelete = can('users:delete');
  // Section overrides are an administrator's alone (`sectionAccess.set` requires `*:*`).
  const canManageAccess = can('*:*');

  // Mutation tRPC
  const sendVerifyMutation =
    trpc.auth.requestEmailVerificationAdmin.useMutation();
  const forceVerifyMutation = trpc.users.forceVerifyEmail.useMutation();

  // Standard mutations
  const { mutate: sendVerify } = useStandardMutation({
    mutateFn: sendVerifyMutation.mutateAsync,
    onSuccessMessage: 'Email di verifica inviata',
    onErrorMessage: 'Errore invio email',
    entityMessages: { PRECONDITION_FAILED: 'Impossibile inviare email. Verifica SMTP.' },
  });

  const { mutate: forceVerify } = useStandardMutation({
    mutateFn: forceVerifyMutation.mutateAsync,
    invalidate: refresh.users,
    onSuccess: data => toast.success(data.message),
    onErrorMessage: 'Errore',
  });

  // Without any edit permission, do not show the menu
  if (!canUpdate && !canDelete) return null;

  const handleEdit = () => {
    handlers.onEdit(user);
  };

  const handleDisable = () => {
    // Double protection: check here too before proceeding
    if (isSelfAction) {
      toast.error('Non puoi disattivare il tuo stesso account');
      return;
    }
    handlers.onDisable(user);
  };

  const handleRevokeSessions = () => {
    // Guard: no self-revocation
    if (isSelfAction) {
      toast.error(
        'Non puoi revocare le tue stesse sessioni da qui. Usa il profilo personale.'
      );
      return;
    }
    handlers.onRevokeSessions(user);
  };

  const handleHardDelete = () => {
    // Double protection: check here too before proceeding
    if (isSelfAction) {
      toast.error('Non puoi eliminare il tuo stesso account');
      return;
    }
    handlers.onHardDelete(user);
  };

  const handleRevokeLocalAccess = () => {
    // Same self-lockout guard as revoke-sessions (this also bumps tokenVersion,
    // ending the caller's own session mid-action) — mirrors the server-side check.
    if (isSelfAction) {
      toast.error('Non puoi revocare il tuo stesso accesso locale.');
      return;
    }
    handlers.onRevokeLocalAccess(user);
  };

  const hasExternalIdentity = user.identities.some(
    identity => identity.provider !== 'LOCAL'
  );
  const hasLocalIdentity = user.identities.some(
    identity => identity.provider === 'LOCAL'
  );

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" className="h-8 w-8 p-0">
          <span className="sr-only">Apri menu</span>
          <MoreHorizontal className="h-4 w-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {canUpdate && (
          <DropdownMenuItem onClick={handleEdit}>
            <Edit className="mr-2 h-4 w-4" />
            Modifica
          </DropdownMenuItem>
        )}
        {canManageAccess && (
          <DropdownMenuItem onClick={() => handlers.onManageAccess(user)}>
            <Settings2 className="mr-2 h-4 w-4" />
            Gestisci accesso
          </DropdownMenuItem>
        )}
        {canUpdate && (
          <DropdownMenuItem
            onClick={handleDisable}
            disabled={!user.isActive || isSelfAction}
          >
            <UserX className="mr-2 h-4 w-4" />
            Disattiva
          </DropdownMenuItem>
        )}
        {canUpdate && <DropdownMenuSeparator />}
        {canUpdate && !user.emailVerifiedAt && (
          <>
            <DropdownMenuItem
              onClick={async () => {
                await sendVerify({ userId: user.id });
              }}
              disabled={sendVerifyMutation.isPending}
            >
              <Mail className="mr-2 h-4 w-4" />
              Invia email verifica
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={async () => {
                await forceVerify({
                  userId: user.id,
                  verified: true,
                });
              }}
              disabled={forceVerifyMutation.isPending}
            >
              <Shield className="mr-2 h-4 w-4" />
              Forza verifica
            </DropdownMenuItem>
          </>
        )}
        {canUpdate && user.emailVerifiedAt && (
          <DropdownMenuItem
            onClick={async () => {
              await forceVerify({
                userId: user.id,
                verified: false,
              });
            }}
            disabled={forceVerifyMutation.isPending}
          >
            <X className="mr-2 h-4 w-4" />
            Rimuovi verifica
          </DropdownMenuItem>
        )}
        {canUpdate && (
          <>
            <DropdownMenuSeparator />
            {hasExternalIdentity && (
              <DropdownMenuItem
                onClick={() => handlers.onForceLocalAccess(user)}
                className="text-orange-600 focus:text-orange-600"
              >
                <KeyRound className="mr-2 h-4 w-4" />
                {hasLocalIdentity
                  ? 'Reinvia link accesso locale'
                  : 'Forza accesso locale'}
              </DropdownMenuItem>
            )}
            {hasLocalIdentity && hasExternalIdentity && (
              <DropdownMenuItem
                onClick={handleRevokeLocalAccess}
                disabled={isSelfAction}
                className="text-orange-600 focus:text-orange-600"
              >
                <Lock className="mr-2 h-4 w-4" />
                Revoca accesso locale
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              onClick={handleRevokeSessions}
              className="text-orange-600 focus:text-orange-600"
            >
              <LogOut className="mr-2 h-4 w-4" />
              Logout da tutti i dispositivi
            </DropdownMenuItem>
          </>
        )}
        {canDelete && (
          <DropdownMenuItem
            onClick={handleHardDelete}
            disabled={isSelfAction}
            className="text-destructive focus:text-destructive"
          >
            <Trash2 className="mr-2 h-4 w-4" />
            Elimina
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
