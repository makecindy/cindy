import ts from 'typescript';

const CALLBACK_HOOKS = ['useCallback', 'useStableCallback', 'useStableReturningCallback'];

export function callbackExpression(initializer: ts.Expression | undefined): ts.Expression | undefined {
  if (!initializer) return undefined;
  if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) return initializer;
  if (!ts.isCallExpression(initializer) || !ts.isIdentifier(initializer.expression)) return undefined;
  return CALLBACK_HOOKS.includes(initializer.expression.text) ? initializer.arguments[0] : undefined;
}
