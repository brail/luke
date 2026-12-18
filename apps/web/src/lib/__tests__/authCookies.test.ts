/**
 * The session cookie is `Secure` exactly when Luke's public URL (`NEXTAUTH_URL`) is https: one switch,
 * the public scheme, with no second setting to forget. Runs the real Auth.js handlers; only the
 * credential check behind them is replaced.
 */

import { NextRequest } from 'next/server';
import { encode } from 'next-auth/jwt';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  cookieSet: vi.fn(),
  requestCookie: '',
}));

vi.mock('server-only', () => ({}));
vi.mock('../loginAuthorize', () => ({
  authorizeLogin: async () => ({
    id: 'user-1',
    name: 'Ada',
    email: 'ada@example.test',
    role: 'viewer',
    accessToken: 'api-token',
    firstName: 'Ada',
    lastName: 'Lovelace',
    locale: 'it-IT',
    timezone: 'Europe/Rome',
    tokenVersion: 0,
  }),
}));
// `signOut` reads the request's cookies and writes the cleared ones through Next's request scope.
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ cookie: h.requestCookie }),
  cookies: async () => ({ set: h.cookieSet }),
}));

const SESSION = 'next-auth.session-token';
const INTERNAL = 'http://web:3000'; // the request as the proxy hands it over: never https

/** The `name=value` pair and the attributes of each cookie a response sets. */
function setCookies(response: Response): { name: string; value: string; attributes: string }[] {
  return response.headers.getSetCookie().map(line => {
    const [pair = '', ...rest] = line.split(';');
    const at = pair.indexOf('=');
    return { name: pair.slice(0, at), value: pair.slice(at + 1), attributes: rest.join(';') };
  });
}

/** Signs in through the credentials provider, CSRF round trip included; returns the session cookie. */
async function signInSessionCookie() {
  const { handlers } = await import('../../auth');
  const csrfResponse = await handlers.GET(new NextRequest(`${INTERNAL}/api/auth/csrf`));
  const { csrfToken } = (await csrfResponse.json()) as { csrfToken: string };
  const csrfCookies = setCookies(csrfResponse).map(c => `${c.name}=${c.value}`).join('; ');

  const response = await handlers.POST(
    new NextRequest(`${INTERNAL}/api/auth/callback/credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie: csrfCookies },
      body: new URLSearchParams({ csrfToken, username: 'ada', password: 'secret' }),
    })
  );
  const session = setCookies(response).find(c => c.name === SESSION);
  expect(session, 'the sign-in sets the session cookie under its own name').toBeDefined();
  return session!;
}

describe('session cookie security', () => {
  beforeEach(() => {
    vi.resetModules();
    h.cookieSet.mockReset();
    h.requestCookie = '';
    vi.stubEnv('NEXTAUTH_SECRET', 'test-secret-for-auth-cookies');
    // Auth.js reads AUTH_URL before NEXTAUTH_URL; the deployment sets only the latter.
    vi.stubEnv('AUTH_URL', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is Secure when the public URL is https', async () => {
    vi.stubEnv('NEXTAUTH_URL', 'https://luke.example.test');

    expect((await signInSessionCookie()).attributes).toMatch(/;\s*Secure/i);
  });

  it('is not Secure when the public URL is http', async () => {
    vi.stubEnv('NEXTAUTH_URL', 'http://luke.example.test');

    expect((await signInSessionCookie()).attributes).not.toMatch(/Secure/i);
  });

  it('signing out clears every chunk of the session with the same Secure flag', async () => {
    vi.stubEnv('NEXTAUTH_URL', 'https://luke.example.test');
    // A real session, split in two chunks as Auth.js does past its size limit.
    const token = await encode({ token: { sub: 'user-1' }, secret: 'test-secret-for-auth-cookies', salt: SESSION });
    const half = Math.ceil(token.length / 2);
    h.requestCookie = `${SESSION}.0=${token.slice(0, half)}; ${SESSION}.1=${token.slice(half)}`;
    const { signOut } = await import('../../auth');

    await signOut({ redirect: false });

    const cleared = h.cookieSet.mock.calls.filter(([name]) => String(name).startsWith(SESSION));
    expect(cleared.map(([name]) => name).sort()).toEqual([`${SESSION}.0`, `${SESSION}.1`]);
    for (const [, , options] of cleared) {
      expect(options).toMatchObject({ secure: true, maxAge: 0 });
    }
  });
});
