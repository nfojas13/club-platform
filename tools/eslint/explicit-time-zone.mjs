// Without a `timeZone` option, Intl.DateTimeFormat uses the time zone of the machine.
// Options this file cannot see, such as a parameter, are left to code review.

/** @param {any} node @returns {any} the value inside `as const`, `satisfies` and similar */
const unwrap = (node) => (node?.type.startsWith('TS') ? unwrap(node.expression) : node);

/** @param {any} options object literal */
const mayHaveTimeZone = (options) =>
  options.properties.some(
    (/** @type {any} */ property) =>
      property.type === 'SpreadElement' ||
      ((property.key.name ?? property.key.value) === 'timeZone' &&
        property.value.name !== 'undefined'),
  );

/** @type {import('eslint').Rule.RuleModule} */
export const explicitTimeZone = {
  meta: {
    type: 'problem',
    schema: [],
    messages: { missing: 'Give Intl.DateTimeFormat an explicit timeZone in packages/domain.' },
  },
  create(context) {
    /** @param {any} node the object literal behind a local `const`, or the node itself */
    const resolve = (node) => {
      if (node?.type !== 'Identifier') return node;
      /** @type {import('eslint').Scope.Scope | null} */
      let scope = context.sourceCode.getScope(node);
      for (; scope; scope = scope.upper) {
        const definition = /** @type {any} */ (scope.set.get(node.name)?.defs[0]);
        // `for (const o of list)` is a const without an initial value, so it stays unknown.
        if (definition)
          return definition.parent?.kind === 'const' ? (definition.node.init ?? node) : node;
      }
      return node;
    };
    /** @param {any} node */
    const check = (node) => {
      const { callee } = node;
      const name = callee.property?.name ?? callee.property?.value ?? callee.name;
      if (name !== 'DateTimeFormat') return;
      if (node.arguments.some((/** @type {any} */ arg) => arg.type === 'SpreadElement')) return;
      const options = unwrap(resolve(unwrap(node.arguments[1])));
      const missing =
        !options ||
        options.name === 'undefined' ||
        (options.type === 'ObjectExpression' && !mayHaveTimeZone(options));
      if (missing) context.report({ node, messageId: 'missing' });
    };
    return { NewExpression: check, CallExpression: check };
  },
};
