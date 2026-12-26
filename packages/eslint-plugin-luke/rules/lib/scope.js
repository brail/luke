/** The variable definition `identifier` resolves to, if any. */
export function defOf(sourceCode, identifier) {
  for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
    const variable = scope.set.get(identifier.name);
    if (variable) return variable.defs[0] ?? null;
  }
  return null;
}
