/**
 * Refuses a side effect inside a function passed to a `useState` setter (#307). React requires an
 * updater to be pure and runs it twice in StrictMode, so a request, a toast or a navigation started
 * there can happen twice; compute the next state first, then set it and start the effect as separate
 * statements.
 *
 * The setter is resolved through scope to the second element of a `useState` (or `React.useState`)
 * array destructuring, so a callback passed to any other function (`setTimeout`, `setInterval`, a
 * prop) is never checked. Inside the updater every call counts, nested callbacks included: a callback
 * created there belongs to the effect the updater started. A function the updater returns is the new
 * state, stored and not run (`setAction(() => () => router.push(…))`), so it is not checked.
 *
 * Not seen: an effect behind another name (a router not called `router`, a renamed `toast`), a cache
 * call such as `utils.*.invalidate()`, a named updater (`setX(computeNext)`), a setter passed on as a
 * prop, and `useReducer` reducers.
 */

const ROUTER_METHODS = new Set(['push', 'replace', 'refresh', 'back', 'forward', 'prefetch']);

/** What the call does, when it is one of the refused effects; otherwise null. */
function effectOf(callee) {
  if (callee.type === 'Identifier') {
    if (callee.name === 'fetch') return 'Fetch';
    if (callee.name === 'toast') return 'Toast';
    return null;
  }
  if (callee.type !== 'MemberExpression' || callee.computed || callee.property.type !== 'Identifier') return null;
  const method = callee.property.name;
  if (method === 'mutate' || method === 'mutateAsync') return 'A mutation';
  if (callee.object.type === 'Identifier' && callee.object.name === 'toast') return 'Toast';
  if (callee.object.type === 'Identifier' && callee.object.name === 'router' && ROUTER_METHODS.has(method)) {
    return 'A router call';
  }
  return null;
}

const isFunction = node => node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression';

/** True when `init` is `useState(…)` or `React.useState(…)`. */
function isUseStateCall(init) {
  if (!init || init.type !== 'CallExpression') return false;
  const { callee } = init;
  if (callee.type === 'Identifier') return callee.name === 'useState';
  return callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier' && callee.property.name === 'useState';
}

/** True when `identifier` names the setter of a `useState` destructuring visible from its scope. */
function isStateSetter(sourceCode, identifier) {
  for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
    const variable = scope.set.get(identifier.name);
    if (!variable) continue;
    return variable.defs.some(def => {
      const declarator = def.node;
      return (
        declarator.type === 'VariableDeclarator' &&
        declarator.id.type === 'ArrayPattern' &&
        declarator.id.elements[1] === def.name &&
        isUseStateCall(declarator.init)
      );
    });
  }
  return false;
}

export default {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Refuse a mutation, fetch, toast or router call inside a function passed to a useState setter: React may run the updater twice.',
    },
    schema: [],
    messages: {
      effectInUpdater:
        '{{effect}} inside a state updater: React may run the updater twice (StrictMode), so the effect can happen twice. ' +
        'Compute the next state first, then set it and start the effect as separate statements.',
    },
  },
  create(context) {
    const { sourceCode } = context;

    /** Reports every refused call in `node`, nested functions included, except a returned one. */
    function check(node) {
      if (!node) return;
      if (node.type === 'ReturnStatement' && isFunction(node.argument)) return;
      if (node.type === 'CallExpression') {
        const effect = effectOf(node.callee);
        if (effect) context.report({ node, messageId: 'effectInUpdater', data: { effect } });
      }
      for (const key of sourceCode.visitorKeys[node.type] ?? []) {
        const child = node[key];
        if (Array.isArray(child)) child.forEach(check);
        else check(child);
      }
    }

    return {
      CallExpression(node) {
        const [updater] = node.arguments;
        if (node.callee.type !== 'Identifier' || !isFunction(updater) || !isStateSetter(sourceCode, node.callee)) return;
        // An expression body that is a function is the new state, not code the updater runs.
        if (!isFunction(updater.body)) check(updater.body);
      },
    };
  },
};
