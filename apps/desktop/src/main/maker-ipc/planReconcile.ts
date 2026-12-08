import {
  findLatestMessageTodoInsertion,
  type MessageRenderSourceMessageLike,
} from '@cindy/maker-shared/message-render';
import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';
import { isCindyTodoWriteEnabled } from '@cindy/maker-core';
import { getDbClient } from '../localDb/client/current.js';
import { readCodexPlanState } from '../localDb/codexPlanState.js';
import { messages, sessions } from '../localDb/schema.js';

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
  if (agentKind === 'acp') return true;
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

export function isForeignEnginePlanSnapshot(
  snapshot: { engine?: string },
  agentKind: string | null | undefined,
): boolean {
  if (typeof agentKind !== 'string' || agentKind === '') return false;
  const engine = typeof snapshot.engine === 'string' && snapshot.engine !== '' ? snapshot.engine : null;
  if (engine === null) return agentKind === 'pi' || agentKind === 'cc';
  return engine !== agentKind;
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
    if (isForeignEnginePlanSnapshot(snapshot, row?.agentKind)) return null;
    if (snapshot.state === 'sealed') {
      if (snapshot.consumed) return null;
      if (!snapshot.plan.every((item) => item.status === 'completed')) return null;
      return { note: buildCompletedPlanGuardNote(), sealedTurnId: snapshot.turnId };
    }
    const openSteps = snapshot.plan
      .filter((item) => item.status !== 'completed')
      .map((item) => item.step);
    if (openSteps.length === 0 && snapshot.state !== 'interrupted') return null;
    return { note: buildPlanReconcileNote({ openSteps, totalSteps: snapshot.plan.length }) };
  }
  const rows = await readRecentPlanRows(sessionId, row?.agentKind);
  const summary = summarizeOpenPlan(rows);
  return summary ? { note: buildPlanReconcileNote(summary) } : null;
}

const PLAN_TOOL_NAMES = ['TodoWrite', 'update_plan', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet'];

export function planRowEngineMatchesSession(
  messageAgentKind: string | null | undefined,
  sessionAgentKind: string | null | undefined,
): boolean {
  if (typeof messageAgentKind !== 'string' || messageAgentKind === '') return true;
  const expected = toMessageAgentKind(sessionAgentKind);
  if (!expected) return true;
  return messageAgentKind === expected;
}

function toMessageAgentKind(sessionAgentKind: string | null | undefined): string | null {
  if (typeof sessionAgentKind !== 'string' || sessionAgentKind === '') return null;
  return sessionAgentKind === 'claude-code' ? 'cc' : sessionAgentKind;
}

async function readRecentPlanRows(
  sessionId: string,
  sessionAgentKind: string | null | undefined,
  pageSize = 200,
  maxPages = 10,
): Promise<PlanReconcileCandidateRow[]> {
  const db = getDbClient().drizzle;
  const expectedEngine = toMessageAgentKind(sessionAgentKind);
  const toolName = sql<string>`json_extract(${messages.content}, '$.toolName')`;
  const collected: Array<{
    clientId: string;
    role: string;
    content: string;
    createdAt: number;
    agentMeta: string | null;
    rowid: number;
  }> = [];
  let cursor: { createdAt: number; rowid: number } | null = null;
  for (let page = 0; page < maxPages; page += 1) {
    const where = and(
      eq(messages.sessionId, sessionId),
      or(
        and(
          eq(messages.role, 'tool_use'),
          sql`${toolName} IN (${sql.join(PLAN_TOOL_NAMES.map((name) => sql`${name}`), sql`, `)})`,
        ),
        eq(messages.role, 'tool_result'),
      ),
      isNull(messages.rewindAt),
      expectedEngine
        ? or(isNull(messages.agentKind), eq(messages.agentKind, expectedEngine))
        : undefined,
      sql`${messages.createdAt} > COALESCE((SELECT ${sessions.clearedAt} FROM ${sessions} WHERE ${sessions.id} = ${sessionId}), 0)`,
      sql`json_valid(${messages.content})`,
      cursor
        ? sql`(${messages.createdAt} < ${cursor.createdAt} OR (${messages.createdAt} = ${cursor.createdAt} AND rowid < ${cursor.rowid}))`
        : undefined,
    );
    const raw = await db
      .select({
        clientId: messages.clientId,
        role: messages.role,
        content: messages.content,
        createdAt: messages.createdAt,
        agentMeta: messages.agentMeta,
        rowid: sql<number>`rowid`,
      })
      .from(messages)
      .where(where)
      .orderBy(desc(messages.createdAt), desc(sql`rowid`))
      .limit(pageSize);
    collected.push(...raw);
    if (raw.length < pageSize) break;
    const tail = raw[raw.length - 1];
    cursor = { createdAt: tail.createdAt, rowid: tail.rowid };
  }
  return collected
    .reverse()
    .map((r): PlanReconcileCandidateRow | null => {
    let content: unknown = r.content;
    try {
      content = JSON.parse(r.content);
    } catch {
    }
    let agentMeta: Record<string, unknown> | null = null;
    if (typeof r.agentMeta === 'string' && r.agentMeta.length > 0) {
      try {
        const parsed: unknown = JSON.parse(r.agentMeta);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          agentMeta = parsed as Record<string, unknown>;
        }
      } catch {
      }
    }
    if (agentMeta?.voiceCall) return null;
    if (agentMeta && (agentMeta.contextRebuild || agentMeta.sessionImport || agentMeta.taskMove)) return null;
    return { clientId: r.clientId, role: r.role, content, createdAt: r.createdAt, agentMeta };
  }).filter((row): row is PlanReconcileCandidateRow => row !== null);
}
