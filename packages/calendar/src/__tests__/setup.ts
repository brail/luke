/**
 * Every test may call the outbound boundaries (#309): the policy a production process sets at boot.
 * Reset first, since `@luke/core/server` can be shared across test files in one worker.
 */

import { initOutboundPolicy, resetOutboundPolicyForTests } from '@luke/core/server';

resetOutboundPolicyForTests();
initOutboundPolicy('all');
