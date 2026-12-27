import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { ClocksWidget } from '../ClocksWidget';

/** The clocks follow the browser's minute; the server shows none, so its page never holds a stale time. */

const settings = { timezones: ['Europe/Rome', 'Asia/Shanghai', 'America/New_York'] };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2026-01-15T00:59:30Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

test('every clock and the China window move with the minute', async () => {
  const screen = await render(<ClocksWidget settings={settings} />);
  await expect.element(screen.getByText('01:59')).toBeVisible();
  await expect.element(screen.getByText('08:59')).toBeVisible();
  await expect.element(screen.getByText('19:59')).toBeVisible();
  await expect.element(screen.getByText('Fuori orario')).toBeVisible();

  vi.advanceTimersByTime(31_000);

  await expect.element(screen.getByText('02:00')).toBeVisible();
  await expect.element(screen.getByText('09:00', { exact: true })).toBeVisible();
  await expect.element(screen.getByText('20:00')).toBeVisible();
  await expect.element(screen.getByText('Aperto')).toBeVisible();
});

test('the server renders the card without a time', () => {
  const html = renderToString(<ClocksWidget settings={settings} />);

  expect(html).toContain('Orari');
  expect(html).not.toMatch(/\d{2}:\d{2}/);
});
