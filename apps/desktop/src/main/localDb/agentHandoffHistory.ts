import { and, eq, gt, lt, gte, desc, isNull, or, inArray, notInArray, sql, type SQL } from 'drizzle-orm';
import { createAutoReviewIntentProjection, type OrcaLeadRevocation } from '@cindy/maker-shared/auto-review-intent';
import { readAgentInputReferences } from '@cindy/maker-shared/agent-input-projection';
import { formatQuoteForSend, parseChatQuoteSegments } from '@cindy/maker-shared/chat-quotes';
import { ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX, answeredAsyncQuestionRequestId, isAnsweredAsyncQuestionClientId, isAsyncQuestionReplyClientId } from '@cindy/maker-shared/interaction';
import { isRemoteExecBackgroundWakeupClientId } from '@cindy/maker-shared/synthetic-trigger';
import { isEditableVisibleUserRow } from '../../shared/interruptedTurn.js';
import { currentAutoReviewResourceIntent, extractAutoReviewComposerQuotes } from '../maker-ipc/autoReviewUserIntent.js';
import { isHandoffSafetyRefusal, userAttachmentMarker } from '../maker-ipc/agentHandoff.js';
import type { DbClient } from './client/DbClient.js';
import { getDbClient, type CurrentDbClientSnapshot } from './client/current.js';
import { messages, orcaTeams, orcaWorkers, sessions } from './schema.js';

const messageRowid = sql<number>`rowid`;
type HistoryDb = DbClient['drizzle'];
const { isSharedGuest } = createAutoReviewIntentProjection();

function authorityRolePredicate() {
  return sql`${messages.role} IN ('user', 'ask_user', 'plan_review')`;
}

function boundaryRolePredicate() {
  return sql`${messages.role} IN ('context_rebuild', 'agent_switch')`;
}

function errorRolePredicate() {
  return sql`${messages.role} = 'error'`;
}

function hasSharedTaskAuthor() {
  return sql`json_type(${messages.agentMeta}, '$.sharedTaskAuthor') IS NOT NULL`;
}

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
  'transcriptParentUuid', 'cindyLearnInvocation', 'cindyLearnInvocationConsumed', 'mediaCosts', 'mediaCostDetails', 'videoSettlements',
  'mediaValueEstimates', 'mediaValueDetails',
]);

function sameTextAcrossMergedQuotes(left: string, right: string): boolean {
  const normalize = (text: string) => text.replace(/\n{2,}/g, '\n\n').replace(/^\n+|\n+$/g, '');
  return normalize(left) === normalize(right);
}

function isManuallyMergedQuotes(
  { text, images, files, quotesEncoded, ...extra }: Record<string, unknown>,
  receipt: string,
): boolean {
  if (typeof text !== 'string' || quotesEncoded !== true || Object.keys(extra).length
    || !Array.isArray(images) || images.length || !Array.isArray(files) || files.length) return false;
  const parts = parseChatQuoteSegments(text);
  const quotes = parts.flatMap(part => part.kind === 'quote' ? [part.quote] : []);
  if (quotes.length < 2 || quotes.length !== parts.length || !/^(?:\n\n)+$/.test(receipt)) return false;
  if (receipt.length / 2 + 1 > quotes.length) return false;
  return quotes.every(quote => quote.text.trim()) && quotes.map(formatQuoteForSend).join('\n\n') === text;
}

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
      || typeof meta.autoReviewUserText !== 'string') return false;
    const receipt = meta.autoReviewUserText;
    if (receipt.trim() && receipt === row.content) return true;
    const envelope = JSON.parse(row.content);
    if (typeof envelope === 'string' && row.content === row.content.trim()) {
      return receipt.trim().length > 0 && envelope === receipt;
    }
    if (typeof envelope?.text !== 'string' || envelope.orcaSource) return false;
    const intent = currentAutoReviewResourceIntent(envelope, envelope.text);
    const references = envelope.agentReferences;
    if (receipt.trim()) {
      return intent === receipt || (envelope.quotesEncoded === true && !(Array.isArray(references) && references.length)
        && sameTextAcrossMergedQuotes(intent, receipt));
    }
    if (!userAttachmentMarker(envelope)) {
      if (isManuallyMergedQuotes(envelope, receipt)) {
        return intent === '' && !isAsyncQuestionReplyClientId(row.clientId);
      }
      return receipt === '' && intent === ''
        && [envelope.images, envelope.files, references].every(value => value === undefined || (Array.isArray(value) && value.length === 0))
        && extractAutoReviewComposerQuotes(envelope).length > 0;
    }
    if (Array.isArray(references) && readAgentInputReferences(references, envelope.text).length !== references.length) return false;
    if (intent === receipt || (envelope.quotesEncoded === true && !intent.trim())) return true;
    const lines = envelope.text.split('\n');
    return receipt === '' && isAsyncQuestionReplyClientId(row.clientId)
      && !(Array.isArray(references) && references.length)
      && lines.every((line: string) => line.length === 0 || line.startsWith('> '))
      && lines.some((line: string) => line.length > 2 && line.slice(2).trim().length > 0);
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
  inheritedFromLead?: true;
  historyOnly?: true;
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
    assertCurrent?: () => void;
  },
): Promise<{ messages: AgentHandoffHistoryRow[]; complete: boolean; overflowCursor?: HistoryCursor }> {
  return readHistoryPage(sessionId, options);
}

export function readReplayHistoryPage(sessionId: string, before?: HistoryCursor) {
  return readHistoryPage(sessionId, { limit: 2000, role: 'replay', before });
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
    } else if (
      !isVerbatimReceiptText &&
      typeof r.content === 'string' &&
      r.content.length >= 2 &&
      r.content[0] === '"' &&
      r.content[r.content.length - 1] === '"' &&
      r.content === r.content.trim()
    ) {
      try {
        const parsed: unknown = JSON.parse(r.content);
        if (typeof parsed === 'string') {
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
  db: HistoryDb,
  sessionId: string,
): Promise<{ latestTurnStart?: AgentHandoffHistoryRow; activeTurnInterrupted?: boolean }> {
  const [sessRow] = await readHistorySession(db, sessionId);
  const baseScope = and(
    visibleHistoryScope(sessionId, sessRow, 'authorization'),
    authorityRolePredicate(),
    eq(messages.role, 'user'),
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

async function readAuthorizationHistoryPage(
  sessionId: string,
  limit: number | null,
  client: DbClient,
  ownerEpoch?: number,
) {
  const page = await readHistoryPage(sessionId, {
    limit, role: 'authorization', detectTruncation: limit !== null, client, ownerEpoch,
  });
  const metadata = await readLatestTurnStartMetadata(client.drizzle, sessionId);
  return { ...page, ...metadata };
}

export async function readAutoReviewHistoryPage(sessionId: string, limit: number | null = 400) {
  return readAuthorizationHistoryPage(sessionId, limit, getDbClient());
}

export function readWorkerAutoReviewHistoryPage(sessionId: string, owner: CurrentDbClientSnapshot, limit: number | null = 400) {
  return readAuthorizationHistoryPage(sessionId, limit, owner.client, owner.clientEpoch);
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

export async function readActiveOrcaWorkerAuthorizationLink(db: HistoryDb, sessionId: string) {
  const [row, other] = await db
    .select({
      teamId: orcaTeams.id,
      leadSessionId: orcaTeams.leadSessionId,
      workerId: orcaWorkers.id,
      executionDeviceId: orcaWorkers.executionDeviceId,
      remoteSessionId: orcaWorkers.remoteSessionId,
    })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
    .where(and(eq(orcaWorkers.sessionId, sessionId), eq(orcaTeams.status, 'active')))
    .limit(2);
  if (other || row?.leadSessionId === sessionId) throw new Error('Invalid Orca authorization membership');
  return row ?? null;
}

export function orcaWorkerAuthorizationScope(
  ownerEpoch: number,
  sessionId: string,
  link: NonNullable<Awaited<ReturnType<typeof readActiveOrcaWorkerAuthorizationLink>>>,
): string {
  return JSON.stringify([ownerEpoch, sessionId, link.teamId, link.leadSessionId, link.workerId, link.executionDeviceId, link.remoteSessionId]);
}

async function readActiveOrcaLeadSessionId(db: HistoryDb, sessionId: string): Promise<string | null> {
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

function readHistorySession(db: HistoryDb, sessionId: string) {
  return db.select({ clearedAt: sessions.clearedAt, source: sessions.source, createdAt: sessions.createdAt })
    .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
}

function visibleHistoryScope(
  sessionId: string,
  session: Pick<typeof sessions.$inferSelect, 'clearedAt' | 'source' | 'createdAt'> | undefined,
  role?: HistoryRole,
) {
  return and(
    eq(messages.sessionId, sessionId),
    isNull(messages.rewindAt),
    session?.clearedAt == null ? undefined : gt(messages.createdAt, session.clearedAt),
    role === 'authorization' && session?.source === 'side-chat' ? gte(messages.createdAt, session.createdAt) : undefined,
  );
}

export async function readLatestVisibleLeadGuest(db: HistoryDb, sessionId: string) {
  const [session] = await readHistorySession(db, sessionId);
  if (!session) throw new Error('Orca Lead session is missing');
  const isVisibleGuestMetadata = sql`CASE WHEN json_valid(${messages.agentMeta}) THEN
    ${hasSharedTaskAuthor()}
    AND coalesce(json_extract(${messages.agentMeta}, '$.voiceCall'), 0) IN (0, '')
    AND coalesce(json_type(${messages.agentMeta}, '$.contextRebuild'), 'null') NOT IN ('object', 'array')
    AND coalesce(json_type(${messages.agentMeta}, '$.sessionImport'), 'null') NOT IN ('object', 'array')
    AND coalesce(json_type(${messages.agentMeta}, '$.taskMove'), 'null') NOT IN ('object', 'array')
    ELSE 0 END`;
  const [guest] = await db
    .select({ rowid: messageRowid, clientId: messages.clientId, createdAt: messages.createdAt })
    .from(messages)
    .where(and(visibleHistoryScope(sessionId, session, 'authorization'), authorityRolePredicate(), eq(messages.role, 'user'), isVisibleGuestMetadata))
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(1);
  return guest ?? null;
}

async function readHistoryPage(
  sessionId: string,
  { limit, role, after, before, detectTruncation, allowOrcaLeadInheritance, client, ownerEpoch, assertCurrent }: {
    limit: number | null;
    role?: HistoryRole;
    after?: HistoryCursor;
    before?: HistoryCursor;
    detectTruncation?: boolean;
    allowOrcaLeadInheritance?: boolean;
    client?: DbClient;
    assertCurrent?: () => void;
    ownerEpoch?: number;
  },
): Promise<{ messages: AgentHandoffHistoryRow[]; complete: boolean; overflowCursor?: HistoryCursor; orcaLeadRevocation?: OrcaLeadRevocation }> {
  const dbClient = client ?? getDbClient();
  const db = dbClient.drizzle;
  assertCurrent?.();
  const [sessRow] = await readHistorySession(db, sessionId);
  assertCurrent?.();
  const afterWatermark =
    after === undefined
      ? undefined
      : sql`(${messages.createdAt}, ${messageRowid}) > (${after.createdAt}, ${after.rowid})`;
  const receiptAcceptedAt = sql<number | null>`CASE WHEN ${messages.role} IN ('ask_user', 'plan_review')
    AND json_valid(${messages.agentMeta}) THEN CASE
      WHEN json_type(${messages.agentMeta}, '$.autoReviewUserText.acceptedAt') IN ('integer', 'real')
      AND json_type(${messages.agentMeta}, '$.autoReviewUserText.text') = 'text'
      THEN json_extract(${messages.agentMeta}, '$.autoReviewUserText.acceptedAt')
    END END`;
  const authorityTime = sql<number>`coalesce(${receiptAcceptedAt}, ${messages.createdAt})`;
  const notScheduledExecution = sql`CASE WHEN ${messages.role} = 'user'
    AND json_valid(${messages.agentMeta}) THEN CASE
      WHEN ${hasSharedTaskAuthor()} THEN 1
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
  const baseScope = and(visibleHistoryScope(sessionId, sessRow, role), afterWatermark,
    role === 'replay' && before ? or(eq(authorityTime, messages.createdAt), lt(authorityTime, before.createdAt)) : undefined);
  const scope = and(baseScope,
    before && sql`(${messages.createdAt}, ${messageRowid}) < (${before.createdAt}, ${before.rowid})`);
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
        role === 'authorization'
          ? and(authorityRolePredicate(), notScheduledExecution)
          : role === 'replay'
            ? replayRoleFilter
            : role === 'user'
              ? and(authorityRolePredicate(), eq(messages.role, 'user'))
              : role
                ? eq(messages.role, role)
                : undefined,
      ),
    )
    .orderBy(desc(role === 'authorization' ? authorityTime : messages.createdAt), desc(messageRowid));
  const checkOverflow = (detectTruncation === true || role === 'replay') && limit !== null;
  const rows = await (limit === null ? query : query.limit(checkOverflow ? limit + 1 : limit));
  assertCurrent?.();
  const complete = !checkOverflow || limit === null || rows.length <= limit;
  const overflow = complete ? undefined : rows.pop();
  let orderedRows = rows.reverse();
  const refusedTurnStarts = new Map<string, HistoryCursor>();
  const truncatedReplay = !complete && role === 'replay' && orderedRows.length > 0;
  const hasDirectInput = truncatedReplay && orderedRows.some(row => row.role === 'user'
    && !isAnsweredAsyncQuestionClientId(row.clientId) && hasMatchingReplayReceipt(row));
  const historicalStarts = new Set<number>();
  let allowLegacyHistory = false;
  if (truncatedReplay) {
    const earliest = orderedRows[0]!;
    const olderThan = (cursor: HistoryCursor) =>
      sql`(${messages.createdAt}, ${messageRowid}) < (${cursor.createdAt}, ${cursor.rowid})`;
    const newerThan = (cursor: HistoryCursor) =>
      sql`(${messages.createdAt}, ${messageRowid}) > (${cursor.createdAt}, ${cursor.rowid})`;
    const historyScope = and(baseScope,
      sessRow?.source === 'side-chat' ? gte(messages.createdAt, sessRow.createdAt) : undefined);
    const olderScope = and(historyScope, olderThan(earliest));
    const readOlderBatch = async (cursor: HistoryCursor, filter: SQL | undefined, size: number) => {
      const read = (range: SQL | undefined, count: number) => db.select(selectColumns).from(messages)
        .where(and(historyScope, filter, range)).orderBy(desc(messages.createdAt), desc(messageRowid)).limit(count);
      const tied = await read(and(eq(messages.createdAt, cursor.createdAt), lt(messageRowid, cursor.rowid)), size);
      assertCurrent?.();
      if (tied.length === size) return tied;
      const previous = await read(lt(messages.createdAt, cursor.createdAt), size - tied.length);
      assertCurrent?.();
      return [...tied, ...previous];
    };
    const hasAnswerDelivery = orderedRows.some(row => row.role === 'user' && isAnsweredAsyncQuestionClientId(row.clientId));
    const decisionLimit = 200;
    const earlier = !hasDirectInput || (!before && hasAnswerDelivery)
      ? await db.select(selectColumns).from(messages)
        .where(and(olderScope, authorityRolePredicate(), or(inArray(messages.role, ['ask_user', 'plan_review']), answeredDelivery)))
        .unionAll(
          db.select(selectColumns).from(messages)
            .where(and(olderScope, errorRolePredicate())),
        )
        .orderBy(sql`created_at DESC, rowid DESC`)
        .limit(decisionLimit)
      : [];
    assertCurrent?.();
    const decisionFloor = earlier.length === decisionLimit ? earlier[decisionLimit - 1] : undefined;
    const seededErrors = decisionFloor ? [] : earlier.filter(row => row.role === 'error');
    const deliveredQuestionIds = before && hasDirectInput && hasAnswerDelivery ? orderedRows.flatMap(row => {
      const id = row.role === 'user' && answeredAsyncQuestionRequestId(row.clientId);
      return id && hasMatchingReplayReceipt(row) ? [id] : [];
    }) : [];
    const pairedQuestion = deliveredQuestionIds.length ? and(eq(messages.role, 'ask_user'),
      inArray(sql<string>`CASE WHEN json_valid(${messages.content}) THEN json_extract(${messages.content}, '$.requestId') END`, deliveredQuestionIds)) : undefined;
    const acceptedScope = and(olderScope, authorityRolePredicate(), inArray(messages.role, ['ask_user', 'plan_review']),
      hasDirectInput ? and(before ? or(and(gte(receiptAcceptedAt, messages.createdAt), lt(receiptAcceptedAt, before.createdAt)), pairedQuestion) : undefined, sql`CASE WHEN json_valid(${messages.content}) THEN CASE ${messages.role}
        WHEN 'ask_user' THEN json_extract(${messages.content}, '$.status') = 'answered'
        ELSE json_extract(${messages.content}, '$.status') IN ('approved', 'revised', 'cancelled') END ELSE 0 END`)
        : and(gt(authorityTime, messages.createdAt), gte(authorityTime, earliest.createdAt)));
    const [oldestCard] = await db.select({
      createdAt: sql<number | null>`min(${messages.createdAt})`,
      hasSwitch: sql<number>`exists(select 1 from ${messages} where ${olderScope} and ${boundaryRolePredicate()} and ${messages.role} = 'agent_switch')`,
    }).from(messages).where(acceptedScope);
    assertCurrent?.();
    if (oldestCard && oldestCard.createdAt !== null) {
      let refusalBoundary: HistoryCursor | undefined;
      let cursor = earliest;
      for (;;) {
        const errors = await readOlderBatch(cursor, and(errorRolePredicate(), gte(messages.createdAt, oldestCard.createdAt)), 200);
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
        .where(and(acceptedScope, refusalBoundary && newerThan(refusalBoundary)))
        .orderBy(desc(authorityTime), desc(messageRowid)).limit(200);
      assertCurrent?.();
      earlier.push(...accepted);
    }
    const batchSize = 32;
    let searchReceipts = !hasDirectInput && !orderedRows.some(row => closesReplayReceiptHistory(row)
      || (isAnsweredAsyncQuestionClientId(row.clientId) && row.role === 'user' && hasMatchingReplayReceipt(row)));
    if (searchReceipts) {
      const receiptAuthorityFilter = and(
        authorityRolePredicate(),
        or(eq(messages.role, 'plan_review'), and(eq(messages.role, 'user'), sql`json_valid(${messages.agentMeta})`)),
      );
      let authorityCursor: HistoryCursor = earliest;
      let authorityBuf: typeof orderedRows = [];
      let authorityIndex = 0;
      let authorityDone = false;
      let errorCursor: HistoryCursor = earliest;
      let errorBuf: typeof orderedRows = seededErrors;
      let errorIndex = 0;
      let errorDone = !decisionFloor;
      while (searchReceipts) {
        if (authorityIndex >= authorityBuf.length && !authorityDone) {
          authorityBuf = await readOlderBatch(authorityCursor, receiptAuthorityFilter, batchSize);
          authorityIndex = 0;
          if (authorityBuf.length < batchSize) authorityDone = true;
          else authorityCursor = authorityBuf[authorityBuf.length - 1]!;
        }
        if (errorIndex >= errorBuf.length && !errorDone) {
          errorBuf = await readOlderBatch(errorCursor, errorRolePredicate(), batchSize);
          errorIndex = 0;
          if (errorBuf.length < batchSize) errorDone = true;
          else errorCursor = errorBuf[errorBuf.length - 1]!;
        }
        const nextAuthority = authorityBuf[authorityIndex];
        const nextError = errorBuf[errorIndex];
        if (!nextAuthority && !nextError) break;
        const candidate = !nextError || (nextAuthority && (
          nextAuthority.createdAt > nextError.createdAt
          || (nextAuthority.createdAt === nextError.createdAt && nextAuthority.rowid > nextError.rowid)
        ))
          ? (authorityIndex += 1, nextAuthority!)
          : (errorIndex += 1, nextError);
        if (closesReplayReceiptHistory(candidate)) {
          searchReceipts = false;
          break;
        }
        if (candidate.role === 'user' && !isAnsweredAsyncQuestionClientId(candidate.clientId) && hasMatchingReplayReceipt(candidate)) {
          searchReceipts = false;
          const superseded = [...orderedRows, ...earlier].some(row => {
            if (row.role !== 'plan_review' || !row.agentMeta || !closesReplayReceiptHistory(row)) return false;
            try {
              const acceptedAt = JSON.parse(row.agentMeta)?.autoReviewUserText?.acceptedAt;
              return typeof acceptedAt === 'number' && acceptedAt >= candidate.createdAt;
            } catch {
              return true;
            }
          });
          if (superseded) break;
          if (decisionFloor) {
            const laterAnswerDelivery = hasAnswerDelivery || earlier.some(row => isAnsweredAsyncQuestionClientId(row.clientId)
              && (row.createdAt > candidate.createdAt || (row.createdAt === candidate.createdAt && row.rowid > candidate.rowid)));
            const [missingDecision] = await db.select({ rowid: messageRowid }).from(messages)
              .where(and(historyScope, olderThan(decisionFloor), notInArray(messageRowid, earlier.map(row => row.rowid)),
                authorityRolePredicate(),
                or(inArray(messages.role, ['ask_user', 'plan_review']), answeredDelivery),
                or(newerThan(candidate),
                  and(gt(authorityTime, messages.createdAt), gte(authorityTime, candidate.createdAt)),
                  laterAnswerDelivery ? eq(messages.role, 'ask_user') : undefined)))
              .limit(1);
            assertCurrent?.();
            if (missingDecision) break;
          }
          earlier.push(candidate);
          break;
        }
      }
    }
    const uniqueEarlier = [...new Map(earlier.map(row => [row.rowid, row])).values()];
    uniqueEarlier.sort((left, right) => left.createdAt - right.createdAt || left.rowid - right.rowid);
    allowLegacyHistory = sessRow?.source === 'desktop' && !before && !hasDirectInput && !hasAnswerDelivery && !decisionFloor
      && !uniqueEarlier.some(row => row.role === 'user' && hasMatchingReplayReceipt(row))
      && !uniqueEarlier.some(closesReplayReceiptHistory) && !orderedRows.some(closesReplayReceiptHistory);
    if (oldestCard?.hasSwitch && uniqueEarlier.length > 0) {
      const oldest = uniqueEarlier[0]!;
      const decisionPoints = sql.join(uniqueEarlier.map(row =>
        sql`SELECT ${row.rowid} AS point_rowid, ${row.createdAt} AS point_at, 0 AS is_boundary`), sql` UNION ALL `);
      const boundaries = await db.select(selectColumns).from(messages).where(and(historyScope, boundaryRolePredicate(),
        sql`${messageRowid} IN (
          WITH points AS (
            ${decisionPoints}
            UNION ALL
            SELECT rowid AS point_rowid, ${messages.createdAt} AS point_at, 1 AS is_boundary
            FROM ${messages}
            WHERE ${historyScope} AND ${boundaryRolePredicate()} AND ${messages.role} = 'agent_switch'
              AND (${messages.createdAt}, rowid) > (${oldest.createdAt}, ${oldest.rowid})
              AND (${messages.createdAt}, rowid) < (${earliest.createdAt}, ${earliest.rowid})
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
      assertCurrent?.();
      orderedRows = [...uniqueEarlier, ...boundaries, ...orderedRows]
        .sort((a, b) => a.createdAt - b.createdAt || a.rowid - b.rowid);
    } else orderedRows = [...uniqueEarlier, ...orderedRows];
  }
  if (role === 'replay' || role === undefined) {
    const userIds = new Set(orderedRows.filter(row => row.role === 'user').map(row => row.clientId));
    const missingRefusedUserIds = new Set<string>();
    const refusedUserBySwitch = new Map<string, string>();
    const embeddedRefusedStarts = new Map<string, { afterClientId?: string; createdAt?: number }>();
    for (const row of orderedRows) {
      if (row.role !== 'agent_switch') continue;
      try {
        const content: unknown = JSON.parse(row.content);
        if (!content || typeof content !== 'object' || Array.isArray(content)) continue;
        const record = content as Record<string, unknown>;
        const value = record.refusedTurnClientId;
        const clientId = typeof value === 'string' ? value.trim() : '';
        if (clientId) refusedUserBySwitch.set(row.clientId, clientId);
        if (clientId && !userIds.has(clientId)) missingRefusedUserIds.add(clientId);
        const start = record.refusedTurnStart;
        if (start && typeof start === 'object' && !Array.isArray(start)) {
          const startRecord = start as Record<string, unknown>;
          const createdAt = typeof startRecord.createdAt === 'number' && Number.isFinite(startRecord.createdAt)
            ? startRecord.createdAt
            : undefined;
          const afterClientId = typeof startRecord.afterClientId === 'string'
            ? startRecord.afterClientId.trim() || undefined
            : undefined;
          if (afterClientId) {
            embeddedRefusedStarts.set(row.clientId, createdAt === undefined ? { afterClientId } : { createdAt, afterClientId });
          } else if (createdAt !== undefined && startRecord.rowid === undefined) {
            embeddedRefusedStarts.set(row.clientId, { createdAt });
          }
        }
      } catch {
      }
    }
    if (allowLegacyHistory && missingRefusedUserIds.size > 0) {
      assertCurrent?.();
      const starts = await db.select(selectColumns).from(messages)
        .where(and(scope, eq(messages.role, 'user'), isNull(messages.agentMeta), inArray(messages.clientId, [...missingRefusedUserIds])));
      assertCurrent?.();
      const refusedUsers = starts.filter(row => {
        const text = row.content.trimStart();
        if (!text || text.startsWith('{') || text.startsWith('[') || isRemoteExecBackgroundWakeupClientId(row.clientId)
          || !isEditableVisibleUserRow(row)) return false;
        if (!orderedRows.some(boundary => refusedUserBySwitch.get(boundary.clientId) === row.clientId
          && (boundary.createdAt > row.createdAt || (boundary.createdAt === row.createdAt && boundary.rowid > row.rowid)))) return false;
        historicalStarts.add(row.rowid);
        return true;
      });
      orderedRows = [...orderedRows, ...refusedUsers]
        .sort((a, b) => a.createdAt - b.createdAt || a.rowid - b.rowid);
    }
    const userStarts = new Map(orderedRows.filter(row => row.role === 'user')
      .map(row => [row.clientId, { createdAt: row.createdAt, rowid: row.rowid }]));
    const missingStartIds = [...new Set(refusedUserBySwitch.values())].filter(id => !userStarts.has(id));
    if (missingStartIds.length > 0) {
      assertCurrent?.();
      const starts = await db.select({ clientId: messages.clientId, createdAt: messages.createdAt, rowid: messageRowid })
        .from(messages)
        .where(and(eq(messages.sessionId, sessionId), inArray(messages.role, ['user', 'message_tombstone']), inArray(messages.clientId, missingStartIds)));
      assertCurrent?.();
      for (const start of starts) userStarts.set(start.clientId, { createdAt: start.createdAt, rowid: start.rowid });
    }
    const rowStarts = new Map(orderedRows.map(row => [row.clientId, { createdAt: row.createdAt, rowid: row.rowid }]));
    const missingAfterIds = [...new Set(
      [...embeddedRefusedStarts.entries()]
        .filter(([switchId, start]) => {
          const userId = refusedUserBySwitch.get(switchId);
          return userId !== undefined && !userStarts.has(userId) && !!start.afterClientId && !rowStarts.has(start.afterClientId);
        })
        .map(([, start]) => start.afterClientId!),
    )];
    if (missingAfterIds.length > 0) {
      const starts = await db.select({ clientId: messages.clientId, createdAt: messages.createdAt, rowid: messageRowid })
        .from(messages)
        .where(and(eq(messages.sessionId, sessionId), inArray(messages.clientId, missingAfterIds)));
      for (const start of starts) rowStarts.set(start.clientId, { createdAt: start.createdAt, rowid: start.rowid });
    }
    for (const [switchId, userId] of refusedUserBySwitch) {
      let start = userStarts.get(userId);
      if (!start) {
        const embedded = embeddedRefusedStarts.get(switchId);
        if (embedded?.afterClientId) {
          start = rowStarts.get(embedded.afterClientId)
            ?? (embedded.createdAt !== undefined ? { createdAt: embedded.createdAt, rowid: Number.POSITIVE_INFINITY } : undefined);
        } else if (embedded?.createdAt !== undefined) {
          start = { createdAt: embedded.createdAt, rowid: 0 };
        }
      }
      if (start) refusedTurnStarts.set(switchId, start);
    }
  }
  const page = orderedRows
    .map((r) => {
      const message = parseRawHistoryRow(r);
      if ((role === 'replay' || role === undefined) && message && message.agentMeta === null && r.agentMeta !== null) {
        message.agentMeta = { invalidHandoffMetadata: true };
      }
      if (message && historicalStarts.has(r.rowid)) message.historyOnly = true;
      const refusedTurnStart = refusedTurnStarts.get(r.clientId);
      return message && refusedTurnStart ? { ...message, refusedTurnStart } : message;
    })
    .filter((row): row is NonNullable<typeof row> => row !== null);
  if (role === 'authorization' && !after && !before && allowOrcaLeadInheritance !== false) {
    const worker = ownerEpoch === undefined ? null : await readActiveOrcaWorkerAuthorizationLink(db, sessionId);
    const leadSessionId = ownerEpoch === undefined ? await readActiveOrcaLeadSessionId(db, sessionId) : worker?.leadSessionId;
    assertCurrent?.();
    if (leadSessionId) {
      const leadPage = await readHistoryPage(leadSessionId, {
        limit,
        role: 'authorization',
        detectTruncation,
        allowOrcaLeadInheritance: false,
        client: dbClient,
        assertCurrent,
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
        const orcaLeadRevocation = ownerEpoch !== undefined && worker && !worker.executionDeviceId && !worker.remoteSessionId &&
          (leadPage.messages.some(isSharedGuest) || (!leadPage.complete && await readLatestVisibleLeadGuest(db, leadSessionId)))
          ? { workerSessionId: sessionId, scope: orcaWorkerAuthorizationScope(ownerEpoch, sessionId, worker) }
          : undefined;
        return {
          messages: finalMessages,
          complete: leadPage.complete && complete && !truncatedMerged,
          ...(orcaLeadRevocation ? { orcaLeadRevocation } : {}),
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
