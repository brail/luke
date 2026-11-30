/**
 * Whether this API instance serves production, read once at boot from `LUKE_INSTANCE_ROLE` (#200).
 *
 * An environment variable rather than an AppConfig key: a restore replaces `app_configs` with the
 * backup's, so a role stored there would come back as production's. A non-production instance (the
 * RC) restores a production backup without production's outbound settings
 * (`lib/backup/nonProductionRestore.ts`). Absent means production, the behaviour before the role
 * existed; any other value stops the boot, so a typo cannot silently restore production's settings.
 */

export const INSTANCE_ROLES = ['production', 'non-production'] as const;
export type InstanceRole = (typeof INSTANCE_ROLES)[number];

export class InstanceRoleConfigError extends Error {}

/**
 * @param raw - Value of `LUKE_INSTANCE_ROLE`.
 * @throws {InstanceRoleConfigError} for any value other than absent or one of `INSTANCE_ROLES`.
 */
export function parseInstanceRole(raw: string | undefined): InstanceRole {
  if (raw === undefined) return 'production';
  const role = INSTANCE_ROLES.find(r => r === raw);
  if (!role) {
    throw new InstanceRoleConfigError(
      `LUKE_INSTANCE_ROLE must be one of ${INSTANCE_ROLES.join(', ')} or unset; got ${JSON.stringify(raw)}`
    );
  }
  return role;
}

let current: InstanceRole = 'production';

/** Sets the role parsed at boot (`server.ts`); tests set it the same way. */
export function setInstanceRole(role: InstanceRole): void {
  current = role;
}

/** This instance's role: production until `setInstanceRole` says otherwise. */
export function instanceRole(): InstanceRole {
  return current;
}
