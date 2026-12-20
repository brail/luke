/**
 * A non-production instance holding production-like settings calls no outside system its stack does
 * not allow (#309, ADR-058). Every family is configured to reach something this file counts — a TCP
 * listener on 127.0.0.1 (mail, LDAP, NAV, object storage), the fake Google below googleapis, a stub
 * of the global `fetch` (GitHub, public data) — and each operation runs twice with the same
 * settings: with its family refused, nothing reaches the counter; with it allowed, something does.
 * The allowed run is what keeps a missing setting or a bad credential from passing as a refusal.
 * Every run is bounded: one that does not settle fails the test.
 */

import { createServer, type Socket } from 'node:net';

import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { exchangeOAuthCode, setGoogleFetchImplementation, testGoogleConnection, type CalendarConfig } from '@luke/calendar';
import {
  initOutboundPolicy,
  OutboundRefusedError,
  resetOutboundPolicyForTests,
  type OutboundFamily,
} from '@luke/core/server';
import type { FeedbackSubmission, PrismaClient } from '@luke/db';
import { closePool, getPool, testNavConnection } from '@luke/nav';

import { backgroundWorkIdle } from '../src/lib/backgroundWork';
import { syncSubmission } from '../src/lib/feedbackSyncScheduler';
import { setInstanceRole } from '../src/lib/instanceRole';
import { registerKimoSyncScheduler, triggerKimoSyncNow } from '../src/lib/kimoSyncScheduler';
import { sendEmail } from '../src/lib/mailer';
import { fetchRandomQuote } from '../src/lib/quotable';
import { rateLimitStore } from '../src/lib/ratelimit';
import { checkLdap } from '../src/observability/readiness';
import { appRouter } from '../src/routers/index';
import { S3Provider } from '../src/storage/providers/s3';

import {
  createCallerAs,
  createCallerWithSession,
  createTestContext,
  createTestUser,
  setAuthStrategy,
  setupTestDb,
  TEST_USER_PASSWORD,
} from './helpers';
import { createFakeGoogle, testServiceAccountKey, type FakeGoogle } from './helpers/fakeGoogle';
import { createSilentLogger } from './helpers/logger';

/**
 * A TCP listener that counts accepted connections and ends each the way its client fails fastest: an
 * SMTP client gets a refusal greeting (on a bare reset nodemailer can wait 30 s an attempt for one),
 * every other client a reset (an unexpected line leaves ldapts waiting for the rest of a message).
 */
async function countingListener() {
  let accepted = 0;
  let mode: 'smtp' | 'reset' = 'reset';
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    accepted++;
    sockets.add(socket);
    socket.on('error', () => undefined);
    if (mode === 'smtp') socket.end('554 refused\r\n');
    else socket.destroy();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('listener has no port');
  return {
    port: address.port,
    accepted: () => accepted,
    speakSmtp: () => { mode = 'smtp'; },
    close: () => new Promise<void>(resolve => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

const UNFINISHED = Symbol('unfinished');

/** How `run` settled, within `ms`: a run still pending then fails the test. */
async function settle<T>(run: Promise<T>, ms = 15_000): Promise<{ value?: T; error?: unknown }> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<typeof UNFINISHED>(resolve => { timer = setTimeout(() => resolve(UNFINISHED), ms); });
  try {
    const result = await Promise.race([run.then(value => ({ value }), (error: unknown) => ({ error })), timeout]);
    if (result === UNFINISHED) throw new Error(`operation still pending after ${ms} ms`);
    return result;
  } finally {
    clearTimeout(timer);
  }
}

/** This process as a non-production instance whose stack allows `families`. */
function allowOnly(...families: OutboundFamily[]) {
  resetOutboundPolicyForTests();
  initOutboundPolicy(new Set(families));
}

let prisma: PrismaClient;
let listener: Awaited<ReturnType<typeof countingListener>>;
let ip = 0;

beforeEach(async () => {
  prisma = await setupTestDb();
  rateLimitStore.clear();
  listener = await countingListener();
  setInstanceRole('non-production');
});

afterEach(async () => {
  resetOutboundPolicyForTests();
  initOutboundPolicy('all');
  setInstanceRole('production');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await backgroundWorkIdle();
  await closePool();
  await listener.close();
});

/** A caller from its own IP, so no per-IP bucket fills across the file. */
function publicCaller() {
  const base = createTestContext(null);
  return appRouter.createCaller({ ...base, logger: createSilentLogger(), req: { ...base.req, ip: `10.47.0.${++ip}` } });
}

describe('mail', () => {
  beforeEach(async () => {
    listener.speakSmtp();
    const admin = await createCallerAs('admin');
    await admin.integrations.mail.saveConfig({
      host: '127.0.0.1', port: listener.port, secure: false, user: 'mailer', pass: 'smtp-password',
      from: 'luke@example.com', baseUrl: 'https://luke.example.com',
    });
  });

  it('sendEmail is refused before any connection, and reaches the server when allowed', async () => {
    allowOnly('storage', 'public-data');
    const refused = await settle(sendEmail(prisma, 'a@example.com', 'Subject', '<p>x</p>', 'x'));
    expect(refused.error).toBeInstanceOf(OutboundRefusedError);
    expect(refused.error).toMatchObject({ family: 'mail', reason: 'not-allowed' });
    expect(listener.accepted()).toBe(0);

    allowOnly('mail');
    await settle(sendEmail(prisma, 'a@example.com', 'Subject', '<p>x</p>', 'x'));
    expect(listener.accepted()).toBeGreaterThan(0);
  });

  it('the settings test fails without a connection, and connects when allowed', async () => {
    const admin = await createCallerAs('admin');
    allowOnly();
    expect((await settle(admin.integrations.mail.test({}))).error).toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(listener.accepted()).toBe(0);

    allowOnly('mail');
    await settle(admin.integrations.mail.test({}));
    expect(listener.accepted()).toBeGreaterThan(0);
  });

  it('a password-reset request answers as usual and its background mail makes no connection', async () => {
    const { user } = await createTestUser('editor');
    allowOnly();
    expect((await settle(publicCaller().auth.requestPasswordReset({ email: user.email }))).value).toMatchObject({ success: true });
    await backgroundWorkIdle();
    expect(listener.accepted()).toBe(0);

    allowOnly('mail');
    expect((await settle(publicCaller().auth.requestPasswordReset({ email: user.email }))).value).toMatchObject({ success: true });
    await backgroundWorkIdle(15_000);
    expect(listener.accepted()).toBeGreaterThan(0);
  });
});

describe('ldap', () => {
  beforeEach(async () => {
    const admin = await createCallerAs('admin');
    await admin.integrations.auth.saveLdapConfig({
      enabled: true,
      // A port per test: the circuit breaker is kept per configuration.
      url: `ldap://127.0.0.1:${listener.port}`,
      bindDN: 'cn=svc,dc=test',
      bindPassword: 'service-password',
      searchBase: 'dc=test',
      searchFilter: '(uid=${username})',
      groupSearchBase: '',
      groupSearchFilter: '',
      roleMapping: '',
    });
  });

  it('an ldap-first login falls back to the local password without a connection', async () => {
    await setAuthStrategy(prisma, 'ldap-first');
    const { user } = await createTestUser('editor');
    const login = () => publicCaller().auth.login({ username: user.username, password: TEST_USER_PASSWORD });

    allowOnly();
    expect((await settle(login())).value).toMatchObject({ user: { id: user.id } });
    expect(listener.accepted()).toBe(0);

    allowOnly('ldap');
    await settle(login());
    expect(listener.accepted()).toBeGreaterThan(0);
  });

  it('the connection test fails without a connection, and connects when allowed', async () => {
    const admin = await createCallerAs('admin');
    allowOnly();
    expect((await settle(admin.integrations.auth.testLdapConnection())).error).toBeDefined();
    expect(listener.accepted()).toBe(0);

    allowOnly('ldap');
    await settle(admin.integrations.auth.testLdapConnection());
    expect(listener.accepted()).toBeGreaterThan(0);
  });

  it('readiness skips a refused LDAP instead of failing, and probes it when allowed', async () => {
    allowOnly();
    expect((await settle(checkLdap(prisma))).value).toEqual({ ok: true, message: 'LDAP outbound refused on this instance, skipped' });
    expect(listener.accepted()).toBe(0);

    allowOnly('ldap');
    expect((await settle(checkLdap(prisma))).value).toMatchObject({ ok: false });
    expect(listener.accepted()).toBeGreaterThan(0);
  });

  it('readiness reports a policy never set as a failure, not as skipped', async () => {
    resetOutboundPolicyForTests();
    expect((await settle(checkLdap(prisma))).value).toMatchObject({ ok: false });
  });
});

describe('nav', () => {
  const config = () => ({
    host: '127.0.0.1', port: listener.port, database: 'NAV', user: 'reader', password: 'nav-password',
    company: 'CO', readOnly: true,
  });

  it('the pool and the connection test are refused before any connection', async () => {
    allowOnly();
    expect((await settle(getPool(config()))).error).toMatchObject({ family: 'nav' });
    expect((await settle(testNavConnection(config()))).value).toMatchObject({ success: false });
    expect(listener.accepted()).toBe(0);

    allowOnly('nav');
    await settle(testNavConnection(config()));
    expect(listener.accepted()).toBeGreaterThan(0);
  });

  it('a KIMO run records the failure and tells the administrators, without a connection', async () => {
    const admin = await createCallerAs('admin');
    await admin.integrations.nav.saveConfig({ ...config(), syncEnabled: false });
    const fastify = Fastify();
    registerKimoSyncScheduler(fastify, prisma);
    try {
      allowOnly();
      expect((await settle(triggerKimoSyncNow())).value).toMatchObject({ error: expect.any(String) });
      expect(listener.accepted()).toBe(0);
      expect(await prisma.navPfSyncState.findFirst({ where: { failedAt: { not: null } } })).not.toBeNull();
      expect(await prisma.notification.count({ where: { title: 'KIMO sync fallito' } })).toBeGreaterThan(0);

      allowOnly('nav');
      await settle(triggerKimoSyncNow());
      expect(listener.accepted()).toBeGreaterThan(0);
    } finally {
      await fastify.close();
    }
  });
});

describe('storage', () => {
  const config = () => ({
    endpoint: '127.0.0.1', port: listener.port, useSSL: false, accessKey: 'ak', secretKey: 'sk',
    region: 'us-east-1', presignedPutTtl: 3600, presignedGetTtl: 3600,
  });

  it('no S3 client exists, so no operation or presigned link either; allowed, it connects', async () => {
    allowOnly('public-data');
    expect(() => new S3Provider(config())).toThrow(expect.objectContaining({ family: 'storage' }));

    allowOnly('storage');
    const provider = new S3Provider(config());
    await settle(provider.init());
    expect(listener.accepted()).toBeGreaterThan(0);
  });

  it('the settings test fails without a connection, and connects when allowed', async () => {
    const admin = await createCallerAs('admin');
    await admin.storage.saveConfig({ type: 's3', ...config() });
    allowOnly();
    expect((await settle(admin.storage.testS3Connection())).error).toBeDefined();
    expect(listener.accepted()).toBe(0);

    allowOnly('storage');
    await settle(admin.storage.testS3Connection());
    expect(listener.accepted()).toBeGreaterThan(0);
  });
});

describe('google', () => {
  let google: FakeGoogle;

  beforeEach(() => {
    google = createFakeGoogle();
    setGoogleFetchImplementation(google.fetch);
  });

  afterEach(() => setGoogleFetchImplementation(undefined));

  const serviceAccount: () => CalendarConfig = () => ({
    mode: 'service_account', serviceAccountEmail: google.identity, serviceAccountPrivateKey: testServiceAccountKey(),
    workspaceDomain: 'example.com',
  });
  const oauthUser: CalendarConfig = {
    mode: 'oauth_user', clientId: 'client-id', clientSecret: 'client-secret', refreshToken: 'refresh-token',
    workspaceDomain: 'example.com',
  };

  it.each([
    ['a service account', () => serviceAccount()],
    ['an OAuth user', () => oauthUser],
  ])('API requests through %s: none when refused, sent when allowed', async (_mode, config) => {
    allowOnly('storage');
    expect((await settle(testGoogleConnection(config()))).error).toMatchObject({ family: 'google' });
    expect(google.requests).toHaveLength(0);

    allowOnly('google');
    await settle(testGoogleConnection(config()));
    expect(google.requests.length).toBeGreaterThan(0);
  });

  it('the consent code exchange: no token request when refused, sent when allowed', async () => {
    const exchange = () => exchangeOAuthCode('client-id', 'client-secret', 'https://luke.example.com/cb', 'code');
    allowOnly();
    expect((await settle(exchange())).error).toMatchObject({ family: 'google' });
    expect(google.requests).toHaveLength(0);

    allowOnly('google');
    await settle(exchange());
    expect(google.tokenRequests()).toBeGreaterThan(0);
  });
});

describe('github and public data', () => {
  const fetchSpy = vi.fn(async () => new Response('{}', { status: 404 }));

  beforeEach(() => {
    fetchSpy.mockClear();
    vi.stubGlobal('fetch', fetchSpy);
  });

  it('feedback: neither the issue nor its sync is sent when refused; both are when allowed', async () => {
    await prisma.appConfig.createMany({
      data: [
        { key: 'integrations.github.feedbackToken', value: 'ghp_test_token', isEncrypted: false },
        { key: 'integrations.github.feedbackRepo', value: 'luke-org/luke', isEncrypted: false },
      ],
    });
    const { session } = await createTestUser('viewer');
    const submit = () => createCallerWithSession(session).feedback.submit({ type: 'bug', title: 'x', description: 'y' });
    // Only what `syncSubmission` reads before its first request.
    const submission = { repo: 'luke-org/luke', issueNumber: 42 } as FeedbackSubmission;
    const sync = () => syncSubmission(prisma, 'ghp_test_token', submission, createSilentLogger());

    allowOnly('public-data');
    expect((await settle(submit())).error).toBeDefined();
    expect((await settle(sync())).error).toBeInstanceOf(OutboundRefusedError);
    expect(fetchSpy).not.toHaveBeenCalled();

    allowOnly('github');
    await settle(submit());
    await settle(sync());
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('rates, holidays and the quote fall back as on a network failure; allowed, they are requested', async () => {
    const admin = await createCallerAs('admin');
    const all = () => Promise.all([
      settle(admin.dashboard.getForexRates({ pairs: ['EUR/USD'] })),
      settle(admin.holidays.previewImport({ countryCodes: ['IT'], year: 2026 })),
      settle(fetchRandomQuote()),
    ]);

    allowOnly('github');
    const [rates, holidays, quote] = await all();
    expect(rates.error).toMatchObject({ message: 'Cambi non disponibili: Frankfurter non risponde' });
    expect(holidays.error).toMatchObject({ code: 'BAD_REQUEST' });
    expect(quote.value).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    allowOnly('public-data');
    await all();
    expect(fetchSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
  });
});
