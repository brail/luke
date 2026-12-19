/**
 * `sendEmail` tries again only when a retry can change the outcome (#323). The SMTP reply decides
 * first (RFC 5321 §4.2.1: 4yz transient, 5yz permanent); without one, the nodemailer error `code`
 * does, read as nodemailer 10 raises it (`smtp-connection/index.js`): a dropped connection or a
 * timeout is retried, a refused login, a bad address, a TLS handshake or a programming error is
 * not — three attempts would only delay the same failure, and a refused login retried is another
 * strike toward the account's lockout.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PrismaClient } from '@luke/db';

const { sendMailMock } = vi.hoisted(() => ({ sendMailMock: vi.fn() }));

vi.mock('nodemailer', () => ({
  default: { createTransport: () => ({ sendMail: sendMailMock, close: () => undefined }) },
}));

const SMTP: Record<string, string> = { 'smtp.host': 'smtp.test', 'smtp.user': 'u', 'smtp.pass': 'p', 'smtp.from': 'luke@test' };
vi.mock('../src/lib/configManager', () => ({
  getConfig: async (_prisma: unknown, key: string) => SMTP[key] ?? null,
  getConfigOrDefault: async () => false,
  getStoredConfigOrDefault: async () => 587,
}));

const { sendEmail } = await import('../src/lib/mailer');

/** An error as nodemailer's `_formatError` leaves it: its type in `code`, a system code kept in `originalCode`. */
function smtpError(code: string, message: string, extra: { responseCode?: number; originalCode?: string } = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

/** The stub reaches no query: the configuration is mocked. */
const send = () => sendEmail({} as PrismaClient, 'a@test', 'Subject', '<p>x</p>', 'x');

/** Runs `sendEmail` to completion, letting its back-off timers fire. */
async function settle(): Promise<PromiseSettledResult<void>> {
  const settled = Promise.allSettled([send()]);
  await vi.runAllTimersAsync();
  const [result] = await settled;
  return result;
}

beforeEach(() => {
  vi.useFakeTimers();
  sendMailMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('sendEmail retries', () => {
  it.each([
    ['a 4yz reply', smtpError('EPROTOCOL', 'Invalid greeting. response=421 Try again later: 421 Try again later', { responseCode: 421 })],
    ['a connection timeout', smtpError('ETIMEDOUT', 'Connection timeout')],
    ['a socket timeout', smtpError('ETIMEDOUT', 'Timeout')],
    ['a connection closed mid-session', smtpError('ECONNECTION', 'Connection closed unexpectedly')],
    ['a connection closed during the TLS upgrade', smtpError('ETLS', 'Connection closed unexpectedly')],
    ['a reset socket', smtpError('ESOCKET', 'read ECONNRESET', { originalCode: 'ECONNRESET' })],
    ['a DNS lookup that may succeed later', smtpError('EDNS', 'getaddrinfo EAI_AGAIN smtp.test', { originalCode: 'EAI_AGAIN' })],
    ['a DNS lookup that timed out', smtpError('EDNS', 'DNS lookup for smtp.test timed out', { originalCode: 'ETIMEOUT' })],
  ])('retries %s', async (_label, err) => {
    sendMailMock.mockRejectedValueOnce(err).mockResolvedValueOnce({});

    const result = await settle();

    expect(result.status).toBe('fulfilled');
    expect(sendMailMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a refused login', smtpError('EAUTH', 'Invalid login: 535 Authentication failed', { responseCode: 535 })],
    ['missing credentials', smtpError('EAUTH', 'Missing credentials for "PLAIN"')],
    ['a login refused with a 4yz reply', smtpError('EAUTH', 'Invalid login: 454 4.7.0 Too many login attempts', { responseCode: 454 })],
    ['a refused recipient', smtpError('EENVELOPE', "Can't send mail - all recipients were rejected: 550 No such user", { responseCode: 550 })],
    ['a 5yz reply on a closed connection', smtpError('ECONNECTION', 'Connection closed unexpectedly: 554 Rejected', { responseCode: 554 })],
    ['an unknown host', smtpError('EDNS', 'getaddrinfo ENOTFOUND smtp.test', { originalCode: 'ENOTFOUND' })],
    ['a certificate failure', smtpError('ESOCKET', 'self-signed certificate', { originalCode: 'DEPTH_ZERO_SELF_SIGNED_CERT' })],
    ['a TLS handshake failure', smtpError('ETLS', 'Error initiating TLS - self-signed certificate')],
    ['a connection destroyed by the caller', smtpError('ECONNECTION', 'Connection was destroyed')],
    ['a programming error', new TypeError("Cannot read properties of undefined (reading 'from')")],
  ])('does not retry %s, and throws it wrapped', async (_label, err) => {
    sendMailMock.mockRejectedValue(err);

    const result = await settle();

    expect(result).toMatchObject({
      status: 'rejected',
      reason: { message: `Impossibile inviare email: ${err.message}`, cause: err },
    });
    expect(sendMailMock).toHaveBeenCalledTimes(1);
  });

  it('gives up after three attempts with the last error', async () => {
    const err = smtpError('ETIMEDOUT', 'Connection timeout');
    sendMailMock.mockRejectedValue(err);

    const result = await settle();

    expect(result).toMatchObject({ status: 'rejected', reason: { cause: err } });
    expect(sendMailMock).toHaveBeenCalledTimes(3);
  });
});
