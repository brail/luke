import { describe, expect, it } from 'vitest';

import { expandRole, ROLE_PERMISSIONS, type Permission } from '../../auth/permissions.js';
import { Roles, type Role } from '../../rbac.js';
import {
  SECTION_ACCESS_DEFAULTS,
  SECTION_TO_PERMISSION,
  sectionEnum,
  type Section,
} from '../../schemas/rbac.js';
import { effectiveSectionAccess, refusedRoleDefaults, sectionPermissionHeld } from '../effectiveAccess.js';
import { ancestorSectionsOf, childSectionsOf, parentSectionOf } from '../sectionHierarchy.js';

const SECTIONS: readonly Section[] = sectionEnum.options;
const LEAVES = SECTIONS.filter(s => childSectionsOf(s).length === 0);
const resourceOf = (permission: string) => permission.split(':')[0];
/** Actions that change nothing: reads, the audit-wide read, revision history, exports. */
const NON_MUTATING_ACTIONS = new Set(['read', 'read_all', 'view_revisions', 'export']);

/** The static table in the `'enabled' | 'disabled'` shape `getRbacConfig` hands the resolver. */
const STATIC_DEFAULTS = Object.fromEntries(
  Object.entries(SECTION_ACCESS_DEFAULTS).map(([role, sections]) => [
    role,
    Object.fromEntries(
      Object.entries(sections).map(([section, on]) => [section, on ? 'enabled' : 'disabled'])
    ),
  ])
) as Record<string, Partial<Record<Section, 'enabled' | 'disabled'>>>;

describe('section hierarchy', () => {
  it('gives every dotted section a parent that exists in the enum', () => {
    for (const section of SECTIONS.filter(s => s.includes('.'))) {
      const parent = parentSectionOf(section);
      expect(parent, section).not.toBeNull();
      expect(childSectionsOf(parent!), section).toContain(section);
    }
  });

  it('gives root sections no parent', () => {
    for (const section of SECTIONS.filter(s => !s.includes('.'))) {
      expect(parentSectionOf(section), section).toBeNull();
    }
  });

  it('lists ancestors nearest first', () => {
    expect(ancestorSectionsOf('admin.brands')).toEqual(['admin']);
    expect(ancestorSectionsOf('admin')).toEqual([]);
  });

  it('has sections both with and without children today', () => {
    expect(childSectionsOf('admin').length).toBeGreaterThan(0);
    expect(childSectionsOf('dashboard')).toEqual([]);
  });
});

describe('effectiveSectionAccess — derived parents (ADR-025 (superseded by ADR-027))', () => {
  const base = { role: 'viewer', sectionAccessDefaults: STATIC_DEFAULTS, disabledSections: [] };

  it('turns a parent on when one child is on, whatever the parent itself says', () => {
    const userOverrides = new Map([
      ['admin', false],
      ['admin.brands', true],
    ]);
    expect(effectiveSectionAccess({ ...base, userOverrides, section: 'admin' })).toBe(true);
    expect(effectiveSectionAccess({ ...base, userOverrides, section: 'admin.brands' })).toBe(true);
  });

  it('turns a parent off when every child is off, even with a parent override', () => {
    const userOverrides = new Map([['admin', true]]);
    expect(effectiveSectionAccess({ ...base, userOverrides, section: 'admin' })).toBe(false);
  });

  it('switches off a whole group when its parent is in the kill switch', () => {
    const userOverrides = new Map([['admin.brands', true]]);
    const params = { ...base, userOverrides, disabledSections: ['admin' as const] };
    expect(effectiveSectionAccess({ ...params, section: 'admin.brands' })).toBe(false);
    expect(effectiveSectionAccess({ ...params, section: 'admin' })).toBe(false);
  });

  it('switches a parent off when every child is in the kill switch', () => {
    const role = 'admin';
    const disabledSections = [...childSectionsOf('sales')];
    const params = { ...base, role, userOverrides: null, disabledSections };
    expect(effectiveSectionAccess({ ...params, section: 'sales' })).toBe(false);
  });

  it('leaves a section without children on its own four levels', () => {
    const params = { ...base, userOverrides: new Map([['dashboard', false]]) };
    expect(effectiveSectionAccess({ ...params, section: 'dashboard' })).toBe(false);
    expect(effectiveSectionAccess({ ...base, userOverrides: null, section: 'dashboard' })).toBe(
      SECTION_ACCESS_DEFAULTS.viewer.dashboard
    );
  });

  it('never yields a child on with its parent off, nor a parent on with no child on', () => {
    // Exhaustive over every group: every combination of child overrides, with and without a
    // contradicting parent override and a kill switch on the parent.
    for (const parent of SECTIONS.filter(s => childSectionsOf(s).length > 0)) {
      const children = childSectionsOf(parent);
      for (let mask = 0; mask < 1 << children.length; mask++) {
        for (const parentOverride of [true, false, undefined]) {
          for (const disabledSections of [[], [parent]]) {
            const userOverrides = new Map<string, boolean>(
              children.map((child, i) => [child, (mask & (1 << i)) !== 0])
            );
            if (parentOverride !== undefined) userOverrides.set(parent, parentOverride);
            const params = { ...base, userOverrides, disabledSections };
            const parentOn = effectiveSectionAccess({ ...params, section: parent });
            const anyChildOn = children.some(child =>
              effectiveSectionAccess({ ...params, section: child })
            );
            const label = JSON.stringify({ parent, mask, parentOverride, disabledSections });
            expect(parentOn, label).toBe(anyChildOn);
          }
        }
      }
    }
  });
});

describe('static SECTION_ACCESS_DEFAULTS', () => {
  it('already agree with derived parents, so no role changes on the static defaults', () => {
    for (const role of Roles) {
      for (const section of SECTIONS.filter(s => childSectionsOf(s).length > 0)) {
        const derived = effectiveSectionAccess({
          role,
          sectionAccessDefaults: STATIC_DEFAULTS,
          userOverrides: null,
          section,
          disabledSections: [],
        });
        expect(derived, `${role} ${section}`).toBe(SECTION_ACCESS_DEFAULTS[role][section]);
      }
    }
  });
});

describe('the collection catalog configuration section', () => {
  it('falls back to who can configure the catalog, so only admin sees it under auto', () => {
    for (const role of Roles) {
      const visible = effectiveSectionAccess({
        role,
        sectionAccessDefaults: { [role]: { 'admin.collection_layout_configuration': 'auto' } },
        userOverrides: null,
        section: 'admin.collection_layout_configuration',
        disabledSections: [],
      });
      expect(visible, role).toBe(role === 'admin');
    }
  });
});

describe('role grants against default section visibility (ADR-038 (superseded by ADR-049))', () => {
  it.each(Roles)('%s writes only to resources it sees through a default-visible leaf', role => {
    for (const permission of expandRole(role)) {
      const [resource, action] = permission.split(':');
      const leaves = LEAVES.filter(leaf => resourceOf(SECTION_TO_PERMISSION[leaf]) === resource);
      // A resource no leaf maps to (settings, company functions and teams) has no section to agree with.
      if (leaves.length === 0 || NON_MUTATING_ACTIONS.has(action)) continue;
      expect(
        leaves.some(leaf => SECTION_ACCESS_DEFAULTS[role][leaf]),
        `${role} ${permission}`
      ).toBe(true);
    }
  });

  it.each(Roles)('%s holds the permission of every leaf it sees by default', role => {
    const held = new Set<string>(expandRole(role));
    for (const leaf of LEAVES.filter(leaf => SECTION_ACCESS_DEFAULTS[role][leaf])) {
      expect(held.has(SECTION_TO_PERMISSION[leaf]), `${role} ${leaf}`).toBe(true);
    }
  });
});

// What a write may turn on (ADR-043): the role must hold the leaf's mapped permission.
describe('sectionPermissionHeld', () => {
  it('admin holds every section, through *:*', () => {
    for (const section of SECTIONS) expect(sectionPermissionHeld('admin', section), section).toBe(true);
  });

  it('a viewer holds a master-data leaf it reads, not a settings leaf', () => {
    expect(sectionPermissionHeld('viewer', 'admin.brands')).toBe(true);
    expect(sectionPermissionHeld('viewer', 'settings.ldap')).toBe(false);
  });

  it('an unknown role holds nothing', () => {
    expect(sectionPermissionHeld('auditor', 'admin.brands')).toBe(false);
  });
});

describe('refusedRoleDefaults', () => {
  it('lists every leaf set to enabled for a role without its permission', () => {
    expect(
      refusedRoleDefaults({
        viewer: { 'settings.ldap': 'enabled', 'admin.brands': 'enabled' },
        editor: { 'maintenance.audit_log': 'enabled' },
      })
    ).toEqual([
      { role: 'viewer', section: 'settings.ldap' },
      { role: 'editor', section: 'maintenance.audit_log' },
    ]);
  });

  it('the calendar configuration leaf follows the template read: refused for the viewer, not the editor', () => {
    expect(
      refusedRoleDefaults({
        viewer: { 'admin.calendar_configuration': 'enabled' },
        editor: { 'admin.calendar_configuration': 'enabled' },
      })
    ).toEqual([{ role: 'viewer', section: 'admin.calendar_configuration' }]);
  });

  it('allows disabled and auto on any leaf, and ignores parents (derived, ADR-027)', () => {
    expect(
      refusedRoleDefaults({ viewer: { 'settings.ldap': 'disabled', 'settings.users': 'auto', settings: 'enabled' } })
    ).toEqual([]);
  });

  it('refuses nothing for admin', () => {
    expect(refusedRoleDefaults({ admin: Object.fromEntries(SECTIONS.map(s => [s, 'enabled'])) })).toEqual([]);
  });
});

/**
 * The reads a system role holds although no leaf it sees by default maps to their resource, each
 * with what uses it. The administrator holds the wildcard: every page is its own.
 */
const READ_GRANT_EXCEPTIONS = [
  { role: 'admin', permission: '*:*', reason: 'the wildcard role: every page is its own' },
  { role: 'editor', permission: 'brands:read', reason: 'context selector, calendar, control' },
  { role: 'viewer', permission: 'brands:read', reason: 'context selector, calendar, control' },
  { role: 'editor', permission: 'seasons:read', reason: 'context selector, calendar clone, copy from season' },
  { role: 'viewer', permission: 'seasons:read', reason: 'context selector, calendar clone, copy from season' },
  { role: 'editor', permission: 'vendors:read', reason: 'vendor combobox in the collection layout' },
  { role: 'viewer', permission: 'vendors:read', reason: 'vendor combobox in the collection layout' },
  { role: 'editor', permission: 'phase_catalog:read', reason: 'event dialog, collection layout' },
  { role: 'viewer', permission: 'phase_catalog:read', reason: 'event dialog, collection layout' },
  { role: 'editor', permission: 'company_profile:read', reason: 'calendar-days selector in the event dialog' },
  { role: 'viewer', permission: 'company_profile:read', reason: 'calendar-days selector in the event dialog' },
  { role: 'editor', permission: 'company_function:read', reason: 'calendar, event dialog' },
  { role: 'viewer', permission: 'company_function:read', reason: 'calendar, event dialog' },
  { role: 'editor', permission: 'milestone_template:read', reason: 'apply-template dialog in the calendar' },
] as const satisfies readonly { role: Role; permission: Permission; reason: string }[];

describe('every read a role holds serves a screen it sees', () => {
  /**
   * Whether `role` sees by default a leaf whose permission is on `permission`'s resource. "Used" is
   * per resource, not per action: a read of a resource the role works on by default counts.
   */
  const usedByDefault = (role: Role, permission: string) =>
    LEAVES.some(leaf => resourceOf(SECTION_TO_PERMISSION[leaf]) === resourceOf(permission) && SECTION_ACCESS_DEFAULTS[role][leaf]);
  const declared = (role: Role, permission: string) =>
    READ_GRANT_EXCEPTIONS.some(e => e.role === role && e.permission === permission);

  it('the administrator holds the wildcard and nothing else, as declared', () => {
    expect(ROLE_PERMISSIONS.admin).toEqual(['*:*']);
    expect(READ_GRANT_EXCEPTIONS.filter(e => e.role === 'admin').map(e => e.permission)).toEqual(ROLE_PERMISSIONS.admin);
  });

  it.each(Roles.filter(role => role !== 'admin'))('%s: each read is used by a default-visible leaf, or declared', role => {
    const unused = expandRole(role).filter(
      permission =>
        NON_MUTATING_ACTIONS.has(permission.split(':')[1] ?? '') && !usedByDefault(role, permission) && !declared(role, permission)
    );
    expect(unused).toEqual([]);
  });

  it('each declared read is still granted, still needed and listed once', () => {
    const keys = READ_GRANT_EXCEPTIONS.map(e => `${e.role} ${e.permission}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const { role, permission } of READ_GRANT_EXCEPTIONS.filter(e => e.role !== 'admin')) {
      expect(expandRole(role), `${role} ${permission} granted`).toContain(permission);
      expect(usedByDefault(role, permission), `${role} ${permission} needed`).toBe(false);
    }
  });
});
