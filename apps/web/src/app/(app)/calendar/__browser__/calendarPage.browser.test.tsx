import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';

import { TooltipProvider } from '../../../../components/ui/tooltip';
import CalendarPage from '../page';

/**
 * The calendar page as a role sees it (#129): a command the role cannot use stays visible, disabled,
 * and says why, by keyboard too; holidays that fail to load are named, not shown as "no holidays".
 * The brand of the context is selected in the filter when it becomes the context, and not again.
 */

const h = vi.hoisted(() => ({
  permissions: new Set<string>(),
  /** Query results by procedure path; any other query answers an empty success. */
  queries: {} as Record<string, object>,
  /** The last input of the events' query: the brands selected in the filter. */
  milestonesInput: undefined as unknown,
  mutate: vi.fn(),
  brand: { id: 'brand-1', name: 'ACME' },
}));

vi.mock('../../../../lib/trpc', () => {
  // Every router path the page and its dialogs reach, without listing them: a leaf is a hook name.
  const node = (path: string): unknown =>
    new Proxy({}, {
      get: (_target, key: string) => {
        if (key === 'useQuery') return (input: unknown) => {
          if (path === 'seasonCalendar.listMilestones') h.milestonesInput = input;
          return h.queries[path] ?? { data: undefined, isLoading: false, isLoadingError: false };
        };
        if (key === 'useMutation') return () => ({ mutate: (input: unknown) => h.mutate(path, input), isPending: false });
        if (key === 'useUtils') return () => ({});
        return node(path ? `${path}.${key}` : key);
      },
    });
  return { trpc: node(''), narrowRouterOutput: (value: unknown) => value };
});
vi.mock('next-auth/react', async importOriginal => ({
  ...(await importOriginal<object>()),
  useSession: () => ({ data: null, status: 'authenticated' }),
}));
vi.mock('../../../../contexts/AppContextProvider', () => ({
  useAppContext: () => ({
    brand: h.brand,
    season: { id: 'season-1', name: 'FW27', year: 2027 },
    isLoading: false,
  }),
}));
vi.mock('../../../../hooks/usePermission', () => ({
  usePermission: () => ({ can: (permission: string) => h.permissions.has(permission), isAuthenticated: () => true }),
}));
vi.mock('../../../../hooks/useFormatDate', async importOriginal => ({
  ...(await importOriginal<object>()),
  useFormatDate: () => ({ zone: 'Europe/Rome', today: '2027-01-15', date: String, dateTime: String }),
}));
vi.mock('../useCalendarViewNavigation', () => ({
  useCalendarViewNavigation: () => ({
    view: 'list', viewDate: null, linkTarget: null,
    setView: vi.fn(), setViewDate: vi.fn(), setViewAndDate: vi.fn(), clearLinkTarget: vi.fn(),
  }),
}));
vi.mock('../_components/CalendarEventTimeline', () => ({ CalendarEventTimeline: () => null }));
vi.mock('../_components/CalendarLinkOpener', () => ({ CalendarLinkOpener: () => null }));

const CALENDAR = { data: { id: 'calendar-1' }, isLoading: false };
const PLANNING = { data: [{ id: 'g1', name: 'Gruppo', frozenAt: null, _count: { events: 1 } }] };
const HOLIDAYS_FAILED = 'Festività non caricate: riprova più tardi.';

afterEach(() => {
  h.permissions = new Set();
  h.queries = {};
  h.mutate.mockReset();
  h.brand = { id: 'brand-1', name: 'ACME' };
});

function renderPage(permissions: string[], queries: Record<string, object> = {}) {
  h.permissions = new Set(permissions.map(action => `season_calendar:${action}`));
  h.queries = { 'seasonCalendar.get': CALENDAR, 'planningGroup.list': PLANNING, ...queries };
  return render(<TooltipProvider delayDuration={0}><CalendarPage /></TooltipProvider>);
}

const menuItems = (screen: Awaited<ReturnType<typeof renderPage>>) => screen.getByRole('menuitem').elements();

test('a viewer sees every command, disabled', async () => {
  const screen = await renderPage(['read']);

  await expect.element(screen.getByRole('button', { name: 'Nuovo evento' })).toBeDisabled();
  await expect.element(screen.getByRole('button', { name: 'Congela pianificazione' })).toBeDisabled();
  await screen.getByTitle('Altre azioni').click();
  await expect.element(screen.getByRole('menuitem', { name: 'Sincronizza' })).toBeVisible();

  expect(menuItems(screen).filter(item => item.getAttribute('aria-disabled') === 'true').map(item => item.textContent)).toEqual([
    'Clona da…', 'Applica template', 'Gruppi di pianificazione', 'Aggiorna congelamento', 'Forza scongelamento (admin)', 'Sincronizza',
  ]);
});

test('an editor reaches a denied command by keyboard, reads why, and Enter runs nothing', async () => {
  const screen = await renderPage(['read', 'update', 'freeze']);
  await screen.getByTitle('Altre azioni').click();
  await expect.element(screen.getByRole('menuitem', { name: 'Sincronizza' })).toBeVisible();

  await userEvent.keyboard('{End}');
  await expect.element(screen.getByRole('menuitem', { name: 'Sincronizza' })).toHaveFocus();
  await expect.element(screen.getByRole('tooltip')).toHaveTextContent('Non hai i permessi per sincronizzare il calendario');
  await userEvent.keyboard('{Enter}');

  expect(h.mutate).not.toHaveBeenCalled();
  await expect.element(screen.getByRole('menuitem', { name: 'Clona da…' })).not.toHaveAttribute('aria-disabled', 'true');
});

test('with the permission the command runs', async () => {
  const screen = await renderPage(['read', 'sync']);
  await screen.getByTitle('Altre azioni').click();
  await screen.getByRole('menuitem', { name: 'Sincronizza' }).click();

  expect(h.mutate).toHaveBeenCalledExactlyOnceWith('seasonCalendar.triggerSync', { calendarId: 'calendar-1' });
});

test.each(['holidays.listHolidays', 'holidays.listCountries'])('names a failed %s', async path => {
  const screen = await renderPage(['read'], { [path]: { data: undefined, isLoadingError: true } });

  await expect.element(screen.getByText(HOLIDAYS_FAILED)).toBeVisible();
});

test('says nothing about holidays that loaded', async () => {
  const screen = await renderPage(['read']);

  await expect.element(screen.getByRole('button', { name: 'Nuovo evento' })).toBeVisible();
  expect(screen.getByText(HOLIDAYS_FAILED).elements()).toHaveLength(0);
});

test('the context brand joins the selection when it changes, and one the user removed stays out', async () => {
  const brands = [{ id: 'brand-1', name: 'ACME', isActive: true }, { id: 'brand-2', name: 'Beta', isActive: true }];
  const screen = await renderPage(['read'], { 'seasonCalendar.filterBrands': { data: brands } });
  const page = () => <TooltipProvider delayDuration={0}><CalendarPage /></TooltipProvider>;
  const selected = () => (h.milestonesInput as { brandIds: string[] }).brandIds; // the input `listMilestones` takes
  await expect.poll(selected).toEqual(['brand-1']);

  h.brand = { id: 'brand-2', name: 'Beta' };
  await screen.rerender(page());
  await expect.poll(selected).toEqual(['brand-1', 'brand-2']);

  await screen.getByRole('button', { name: 'Beta' }).click();
  await screen.rerender(page());
  await expect.poll(selected).toEqual(['brand-1']);
});
