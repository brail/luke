/**
 * The calendar event dialog saves once (#256): `createMilestone` and `updateMilestone` write the event,
 * its functions and its personal shares (`grantUserIds`, `revokeUserIds`) in one transaction, with the
 * event's own audit row in it beside the access-history rows (#222). A refused step leaves nothing; what
 * runs after the commit (notices, SSE) cannot turn a saved change into a failure. The share picker
 * (`listGrantCandidates`) follows the dialog's draft functions and takes the dialog's permission.
 */

import { randomUUID } from 'crypto';

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { PrismaClient } from '@luke/db';

import * as auditLog from '../src/lib/auditLog';
import * as notifications from '../src/lib/notifications';
import { sseStore } from '../src/lib/sseStore';
import { appRouter } from '../src/routers/index';

import {
  createCalendarFixture,
  createCallerWithSession,
  createTestContext,
  createTestUser,
  expectedOf,
  expectToThrow,
  grantBrandAccess,
  setupTestDb,
  shareEvent,
  type CalendarFixture,
} from './helpers';

import type { UserSession } from '../src/lib/auth';

let prisma: PrismaClient;
let admin: UserSession;
let editor: UserSession;
let cal: CalendarFixture;
/** The function the editor is in, on the calendar's brand. */
let fnEditor: string;
/** A function the editor is not in, on the calendar's brand. */
let fnOther: string;

const asAdmin = () => createCallerWithSession(admin);
const asEditor = () => createCallerWithSession(editor);
const START = '2099-07-01T09:00:00.000Z';

beforeAll(async () => {
  prisma = await setupTestDb();
  admin = (await createTestUser('admin')).session;
  const editorUser = await createTestUser('editor');
  editor = editorUser.session;
  cal = await createCalendarFixture(prisma, { prefix: 'K3S' });
  fnEditor = (await grantBrandAccess(prisma, { brandIds: [cal.brandId], userIds: [editorUser.user.id], label: 'K3 editor' })).functionId;
  const other = await createTestUser('viewer');
  fnOther = (await grantBrandAccess(prisma, { brandIds: [cal.brandId], userIds: [other.user.id], label: 'K3 other' })).functionId;
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** `count` viewers with access to the calendar's brand through a function no event here names. */
async function people(count: number) {
  const users = await Promise.all(Array.from({ length: count }, () => createTestUser('viewer')));
  const ids = users.map(u => u.user.id as string);
  await grantBrandAccess(prisma, { brandIds: [cal.brandId], userIds: ids, label: 'K3 people' });
  return ids;
}

/** An event visible to `functionIds` (none: a legacy event), shared with `sharedWith`. */
async function event(functionIds: string[], sharedWith: string[] = []) {
  const created = await prisma.calendarEvent.create({
    data: { calendarId: cal.calendarId, planningGroupId: cal.planningGroupId, title: `K3 ${randomUUID().slice(0, 8)}`, startAt: new Date(START) },
  });
  if (functionIds.length) await prisma.calendarEventVisibility.createMany({ data: functionIds.map(functionId => ({ eventId: created.id, functionId })) });
  if (sharedWith.length) {
    await prisma.calendarEventUserVisibility.createMany({ data: sharedWith.map(userId => ({ eventId: created.id, userId, grantedBy: admin.user.id })) });
  }
  return created;
}

async function stateOf(eventId: string) {
  const [row, functions, shares] = await Promise.all([
    prisma.calendarEvent.findUniqueOrThrow({ where: { id: eventId }, select: { title: true } }),
    prisma.calendarEventVisibility.findMany({ where: { eventId }, select: { functionId: true } }),
    prisma.calendarEventUserVisibility.findMany({ where: { eventId }, select: { userId: true } }),
  ]);
  return { title: row.title, functions: functions.map(f => f.functionId).sort(), shares: shares.map(s => s.userId).sort() };
}

const auditRows = (action: string, targetId: string) => prisma.auditLog.findMany({ where: { action, targetId }, orderBy: { createdAt: 'asc' } });
const sharesAudited = (eventId: string) => prisma.auditLog.count({
  where: { action: { in: ['CALENDAR_EVENT_USER_VISIBILITY_GRANTED', 'CALENDAR_EVENT_USER_VISIBILITY_REVOKED'] }, targetId: { startsWith: `${eventId}:` } },
});
const notified = (userId: string, title: string) => prisma.notification.count({ where: { userId, title } });

function failAuditFor(action: string) {
  const real = auditLog.logAudit;
  vi.spyOn(auditLog, 'logAudit').mockImplementation(async (ctx, params, options) => {
    if (params.action === action) throw new Error('audit store unavailable');
    return real(ctx, params, options);
  });
}

describe('one save for the event, its functions and its shares', () => {
  it('a create shares the event at once: shares, their rows and the event row with its count, then the notices', async () => {
    const [p1, p2] = await people(2);
    const title = `K3 create ${randomUUID().slice(0, 8)}`;

    const created = await asAdmin().seasonCalendar.createMilestone({
      planningGroupId: cal.planningGroupId, title, startAt: START, visibilityFunctionIds: [fnEditor], grantUserIds: [p1, p2],
    });

    expect(await stateOf(created.id)).toEqual({ title, functions: [fnEditor], shares: [p1, p2].sort() });
    expect(await sharesAudited(created.id)).toBe(2);
    expect((await auditRows('CALENDAR_EVENT_CREATE', created.id)).map(r => r.metadata)).toEqual([expect.objectContaining({ grantedCount: 2 })]);
    expect(await notified(p1, 'Accesso evento concesso')).toBe(1);
    expect(await notified(p2, 'Accesso evento concesso')).toBe(1);
  });

  it('an update changes functions, grants and revokes in one call, with one event row', async () => {
    const [kept, joining, leaving] = await people(3);
    const e = await event([fnEditor], [kept, leaving]);

    await asAdmin().seasonCalendar.updateMilestone({
      id: e.id, data: { visibilityFunctionIds: [fnEditor, fnOther] }, expected: await expectedOf(prisma, e.id),
      grantUserIds: [joining], revokeUserIds: [leaving],
    });

    expect(await stateOf(e.id)).toMatchObject({ functions: [fnEditor, fnOther].sort(), shares: [kept, joining].sort() });
    expect(await auditRows('CALENDAR_EVENT_VISIBILITY_CHANGED', e.id)).toHaveLength(1);
    expect(await auditRows('CALENDAR_EVENT_USER_VISIBILITY_GRANTED', `${e.id}:${joining}`)).toHaveLength(1);
    expect(await auditRows('CALENDAR_EVENT_USER_VISIBILITY_REVOKED', `${e.id}:${leaving}`)).toHaveLength(1);
    expect((await auditRows('CALENDAR_EVENT_UPDATE', e.id)).map(r => r.metadata)).toEqual([
      expect.objectContaining({ grantedCount: 1, revokedCount: 1 }),
    ]);
  });

  it('refuses a person both granted and revoked', async () => {
    const [p] = await people(1);
    const e = await event([fnEditor]);
    await expectToThrow(shareEvent(asAdmin(), prisma, e.id, { grant: [p], revoke: [p] }), { code: 'BAD_REQUEST' });
  });
});

describe('a refused step leaves nothing behind', () => {
  it.each([
    ['a grantee without access to the brand', 'BAD_REQUEST', async () => {
      const outsider = (await createTestUser('viewer')).user.id as string;
      const e = await event([fnEditor]);
      return { e, call: () => asAdmin().seasonCalendar.updateMilestone({
        id: e.id, data: { title: 'Changed', visibilityFunctionIds: [fnEditor, fnOther] }, expected: { startAt: START, endAt: null, allDay: false },
        grantUserIds: [outsider],
      }) };
    }],
    ['the last person of an event with no function', 'PRECONDITION_FAILED', async () => {
      const [only] = await people(1);
      const e = await event([], [only]);
      return { e, call: () => asAdmin().seasonCalendar.updateMilestone({
        id: e.id, data: { title: 'Changed' }, expected: { startAt: START, endAt: null, allDay: false }, revokeUserIds: [only],
      }) };
    }],
    ['a save that would hide the event from its saver, unconfirmed', 'PRECONDITION_REQUIRED', async () => {
      const [p] = await people(1);
      const e = await event([fnEditor]);
      return { e, call: () => asEditor().seasonCalendar.updateMilestone({
        id: e.id, data: { title: 'Changed', visibilityFunctionIds: [fnOther] }, expected: { startAt: START, endAt: null, allDay: false },
        grantUserIds: [p],
      }) };
    }],
  ] as const)('%s: event, functions and shares stay as they were, with no audit row', async (_name, code, setup) => {
    const { e, call } = await setup();
    const before = await stateOf(e.id);

    await expectToThrow(call(), { code });

    expect(await stateOf(e.id)).toEqual(before);
    expect(await sharesAudited(e.id)).toBe(0);
    expect(await auditRows('CALENDAR_EVENT_UPDATE', e.id)).toHaveLength(0);
  });

  it('an event row that cannot be written rolls back event, functions and shares, and tells no one', async () => {
    const [p] = await people(1);
    const e = await event([fnEditor]);
    const before = await stateOf(e.id);
    failAuditFor('CALENDAR_EVENT_UPDATE');
    const push = vi.spyOn(sseStore, 'pushToAll');

    await expect(asAdmin().seasonCalendar.updateMilestone({
      id: e.id, data: { title: 'Changed', visibilityFunctionIds: [fnEditor, fnOther] }, expected: await expectedOf(prisma, e.id),
      grantUserIds: [p],
    })).rejects.toThrow();

    expect(await stateOf(e.id)).toEqual(before);
    expect(await sharesAudited(e.id)).toBe(0);
    expect(push).not.toHaveBeenCalled();
    expect(await notified(p, 'Accesso evento concesso')).toBe(0);
  });
});

describe('the share rules judge the final state, and only what the save asks', () => {
  it('asks the saver once, on the final state: revoking their own share while adding their function is no hiding', async () => {
    const e = await event([fnOther], [editor.user.id]);

    await asEditor().seasonCalendar.updateMilestone({
      id: e.id, data: { visibilityFunctionIds: [fnOther, fnEditor] }, expected: await expectedOf(prisma, e.id), revokeUserIds: [editor.user.id],
    });

    expect(await stateOf(e.id)).toMatchObject({ functions: [fnOther, fnEditor].sort(), shares: [] });
  });

  it('a save with no share change on a legacy event with no function runs no share rule', async () => {
    const [only] = await people(1);
    const e = await event([], [only]);

    await asAdmin().seasonCalendar.updateMilestone({ id: e.id, data: { title: 'Renamed' }, expected: await expectedOf(prisma, e.id), grantUserIds: [], revokeUserIds: [] });

    expect(await stateOf(e.id)).toMatchObject({ title: 'Renamed', shares: [only] });
  });

  it('replaces the only person of an event with no function in one save', async () => {
    const [before, after] = await people(2);
    const e = await event([], [before]);

    await shareEvent(asAdmin(), prisma, e.id, { grant: [after], revoke: [before] });

    expect((await stateOf(e.id)).shares).toEqual([after]);
  });

  it('removes the last person of an event with no function when the same save gives it a function', async () => {
    const [only] = await people(1);
    const e = await event([], [only]);

    await asAdmin().seasonCalendar.updateMilestone({
      id: e.id, data: { visibilityFunctionIds: [fnEditor] }, expected: await expectedOf(prisma, e.id), revokeUserIds: [only],
    });

    expect(await stateOf(e.id)).toMatchObject({ functions: [fnEditor], shares: [] });
  });

  it('keeps a share another dialog added meanwhile: a save sends what it changed, not a list', async () => {
    const [mine, theirs] = await people(2);
    const e = await event([fnEditor], [mine]);
    await shareEvent(asAdmin(), prisma, e.id, { grant: [theirs] });

    await shareEvent(asAdmin(), prisma, e.id, { revoke: [mine] });

    expect((await stateOf(e.id)).shares).toEqual([theirs]);
  });

  it('two concurrent updates write event rows whose before and after chain', async () => {
    const e = await event([fnEditor]);
    const expected = await expectedOf(prisma, e.id);

    await Promise.all(['First', 'Second'].map(title => asAdmin().seasonCalendar.updateMilestone({ id: e.id, data: { title }, expected })));

    // Order-free: `createdAt` is each transaction's start, not its commit. One row starts from the title
    // both read, the other from the title the first one wrote.
    const rows = (await auditRows('CALENDAR_EVENT_UPDATE', e.id)).map(r => r.metadata as { title: string; oldTitle?: string });
    expect(rows).toHaveLength(2);
    const first = rows.find(r => r.oldTitle === e.title);
    const second = rows.find(r => r !== first);
    expect(second?.oldTitle).toBe(first?.title);
  });
});

describe('what runs after the commit cannot fail a saved change', () => {
  it('a notice that fails after a create with shares: the create answers, once; the same key replays it', async () => {
    const [p] = await people(1);
    vi.spyOn(notifications, 'bulkNotify').mockRejectedValue(new Error('notification store unavailable'));
    const key = randomUUID();
    const base = createTestContext(admin);
    const keyed = appRouter.createCaller({ ...base, req: { ...base.req, headers: { ...base.req.headers, 'idempotency-key': key } } });
    const input = { planningGroupId: cal.planningGroupId, title: `K3 notice ${key.slice(0, 8)}`, startAt: START, visibilityFunctionIds: [fnEditor], grantUserIds: [p] };

    const first = await keyed.seasonCalendar.createMilestone(input);
    const again = await keyed.seasonCalendar.createMilestone(input);

    expect(again.id).toBe(first.id);
    expect(await prisma.calendarEvent.count({ where: { title: input.title } })).toBe(1);
    expect(await sharesAudited(first.id)).toBe(1);
  });
});

describe('listGrantCandidates — the picker of the dialog being saved', () => {
  it('follows the draft functions: who a draft function reaches is not offered, the others are', async () => {
    const [p] = await people(1);
    const draft = (functionIds: string[]) => asAdmin().seasonCalendar.listGrantCandidates({ planningGroupId: cal.planningGroupId, visibilityFunctionIds: functionIds });

    const withOther = (await draft([fnOther])).map(c => c.id);
    const withEditor = (await draft([fnEditor])).map(c => c.id);

    expect(withOther).toContain(editor.user.id);
    expect(withEditor).not.toContain(editor.user.id);
    expect(withEditor).toContain(p);
  });

  it('keeps who is already shared with, and marks them', async () => {
    const [p] = await people(1);
    const e = await event([fnEditor], [p]);

    const candidates = await asAdmin().seasonCalendar.listGrantCandidates({ planningGroupId: cal.planningGroupId, visibilityFunctionIds: [fnEditor], eventId: e.id });

    expect(candidates.find(c => c.id === p)).toMatchObject({ alreadyGranted: true });
  });

  it('is refused to a reader: it takes the permission of the save it serves', async () => {
    const viewer = await createTestUser('viewer');
    await grantBrandAccess(prisma, { brandIds: [cal.brandId], userIds: [viewer.user.id], label: 'K3 reader' });

    await expectToThrow(
      createCallerWithSession(viewer.session).seasonCalendar.listGrantCandidates({ planningGroupId: cal.planningGroupId, visibilityFunctionIds: [fnEditor] }),
      { code: 'FORBIDDEN' },
    );
  });

  it("refuses another brand's group, an event of another group, and an inactive draft function", async () => {
    const otherCal = await createCalendarFixture(prisma, { prefix: 'K3O' });
    const otherGroupEvent = await prisma.calendarEvent.create({
      data: { calendarId: otherCal.calendarId, planningGroupId: otherCal.planningGroupId, title: 'Other group', startAt: new Date(START) },
    });
    const inactive = await prisma.companyFunction.create({ data: { slug: `k3_off_${randomUUID().slice(0, 6)}`, name: 'K3 off', order: 99, isActive: false } });

    await expectToThrow(
      asEditor().seasonCalendar.listGrantCandidates({ planningGroupId: otherCal.planningGroupId, visibilityFunctionIds: [fnEditor] }),
      { code: 'FORBIDDEN' },
    );
    await expectToThrow(
      asAdmin().seasonCalendar.listGrantCandidates({ planningGroupId: cal.planningGroupId, visibilityFunctionIds: [fnEditor], eventId: otherGroupEvent.id }),
      { code: 'BAD_REQUEST' },
    );
    await expectToThrow(
      asAdmin().seasonCalendar.listGrantCandidates({ planningGroupId: cal.planningGroupId, visibilityFunctionIds: [inactive.id] }),
      { code: 'BAD_REQUEST' },
    );
  });

  it('answers NOT_FOUND for an event the caller cannot list', async () => {
    const hidden = await event([fnOther]);

    await expectToThrow(
      asEditor().seasonCalendar.listGrantCandidates({ planningGroupId: cal.planningGroupId, visibilityFunctionIds: [fnOther], eventId: hidden.id }),
      { code: 'NOT_FOUND' },
    );
  });
});
