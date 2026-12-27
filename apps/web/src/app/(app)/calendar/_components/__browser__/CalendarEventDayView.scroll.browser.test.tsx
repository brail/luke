import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { CalendarDateSchema } from '@luke/core';

import { CalendarEventDayView } from '../CalendarEventDayView';

/**
 * Today's grid opens scrolled to the current hour, and does so again when the user comes back to
 * today; the minute tick that moves the line of the hour leaves the scroll to the user.
 */

const TODAY = CalendarDateSchema.parse('2026-04-13');
const TOMORROW = CalendarDateSchema.parse('2026-04-14');

/** Every `scrollTop` the view sets: the test page has no styles, so nothing overflows to read back. */
const scrolls: number[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: new Date('2026-04-13T12:30:00Z') });
  vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(value => {
    scrolls.push(value);
  });
});

afterEach(() => {
  scrolls.splice(0);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const noop = () => {};
const view = (viewDate: typeof TODAY) => (
  <CalendarEventDayView milestones={[]} viewDate={viewDate} zone="UTC" onViewDateChange={noop}
    onEventClick={noop} onEventUpdate={noop} brandColorMap={{}} />
);

/** The grid starts at 07:00, 56 px an hour, and leaves 80 px above the current hour. */
const scrollAt = (hour: number) => (hour - 7) * 56 - 80;

test('today opens at the current hour, and the minute tick moves the line without scrolling', async () => {
  const screen = await render(view(TODAY));
  expect(scrolls).toEqual([scrollAt(12.5)]);

  await vi.advanceTimersByTimeAsync(180_000);
  await expect.element(screen.getByText('12:33')).toBeInTheDocument();
  expect(scrolls).toEqual([scrollAt(12.5)]);
});

test('coming back to today finds the scroll and the line at the hour it is by then', async () => {
  const screen = await render(view(TODAY));
  await screen.rerender(view(TOMORROW));
  await vi.advanceTimersByTimeAsync(3 * 3_600_000);

  await screen.rerender(view(TODAY));

  expect(scrolls).toEqual([scrollAt(12.5), scrollAt(15.5)]);
  // The grid labels whole hours only: this is the line's own label.
  await expect.element(screen.getByText('15:30')).toBeInTheDocument();
});
