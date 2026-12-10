import {
  findLatestMessageTodoInsertion,
  type MessageRenderSourceMessageLike,
} from '@cindy/maker-shared/message-render';

export interface PlanReconcileCandidateRow {
  clientId: string;
  role: string;
  content: unknown;
  createdAt: number;
  agentMeta?: Record<string, unknown> | null;
  toolUseId?: string | null;
}

function toRenderSourceMessage(row: PlanReconcileCandidateRow): MessageRenderSourceMessageLike {
  const content =
    row.content && typeof row.content === 'object' && !Array.isArray(row.content)
      ? (row.content as Record<string, unknown>)
      : null;
  const toolName = typeof content?.toolName === 'string' ? content.toolName : undefined;
  const toolInput = content?.input;
  const toolUseId =
    typeof row.toolUseId === 'string' && row.toolUseId.length > 0
      ? row.toolUseId
      : typeof content?.toolUseId === 'string' && content.toolUseId.length > 0
        ? content.toolUseId
        : undefined;
  const meta = row.agentMeta ?? null;
  const parentToolUseId =
    typeof content?.parentToolUseId === 'string' ? content.parentToolUseId : undefined;
  const looksLikeTaskRecordPayload =
    content !== null &&
    ('tasks' in content ||
      'task' in content ||
      'id' in content ||
      'taskId' in content ||
      'task_id' in content);
  const normalizedContent =
    row.role === 'tool_result' &&
    content !== null &&
    (looksLikeTaskRecordPayload ||
      (typeof content.content !== 'string' &&
        typeof content.result !== 'string' &&
        typeof content.text !== 'string'))
      ? JSON.stringify(row.content)
      : row.content;
  return {
    clientId: row.clientId,
    role: row.role,
    content: normalizedContent,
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

export function toPlanSourceMessages(
  rows: readonly PlanReconcileCandidateRow[],
): MessageRenderSourceMessageLike[] {
  return rows.map(toRenderSourceMessage);
}

export function summarizeOpenPlan(
  rows: readonly PlanReconcileCandidateRow[],
): OpenPlanSummary | null {
  const insertion = findLatestMessageTodoInsertion(toPlanSourceMessages(rows));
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

export function buildCompletedPlanGuardNote(): string {
  return [
    '[计划状态]上一轮计划已全部完成并收口。',
    '不要因为用户只说“继续”或类似模糊指令就恢复、重开或修改该计划。',
    '若用户没有明确要求重做旧步骤,应说明当前没有未完成计划,并优先处理用户的新消息。',
    '== 状态说明结束,以下是用户的新消息 ==',
  ].join('\n');
}
