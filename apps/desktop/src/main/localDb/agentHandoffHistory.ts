import { and, eq, gt, lt, gte, desc, isNull, or, inArray, sql } from 'drizzle-orm';
import { getDbClient } from './client/current.js';
import { messages, sessions } from './schema.js';

const messageRowid = sql<number>`rowid`;

/**
 * Only parse JSON-looking `user` content strings when they match a real persisted
 * structured payload (`{text,...}`, `{orcaSource,content}`, or SDK content blocks).
 * Plain text replies like `{"ok":true}` or `[1,2]` stored verbatim must stay strings.
 */
function isStructuredPersistedUserContent(value: unknown): boolean {
  if (Array.isArray(value)) {
    return (
      value.length > 0 &&
      value.every(
        (block) =>
          block !== null &&
          typeof block === 'object' &&
          !Array.isArray(block) &&
          typeof (block as { type?: unknown }).type === 'string',
      )
    );
  }
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (typeof record.text === 'string') return true;
  return (
    (record.orcaSource === 'lead' || record.orcaSource === 'worker') &&
    typeof record.content === 'string'
  );
}

/**
 * session-agent-switch:读取交接素材——本会话未被 rewind、晚于 /clear 边界的
 * 最近 limit 行(时间正序返回),只取交接需要的最小投影；null 读取边界内完整历史。
 *
 * `after`(Phase 2 增量交接):只取严格晚于该水位线(createdAt + rowid 决序,
 * 与 findPendingAgentHandoff 同 tie-break 口径)的行——即目标引擎停泊
 * 边界行之后、它"离开期间"的进展。
 */
export async function listMessagesForAgentHandoff(
  sessionId: string,
  limit: number | null = 400,
  after?: HistoryCursor,
  role?: HistoryRole,
  before?: HistoryCursor,
) {
  return (await readHistoryPage(sessionId, { limit, role, after, before })).messages;
}

/** 与 planReconcile 的 PlanReconcileCandidateRow 同构的最小行形状。 */
export interface TodoWriteReconcileRow {
  clientId: string;
  role: string;
  content: Record<string, unknown>;
  createdAt: number;
}

/**
 * Pi 计划对账(peekPlanReconcileNote 兜底)专用:直接取本会话最新一条
 * TodoWrite tool_use 行。TodoWrite 每次提交完整清单,单行自含计划全貌,
 * 无需回放历史——按 1000 行窗口扫描会把较早的建单行截掉,长会话里未完成
 * 计划会被静默遗忘(Codex #15830 P2)。/clear 边界与 rewind 口径与
 * readHistoryPage 一致。
 */
export async function findLatestTodoWriteRowForReconcile(
  sessionId: string,
): Promise<TodoWriteReconcileRow | null> {
  const db = getDbClient().drizzle;
  const [sessRow] = await db
    .select({ clearedAt: sessions.clearedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (sessRow === undefined) return null;
  const [row] = await db
    .select({
      rowid: messageRowid,
      clientId: messages.clientId,
      role: messages.role,
      content: messages.content,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.role, 'tool_use'),
        isNull(messages.rewindAt),
        sessRow.clearedAt === null ? undefined : gt(messages.createdAt, sessRow.clearedAt),
        // 持久化 tool_use 行的 content 即 parseMessageToolUse 的载荷,toolName 在顶层。
        sql`json_valid(${messages.content}) AND json_extract(${messages.content}, '$.toolName') = 'TodoWrite'`,
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(1);
  if (!row) return null;
  let content: unknown;
  try {
    content = JSON.parse(row.content);
  } catch {
    return null;
  }
  if (!content || typeof content !== 'object' || Array.isArray(content)) return null;
  return {
    clientId: row.clientId,
    role: row.role,
    content: content as Record<string, unknown>,
    createdAt: row.createdAt,
  };
}

type HistoryCursor = { createdAt: number; rowid: number };
type HistoryRole = 'user' | 'authorization' | 'replay';

export function readAutoReviewHistoryPage(sessionId: string) {
  return readHistoryPage(sessionId, { limit: 400, role: 'authorization', detectTruncation: true });
}

async function readHistoryPage(
  sessionId: string,
  { limit, role, after, before, detectTruncation }: {
    limit: number | null; role?: HistoryRole; after?: HistoryCursor; before?: HistoryCursor; detectTruncation?: boolean;
  },
) {
  const db = getDbClient().drizzle;
  const [sessRow] = await db
    .select({ clearedAt: sessions.clearedAt, source: sessions.source, createdAt: sessions.createdAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  const clearedAt = sessRow?.clearedAt ?? null;
  const afterClear = clearedAt === null ? undefined : gt(messages.createdAt, clearedAt);
  const afterWatermark =
    after === undefined
      ? undefined
      : or(
          gt(messages.createdAt, after.createdAt),
          and(eq(messages.createdAt, after.createdAt), gt(messageRowid, after.rowid)),
        );
  // Bound authorization history by answer acceptance, not the earlier question time.
  const authorityTime = sql<number>`CASE WHEN ${messages.role} IN ('ask_user', 'plan_review')
    AND json_valid(${messages.agentMeta}) THEN CASE
      WHEN json_type(${messages.agentMeta}, '$.autoReviewUserText.acceptedAt') IN ('integer', 'real')
      AND json_type(${messages.agentMeta}, '$.autoReviewUserText.text') = 'text'
      THEN json_extract(${messages.agentMeta}, '$.autoReviewUserText.acceptedAt')
      ELSE ${messages.createdAt} END ELSE ${messages.createdAt} END`;
  // Scheduled executions are not owner messages. Exclude them before LIMIT so
  // a long-running heartbeat cannot push its authorizing request out of history.
  // Empty human receipts can reset resource authorization; only protected typed continuations are skipped.
  // Keep malformed/unknown rows: restoration must still invalidate ambiguous consent.
  const notScheduledExecution = sql`CASE WHEN ${messages.role} = 'user'
    AND json_valid(${messages.agentMeta}) THEN CASE
      WHEN json_extract(${messages.agentMeta}, '$.autoReviewUserText.kind') IN ('scheduled-continuation', 'delegated-continuation')
      THEN 0 ELSE 1 END ELSE 1 END`;
  const query = db
    .select({
      rowid: messageRowid,
      clientId: messages.clientId,
      role: messages.role,
      content: messages.content,
      createdAt: messages.createdAt,
      agentMeta: messages.agentMeta,
      toolUseId: messages.toolUseId,
    })
    .from(messages)
    .where(
      and(eq(messages.sessionId, sessionId), isNull(messages.rewindAt), afterClear, afterWatermark,
        before && or(lt(messages.createdAt, before.createdAt),
          and(eq(messages.createdAt, before.createdAt), lt(messageRowid, before.rowid))),
        // A copied parent instruction is context, never authorization for a side task.
        role === 'authorization' && sessRow?.source === 'side-chat' ? gte(messages.createdAt, sessRow.createdAt) : undefined,
        role === 'authorization' ? and(inArray(messages.role, ['user', 'ask_user', 'plan_review']), notScheduledExecution)
          : role === 'replay'
            ? inArray(messages.role, ['user', 'assistant', 'thinking', 'tool_use', 'tool_result', 'error', 'ask_user', 'plan_review'])
            : role ? eq(messages.role, role) : undefined),
    )
    .orderBy(desc(role === 'authorization' ? authorityTime : messages.createdAt), desc(messageRowid));
  const rows = await (limit === null ? query : query.limit(detectTruncation ? limit + 1 : limit));
  const complete = limit === null || rows.length <= limit;
  if (!complete) rows.pop();
  const page = rows.reverse()
    .map((r) => {
      let agentMeta: Record<string, unknown> | null = null;
      if (r.agentMeta) {
        try {
          const parsed: unknown = JSON.parse(r.agentMeta);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            agentMeta = parsed as Record<string, unknown>;
          }
        } catch {
          // 非法 JSON 视为无 meta
        }
      }
      if (agentMeta?.voiceCall) return null;
      if (agentMeta && typeof agentMeta.contextRebuild === 'object' && agentMeta.contextRebuild) {
        return null;
      }
      // 任务导入的时间线标记只用于显示。
      if (agentMeta && typeof agentMeta.sessionImport === 'object' && agentMeta.sessionImport) {
        return null;
      }
      let content: unknown = r.content;
      if (r.role !== 'user') {
        try {
          content = JSON.parse(r.content);
        } catch {
          // 与 messageToCamel 同口径:非法 JSON 保留原字符串
        }
      } else {
        const isVerbatimReceiptText =
          typeof agentMeta?.autoReviewUserText === 'string' &&
          r.content === agentMeta.autoReviewUserText;
        const trimmedContent = typeof r.content === 'string' ? r.content.trimStart() : '';
        if (!isVerbatimReceiptText && (trimmedContent.startsWith('{') || trimmedContent.startsWith('['))) {
          try {
            const parsed: unknown = JSON.parse(r.content);
            if (isStructuredPersistedUserContent(parsed)) {
              content = parsed;
            }
          } catch {
            // 与 messageToCamel 同口径:非法 JSON 保留原字符串
          }
        }
      }
      return {
        clientId: r.clientId,
        role: r.role,
        content,
        createdAt: r.createdAt,
        agentMeta,
        toolUseId: r.toolUseId ?? null,
      };
    })
    .filter((row): row is NonNullable<typeof row> => row !== null);
  return { messages: page, complete };
}
