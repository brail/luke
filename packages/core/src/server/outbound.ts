/**
 * Which outside systems this process may call (#309, ADR-058).
 *
 * Every outbound adapter checks its family here before it opens a connection: a non-production
 * instance (the RC) calls only the families its stack allows (`LUKE_OUTBOUND_ALLOW`), whatever
 * settings its database holds. The allowance comes from the bootstrap environment, which no restore
 * touches. Until a process sets the policy, every family is refused: an entry point that forgets to
 * set it fails visibly instead of calling out.
 *
 * The adapters are the boundaries `.semgrep/rules/outbound-boundary.yml` names; nothing else opens a
 * network connection to an outside system.
 */

/** The families of outside systems, one per adapter boundary. */
export const OUTBOUND_FAMILIES = ['mail', 'ldap', 'nav', 'google', 'github', 'storage', 'public-data'] as const;
export type OutboundFamily = (typeof OUTBOUND_FAMILIES)[number];

/** Every family (production), or only the listed ones (a non-production instance). */
export type OutboundPolicy = 'all' | ReadonlySet<OutboundFamily>;

/** A call to an outside system this process may not make. */
export class OutboundRefusedError extends Error {
  constructor(
    readonly family: OutboundFamily,
    readonly reason: 'not-allowed' | 'uninitialized'
  ) {
    super(
      reason === 'uninitialized'
        ? `Outbound call to ${family} refused: this process never set its outbound policy`
        : `Outbound call to ${family} refused: not in LUKE_OUTBOUND_ALLOW on this non-production instance`
    );
    this.name = 'OutboundRefusedError';
  }
}

/**
 * The policy lives on `globalThis` under a registered symbol, not in module scope: a process can load
 * this module more than once (a copied workspace package, a test runner that loads a package's
 * `dist` natively and the API's sources through its own loader), and every copy must read the one
 * policy the entry point set. A copy that kept its own would refuse every call, or worse, miss it.
 */
const POLICY = Symbol.for('luke.outboundPolicy');
// The global object typed with the one slot this module keeps there.
const slot = globalThis as typeof globalThis & { [POLICY]?: OutboundPolicy };

/** Whether two policies allow the same families. */
function samePolicy(a: OutboundPolicy, b: OutboundPolicy): boolean {
  if (a === 'all' || b === 'all') return a === b;
  return a.size === b.size && [...a].every(family => b.has(family));
}

/**
 * Sets this process's policy, once: setting another throws, so nothing can widen it at runtime;
 * setting the same again (a script opening a second client) is a no-op. The set is copied, so the
 * caller's later changes do not reach it.
 */
export function initOutboundPolicy(allowed: OutboundPolicy): void {
  const current = slot[POLICY];
  if (current !== undefined) {
    if (samePolicy(current, allowed)) return;
    throw new Error('Outbound policy already set');
  }
  slot[POLICY] = allowed === 'all' ? 'all' : new Set(allowed);
}

/**
 * Test seam: forgets the policy so a test can set another. Exported from the server bundle, so its
 * only guard is its name and `luke-outbound-test-seam`, which refuses a call outside test trees.
 */
export function resetOutboundPolicyForTests(): void {
  delete slot[POLICY];
}

/** @throws {OutboundRefusedError} when `family` may not be called from this process. */
export function assertOutboundAllowed(family: OutboundFamily): void {
  const policy = slot[POLICY];
  if (policy === undefined) throw new OutboundRefusedError(family, 'uninitialized');
  if (policy !== 'all' && !policy.has(family)) throw new OutboundRefusedError(family, 'not-allowed');
}

/**
 * `fetch` behind the family's check. A refusal is a rejected promise, as a network error is, so a
 * caller's existing failure path handles it.
 */
export async function outboundFetch(
  family: OutboundFamily,
  input: string | URL,
  init?: Parameters<typeof fetch>[1]
): Promise<Response> {
  assertOutboundAllowed(family);
  return fetch(input, init);
}
