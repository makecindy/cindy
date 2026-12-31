const FENCE_OPEN_SUFFIX = /```(?:json|jsonc)?$/i;
const STRICT_GOAL_VERDICT_KEY = /(?:^|[^\\])(?:"goal_status"\s*:\s*"(?:complete|continue|blocked|waiting)"|"goal_setup"\s*:\s*true\b)/;

function hasGoalVerdictKey(inner: string): boolean {
  const lower = inner.toLowerCase();
  return lower.includes('"goal_status"') || lower.includes('"goal_setup"');
}

function findFlatObjectStart(text: string): number {
  let inString = false;
  for (let i = text.length - 2; i >= 0; i--) {
    const char = text[i];
    if (char === '"') {
      const quote = i;
      while (text[i - 1] === '\\') i--;
      if ((quote - i) % 2 === 0) inString = !inString;
    } else if (!inString) {
      if (char === '{') return i;
      if (char === '}') return -1;
    }
  }
  return -1;
}

function findVerdictStart(text: string, mode: 'strict' | 'loose'): number {
  const lastOpen = text.lastIndexOf('{');
  if (lastOpen < 0) return -1;
  const simpleStart = text.indexOf('}', lastOpen + 1) === text.length - 1 ? lastOpen : -1;
  if (mode === 'loose') return simpleStart;

  const start = findFlatObjectStart(text);
  if (start < 0 || start === simpleStart) return simpleStart;
  try {
    JSON.parse(text.slice(start));
    return start;
  } catch {
    return simpleStart;
  }
}

function stripGoalVerdictBlockWith(content: string, mode: 'strict' | 'loose'): string {
  if (
    !content ||
    typeof content !== 'string' ||
    (!content.includes('goal_status') && !content.includes('goal_setup'))
  ) {
    return content;
  }
  const trimmed = content.trimEnd();
  const fenced = trimmed.endsWith('```');
  const text = fenced ? trimmed.slice(0, -3).trimEnd() : trimmed;
  if (!text.endsWith('}')) return content;
  const openBrace = findVerdictStart(text, mode);
  if (openBrace < 0) return content;
  const inner = text.slice(openBrace + 1, -1);
  const hasVerdict = mode === 'strict' ? STRICT_GOAL_VERDICT_KEY.test(inner) : hasGoalVerdictKey(inner);
  if (!hasVerdict) return content;
  const beforeBrace = text.slice(0, openBrace).trimEnd();
  if (!fenced) return beforeBrace;
  const fenceOpen = FENCE_OPEN_SUFFIX.exec(beforeBrace);
  return fenceOpen ? beforeBrace.slice(0, fenceOpen.index).trimEnd() : content;
}

export function stripGoalVerdictBlock(content: string): string {
  return stripGoalVerdictBlockWith(content, 'loose');
}

export function stripStrictGoalVerdictBlock(content: string): string {
  return stripGoalVerdictBlockWith(content, 'strict');
}
