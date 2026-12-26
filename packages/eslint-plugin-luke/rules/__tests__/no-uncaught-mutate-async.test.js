import { describe, it } from 'node:test';

import { RuleTester } from 'eslint';

import rule from '../no-uncaught-mutate-async.js';

// RuleTester looks for global `describe`/`it`; under `node --test` they are importable but not
// global, so hand them over explicitly.
RuleTester.describe = describe;
RuleTester.it = it;

const ruleTester = new RuleTester({ languageOptions: { ecmaVersion: 'latest', sourceType: 'module' } });

const errors = [{ messageId: 'uncaught' }];

ruleTester.run('no-uncaught-mutate-async', rule, {
  valid: [
    { name: 'in a try with a catch', code: 'async function f() { try { await m.mutateAsync({}); } catch { return; } }' },
    { name: 'deeper in the try block', code: 'async function f() { try { if (a) { await m.mutateAsync({}); } } catch {} }' },
    { name: 'an outer try of the same function', code: 'async function f() { try { try { await m.mutateAsync({}); } finally { g(); } } catch {} }' },
    { name: 'returned: the caller handles it', code: 'async function f() { return await m.mutateAsync({}); }' },
    { name: 'a promise with its own catch', code: 'async function f() { await m.mutateAsync({}).catch(() => undefined); }' },
    { name: 'mutate', code: 'function f() { m.mutate({}); }' },
    { name: 'renamed on destructuring, caught', code: 'const { mutateAsync: save } = m; async function f() { try { await save(); } catch {} }' },
    { name: 'another function of the same name', code: 'const save = () => g(); async function f() { await save(); }' },
    { name: 'another property renamed', code: 'const { refetch: save } = m; async function f() { await save(); }' },
  ],
  invalid: [
    { name: 'awaited in a handler', code: 'async function f() { await m.mutateAsync({}); close(); }', errors },
    { name: 'its result assigned', code: 'async function f() { const r = await m.mutateAsync({}); }', errors },
    { name: 'try with only a finally', code: 'async function f() { try { await m.mutateAsync({}); } finally { g(); } }', errors },
    { name: 'in the catch body', code: 'async function f() { try { g(); } catch { await m.mutateAsync({}); } }', errors },
    { name: 'in the finally body', code: 'async function f() { try { g(); } catch {} finally { await m.mutateAsync({}); } }', errors },
    { name: 'a callback inside the try', code: 'function f() { try { on(async () => { await m.mutateAsync({}); }); } catch {} }', errors },
    { name: 'the body of an arrow, which returns nothing its caller expects', code: 'const f = async () => await m.mutateAsync({});', errors },
    { name: 'an optional call', code: 'async function f() { await m?.mutateAsync({}); }', errors },
    { name: 'destructured', code: 'const { mutateAsync } = m; async function f() { await mutateAsync({}); }', errors },
    { name: 'destructured under another name', code: 'function C() { const { mutateAsync: save } = useM(); return async () => { await save({}); }; }', errors },
  ],
});
