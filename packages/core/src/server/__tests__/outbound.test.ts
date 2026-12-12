import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  assertOutboundAllowed,
  initOutboundPolicy,
  outboundFetch,
  OutboundRefusedError,
  resetOutboundPolicyForTests,
  type OutboundFamily,
} from '../outbound.js';

afterEach(() => {
  resetOutboundPolicyForTests();
  vi.unstubAllGlobals();
});

describe('outbound policy', () => {
  it('refuses every family until a policy is set', () => {
    expect(() => assertOutboundAllowed('mail')).toThrow(
      expect.objectContaining({ family: 'mail', reason: 'uninitialized' })
    );
  });

  it('allows every family under "all"', () => {
    initOutboundPolicy('all');
    expect(() => assertOutboundAllowed('nav')).not.toThrow();
  });

  it('refuses a family outside the set, naming it', () => {
    initOutboundPolicy(new Set<OutboundFamily>(['storage']));
    expect(() => assertOutboundAllowed('storage')).not.toThrow();
    const refusal = (() => {
      try {
        assertOutboundAllowed('ldap');
      } catch (err) {
        return err;
      }
    })();
    expect(refusal).toBeInstanceOf(OutboundRefusedError);
    expect(refusal).toMatchObject({ family: 'ldap', reason: 'not-allowed' });
  });

  it('cannot be set to another policy, and setting the same again changes nothing', () => {
    initOutboundPolicy(new Set<OutboundFamily>(['mail']));
    expect(() => initOutboundPolicy(new Set<OutboundFamily>(['mail']))).not.toThrow();
    expect(() => initOutboundPolicy(new Set<OutboundFamily>(['mail', 'ldap']))).toThrow('already set');
    expect(() => initOutboundPolicy('all')).toThrow('already set');
    expect(() => assertOutboundAllowed('ldap')).toThrow(OutboundRefusedError);
  });

  it("copies the caller's set", () => {
    const allowed = new Set<OutboundFamily>();
    initOutboundPolicy(allowed);
    allowed.add('mail');
    expect(() => assertOutboundAllowed('mail')).toThrow(OutboundRefusedError);
  });

  it('outboundFetch rejects a refused family without calling fetch, and calls it when allowed', async () => {
    const fetchSpy = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', fetchSpy);
    initOutboundPolicy(new Set<OutboundFamily>(['public-data']));

    await expect(outboundFetch('github', 'https://example.invalid/')).rejects.toBeInstanceOf(OutboundRefusedError);
    expect(fetchSpy).not.toHaveBeenCalled();

    await outboundFetch('public-data', 'https://example.invalid/');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('is one policy for every copy of the module loaded in the process', async () => {
    // A second instance of the module, as a copied package or a second loader would give.
    // A variable specifier: TypeScript cannot resolve the query, which only the test runner reads.
    const specifier = '../outbound.js?second-copy';
    const copy = (await import(specifier)) as typeof import('../outbound.js');
    expect(copy.assertOutboundAllowed).not.toBe(assertOutboundAllowed);
    initOutboundPolicy(new Set<OutboundFamily>(['nav']));
    expect(() => copy.assertOutboundAllowed('nav')).not.toThrow();
    expect(() => copy.assertOutboundAllowed('mail')).toThrow(copy.OutboundRefusedError);
    expect(() => copy.initOutboundPolicy('all')).toThrow('already set');
  });
});
