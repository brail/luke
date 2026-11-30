import { describe, expect, it } from 'vitest';

import { InstanceRoleConfigError, parseInstanceRole } from '../src/lib/instanceRole';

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
