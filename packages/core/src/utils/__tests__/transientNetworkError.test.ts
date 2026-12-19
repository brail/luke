import { describe, expect, it } from 'vitest';

import { isTransientNetworkCode, isTransientNetworkError } from '../transientNetworkError.js';

/**
 * A retry can change the outcome of a dropped connection or a timeout, never of a refusal, a bad
 * address or a programming error (#323). Fixtures are the shapes Node, undici's fetch and gaxios
 * raise.
 */

function coded(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

describe('isTransientNetworkError', () => {
  it.each([
    'ECONNRESET',
    'ECONNREFUSED',
    'ECONNABORTED',
    'ETIMEDOUT',
    'EAI_AGAIN',
    'ETIMEOUT',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ENETDOWN',
    'EPIPE',
    'UND_ERR_SOCKET',
    'UND_ERR_CONNECT_TIMEOUT',
  ])('accepts a %s network error', code => {
    expect(isTransientNetworkError(coded(code))).toBe(true);
  });

  it('accepts a timeout by name or by string code', () => {
    expect(isTransientNetworkError(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }))).toBe(true);
    expect(isTransientNetworkError(coded('TimeoutError'))).toBe(true);
  });

  it('rejects an abort someone asked for, by name or by string code', () => {
    expect(isTransientNetworkError(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }))).toBe(false);
    expect(isTransientNetworkError(coded('AbortError'))).toBe(false);
  });

  it('reads the cause chain two levels deep: gaxios over fetch over the socket error', () => {
    const socket = coded('UND_ERR_SOCKET', 'other side closed');
    const fetchFailed = new TypeError('fetch failed', { cause: socket });
    const gaxios = new Error('fetch failed', { cause: fetchFailed });

    expect(isTransientNetworkError(gaxios)).toBe(true);
  });

  it('stops after two cause levels', () => {
    const deep = new Error('a', { cause: new Error('b', { cause: new Error('c', { cause: coded('ECONNRESET') }) }) });

    expect(isTransientNetworkError(deep)).toBe(false);
  });

  it.each([
    ['a programming error', new TypeError('x is not a function')],
    ['an unknown host', coded('ENOTFOUND', 'getaddrinfo ENOTFOUND smtp.example.com')],
    ['a certificate failure', coded('DEPTH_ZERO_SELF_SIGNED_CERT', 'self-signed certificate')],
    ['a numeric status code', Object.assign(new Error('Not found'), { code: 404 })],
    ['a fetch failure whose cause is not a network error', new TypeError('fetch failed', { cause: new Error('bad port') })],
    ['a thrown string', 'ECONNRESET'],
    ['nothing', undefined],
    ['null', null],
  ])('rejects %s', (_label, err) => {
    expect(isTransientNetworkError(err)).toBe(false);
  });
});

describe('isTransientNetworkCode', () => {
  it('reads a bare code, as nodemailer keeps it in `originalCode`', () => {
    expect(isTransientNetworkCode('ECONNRESET')).toBe(true);
    expect(isTransientNetworkCode('ENOTFOUND')).toBe(false);
    expect(isTransientNetworkCode(undefined)).toBe(false);
  });
});
