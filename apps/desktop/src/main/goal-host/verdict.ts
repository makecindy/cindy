export type GoalVerdictStatus = 'complete' | 'continue' | 'blocked' | 'waiting';

export interface GoalVerdict {
  status: GoalVerdictStatus;
  reason: string;
  refinedObjective?: string;
}

const VALID_STATUS = new Set<GoalVerdictStatus>(['complete', 'continue', 'blocked', 'waiting']);

function extractFencedBlocks(text: string): string[] {
  const blocks: string[] = [];
  const re = /```(?:json|jsonc)?\s*([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[1] != null) blocks.push(m[1].trim());
  }
  return blocks;
}

function tryParseVerdict(candidate: string): GoalVerdict | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;
  const status = obj.goal_status;
  if (typeof status !== 'string' || !VALID_STATUS.has(status as GoalVerdictStatus)) {
    return null;
  }
  const reason = typeof obj.reason === 'string' ? obj.reason.trim() : '';
  const refinedRaw = typeof obj.refined_objective === 'string' ? obj.refined_objective.trim() : '';
  const refinedObjective = refinedRaw !== '' ? refinedRaw : undefined;
  return { status: status as GoalVerdictStatus, reason, ...(refinedObjective ? { refinedObjective } : {}) };
}

export function parseVerdict(finalText: string | null | undefined): GoalVerdict | null {
  if (!finalText || typeof finalText !== 'string') return null;

  const fenced = extractFencedBlocks(finalText);
  let last: GoalVerdict | null = null;
  for (const block of fenced) {
    const v = tryParseVerdict(block);
    if (v) last = v;
  }
  if (last) return last;

  const bareRe = /\{[^{}]*"goal_status"[^{}]*\}/gi;
  let m: RegExpExecArray | null;
  let lastBare: GoalVerdict | null = null;
  while ((m = bareRe.exec(finalText)) !== null) {
    const v = tryParseVerdict(m[0]);
    if (v) lastBare = v;
  }
  return lastBare;
}
