import { describe, it } from 'node:test';

import { RuleTester } from 'eslint';

import rule from '../no-effect-in-state-updater.js';

// RuleTester looks for global `describe`/`it`; under `node --test` they are importable but not
// global, so hand them over explicitly.
RuleTester.describe = describe;
RuleTester.it = it;

const ruleTester = new RuleTester({
  languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
});

const component = body => `
  import { useState } from 'react';
  function C({ mutation, router }) {
    const [order, setOrder] = useState([]);
    ${body}
  }
`;

ruleTester.run('no-effect-in-state-updater', rule, {
  valid: [
    {
      name: 'a pure updater',
      code: component('setOrder(prev => [...prev].reverse());'),
    },
    {
      name: 'the effect next to the update, not inside it',
      code: component('const next = [...order].reverse(); setOrder(next); mutation.mutate(next);'),
    },
    {
      name: 'a timer callback is not an updater',
      code: component('setTimeout(() => { fetch("/x"); }, 10);'),
    },
    {
      name: 'a setter that does not come from useState',
      code: `
        function C({ setOrder, mutation }) {
          setOrder(prev => { mutation.mutate(prev); return prev; });
        }
      `,
    },
    {
      name: 'a value, not a function, passed to the setter',
      code: component('setOrder(mutation.mutate([]));'),
    },
    {
      name: 'a function stored as the new state, returned and not run',
      code: component(`setOrder(() => () => router.push('/a'));
        setOrder(prev => { return () => mutation.mutate(prev); });`),
    },
    {
      name: 'a shadowed name that is no longer the setter',
      code: component('[1].forEach(setOrder => setOrder(() => fetch("/x")));'),
    },
  ],
  invalid: [
    {
      name: 'a mutation inside the updater',
      code: component('setOrder(prev => { mutation.mutate(prev); return prev; });'),
      errors: [{ messageId: 'effectInUpdater', data: { effect: 'A mutation' } }],
    },
    {
      name: 'mutateAsync, fetch, toast and toast.error',
      code: component(`setOrder(function (prev) {
        void mutation.mutateAsync(prev);
        void fetch('/x');
        toast('a');
        toast.error('b');
        return prev;
      });`),
      errors: [
        { messageId: 'effectInUpdater', data: { effect: 'A mutation' } },
        { messageId: 'effectInUpdater', data: { effect: 'Fetch' } },
        { messageId: 'effectInUpdater', data: { effect: 'Toast' } },
        { messageId: 'effectInUpdater', data: { effect: 'Toast' } },
      ],
    },
    {
      name: 'a router call, and a toast in a callback the updater creates',
      code: component(`setOrder(prev => {
        router.push('/a');
        mutation.mutate(prev, { onError: () => toast.error('x') });
        return prev;
      });`),
      errors: [
        { messageId: 'effectInUpdater', data: { effect: 'A router call' } },
        { messageId: 'effectInUpdater', data: { effect: 'A mutation' } },
        { messageId: 'effectInUpdater', data: { effect: 'Toast' } },
      ],
    },
    {
      name: 'React.useState',
      code: `
        import React from 'react';
        function C({ mutation }) {
          const [order, setOrder] = React.useState([]);
          setOrder(prev => { mutation.mutate(prev); return prev; });
        }
      `,
      errors: [{ messageId: 'effectInUpdater' }],
    },
  ],
});
