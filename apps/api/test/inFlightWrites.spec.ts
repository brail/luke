/**
 * What the shutdown waits for in the requests (#347): every HTTP request, from the first hook to its
 * handler settled and its response finished or aborted, and every tRPC procedure until it settles —
 * queries and anonymous calls included, whatever happened to the client. Both are separate from
 * the restore's writes in flight (`writesSettled`), which stay the signed-in mutations and raw writes.
 */

import { setTimeout as delay } from 'timers/promises';

import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { countRequests, inFlight, writesSettled } from '../src/lib/inFlightWrites';

import { heldApp, holdPoints, send } from './helpers/heldRequests';

const apps: FastifyInstance[] = [];

async function app() {
  const held = await heldApp();
  apps.push(held.app);
  return held;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map(server => server.close()));
});

describe('the request registry and the procedure count', () => {
  it.each([
    { what: 'a query', path: '/trpc/read' },
    { what: 'an anonymous mutation', path: '/trpc/write', method: 'POST' },
  ])('count $what while it runs, and leave writesSettled alone', async ({ path, method }) => {
    const { url, points } = await app();
    const gate = points.hold('procedure');
    const call = send(url, path, { method, body: method === 'POST' ? '{}' : undefined });
    await gate.reached;

    expect(inFlight()).toEqual({ requests: 1, procedures: 1 });
    await expect(writesSettled(50)).resolves.toBe(true);

    gate.open();
    await expect(call.response).resolves.toMatchObject({ status: 200 });
    await expect.poll(() => inFlight()).toEqual({ requests: 0, procedures: 0 });
  });

  it('still count a signed-in mutation as a write in flight for the restore', async () => {
    const { url, points } = await app();
    const gate = points.hold('procedure');
    const call = send(url, '/trpc/write', { method: 'POST', body: '{}', headers: { 'x-signed-in': '1' } });
    await gate.reached;

    await expect(writesSettled(50)).resolves.toBe(false);

    gate.open();
    await call.response;
  });

  it('end on a procedure that throws', async () => {
    const { url } = await app();

    await expect(send(url, '/trpc/failing').response).resolves.toMatchObject({ status: 500 });

    await expect.poll(() => inFlight()).toEqual({ requests: 0, procedures: 0 });
  });

  it('end once a call whose client left settles, not before', async () => {
    const { url, points } = await app();
    const gate = points.hold('procedure');
    const call = send(url, '/trpc/read');
    await gate.reached;

    call.abort();
    await delay(100);
    expect(inFlight()).toEqual({ requests: 1, procedures: 1 });

    gate.open();
    await expect.poll(() => inFlight()).toEqual({ requests: 0, procedures: 0 });
  });

  it('count a request held in createContext, before any procedure runs', async () => {
    const { url, points } = await app();
    const gate = points.hold('context');
    const call = send(url, '/trpc/read');
    await gate.reached;

    expect(inFlight().requests).toBe(1);

    gate.open();
    await call.response;
  });
});

describe('a request leaves the registry', () => {
  it.each([
    { what: 'answered 404', path: '/nowhere', status: 404 },
    { what: 'refused by validation', path: '/validated', method: 'POST', body: '{}', status: 400 },
    { what: 'hijacked', path: '/hijacked', status: 200 },
  ])('when $what', async ({ path, method, body, status }) => {
    const { url } = await app();

    await expect(send(url, path, { method, body }).response).resolves.toMatchObject({ status });

    await expect.poll(() => inFlight().requests).toBe(0);
  });

  it.each([
    { what: 'refuses', header: 'x-refuse' },
    { what: 'throws', header: 'x-throw' },
  ])('when a hook $what after its client left', async ({ header }) => {
    const { url, points } = await app();
    const gate = points.hold('hook');
    const call = send(url, '/route', { headers: { [header]: '1' } });
    await gate.reached;
    call.abort();
    await delay(100);
    expect(inFlight().requests).toBe(1);

    gate.open();

    await expect.poll(() => inFlight().requests).toBe(0);
  });
});

describe('the registry runs first', () => {
  it('counts a request held in the global rate limiter', async () => {
    const points = holdPoints();
    const server = Fastify({ logger: false });
    apps.push(server);
    countRequests(server);
    await server.register(rateLimit, {
      global: true,
      max: 100,
      keyGenerator: async () => {
        await points.pass('hook');
        return 'everyone';
      },
    });
    server.get('/route', async () => 'ok');
    const url = await server.listen({ port: 0, host: '127.0.0.1' });
    const gate = points.hold('hook');
    const call = send(url, '/route');
    await gate.reached;

    expect(inFlight().requests).toBe(1);

    gate.open();
    await expect(call.response).resolves.toMatchObject({ status: 200 });
    await expect.poll(() => inFlight().requests).toBe(0);
  });
});
