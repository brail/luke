/**
 * Whether this API instance serves production, read once at boot from `LUKE_INSTANCE_ROLE` (#200),
 * and which outside systems it may call, from `LUKE_OUTBOUND_ALLOW` (#309, ADR-058).
 *
 * An environment variable rather than an AppConfig key: a restore replaces `app_configs` with the
 * backup's, so a role stored there would come back as production's. A non-production instance (the
 * RC) restores a production backup without production's outbound settings
 * (`lib/backup/nonProductionRestore.ts`). Absent means production, the behaviour before the role
 * existed; any other value stops the boot, so a typo cannot silently restore production's settings.
 */

import { initOutboundPolicy, OUTBOUND_FAMILIES, type OutboundPolicy } from '@luke/core/server';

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

/**
 * The outbound policy for `role`: every family on production, only the listed ones (none when
 * unset) on a non-production instance. Strict, like the role: an empty item, an unknown family, or
 * any value on production (it would read as a limit production does not apply) stops the boot.
 *
 * @param raw - Value of `LUKE_OUTBOUND_ALLOW`: comma-separated families of `OUTBOUND_FAMILIES`.
 * @throws {InstanceRoleConfigError} for any value the rules above refuse.
 */
export function parseOutboundAllow(raw: string | undefined, role: InstanceRole): OutboundPolicy {
  if (role === 'production') {
    if (raw !== undefined) {
      throw new InstanceRoleConfigError('LUKE_OUTBOUND_ALLOW applies only to a non-production instance: unset it on production');
    }
    return 'all';
  }
  if (raw === undefined) return new Set();
  return new Set(
    raw.split(',').map(item => {
      const family = OUTBOUND_FAMILIES.find(f => f === item.trim());
      if (!family) {
        throw new InstanceRoleConfigError(
          `LUKE_OUTBOUND_ALLOW lists families of ${OUTBOUND_FAMILIES.join(', ')}, comma-separated; got ${JSON.stringify(raw)}`
        );
      }
      return family;
    })
  );
}

/**
 * Sets this process's role and outbound policy from the two bootstrap variables, before anything
 * connects. Every entry point that reaches an outbound adapter calls it (the server, the scripts):
 * until then, every outbound call is refused.
 *
 * @throws {InstanceRoleConfigError} for a value `parseInstanceRole` or `parseOutboundAllow` refuses.
 */
export function initInstance(raw: { role: string | undefined; outboundAllow: string | undefined }): InstanceRole {
  const role = parseInstanceRole(raw.role);
  const outbound = parseOutboundAllow(raw.outboundAllow, role);
  setInstanceRole(role);
  initOutboundPolicy(outbound);
  return role;
}
