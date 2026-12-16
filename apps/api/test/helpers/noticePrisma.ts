/**
 * A Prisma stand-in for the calendar-notice path (`notifyCalendarChange` and the buffer's flushes),
 * no database: nobody muted anything, every actor and calendar exists, and each insert is recorded by
 * the calendar its link names — or held, or refused, when a test says so.
 */

import { onTestFinished, vi } from 'vitest';

import type { PrismaClient } from '@luke/db';

import { CALENDAR_BUFFER_WINDOW_MS, notifyCalendarChange } from '../../src/lib/notifications';

/** The calendar a notice row links to (`calendarLink({ calendarId })`). */
function calendarOf(link: string | null | undefined): string {
  return new URLSearchParams(link?.split('?')[1]).get('calendar') ?? 'none';
}

/** The fake, inside a test: its holds are opened when the test finishes, so no send outlives it. */
export function noticePrisma() {
  /** The calendars whose notices were inserted, in order. */
  const sent: string[] = [];
  const holds = new Map<string, { reached: () => void; opened: Promise<void> }>();
  const refused = new Set<string>();
  const opens: (() => void)[] = [];
  onTestFinished(() => opens.splice(0).forEach(open => open()));

  const fake = {
    user: {
      findUnique: async () => ({ id: 'actor', username: 'actor', firstName: 'Ada', lastName: 'Actor' }),
    },
    seasonCalendar: {
      findUnique: async ({ where }: { where: { id: string } }) => ({ brand: { name: where.id }, season: { name: 'S' } }),
    },
    notificationPreference: { findMany: async () => [] },
    notification: {
      createMany: async ({ data }: { data: { link: string | null }[] }) => {
        const calendar = calendarOf(data[0]?.link);
        const hold = holds.get(calendar);
        if (hold) {
          holds.delete(calendar);
          hold.reached();
          await hold.opened;
        }
        if (refused.has(calendar)) throw new Error(`insert refused for ${calendar}`);
        sent.push(calendar);
        return { count: data.length };
      },
    },
  };

  return {
    prisma: fake as unknown as PrismaClient, // only the delegates the notice path calls
    sent,
    /** Holds the next insert for `calendar` until `open()`; `reached` resolves once it waits. */
    hold(calendar: string) {
      let reached!: () => void;
      const reachedPromise = new Promise<void>(resolve => (reached = resolve));
      let open!: () => void;
      const opened = new Promise<void>(resolve => (open = resolve));
      holds.set(calendar, { reached, opened });
      opens.push(open);
      return { reached: reachedPromise, open };
    },
    /** Every insert for `calendar` rejects from now on. */
    refuse(calendar: string) {
      refused.add(calendar);
    },
  };
}

/** One change on `calendarId`, heard by one reader, buffered now. */
export function notify(prisma: PrismaClient, calendarId: string): Promise<void> {
  return notifyCalendarChange(prisma, {
    preloadedUserIds: ['reader'],
    actorId: 'actor',
    titleSuffix: 'ha modificato un evento',
    message: 'Evento modificato',
    calendarId,
  });
}

/** As `notify`, with the entry opened a window ago: the periodic flush takes it. */
export async function notifyDue(prisma: PrismaClient, calendarId: string): Promise<void> {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now - CALENDAR_BUFFER_WINDOW_MS);
  try {
    await notify(prisma, calendarId);
  } finally {
    clock.mockRestore();
  }
}
