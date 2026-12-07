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

/**
 * 会话计划对账的能力门:由引擎能力决定谁消费对账,而不是逐行猜计划归属。
 * 白名单而非黑名单:codex 没有任何自保鲜机制,对账是它唯一的计划提醒;pi
 * 取决于 TodoWrite 是否挂载(工具不在,清单永远无法更新,对账只剩噪音)。
 * claude 引擎自带使用间隔提醒,宿主再对账只会双重催促;acp 的 update_plan
 * 是插件引擎自己的计划上报(宿主未给它注入 TodoWrite),同样不该被对账
 * 催促(Codex review P2)。新引擎 fail-closed:显式加白才参与对账,免得
 * 写了快照却没有对应的轮终收敛与完成守卫。
 */
export function shouldReconcileSessionPlan(
  agentKind: string | null | undefined,
  todoWriteEnabled: boolean,
): boolean {
  // 存量兼容:老库的 codex 时代会话 agent_kind 为 null,沿用旧准入。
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

/**
 * 会话当前计划的对账决策:唯一入口。register(main 发送)/turnRunner(IM 续聊)/
 * session-runner(hook 定时任务)三条发送路径共用——此前 IM 与 hook 仍各自扫
 * 1000 行消息:开关关掉的 pi 会话被指示用未挂载的工具,超窗计划静默漏提醒,
 * 快照语义修正也落不到这两条路(review P2)。读侧门控(引擎+能力)→ canonical
 * 快照 → 扫描兜底,快照语义修正只改这一处。调用方自带 enqueueDurableWrite
 * 排序包装(读排在持久化 FIFO 之后)。
 */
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
      // 已被接受的派发消费过的完成提醒不再重复(review P2)。
      if (snapshot.consumed) return null;
      return { note: buildCompletedPlanGuardNote(), sealedTurnId: snapshot.turnId };
    }
    const openSteps = snapshot.plan
      .filter((item) => item.status !== 'completed')
      .map((item) => item.step);
    if (openSteps.length === 0 && snapshot.state !== 'interrupted') return null;
    return { note: buildPlanReconcileNote({ openSteps, totalSteps: snapshot.plan.length }) };
  }
  // 无快照(如 hook 定时任务的纯扫描会话):沿用纯函数扫描兜底,窗口/归属边界
  // 由写入端与渲染投影同一条判据兜住。
  const rows = await listMessagesForAgentHandoff(sessionId, 1000);
  const summary = summarizeOpenPlan(rows);
  return summary ? { note: buildPlanReconcileNote(summary) } : null;
}
