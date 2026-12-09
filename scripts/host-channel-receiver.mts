import ts from 'typescript';

type Scope = 'global' | 'window' | undefined;

export function isReceiverWrapper(node: ts.Node): node is ts.ParenthesizedExpression | ts.NonNullExpression | ts.SatisfiesExpression {
  return ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node);
}

export function receiverUse(value: ts.Expression): ts.Expression {
  for (;;) {
    const parent = value.parent;
    if (isReceiverWrapper(parent) || (ts.isConditionalExpression(parent)
      && (value === parent.whenTrue || value === parent.whenFalse))) value = parent;
    else return value;
  }
}

export function receiverScope(receiver: ts.Expression, classify: (value: ts.Expression) => Scope): Scope {
  if (isReceiverWrapper(receiver)) return receiverScope(receiver.expression, classify);
  if (!ts.isConditionalExpression(receiver)) return classify(receiver);
  const left = receiverScope(receiver.whenTrue, classify);
  if (left === 'global') return left;
  return receiverScope(receiver.whenFalse, classify) ?? left;
}

export function hasDynamicRegistration(
  receiver: ts.Expression,
  index: ts.Expression,
  checker: ts.TypeChecker,
  methods: ReadonlyMap<string, string>,
  classify: (value: ts.Expression, method: string) => Scope,
): boolean {
  const type = checker.getTypeAtLocation(index);
  const constrained = checker.getBaseConstraintOfType(type) ?? type;
  const parts = constrained.isUnion() ? constrained.types : [constrained];
  for (const key of methods.keys()) {
    const possible = parts.some(part => part.isStringLiteral() ? part.value === key
      : !(part.flags & (ts.TypeFlags.NumberLike | ts.TypeFlags.ESSymbolLike | ts.TypeFlags.Never)));
    if (possible && classify(receiver, key)) return true;
  }
  return false;
}
