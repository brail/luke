/**
 * Comprehensive unit tests for the Luke permission system
 *
 * Tests cover:
 * - Role expansion (expandRole)
 * - Permission checking (hasPermission)
 */

import { describe, it, expect } from 'vitest';

import {
  expandRole,
  hasPermission,
  ROLE_PERMISSIONS,
  VALID_RESOURCE_ACTIONS,
} from '../permissions.js';

import type { Role } from '../../rbac.js';

// The admin-only actions: `sales:sync` starts a NAV replica, `configure` writes the collection catalog
// and vendor closures while editors keep `update` for the product and planning pages. Admin passes
// through `*:*` before any allowlist, so "admin can do it" alone would hold without the action being
// registered: this pins the registration itself.
describe('admin-only actions', () => {
  it.each(['sales:sync', 'collection_layout:configure', 'season_calendar:configure'])(
    '%s is a registered permission that only admin holds',
    permission => {
      expect(expandRole('admin')).toContain(permission);
      expect(expandRole('editor')).not.toContain(permission);
      expect(expandRole('viewer')).not.toContain(permission);
    }
  );
});

// Viewers read no sales figures (#217): enforced at the API boundary, not only by hiding the
// statistics section and the weekly orders widget.
it('the viewer role holds no sales permission', () => {
  expect(expandRole('viewer').filter(permission => permission.startsWith('sales:'))).toEqual([]);
});

// Editors and viewers hold no users permission: no page they see by default reads the users list.
it.each(['editor', 'viewer'] as const)('the %s role holds no users permission', role => {
  expect(expandRole(role).filter(permission => permission.startsWith('users:'))).toEqual([]);
});

// `collectionLayout.get` returns each row vendor's `moqPerColor` (`ROW_VENDOR_INCLUDE` in apps/api),
// so a role that reads collection layouts must also read vendors.
describe('collection layout payload', () => {
  // Object.keys widens the `Record<Role, …>` keys to string.
  it.each(Object.keys(ROLE_PERMISSIONS) as Role[])('%s reads vendors if it reads collection layouts', role => {
    const user = { role };
    expect(!hasPermission(user, 'collection_layout:read') || hasPermission(user, 'vendors:read')).toBe(true);
  });
});

// No built-in role holds a `resource:*` grant: a temporary one keeps the branch tested.
describe('resource wildcard grant', () => {
  it('covers every valid action of its resource and nothing else', () => {
    ROLE_PERMISSIONS.viewer.push('brands:*');
    try {
      expect(hasPermission({ role: 'viewer' }, 'brands:delete')).toBe(true);
      expect(hasPermission({ role: 'viewer' }, 'seasons:delete')).toBe(false);
      expect(new Set(expandRole('viewer').filter(p => p.startsWith('brands:')))).toEqual(
        new Set(VALID_RESOURCE_ACTIONS.brands.map(action => `brands:${action}`))
      );
    } finally {
      ROLE_PERMISSIONS.viewer.pop();
    }
  });
});

describe('Role Expansion', () => {
  describe('expandRole', () => {
    it('should expand admin role to all permissions', () => {
      const expanded = expandRole('admin');

      // Should contain many permissions
      expect(expanded.length).toBeGreaterThan(20);

      // Should contain specific permissions
      expect(expanded).toContain('brands:create');
      expect(expanded).toContain('brands:read');
      expect(expanded).toContain('users:update');
      expect(expanded).toContain('seasons:delete');
      expect(expanded).toContain('config:update');
      expect(expanded).toContain('audit:read');
      expect(expanded).toContain('settings:update');
      expect(expanded).toContain('maintenance:update');
      expect(expanded).toContain('dashboard:read');

      // Should NOT contain wildcard in expanded form
      expect(expanded).not.toContain('*:*');
    });

    it('should expand editor role to specific permissions', () => {
      const expanded = expandRole('editor');

      // Master data: read-only, their sections are admin-only by default
      for (const resource of ['brands', 'seasons', 'vendors'] as const) {
        expect(expanded).toContain(`${resource}:read`);
        for (const action of ['create', 'update', 'delete'] as const) {
          expect(expanded).not.toContain(`${resource}:${action}`);
        }
      }

      // No config access at all: `config:update` gates SMTP, LDAP, the auth strategy, storage
      // credentials and the password policy, and almost none of those endpoints also check section
      // access — so the editor's `settings: false` hid the pages while leaving the endpoints open.
      expect(expanded).not.toContain('config:read');
      expect(expanded).not.toContain('config:update');

      // No audit read: no screen of the role uses it (every read serves a screen, sectionHierarchy.test.ts).
      expect(expanded).not.toContain('audit:read');
      expect(expanded).not.toContain('audit:create');
      expect(expanded).not.toContain('audit:update');

      // Should contain dashboard read
      expect(expanded).toContain('dashboard:read');

      // Should NOT contain settings (editor has no settings permissions)
      expect(expanded).not.toContain('settings:read');
      expect(expanded).not.toContain('settings:update');
    });

    it('should expand viewer role to read-only permissions', () => {
      const expanded = expandRole('viewer');

      // Should contain only read permissions
      expect(expanded).toContain('brands:read');
      expect(expanded).not.toContain('brands:create');
      expect(expanded).not.toContain('brands:update');
      expect(expanded).not.toContain('brands:delete');

      expect(expanded).toContain('seasons:read');
      expect(expanded).not.toContain('seasons:create');

      expect(expanded).not.toContain('config:read');
      expect(expanded).not.toContain('config:update');

      expect(expanded).not.toContain('audit:read');
      expect(expanded).toContain('dashboard:read');
    });

    it('should return empty array for unknown role', () => {
      const expanded = expandRole('unknown' as Role);
      expect(expanded).toEqual([]);
    });

    it('should not contain wildcards in expanded permissions', () => {
      const expandedAdmin = expandRole('admin');
      const expandedEditor = expandRole('editor');
      const expandedViewer = expandRole('viewer');

      expect(expandedAdmin).not.toContain('*:*');
      expect(expandedAdmin).not.toContain('brands:*');
      expect(expandedEditor).not.toContain('brands:*');
      expect(expandedViewer).not.toContain('users:*');
    });

    it('should have consistent size for same role across calls', () => {
      const expanded1 = expandRole('editor');
      const expanded2 = expandRole('editor');

      expect(expanded1.length).toBe(expanded2.length);
      expect(expanded1.sort()).toEqual(expanded2.sort());
    });
  });
});

describe('Permission Checking', () => {
  describe('hasPermission', () => {
    it('should grant admin all permissions', () => {
      const adminUser = { role: 'admin' as Role };

      expect(hasPermission(adminUser, '*:*')).toBe(true);
      expect(hasPermission(adminUser, 'brands:create')).toBe(true);
      expect(hasPermission(adminUser, 'brands:read')).toBe(true);
      expect(hasPermission(adminUser, 'users:delete')).toBe(true);
      expect(hasPermission(adminUser, 'config:update')).toBe(true);
      expect(hasPermission(adminUser, 'audit:read')).toBe(true);
      expect(hasPermission(adminUser, 'settings:update')).toBe(true);
      expect(hasPermission(adminUser, 'maintenance:update')).toBe(true);
      expect(hasPermission(adminUser, 'dashboard:read')).toBe(true);
    });

    it('should grant editor specific permissions', () => {
      const editorUser = { role: 'editor' as Role };

      // Brands, seasons, vendors: read-only; users: none
      expect(hasPermission(editorUser, 'brands:read')).toBe(true);
      expect(hasPermission(editorUser, 'brands:create')).toBe(false);
      expect(hasPermission(editorUser, 'brands:update')).toBe(false);
      expect(hasPermission(editorUser, 'brands:delete')).toBe(false);
      expect(hasPermission(editorUser, 'seasons:read')).toBe(true);
      expect(hasPermission(editorUser, 'seasons:create')).toBe(false);
      expect(hasPermission(editorUser, 'seasons:update')).toBe(false);
      expect(hasPermission(editorUser, 'vendors:read')).toBe(true);
      expect(hasPermission(editorUser, 'vendors:update')).toBe(false);
      expect(hasPermission(editorUser, 'users:update')).toBe(false);
      expect(hasPermission(editorUser, 'users:create')).toBe(false);
      expect(hasPermission(editorUser, 'users:delete')).toBe(false);

      // Product work: collection layout updates
      expect(hasPermission(editorUser, 'collection_layout:update')).toBe(true);

      // Config: none — see the expansion test above.
      expect(hasPermission(editorUser, 'config:read')).toBe(false);
      expect(hasPermission(editorUser, 'config:update')).toBe(false);

      // Audit: none
      expect(hasPermission(editorUser, 'audit:read')).toBe(false);

      // Dashboard: read
      expect(hasPermission(editorUser, 'dashboard:read')).toBe(true);

      // No access to maintenance
      expect(hasPermission(editorUser, 'maintenance:read')).toBe(false);
      expect(hasPermission(editorUser, 'maintenance:update')).toBe(false);
    });

    it('should grant viewer only read permissions', () => {
      const viewerUser = { role: 'viewer' as Role };

      // All read permissions
      expect(hasPermission(viewerUser, 'brands:read')).toBe(true);
      expect(hasPermission(viewerUser, 'seasons:read')).toBe(true);
      expect(hasPermission(viewerUser, 'config:read')).toBe(false);
      expect(hasPermission(viewerUser, 'audit:read')).toBe(false);
      expect(hasPermission(viewerUser, 'dashboard:read')).toBe(true);

      // No write/delete permissions
      expect(hasPermission(viewerUser, 'brands:create')).toBe(false);
      expect(hasPermission(viewerUser, 'brands:update')).toBe(false);
      expect(hasPermission(viewerUser, 'brands:delete')).toBe(false);
      expect(hasPermission(viewerUser, 'users:create')).toBe(false);
      expect(hasPermission(viewerUser, 'config:update')).toBe(false);

      // No access to maintenance
      expect(hasPermission(viewerUser, 'maintenance:read')).toBe(false);
    });

    it('should deny unknown roles', () => {
      const unknownUser = { role: 'unknown' as Role };

      expect(hasPermission(unknownUser, 'brands:read')).toBe(false);
      expect(hasPermission(unknownUser, 'users:read')).toBe(false);
    });

    it('should check permissions correctly without context', () => {
      const editorUser = { role: 'editor' as Role };

      expect(hasPermission(editorUser, 'brands:read')).toBe(true);
      expect(hasPermission(editorUser, 'users:delete')).toBe(false);
    });

    it('should check specific permissions before wildcard', () => {
      const editorUser = { role: 'editor' as Role };

      // These should check the specific permission
      expect(hasPermission(editorUser, 'vendors:read')).toBe(true);
      expect(hasPermission(editorUser, 'users:create')).toBe(false);
    });
  });
});

describe('Integration Tests', () => {
  it('should allow editor to plan collections but not manage brands or users', () => {
    const editorUser = { role: 'editor' as Role };

    // Can do collection work, not brand operations
    expect(hasPermission(editorUser, 'collection_layout:update')).toBe(true);
    expect(hasPermission(editorUser, 'brands:create')).toBe(false);
    expect(hasPermission(editorUser, 'brands:update')).toBe(false);

    // Cannot delete users
    expect(hasPermission(editorUser, 'users:delete')).toBe(false);
  });

  it('should allow viewer to read but not modify', () => {
    const viewerUser = { role: 'viewer' as Role };

    // Can read master data
    expect(hasPermission(viewerUser, 'brands:read')).toBe(true);

    // Cannot modify anything
    expect(hasPermission(viewerUser, 'brands:create')).toBe(false);
    expect(hasPermission(viewerUser, 'users:update')).toBe(false);
    expect(hasPermission(viewerUser, 'config:update')).toBe(false);
  });

  // A grant spelled with an action its resource does not have would type-check and never match.
  it.each(['editor', 'viewer'] as const)('every grant of %s is a registered permission', role => {
    const registered = expandRole('admin');
    expect(expandRole(role).filter(permission => !registered.includes(permission))).toEqual([]);
  });
});

describe('Collection Layout Revision Permissions', () => {
  it('editor has collection_layout:revise and collection_layout:view_revisions', () => {
    const editor = { role: 'editor' as Role };
    expect(hasPermission(editor, 'collection_layout:revise')).toBe(true);
    expect(hasPermission(editor, 'collection_layout:view_revisions')).toBe(true);
  });

  it('viewer has collection_layout:view_revisions but NOT collection_layout:revise', () => {
    const viewer = { role: 'viewer' as Role };
    expect(hasPermission(viewer, 'collection_layout:view_revisions')).toBe(true);
    expect(hasPermission(viewer, 'collection_layout:revise')).toBe(false);
  });

  it('admin has both collection_layout revision permissions via wildcard', () => {
    const admin = { role: 'admin' as Role };
    expect(hasPermission(admin, 'collection_layout:revise')).toBe(true);
    expect(hasPermission(admin, 'collection_layout:view_revisions')).toBe(true);
  });
});
