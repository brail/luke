/**
 * Invariants of the `sectionAccess` router.
 *
 * The six procedures had no tests: `sectionAccess.spec.ts` exercises
 * `effectiveSectionAccess` and the counters with a fake Prisma, the router doesn't.
 *
 * `setRoleDefaults` in particular **is not reachable from the UI** — zero
 * callers in `apps/web`, in no script, nowhere. It's tRPC surface that can
 * lock out the system's administrators and that nothing has ever
 * executed: if someday someone builds a screen on top of it, the guard
 * behind it would face its first trial in production. Hence this suite.
 */

import { randomUUID } from 'crypto';

import { Client } from 'pg';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { SECTION_ACCESS_DEFAULTS, childSectionsOf } from '@luke/core';
import type { Role, Section } from '@luke/core';
import { invalidateRbacCache, setRbacSectionDefaultsTx } from '@luke/core/server';
import type { PrismaClient } from '@luke/db';

import { appRouter } from '../src/routers/index';
import {
  findSectionAccessViolations,
  setOverride,
  warnSectionAccessViolations,
} from '../src/services/sectionAccess.service';

import { createCallerWithSession, createTestContext, createTestUser, grantEditor, setupTestDb } from './helpers';
import { waitUntilBlockedOn, whileHeld } from './helpers/heldTransaction';

import type { UserSession } from '../src/lib/auth';

let prisma: PrismaClient;

function callerFor(session: UserSession) {
  return createCallerWithSession(session).sectionAccess;
}

type Mode = 'enabled' | 'disabled' | 'auto';
type Defaults = Record<Role, Record<Section, Mode>>;

/**
 * Complete role defaults, derived from `SECTION_ACCESS_DEFAULTS`, with `overrides` over them. The
 * input is partial (an omitted role or section keeps its static default); the complete map makes
 * every test independent of that rule, which has tests of its own.
 */
function defaultsFor(
  overrides: Partial<Record<Role, Partial<Record<Section, Mode>>>> = {}
): Defaults {
  const base = Object.fromEntries(
    Object.entries(SECTION_ACCESS_DEFAULTS).map(([role, sections]) => [
      role,
      Object.fromEntries(
        Object.entries(sections).map(([section, allowed]) => [
          section,
          (allowed ? 'enabled' : 'disabled') as Mode,
        ])
      ),
    ])
  ) as Defaults;

  for (const [role, sections] of Object.entries(overrides)) {
    base[role as Role] = { ...base[role as Role], ...sections };
  }
  return base;
}

/** Defaults that leave the admin fully operational. */
function healthyDefaults(): Defaults {
  return defaultsFor();
}

// `beforeEach` and not `beforeAll`: the admins created by one test remain in
// the file's shared database and would add up to the next test's global
// count — the guards here count the admins *in the world*, not in the test.
beforeEach(async () => {
  prisma = await setupTestDb();
});

describe('sectionAccess — procedure permissions', () => {
  it('the write procedures, getByUser and getDefaults are admin-only', async () => {
    const { user: target, session: adminSession } = await createTestUser('admin');
    await expect(callerFor(adminSession).getDefaults()).resolves.toBeDefined();

    for (const role of ['editor', 'viewer'] as const) {
      const { session } = await createTestUser(role);
      const caller = callerFor(session);

      await expect(caller.getDefaults()).rejects.toMatchObject({ code: 'FORBIDDEN' });

      await expect(
        caller.getByUser({ userId: target.id })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      await expect(
        caller.set({ userId: target.id, section: 'settings.users', enabled: false })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      await expect(
        caller.setRoleDefaults({ sectionAccessDefaults: healthyDefaults() })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
  });

  it('the permission an editor lacks for them is *:*, and the refusal says so', async () => {
    const { user: target } = await createTestUser('viewer');
    const { user, session } = await createTestUser('editor');
    const ctx = createTestContext(session);
    const warn = vi.spyOn(ctx.logger, 'warn');

    await expect(appRouter.createCaller(ctx).sectionAccess.getByUser({ userId: target.id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ userId: user.id, deniedPermissions: ['*:*'] }),
      'Permission denied',
    );

    // Reading the role defaults is managing authorization too: `users:read` is not enough.
    grantEditor('users:read');
    warn.mockClear();
    await expect(appRouter.createCaller(ctx).sectionAccess.getDefaults()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ userId: user.id, deniedPermissions: ['*:*'] }),
      'Permission denied',
    );
  });

  it('self reads are open to every authenticated role', async () => {
    for (const role of ['admin', 'editor', 'viewer'] as const) {
      const { session } = await createTestUser(role);
      const caller = callerFor(session);

      await expect(caller.getForMe()).resolves.toEqual([]);
      await expect(caller.getEffectiveForMe()).resolves.toBeDefined();
    }
  });
});

describe('sectionAccess — per-user override', () => {
  it('set writes an override and getByUser reads it back', async () => {
    const { session: adminSession } = await createTestUser('admin');
    const { user: target } = await createTestUser('viewer');
    const caller = callerFor(adminSession);

    await caller.set({ userId: target.id, section: 'product.pricing', enabled: true });

    await expect(caller.getByUser({ userId: target.id })).resolves.toEqual([
      { section: 'product.pricing', enabled: true },
    ]);
  });

  it('enabled null removes the override and returns to auto mode', async () => {
    const { session: adminSession } = await createTestUser('admin');
    const { user: target } = await createTestUser('viewer');
    const caller = callerFor(adminSession);

    await caller.set({ userId: target.id, section: 'product.pricing', enabled: false });
    const removed = await caller.set({
      userId: target.id,
      section: 'product.pricing',
      enabled: null,
    });

    // The contract says `null` when the override has been removed: distinguishing
    // "no override" from "override set to false" is the whole difference between
    // inheriting the role default and explicitly denying.
    expect(removed).toBeNull();
    await expect(caller.getByUser({ userId: target.id })).resolves.toEqual([]);
  });

  it('getForMe sees its own overrides, not those of others', async () => {
    const { session: adminSession } = await createTestUser('admin');
    const { user: other } = await createTestUser('viewer');
    const admin = callerFor(adminSession);

    await admin.set({ userId: other.id, section: 'product.pricing', enabled: true });

    await expect(admin.getForMe()).resolves.toEqual([]);
  });
});

describe('sectionAccess — getEffectiveForMe applies the four levels', () => {
  it('with no config in AppConfig SECTION_ACCESS_DEFAULTS applies, not the RBAC fallback', async () => {
    // Level 2 used to read only AppConfig, and `rbac.sectionAccessDefaults` is
    // never seeded: with the key absent, every section resolved to `'auto'` and
    // deferred to the permissions fallback, so the static table didn't
    // participate in the evaluation. There were 32 divergences — a viewer could see
    // `settings.ldap`, `admin.brands`, `sales`. Now the table is the base.
    for (const role of ['admin', 'editor', 'viewer'] as const) {
      const { session } = await createTestUser(role);
      const effective = await callerFor(session).getEffectiveForMe();

      for (const [section, allowed] of Object.entries(
        SECTION_ACCESS_DEFAULTS[role]
      )) {
        expect(effective[section as Section], `${role}/${section}`).toBe(
          allowed
        );
      }
    }
  });

  it('a malformed row in AppConfig does not open the sections', async () => {
    await prisma.appConfig.create({
      data: { key: 'rbac.sectionAccessDefaults', value: '{ this is not JSON' },
    });
    const { session } = await createTestUser('viewer');

    // The `catch` used to degrade to an empty map, i.e. to the permissions fallback: a
    // visibility check that fails **open**. We stay on the
    // static base instead.
    const effective = await callerFor(session).getEffectiveForMe();
    expect(effective['settings.ldap']).toBe(false);
  });

  it('a personal override grants a section the defaults deny', async () => {
    const { session: adminSession } = await createTestUser('admin');
    const { user: viewer, session: viewerSession } =
      await createTestUser('viewer');

    expect(
      (await callerFor(viewerSession).getEffectiveForMe())['admin.brands']
    ).toBe(false);

    await callerFor(adminSession).set({
      userId: viewer.id,
      section: 'admin.brands',
      enabled: true,
    });

    // Level 1 beats level 2: if this didn't change here, the override would be
    // written but nobody would read it — the UI would keep hiding
    // a section that was just granted.
    expect(
      (await callerFor(viewerSession).getEffectiveForMe())['admin.brands']
    ).toBe(true);
  });
});

describe('sectionAccess — last-admin guard', () => {
  // A role map written here stays in the 60 s RBAC cache after the tables are truncated.
  afterEach(() => {
    invalidateRbacCache();
  });

  it('setRoleDefaults rejects a config that locks out every admin', async () => {
    const { session } = await createTestUser('admin');

    // `settings.users` set to `disabled` for the admin role: nobody could
    // create or promote anymore, so nobody could undo the change.
    // This is the path the guard covers and that the UI doesn't expose — nobody
    // had ever run it.
    await expect(
      callerFor(session).setRoleDefaults({
        sectionAccessDefaults: defaultsFor({
          admin: { 'settings.users': 'disabled' },
        }),
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('setRoleDefaults refuses switching off every settings child for admins', async () => {
    // `settings` is derived from its children (ADR-025 (superseded by ADR-027)): taking it from the admin role means
    // taking every `settings.*` child, which takes `settings.users` with it.
    const { session } = await createTestUser('admin');
    const allSettingsOff = Object.fromEntries(
      childSectionsOf('settings').map(child => [child, 'disabled' as const])
    );

    await expect(
      callerFor(session).setRoleDefaults({
        sectionAccessDefaults: defaultsFor({ admin: allSettingsOff }),
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('a parent value in the role defaults no longer governs access (ADR-027)', async () => {
    // Still accepted — the schema keys on `sectionEnum`, parents included (ADR-027) — but
    // ignored: `settings` follows its children, which stay enabled for the admin role.
    const { session } = await createTestUser('admin');
    const caller = callerFor(session);

    await expect(
      caller.setRoleDefaults({
        sectionAccessDefaults: defaultsFor({ admin: { settings: 'disabled' } }),
      })
    ).resolves.toEqual({ success: true });
    expect((await caller.getEffectiveForMe()).settings).toBe(true);
  });

  it('setRoleDefaults takes a partial map: what it omits keeps the static default', async () => {
    const { session: adminSession } = await createTestUser('admin');
    const { session: viewerSession } = await createTestUser('viewer');

    await expect(
      callerFor(adminSession).setRoleDefaults({
        sectionAccessDefaults: { viewer: { 'admin.brands': 'enabled' } },
      })
    ).resolves.toEqual({ success: true });

    const effective = await callerFor(viewerSession).getEffectiveForMe();
    expect(effective['admin.brands']).toBe(true);
    // Omitted, so static (`false`) — not the permission fallback, which `seasons:read` would open.
    expect(effective['admin.seasons']).toBe(false);
  });

  it('setRoleDefaults still refuses a partial map that locks every admin out', async () => {
    const { session } = await createTestUser('admin');
    await expect(
      callerFor(session).setRoleDefaults({
        sectionAccessDefaults: { admin: { 'settings.users': 'disabled' } },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('setRoleDefaults accepts a config that keeps the admins operational', async () => {
    const { session } = await createTestUser('admin');

    await expect(
      callerFor(session).setRoleDefaults({
        sectionAccessDefaults: healthyDefaults(),
      })
    ).resolves.toEqual({ success: true });
  });

  it('the write invalidates the RBAC cache: the effect is visible immediately', async () => {
    const { session } = await createTestUser('admin');
    const { session: viewerSession } = await createTestUser('viewer');

    const before = await callerFor(viewerSession).getEffectiveForMe();
    expect(before['product.pricing']).toBe(true);

    await callerFor(session).setRoleDefaults({
      sectionAccessDefaults: defaultsFor({ viewer: { 'product.pricing': 'disabled' } }),
    });

    // `invalidateRbacCache()` is an explicit CLAUDE.md rule after every
    // write to RBAC keys. Without it, the subsequent read would serve the
    // old value until the cache expires — and the defect would only show up in
    // production, as a change that "doesn't take".
    const after = await callerFor(viewerSession).getEffectiveForMe();
    expect(after['product.pricing']).toBe(false);
  });
});

describe('sectionAccess — the only write path for rbac.*', () => {
  it('config.set rejects the rbac prefix', async () => {
    const { session } = await createTestUser('admin');

    // The `setRoleDefaults` docstring declares itself the only reachable write
    // path for `rbac.sectionAccessDefaults`. If `config.set`
    // accepted that prefix, the last-admin guard could be bypassed by
    // writing the same key through the door next door.
    // Rejected by the input schema before the prefix check even runs:
    // the error code is a validation one, not FORBIDDEN. What matters is that
    // the write doesn't go through here.
    await expect(
      createCallerWithSession(session).config.set({
        key: 'rbac.sectionAccessDefaults',
        value: JSON.stringify({ admin: { settings: 'disabled' } }),
      })
    ).rejects.toThrow();

    await expect(
      prisma.appConfig.count({ where: { key: 'rbac.sectionAccessDefaults' } })
    ).resolves.toBe(0);
  });

  it('setRoleDefaults really persists the key in AppConfig', async () => {
    const { session } = await createTestUser('admin');
    const defaults = defaultsFor({ editor: { product: 'disabled' } });

    await callerFor(session).setRoleDefaults({
      sectionAccessDefaults: defaults,
    });

    const row = await prisma.appConfig.findUnique({
      where: { key: 'rbac.sectionAccessDefaults' },
    });
    expect(row).not.toBeNull();
    expect(JSON.parse(row!.value)).toMatchObject({
      editor: { product: 'disabled' },
    });
  });

  it('the last save wins, without accumulating duplicate entries', async () => {
    const { session } = await createTestUser('admin');
    const caller = callerFor(session);

    await caller.setRoleDefaults({ sectionAccessDefaults: healthyDefaults() });
    await caller.setRoleDefaults({
      sectionAccessDefaults: defaultsFor({ viewer: { sales: 'enabled' } }),
    });

    const rows = await prisma.appConfig.findMany({
      where: { key: 'rbac.sectionAccessDefaults' },
    });
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].value)).toMatchObject({
      viewer: { sales: 'enabled' },
    });
  });
});

describe('sectionAccess — input validation', () => {
  it('rejects a section that does not exist', async () => {
    const { session } = await createTestUser('admin');
    const { user: target } = await createTestUser('viewer');

    await expect(
      callerFor(session).set({
        userId: target.id,
        // Made-up section: `sectionEnum` is the source of truth, and accepting it
        // would write an override that no evaluation will ever read.
        section: 'settings.inesistente' as never,
        enabled: true,
      })
    ).rejects.toThrow();
  });

  it('rejects a state that is not enabled/disabled/auto', async () => {
    const { session } = await createTestUser('admin');

    await expect(
      callerFor(session).setRoleDefaults({
        sectionAccessDefaults: defaultsFor({
          admin: { settings: 'forse' as never },
        }),
      })
    ).rejects.toThrow();
  });

  it('set on a nonexistent user creates no orphan override', async () => {
    const { session } = await createTestUser('admin');
    const ghost = randomUUID();

    await expect(
      callerFor(session).set({
        userId: ghost,
        section: 'product.pricing',
        enabled: true,
      })
    ).rejects.toThrow();

    await expect(
      prisma.userSectionAccess.count({ where: { userId: ghost } })
    ).resolves.toBe(0);
  });
});

describe('sectionAccess — parent sections are derived from their children (ADR-025 (superseded by ADR-027))', () => {
  // `config.set` on the kill switch invalidates the RBAC cache, but truncating the tables between
  // tests does not: without this, a list written here would outlive its test in the 60 s cache.
  afterEach(() => {
    invalidateRbacCache();
  });

  it('turns the parent on for a viewer given only one child', async () => {
    const { session: adminSession } = await createTestUser('admin');
    const { user: viewer, session: viewerSession } = await createTestUser('viewer');

    await callerFor(adminSession).set({ userId: viewer.id, section: 'admin.brands', enabled: true });

    const effective = await callerFor(viewerSession).getEffectiveForMe();
    expect(effective['admin.brands']).toBe(true);
    // What the `/admin` layout checks: before ADR-025 (superseded by ADR-027) this stayed false and bounced the viewer.
    expect(effective.admin).toBe(true);
    expect(effective['admin.seasons']).toBe(false);
  });

  it('turns the parent off when every child is switched off, whatever the role default says', async () => {
    const { session: adminSession, user: admin } = await createTestUser('admin');
    await createTestUser('admin'); // a second way out, so the recovery guard stays quiet
    const caller = callerFor(adminSession);

    for (const child of childSectionsOf('product')) {
      await caller.set({ userId: admin.id, section: child, enabled: false });
    }

    const effective = await caller.getEffectiveForMe();
    expect(effective.product).toBe(false);
  });

  it('refuses an override on a parent section, null included', async () => {
    const { session: adminSession } = await createTestUser('admin');
    const { user: viewer } = await createTestUser('viewer');
    const caller = callerFor(adminSession);

    // `null` used to be accepted to clear rows stored before ADR-025 (superseded by ADR-027); ADR-027's migration
    // removed them, and a parent takes no override at all.
    for (const enabled of [true, false, null]) {
      await expect(
        caller.set({ userId: viewer.id, section: 'admin', enabled })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
    await expect(prisma.userSectionAccess.count({ where: { userId: viewer.id } })).resolves.toBe(0);
  });

  describe('the storage settings are guarded by settings.storage, not by the derived parent', () => {
    // `storage.getConfig` returns the S3 credentials and `storage.saveConfig` writes them. Guarded
    // on `settings`, they stayed open while any other settings child was on.
    const localConfig = {
      type: 'local' as const,
      basePath: '/tmp/luke-section-guard',
      maxFileSizeMB: 10,
      enableProxy: true,
    };

    it('refuses both procedures when settings.storage is off and the other children are on', async () => {
      const { session: adminSession, user: admin } = await createTestUser('admin');
      await createTestUser('admin'); // a second way out, so the recovery guard stays quiet
      const caller = createCallerWithSession(adminSession);

      await expect(caller.storage.getConfig()).resolves.toBeDefined();

      await caller.sectionAccess.set({ userId: admin.id, section: 'settings.storage', enabled: false });

      expect((await caller.sectionAccess.getEffectiveForMe()).settings).toBe(true);
      await expect(caller.storage.getConfig()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(caller.storage.saveConfig(localConfig)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('allows them with settings.storage on and every other settings child off', async () => {
      const { session: adminSession, user: admin } = await createTestUser('admin');
      await createTestUser('admin');
      const caller = createCallerWithSession(adminSession);

      for (const child of childSectionsOf('settings')) {
        if (child === 'settings.storage') continue;
        await caller.sectionAccess.set({ userId: admin.id, section: child, enabled: false });
      }
      await expect(caller.storage.getConfig()).resolves.toBeDefined();
    });
  });

  describe('kill switch (app.sections.disabled)', () => {
    async function writeKillSwitch(session: UserSession, sections: string[]) {
      return createCallerWithSession(session).config.set({
        key: 'app.sections.disabled',
        value: JSON.stringify(sections),
        encrypt: false,
      });
    }

    it('refuses a list that switches off every settings child', async () => {
      const { session } = await createTestUser('admin');
      await expect(
        writeKillSwitch(session, [...childSectionsOf('settings')])
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    it('refuses a list that switches off settings.users alone', async () => {
      // Before ADR-025 (superseded by ADR-027) the guard only looked for `'settings'` in the list, so this passed and
      // locked every admin out of user administration.
      const { session } = await createTestUser('admin');
      await expect(writeKillSwitch(session, ['settings.users'])).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
    });

    it('refuses a list that switches off the settings parent alone', async () => {
      // `settings` is not a recovery section of its own (it is derived), but the kill switch on a
      // parent turns its children off, `settings.users` included, and that is what the guard counts.
      const { session } = await createTestUser('admin');
      await expect(
        writeKillSwitch(session, ['settings'])
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
    });

    it('closes the storage settings when settings.storage alone is disabled', async () => {
      const { session } = await createTestUser('admin');
      await writeKillSwitch(session, ['settings.storage']);

      const caller = createCallerWithSession(session);
      expect((await caller.sectionAccess.getEffectiveForMe()).settings).toBe(true);
      await expect(caller.storage.getConfig()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('accepts switching off every sales child, which hides sales as well', async () => {
      const { session } = await createTestUser('admin');
      await writeKillSwitch(session, [...childSectionsOf('sales')]);

      const effective = await callerFor(session).getEffectiveForMe();
      expect(effective.sales).toBe(false);
    });
  });
});

// ADR-043 (#262): a write turns a leaf on only for a role holding the permission the leaf maps to.
describe('sectionAccess — a section is turned on only with its permission', () => {
  it("set refuses turning on a leaf the user's role cannot read, naming the permission", async () => {
    const { session: adminSession } = await createTestUser('admin');
    const { user: editor } = await createTestUser('editor');

    await expect(
      callerFor(adminSession).set({ userId: editor.id, section: 'maintenance.audit_log', enabled: true })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringContaining('audit:read_all') });
    expect(await prisma.userSectionAccess.count({ where: { userId: editor.id } })).toBe(0);
    expect(
      await prisma.auditLog.count({ where: { action: 'SECTION_ACCESS_UPDATED', targetId: `${editor.id}:maintenance.audit_log` } })
    ).toBe(0);
  });

  it('set allows a leaf the role reads, and turning off any leaf', async () => {
    const { session: adminSession } = await createTestUser('admin');
    const { user: viewer } = await createTestUser('viewer');
    const admin = callerFor(adminSession);

    await expect(admin.set({ userId: viewer.id, section: 'admin.brands', enabled: true })).resolves.toMatchObject({ enabled: true });
    await expect(admin.set({ userId: viewer.id, section: 'settings.ldap', enabled: false })).resolves.toMatchObject({ enabled: false });
  });

  it('set answers NOT_FOUND for turning a leaf on for no such user', async () => {
    const { session: adminSession } = await createTestUser('admin');

    await expect(
      callerFor(adminSession).set({ userId: randomUUID(), section: 'admin.brands', enabled: true })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('setRoleDefaults refuses enabling a leaf the role cannot read and keeps the stored map', async () => {
    const { session: adminSession } = await createTestUser('admin');

    await expect(
      callerFor(adminSession).setRoleDefaults({ sectionAccessDefaults: { viewer: { 'settings.ldap': 'enabled' } } })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringContaining('config:read') });
    expect(await prisma.appConfig.findUnique({ where: { key: 'rbac.sectionAccessDefaults' } })).toBeNull();
  });

  it('a role change already writing the user row makes set wait, then refuse on the new role', async () => {
    const { session: adminSession } = await createTestUser('admin');
    const { user: editor } = await createTestUser('editor');

    // The holder holds the user row as a demotion through `users.update` does; `sales.statistics`
    // needs `sales:read`, which the editor holds and the viewer does not.
    const outcome = await whileHeld(
      holder => holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [editor.id]),
      () => callerFor(adminSession).set({ userId: editor.id, section: 'sales.statistics', enabled: true }),
      holder => holder.query("UPDATE users SET role = 'viewer' WHERE id = $1", [editor.id]),
    );

    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'BAD_REQUEST' } });
    expect(await prisma.userSectionAccess.count({ where: { userId: editor.id } })).toBe(0);
  });

  it('a role change waits until a writer that already checked the role commits', async () => {
    const { user: editor } = await createTestUser('editor');
    const { session: adminSession } = await createTestUser('admin');

    // The real writer, in a transaction held open after its check and write; the real demotion must
    // wait on the role lock the writer keeps until commit.
    let release!: () => void;
    const released = new Promise<void>(resolve => (release = resolve));
    let holderPid!: number;
    let checked!: () => void;
    const writerChecked = new Promise<void>(resolve => (checked = resolve));
    const writer = prisma.$transaction(
      async tx => {
        await setOverride(tx, editor.id, 'sales.statistics', true);
        [{ pid: holderPid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        checked();
        await released;
      },
      { timeout: 15_000 }
    );
    await writerChecked;

    const demotion = createCallerWithSession(adminSession).users.update({ id: editor.id, role: 'viewer' });
    const observer = new Client({ connectionString: process.env.TEST_DATABASE_URL });
    await observer.connect();
    let outcomes: PromiseSettledResult<unknown>[];
    try {
      // Exactly one backend waits on the held writer: the demotion.
      await waitUntilBlockedOn(observer, holderPid);
    } finally {
      release();
      await observer.end();
      // Always drained, a failure above included, so nothing settles after the test.
      outcomes = await Promise.allSettled([writer, demotion]);
    }

    expect(outcomes.map(outcome => outcome.status)).toEqual(['fulfilled', 'fulfilled']);
    // Both committed, in that order: the override stored under the editor's role, then the demotion,
    // which leaves it a stored violation for the start-up report (ADR-043).
    expect((await prisma.user.findUniqueOrThrow({ where: { id: editor.id } })).role).toBe('viewer');
    expect(await prisma.userSectionAccess.findFirst({ where: { userId: editor.id, section: 'sales.statistics' } })).toMatchObject({
      enabled: true,
    });
  });
});

// #265: the writers themselves hold the rule, whoever calls them.
describe('sectionAccess — the writers refuse what the rule refuses', () => {
  it('setOverride refuses a leaf the role cannot read, and allows one it reads or turning off', async () => {
    const { user: editor } = await createTestUser('editor');
    const { user: viewer } = await createTestUser('viewer');

    await expect(
      prisma.$transaction(tx => setOverride(tx, editor.id, 'maintenance.audit_log', true))
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringContaining('audit:read_all') });
    await expect(prisma.$transaction(tx => setOverride(tx, randomUUID(), 'admin.brands', true))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(await prisma.userSectionAccess.count({ where: { userId: editor.id } })).toBe(0);

    await expect(prisma.$transaction(tx => setOverride(tx, viewer.id, 'admin.brands', true))).resolves.toMatchObject({
      enabled: true,
    });
    await expect(prisma.$transaction(tx => setOverride(tx, editor.id, 'maintenance.audit_log', false))).resolves.toMatchObject({
      enabled: false,
    });
  });

  it('setRbacSectionDefaultsTx refuses a default enabling a leaf the role cannot read, and writes a valid one', async () => {
    await expect(
      prisma.$transaction(tx => setRbacSectionDefaultsTx(tx, { viewer: { 'settings.ldap': 'enabled' } }))
    ).rejects.toMatchObject({ name: 'SectionPermissionMissingError', refused: [{ role: 'viewer', section: 'settings.ldap' }] });
    expect(await prisma.appConfig.findUnique({ where: { key: 'rbac.sectionAccessDefaults' } })).toBeNull();

    await prisma.$transaction(tx => setRbacSectionDefaultsTx(tx, { viewer: { 'admin.brands': 'enabled' } }));
    expect(await prisma.appConfig.findUnique({ where: { key: 'rbac.sectionAccessDefaults' } })).not.toBeNull();
  });

  it('setRoleDefaults names the missing permission before the recovery guard, for an input breaking both', async () => {
    // One recovery-capable admin: the caller. Turning `settings.users` off for every admin breaks the
    // recovery guard; `settings.ldap` for viewers breaks ADR-043. The permission refusal speaks first.
    const { session: adminSession } = await createTestUser('admin');

    await expect(
      callerFor(adminSession).setRoleDefaults({
        sectionAccessDefaults: { admin: { 'settings.users': 'disabled' }, viewer: { 'settings.ldap': 'enabled' } },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringContaining('config:read') });
  });
});

describe('sectionAccess — stored violations are listed, never changed', () => {
  it('lists a stored override and a stored role default that turn on a section without its permission', async () => {
    const { user: viewer } = await createTestUser('viewer');
    await prisma.userSectionAccess.createMany({
      data: [
        { userId: viewer.id, section: 'settings.ldap', enabled: true },
        { userId: viewer.id, section: 'admin.brands', enabled: true },
      ],
    });
    // Written directly, as a restore or a script would: the writer refuses it (ADR-043).
    await prisma.appConfig.create({
      data: { key: 'rbac.sectionAccessDefaults', value: JSON.stringify({ editor: { 'maintenance.audit_log': 'enabled' } }) },
    });
    invalidateRbacCache();

    const violations = await findSectionAccessViolations(prisma);

    expect(violations).toEqual(
      expect.arrayContaining([
        { kind: 'user', userId: viewer.id, role: 'viewer', section: 'settings.ldap' },
        { kind: 'role', role: 'editor', section: 'maintenance.audit_log' },
      ])
    );
    expect(violations).toHaveLength(2);

    const warn = vi.fn();
    await warnSectionAccessViolations(prisma, { warn, error: vi.fn() } as never); // Only what it calls of a logger.
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ permission: 'config:read' }), expect.any(String));
    expect(await prisma.userSectionAccess.count({ where: { userId: viewer.id, enabled: true } })).toBe(2);
  });

  it('lists a viewer override and a viewer role default on the calendar configuration', async () => {
    const { user: viewer } = await createTestUser('viewer');
    await prisma.userSectionAccess.create({ data: { userId: viewer.id, section: 'admin.calendar_configuration', enabled: true } });
    await prisma.appConfig.create({
      data: { key: 'rbac.sectionAccessDefaults', value: JSON.stringify({ viewer: { 'admin.calendar_configuration': 'enabled' } }) },
    });
    invalidateRbacCache();

    expect(await findSectionAccessViolations(prisma)).toEqual([
      { kind: 'user', userId: viewer.id, role: 'viewer', section: 'admin.calendar_configuration' },
      { kind: 'role', role: 'viewer', section: 'admin.calendar_configuration' },
    ]);
  });
});
