import { z } from 'zod';

import { Roles, type Role } from '../rbac.js';

import { boundedArray } from './pagination.js';

import type { Permission } from '../auth/permissions.js';

/**
 * All navigable sections in the system, including sub-sections expressed in dot-notation
 * (e.g. `'settings.ldap'`, `'product.pricing'`). Used as access-control keys throughout the RBAC layer.
 */
export const sectionEnum = z.enum([
  'dashboard',
  // Settings and its subsections
  'settings',
  'settings.users',
  'settings.storage',
  'settings.mail',
  'settings.ldap',
  'settings.nav',
  'settings.nav_sync',
  'settings.google',
  'settings.collection_control',
  // Maintenance and its subsections
  'maintenance',
  'maintenance.config',
  'maintenance.backup',
  'maintenance.mode',
  'maintenance.audit_log',
  // Product and its subsections
  'product',
  'product.pricing',
  'product.collection_layout',
  'product.merchandising_plan',
  'product.control',
  // Administration
  'admin',
  'admin.brands',
  'admin.seasons',
  'admin.vendors',
  'admin.collection_layout_configuration',
  'admin.calendar_configuration',
  'admin.phase_catalog',
  // Sales and its subsections
  'sales',
  'sales.statistics',
  // Seasonal planning (milestone calendar)
  'planning',
  // Company
  'settings.company',
]);
export type Section = z.infer<typeof sectionEnum>;

/**
 * Sections removed from `sectionEnum` that a stored value may still name: a restore or an old export
 * brings them back. The two stored-value schemas drop them, so such a value stays saveable; any other
 * unknown name is refused.
 */
const RETIRED_SECTIONS: ReadonlySet<unknown> = new Set(['maintenance.import_export']);

/** Whether `name` is a section that was removed. */
export const isRetiredSection = (name: unknown): boolean => RETIRED_SECTIONS.has(name);

/** The stored `app.sections.disabled` value: the sections the kill switch turns off. */
export const disabledSectionsSchema = z.preprocess(
  value => (Array.isArray(value) ? value.filter(name => !isRetiredSection(name)) : value),
  boundedArray(sectionEnum, sectionEnum.options.length)
);

/** One section override as an administrator sends it: `true`/`false`, or `null` to remove it. */
export const SectionOverrideInputSchema = z.object({
  section: sectionEnum,
  enabled: z.boolean().nullable(),
});

/**
 * A per-role section default stored in AppConfig (`rbac.sectionAccessDefaults`): `'enabled'` and
 * `'disabled'` decide, `'auto'` defers to the role's permission through `SECTION_TO_PERMISSION`.
 */
export const sectionDefaultSchema = z.enum(['auto', 'enabled', 'disabled']);
export type SectionDefault = z.infer<typeof sectionDefaultSchema>;

const roleSectionDefaultsSchema = z.partialRecord(sectionEnum, sectionDefaultSchema);

/**
 * Per role, per section, a default over the static `SECTION_ACCESS_DEFAULTS`. Partial at both levels:
 * an omitted role or section keeps its static value (ADR-027).
 */
export const sectionAccessDefaultsSchema = z.partialRecord(z.enum(Roles), roleSectionDefaultsSchema);

/** The same map as stored in `rbac.sectionAccessDefaults`, where a retired section may still appear. */
export const storedSectionAccessDefaultsSchema = z.partialRecord(
  z.enum(Roles),
  z.preprocess(
    value => (typeof value === 'object' && value !== null && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).filter(([name]) => !isRetiredSection(name)))
      : value),
    roleSectionDefaultsSchema
  )
);
export type SectionAccessDefaults = z.infer<typeof sectionAccessDefaultsSchema>;

/**
 * Maps each section key to the `Resource:Action` permission required to access it.
 * Single source of truth shared between API and Web. Do not duplicate this mapping.
 * Only leaf entries are consulted: a parent section is derived from its children (ADR-025 (superseded by ADR-027)),
 * and its entry is kept because the map is exhaustive over `sectionEnum`.
 */
export const SECTION_TO_PERMISSION: Record<Section, Permission> = {
  dashboard: 'dashboard:read',
  settings: 'settings:read',
  'settings.users': 'users:read',
  'settings.storage': 'config:read',
  'settings.mail': 'config:read',
  'settings.ldap': 'config:read',
  'settings.nav': 'config:read',
  'settings.nav_sync': 'config:read',
  'settings.google': 'config:read',
  'settings.collection_control': 'config:read',
  maintenance: 'maintenance:read',
  'maintenance.config': 'maintenance:read',
  'maintenance.backup': 'maintenance:read',
  'maintenance.mode': 'maintenance:read',
  'maintenance.audit_log': 'audit:read_all',
  product: 'pricing:read',
  'product.pricing': 'pricing:read',
  'product.collection_layout': 'collection_layout:read',
  'product.merchandising_plan': 'merchandising_plan:read',
  'product.control': 'collection_alert:read',
  admin: 'maintenance:read',
  'admin.brands': 'brands:read',
  'admin.seasons': 'seasons:read',
  'admin.vendors': 'vendors:read',
  'admin.collection_layout_configuration': 'collection_layout:configure',
  'admin.calendar_configuration': 'milestone_template:read',
  'admin.phase_catalog': 'phase_catalog:read',
  sales: 'sales:read',
  'sales.statistics': 'sales:read',
  planning: 'season_calendar:read',
  'settings.company': 'company_profile:read',
} as const;

/**
 * Static default section visibility per role.
 * `true` = visible by default; `false` = hidden (requires an admin override to enable).
 * Parent entries do not decide access — a parent is derived from its children (ADR-025 (superseded by ADR-027)) — but
 * they must equal that derived value, which `sectionHierarchy.test.ts` pins for every role.
 *
 * This is the version-controlled source of truth — it does not live in the database.
 * Per-user overrides are layered on top at runtime by `effectiveSectionAccess`.
 * Runtime per-role overrides live in AppConfig (`rbac.sectionAccessDefaults`).
 */
export const SECTION_ACCESS_DEFAULTS: Record<Role, Record<Section, boolean>> =
  {
    admin: {
      dashboard: true,
      settings: true,
      'settings.users': true,
      'settings.storage': true,
      'settings.mail': true,
      'settings.ldap': true,
      'settings.nav': true,
      'settings.nav_sync': true,
      'settings.google': true,
      'settings.collection_control': true,
      maintenance: true,
      'maintenance.config': true,
      'maintenance.backup': true,
      'maintenance.mode': true,
      'maintenance.audit_log': true,
      product: true,
      'product.pricing': true,
      'product.collection_layout': true,
      'product.merchandising_plan': true,
      'product.control': true,
      admin: true,
      'admin.brands': true,
      'admin.seasons': true,
      'admin.vendors': true,
      'admin.collection_layout_configuration': true,
      'admin.calendar_configuration': true,
      'admin.phase_catalog': true,
      sales: true,
      'sales.statistics': true,
      planning: true,
      'settings.company': true,
    },
    editor: {
      dashboard: true,
      settings: false,
      'settings.users': false,
      'settings.storage': false,
      'settings.mail': false,
      'settings.ldap': false,
      'settings.nav': false,
      'settings.nav_sync': false,
      'settings.google': false,
      'settings.collection_control': false,
      maintenance: false,
      'maintenance.config': false,
      'maintenance.backup': false,
      'maintenance.mode': false,
      'maintenance.audit_log': false,
      product: true,
      'product.pricing': true,
      'product.collection_layout': true,
      'product.merchandising_plan': true,
      'product.control': true,
      admin: false,
      'admin.brands': false,
      'admin.seasons': false,
      'admin.vendors': false,
      'admin.collection_layout_configuration': false,
      'admin.calendar_configuration': false,
      'admin.phase_catalog': false,
      sales: true,
      'sales.statistics': true,
      planning: true,
      'settings.company': false,
    },
    viewer: {
      dashboard: true,
      settings: false,
      'settings.users': false,
      'settings.storage': false,
      'settings.mail': false,
      'settings.ldap': false,
      'settings.nav': false,
      'settings.nav_sync': false,
      'settings.google': false,
      'settings.collection_control': false,
      maintenance: false,
      'maintenance.config': false,
      'maintenance.backup': false,
      'maintenance.mode': false,
      'maintenance.audit_log': false,
      product: true,
      'product.pricing': true,
      'product.collection_layout': true,
      'product.merchandising_plan': true,
      'product.control': true,
      admin: false,
      'admin.brands': false,
      'admin.seasons': false,
      'admin.vendors': false,
      'admin.collection_layout_configuration': false,
      'admin.calendar_configuration': false,
      'admin.phase_catalog': false,
      sales: false,
      'sales.statistics': false,
      planning: true,
      'settings.company': false,
    },
  };

