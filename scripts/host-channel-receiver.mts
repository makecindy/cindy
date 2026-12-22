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

function hasUnresolvedPatternInput(type: ts.Type): boolean {
  if (type.isUnionOrIntersection()) return type.types.some(hasUnresolvedPatternInput);
  if (type.flags & ts.TypeFlags.TemplateLiteral) return (type as ts.TemplateLiteralType).types.some(hasUnresolvedPatternInput);
  if (type.flags & ts.TypeFlags.StringMapping) return hasUnresolvedPatternInput((type as ts.StringMappingType).type);
  return !!(type.flags & (ts.TypeFlags.InstantiableNonPrimitive | ts.TypeFlags.Index));
}

function couldMatchRegistrationKey(type: ts.Type, key: string, checker: ts.TypeChecker): boolean {
  if (type.isUnion()) return type.types.some(part => couldMatchRegistrationKey(part, key, checker));
  if (type.isStringLiteral()) return type.value === key;
  if (type.flags & (ts.TypeFlags.TemplateLiteral | ts.TypeFlags.StringMapping)) {
    if (!hasUnresolvedPatternInput(type)) return checker.isTypeAssignableTo(checker.getStringLiteralType(key), type);
    const constraint = checker.getBaseConstraintOfType(type);
    return !constraint || hasUnresolvedPatternInput(constraint) || couldMatchRegistrationKey(constraint, key, checker);
  }
  const constraint = checker.getBaseConstraintOfType(type);
  if (constraint && constraint !== type) return couldMatchRegistrationKey(constraint, key, checker);
  return !(type.flags & (ts.TypeFlags.NumberLike | ts.TypeFlags.ESSymbolLike | ts.TypeFlags.Never));
}

export function hasDynamicRegistration(
  receiver: ts.Expression,
  index: ts.Expression,
  checker: ts.TypeChecker,
  methods: ReadonlyMap<string, string>,
  classify: (value: ts.Expression, method: string) => Scope,
): boolean {
  const type = checker.getTypeAtLocation(index);
  for (const key of methods.keys()) {
    if (couldMatchRegistrationKey(type, key, checker) && classify(receiver, key)) return true;
  }
  return false;
}
