import { and, eq, gt, lt, gte, desc, isNull, or, inArray, sql } from 'drizzle-orm';
import { ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX } from '@cindy/maker-shared/interaction';
import type { DbClient } from './client/DbClient.js';
import { getDbClient } from './client/current.js';
import { messages, orcaTeams, orcaWorkers, sessions } from './schema.js';

const messageRowid = sql<number>`rowid`;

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

export interface AgentHandoffHistoryRow {
  rowid?: number;
  inheritedFromLead?: true;
  refusedTurnStart?: HistoryCursor;
  clientId: string;
  role: (typeof messages.$inferSelect)['role'];
  content: unknown;
  createdAt: number;
  agentMeta: Record<string, unknown> | null;
  toolUseId: string | null;
}

export async function listMessagesForAgentHandoff(
  sessionId: string,
  limit: number | null = 400,
  after?: HistoryCursor,
  role?: HistoryRole,
  before?: HistoryCursor,
  client?: DbClient,
): Promise<AgentHandoffHistoryRow[]> {
  return (await readHistoryPage(sessionId, { limit, role, after, before, client })).messages;
}

export type HistoryCursor = { createdAt: number; rowid: number };
export type HistoryRole = 'user' | 'authorization' | 'replay';

export function readAgentHandoffHistoryPage(
  sessionId: string,
  options: {
    limit: number | null;
    role?: HistoryRole;
    after?: HistoryCursor;
    before?: HistoryCursor;
    detectTruncation?: boolean;
    client?: DbClient;
  },
): Promise<{ messages: AgentHandoffHistoryRow[]; complete: boolean; overflowCursor?: HistoryCursor }> {
  return readHistoryPage(sessionId, options);
}

function parseRawHistoryRow(r: {
  rowid: number;
  clientId: string;
  role: (typeof messages.$inferSelect)['role'];
  content: string;
  createdAt: number;
  agentMeta: string | null;
  toolUseId: string | null;
}): AgentHandoffHistoryRow | null {
  let agentMeta: Record<string, unknown> | null = null;
  if (r.agentMeta) {
    try {
      const parsed: unknown = JSON.parse(r.agentMeta);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        agentMeta = parsed as Record<string, unknown>;
      }
    } catch {
    }
  }
  if (agentMeta?.voiceCall) return null;
  if (agentMeta && typeof agentMeta.contextRebuild === 'object' && agentMeta.contextRebuild) {
    return null;
  }
  if (agentMeta && typeof agentMeta.sessionImport === 'object' && agentMeta.sessionImport) {
    return null;
  }
  if (agentMeta && typeof agentMeta.taskMove === 'object' && agentMeta.taskMove) return null;
  let content: unknown = r.content;
  if (r.role !== 'user') {
    try {
      content = JSON.parse(r.content);
    } catch {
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
      }
    }
  }
  return {
    rowid: r.rowid,
    clientId: r.clientId,
    role: r.role,
    content,
    createdAt: r.createdAt,
    agentMeta,
    toolUseId: r.toolUseId ?? null,
  };
}

function isInterruptedDelegatedMeta(agentMeta: Record<string, unknown> | null): boolean {
  const receipt = agentMeta?.autoReviewUserText;
  return Boolean(
    receipt &&
    typeof receipt === 'object' &&
    !Array.isArray(receipt) &&
    (receipt as Record<string, unknown>).kind === 'delegated-continuation' &&
    (receipt as Record<string, unknown>).interrupted === true,
  );
}

async function readLatestTurnStartMetadata(
  sessionId: string,
): Promise<{ latestTurnStart?: AgentHandoffHistoryRow; activeTurnInterrupted?: boolean }> {
  const db = getDbClient().drizzle;
  const [sessRow] = await db
    .select({ clearedAt: sessions.clearedAt, source: sessions.source, createdAt: sessions.createdAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  const clearedAt = sessRow?.clearedAt ?? null;
  const afterClear = clearedAt === null ? undefined : gt(messages.createdAt, clearedAt);
  const baseScope = and(
    eq(messages.sessionId, sessionId),
    eq(messages.role, 'user'),
    isNull(messages.rewindAt),
    afterClear,
    sessRow?.source === 'side-chat' ? gte(messages.createdAt, sessRow.createdAt) : undefined,
    sql`(NOT json_valid(${messages.agentMeta}) OR (
      COALESCE(json_extract(${messages.agentMeta}, '$.delivery'), '') != 'steer'
      AND COALESCE(json_extract(${messages.agentMeta}, '$.autoResume'), 0) != 1
      AND json_type(${messages.agentMeta}, '$.contextRebuild') IS NULL
      AND COALESCE(json_extract(${messages.agentMeta}, '$.voiceCall'), 0) != 1
      AND json_type(${messages.agentMeta}, '$.sessionImport') IS NULL
      AND json_type(${messages.agentMeta}, '$.taskMove') IS NULL
    ))`,
  );
  const selectCols = {
    rowid: messageRowid,
    clientId: messages.clientId,
    role: messages.role,
    content: messages.content,
    createdAt: messages.createdAt,
    agentMeta: messages.agentMeta,
    toolUseId: messages.toolUseId,
  };
  const [latestRaw] = await db
    .select(selectCols)
    .from(messages)
    .where(baseScope)
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(1);
  if (!latestRaw) return {};
  const latest = parseRawHistoryRow(latestRaw);
  if (!latest) return {};
  if (!isInterruptedDelegatedMeta(latest.agentMeta)) {
    return { latestTurnStart: latest };
  }
  const [underlyingRaw] = await db
    .select(selectCols)
    .from(messages)
    .where(
      and(
        baseScope,
        sql`(NOT json_valid(${messages.agentMeta}) OR NOT (
          json_extract(${messages.agentMeta}, '$.autoReviewUserText.kind') = 'delegated-continuation'
          AND COALESCE(json_extract(${messages.agentMeta}, '$.autoReviewUserText.interrupted'), 0) = 1
        ))`,
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(1);
  const underlying = underlyingRaw ? parseRawHistoryRow(underlyingRaw) : null;
  return {
    ...(underlying ? { latestTurnStart: underlying } : {}),
    activeTurnInterrupted: true,
  };
}

export async function readAutoReviewHistoryPage(
  sessionId: string,
  limit: number | null = 400,
): Promise<{
  messages: AgentHandoffHistoryRow[];
  complete: boolean;
  latestTurnStart?: AgentHandoffHistoryRow;
  activeTurnInterrupted?: boolean;
}> {
  const page = await readHistoryPage(sessionId, { limit, role: 'authorization', detectTruncation: limit !== null });
  const metadata = await readLatestTurnStartMetadata(sessionId);
  return { ...page, ...metadata };
}

function authorizationAuthorityTime(row: AgentHandoffHistoryRow): number {
  if (row.role === 'ask_user' || row.role === 'plan_review') {
    const receipt = row.agentMeta?.autoReviewUserText;
    if (
      receipt &&
      typeof receipt === 'object' &&
      !Array.isArray(receipt) &&
      typeof (receipt as Record<string, unknown>).text === 'string' &&
      typeof (receipt as Record<string, unknown>).acceptedAt === 'number' &&
      Number.isFinite((receipt as Record<string, unknown>).acceptedAt)
    ) {
      return (receipt as Record<string, unknown>).acceptedAt as number;
    }
  }
  return row.createdAt;
}

async function readActiveOrcaLeadSessionId(sessionId: string, client: DbClient = getDbClient()): Promise<string | null> {
  const db = client.drizzle;
  try {
    const [row] = await db
      .select({ leadSessionId: orcaTeams.leadSessionId })
      .from(orcaWorkers)
      .innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
      .where(and(eq(orcaWorkers.sessionId, sessionId), eq(orcaTeams.status, 'active')))
      .limit(1);
    return row?.leadSessionId && row.leadSessionId !== sessionId ? row.leadSessionId : null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) return null;
    throw error;
  }
}

async function readHistoryPage(
  sessionId: string,
  { limit, role, after, before, detectTruncation, allowOrcaLeadInheritance, client }: {
    limit: number | null; role?: HistoryRole; after?: HistoryCursor; before?: HistoryCursor; detectTruncation?: boolean; allowOrcaLeadInheritance?: boolean; client?: DbClient;
  },
): Promise<{ messages: AgentHandoffHistoryRow[]; complete: boolean; overflowCursor?: HistoryCursor }> {
  const dbClient = client ?? getDbClient();
  const db = dbClient.drizzle;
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
  const authorityTime = sql<number>`CASE WHEN ${messages.role} IN ('ask_user', 'plan_review')
    AND json_valid(${messages.agentMeta}) THEN CASE
      WHEN json_type(${messages.agentMeta}, '$.autoReviewUserText.acceptedAt') IN ('integer', 'real')
      AND json_type(${messages.agentMeta}, '$.autoReviewUserText.text') = 'text'
      THEN json_extract(${messages.agentMeta}, '$.autoReviewUserText.acceptedAt')
      ELSE ${messages.createdAt} END ELSE ${messages.createdAt} END`;
  const notScheduledExecution = sql`CASE WHEN ${messages.role} = 'user'
    AND json_valid(${messages.agentMeta}) THEN CASE
      WHEN json_extract(${messages.agentMeta}, '$.autoReviewUserText.kind') = 'scheduled-continuation' THEN 0
      WHEN json_extract(${messages.agentMeta}, '$.autoReviewUserText.kind') = 'delegated-continuation' THEN CASE
        WHEN json_type(${messages.agentMeta}, '$.autoReviewUserText.request.sessionId') = 'text'
          AND length(json_extract(${messages.agentMeta}, '$.autoReviewUserText.request.sessionId')) > 0
          AND json_type(${messages.agentMeta}, '$.autoReviewUserText.request.clientId') = 'text'
          AND length(json_extract(${messages.agentMeta}, '$.autoReviewUserText.request.clientId')) > 0
          AND (
            (json_type(${messages.agentMeta}, '$.autoReviewUserText.request.plainBody') = 'true'
              AND json_type(${messages.agentMeta}, '$.autoReviewUserText.request.delegatedText') = 'text'
              AND length(trim(json_extract(${messages.agentMeta}, '$.autoReviewUserText.request.delegatedText'))) > 0)
            OR (json_type(${messages.agentMeta}, '$.autoReviewUserText.request.ownerVerified') = 'true'
              AND json_type(${messages.agentMeta}, '$.autoReviewUserText.request.userText') = 'text'
              AND length(trim(json_extract(${messages.agentMeta}, '$.autoReviewUserText.request.userText'))) > 0)
          )
        THEN 1 ELSE 0 END
      ELSE 1 END ELSE 1 END`;
  const scope = and(eq(messages.sessionId, sessionId), isNull(messages.rewindAt), afterClear, afterWatermark,
    before && or(lt(messages.createdAt, before.createdAt),
      and(eq(messages.createdAt, before.createdAt), lt(messageRowid, before.rowid))));
  const replayRoleFilter = inArray(messages.role, ['user', 'assistant', 'tool_use', 'tool_result', 'error', 'ask_user', 'plan_review', 'agent_switch']);
  const answeredDelivery = and(eq(messages.role, 'user'),
    sql`${messages.clientId} GLOB ${ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX + '*'}`);
  const selectColumns = {
    rowid: messageRowid,
    clientId: messages.clientId,
    role: messages.role,
    content: messages.content,
    createdAt: messages.createdAt,
    agentMeta: messages.agentMeta,
    toolUseId: messages.toolUseId,
  };
  const query = db
    .select(selectColumns)
    .from(messages)
    .where(
      and(
        scope,
        role === 'authorization' && sessRow?.source === 'side-chat' ? gte(messages.createdAt, sessRow.createdAt) : undefined,
        role === 'authorization'
          ? and(inArray(messages.role, ['user', 'ask_user', 'plan_review']), notScheduledExecution)
          : role === 'replay'
            ? replayRoleFilter
            : role
              ? eq(messages.role, role)
              : undefined,
      ),
    )
    .orderBy(desc(role === 'authorization' ? authorityTime : messages.createdAt), desc(messageRowid));
  const checkOverflow = (detectTruncation === true || role === 'replay') && limit !== null;
  const rows = await (limit === null ? query : query.limit(checkOverflow ? limit + 1 : limit));
  const complete = !checkOverflow || limit === null || rows.length <= limit;
  const overflow = complete ? undefined : rows.pop();
  let orderedRows = rows.reverse();
  const refusedTurnStarts = new Map<string, HistoryCursor>();
  if (!complete && role === 'replay' && orderedRows.length > 0) {
    const earliest = orderedRows[0]!;
    const earlierDecisions = await db
      .select(selectColumns)
      .from(messages)
      .where(
        and(
          scope,
          or(
            lt(messages.createdAt, earliest.createdAt),
            and(eq(messages.createdAt, earliest.createdAt), lt(messageRowid, earliest.rowid)),
          ),
          or(inArray(messages.role, ['ask_user', 'plan_review', 'error']), answeredDelivery),
        ),
      )
      .orderBy(desc(messages.createdAt), desc(messageRowid))
      .limit(200);
    if (earlierDecisions.length > 0) {
      const oldest = earlierDecisions[earlierDecisions.length - 1]!;
      const decisionPoints = sql.join(earlierDecisions.map(row =>
        sql`SELECT ${row.rowid} AS point_rowid, ${row.createdAt} AS point_at, 0 AS is_boundary`), sql` UNION ALL `);
      const boundaries = await db.select(selectColumns).from(messages).where(and(scope,
        sql`${messageRowid} IN (
          WITH points AS (
            ${decisionPoints}
            UNION ALL
            SELECT rowid AS point_rowid, ${messages.createdAt} AS point_at, 1 AS is_boundary
            FROM ${messages}
            WHERE ${scope} AND ${messages.role} = 'agent_switch'
              AND (${messages.createdAt} > ${oldest.createdAt}
                OR (${messages.createdAt} = ${oldest.createdAt} AND rowid > ${oldest.rowid}))
              AND (${messages.createdAt} < ${earliest.createdAt}
                OR (${messages.createdAt} = ${earliest.createdAt} AND rowid < ${earliest.rowid}))
              AND CASE WHEN json_valid(${messages.content}) THEN
                json_type(${messages.content}, '$.refusedTurnClientId') = 'text'
                AND length(trim(json_extract(${messages.content}, '$.refusedTurnClientId'))) > 0 ELSE 0 END
          ), adjacent AS (
            SELECT point_rowid, is_boundary,
              lag(is_boundary) OVER (ORDER BY point_at, point_rowid) AS previous_boundary
            FROM points
          )
          SELECT point_rowid FROM adjacent WHERE is_boundary = 1 AND previous_boundary = 0
        )`));
      orderedRows = [...earlierDecisions, ...boundaries, ...orderedRows]
        .sort((a, b) => a.createdAt - b.createdAt || a.rowid - b.rowid);
    }
  }
  if (role === 'replay' || role === undefined) {
    const userIds = new Set(orderedRows.filter(row => row.role === 'user').map(row => row.clientId));
    const missingRefusedUserIds = new Set<string>();
    const refusedUserBySwitch = new Map<string, string>();
    for (const row of orderedRows) {
      if (row.role !== 'agent_switch') continue;
      try {
        const content: unknown = JSON.parse(row.content);
        if (!content || typeof content !== 'object' || Array.isArray(content)) continue;
        const value = (content as Record<string, unknown>).refusedTurnClientId;
        const clientId = typeof value === 'string' ? value.trim() : '';
        if (clientId) refusedUserBySwitch.set(row.clientId, clientId);
        if (clientId && !userIds.has(clientId)) missingRefusedUserIds.add(clientId);
      } catch {
      }
    }
    if (role === 'replay' && missingRefusedUserIds.size > 0) {
      const refusedUsers = await db.select(selectColumns).from(messages)
        .where(and(scope, eq(messages.role, 'user'), inArray(messages.clientId, [...missingRefusedUserIds])));
      orderedRows = [...orderedRows, ...refusedUsers]
        .sort((a, b) => a.createdAt - b.createdAt || a.rowid - b.rowid);
    }
    const userStarts = new Map(orderedRows.filter(row => row.role === 'user')
      .map(row => [row.clientId, { createdAt: row.createdAt, rowid: row.rowid }]));
    const missingStartIds = [...new Set(refusedUserBySwitch.values())].filter(id => !userStarts.has(id));
    if (missingStartIds.length > 0) {
      const starts = await db.select({ clientId: messages.clientId, createdAt: messages.createdAt, rowid: messageRowid })
        .from(messages)
        .where(and(eq(messages.sessionId, sessionId), inArray(messages.role, ['user', 'message_tombstone']), inArray(messages.clientId, missingStartIds)));
      for (const start of starts) userStarts.set(start.clientId, { createdAt: start.createdAt, rowid: start.rowid });
    }
    for (const [switchId, userId] of refusedUserBySwitch) {
      const start = userStarts.get(userId);
      if (start) refusedTurnStarts.set(switchId, start);
    }
  }
  const page = orderedRows
    .map((r) => {
      let agentMeta: Record<string, unknown> | null = null;
      if (r.agentMeta) {
        try {
          const parsed: unknown = JSON.parse(r.agentMeta);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            agentMeta = parsed as Record<string, unknown>;
          }
        } catch {
        }
      }
      if (agentMeta?.voiceCall) return null;
      if (agentMeta && typeof agentMeta.contextRebuild === 'object' && agentMeta.contextRebuild) {
        return null;
      }
      if (agentMeta && typeof agentMeta.sessionImport === 'object' && agentMeta.sessionImport) {
        return null;
      }
      if (agentMeta && typeof agentMeta.taskMove === 'object' && agentMeta.taskMove) return null;
      let content: unknown = r.content;
      if (r.role !== 'user') {
        try {
          content = JSON.parse(r.content);
        } catch {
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
          }
        }
      }
      return {
        rowid: r.rowid,
        ...(refusedTurnStarts.has(r.clientId) ? { refusedTurnStart: refusedTurnStarts.get(r.clientId)! } : {}),
        clientId: r.clientId,
        role: r.role,
        content,
        createdAt: r.createdAt,
        agentMeta,
        toolUseId: r.toolUseId ?? null,
      };
    })
    .filter((row): row is NonNullable<typeof row> => row !== null);
  if (role === 'authorization' && !after && !before && allowOrcaLeadInheritance !== false) {
    const leadSessionId = await readActiveOrcaLeadSessionId(sessionId, dbClient);
    if (leadSessionId) {
      const leadPage = await readHistoryPage(leadSessionId, {
        limit,
        role: 'authorization',
        detectTruncation,
        allowOrcaLeadInheritance: false,
        client: dbClient,
      });
      if (leadPage.messages.length > 0 || !leadPage.complete) {
        const merged = [
          ...leadPage.messages.map((row, index) => ({
            row: { ...row, inheritedFromLead: true as const },
            sourceOrder: 0,
            index,
            at: authorizationAuthorityTime(row),
          })),
          ...page.map((row, index) => ({ row, sourceOrder: 1, index, at: authorizationAuthorityTime(row) })),
        ]
          .sort((a, b) => a.at - b.at || a.sourceOrder - b.sourceOrder || a.index - b.index)
          .map((entry) => entry.row);
        const truncatedMerged = limit !== null && merged.length > limit;
        const finalMessages = truncatedMerged ? merged.slice(-limit) : merged;
        return {
          messages: finalMessages,
          complete: leadPage.complete && complete && !truncatedMerged,
        };
      }
    }
  }
  return {
    messages: page,
    complete,
    ...(overflow ? { overflowCursor: { createdAt: overflow.createdAt, rowid: overflow.rowid } } : {}),
  };
}
