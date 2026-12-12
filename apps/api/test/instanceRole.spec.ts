import { describe, expect, it } from 'vitest';

import { InstanceRoleConfigError, parseInstanceRole, parseOutboundAllow } from '../src/lib/instanceRole';

describe('parseInstanceRole (#200)', () => {
  it('takes both roles', () => {
    expect(parseInstanceRole('production')).toBe('production');
    expect(parseInstanceRole('non-production')).toBe('non-production');
  });

  it('reads an absent variable as production', () => {
    expect(parseInstanceRole(undefined)).toBe('production');
  });

  it.each(['', ' ', 'non-production ', 'Production', 'rc', 'staging'])('refuses %j', raw => {
    expect(() => parseInstanceRole(raw)).toThrow(InstanceRoleConfigError);
  });
});

describe('parseOutboundAllow (#309)', () => {
  it('allows every family on production when unset', () => {
    expect(parseOutboundAllow(undefined, 'production')).toBe('all');
  });

  it.each(['', 'mail', 'storage,public-data'])('refuses any value on production: %j', raw => {
    expect(() => parseOutboundAllow(raw, 'production')).toThrow(InstanceRoleConfigError);
  });

  it('allows none on a non-production instance when unset', () => {
    expect(parseOutboundAllow(undefined, 'non-production')).toEqual(new Set());
  });

  it('reads a list, trimming items and folding duplicates', () => {
    expect(parseOutboundAllow(' storage , public-data,storage', 'non-production')).toEqual(new Set(['storage', 'public-data']));
  });

  it.each(['', ' ', 'mail,', ',mail', 'mail,,ldap', 'smtp', 'Mail', 'mail;ldap'])('refuses %j on a non-production instance', raw => {
    expect(() => parseOutboundAllow(raw, 'non-production')).toThrow(InstanceRoleConfigError);
  });
});
