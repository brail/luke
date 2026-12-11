import { describe, it } from 'node:test';

import { RuleTester } from 'eslint';

import rule from '../no-unguarded-mutation-click.js';

// RuleTester looks for global `describe`/`it`; under `node --test` they are importable but not
// global, so hand them over explicitly.
RuleTester.describe = describe;
RuleTester.it = it;

const ruleTester = new RuleTester({
  languageOptions: {
    ecmaVersion: 'latest',
    sourceType: 'module',
    parserOptions: { ecmaFeatures: { jsx: true } },
  },
});

const component = (setup, jsx) => `
  import { useCallback } from 'react';
  function C({ onSave, m, isSyncing }) {
    ${setup}
    return (${jsx});
  }
`;

ruleTester.run('no-unguarded-mutation-click', rule, {
  valid: [
    {
      name: 'inline mutation, disabled on its pending state',
      code: component('', '<Button onClick={() => m.mutate({})} disabled={m.isPending}>Ok</Button>'),
    },
    {
      name: 'a derived flag counts',
      code: component('', '<Button onClick={() => m.mutate({})} disabled={isSyncing}>Ok</Button>'),
    },
    {
      name: 'isLoading counts',
      code: component('', '<ActionButton onClick={() => m.mutateAsync({})} isLoading={m.isPending} />'),
    },
    {
      name: 'a submit button is the form\'s',
      code: component('', '<Button type="submit" onClick={() => m.mutate({})}>Ok</Button>'),
    },
    {
      name: 'a handler that does not mutate',
      code: component('const close = () => setOpen(false);', '<Button onClick={close}>Chiudi</Button>'),
    },
    {
      name: 'a handler from props is not followed',
      code: component('', '<Button onClick={onSave}>Salva</Button>'),
    },
    {
      name: 'a same-file handler, guarded',
      code: component('const save = () => m.mutate({});', '<Button onClick={save} disabled={m.isPending}>Salva</Button>'),
    },
    {
      name: 'a click that stores the mutation for a confirmation does not run it',
      code: component('', '<Button onClick={() => setConfirm({ onConfirm: () => m.mutate({}) })}>Elimina</Button>'),
    },
    {
      name: 'a function returned by the handler is not run by the click',
      code: component('', '<Button onClick={() => () => m.mutate({})}>Ok</Button>'),
    },
    {
      name: 'a variable read by the handler is not judged by its initialiser',
      code: component(
        'const other = useM({ onSuccess: () => o.mutate({}) }); const a = { save: () => m.mutate({}), close: () => {} };',
        '<><Button onClick={() => other.reset()}>Reset</Button><Button onClick={() => a.close()}>Chiudi</Button></>'
      ),
    },
    {
      name: 'a spread may carry disabled',
      code: component('const p = { disabled: m.isPending };', '<Button {...p} onClick={() => m.mutate({})}>Ok</Button>'),
    },
    {
      name: 'a submit type written as an expression',
      code: component('', "<Button type={'submit'} onClick={() => m.mutate({})}>Ok</Button>"),
    },
  ],
  invalid: [
    {
      name: 'inline mutate without disabled',
      code: component('', '<Button onClick={() => m.mutate({})}>Ok</Button>'),
      errors: [{ messageId: 'unguarded' }],
    },
    {
      name: 'inline mutateAsync without disabled',
      code: component('', '<DropdownMenuItem onClick={async () => { await m.mutateAsync({}); }}>Ok</DropdownMenuItem>'),
      errors: [{ messageId: 'unguarded' }],
    },
    {
      name: 'a function declaration in the same file',
      code: `
        function save(m) { m.mutate({}); }
        function C({ m }) { return <Button onClick={() => save(m)}>Ok</Button>; }
      `,
      errors: [{ messageId: 'unguarded' }],
    },
    {
      name: 'an arrow handler named directly',
      code: component('const save = async () => { await m.mutateAsync({}); };', '<Button onClick={save}>Ok</Button>'),
      errors: [{ messageId: 'unguarded' }],
    },
    {
      name: 'a useCallback handler called with void',
      code: component('const save = useCallback(() => m.mutate({}), [m]);', '<Button onClick={() => void save()}>Ok</Button>'),
      errors: [{ messageId: 'unguarded' }],
    },
    {
      name: 'mutate destructured under another name',
      code: component('const { mutate: save } = useStandardMutation(m);', '<Button onClick={() => save({})}>Ok</Button>'),
      errors: [{ messageId: 'unguarded' }],
    },
    {
      name: 'a conditional onClick is judged in each branch',
      code: component('', '<Button onClick={canSave ? () => m.mutate({}) : undefined}>Ok</Button>'),
      errors: [{ messageId: 'unguarded' }],
    },
    {
      name: 'disabled={undefined} guards nothing',
      code: component('', '<Button disabled={undefined} onClick={() => m.mutate({})}>Ok</Button>'),
      errors: [{ messageId: 'unguarded' }],
    },
    {
      name: 'disabled={false} guards nothing',
      code: component('', '<Button disabled={false} onClick={() => m.mutate({})}>Ok</Button>'),
      errors: [{ messageId: 'unguarded' }],
    },
  ],
});
