/**
 * Unit Tests for Metadata Redaction
 * Verifies that sanitizeMetadata() correctly redacts sensitive data
 *
 * Exercises the **production** function, imported from `src/lib/auditLog`. A
 * pasted-in copy "for isolated tests" used to live here: it had drifted in an
 * inverted way (blacklist before whitelist, 24 safe keys instead of 79),
 * so every green test certified the copy's behavior and nothing about the
 * redaction that actually runs — on a compliance surface.
 */

import { describe, it, expect, vi } from 'vitest';

import {
  ADDRESS_MASK,
  collectUnlistedAuditKeys,
  maskAuditAddresses,
  sanitizeMetadata,
} from '../src/lib/auditLog';

/**
 * Narrows the result of `sanitizeMetadata`, which is `unknown` by construction:
 * the function can return an object, an array, or the string
 * `'[REDACTED:MAX_DEPTH]'`, and the type honestly says so.
 *
 * The check is at runtime and not a cast: if one day the function stopped
 * returning an object, a cast would let assertions on `undefined`
 * properties slip through — i.e. green tests on redaction that no longer happens. Here it
 * fails instead, and says what it received.
 */
function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(
      `Expected an object from sanitizeMetadata, got ${
        Array.isArray(value) ? 'array' : typeof value
      }`
    );
  }
  return value as Record<string, unknown>;
}

/**
 * Reads a nested path on an `unknown` result, narrowing at every
 * level. Numeric segments index arrays: `'users.0.password'`.
 *
 * Avoids nesting `asRecord()` once per segment, which would make the
 * assertions unreadable right where the test is most interesting — deep
 * redaction.
 */
function at(value: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, key) => {
    if (Array.isArray(acc)) {
      const index = Number(key);
      if (!Number.isInteger(index)) {
        throw new Error(`Segment "${key}" is not a valid array index`);
      }
      return acc[index];
    }
    return asRecord(acc)[key];
  }, value);
}

describe('sanitizeMetadata', () => {
  describe('Sensitive fields (blacklist)', () => {
    it('should redact password and its variants', () => {
      const input = {
        username: 'test',
        password: 'secret123',
        passwordHash: 'hash123',
        confirmPassword: 'secret123',
        oldPassword: 'old123',
        newPassword: 'new123',
      };

      const sanitized = asRecord(sanitizeMetadata(input));

      expect(sanitized.username).toBe('test');
      expect(sanitized.password).toBe('***REDACTED***');
      expect(sanitized.passwordHash).toBe('***REDACTED***');
      expect(sanitized.confirmPassword).toBe('***REDACTED***');
      expect(sanitized.oldPassword).toBe('***REDACTED***');
      expect(sanitized.newPassword).toBe('***REDACTED***');
    });

    it('should redact token and its variants', () => {
      const input = {
        username: 'test',
        token: 'abc123',
        accessToken: 'xyz789',
        refreshToken: 'def456',
        apiToken: 'ghi789',
        bearerToken: 'jkl012',
      };

      const sanitized = asRecord(sanitizeMetadata(input));

      expect(sanitized.username).toBe('test');
      expect(sanitized.token).toBe('***REDACTED***');
      expect(sanitized.accessToken).toBe('***REDACTED***');
      expect(sanitized.refreshToken).toBe('***REDACTED***');
      expect(sanitized.apiToken).toBe('***REDACTED***');
      expect(sanitized.bearerToken).toBe('***REDACTED***');
    });

    it('should redact secret and its variants', () => {
      const input = {
        username: 'test',
        secret: 'secret123',
        apiSecret: 'api123',
        clientSecret: 'client123',
        jwtSecret: 'jwt123',
      };

      const sanitized = asRecord(sanitizeMetadata(input));

      expect(sanitized.username).toBe('test');
      expect(sanitized.secret).toBe('***REDACTED***');
      expect(sanitized.apiSecret).toBe('***REDACTED***');
      expect(sanitized.clientSecret).toBe('***REDACTED***');
      expect(sanitized.jwtSecret).toBe('***REDACTED***');
    });

    it('should redact credential and its variants', () => {
      const input = {
        username: 'test',
        credentials: 'cred123',
        userCredentials: 'user123',
        ldapCredentials: 'ldap123',
        bindDN: 'cn=admin',
        bindPassword: 'bind123',
      };

      const sanitized = asRecord(sanitizeMetadata(input));

      expect(sanitized.username).toBe('test');
      expect(sanitized.credentials).toBe('***REDACTED***');
      expect(sanitized.userCredentials).toBe('***REDACTED***');
      expect(sanitized.ldapCredentials).toBe('***REDACTED***');
      expect(sanitized.bindDN).toBe('***REDACTED***');
      expect(sanitized.bindPassword).toBe('***REDACTED***');
    });
  });

  describe('Safe fields (whitelist)', () => {
    it('should preserve whitelisted fields', () => {
      const input = {
        username: 'testuser',
        email: 'test@test.com',
        role: 'admin',
        firstName: 'Test',
        lastName: 'User',
        locale: 'it-IT',
        timezone: 'Europe/Rome',
        isActive: true,
        createdAt: '2023-01-01T00:00:00Z',
        updatedAt: '2023-01-01T00:00:00Z',
      };

      const sanitized = asRecord(sanitizeMetadata(input));

      expect(sanitized).toEqual(input);
    });

    it('should keep the phase/planning group diff fields (collection row phase change)', () => {
      // Added for the consolidation of the collection row drawer audit log
      // (buffered phase/group, committed in a single COLLECTION_ROW_UPDATE):
      // without a whitelist these used to end up '[REDACTED]', gutting the metadata.
      const input = {
        oldPhaseId: 'phase-1',
        newPhaseId: 'phase-2',
        phaseChangeNote: 'Reason for the change',
        oldPlanningGroupId: 'group-1',
        newPlanningGroupId: 'group-2',
      };

      const sanitized = asRecord(sanitizeMetadata(input));

      expect(sanitized).toEqual(input);
    });
  });

  describe('Nested objects', () => {
    it('should redact nested objects recursively', () => {
      const input = {
        username: 'test',
        user: {
          password: 'secret123',
          email: 'test@test.com',
          profile: {
            apiKey: 'key123',
            firstName: 'Test',
            credentials: {
              token: 'abc123',
              secret: 'def456',
            },
          },
        },
      };

      const sanitized = asRecord(sanitizeMetadata(input));

      expect(sanitized.username).toBe('test');
      expect(at(sanitized, 'user.email')).toBe('test@test.com');
      expect(at(sanitized, 'user.password')).toBe('***REDACTED***');
      expect(at(sanitized, 'user.profile.firstName')).toBe('Test');
      expect(at(sanitized, 'user.profile.apiKey')).toBe('***REDACTED***');
      // credentials contains token/secret so it gets fully redacted
      expect(at(sanitized, 'user.profile.credentials')).toBe('***REDACTED***');
    });

    it('should handle arrays of objects', () => {
      const input = {
        users: [
          { username: 'user1', password: 'pass1' },
          { username: 'user2', password: 'pass2' },
        ],
        tokens: ['token1', 'token2'],
      };

      const sanitized = asRecord(sanitizeMetadata(input));

      expect(sanitized.users).toHaveLength(2);
      expect(at(sanitized, 'users.0.username')).toBe('user1');
      expect(at(sanitized, 'users.0.password')).toBe('***REDACTED***');
      expect(at(sanitized, 'users.1.username')).toBe('user2');
      expect(at(sanitized, 'users.1.password')).toBe('***REDACTED***');
      // tokens contains 'token' so it gets fully redacted
      expect(sanitized.tokens).toBe('***REDACTED***');
    });
  });

  describe('Edge cases', () => {
    it('redacts null, but omits undefined entirely', () => {
      // The two are not the same thing. `null` is a value the call site chose to pass, so a
      // blacklisted key holding it is redacted like any other. `undefined` is the key not
      // applying to this event — emitting `***REDACTED***` for it would suggest a token was
      // present and hidden, which is worse than saying nothing in a trail people read to find
      // out what happened. Omitting it is also what lets a call site write
      // `oldStartAt: dateChanged ? … : undefined` instead of a spread the type cannot see.
      const sanitized = asRecord(
        sanitizeMetadata({
          username: 'test',
          password: null,
          token: undefined,
          email: 'test@test.com',
        }),
      );

      expect(sanitized.username).toBe('test');
      expect(sanitized.email).toBe('test@test.com');
      expect(sanitized.password).toBe('***REDACTED***');
      expect('token' in sanitized).toBe(false);
    });

    it('should serialize Dates as ISO instead of emptying them', () => {
      // `Object.entries(new Date())` is empty, so walking a Date as a plain object stored `{}`.
      const sanitized = asRecord(sanitizeMetadata({ createdAt: new Date('2026-08-27T10:00:00Z') }));

      expect(sanitized.createdAt).toBe('2026-08-27T10:00:00.000Z');
    });

    it('should handle empty strings', () => {
      const input = {
        username: '',
        password: '',
        email: 'test@test.com',
      };

      const sanitized = asRecord(sanitizeMetadata(input));

      expect(sanitized.username).toBe('');
      expect(sanitized.password).toBe('***REDACTED***');
      expect(sanitized.email).toBe('test@test.com');
    });

    it('should handle numbers and booleans', () => {
      const input = {
        id: 123,
        isActive: true,
        count: 0,
        password: 'secret',
      };

      const sanitized = asRecord(sanitizeMetadata(input));

      // id, isActive, count are now in the whitelist
      expect(sanitized.id).toBe(123);
      expect(sanitized.isActive).toBe(true);
      expect(sanitized.count).toBe(0);
      expect(sanitized.password).toBe('***REDACTED***');
    });
  });

  describe('DoS protection', () => {
    it('should limit the recursion depth', () => {
      // Create an object with depth > 5
      let deepObj: any = { value: 'test' };
      for (let i = 0; i < 10; i++) {
        deepObj = { nested: deepObj };
      }

      const sanitized = asRecord(sanitizeMetadata(deepObj));

      // Should have MAX_DEPTH somewhere in the structure
      const sanitizedStr = JSON.stringify(sanitized);
      expect(sanitizedStr).toContain('[REDACTED:MAX_DEPTH]');
    });

    it('should handle very deep arrays', () => {
      const input = {
        deepArray: [
          {
            nested: [
              {
                deeper: [
                  {
                    deepest: [
                      {
                        value: 'test',
                        password: 'secret',
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      };

      const sanitized = asRecord(sanitizeMetadata(input));

      // Should redact without crashing
      expect(sanitized).toBeDefined();
      expect(typeof sanitized).toBe('object');
    });
  });

  describe('Pattern matching case-insensitive', () => {
    it('should redact patterns regardless of case', () => {
      const input = {
        PASSWORD: 'pass1',
        Password: 'pass2',
        password: 'pass3',
        PassWord: 'pass4',
        TOKEN: 'token1',
        Token: 'token2',
        token: 'token3',
        SECRET: 'secret1',
        Secret: 'secret2',
        secret: 'secret3',
      };

      const sanitized = asRecord(sanitizeMetadata(input));

      expect(sanitized.PASSWORD).toBe('***REDACTED***');
      expect(sanitized.Password).toBe('***REDACTED***');
      expect(sanitized.password).toBe('***REDACTED***');
      expect(sanitized.PassWord).toBe('***REDACTED***');
      expect(sanitized.TOKEN).toBe('***REDACTED***');
      expect(sanitized.Token).toBe('***REDACTED***');
      expect(sanitized.token).toBe('***REDACTED***');
      expect(sanitized.SECRET).toBe('***REDACTED***');
      expect(sanitized.Secret).toBe('***REDACTED***');
      expect(sanitized.secret).toBe('***REDACTED***');
    });
  });

  describe('Keys not whitelisted', () => {
    const UNLISTED = {
      username: 'test', // whitelisted
      email: 'test@test.com', // whitelisted
      unknownField: 'value1',
    };

    it('in production it redacts the key and carries on', () => {
      // The shipped behaviour, unchanged: an audit write is not the place to start failing
      // requests over a metadata key. `vi.stubEnv` because the branch is chosen per call.
      vi.stubEnv('NODE_ENV', 'production');
      try {
        const sanitized = asRecord(
          sanitizeMetadata({ ...UNLISTED, customData: 'value2', internalId: 'value3' }),
        );

        expect(sanitized.username).toBe('test');
        expect(sanitized.email).toBe('test@test.com');
        expect(sanitized.unknownField).toBe('[REDACTED]');
        expect(sanitized.customData).toBe('[REDACTED]');
        expect(sanitized.internalId).toBe('[REDACTED]');
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('outside production it throws, naming the key', () => {
      // The gate. `AuditMetadata` cannot see a key arriving through a spread or a bare variable,
      // so this runtime check is the only thing between a drifting call site and a column of
      // `[REDACTED]` nobody reads for months.
      expect(() => sanitizeMetadata(UNLISTED)).toThrow(/unknownField.*SAFE_KEY_LIST/s);
    });

    it('names the full path, not just the leaf', () => {
      // A bare key name is not enough to find the call site when it is three levels inside a
      // procedure input captured by `withAuditLog`.
      expect(() => sanitizeMetadata({ input: { nested: { deep: 1 } } })).toThrow(
        /input\.nested\.deep/,
      );
    });

    it('the collector collects instead of throwing, and uninstalls itself', () => {
      // A red suite stops at the first violation and hides the rest, so enumerating a batch has to
      // come before gating it. The restore function matters as much as the collector: leaving one
      // installed would silently disarm the gate for every test that follows.
      const seen: string[] = [];
      const restore = collectUnlistedAuditKeys(p => seen.push(p));
      try {
        sanitizeMetadata({ unknownField: 'v', input: { alsoUnknown: 1 } });
      } finally {
        restore();
      }

      expect(seen).toEqual(['unknownField', 'input.alsoUnknown']);
      // Gate armed again.
      expect(() => sanitizeMetadata({ unknownField: 'v' })).toThrow(/SAFE_KEY_LIST/);
    });

    it('does not throw for a key the blacklist catches', () => {
      // The blacklist firing is the design working. Treating it as drift would ask every call
      // site to pre-declare the secrets it is *not* passing.
      expect(() => sanitizeMetadata({ apiToken: 'x' })).not.toThrow();
      expect(asRecord(sanitizeMetadata({ apiToken: 'x' })).apiToken).toBe('***REDACTED***');
    });

    it('should redact array contents under a non-whitelisted key', () => {
      // Regression: the non-whitelisted branch used to recurse into arrays, and primitives
      // inside them fell through to the `return obj` for primitives — so every string in
      // `{ errors: [...] }` was persisted verbatim while a plain string under the same key
      // was redacted. Objects inside the array are still filtered by their own keys.
      const sanitized = asRecord(
        sanitizeMetadata({
          notAllowlisted: ['leaked-1', { username: 'kept', password: 'nope' }],
          changedFields: ['name'],
        })
      );

      expect(at(sanitized, 'notAllowlisted.0')).toBe('[REDACTED]');
      expect(at(sanitized, 'notAllowlisted.1.username')).toBe('kept');
      expect(at(sanitized, 'notAllowlisted.1.password')).toBe('***REDACTED***');
      // ...while an allowlisted key keeps its array contents.
      expect(sanitized.changedFields).toEqual(['name']);
    });
  });

  describe('Error messages (free text)', () => {
    it('should keep the message but mask embedded credentials', () => {
      const sanitized = asRecord(
        sanitizeMetadata({
          errorMessage: 'connect failed for sqlserver://nav:Hunter2@10.0.0.5:1433',
          error: 'login rejected (password=Hunter2)',
        })
      );

      expect(sanitized.errorMessage).toBe('connect failed for sqlserver://***:***@10.0.0.5:1433');
      // The trailing `)` is swallowed with the value: erring toward over-masking on a
      // free-text field is the right side to err on.
      expect(sanitized.error).toBe('login rejected (password=***');
    });

    it('should truncate long messages', () => {
      const sanitized = asRecord(sanitizeMetadata({ error: 'x'.repeat(500) }));

      expect(sanitized.error).toHaveLength(200);
    });
  });
});

describe('maskAuditAddresses (read-time filter, ADR-050 (superseded by ADR-060))', () => {
  it('masks every address key at any depth: objects, arrays, map values', () => {
    const stored = {
      email: 'a@example.com',
      nested: { userEmail: 'b@example.com', items: [{ deletedEmail: 'c@example.com' }, 'plain'] },
      sectionAccessDefaults: { editor: { email: 'd@example.com' } },
    };

    expect(maskAuditAddresses(stored)).toEqual({
      email: ADDRESS_MASK,
      nested: { userEmail: ADDRESS_MASK, items: [{ deletedEmail: ADDRESS_MASK }, 'plain'] },
      sectionAccessDefaults: { editor: { email: ADDRESS_MASK } },
    });
  });

  it('keeps ids, other values, empty addresses and existing redaction markers, and leaves its input unchanged', () => {
    const stored = { emailHolderId: 'u1', username: 'mario', email: null, userEmail: '[REDACTED]', count: 2 };
    const copy = structuredClone(stored);

    expect(maskAuditAddresses(stored)).toEqual(stored);
    expect(stored).toEqual(copy);
    expect(maskAuditAddresses(null)).toBeNull();
  });

  it('masks an address inside free text and under any key, by its value', () => {
    const stored = {
      error: '550 5.1.1 <mario.rossi@corp.it>: Recipient address rejected',
      username: 'typed.as@mail.example',
      reason: 'no address here',
    };

    expect(maskAuditAddresses(stored)).toEqual({
      error: `550 5.1.1 <${ADDRESS_MASK}>: Recipient address rejected`,
      username: ADDRESS_MASK,
      reason: 'no address here',
    });
  });
});
