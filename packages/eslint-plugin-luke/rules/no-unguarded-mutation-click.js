/**
 * Refuses a click that runs a mutation on an element with no `disabled` (or `isLoading`) (#248): the
 * button stays clickable until the pending state renders, so a double click runs the mutation twice.
 * Any expression counts, a derived flag included; `type="submit"` is the form's to guard.
 *
 * The click runs a mutation when its handler — the inline function, or a function declared in the
 * same file that `onClick` names (`function f`, `const f = () => …`, `const f = useCallback(…)`) —
 * calls `.mutate(`/`.mutateAsync(`, or `mutate`/`mutateAsync` destructured under any name, in its own
 * body or in a same-file function it calls, resolved through scope. Functions created inside the
 * handler run later (a stored `onConfirm`, an `onSuccess`), so they are not followed; both branches
 * of a conditional `onClick`, and the right side of `cond && handler`, are. A falsy literal or `undefined` does not count as a guard; an element
 * with a spread is not judged.
 *
 * Not seen: a handler from props or another module, a mutation started in a callback (`.then(…)`) or
 * an immediately run function (IIFE, `startTransition`), a `disabled` that does not cover the
 * mutation, an `isLoading` the component does not turn into `disabled`, `onSelect` and keyboard handlers.
 */

const MUTATE = new Set(['mutate', 'mutateAsync']);
const isFunction = node => node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression' || node?.type === 'FunctionDeclaration';

export default {
  meta: {
    type: 'problem',
    docs: {
      description: 'Require disabled (or isLoading) on an element whose click runs a mutation, so a double click cannot run it twice.',
    },
    schema: [],
    messages: {
      unguarded:
        'A click that runs a mutation needs `disabled` while it is pending: a double click runs it twice (#248).',
    },
  },
  create(context) {
    const { sourceCode } = context;

    /** The variable definition `identifier` resolves to, if any. */
    function defOf(identifier) {
      for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
        const variable = scope.set.get(identifier.name);
        if (variable) return variable.defs[0] ?? null;
      }
      return null;
    }

    /** The same-file function `identifier` names: a declaration, a function const, or `useCallback(fn)`. */
    function functionOf(identifier) {
      const def = defOf(identifier);
      if (def?.type === 'FunctionName') return def.node;
      const init = def?.type === 'Variable' ? def.node.init : null;
      if (isFunction(init)) return init;
      const isUseCallback = init?.type === 'CallExpression' && init.callee.type === 'Identifier' && init.callee.name === 'useCallback';
      return isUseCallback && isFunction(init.arguments[0]) ? init.arguments[0] : null;
    }

    /** `mutate`/`mutateAsync` as a method, or destructured from a mutation under any name (`{ mutate: save }`). */
    function isMutation(callee) {
      if (callee.type === 'MemberExpression') {
        return !callee.computed && callee.property.type === 'Identifier' && MUTATE.has(callee.property.name);
      }
      if (callee.type !== 'Identifier') return false;
      const def = defOf(callee);
      const pattern = def?.type === 'Variable' ? def.node.id : null;
      return pattern?.type === 'ObjectPattern' && pattern.properties.some(p =>
        p.type === 'Property' && p.value.type === 'Identifier' && p.value.name === callee.name &&
        p.key.type === 'Identifier' && MUTATE.has(p.key.name));
    }

    /**
     * True when running `fn` calls a mutation: in its own body, or in a same-file function its body
     * calls. Functions created inside it run later (a stored `onConfirm`, an `onSuccess`), so they
     * are not its click's.
     */
    function runsMutation(fn, seen) {
      if (!fn || seen.has(fn)) return false;
      seen.add(fn);
      const visit = node => {
        if (!node || isFunction(node)) return false;
        if (node.type === 'CallExpression') {
          if (isMutation(node.callee)) return true;
          if (node.callee.type === 'Identifier' && runsMutation(functionOf(node.callee), seen)) return true;
        }
        return (sourceCode.visitorKeys[node.type] ?? []).some(key => {
          const child = node[key];
          return Array.isArray(child) ? child.some(visit) : visit(child);
        });
      };
      return visit(fn.body);
    }

    /** The handlers `onClick` may run: the inline function or the same-file function it names, in each branch. */
    function handlersOf(expression) {
      if (expression.type === 'ConditionalExpression') return [...handlersOf(expression.consequent), ...handlersOf(expression.alternate)];
      if (expression.type === 'LogicalExpression') return handlersOf(expression.right);
      if (isFunction(expression)) return [expression];
      return expression.type === 'Identifier' ? [functionOf(expression)] : [];
    }

    /** An attribute's value: the expression in `{…}`, the literal otherwise (`null` for a bare `disabled`). */
    const attrExpression = attr => (attr.value?.type === 'JSXExpressionContainer' ? attr.value.expression : attr.value);

    /** `disabled`/`isLoading` present and not a falsy literal or `undefined`. */
    const guards = attr => {
      if (!attr) return false;
      const value = attrExpression(attr);
      if (value?.type === 'Literal') return Boolean(value.value);
      return !(value?.type === 'Identifier' && value.name === 'undefined');
    };

    /** `type="submit"` or `type={'submit'}`. */
    const isSubmit = attr => attr && attrExpression(attr)?.type === 'Literal' && attrExpression(attr).value === 'submit';

    return {
      JSXOpeningElement(node) {
        // A spread may carry `disabled`: not judged.
        if (node.attributes.some(a => a.type === 'JSXSpreadAttribute')) return;
        const attrs = new Map(node.attributes.map(a => [a.name.name, a]));
        const onClick = attrs.get('onClick');
        if (onClick?.value?.type !== 'JSXExpressionContainer') return;
        if (guards(attrs.get('disabled')) || guards(attrs.get('isLoading')) || isSubmit(attrs.get('type'))) return;
        if (handlersOf(onClick.value.expression).some(fn => runsMutation(fn, new Set()))) context.report({ node, messageId: 'unguarded' });
      },
    };
  },
};
