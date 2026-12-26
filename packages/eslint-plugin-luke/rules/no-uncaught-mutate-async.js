/**
 * Refuses `await x.mutateAsync(…)` whose refusal nobody handles (#129). The mutation's own `onError`
 * shows the toast, but the promise rejects as well: awaited in a handler with no `catch`, it surfaces
 * a second time as an unhandled rejection. Use `mutate` when nothing follows the outcome; otherwise
 * catch the refusal where it is awaited.
 *
 * Allowed: in the `try` block of a `try` with a `catch`, in the same function; and as the argument of
 * a `return` statement, which leaves the refusal to the caller. `mutateAsync` is also recognised
 * destructured, renamed or not (`const { mutateAsync: save } = …`).
 *
 * Not seen: a helper that returns the call to a caller that does not catch, a call not awaited
 * (`Promise.all([x.mutateAsync()])`, `void`), a wrapper under another name (`onSubmit={save}`).
 */

import { defOf } from './lib/scope.js';

const isFunction = node => /Function/.test(node.type);

/** Whether a `catch` of the same function receives what `node` throws. */
function isCaught(node) {
  for (let child = node, { parent } = node; parent && !isFunction(parent); child = parent, { parent } = parent) {
    if (parent.type === 'TryStatement' && parent.handler && parent.block === child) return true;
  }
  return false;
}

/** Whether the identifier was destructured from a property called `mutateAsync`. */
function isDestructuredMutateAsync(identifier, sourceCode) {
  const property = defOf(sourceCode, identifier)?.name.parent;
  return property?.type === 'Property' && property.parent.type === 'ObjectPattern' && property.key.name === 'mutateAsync';
}

export default {
  meta: {
    type: 'problem',
    docs: { description: 'Refuse an awaited mutateAsync whose refusal nobody handles' },
    messages: {
      uncaught:
        'A refused mutation rejects here with nobody to catch it, after its onError has already reported it. Use `mutate` if nothing follows the outcome, or wrap this await in a try with a catch.',
    },
    schema: [],
  },
  create(context) {
    return {
      AwaitExpression(node) {
        const call = node.argument.type === 'ChainExpression' ? node.argument.expression : node.argument;
        if (call.type !== 'CallExpression') return;
        const { callee } = call;
        const isMutateAsync = callee.type === 'MemberExpression'
          ? !callee.computed && callee.property.name === 'mutateAsync'
          : callee.type === 'Identifier' && isDestructuredMutateAsync(callee, context.sourceCode);
        if (!isMutateAsync || node.parent.type === 'ReturnStatement' || isCaught(node)) return;
        context.report({ node, messageId: 'uncaught' });
      },
    };
  },
};
