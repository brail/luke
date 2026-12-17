import { fileURLToPath } from 'url';

import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';

/**
 * Separate from `vitest.browser.config.mts` on purpose: this project runs its (narrow) set of
 * tests once per named instance below, each in a **real Chromium launched with a specific
 * `timezoneId`** — Playwright's per-context timezone override.
 *
 * `process.env.TZ` genuinely does reach the launched browser too (Playwright spawns Chromium as a
 * child process inheriting the parent's environment, and Chromium falls back to the system/`TZ`
 * zone when no explicit context override is set — confirmed by launching this project's default,
 * un-overridden instance under `TZ=America/Los_Angeles` and observing
 * `Intl.DateTimeFormat().resolvedOptions().timeZone` report it back). That is a real mechanism,
 * just not this file's reason for existing: `TZ` is one *global* value per `vitest run` invocation,
 * so covering both a positive and a negative UTC offset with it would take two separate process
 * invocations (two different `TZ=... vitest run` commands, with someone remembering to run both,
 * every time). Playwright's per-instance `timezoneId` instead runs both offset directions inside
 * ONE `vitest run` / one CI step, deterministically, regardless of whatever the host or CI runner's
 * own ambient `TZ` happens to be set to (or left unset — frequently UTC by default, which is
 * exactly the zone where a local-vs-UTC serialization bug is invisible on both directions at once).
 * `Europe/Rome` (positive UTC offset) and `America/Los_Angeles` (negative UTC offset) were chosen
 * because that class of bug shows up in exactly one direction per offset sign — a suite that only
 * ran under one of them would not have caught the regression this project exists to pin down.
 * `Asia/Shanghai` adds a zone east of Rome with no DST, `Asia/Kolkata` a fractional offset (+05:30):
 * a day computed by whole-hour arithmetic lands on the wrong date only there.
 *
 * Getting the per-instance override right took a few failed shapes: a flat `context` or
 * `contextOptions` key on the instance object is silently ignored (every instance still launches
 * under whatever the top-level default is) — the working shape is a **separate `provider:
 * playwright({ contextOptions: {...} })` call per instance**, confirmed by observing
 * `Intl.DateTimeFormat().resolvedOptions().timeZone` actually differ between instances before
 * committing to this shape.
 */
export default defineConfig({
  optimizeDeps: {
    // Same requirement as the main browser config (see its own comment): on a cold `.vite`
    // cache, a dependency discovered mid-run instead of pre-bundled up front makes Vite reload
    // the whole test mid-flight, and `vi.mock('next/navigation', ...)` only reliably intercepts
    // the module when it's pre-bundled ahead of the mocking call.
    // 'zod' isn't imported directly by these tests, but `calendar/utils` pulls in `@luke/core`,
    // which does — on a truly cold cache (no prior run of any config in this package) it's
    // discovered mid-run rather than pre-bundled, triggering the same "unexpectedly reloaded a
    // test" failure this whole list exists to avoid.
    //
    // The '@dnd-kit'/'@radix-ui'/... group was added for
    // CalendarEventMonthView.timezone.browser.test.tsx, which mounts the real
    // `CalendarEventMonthView` (DndContext + Popover) rather than only a hook — same "discovered
    // mid-run instead of before it" failure mode as 'zod' above, on a cold `.vite` cache.
    // '@radix-ui/react-label' was added for the wizard step's EventStep.timezone.browser.test.tsx,
    // same reason.
    // The last two rows are `CalendarEventTimeline`'s (ConfirmDialog, Checkbox) and
    // `CalendarEventDialog`'s tree (Dialog, Select, Tooltip, sonner, and the modules its mocked
    // `lib/trpc`/session imports still reach), for the calendar view and dialog tests — a cold-cache
    // run reloaded mid-test without them and silently ran fewer tests.
    include: [
      'vitest-browser-react', 'react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom/client', 'next/navigation', 'zod',
      '@dnd-kit/core', '@radix-ui/react-popover', '@radix-ui/react-slot', '@radix-ui/react-label', 'class-variance-authority', 'clsx', 'lucide-react', 'tailwind-merge',
      '@hookform/resolvers/zod', '@radix-ui/react-alert-dialog', '@radix-ui/react-checkbox', 'react-hook-form',
      '@radix-ui/react-dialog', '@radix-ui/react-select', '@radix-ui/react-tooltip', '@tanstack/react-query', '@trpc/client', '@trpc/react-query', 'next-auth/react', 'sonner',
    ],
  },
  oxc: {
    jsx: { runtime: 'automatic' },
  },
  test: {
    // Its own module cache: the shared default is cleared by every test task at once (#350).
    fsModuleCachePath: fileURLToPath(
      new URL('./node_modules/.vitest-cache/browser-timezone', import.meta.url)
    ),
    include: ['src/**/*.timezone.browser.test.tsx'],
    browser: {
      enabled: true,
      headless: true,
      instances: [
        { browser: 'chromium', name: 'tz-europe-rome', provider: playwright({ contextOptions: { timezoneId: 'Europe/Rome' } }) },
        { browser: 'chromium', name: 'tz-america-los_angeles', provider: playwright({ contextOptions: { timezoneId: 'America/Los_Angeles' } }) },
        { browser: 'chromium', name: 'tz-asia-shanghai', provider: playwright({ contextOptions: { timezoneId: 'Asia/Shanghai' } }) },
        { browser: 'chromium', name: 'tz-asia-kolkata', provider: playwright({ contextOptions: { timezoneId: 'Asia/Kolkata' } }) },
      ],
    },
  },
});
