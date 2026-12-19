/**
 * An in-memory Google Calendar for tests, plugged in below googleapis through
 * `setGoogleFetchImplementation`: the real client, its auth library and their token requests run
 * unchanged, only the network is replaced.
 *
 * It answers as Google did in the K1a0 probes: re-inserting a deleted event's id is 409
 * `duplicate`, an update revives a deleted event, a deleted event answers 410, a purged one 404 on
 * update but still 409 on insert, a stale `If-Match` is 412 `conditionNotMet`. A calendar the
 * identity creates lists with `dataOwner` = identity.
 *
 * Hooks act on the next matching requests: `fail` answers an error without effect, `lose` applies
 * the effect and then fails as the network would (the answer is lost), `timeout` fails as an
 * aborted request without effect. Any host but Google's is refused.
 */

import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

type Json = Record<string, unknown>;

interface FakeEvent {
  id: string;
  etag: string;
  body: Json;
}

export interface FakeCalendar {
  id: string;
  summary: string;
  description?: string;
  dataOwner?: string;
  /** In the identity's calendar list, and with which role. */
  listedAs?: 'owner' | 'writer' | 'reader';
  /** Exists, but the identity has no access: every request about it answers 404, as Google does. */
  inaccessible?: boolean;
  acl: Map<string, Json>;
  events: Map<string, FakeEvent>;
  /** Event ids Google no longer keeps a record of, but still refuses to reuse. */
  purged: Set<string>;
}

export interface FakeRequest {
  method: string;
  host: string;
  path: string;
  hasSignal: boolean;
}

type HookAction = 'fail' | 'lose' | 'timeout';

/** As undici fails a fetch whose connection closed before the answer came back. */
export function lostAnswer(): TypeError {
  return new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
}

interface Hook {
  method: string;
  path: RegExp;
  action: HookAction;
  status: number;
  reason: string;
  times: number;
}

const API_HOST = 'www.googleapis.com';
const TOKEN_HOST = 'oauth2.googleapis.com';

class HttpError extends Error {
  constructor(readonly status: number, readonly reason: string) {
    super(reason);
  }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const errorResponse = (status: number, reason: string) =>
  json(status, { error: { code: status, message: reason, errors: [{ domain: 'global', reason, message: reason }] } });

function page<T>(items: T[], query: URLSearchParams): { items: T[]; nextPageToken?: string } {
  const size = Number(query.get('maxResults') ?? 250);
  const start = Number(query.get('pageToken') ?? 0);
  const end = start + size;
  return end < items.length ? { items: items.slice(start, end), nextPageToken: String(end) } : { items: items.slice(start) };
}

export function createFakeGoogle({ identity = 'luke-sa@luke-test.iam.gserviceaccount.com', latencyMs = 0 } = {}) {
  const calendars = new Map<string, FakeCalendar>();
  const requests: FakeRequest[] = [];
  const hooks: Hook[] = [];
  let etagCounter = 0;
  let inFlight = 0;
  let maxInFlight = 0;

  const nextEtag = () => `"${++etagCounter}"`;

  function calendarOrThrow(id: string): FakeCalendar {
    const cal = calendars.get(id);
    if (!cal || cal.inaccessible) throw new HttpError(404, 'notFound');
    return cal;
  }

  const calendarResource = (c: FakeCalendar) => ({
    kind: 'calendar#calendar',
    id: c.id,
    summary: c.summary,
    description: c.description,
    dataOwner: c.dataOwner,
  });

  const listEntry = (c: FakeCalendar) => ({ ...calendarResource(c), kind: 'calendar#calendarListEntry', accessRole: c.listedAs });

  const eventResource = (e: FakeEvent) => ({ ...e.body, id: e.id, etag: e.etag });

  function addCalendar(c: Partial<FakeCalendar> & { id?: string; summary?: string }): FakeCalendar {
    const cal: FakeCalendar = {
      id: c.id ?? `${randomBytes(16).toString('hex')}@group.calendar.google.com`,
      summary: c.summary ?? '',
      description: c.description,
      dataOwner: 'dataOwner' in c ? c.dataOwner : identity,
      listedAs: 'listedAs' in c ? c.listedAs : 'owner',
      inaccessible: c.inaccessible,
      acl: c.acl ?? new Map([[`user:${identity}`, { id: `user:${identity}`, role: 'owner', scope: { type: 'user', value: identity } }]]),
      events: c.events ?? new Map(),
      purged: c.purged ?? new Set(),
    };
    calendars.set(cal.id, cal);
    return cal;
  }

  function route(method: string, path: string, query: URLSearchParams, headers: Headers, body: Json): Response {
    const parts = path.replace(/^\/calendar\/v3\//, '').split('/').map(decodeURIComponent);

    if (parts[0] === 'users' && parts[1] === 'me' && parts[2] === 'calendarList') {
      const minRole = query.get('minAccessRole');
      const rank: Record<string, number> = { reader: 1, writer: 2, owner: 3 };
      const listed = [...calendars.values()].filter(c => c.listedAs && !c.inaccessible && (!minRole || rank[c.listedAs] >= (rank[minRole] ?? 0)));
      if (parts.length === 3 && method === 'GET') return json(200, page(listed.map(listEntry), query));
      const entry = listed.find(c => c.id === parts[3]);
      if (!entry) throw new HttpError(404, 'notFound');
      return json(200, listEntry(entry));
    }

    if (parts[0] !== 'calendars') throw new HttpError(404, 'notFound');
    if (parts.length === 1 && method === 'POST') {
      const description = typeof body.description === 'string' ? body.description : undefined;
      return json(200, calendarResource(addCalendar({ summary: String(body.summary ?? ''), description })));
    }
    if (parts[1] === 'primary' && parts.length === 2) return json(200, { kind: 'calendar#calendar', id: identity });

    const cal = calendarOrThrow(parts[1]);
    if (parts.length === 2) {
      if (method === 'GET') return json(200, calendarResource(cal));
      if (method === 'DELETE') {
        calendars.delete(cal.id);
        return new Response(null, { status: 204 });
      }
      if (method === 'PATCH') {
        Object.assign(cal, body);
        return json(200, calendarResource(cal));
      }
    }

    if (parts[2] === 'acl') {
      const ruleId = parts[3];
      if (!ruleId && method === 'GET') return json(200, page([...cal.acl.values()], query));
      if (!ruleId && method === 'POST') {
        // The fake trusts its client: googleapis always sends an ACL rule's scope in this shape.
        const scope = body.scope as { type: string; value?: string };
        const id = scope.value ? `${scope.type}:${scope.value}` : scope.type;
        cal.acl.set(id, { ...body, id });
        return json(200, cal.acl.get(id));
      }
      const rule = cal.acl.get(ruleId);
      if (!rule) throw new HttpError(404, 'notFound');
      if (method === 'GET') return json(200, rule);
      if (method === 'PUT' || method === 'PATCH') {
        cal.acl.set(ruleId, { ...rule, ...body, id: ruleId });
        return json(200, cal.acl.get(ruleId));
      }
      if (method === 'DELETE') {
        cal.acl.delete(ruleId);
        return new Response(null, { status: 204 });
      }
    }

    if (parts[2] === 'events') {
      const eventId = parts[3];
      if (!eventId && method === 'GET') {
        const showDeleted = query.get('showDeleted') === 'true';
        const items = [...cal.events.values()].filter(e => showDeleted || e.body.status !== 'cancelled').map(eventResource);
        return json(200, page(items, query));
      }
      if (!eventId && method === 'POST') {
        const id = typeof body.id === 'string' ? body.id : randomBytes(16).toString('hex');
        if (cal.events.has(id) || cal.purged.has(id)) throw new HttpError(409, 'duplicate');
        const event = { id, etag: nextEtag(), body: { status: 'confirmed', ...body, id } };
        cal.events.set(id, event);
        return json(200, eventResource(event));
      }
      const event = cal.events.get(eventId);
      if (!event) throw new HttpError(404, 'notFound');
      const ifMatch = headers.get('if-match');
      if (ifMatch && ifMatch !== event.etag) throw new HttpError(412, 'conditionNotMet');
      if (method === 'GET') return json(200, eventResource(event));
      if (method === 'PUT' || method === 'PATCH') {
        event.body = method === 'PUT' ? { status: 'confirmed', ...body, id: eventId } : { ...event.body, ...body, id: eventId };
        event.etag = nextEtag();
        return json(200, eventResource(event));
      }
      if (method === 'DELETE') {
        if (event.body.status === 'cancelled') throw new HttpError(410, 'deleted');
        event.body = { ...event.body, status: 'cancelled' };
        event.etag = nextEtag();
        return new Response(null, { status: 204 });
      }
    }
    throw new HttpError(404, 'notFound');
  }

  function takeHook(method: string, path: string): Hook | undefined {
    const hook = hooks.find(h => h.times > 0 && (h.method === '*' || h.method === method) && h.path.test(path));
    if (hook) hook.times--;
    return hook;
  }

  const fetchImplementation: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    requests.push({ method, host: url.host, path: url.pathname, hasSignal: init?.signal instanceof AbortSignal });
    if (url.host !== API_HOST && url.host !== TOKEN_HOST) {
      throw new Error(`fakeGoogle: request to an unexpected host ${url.host}`);
    }
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (latencyMs > 0) await delay(latencyMs);
      const hook = takeHook(method, url.pathname);
      if (hook?.action === 'timeout') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      if (hook?.action === 'fail') return errorResponse(hook.status, hook.reason);

      let response: Response;
      if (url.host === TOKEN_HOST) {
        response = json(200, {
          access_token: `token-${randomBytes(4).toString('hex')}`,
          refresh_token: 'refresh-token',
          expires_in: 3600,
          token_type: 'Bearer',
        });
      } else if (url.pathname === '/oauth2/v2/userinfo') {
        response = json(200, { email: identity });
      } else {
        const text = typeof init?.body === 'string' ? init.body : '';
        // googleapis sends every request body it makes here as a JSON object.
        const body = text ? (JSON.parse(text) as Json) : {};
        try {
          response = route(method, url.pathname, url.searchParams, new Headers(init?.headers), body);
        } catch (err) {
          if (!(err instanceof HttpError)) throw err;
          response = errorResponse(err.status, err.reason);
        }
      }
      if (hook?.action === 'lose') throw lostAnswer();
      return response;
    } finally {
      inFlight--;
    }
  };

  function on(action: HookAction, method: string, path: RegExp, { status = 503, reason = 'backendError', times = 1 } = {}) {
    hooks.push({ method, path, action, status, reason, times });
  }

  return {
    identity,
    fetch: fetchImplementation,
    calendars,
    requests,
    addCalendar,
    /** Answers the next `times` matching requests with an error, without effect. */
    fail: (method: string, path: RegExp, options?: { status?: number; reason?: string; times?: number }) => on('fail', method, path, options),
    /** Applies the next `times` matching requests, then loses their answers. */
    loseAnswer: (method: string, path: RegExp, times = 1) => on('lose', method, path, { times }),
    /** Fails the next `times` matching requests as a timed-out request, without effect. */
    timeOut: (method: string, path: RegExp, times = 1) => on('timeout', method, path, { times }),
    /** Google forgets a deleted event: its id stays refused for an insert, an update answers 404. */
    purgeEvent(calendarId: string, eventId: string) {
      const cal = calendarOrThrow(calendarId);
      cal.events.delete(eventId);
      cal.purged.add(eventId);
    },
    tokenRequests: () => requests.filter(r => r.host === TOKEN_HOST).length,
    apiRequests: (method?: string, path?: RegExp) =>
      requests.filter(r => r.host === API_HOST && (!method || r.method === method) && (!path || path.test(r.path))),
    maxInFlight: () => maxInFlight,
  };
}

export type FakeGoogle = ReturnType<typeof createFakeGoogle>;

let serviceAccountKey: string | undefined;

/** A throwaway RSA key in PKCS#8 PEM, for a service-account configuration the fake accepts; one per run. */
export function testServiceAccountKey(): string {
  serviceAccountKey ??= generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
  return serviceAccountKey;
}
