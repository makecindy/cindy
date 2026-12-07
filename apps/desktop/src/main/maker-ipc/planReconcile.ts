import {
  findLatestMessageTodoInsertion,
  type MessageRenderSourceMessageLike,
} from '@cindy/maker-shared/message-render';
import { eq } from 'drizzle-orm';
import { isCindyTodoWriteEnabled } from '@cindy/maker-core';
import { getDbClient } from '../localDb/client/current.js';
import { readCodexPlanState } from '../localDb/codexPlanState.js';
import { listMessagesForAgentHandoff } from '../localDb/agentHandoffHistory.js';
import { sessions } from '../localDb/schema.js';

export interface PlanReconcileCandidateRow {
  clientId: string;
  role: string;
  content: unknown;
  createdAt: number;
  agentMeta?: Record<string, unknown> | null;
}

function toRenderSourceMessage(row: PlanReconcileCandidateRow): MessageRenderSourceMessageLike {
  const content =
    row.content && typeof row.content === 'object' && !Array.isArray(row.content)
      ? (row.content as Record<string, unknown>)
      : null;
  const toolName = typeof content?.toolName === 'string' ? content.toolName : undefined;
  const toolInput = content?.input;
  const toolUseId = typeof content?.toolUseId === 'string' ? content.toolUseId : undefined;
  const meta = row.agentMeta ?? null;
  const parentToolUseId =
    typeof content?.parentToolUseId === 'string' ? content.parentToolUseId : undefined;
  return {
    clientId: row.clientId,
    role: row.role,
    content: row.content,
    createdAt: new Date(row.createdAt).toISOString(),
    ...(meta ? { agentMeta: meta } : {}),
    ...(toolName ? { toolName } : {}),
    ...(toolInput !== undefined ? { toolInput } : {}),
    ...(toolUseId ? { toolUseId } : {}),
    ...(parentToolUseId ? { parentToolUseId } : {}),
    ...(content?.terminalPlanSnapshot === true ? { terminalPlanSnapshot: true } : {}),
    ...(content?.turnCompleted === false ? { turnCompleted: false as const } : {}),
  };
}

export interface OpenPlanSummary {
  openSteps: string[];
  totalSteps: number;
}

export function summarizeOpenPlan(
  rows: readonly PlanReconcileCandidateRow[],
): OpenPlanSummary | null {
  const insertion = findLatestMessageTodoInsertion(rows.map(toRenderSourceMessage));
  if (!insertion) return null;
  if (insertion.sealed === true) return null;
  const openSteps = insertion.todos
    .filter((todo) => todo.status !== 'completed')
    .map((todo) => todo.content);
  if (openSteps.length === 0 && insertion.turnFailed !== true) return null;
  return { openSteps, totalSteps: insertion.todos.length };
}

const MAX_LISTED_STEPS = 6;
const MAX_STEP_TEXT_CHARS = 160;

function clampStepText(step: string): string {
  const collapsed = step.replace(/\s+/gu, ' ').trim();
  return collapsed.length > MAX_STEP_TEXT_CHARS
    ? `${collapsed.slice(0, MAX_STEP_TEXT_CHARS)}…`
    : collapsed;
}

export function buildPlanReconcileNote(summary: OpenPlanSummary): string {
  if (summary.openSteps.length === 0) {
    return [
      '[计划对账]上一轮的计划步骤已全部标记完成,但该轮以失败或中断结束,计划尚未收口。',
      '处理用户消息时顺手确认:若这些工作确已完成,重新提交一次完整的已完成计划把它收口;',
      '若实际未完成或已与当前任务无关,修订条目或用空计划清掉它。不要让它先于用户的问题。',
    '== 对账说明结束,以下是用户的新消息 ==',
    ].join('\n');
  }
  const steps = summary.openSteps
    .slice(0, MAX_LISTED_STEPS)
    .map((step) => `- ${clampStepText(step)}`)
    .join('\n');
  const more =
    summary.openSteps.length > MAX_LISTED_STEPS
      ? `\n(另有 ${summary.openSteps.length - MAX_LISTED_STEPS} 项未列出)`
      : '';
  return [
    '[计划对账]上一轮留有未完成的计划步骤:',
    `${steps}${more}`,
    '处理用户消息时顺手收拾这份计划,不要让它先于用户的问题:若继续这些工作,',
    '推进时更新计划状态;若方向已变,修订条目;若已与当前任务无关,用空计划清掉它。',
    '== 对账说明结束,以下是用户的新消息 ==',
  ].join('\n');
}

export function shouldReconcileSessionPlan(
  agentKind: string | null | undefined,
  todoWriteEnabled: boolean,
): boolean {
  if (agentKind == null) return true;
  if (agentKind === 'codex') return true;
  if (agentKind === 'pi') return todoWriteEnabled;
  return false;
}

export function buildCompletedPlanGuardNote(): string {
  return [
    '[计划状态]上一轮计划已全部完成并收口。',
    '不要因为用户只说“继续”或类似模糊指令就恢复、重开或修改该计划。',
    '若用户没有明确要求重做旧步骤,应说明当前没有未完成计划,并优先处理用户的新消息。',
    '== 状态说明结束,以下是用户的新消息 ==',
  ].join('\n');
}

export interface SessionPlanReconcileDecision {
  note: string;
  sealedTurnId?: string;
}

export async function resolveSessionPlanReconcileDecision(
  sessionId: string,
): Promise<SessionPlanReconcileDecision | null> {
  const [row] = await getDbClient()
    .drizzle.select({ agentKind: sessions.agentKind })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!shouldReconcileSessionPlan(row?.agentKind, isCindyTodoWriteEnabled())) return null;
  const snapshot = await readCodexPlanState(sessionId);
  if (snapshot) {
    if (snapshot.state === 'sealed') {
      if (snapshot.consumed) return null;
      return { note: buildCompletedPlanGuardNote(), sealedTurnId: snapshot.turnId };
    }
    const openSteps = snapshot.plan
      .filter((item) => item.status !== 'completed')
      .map((item) => item.step);
    if (openSteps.length === 0 && snapshot.state !== 'interrupted') return null;
    return { note: buildPlanReconcileNote({ openSteps, totalSteps: snapshot.plan.length }) };
  }
  const rows = await listMessagesForAgentHandoff(sessionId, 1000);
  const summary = summarizeOpenPlan(rows);
  return summary ? { note: buildPlanReconcileNote(summary) } : null;
}
