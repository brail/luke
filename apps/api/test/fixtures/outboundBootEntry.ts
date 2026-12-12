/**
 * A process entry for `outboundBoot.spec.ts`: sets the instance from its own environment, as the
 * server and the scripts do, then asks an SMTP server on 127.0.0.1:`SMTP_TEST_PORT` to answer.
 * Exit 0: the connection was attempted; 3: refused by the outbound policy.
 */

import { OutboundRefusedError } from '@luke/core/server';

import { initInstance } from '../../src/lib/instanceRole';
import { createMailTransport } from '../../src/lib/mailer';

initInstance({ role: process.env.LUKE_INSTANCE_ROLE, outboundAllow: process.env.LUKE_OUTBOUND_ALLOW });

async function main(): Promise<number> {
  try {
    const transport = createMailTransport({
      host: '127.0.0.1',
      port: Number(process.env.SMTP_TEST_PORT),
      secure: false,
      auth: { user: 'u', pass: 'p' },
      from: 'luke@example.com',
    });
    // The listener drops the connection: only the attempt matters.
    await transport.verify().catch(() => undefined);
    transport.close();
    return 0;
  } catch (err) {
    return err instanceof OutboundRefusedError ? 3 : 1;
  }
}

void main().then(code => process.exit(code));
