/**
 * A Fastify app on `127.0.0.1` whose requests wait where a test holds them — in the tRPC context, in a
 * hook, in a procedure, in a route or in the work a route starts — with the request registry
 * registered first, as `server.ts` does. Real HTTP: `inject` has no connection to keep alive or abort.
 */

import { request, type Agent, type IncomingMessage, type ServerResponse } from 'http';

import { fastifyTRPCPlugin, type FastifyTRPCPluginOptions } from '@trpc/server/adapters/fastify';
import Fastify, { type FastifyInstance } from 'fastify';

import type { PrismaClient } from '@luke/db';

import { runInBackground } from '../../src/lib/backgroundWork';
import { countRequests } from '../../src/lib/inFlightWrites';
import { publicProcedure, router, type Context } from '../../src/lib/trpc';

/** Where a request can be held. */
export type HoldPoint = 'background' | 'context' | 'hook' | 'procedure' | 'route';

/** One-shot gates per point, taken in order by the requests that pass there. */
export function holdPoints() {
  const queues = new Map<HoldPoint, { reached: () => void; opened: Promise<void> }[]>();
  return {
    /** Holds the next pass through `point` until `open()`; `reached` resolves once a request waits there. */
    hold(point: HoldPoint) {
      let reached!: () => void;
      const reachedPromise = new Promise<void>(resolve => (reached = resolve));
      let open!: () => void;
      const opened = new Promise<void>(resolve => (open = resolve));
      queues.set(point, [...(queues.get(point) ?? []), { reached, opened }]);
      return { reached: reachedPromise, open };
    },
    async pass(point: HoldPoint): Promise<void> {
      const gate = queues.get(point)?.shift();
      if (!gate) return;
      gate.reached();
      await gate.opened;
    },
  };
}

/** A session for a signed-in caller: only its presence matters to the counts. */
const SIGNED_IN = { user: { id: 'held-user', role: 'editor' } } as unknown as Context['session']; // no procedure here reads it

/** Fastify's logger option: warnings and above into `logLines`, or none. */
export function logTo(logLines?: string[]) {
  return logLines ? { level: 'warn', stream: { write: (line: string) => void logLines.push(line) } } : false;
}

export async function heldApp({ logLines }: { logLines?: string[] } = {}) {
  const points = holdPoints();
  const streams = new Set<ServerResponse>();
  const app: FastifyInstance = Fastify({ logger: logTo(logLines) });
  countRequests(app);

  app.addHook('preHandler', async (req, reply) => {
    await points.pass('hook');
    if (req.headers['x-refuse']) return reply.code(403).send({ error: 'refused' });
    if (req.headers['x-throw']) throw new Error('hook failed');
  });

  const appRouter = router({
    read: publicProcedure.query(async () => {
      await points.pass('procedure');
      return 'read';
    }),
    write: publicProcedure.mutation(async () => {
      await points.pass('procedure');
      return 'written';
    }),
    failing: publicProcedure.query(() => {
      throw new Error('procedure failed');
    }),
  });
  await app.register(fastifyTRPCPlugin, {
    prefix: '/trpc',
    trpcOptions: {
      router: appRouter,
      createContext: async ({ req, res }): Promise<Context> => {
        await points.pass('context');
        return {
          prisma: {} as PrismaClient, // no procedure here touches the database
          session: req.headers['x-signed-in'] ? SIGNED_IN : null,
          req,
          res,
          traceId: 'held',
          logger: req.log,
        };
      },
    } satisfies FastifyTRPCPluginOptions<typeof appRouter>['trpcOptions'],
  });

  app.get('/route', async () => {
    await points.pass('route');
    return 'ok';
  });
  // A GET that answers at once and leaves work running, as a picture read starts its derivatives.
  app.get('/derive', async () => {
    runInBackground('asset-derivatives', () => points.pass('background'));
    return 'ok';
  });
  app.post('/validated', { schema: { body: { type: 'object', required: ['name'] } } }, async () => 'ok');
  app.get('/hijacked', async (_req, reply) => {
    reply.hijack();
    reply.raw.end('raw');
  });
  // A download already streaming: its headers and first bytes are sent, its end never comes on its own.
  app.get('/stream', async (_req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'application/octet-stream' });
    reply.raw.write('first bytes');
    streams.add(reply.raw);
  });

  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  /** Ends the downloads still streaming, so the app can close after the test. */
  const endStreams = () => {
    for (const stream of streams) stream.end();
    streams.clear();
  };
  return { app, url, points, endStreams };
}

/** A request to `url + path`; `abort()` destroys it as a client that left, its error swallowed. */
export function send(
  url: string,
  path: string,
  { method = 'GET', headers = {}, body, agent }: { method?: string; headers?: Record<string, string>; body?: string; agent?: Agent } = {}
) {
  const req = request(`${url}${path}`, {
    method,
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    agent,
  });
  const res = new Promise<IncomingMessage>((resolve, reject) => {
    req.on('response', resolve);
    req.on('error', reject);
  });
  const response = res.then(
    message =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        let text = '';
        message.setEncoding('utf8');
        message.on('data', (chunk: string) => (text += chunk));
        message.on('end', () => resolve({ status: message.statusCode ?? 0, body: text }));
        message.on('error', reject);
      })
  );
  req.end(body);
  return {
    res,
    response,
    abort: () => {
      res.catch(() => undefined);
      response.catch(() => undefined);
      req.destroy();
    },
  };
}
