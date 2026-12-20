/**
 * Integration Tests for AuditLog
 * Verifies end-to-end that every sensitive action produces consistent entries
 */

import { describe, it, expect, beforeEach } from 'vitest';

import { HARD_DELETE_CONFIRM_PHRASE } from '@luke/core';
import { PrismaClient } from '@luke/db';

import { appRouter } from '../src/routers';

import {
  setupTestDb,
  createTestUser,
  TEST_USER_PASSWORD,
  createTestContext,
  createCallerAs,
  createCallerWithSession,
} from './helpers';
import { createCalendarFixture, createTestEvent } from './helpers/calendarFixture';


describe('AuditLog Integration', () => {
  let testPrisma: PrismaClient;

  beforeEach(async () => {
    testPrisma = await setupTestDb();
  });

  describe('USER_CREATE', () => {
    it('should log a consistent entry for user creation', async () => {
      const { user: admin, session } = await createTestUser('admin');
      const caller = createCallerWithSession(session);

      const newUser = await caller.users.create({
        username: 'testuser',
        email: 'test@test.com',
        password: 'SecurePassword123!',
        role: 'viewer',
      });

      const auditLogs = await testPrisma.auditLog.findMany({
        where: { action: 'USER_CREATE', targetId: newUser.id },
      });

      expect(auditLogs).toHaveLength(1);
      const log = auditLogs[0];

      expect(log).toMatchObject({
        action: 'USER_CREATE',
        targetType: 'User',
        targetId: newUser.id,
        actorId: admin.id,
        result: 'SUCCESS',
      });

      expect(log.traceId).toBeTruthy();
      expect(log.ip).toBe('127.0.0.1');
      expect(log.createdAt).toBeInstanceOf(Date);

      // The `password` key is now recorded, masked, instead of being dropped along with
      // everything else the middleware could not name: what must never appear is its value.
      const metadataStr = JSON.stringify(log.metadata);
      expect(metadataStr).toContain('"password":"***REDACTED***"');
      expect(metadataStr).not.toContain('SecurePassword123!');
      expect(metadataStr).not.toContain('SecurePass');
    });
  });

  describe('USER_UPDATE', () => {
    it('should log an entry for a user update', async () => {
      const { user: admin, session } = await createTestUser('admin');
      const { user: targetUser } = await createTestUser('viewer');

      const caller = createCallerWithSession(session);

      await caller.users.update({
        id: targetUser.id,
        firstName: 'Updated',
        lastName: 'Name',
        role: 'editor',
      });

      const auditLogs = await testPrisma.auditLog.findMany({
        where: { action: 'USER_UPDATE', targetId: targetUser.id },
      });

      expect(auditLogs).toHaveLength(1);
      const log = auditLogs[0];

      expect(log).toMatchObject({
        action: 'USER_UPDATE',
        targetType: 'User',
        targetId: targetUser.id,
        actorId: admin.id,
        result: 'SUCCESS',
      });
    });
  });

  describe('EMAIL_VERIFICATION_FORCED', () => {
    // The input used to name the user `userId`, which `withAuditLog` does not read: the rows had no target.
    it('records whether the address was verified or cleared, on the user', async () => {
      const { user: admin, session } = await createTestUser('admin');
      const { user: target } = await createTestUser('viewer');

      await createCallerWithSession(session).users.forceVerifyEmail({ id: target.id, verified: false });

      const log = await testPrisma.auditLog.findFirstOrThrow({
        where: { action: 'EMAIL_VERIFICATION_FORCED', actorId: admin.id },
      });
      expect(log).toMatchObject({ result: 'SUCCESS', targetType: 'User', targetId: target.id });
      expect(log.metadata).toMatchObject({ input: { id: target.id, verified: false } });
    });
  });

  describe('CALENDAR_EVENT_NOTE_SAVE and CALENDAR_EVENT_NOTE_DELETE', () => {
    // A personal note is the caller's own data, still a write (rule 4); its text stays out of the log.
    it('records each note written or removed on its event, never its text, and no removal of nothing', async () => {
      const { user: admin, session } = await createTestUser('admin');
      const caller = createCallerWithSession(session);
      const place = await createCalendarFixture(testPrisma, { prefix: 'NTE' });
      const { id: eventId } = await createTestEvent(testPrisma, place, [], { startAt: new Date('2099-03-01T00:00:00.000Z') });

      await caller.seasonCalendar.upsertNote({ eventId, body: 'testo privato' });
      await caller.seasonCalendar.deleteNote({ eventId });
      await caller.seasonCalendar.upsertNote({ eventId, body: 'testo privato' });
      await caller.seasonCalendar.upsertNote({ eventId, body: '  ' }); // an empty body removes the note
      await caller.seasonCalendar.deleteNote({ eventId }); // nothing left to remove
      await caller.seasonCalendar.upsertNote({ eventId, body: '' }); // nor here

      const rows = await testPrisma.auditLog.findMany({ where: { actorId: admin.id, targetId: eventId } });
      expect(rows.map(r => r.action).sort()).toEqual([
        'CALENDAR_EVENT_NOTE_DELETE', 'CALENDAR_EVENT_NOTE_DELETE', 'CALENDAR_EVENT_NOTE_SAVE', 'CALENDAR_EVENT_NOTE_SAVE',
      ]);
      expect(rows.every(r => r.targetType === 'CalendarEvent' && r.result === 'SUCCESS')).toBe(true);
      expect(JSON.stringify(rows.map(r => r.metadata))).not.toContain('testo privato');
    });
  });

  describe('USER_DELETE (soft delete)', () => {
    it('should log an entry for a soft delete', async () => {
      const { user: admin, session } = await createTestUser('admin');
      const { user: targetUser } = await createTestUser('viewer');

      const caller = createCallerWithSession(session);

      await caller.users.softDelete({ id: targetUser.id });

      const auditLogs = await testPrisma.auditLog.findMany({
        where: { action: 'USER_DELETE', targetId: targetUser.id },
      });

      expect(auditLogs).toHaveLength(1);
      const log = auditLogs[0];

      expect(log).toMatchObject({
        action: 'USER_DELETE',
        targetType: 'User',
        targetId: targetUser.id,
        actorId: admin.id,
        result: 'SUCCESS',
      });
    });
  });

  describe('USER_HARD_DELETE', () => {
    it('should log an entry for a hard delete', async () => {
      const { user: admin, session } = await createTestUser('admin');
      const { user: targetUser } = await createTestUser('viewer');

      const caller = createCallerWithSession(session);

      await caller.users.hardDelete({ id: targetUser.id, confirmPhrase: HARD_DELETE_CONFIRM_PHRASE });

      const auditLogs = await testPrisma.auditLog.findMany({
        where: { action: 'USER_HARD_DELETE' },
      });

      expect(auditLogs).toHaveLength(1);
      const log = auditLogs[0];

      // `targetId` is now populated: a deletion log without the id of what
      // was deleted isn't traceable. The original comment
      // ("the middleware can't extract the ID from the input") describes a limitation
      // that has since been overcome.
      expect(log).toMatchObject({
        action: 'USER_HARD_DELETE',
        targetType: 'User',
        actorId: admin.id,
        result: 'SUCCESS',
      });
      expect(log.targetId).toEqual(expect.any(String));
    });
  });

  describe('USER_PASSWORD_CHANGE', () => {
    it('should log an entry for a password change without the plaintext password', async () => {
      // `createTestUser` already creates a LOCAL identity **and** credential: creating a
      // second one violates the unique constraint on identityId.
      const { user: user, session } = await createTestUser('viewer');

      const caller = createCallerWithSession(session);

      await caller.me.changePassword({
        currentPassword: TEST_USER_PASSWORD,
        newPassword: 'NewSecurePass123!',
        confirmNewPassword: 'NewSecurePass123!',
      });

      const auditLogs = await testPrisma.auditLog.findMany({
        where: { action: 'USER_PASSWORD_CHANGE', targetId: user.id },
      });

      expect(auditLogs).toHaveLength(1);
      const log = auditLogs[0];

      expect(log).toMatchObject({
        action: 'USER_PASSWORD_CHANGE',
        targetType: 'User',
        targetId: user.id,
        actorId: user.id,
        result: 'SUCCESS',
      });

      // Verify there are no passwords in metadata
      const metadataStr = JSON.stringify(log.metadata);
      expect(metadataStr).not.toContain('password');
      expect(metadataStr).not.toContain('NewSecurePass');
    });
  });

  describe('AUTH_LOGIN', () => {
    it('should log an entry for a successful login', async () => {
      // Credential already created by `createTestUser`
      const { user } = await createTestUser('viewer');

      const caller = await createCallerAs(null); // Unauthenticated

      // Simulate login with the correct password
      await caller.auth.login({
        username: user.username,
        password: TEST_USER_PASSWORD,
      });

      const auditLogs = await testPrisma.auditLog.findMany({
        where: { action: 'AUTH_LOGIN' },
      });

      expect(auditLogs.length).toBeGreaterThan(0);
      const log = auditLogs[0];

      expect(log).toMatchObject({
        action: 'AUTH_LOGIN',
        targetType: 'Auth',
        targetId: user.id,
        actorId: null, // Login has no active session
        result: 'SUCCESS',
      });

      expect(log.traceId).toBeTruthy();
      expect(log.ip).toBe('127.0.0.1');
    });
  });

  describe('Subject attribution (null actorId)', () => {
    it('should attribute the login to whoever performed it even without an actorId', async () => {
      const { user } = await createTestUser('viewer');
      const { session: adminSession } = await createTestUser('admin');

      const anonCaller = await createCallerAs(null);
      await anonCaller.auth.login({
        username: user.username,
        password: TEST_USER_PASSWORD,
      });

      const page = await createCallerWithSession(adminSession).auditLog.list({
        action: 'AUTH_LOGIN',
        page: 1,
        limit: 50,
      });

      const entry = page.items.find(i => i.targetId === user.id);
      expect(entry).toBeDefined();
      // The actor is genuinely absent (no session during login) and must stay absent:
      // the fix resolves the *subject* from targetId, it does not fabricate an actor.
      expect(entry?.actorId).toBeNull();
      expect(entry?.actorName).toBeNull();
      expect(entry?.subjectName).toBeTruthy();
      expect(entry?.subjectEmail).toBe(user.email);
    });

    it('should attribute the failed login to the attempted username when the user does not exist', async () => {
      const { session: adminSession } = await createTestUser('admin');

      const anonCaller = await createCallerAs(null);
      await expect(
        anonCaller.auth.login({ username: 'no-such-user', password: 'AnyThing123!' })
      ).rejects.toThrow();

      const page = await createCallerWithSession(adminSession).auditLog.list({
        action: 'AUTH_LOGIN_FAILED',
        page: 1,
        limit: 50,
      });

      const entry = page.items.find(i => i.subjectName === 'no-such-user');
      expect(entry).toBeDefined();
      // No user row to point at, so the subject falls back to the attempted username in metadata.
      expect(entry?.targetId).toBeNull();
      expect(entry?.subjectEmail).toBeNull();
    });

    it('should return the user login history instead of an empty list', async () => {
      const { user, session } = await createTestUser('viewer');

      const anonCaller = await createCallerAs(null);
      await anonCaller.auth.login({ username: user.username, password: TEST_USER_PASSWORD });

      const history = await createCallerWithSession(session).me.loginHistory({ limit: 10 });

      // Regression: `me.loginHistory` filtered by `actorId`, which login events never set,
      // so it returned [] for every user no matter how many times they had logged in.
      expect(history.length).toBeGreaterThan(0);
      expect(history[0].success).toBe(true);
      expect(history[0].ipAddress).toBe('127.0.0.1');
    });

    it('should not attribute a subject when a real actor exists', async () => {
      const { user: admin, session } = await createTestUser('admin');
      const caller = createCallerWithSession(session);

      await caller.users.create({
        username: 'subjectcheck',
        email: 'subjectcheck@test.com',
        password: 'SecurePassword123!',
        role: 'viewer',
      });

      const page = await caller.auditLog.list({ action: 'USER_CREATE', page: 1, limit: 50 });
      const entry = page.items.find(i => i.actorId === admin.id);
      expect(entry).toBeDefined();
      expect(entry?.actorName).toBeTruthy();
      expect(entry?.subjectName).toBeNull();
      expect(entry?.subjectEmail).toBeNull();
    });
  });

  describe('CONFIG_UPSERT', () => {
    it('should log a configuration entry with secrets redacted', async () => {
      const { user: admin, session } = await createTestUser('admin');
      const caller = createCallerWithSession(session);

      await caller.config.set({
        key: 'auth.ldap.bindPassword',
        value: 'super-secret-value',
        encrypt: true,
      });

      const auditLogs = await testPrisma.auditLog.findMany({
        where: { action: 'CONFIG_UPSERT' },
      });

      expect(auditLogs).toHaveLength(1);
      const log = auditLogs[0];

      expect(log).toMatchObject({
        action: 'CONFIG_UPSERT',
        targetType: 'Config',
        actorId: admin.id,
        result: 'SUCCESS',
      });

      // Verify secret redaction. The call site substitutes the value with the `[ENCRYPTED]`
      // marker before `logAudit` ever sees it, so the plaintext cannot reach the sanitizer.
      const metadataStr = JSON.stringify(log.metadata);
      expect(metadataStr).toContain('auth.ldap.bindPassword');
      expect(metadataStr).toContain('[ENCRYPTED]');
      expect(metadataStr).not.toContain('super-secret-value');
    });
  });

  describe('Ordering and timestamps', () => {
    it('should order by createdAt DESC', async () => {
      const { session } = await createTestUser('admin');
      const caller = createCallerWithSession(session);

      // Create 3 sequential actions
      const user1 = await caller.users.create({
        username: 'user1',
        email: 'user1@test.com',
        password: 'SecurePassword123!',
        role: 'viewer',
      });

      await caller.users.create({
        username: 'user2',
        email: 'user2@test.com',
        password: 'SecurePassword123!',
        role: 'viewer',
      });

      await caller.users.softDelete({ id: user1.id });

      // Verify ordering
      const auditLogs = await testPrisma.auditLog.findMany({
        orderBy: { createdAt: 'desc' },
        take: 3,
      });

      expect(auditLogs).toHaveLength(3);

      // Verify they're ordered by descending date
      for (let i = 0; i < auditLogs.length - 1; i++) {
        expect(auditLogs[i].createdAt.getTime()).toBeGreaterThanOrEqual(
          auditLogs[i + 1].createdAt.getTime()
        );
      }
    });
  });

  describe('Metadata redaction', () => {
    it('should redact sensitive fields in the metadata', async () => {
      const { session } = await createTestUser('admin');
      const caller = createCallerWithSession(session);

      // Create user with sensitive data
      await caller.users.create({
        username: 'sensitiveuser',
        email: 'sensitive@test.com',
        password: 'SuperSecurePassword123!',
        role: 'viewer',
      });

      const auditLogs = await testPrisma.auditLog.findMany({
        where: { action: 'USER_CREATE' },
      });

      expect(auditLogs).toHaveLength(1);
      const log = auditLogs[0];

      // Metadata must carry the useful fields, with their values — asserting mere presence
      // let `{ input_username: '[REDACTED]' }` pass as if it were information.
      expect(log.metadata).toBeTruthy();
      expect(log.metadata).toHaveProperty('input.username', 'sensitiveuser');
      expect(log.metadata).toHaveProperty('input.email', 'sensitive@test.com');
      expect(log.metadata).toHaveProperty('input.role', 'viewer');
      expect(log.metadata).toHaveProperty('result.id');

      // ...and the password masked, never its value.
      expect(log.metadata).toHaveProperty('input.password', '***REDACTED***');
      const metadataStr = JSON.stringify(log.metadata);
      expect(metadataStr).not.toContain('SuperSecurePassword123!');
      expect(metadataStr).not.toContain('SecurePass');
    });
  });

  describe('USER_HARD_DELETE with the correct targetId', () => {
    it('should log the correct targetId for a hard delete', async () => {
      const { session } = await createTestUser('admin');
      const { user: targetUser } = await createTestUser('viewer');
      const caller = createCallerWithSession(session);

      await caller.users.hardDelete({ id: targetUser.id, confirmPhrase: HARD_DELETE_CONFIRM_PHRASE });

      const auditLogs = await testPrisma.auditLog.findMany({
        where: {
          action: 'USER_HARD_DELETE',
          targetId: targetUser.id, // Must now be populated!
        },
      });

      expect(auditLogs).toHaveLength(1);
      expect(auditLogs[0]).toMatchObject({
        action: 'USER_HARD_DELETE',
        targetType: 'User',
        targetId: targetUser.id,
        result: 'SUCCESS',
      });
    });
  });

  describe('CONFIG_VIEW_VALUE with targetId', () => {
    it('should log targetId when a raw value is viewed', async () => {
      const { session } = await createTestUser('admin');
      const caller = createCallerWithSession(session);

      // First create a config
      await caller.config.set({
        key: 'auth.ldap.bindPassword',
        value: 'secret123',
        encrypt: true,
      });

      // Then view it in raw mode
      await caller.config.viewValue({
        key: 'auth.ldap.bindPassword',
        mode: 'raw',
      });

      const auditLogs = await testPrisma.auditLog.findMany({
        where: {
          action: 'CONFIG_VIEW_VALUE',
          targetId: 'auth.ldap.bindPassword',
        },
      });

      expect(auditLogs).toHaveLength(1);
      expect(auditLogs[0].targetId).toBe('auth.ldap.bindPassword');
    });
  });

  describe('CONFIG_UPSERT for LDAP', () => {
    it('should log one aggregated event for an LDAP save', async () => {
      const { user: admin, session } = await createTestUser('admin');
      const caller = createCallerWithSession(session);

      await caller.integrations.auth.saveLdapConfig({
        enabled: true,
        url: 'ldaps://ldap.example.com',
        bindDN: 'cn=admin,dc=example,dc=com',
        bindPassword: 'supersecret123',
        searchBase: 'ou=users,dc=example,dc=com',
        searchFilter: '(uid={username})',
        groupSearchBase: '',
        groupSearchFilter: '',
        roleMapping: '',
      });

      const auditLogs = await testPrisma.auditLog.findMany({
        where: {
          action: 'CONFIG_UPSERT',
          targetId: 'auth.ldap',
        },
      });

      expect(auditLogs).toHaveLength(1);
      const log = auditLogs[0];

      expect(log).toMatchObject({
        action: 'CONFIG_UPSERT',
        targetType: 'AppConfig',
        targetId: 'auth.ldap',
        actorId: admin.id,
        result: 'SUCCESS',
      });

      // Verify redacted metadata
      const metadataStr = JSON.stringify(log.metadata);
      expect(metadataStr).not.toContain('supersecret123');
      expect(metadataStr).not.toContain('bindPassword');
      expect(metadataStr).toContain('configKeys');
      expect(log.metadata).toHaveProperty('ldapEnabled');
    });

    it('should log FAILURE on an LDAP error', async () => {
      const { session } = await createTestUser('admin');
      const ctx = createTestContext(session);

      // The FAILURE branch isn't reachable with malformed input: `ldapConfigSchema`
      // already validates URL and roleMapping (the `JSON.parse` inside the handler is in fact
      // redundant), so the procedure would be rejected by `.input()` without ever
      // executing the body — and without writing any audit entry. The only realistic way
      // to get there is a write failure, which is injected here.
      const failingCtx = {
        ...ctx,
        prisma: new Proxy(ctx.prisma, {
          get(target, prop, receiver) {
            if (prop === '$transaction') {
              return async () => {
                throw new Error('scrittura AppConfig fallita');
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        }),
      } as typeof ctx;

      const caller = appRouter.createCaller(failingCtx);

      await expect(
        caller.integrations.auth.saveLdapConfig({
          enabled: true,
          url: 'ldap://ldap.example.com',
          bindDN: 'cn=admin,dc=example,dc=com',
          bindPassword: 'secret',
          searchBase: 'dc=example,dc=com',
          searchFilter: '(uid={{username}})',
          groupSearchBase: '',
          groupSearchFilter: '',
          roleMapping: '',
        })
      ).rejects.toThrow();

      const auditLogs = await testPrisma.auditLog.findMany({
        where: {
          action: 'CONFIG_UPSERT',
          targetId: 'auth.ldap',
          result: 'FAILURE',
        },
      });

      expect(auditLogs.length).toBeGreaterThan(0);
      const log = auditLogs[0];
      expect(log.result).toBe('FAILURE');
      expect(log.metadata).toHaveProperty('errorCode');
    });
  });
});
