import { eq } from 'drizzle-orm';

import { stripGoalVerdictBlock } from '@cindy/maker-shared/goal-verdict';

import { getDbClient } from '../localDb/client/current.js';
import { latestNonEmptyMessageText } from '../localDb/latestMessageText.js';
import { sessionGoals } from '../localDb/schema.js';

function trailingFenceBody(text: string): string | null {
  const trimmed = text.trimEnd();
  if (!trimmed.endsWith('```')) return null;
  const body = trimmed.slice(0, -3);
  const open = body.lastIndexOf('```');
  if (open < 0) return null;
  return body.slice(open + 3).replace(/^(?:jsonc?)?\s*/i, '');
}

function isGoalProtocolObject(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      ('goal_status' in parsed || 'goal_setup' in parsed)
    );
  } catch {
    return false;
  }
}

export function hasTrailingGoalVerdictBlock(text: string): boolean {
  if (text === '') return false;
  const fenced = trailingFenceBody(text);
  if (fenced !== null && isGoalProtocolObject(fenced)) return true;
  return stripGoalVerdictBlock(text) !== text;
}

export interface GoalContinuationState {
  status: string;
  usageResetAt: number | null;
}

function goalStillContinues(goal: GoalContinuationState | null): boolean {
  if (!goal) return false;
  return goal.status === 'active' || (goal.status === 'usageLimited' && goal.usageResetAt != null);
}

export function shouldPrependGoalInactiveNote(input: {
  goal: GoalContinuationState | null;
  latestAssistantText: string;
}): boolean {
  return !goalStillContinues(input.goal) && hasTrailingGoalVerdictBlock(input.latestAssistantText);
}

export function buildGoalInactiveNote(): string {
  return [
    '[目标状态]本任务当前没有运行中的目标,之前回复末尾的 goal_status 裁决块只属于目标模式。',
    '本轮回复末尾不要再输出 goal_status 裁决块。',
    '这一轮结束后不会因目标模式被自动唤起继续:可以说明仍在后台运行的进程,但不要承诺会自己接着推进;',
    '需要持续推进时,建议用户开启目标模式或设置自动任务。',
    '== 状态说明结束,以下是用户的新消息 ==',
  ].join('\n');
}

export async function peekGoalInactiveNote(sessionId: string): Promise<string | null> {
  const [goalRows, latestAssistantText] = await Promise.all([
    getDbClient()
      .drizzle.select({ status: sessionGoals.status, usageResetAt: sessionGoals.usageResetAt })
      .from(sessionGoals)
      .where(eq(sessionGoals.sessionId, sessionId))
      .limit(1),
    latestNonEmptyMessageText(sessionId, 'assistant'),
  ]);
  return shouldPrependGoalInactiveNote({
    goal: goalRows[0] ?? null,
    latestAssistantText,
  })
    ? buildGoalInactiveNote()
    : null;
}
