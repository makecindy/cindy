import { and, eq, gt, lt, gte, desc, isNull, or, inArray, notInArray, sql, type SQL } from 'drizzle-orm';
import { ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX, answeredAsyncQuestionRequestId, isAnsweredAsyncQuestionClientId } from '@cindy/maker-shared/interaction';
import { isRemoteExecBackgroundWakeupClientId } from '@cindy/maker-shared/synthetic-trigger';
import { isEditableVisibleUserRow } from '../../shared/interruptedTurn.js';
import { currentAutoReviewResourceIntent } from '../maker-ipc/autoReviewUserIntent.js';
import { isHandoffSafetyRefusal } from '../maker-ipc/agentHandoff.js';
import { getDbClient } from './client/current.js';
import { messages, sessions } from './schema.js';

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

const replayReceiptKeys = new Set([
  'delivery', 'autoReviewUserText', 'dispatchRoute', 'sourceDevice', 'uuid', 'sdkSessionId', 'piEntryId',
  'voiceDictation', 'queuedBatchHeadClientId', 'origin', 'agentFacingWireContent', 'executionModel',
  'transcriptParentUuid', 'cindyLearnInvocation', 'cindyLearnInvocationConsumed', 'mediaCosts', 'mediaCostDetails',
]);

function hasMatchingReplayReceipt(row: { role: string; clientId: string; agentMeta: string | null; content: string }): boolean {
  if (!row.agentMeta) return false;
  try {
    const meta = JSON.parse(row.agentMeta);
    if (!meta || typeof meta !== 'object' || Array.isArray(meta) || !Object.keys(meta).every(key => replayReceiptKeys.has(key))
      || ('origin' in meta && (meta.origin?.kind !== 'desktop' || Object.keys(meta.origin).length !== 1))
      || isRemoteExecBackgroundWakeupClientId(row.clientId)
      || !isEditableVisibleUserRow({ role: row.role, content: row.content, agentMeta: meta })
      || ('piEntryId' in meta && (typeof meta.piEntryId !== 'string' || !meta.piEntryId))
      || (meta.delivery !== 'turn' && meta.delivery !== 'steer')
      || typeof meta.autoReviewUserText !== 'string' || !meta.autoReviewUserText.trim()) return false;
    if (meta.autoReviewUserText === row.content) return true;
    const envelope = JSON.parse(row.content);
    return typeof envelope?.text === 'string' && !envelope.orcaSource
      && currentAutoReviewResourceIntent(envelope, envelope.text) === meta.autoReviewUserText;
  } catch {
    return false;
  }
}

function closesReplayReceiptHistory(row: { role: string; content: string; createdAt: number }): boolean {
  if (row.role !== 'plan_review') return isHandoffSafetyRefusal(row);
  try {
    const status = JSON.parse(row.content)?.status;
    return status === 'cancelled' || status === 'revised';
  } catch {
    return false;
  }
}

export interface AgentHandoffHistoryRow {
  rowid?: number;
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
): Promise<AgentHandoffHistoryRow[]> {
  return (await readHistoryPage(sessionId, { limit, role, after, before })).messages;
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
  },
): Promise<{ messages: AgentHandoffHistoryRow[]; complete: boolean; overflowCursor?: HistoryCursor }> {
  return readHistoryPage(sessionId, options);
}

export function readReplayHistoryPage(sessionId: string, before?: HistoryCursor) {
  return readHistoryPage(sessionId, { limit: 2000, role: 'replay', before });
}

export function readAutoReviewHistoryPage(sessionId: string): Promise<{ messages: AgentHandoffHistoryRow[]; complete: boolean }> {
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
  const receiptAcceptedAt = sql<number | null>`CASE WHEN ${messages.role} IN ('ask_user', 'plan_review')
    AND json_valid(${messages.agentMeta}) THEN CASE
      WHEN json_type(${messages.agentMeta}, '$.autoReviewUserText.acceptedAt') IN ('integer', 'real')
      AND json_type(${messages.agentMeta}, '$.autoReviewUserText.text') = 'text'
      THEN json_extract(${messages.agentMeta}, '$.autoReviewUserText.acceptedAt')
    END END`;
  const authorityTime = sql<number>`coalesce(${receiptAcceptedAt}, ${messages.createdAt})`;
  const notScheduledExecution = sql`CASE WHEN ${messages.role} = 'user'
    AND json_valid(${messages.agentMeta}) THEN CASE
      WHEN json_extract(${messages.agentMeta}, '$.autoReviewUserText.kind') IN ('scheduled-continuation', 'delegated-continuation')
      THEN 0 ELSE 1 END ELSE 1 END`;
  const scope = and(eq(messages.sessionId, sessionId), isNull(messages.rewindAt), afterClear, afterWatermark,
    role === 'replay' && before ? or(eq(authorityTime, messages.createdAt), lt(authorityTime, before.createdAt)) : undefined,
    before && or(lt(messages.createdAt, before.createdAt),
      and(eq(messages.createdAt, before.createdAt), lt(messageRowid, before.rowid))));
  const replayRoleFilter = inArray(messages.role, ['user', 'assistant', 'tool_use', 'tool_result', 'error', 'ask_user', 'plan_review']);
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
  const truncatedReplay = !complete && role === 'replay' && orderedRows.length > 0;
  const hasDirectInput = truncatedReplay && orderedRows.some(row => row.role === 'user'
    && !isAnsweredAsyncQuestionClientId(row.clientId) && hasMatchingReplayReceipt(row));
  if (truncatedReplay) {
    const earliest = orderedRows[0]!;
    const olderThan = (cursor: HistoryCursor) => or(lt(messages.createdAt, cursor.createdAt),
      and(eq(messages.createdAt, cursor.createdAt), lt(messageRowid, cursor.rowid)));
    const historyScope = and(scope,
      sessRow?.source === 'side-chat' ? gte(messages.createdAt, sessRow.createdAt) : undefined);
    const olderScope = and(historyScope, olderThan(earliest));
    const readOlderBatch = async (cursor: HistoryCursor, filter: SQL | undefined, size: number) => {
      const read = (range: SQL | undefined, count: number) => db.select(selectColumns).from(messages)
        .where(and(historyScope, filter, range)).orderBy(desc(messages.createdAt), desc(messageRowid)).limit(count);
      const tied = await read(and(eq(messages.createdAt, cursor.createdAt), lt(messageRowid, cursor.rowid)), size);
      if (tied.length === size) return tied;
      const previous = await read(lt(messages.createdAt, cursor.createdAt), size - tied.length);
      return [...tied, ...previous];
    };
    const hasAnswerDelivery = orderedRows.some(row => row.role === 'user' && isAnsweredAsyncQuestionClientId(row.clientId));
    const decisionLimit = 200;
    const earlier = !hasDirectInput || (!before && hasAnswerDelivery) ? await db.select(selectColumns).from(messages)
      .where(and(olderScope, or(inArray(messages.role, ['ask_user', 'plan_review', 'error']), answeredDelivery)))
      .orderBy(desc(messages.createdAt), desc(messageRowid)).limit(decisionLimit) : [];
    const decisionFloor = earlier.length === decisionLimit ? earlier[decisionLimit - 1] : undefined;
    const deliveredQuestionIds = before && hasDirectInput && hasAnswerDelivery ? orderedRows.flatMap(row => {
      const id = row.role === 'user' && answeredAsyncQuestionRequestId(row.clientId);
      return id && hasMatchingReplayReceipt(row) ? [id] : [];
    }) : [];
    const pairedQuestion = deliveredQuestionIds.length ? and(eq(messages.role, 'ask_user'),
      inArray(sql<string>`CASE WHEN json_valid(${messages.content}) THEN json_extract(${messages.content}, '$.requestId') END`, deliveredQuestionIds)) : undefined;
    const acceptedScope = and(olderScope, inArray(messages.role, ['ask_user', 'plan_review']),
      hasDirectInput ? and(before ? or(and(gte(receiptAcceptedAt, messages.createdAt), lt(receiptAcceptedAt, before.createdAt)), pairedQuestion) : undefined, sql`CASE WHEN json_valid(${messages.content}) THEN CASE ${messages.role}
        WHEN 'ask_user' THEN json_extract(${messages.content}, '$.status') = 'answered'
        ELSE json_extract(${messages.content}, '$.status') IN ('approved', 'revised', 'cancelled') END ELSE 0 END`)
        : and(gt(authorityTime, messages.createdAt), gte(authorityTime, earliest.createdAt)));
    const [oldestCard] = await db.select({ createdAt: messages.createdAt }).from(messages)
      .where(acceptedScope).orderBy(messages.createdAt).limit(1);
    if (oldestCard) {
      let refusalBoundary: HistoryCursor | undefined;
      let cursor = earliest;
      for (;;) {
        const errors = await readOlderBatch(cursor, and(eq(messages.role, 'error'), gte(messages.createdAt, oldestCard.createdAt)), 200);
        const refusal = errors.find(isHandoffSafetyRefusal);
        if (refusal) {
          refusalBoundary = refusal;
          earlier.push(refusal);
          break;
        }
        if (errors.length < 200) break;
        cursor = errors[errors.length - 1]!;
      }
      const accepted = await db.select(selectColumns).from(messages)
        .where(and(acceptedScope, refusalBoundary && or(gt(messages.createdAt, refusalBoundary.createdAt),
          and(eq(messages.createdAt, refusalBoundary.createdAt), gt(messageRowid, refusalBoundary.rowid)))))
        .orderBy(desc(authorityTime), desc(messageRowid)).limit(200);
      earlier.push(...accepted);
    }
    const batchSize = 32;
    let cursor: HistoryCursor = earliest;
    let searchReceipts = !hasDirectInput && !orderedRows.some(row => closesReplayReceiptHistory(row)
      || (isAnsweredAsyncQuestionClientId(row.clientId) && row.role === 'user' && hasMatchingReplayReceipt(row)));
    while (searchReceipts) {
      const candidates = await readOlderBatch(cursor, or(inArray(messages.role, ['error', 'plan_review']),
        and(eq(messages.role, 'user'), sql`json_valid(${messages.agentMeta})`)), batchSize);
      for (const candidate of candidates) {
        if (closesReplayReceiptHistory(candidate)) {
          searchReceipts = false;
          break;
        }
        if (candidate.role === 'user' && !isAnsweredAsyncQuestionClientId(candidate.clientId) && hasMatchingReplayReceipt(candidate)) {
          searchReceipts = false;
          if (decisionFloor) {
            const laterAnswerDelivery = hasAnswerDelivery || earlier.some(row => isAnsweredAsyncQuestionClientId(row.clientId)
              && (row.createdAt > candidate.createdAt || (row.createdAt === candidate.createdAt && row.rowid > candidate.rowid)));
            const [missingDecision] = await db.select({ rowid: messageRowid }).from(messages)
              .where(and(olderScope, olderThan(decisionFloor), notInArray(messageRowid, earlier.map(row => row.rowid)),
                or(inArray(messages.role, ['ask_user', 'plan_review']), answeredDelivery),
                or(gt(messages.createdAt, candidate.createdAt),
                  and(eq(messages.createdAt, candidate.createdAt), gt(messageRowid, candidate.rowid)),
                  and(gt(authorityTime, messages.createdAt), gte(authorityTime, candidate.createdAt)),
                  laterAnswerDelivery ? eq(messages.role, 'ask_user') : undefined)))
              .limit(1);
            if (missingDecision) break;
          }
          earlier.push(candidate);
          break;
        }
      }
      if (candidates.length < batchSize) break;
      cursor = candidates[batchSize - 1]!;
    }
    const uniqueEarlier = [...new Map(earlier.map(row => [row.rowid, row])).values()];
    orderedRows = [...uniqueEarlier.sort((left, right) => left.createdAt - right.createdAt || left.rowid - right.rowid), ...orderedRows];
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
        clientId: r.clientId,
        role: r.role,
        content,
        createdAt: r.createdAt,
        agentMeta,
        toolUseId: r.toolUseId ?? null,
      };
    })
    .filter((row): row is NonNullable<typeof row> => row !== null);
  return {
    messages: page,
    complete,
    ...(overflow ? { overflowCursor: { createdAt: overflow.createdAt, rowid: overflow.rowid } } : {}),
  };
}
