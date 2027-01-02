const FILE_EDIT_TOOL_NAMES: ReadonlySet<string> = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

export function isFileEditToolName(toolName: string): boolean {
  return FILE_EDIT_TOOL_NAMES.has(toolName);
}

export function editRuleFolder(ruleContent: unknown): string | null {
  if (typeof ruleContent !== 'string') return null;
  const folder = /^\/(\/(?!\/)(?:\\[\\*[\]]|[^\\*?[\]])+)\/\*\*$/.exec(ruleContent)?.[1];
  return folder?.replace(/\\([\\*[\]])/g, '$1') ?? null;
}

export interface SessionPermissionScopeLabels {
  editFolder(path: string): string;
  accessFolder(path: string): string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function describeRule(rule: unknown, labels: SessionPermissionScopeLabels): string | null {
  if (!isRecord(rule)) return null;
  const toolName = typeof rule.toolName === 'string' ? rule.toolName.trim() : '';
  if (!toolName) return null;
  const ruleContent = typeof rule.ruleContent === 'string' ? rule.ruleContent.trim() : '';
  const folder = toolName === 'Edit' ? editRuleFolder(ruleContent) : null;
  if (folder) return labels.editFolder(folder);
  return ruleContent ? `${toolName}(${ruleContent})` : toolName;
}

function describeSuggestion(suggestion: unknown, labels: SessionPermissionScopeLabels): (string | null)[] {
  if (!isRecord(suggestion)) return [null];
  if (suggestion.type === 'addDirectories') {
    if (!Array.isArray(suggestion.directories) || suggestion.directories.length === 0) return [null];
    return suggestion.directories.map((dir) => (typeof dir === 'string' && dir.trim() ? labels.accessFolder(dir) : null));
  }
  if (suggestion.type !== 'addRules' || suggestion.behavior !== 'allow') return [null];
  if (!Array.isArray(suggestion.rules) || suggestion.rules.length === 0) return [null];
  return suggestion.rules.map((rule) => describeRule(rule, labels));
}

export function describeSessionPermissionScope(
  suggestions: readonly unknown[],
  labels: SessionPermissionScopeLabels,
): string[] | null {
  if (!Array.isArray(suggestions)) return null;
  const described = suggestions.flatMap((suggestion) => describeSuggestion(suggestion, labels));
  if (described.length === 0 || described.some((label) => label === null)) return null;
  return [...new Set(described as string[])];
}
