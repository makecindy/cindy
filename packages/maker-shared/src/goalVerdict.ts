const FENCE_OPEN_SUFFIX = /```(?:json|jsonc)?$/i;
const STRICT_GOAL_VERDICT_KEY = /(?:^|[^\\])(?:"goal_status"\s*:\s*"(?:complete|continue|blocked|waiting)"|"goal_setup"\s*:\s*true\b)/;
const GOAL_STATUS_FIELDS = new Set(['goal_status', 'reason', 'refined_objective', 'note']);
const GOAL_SETUP_FIELDS = new Set(['goal_setup', 'ready', 'objective', 'maxTurns', 'budgetTokens', 'noProgressLimit', 'note']);

function hasGoalVerdictKey(inner: string): boolean {
  const lower = inner.toLowerCase();
  return lower.includes('"goal_status"') || lower.includes('"goal_setup"');
}

function stripGoalVerdictBlockWith(content: string, hasVerdictKey: (inner: string) => boolean): string {
  if (
    !content ||
    typeof content !== 'string' ||
    (!content.includes('goal_status') && !content.includes('goal_setup'))
  ) {
    return content;
  }
  const trimmed = content.trimEnd();
  const openBrace = trimmed.lastIndexOf('{');
  if (openBrace < 0) return content;
  const closeBrace = trimmed.indexOf('}', openBrace + 1);
  if (closeBrace < 0) return content;
  const inner = trimmed.slice(openBrace + 1, closeBrace);
  if (!hasVerdictKey(inner)) return content;
  const afterClose = trimmed.slice(closeBrace + 1);
  if (afterClose.endsWith('```') && afterClose.slice(0, -3).trim() === '') {
    const beforeBrace = trimmed.slice(0, openBrace).trimEnd();
    const fenceOpen = FENCE_OPEN_SUFFIX.exec(beforeBrace);
    if (fenceOpen) {
      return beforeBrace.slice(0, fenceOpen.index).trimEnd();
    }
  }
  if (afterClose === '') {
    return trimmed.slice(0, openBrace).trimEnd();
  }
  return content;
}

export function stripGoalVerdictBlock(content: string): string {
  return stripGoalVerdictBlockWith(content, hasGoalVerdictKey);
}

export function stripStrictGoalVerdictBlock(content: string): string {
  return stripGoalVerdictBlockWith(content, (inner) => {
    if (!STRICT_GOAL_VERDICT_KEY.test(inner)) return false;
    let fields: Record<string, unknown>;
    try {
      fields = JSON.parse(`{${inner}}`);
    } catch {
      return true;
    }
    const allowedFields = fields.goal_setup === true ? GOAL_SETUP_FIELDS : GOAL_STATUS_FIELDS;
    return Object.keys(fields).every((field) => allowedFields.has(field));
  });
}
