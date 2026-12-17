import { fileURLToPath } from 'url';

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Its own module cache: the shared default is cleared by every test task at once (#350).
    fsModuleCachePath: fileURLToPath(
      new URL('./node_modules/.vitest-cache/unit', import.meta.url)
    ),
    environment: 'node',
    setupFiles: ['./src/__tests__/setup.ts'],
  },
});
