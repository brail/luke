/**
 * Importing a module never keeps a process alive (#102): a script that reaches the rate limits or the
 * idempotency store through its imports ends by itself.
 */

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { expect, it } from 'vitest';

const API_DIR = join(import.meta.dirname, '..');

it.each(['ratelimit', 'idempotency', 'sseStore'])('a process that imports lib/%s ends by itself', module => {
  const { status, signal, stderr } = spawnSync(
    process.execPath,
    ['--import', 'tsx', '-e', `import(${JSON.stringify(join(API_DIR, 'src/lib', `${module}.ts`))}).then(() => console.log('loaded'))`],
    { cwd: API_DIR, encoding: 'utf8', timeout: 15_000 }
  );

  // Killed at the timeout, it would have a signal and no status.
  expect({ status, signal, stderr }).toEqual({ status: 0, signal: null, stderr: '' });
}, 20_000);
