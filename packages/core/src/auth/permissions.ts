/**
 * Resource:Action permission system for Luke
 *
 * Implements a granular access control model where each permission
 * is defined as `${Resource}:${Action}` (e.g. 'brands:create', 'users:read').
 *
 * Supports wildcard matching for scalability:
 * - `*:*` = all permissions (admin)
 * - `resource:*` = all actions on a resource (e.g. 'brands:*')
 * - `resource:action` = specific action (e.g. 'brands:create')
 */

import type { Role } from '../rbac.js';

/**
 * Available resources in the Luke system. Each entry represents a functional entity or domain area.
 */
const RESOURCES = {
  BRANDS: 'brands',
  SEASONS: 'seasons',
  USERS: 'users',
  CONFIG: 'config',
  AUDIT: 'audit',
  SETTINGS: 'settings',
  MAINTENANCE: 'maintenance',
  DASHBOARD: 'dashboard',
  PRICING: 'pricing',
  COLLECTION_LAYOUT: 'collection_layout',
  VENDORS: 'vendors',
  SALES: 'sales',
  MERCHANDISING_PLAN: 'merchandising_plan',
  SEASON_CALENDAR: 'season_calendar',
  MILESTONE_TEMPLATE: 'milestone_template',
  PHASE_CATALOG: 'phase_catalog',
  COLLECTION_ALERT: 'collection_alert',
  COMPANY_PROFILE: 'company_profile',
  COMPANY_FUNCTION: 'company_function',
  COMPANY_TEAM: 'company_team',
} as const;

/** Union of all valid resource string values (e.g. `'brands'`, `'users'`). */
export type Resource = (typeof RESOURCES)[keyof typeof RESOURCES];

/** Available actions on resources. `'*'` is the wildcard matching all actions. */
export type Action =
  | 'create'
  | 'read'
  | 'update'
  | 'delete'
  | 'upload'
  | 'sync'
  | 'export'
  | 'revise'
  | 'view_revisions'
  | 'freeze'
  | 'unfreeze'
  | 'uncancel'
  | 'backup_create'
  | 'backup_restore'
  | 'backup_delete'
  | 'backup_export'
  | 'mode_manage'
  | 'read_all'
  | 'configure'
  | '*';

/**
 * A typed permission string in `Resource:Action` form.
 *
 * @example 'brands:create' | 'users:read' | 'settings:*' | '*:*'
 */
export type Permission = `${Resource}:${Action}` | '*:*';

/**
 * Declarative permission requirement for an endpoint, used for documentation and tooling.
 */
export interface PermissionDeclaration {
  required: Permission | Permission[];
  description: string;
}

/** Allowlist of valid actions per resource. Used to expand wildcards. */
export const VALID_RESOURCE_ACTIONS: Record<Resource, readonly Action[]> = {
  [RESOURCES.BRANDS]: ['create', 'read', 'update', 'delete'] as const,
  [RESOURCES.SEASONS]: ['create', 'read', 'update', 'delete'] as const,
  [RESOURCES.USERS]: ['create', 'read', 'update', 'delete'] as const,
  [RESOURCES.CONFIG]: ['read', 'update'] as const,
  [RESOURCES.AUDIT]: ['read', 'read_all'] as const,
  [RESOURCES.SETTINGS]: ['read', 'update'] as const,
  [RESOURCES.MAINTENANCE]: ['read', 'update', 'backup_create', 'backup_restore', 'backup_delete', 'backup_export', 'mode_manage'] as const,
  [RESOURCES.DASHBOARD]: ['read'] as const,
  [RESOURCES.PRICING]: ['read', 'update', 'delete'] as const,
  [RESOURCES.COLLECTION_LAYOUT]: ['read', 'update', 'revise', 'view_revisions', 'configure'] as const,
  [RESOURCES.VENDORS]: ['create', 'read', 'update', 'delete'] as const,
  [RESOURCES.SALES]: ['read', 'sync'] as const,
  [RESOURCES.MERCHANDISING_PLAN]: ['create', 'read', 'update', 'delete'] as const,
  [RESOURCES.SEASON_CALENDAR]: ['create', 'read', 'update', 'delete', 'sync', 'export', 'freeze', 'unfreeze', 'uncancel', 'configure'] as const,
  [RESOURCES.MILESTONE_TEMPLATE]: ['create', 'read', 'update', 'delete'] as const,
  [RESOURCES.PHASE_CATALOG]: ['read', 'update'] as const,
  [RESOURCES.COLLECTION_ALERT]: ['read'] as const,
  [RESOURCES.COMPANY_PROFILE]: ['read', 'update'] as const,
  [RESOURCES.COMPANY_FUNCTION]: ['create', 'read', 'update', 'delete'] as const,
  [RESOURCES.COMPANY_TEAM]: ['create', 'read', 'update', 'delete'] as const,
} as const;

/**
 * Base permission set for each role. Admin receives `*:*` wildcard; editor and viewer
 * receive explicit resource:action grants. Used by `hasPermission` and `expandRole`.
 *
 * A role writes only to a resource it sees through a default-visible section;
 * `sectionHierarchy.test.ts` pins it (ADR-038 (superseded by ADR-049)).
 */
export const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  admin: [
    '*:*', // Complete wildcard - full access
  ],
  editor: [
    // Brands, seasons: read-only — their sections are admin-only by default
    'brands:read',
    'seasons:read',
    // Users: none — no page this role sees by default reads the users list; every-user reads of
    // user data have their own name-only paths
    // Config: none. `config:update` gates 27 endpoints — SMTP, LDAP, the auth strategy, Google
    // OAuth and S3 credentials, the password policy — and only one of them also checks section
    // access, so the `settings: false` an editor has in SECTION_ACCESS_DEFAULTS only ever hid the
    // pages, never the endpoints behind them. The two layers CLAUDE.md requires to stay in sync
    // disagreed, and RBAC was the permissive one.
    // Dashboard: read
    'dashboard:read',
    // Pricing: read-only (variant updates reserved for admin)
    'pricing:read',
    // Collection Layout: read, update, revisions
    'collection_layout:read',
    'collection_layout:update',
    'collection_layout:revise',
    'collection_layout:view_revisions',
    // Vendors: read-only, same reason as brands
    'vendors:read',
    // Sales: read statistics
    'sales:read',
    // Merchandising Plan: read and update
    'merchandising_plan:read',
    'merchandising_plan:update',
    // Season Calendar: read, update, export, freeze
    'season_calendar:read',
    'season_calendar:update',
    'season_calendar:export',
    'season_calendar:freeze',
    // Milestone Template: read-only
    'milestone_template:read',
    // Phase Catalog: read-only (updates reserved for admin, separate domain from calendar)
    'phase_catalog:read',
    // Collection Alert: read alert engine (criticality, planning deviation)
    'collection_alert:read',
    // Company structure: read-only (for dropdowns and badges)
    'company_profile:read',
    'company_function:read',
  ],
  viewer: [
    // Brands: read-only
    'brands:read',
    // Seasons: read-only
    'seasons:read',
    // Users: none, same reason as the editor above
    // Config: none, same reason as the editor above — the settings endpoints it gates do not check
    // section access, so the permission reached further than the hidden pages suggested.
    // Dashboard: read
    'dashboard:read',
    // Pricing: read-only
    'pricing:read',
    // Collection Layout: read + revision history
    'collection_layout:read',
    'collection_layout:view_revisions',
    // Vendors: read-only
    'vendors:read',
    // Sales: none — viewers read no sales figures, neither the statistics nor the home's weekly
    // orders (#217).
    // Merchandising Plan: read-only
    'merchandising_plan:read',
    // Season Calendar: read, export
    'season_calendar:read',
    'season_calendar:export',
    // Phase Catalog: read-only
    'phase_catalog:read',
    // Collection Alert: read alert engine
    'collection_alert:read',
    // Company structure: read-only
    'company_profile:read',
    'company_function:read',
  ],
};

/**
 * Checks if a user has a specific permission
 *
 * @param user - User object with role
 * @param permission - Permission to verify (e.g. 'brands:create')
 * @returns true if the user has the permission, false otherwise
 *
 * @example
 * ```typescript
 * hasPermission({role: 'editor'}, 'collection_layout:update') // true
 * hasPermission({role: 'editor'}, 'brands:create') // false
 * hasPermission({role: 'admin'}, 'users:read') // true (wildcard)
 * ```
 */
export function hasPermission(
  user: { role: Role },
  permission: Permission
): boolean {
  const userPermissions = ROLE_PERMISSIONS[user.role];

  if (!userPermissions) {
    return false;
  }

  // 1. Check total wildcard (*:*)
  if (userPermissions.includes('*:*' as Permission)) {
    return true;
  }

  // 2. Check resource wildcard (resource:*)
  const [resource] = permission.split(':') as [Resource, Action];
  const resourceWildcard = `${resource}:*` as Permission;

  if (userPermissions.includes(resourceWildcard)) {
    return true;
  }

  // 3. Check specific permission
  return userPermissions.includes(permission);
}

/**
 * Expands a role into its specific permissions. Only tests call it: they state on it what a role may
 * and may not hold (`sectionHierarchy.test.ts`, `permissions.test.ts`).
 *
 * @param role - Role to expand
 * @returns Array of specific permissions (without wildcards)
 *
 * @example
 * ```typescript
 * expandRole('admin')
 * // ['brands:create', 'brands:read', 'brands:update', 'brands:delete', ...]
 * ```
 */
export function expandRole(role: Role): Permission[] {
  const rolePermissions = ROLE_PERMISSIONS[role];

  if (!rolePermissions) {
    return [];
  }

  // If it has total wildcard, expand to all valid permissions per resource
  if (rolePermissions.includes('*:*' as Permission)) {
    return Object.entries(VALID_RESOURCE_ACTIONS).flatMap(([resource, actions]) =>
      (actions as readonly Action[]).map(action => `${resource}:${action}` as Permission),
    );
  }

  // Expand resource wildcard using only valid actions for that resource
  const expanded: Permission[] = [];

  for (const permission of rolePermissions) {
    if (permission.endsWith(':*')) {
      const resource = permission.slice(0, -2) as Resource;
      const actions = VALID_RESOURCE_ACTIONS[resource] ?? [];
      expanded.push(...(actions as readonly Action[]).map(action => `${resource}:${action}` as Permission));
    } else {
      expanded.push(permission);
    }
  }

  return expanded;
}
