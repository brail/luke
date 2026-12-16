/**
 * The calendar-notice buffer's two flushes (#347): each entry is taken out of the buffer when its own
 * send starts, so an entry is in the buffer or owned by exactly one sender. The shutdown flush, given
 * a deadline, sends what it can and reports what it could not confirm sent — still buffered, in
 * flight, failed — each by its calendar; a failed send is logged with its calendar.
 */

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import {
  dropCalendarNotificationBuffer,
  flushAllCalendarNotifications,
  flushDueCalendarNotifications,
} from '../src/lib/notifications';
import { settledWithin } from '../src/lib/settledWithin';

import { noticePrisma, notify, notifyDue } from './helpers/noticePrisma';

const running: Promise<unknown>[] = [];

function setup() {
  // `onTestFinished` callbacks run last-registered first: the fake's holds open, then its sends settle.
  onTestFinished(async () => void (await Promise.allSettled(running.splice(0))));
  return { ...noticePrisma(), log: { error: vi.fn() } };
}

afterEach(() => {
  dropCalendarNotificationBuffer();
  vi.restoreAllMocks();
});

describe('calendar notice flushes', () => {
  it('the shutdown flush sends what a held periodic send still has queued, reports the held one in flight, and sends nothing twice', async () => {
    const { prisma, sent, hold, log } = setup();
    for (const calendar of ['cal-A', 'cal-B', 'cal-C']) await notifyDue(prisma, calendar);
    const held = hold('cal-A');
    const periodic = flushDueCalendarNotifications(prisma, log);
    running.push(periodic);
    await held.reached;

    const report = await flushAllCalendarNotifications(prisma, log, Date.now() + 200);

    expect([...sent].sort()).toEqual(['cal-B', 'cal-C']);
    expect(report).toEqual({ buffered: [], inFlight: ['cal-A'], failed: [] });

    held.open();
    await periodic;
    expect([...sent].sort()).toEqual(['cal-A', 'cal-B', 'cal-C']);
  });

  it('ends at its deadline with its own send held, reporting it in flight and accounting for the rest', async () => {
    const { prisma, sent, hold, log } = setup();
    await notify(prisma, 'cal-A');
    await notify(prisma, 'cal-B');
    hold('cal-A');

    const flushing = flushAllCalendarNotifications(prisma, log, Date.now() + 200);

    expect(await settledWithin(flushing, 1_000)).toBe(true);
    const report = await flushing;
    expect(report.inFlight).toContain('cal-A');
    expect([...report.buffered, ...report.inFlight, ...sent]).toContain('cal-B');
    expect(report.failed).toEqual([]);
  });

  it('logs a refused send with its calendar, and reports only the shutdown flush’s own failures', async () => {
    const { prisma, refuse, log } = setup();
    refuse('cal-X');
    refuse('cal-Y');
    await notifyDue(prisma, 'cal-X');
    await flushDueCalendarNotifications(prisma, log);
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ calendarId: 'cal-X' }), expect.any(String));

    await notify(prisma, 'cal-Y');
    const report = await flushAllCalendarNotifications(prisma, log, Date.now() + 1_000);

    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ calendarId: 'cal-Y' }), expect.any(String));
    expect(report).toEqual({ buffered: [], inFlight: [], failed: ['cal-Y'] });
  });

  it('a change arriving while its entry is being sent opens an entry of its own', async () => {
    const { prisma, sent, hold, log } = setup();
    await notifyDue(prisma, 'cal-A');
    const held = hold('cal-A');
    const periodic = flushDueCalendarNotifications(prisma, log);
    running.push(periodic);
    await held.reached;

    await notify(prisma, 'cal-A');
    held.open();
    await periodic;
    expect(sent).toEqual(['cal-A']);

    await flushAllCalendarNotifications(prisma, log);
    expect(sent).toEqual(['cal-A', 'cal-A']);
  });
});
