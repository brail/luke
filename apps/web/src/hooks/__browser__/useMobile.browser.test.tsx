import { renderToString } from 'react-dom/server';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderHook } from 'vitest-browser-react';

import { useIsMobile } from '../useMobile';

/** The sidebar becomes a sheet below 768 px. The server knows no width, so it renders the wide one. */

test('follows the viewport across the breakpoint', async () => {
  await page.viewport(768, 800);
  const { result } = await renderHook(() => useIsMobile());
  expect(result.current).toBe(false);

  await page.viewport(767, 800);
  await expect.poll(() => result.current).toBe(true);

  await page.viewport(768, 800);
  await expect.poll(() => result.current).toBe(false);
});

test('a narrow viewport is known at once, and the server renders the wide layout', async () => {
  await page.viewport(500, 800);
  const { result } = await renderHook(() => useIsMobile());
  expect(result.current).toBe(true);

  const Probe = () => <>{String(useIsMobile())}</>;
  expect(renderToString(<Probe />)).toBe('false');
});
