/**
 * The outbound policy comes from the real bootstrap variables, in a fresh process (#309): the
 * server's start refuses `LUKE_OUTBOUND_ALLOW` on production before any connection, and an entry
 * set from a non-production environment calls only the families it lists.
 */

import { spawn } from 'child_process';
import { createServer } from 'node:net';
import { join } from 'path';

import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';

const API_DIR = join(__dirname, '..');

/** Runs `script` under tsx with `env` over the inherited one; resolves its exit code and output. */
function run(script: string, env: Record<string, string>) {
  const inherited = { ...process.env };
  // Only what the test sets: an inherited role or allowance would decide the outcome instead.
  delete inherited.LUKE_INSTANCE_ROLE;
  delete inherited.LUKE_OUTBOUND_ALLOW;
  const child = spawn(process.execPath, ['--import', 'tsx', script], { cwd: API_DIR, env: { ...inherited, ...env } });
  onTestFinished(() => {
    child.kill();
  });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  return new Promise<{ code: number | null; output: string }>(resolve => child.on('exit', code => resolve({ code, output })));
}

let accepted = 0;
let port = 0;
// A refusal line, not a bare close: nodemailer could otherwise wait for the greeting (30 s).
const server = createServer(socket => {
  accepted++;
  socket.on('error', () => undefined);
  socket.end('554 refused\r\n');
});

beforeEach(async () => {
  accepted = 0;
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('listener has no port');
  port = address.port;
});

afterEach(() => new Promise<void>(resolve => server.close(() => resolve())));

describe('outbound policy at process start', () => {
  it('the server refuses an outbound allowance on production before connecting to anything', async () => {
    const { code, output } = await run('src/server.ts', {
      NODE_ENV: 'production',
      LUKE_INSTANCE_ROLE: 'production',
      LUKE_OUTBOUND_ALLOW: 'mail',
      LUKE_TRUSTED_PROXY_CIDR: '172.30.0.0/16',
      // Closed port: a boot that went on would fail on the database with another message.
      DATABASE_URL: 'postgresql://luke:unused@127.0.0.1:1/unused',
      OTEL_ENABLED: 'false',
    });
    expect(code).not.toBe(0);
    expect(output).toContain('LUKE_OUTBOUND_ALLOW applies only to a non-production instance');
  }, 30_000);

  it('a non-production process with no allowance makes no connection', async () => {
    const { code } = await run('test/fixtures/outboundBootEntry.ts', {
      LUKE_INSTANCE_ROLE: 'non-production',
      SMTP_TEST_PORT: String(port),
    });
    expect(code).toBe(3);
    expect(accepted).toBe(0);
  }, 30_000);

  it('a non-production process allowed mail connects', async () => {
    const { code } = await run('test/fixtures/outboundBootEntry.ts', {
      LUKE_INSTANCE_ROLE: 'non-production',
      LUKE_OUTBOUND_ALLOW: 'mail',
      SMTP_TEST_PORT: String(port),
    });
    expect(code).toBe(0);
    expect(accepted).toBeGreaterThan(0);
  }, 30_000);
});
