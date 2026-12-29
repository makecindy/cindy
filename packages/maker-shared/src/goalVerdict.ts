export function isGoalVerdictStatus(value: unknown): value is 'complete' | 'continue' | 'blocked' | 'waiting' {
  return value === 'complete' || value === 'continue' || value === 'blocked' || value === 'waiting';
}

function isGoalBlock(candidate: string): boolean {
  try {
    const block = JSON.parse(candidate);
    return block?.goal_setup === true || isGoalVerdictStatus(block?.goal_status);
  } catch {
    return false;
  }
}

export function stripStoredGoalVerdict(preview: string, source?: string | null): string {
  if (source && source.length > preview.length && source.startsWith(preview)) {
    const body = stripGoalVerdictBlock(source);
    return body.length < preview.length ? body : preview;
  }
  return stripGoalVerdictBlock(preview);
}

export function stripGoalVerdictBlock(content: string): string {
  if (
    !content ||
    typeof content !== 'string' ||
    (!content.includes('goal_status') && !content.includes('goal_setup'))
  ) {
    return content;
  }
  const trimmed = content.trimEnd();
  if (trimmed.endsWith('```')) {
    const fence = trimmed.lastIndexOf('```', trimmed.length - 6);
    if (fence < 0) return content;
    const candidate = trimmed.slice(fence + 3, -3).replace(/^jsonc?/i, '').trim();
    return isGoalBlock(candidate) ? trimmed.slice(0, fence).trimEnd() : content;
  }
  if (!trimmed.endsWith('}')) return content;
  const openBrace = trimmed.lastIndexOf('{');
  return openBrace >= 0 && isGoalBlock(trimmed.slice(openBrace))
    ? trimmed.slice(0, openBrace).trimEnd()
    : content;
}
