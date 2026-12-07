import { and, desc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';

import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';

import { getDbClient } from './client/current.js';
import { messages, sessions } from './schema.js';

export type CodexPlanLifecycle = 'active' | 'interrupted' | 'sealed';

export interface CodexPlanEntry {
  step: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface CodexPlanStateSnapshot {
  turnId: string;
  plan: CodexPlanEntry[];
  state: CodexPlanLifecycle;
  /**
   * 完成提醒章已被接受的派发消费过。保留内容而非清空快照,是为了让账本重建的
   * 同行守卫(state !== 'active')能识别「这一行的提醒已经给过」,删除/rewind
   * 重放时不再复活重复提醒;新计划(新 turnId)照常覆盖。
   */
  consumed?: boolean;
}

function snapshotJson(snapshot: CodexPlanStateSnapshot): string {
  return JSON.stringify(snapshot);
}

function samePlanTurn(turnId: string) {
  return sql`json_extract(${sessions.codexPlanJson}, '$.turnId') = ${turnId}`;
}

function normalizePlanStatus(value: unknown): CodexPlanEntry['status'] | null {
  return value === 'pending' || value === 'in_progress' || value === 'completed' ? value : null;
}

export function normalizeCodexPlanEntries(value: unknown): CodexPlanEntry[] | null {
  if (!Array.isArray(value)) return null;
  const plan: CodexPlanEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    const status = normalizePlanStatus(row.status);
    if (typeof row.step !== 'string' || !status) return null;
    plan.push({ step: row.step, status });
  }
  return plan;
}

function planTurnId(toolUseId: unknown): string | null {
  if (typeof toolUseId !== 'string' || !toolUseId.startsWith('plan:')) return null;
  const turnId = toolUseId.slice('plan:'.length);
  return turnId.length > 0 ? turnId : null;
}

export interface CodexPlanUpdateData {
  toolUseId?: unknown;
  toolName?: unknown;
  input?: unknown;
}

export function parseCodexPlanUpdate(
  data: CodexPlanUpdateData | null | undefined,
): { turnId: string; plan: CodexPlanEntry[] } | null {
  if (data?.toolName !== 'update_plan') return null;
  const turnId = planTurnId(data.toolUseId);
  if (!turnId || !data.input || typeof data.input !== 'object' || Array.isArray(data.input)) {
    return null;
  }
  const plan = normalizeCodexPlanEntries((data.input as Record<string, unknown>).plan);
  return plan ? { turnId, plan } : null;
}

/**
 * TodoWrite(pi/claude)写入的清单 → 与 codex update_plan 同构的计划更新。
 * turnId 用本次调用的 toolUseId(每次提交完整清单,每次调用即一次权威全量写)。
 */
export function parseTodoWritePlanUpdate(
  data: CodexPlanUpdateData | null | undefined,
): { turnId: string; plan: CodexPlanEntry[] } | null {
  if (data?.toolName !== 'TodoWrite') return null;
  if (typeof data.toolUseId !== 'string' || data.toolUseId.length === 0) return null;
  if (!data.input || typeof data.input !== 'object' || Array.isArray(data.input)) return null;
  const todos = (data.input as Record<string, unknown>).todos;
  if (!Array.isArray(todos)) return null;
  const plan: CodexPlanEntry[] = [];
  for (const item of todos) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    const status = normalizePlanStatus(row.status);
    // 与扩展 normalizeTodos 同口径:空白条目整单拒绝(该调用执行必然失败,
    // 快照不得被未经执行校验的输入覆盖)。
    const content = typeof row.content === 'string' ? row.content.trim() : '';
    if (content.length === 0 || !status) return null;
    plan.push({ step: content, status });
  }
  return plan ? { turnId: data.toolUseId, plan } : null;
}

export interface SessionPlanUpdateMeta {
  parentUuid?: unknown;
}

/**
 * 规范化会话计划快照的统一写入入口:任意引擎(codex update_plan / pi+claude
 * TodoWrite)的主线程计划写都落同一份 codexPlanJson,最新写入胜出,引擎切换
 * 无需读侧门控。子代理行在这里一次性拒绝(子代理流带 parentUuid,主线程
 * tool_use 不写该字段),归属判定只做这一次,读取侧不做启发式重推——
 * 子代理清单混入主任务、长会话窗口截断这类读侧地鼠从结构上消失。
 */
export function parseSessionPlanUpdate(
  data: CodexPlanUpdateData | null | undefined,
  meta?: SessionPlanUpdateMeta | null,
): { turnId: string; plan: CodexPlanEntry[] } | null {
  // 子代理归属复用 maker-shared 的共享判据:只认 SDK tool-parent 形态
  // (toolu_/call_/chatcmpl-tool-/${ToolName}_${n})。legacy Claude 导入把
  // transcript 链边(preceding-user-uuid 这类非 RFC 串)写在同一个
  // agent_meta.parentUuid 键上,按真值一票拒绝会把顶层计划行误判成子代理、
  // 让重建选中更旧的计划或清空(review P2)——与渲染投影 planReconcile 同一
  // 条所有权边界。
  const parentUuid = typeof meta?.parentUuid === 'string' ? meta.parentUuid : '';
  if (parentUuid.length > 0 && isSubagentParentToolUseId(parentUuid)) return null;
  return parseCodexPlanUpdate(data) ?? parseTodoWritePlanUpdate(data);
}

export async function writeCodexPlanUpdate(
  sessionId: string,
  update: { turnId: string; plan: CodexPlanEntry[] },
  lifecycle: CodexPlanLifecycle = 'active',
): Promise<void> {
  const db = getDbClient().drizzle;
  if (update.plan.length === 0) {
    await db
      .update(sessions)
      .set({ codexPlanJson: null })
      .where(eq(sessions.id, sessionId));
    return;
  }
  await db
    .update(sessions)
    .set({ codexPlanJson: snapshotJson({ turnId: update.turnId, plan: update.plan, state: lifecycle }) })
    .where(eq(sessions.id, sessionId));
}

export interface CodexPlanTerminalData {
  cancelled?: unknown;
  plan?: unknown;
  raw?: { id?: unknown; status?: unknown };
}

export function parseCodexPlanTerminal(
  data: CodexPlanTerminalData | null | undefined,
): { turnId: string; plan: CodexPlanEntry[] | null; state: 'interrupted' | 'sealed' } | null {
  const turnId = typeof data?.raw?.id === 'string' && data.raw.id.length > 0 ? data.raw.id : null;
  if (!turnId) return null;
  const plan = data?.plan === undefined || data.plan === null
    ? null
    : normalizeCodexPlanEntries(data.plan);
  const planCompleted = plan !== null && plan.every((item) => item.status === 'completed');
  return {
    turnId,
    plan,
    state:
      data?.cancelled !== true && data?.raw?.status === 'completed' && planCompleted
        ? 'sealed'
        : 'interrupted',
  };
}

export async function writeCodexPlanTerminal(
  sessionId: string,
  terminal: { turnId: string; plan: CodexPlanEntry[] | null; state: 'interrupted' | 'sealed' },
): Promise<void> {
  const db = getDbClient().drizzle;
  if (terminal.plan?.length === 0) {
    await db
      .update(sessions)
      .set({ codexPlanJson: null })
      .where(and(eq(sessions.id, sessionId), samePlanTurn(terminal.turnId)));
    return;
  }
  if (terminal.plan === null) {
    await db
      .update(sessions)
      .set({ codexPlanJson: sql`json_set(${sessions.codexPlanJson}, '$.state', ${terminal.state})` })
      .where(and(eq(sessions.id, sessionId), samePlanTurn(terminal.turnId)));
    return;
  }
  await db
    .update(sessions)
    .set({
      codexPlanJson: snapshotJson({ turnId: terminal.turnId, plan: terminal.plan, state: terminal.state }),
    })
    .where(and(eq(sessions.id, sessionId), samePlanTurn(terminal.turnId)));
}

export async function markCodexPlanInterrupted(
  sessionId: string,
  turnId: string,
): Promise<void> {
  const db = getDbClient().drizzle;
  await db
    .update(sessions)
    .set({ codexPlanJson: sql`json_set(${sessions.codexPlanJson}, '$.state', 'interrupted')` })
    .where(and(eq(sessions.id, sessionId), samePlanTurn(turnId)));
}

export async function readCodexPlanState(
  sessionId: string,
): Promise<CodexPlanStateSnapshot | null> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select({ planJson: sessions.codexPlanJson })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (typeof row?.planJson !== 'string') {
    return null;
  }
  try {
    const snapshot = JSON.parse(row.planJson) as Partial<CodexPlanStateSnapshot>;
    const plan = normalizeCodexPlanEntries(snapshot.plan);
    if (
      typeof snapshot.turnId !== 'string' ||
      (snapshot.state !== 'active' && snapshot.state !== 'interrupted' && snapshot.state !== 'sealed')
    ) {
      return null;
    }
    // consumed 必须透传:读侧(consume 检查、轮终写入)全靠它识别「这一份收口
    // 已经给过」,丢掉会导致完成守卫逐轮重复注入、旧计划被新失败改写复活
    // (Greptile P2 CoP/CoU)。
    return plan
      ? {
          turnId: snapshot.turnId,
          plan,
          state: snapshot.state,
          ...(snapshot.consumed ? { consumed: true } : {}),
        }
      : null;
  } catch {
    return null;
  }
}

/**
 * 账本重算:删除 / rewind 会挖掉计划 tool_use 行,而快照只是这些行的派生物。
 * 不重算的话,已删除的未完成计划会在下一轮对账里反复复活,或反过来把历史里
 * 仍然有效的计划清掉提醒。从 messages 里按时间倒序找最新的存活主线程计划行
 * (rewind 排除、/clear 边界排除、子代理行经 parseSessionPlanUpdate 拒绝),
 * 重放 writeCodexPlanUpdate;没有任何存活计划行则清空快照。
 *
 * 生命周期随行恢复:快照不只是步骤,还有 active/interrupted/sealed——全部步骤
 * 已完成但轮次以失败结束(turnCompleted=false,账本里的 role='error' 行)的计划,
 * 读侧仍要在下轮提醒确认收口;重放若一律写回 active,这份提醒会永久丢失。
 * 可证信号矩阵:计划行之后存有 role='error' → interrupted;有后续行但无 error
 * → 轮次推进且未报错,此时全部步骤已完成 = sealed,仍有未完成步骤 = active
 * (读侧把 sealed 当收口完成的计划跳过,open 步骤误标 sealed 会丢掉后续提醒);
 * 无任何后续行(轮尾被挖) → interrupted,宁可多提醒也不静默丢收口。
 */
export async function rebuildSessionPlanStateFromLedger(sessionId: string): Promise<void> {
  const db = getDbClient().drizzle;
  const current = await readCodexPlanState(sessionId);
  const [session] = await db
    .select({ clearedAt: sessions.clearedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!session) return;
  const clearedAt = typeof session.clearedAt === 'number' ? session.clearedAt : null;
  // 分页 keyset:子代理行在 parseSessionPlanUpdate 被拒后仍占候选名额,固定
  // LIMIT 会让超量子代理行把真正的顶层计划挡在窗外(code review P2),因此
  // 逐页向后找,直到命中顶层计划行或耗尽。
  let cursor: { createdAt: number; rowid: number } | null = null;
  type PlanCandidateRow = {
    content: string;
    agentMeta: string | null;
    createdAt: number;
    rowid: number;
  };
  for (;;) {
    const rows: PlanCandidateRow[] = await db
      .select({
        content: messages.content,
        agentMeta: messages.agentMeta,
        createdAt: messages.createdAt,
        rowid: sql<number>`rowid`,
      })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, sessionId),
          eq(messages.role, 'tool_use'),
          isNull(messages.rewindAt),
          ...(clearedAt !== null ? [gt(messages.createdAt, clearedAt)] : []),
          // 快路径:只捞计划工具行,避免在长会话上展开全部 tool_use。
          sql`json_valid(${messages.content}) AND json_extract(${messages.content}, '$.toolName') IN ('TodoWrite','update_plan')`,
          ...(cursor
            ? [
                or(
                  lt(messages.createdAt, cursor.createdAt),
                  and(eq(messages.createdAt, cursor.createdAt), sql`rowid < ${cursor.rowid}`),
                ),
              ]
            : []),
        ),
      )
      // 同毫秒写入序由 rowid 保持(见 schema idxCreatedAtId 注释)。
      .orderBy(desc(messages.createdAt), sql`rowid DESC`)
      .limit(200);
    if (rows.length === 0) break;
    for (const row of rows) {
    let data: CodexPlanUpdateData | undefined;
    let meta: SessionPlanUpdateMeta | null = null;
    try {
      const parsed = JSON.parse(row.content) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        data = parsed as CodexPlanUpdateData;
      }
      if (typeof row.agentMeta === 'string' && row.agentMeta.length > 0) {
        const parsedMeta = JSON.parse(row.agentMeta) as unknown;
        if (parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta)) {
          const parentUuid = (parsedMeta as Record<string, unknown>).parentUuid;
          meta = { parentUuid };
        }
      }
    } catch {
      data = undefined;
    }
    const update = parseSessionPlanUpdate(data, meta);
    if (!update) continue;
    // 快照已来自这行且带真实轮终事件写的终态(interrupted/sealed)时,那比任何
    // 账本推断都权威,保持不动;只在 active(写入后轮终未落/上次重建)时按标记重推。
    if (current?.turnId === update.turnId && current.state !== 'active') return;
    await writeCodexPlanUpdate(
      sessionId,
      update,
      await derivePlanLifecycle(db, sessionId, row, clearedAt, planFullyCompleted(update.plan)),
    );
    return;
  }
    const last: PlanCandidateRow = rows[rows.length - 1]!;
    cursor = { createdAt: last.createdAt, rowid: last.rowid };
    if (rows.length < 200) break;
  }
  if (current) await writeCodexPlanUpdate(sessionId, { turnId: '', plan: [] });
}

function planFullyCompleted(plan: CodexPlanEntry[]): boolean {
  return plan.length > 0 && plan.every((entry) => entry.status === 'completed');
}

/**
 * 按上文矩阵从计划行之后的存活行推导生命周期(见 rebuild 函数注释)。
 * sealed 只属于全部完成的计划:有未完成步骤的计划即使轮次正常推进,也保持
 * active 让下一轮对账继续提醒,否则读侧会把它当收口完成的计划跳过(code
 * review P2:open steps + normal tail 误标 sealed)。
 */
async function derivePlanLifecycle(
  db: ReturnType<typeof getDbClient>['drizzle'],
  sessionId: string,
  planRow: { createdAt: number; rowid: number },
  clearedAt: number | null,
  planCompleted: boolean,
): Promise<CodexPlanLifecycle> {
  // 失败印记可能落在尾部任意深度(review P2):固定 LIMIT 会让 200 行外的
  // terminal error 被漏看,全完成计划被误封成 sealed,下一轮拿到收口卫门而非
  // 失败确认。光标分页翻尾部,error 优先于接管;上限 10 页 × 200 行,残界:
  // 更深的尾部属于早已被后续轮次覆盖的历史,不再追(真实场景里那些行本身
  // 就会被删除重写波及)。
  let cursor: { createdAt: number; rowid: number } | null = null;
  let sawTail = false;
  for (let page = 0; page < 10; page++) {
    const afterCondition = and(
      eq(messages.sessionId, sessionId),
      isNull(messages.rewindAt),
      or(
        gt(messages.createdAt, planRow.createdAt),
        and(eq(messages.createdAt, planRow.createdAt), sql`rowid > ${planRow.rowid}`),
      ),
      ...(clearedAt !== null ? [gt(messages.createdAt, clearedAt)] : []),
      ...(cursor
        ? [
            or(
              lt(messages.createdAt, cursor.createdAt),
              and(eq(messages.createdAt, cursor.createdAt), sql`rowid < ${cursor.rowid}`),
            ),
          ]
        : []),
    );
    const afterRows = await db
      .select({ role: messages.role, createdAt: messages.createdAt, rowid: sql<number>`rowid` })
      .from(messages)
      .where(afterCondition)
      .orderBy(desc(messages.createdAt), sql`rowid DESC`)
      .limit(200);
    if (afterRows.length === 0) break;
    sawTail = true;
    if (afterRows.some((entry) => entry.role === 'error')) return 'interrupted';
    const last = afterRows[afterRows.length - 1]!;
    cursor = { createdAt: last.createdAt, rowid: last.rowid };
    if (afterRows.length < 200) break;
  }
  // 无任何尾部 = 计划行就是最后存活行,它所在的轮还没走到终态(轮终事件会在
  // 之后补写 interrupted/sealed)——重建时宁可按 interrupted 多提醒。
  if (!sawTail) return 'interrupted';
  return planCompleted ? 'sealed' : 'active';
}

export async function clearSealedCodexPlanState(
  sessionId: string,
  turnId: string,
): Promise<void> {
  const db = getDbClient().drizzle;
  // 消费不置空:置空会让删除/rewind 触发的账本重建把这份完成计划重放回快照,
  // 已给过的提醒反复复活。写成 consumed 标记,重建守卫(同 turnId 且非 active)
  // 命中后原样保留;读侧看到 consumed 的 sealed 直接跳过。
  const [snapshot] = await db
    .select({ planJson: sessions.codexPlanJson })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (typeof snapshot?.planJson !== 'string') return;
  let parsed: CodexPlanStateSnapshot;
  try {
    const candidate = JSON.parse(snapshot.planJson) as Partial<CodexPlanStateSnapshot>;
    if (
      candidate.turnId !== turnId ||
      candidate.state !== 'sealed' ||
      !Array.isArray(candidate.plan)
    ) {
      return;
    }
    parsed = { turnId: candidate.turnId, plan: candidate.plan as CodexPlanEntry[], state: 'sealed', consumed: true };
  } catch {
    return;
  }
  await db
    .update(sessions)
    .set({ codexPlanJson: snapshotJson(parsed) })
    .where(
      and(
        eq(sessions.id, sessionId),
        samePlanTurn(turnId),
        sql`json_extract(${sessions.codexPlanJson}, '$.state') = 'sealed'`,
        sql`json_extract(${sessions.codexPlanJson}, '$.consumed') IS NOT 1`,
      ),
    );
}
