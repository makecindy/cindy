function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function describeRule(rule: unknown): string | null {
  if (!isRecord(rule)) return null;
  const toolName = typeof rule.toolName === 'string' ? rule.toolName.trim() : '';
  if (!toolName) return null;
  const ruleContent = typeof rule.ruleContent === 'string' ? rule.ruleContent.trim() : '';
  return ruleContent ? `${toolName}(${ruleContent})` : toolName;
}

export function describeSessionPermissionScope(suggestions: readonly unknown[]): string[] | null {
  if (!Array.isArray(suggestions)) return null;
  const labels: string[] = [];
  for (const suggestion of suggestions) {
    if (!isRecord(suggestion)) return null;
    if (suggestion.type !== 'addRules') return null;
    if (suggestion.behavior !== 'allow') return null;
    if (!Array.isArray(suggestion.rules) || suggestion.rules.length === 0) return null;
    for (const rule of suggestion.rules) {
      const label = describeRule(rule);
      if (!label) return null;
      if (!labels.includes(label)) labels.push(label);
    }
  }
  return labels.length > 0 ? labels : null;
}
