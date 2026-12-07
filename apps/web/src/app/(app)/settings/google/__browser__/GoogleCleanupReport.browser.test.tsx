import { expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { GoogleCleanupReport } from '../GoogleCleanupReport';

/**
 * Settings → Google shows what the last calendar GC found and left unchanged (ADR-054, #110): one
 * list per kind, the calendars' names and ids; a line when nothing was found.
 */

// The time is written in the profile zone, which `useFormatDate` reads through tRPC.
vi.mock('../../../../../hooks/useFormatDate', () => ({
  useFormatDate: () => ({ dateTime: (value: string) => `[${value}]` }),
}));

const EMPTY = {
  checkedAt: '2026-12-07T16:00:00.000Z',
  forgedTokens: [],
  boundNotOwned: [],
  bindingsNotListed: [],
  bindingsGone: [],
  mappedUnbound: [],
  legacyOrphans: [],
};

// Typed as the router's output (a Date); the wire carries the ISO string.
const renderReport = (report: object | null) => render(<GoogleCleanupReport report={report as never} />);

test('lists each kind found, with names and ids, and only those', async () => {
  const screen = await renderReport({
    ...EMPTY,
    legacyOrphans: [
      { googleCalendarId: 'a@group.calendar.google.com', label: 'Luke • ACME • FW27 • Prodotto' },
      { googleCalendarId: 'b@group.calendar.google.com', label: null },
    ],
  });

  await expect.element(screen.getByText(`Ultimo controllo: [${EMPTY.checkedAt}]`)).toBeVisible();
  await expect.element(screen.getByRole('heading', { name: /Calendari creati prima dell'aggiornamento e non collegati \(2\)/ })).toBeVisible();
  await expect.element(screen.getByText('Luke • ACME • FW27 • Prodotto ·')).toBeVisible();
  await expect.element(screen.getByText('b@group.calendar.google.com')).toBeVisible();
  expect(screen.container.textContent).not.toContain('Collegamenti a calendari non trovati');
});

test('says so when nothing was found', async () => {
  const screen = await renderReport(EMPTY);

  await expect.element(screen.getByText('Nessuna anomalia trovata.')).toBeVisible();
});

test('nothing before the first check', async () => {
  const screen = await renderReport(null);

  expect(screen.container.textContent).toBe('');
});
