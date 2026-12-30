import { normalizeVideoSettlementDisplays, type VideoSettlementDisplay } from '../../../shared/videoSettlementDisplay.js';
import { and, asc, desc, eq, gt, inArray, isNull, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import { historyViewFailure, isHistoryViewUnavailable } from '@cindy/maker-shared/message-window';
import { sumUsageAmounts, supplementalConversationAmounts } from '@cindy/maker-shared/usage-cost-details';
import { historyOutlineContent, historyOutlineContentStamp, withHistoryArtifacts } from './historyViewOutline';
import { getDbClient, getCurrentDbClientSnapshot } from '../client/current';
import type { DbClient } from '../client/DbClient';
import { messages, sessions } from '../schema';
import { messageRowid } from '../retriedUserTurnSupersede.js';
import { readGroupRunDeliveries } from '../../scheduler-host/cindyGroupDeliveryStore.js';
import { BOT_GROUP_NO_REPLY_SENTINEL } from '../../../shared/botGroupChat.js';
import { messageToCamel } from '../mapper';
import { parseAgentMetaRecord } from '../messageMutations.js';
import { throwIpcError, requireString } from '../../utils/ipcValidate';
import { recoverGeneratedImagesForHistory } from '../../cindy-media/generatedImageRecovery';
import type { restoreTaskImageRows } from '../../cindy-media/taskImageDelivery';
import { buildTurnUsageDetails, normalizeTurnUsageDetails, type TurnUsageDetails } from '../../../shared/turnUsageDetails.js';
import { mediaValueEstimates } from '../../../shared/mediaValueEstimates.js';
import {
  addCompatibleRegionalMoney,
  asValueEstimateMoney,
  legacyUsdMoney,
  normalizeRegionalMoney,
  sumMoneyByCurrency,
  type RegionalMoney,
} from '../../../shared/regionalMoney.js';
import type { Message } from '../../../renderer/lib/ccAgent.types';
import { createHistoryViewReader, HISTORY_OUTLINE_BATCH_SIZE, HISTORY_OUTLINE_QUERY_CHUNK } from './historyViewReader';
import { HISTORY_SESSION_WRITES_TABLE } from '../historySessionWrites';
import { measureTraceOperation } from '../../performance-trace/measure';
import { createLogger } from '../../logger';

const log = createLogger('localDb/historyView');

type MessageRow = typeof messages.$inferSelect;
type MessageRowWithRowid = MessageRow & { rowid: number };

export interface LocalHistoryReadPorts {
  importBeforeList?(sessionId: string, opts: { deviceLinkFirstPage: boolean }): Promise<void>;
  restoreTaskImages?: typeof restoreTaskImageRows;
}

export interface LocalHistoryViewReaderPorts extends LocalHistoryReadPorts {
  running(sessionId: string): boolean;
  live(sessionId: string): Message[];
  isDeviceLinkCaller?(): boolean;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const UNAVAILABLE_LOG_INTERVAL_MS = 60_000;
const UNAVAILABLE_LOG_MAX_KEYS = 64;

function storedHistoryVisible(sessionId: string) {
  return sql`EXISTS (SELECT 1 FROM ${sessions}
    WHERE ${sessions.id} = ${sessionId} AND (${sessions.clearedAt} IS NULL OR ${messages.createdAt} > ${sessions.clearedAt}))`;
}

function notAutoResumeAgentMetaSql() {
  return sql`(${messages.agentMeta} IS NULL OR CASE WHEN json_valid(${messages.agentMeta}) THEN json_extract(${messages.agentMeta}, '$.autoResume') END IS NOT 1)`;
}

export interface PriorUserRoundCost {
  targetCost?: RegionalMoney;
  targetUsage?: TurnUsageDetails;
  amounts?: RegionalMoney[];
  conversationAmounts?: RegionalMoney[];
  additionalCosts?: RegionalMoney[];
  videoSettlements?: VideoSettlementDisplay[];
  money: RegionalMoney | null;
  costUsd: number;
  hasEstimatedValue: boolean;
  isFirstUserRound?: boolean;
}

function isSilentGroupDelivery(row: MessageRow, delivery: ReturnType<typeof readGroupRunDeliveries>): boolean {
  if (row.role !== 'assistant' || !row.content.includes(BOT_GROUP_NO_REPLY_SENTINEL)) return false;
  const message = messageToCamel(row);
  const meta = message.agentMeta;
  const origin = meta?.origin;
  return origin?.kind === 'scheduler' && !!origin.runId && !meta?.parentUuid
    && meta?.assistantPhase !== 'commentary' && !meta?.failedSamplingAttempt
    && typeof message.content === 'string' && message.content.trim() === BOT_GROUP_NO_REPLY_SENTINEL
    && delivery(origin.runId)?.text === 'SILENT';
}

export function createReadMessagesList(ports: LocalHistoryReadPorts) {
  return async function readMessagesList(sessionId: unknown, opts: unknown, skipImport = false, outline = false, storedOnly = false) {
    const sid = requireString(sessionId, 'sessionId');
    const limit = clampLimit((opts as { limit?: number } | undefined)?.limit, outline);
    const before = (opts as { before?: string } | undefined)?.before;
    const beforeTs = (opts as { beforeTs?: number } | undefined)?.beforeTs;
    const after = (opts as { after?: string } | undefined)?.after;
    const imageDbClient = getDbClient();
    const db = imageDbClient.drizzle;
    if (!before && beforeTs == null && !after && !outline) {
      void recoverGeneratedImagesForHistory(sid).catch(() => undefined);
    }

    const importBeforeList = ports.importBeforeList;
    if (!skipImport && importBeforeList) await measureTraceOperation('local-db:messages:import', () =>
      importBeforeList(sid, { deviceLinkFirstPage: !before && beforeTs == null && !after }));

    let beforeCursor: { createdAt: number; rowid: number } | null = null;
    let afterCursor: { createdAt: number; rowid: number } | null = null;
    let beforeMs: number | null = null;
    if (typeof before === 'string' && before) {
      const beforeRow = await db
        .select({ createdAt: messages.createdAt, rowid: messageRowid })
        .from(messages)
        .where(eq(messages.id, before))
        .limit(1);
      if (beforeRow.length > 0) {
        beforeCursor = beforeRow[0];
      } else if (storedOnly) throwIpcError('NOT_FOUND', 'History range changed');
    } else if (typeof beforeTs === 'number' && Number.isFinite(beforeTs)) {
      beforeMs = beforeTs;
    }
    if (!beforeCursor && beforeMs === null && typeof after === 'string' && after) {
      const afterRow = await db
        .select({ createdAt: messages.createdAt, rowid: messageRowid })
        .from(messages)
        .where(and(eq(messages.id, after), eq(messages.sessionId, sid)))
        .limit(1);
      if (afterRow.length > 0) afterCursor = afterRow[0];
      else if (storedOnly) throwIpcError('NOT_FOUND', 'History range changed');
    }

    const sessionRow = await db
      .select({ clearedAt: sessions.clearedAt })
      .from(sessions)
      .where(eq(sessions.id, sid))
      .limit(1);
    const clearedAtMs = sessionRow[0]?.clearedAt ?? null;

    const readsForwardFromCursor = afterCursor !== null
      && (clearedAtMs === null || afterCursor.createdAt > clearedAtMs);
    let position: SQL | undefined;
    if (beforeCursor) {
      position = sql`(${messages.createdAt}, ${messageRowid}) < (${beforeCursor.createdAt}, ${beforeCursor.rowid})`;
    } else if (beforeMs !== null) {
      position = lt(messages.createdAt, beforeMs);
    } else if (afterCursor && readsForwardFromCursor) {
      position = sql`(${messages.createdAt}, ${messageRowid}) > (${afterCursor.createdAt}, ${afterCursor.rowid})`;
    }
    let clearBound = clearedAtMs === null || readsForwardFromCursor ? undefined : gt(messages.createdAt, clearedAtMs);

    const read = (batchLimit: number) => db
      .select({
        ...getMessageSelectFields(),
        ...(outline ? { content: historyOutlineContent(), historyContentStamp: historyOutlineContentStamp() } : {}),
        rowid: messageRowid,
      })
      .from(messages)
      .where(and(eq(messages.sessionId, sid), isNull(messages.rewindAt), position, clearBound))
      .orderBy(
        afterCursor ? asc(messages.createdAt) : desc(messages.createdAt),
        afterCursor ? asc(messageRowid) : desc(messageRowid),
      )
      .limit(batchLimit);
    const rows: Awaited<ReturnType<typeof read>> = [];
    let delivery: ReturnType<typeof readGroupRunDeliveries> | undefined;
    const getDelivery = (runId: string) => (delivery ??= readGroupRunDeliveries())(runId);
    const hiddenRows = new Set<string>();
    const queryLimit = outline ? HISTORY_OUTLINE_QUERY_CHUNK : MAX_LIMIT;
    let batchLimit = Math.min(limit, queryLimit);
    while (rows.length < limit) {
      const batch = await measureTraceOperation('local-db:messages:query', async () => read(batchLimit));
      for (const row of batch) {
        if (isSilentGroupDelivery(row, getDelivery)) {
          if (!storedOnly) continue;
          hiddenRows.add(row.id);
        }
        rows.push(row);
        if (rows.length === limit) break;
      }
      if (batch.length < batchLimit || rows.length === limit) break;
      const last = batch[batch.length - 1];
      batchLimit = Math.min(queryLimit, Math.max(limit - rows.length, DEFAULT_LIMIT));
      if (afterCursor) clearBound = undefined;
      position = afterCursor
        ? sql`(${messages.createdAt}, ${messageRowid}) > (${last.createdAt}, ${last.rowid})`
        : sql`(${messages.createdAt}, ${messageRowid}) < (${last.createdAt}, ${last.rowid})`;
    }
    const orderedRows = afterCursor ? rows.slice().reverse() : rows;
    const restoreImages = storedOnly ? undefined : ports.restoreTaskImages;
    const restored = restoreImages
      ? await measureTraceOperation('local-db:messages:images', () => restoreImages(imageDbClient, orderedRows))
      : orderedRows;
    const listed = await measureTraceOperation('local-db:messages:costs', () =>
      hydrateLegacyUserTurnCosts(restored.map(messageToCamelWithRowid), { clearedAtMs, contiguousWindow: true }));
    const visibleMarked = hiddenRows.size ? listed.map((row) => hiddenRows.has(row.id) ? { ...row, historyViewHidden: true } : row) : listed;
    if (!outline) return visibleMarked;
    const stamps = new Map(orderedRows.map((row) => [row.id, (row as { historyContentStamp?: string }).historyContentStamp]));
    return visibleMarked.map((row) => withHistoryArtifacts({ ...row, historyContentStamp: stamps.get(row.id) ?? undefined }));
  };
}

export async function readHistorySessionRevision(sessionId: string): Promise<string> {
  const current = getCurrentDbClientSnapshot();
  if (!current) throw new Error('DbClient not ready');
  const [version] = await current.client.query<{ changes: number; version: number; counted: number }>(
    `SELECT total_changes() AS changes, data_version AS version,
      (SELECT count(*) FROM temp.sqlite_master WHERE type = 'table' AND name = ?) AS counted
    FROM pragma_data_version`, [HISTORY_SESSION_WRITES_TABLE]);
  if (!version.counted) return `${current.clientEpoch}:${version.version}:${version.changes}`;
  const [session] = await current.client.query<{ version: number; hidden: number }>(
    `SELECT version, hidden_edits AS hidden FROM temp.${HISTORY_SESSION_WRITES_TABLE} WHERE session_id = ?`, [sessionId]);
  return `${current.clientEpoch}:${version.version}:s${session?.version ?? 0}:h${session?.hidden ?? 0}`;
}

export function historyHiddenEditRevision(revision: string): string | undefined {
  const counted = /^(.+):s\d+(:h\d+)$/.exec(revision);
  return counted ? `${counted[1]}${counted[2]}` : undefined;
}

function createUnavailablePageLog() {
  const loggedAt = new Map<string, number>();
  return (sessionId: string, read: 'latest' | 'older', error: unknown): void => {
    const key = `${read}:${sessionId}`;
    const now = Date.now();
    if (now - (loggedAt.get(key) ?? -Infinity) < UNAVAILABLE_LOG_INTERVAL_MS) return;
    loggedAt.delete(key);
    loggedAt.set(key, now);
    if (loggedAt.size > UNAVAILABLE_LOG_MAX_KEYS) loggedAt.delete(loggedAt.keys().next().value!);
    log.warn('history page unavailable', { sessionRef: sessionId.slice(0, 8), ...historyViewFailure(read, error) });
  };
}

export function createLocalHistoryViewReader(ports: LocalHistoryViewReaderPorts) {
  const readMessagesList = createReadMessagesList(ports);
  const readRunning = (sessionId: string) => ports.running(sessionId);
  const readLive = (sessionId: string) => ports.live(sessionId);
  const readAnchor = async (sessionId: string, id: string, outline: boolean | undefined, byClientId: boolean, storedOnly?: true) => {
    const imageDbClient = getDbClient();
    const db = imageDbClient.drizzle;
    const [session] = await db.select({ clearedAt: sessions.clearedAt }).from(sessions)
      .where(eq(sessions.id, sessionId)).limit(1);
    if (!session) throwIpcError('NOT_FOUND', 'History is unavailable');
    if (!byClientId && id.startsWith('history-live:')) {
      const live = readLive(sessionId).find((row) => row.id === id);
      if (live && (session.clearedAt === null || Date.parse(live.createdAt) > session.clearedAt)) return live;
    }
    const [row] = await db.select({ ...getMessageSelectFields(), ...(outline ? { content: historyOutlineContent() } : {}),
      ...(outline && storedOnly ? { historyContentStamp: historyOutlineContentStamp() } : {}),
      rowid: messageRowid }).from(messages)
      .where(and(eq(messages.sessionId, sessionId),
        byClientId ? eq(messages.clientId, id)
        : id.startsWith('history-live:') ? eq(messages.clientId, id.slice('history-live:'.length)) : eq(messages.id, id),
        isNull(messages.rewindAt),
        session.clearedAt !== null ? gt(messages.createdAt, session.clearedAt) : undefined)).limit(1);
    if (!row) throwIpcError('NOT_FOUND', 'History range changed');
    const [restored] = !storedOnly && ports.restoreTaskImages ? await ports.restoreTaskImages(imageDbClient, [row]) : [row];
    const mapped = messageToCamelWithRowid(restored);
    const message = storedOnly && isSilentGroupDelivery(row, (runId) => readGroupRunDeliveries()(runId))
      ? { ...mapped, historyViewHidden: true } : mapped;
    const stamp = (row as { historyContentStamp?: string }).historyContentStamp;
    return outline ? withHistoryArtifacts(stamp === undefined ? message : { ...message, historyContentStamp: stamp }) : message;
  };
  const logUnavailablePage = createUnavailablePageLog();
  const reader = createHistoryViewReader({
    list: (sid, opts, skipImport) => readMessagesList(sid, opts, skipImport, false, opts.storedOnly),
    shareScope: () => (ports.isDeviceLinkCaller?.() ? 'device-link' : 'local'),
    isVolatileItemId: (id: string) => id.startsWith('history-live:'),
    revision: readHistorySessionRevision,
    hiddenEditRevision: historyHiddenEditRevision,
    outline: (sid, opts, skipImport) => readMessagesList(sid, opts, skipImport, true, opts.storedOnly),
    hydrate: async (sid, ids, storedOnly) => {
      const imageDbClient = getDbClient();
      const db = imageDbClient.drizzle;
      const [session] = await db.select({ clearedAt: sessions.clearedAt }).from(sessions)
        .where(eq(sessions.id, sid)).limit(1);
      if (!session) throwIpcError('NOT_FOUND', 'History is unavailable');
      const result: Message[] = [];
      for (let offset = 0; offset < ids.length; offset += 100) {
        const batch = ids.slice(offset, offset + 100);
        const rows = await db.select({ ...getMessageSelectFields(), rowid: messageRowid }).from(messages)
          .where(and(eq(messages.sessionId, sid), inArray(messages.id, batch), isNull(messages.rewindAt),
            storedOnly ? storedHistoryVisible(sid) : session.clearedAt !== null ? gt(messages.createdAt, session.clearedAt) : undefined));
        if (rows.length !== batch.length) throwIpcError('NOT_FOUND', 'History range changed');
        result.push(...(!storedOnly && ports.restoreTaskImages ? await ports.restoreTaskImages(imageDbClient, rows) : rows).map(messageToCamelWithRowid));
      }
      return hydrateLegacyUserTurnCosts(result, { clearedAtMs: session.clearedAt ?? null });
    },
    validate: async (sid, ids, storedOnly) => {
      const db = getDbClient().drizzle;
      const [session] = await db.select({ clearedAt: sessions.clearedAt }).from(sessions)
        .where(eq(sessions.id, sid)).limit(1);
      if (!session) throwIpcError('NOT_FOUND', 'History is unavailable');
      const live = storedOnly ? [] : readLive(sid);
      const valid = new Set(live.filter((row) => session.clearedAt === null || Date.parse(row.createdAt) > session.clearedAt)
        .map((row) => row.id));
      const pending = ids.filter((id) => !valid.has(id));
      for (let offset = 0; offset < pending.length; offset += 100) {
        const batch = pending.slice(offset, offset + 100);
        const storedIds = batch.filter((id) => !id.startsWith('history-live:'));
        const clientIds = batch.filter((id) => id.startsWith('history-live:')).map((id) => id.slice('history-live:'.length));
        const rows = await db.select({ id: messages.id, clientId: messages.clientId }).from(messages)
          .where(and(eq(messages.sessionId, sid), isNull(messages.rewindAt),
            or(storedIds.length ? inArray(messages.id, storedIds) : undefined,
              clientIds.length ? inArray(messages.clientId, clientIds) : undefined),
            storedOnly ? storedHistoryVisible(sid) : session.clearedAt !== null ? gt(messages.createdAt, session.clearedAt) : undefined));
        for (const row of rows) { valid.add(row.id); valid.add(`history-live:${row.clientId}`); }
      }
      if (ids.some((id) => !valid.has(id))) throwIpcError('NOT_FOUND', 'History range changed');
    },
    running: readRunning,
    live: readLive,
    anchor: (sessionId, id, outline, storedOnly) => readAnchor(sessionId, id, outline, false, storedOnly),
    anchorByClientId: (sessionId, id, outline, storedOnly) => readAnchor(sessionId, id, outline, true, storedOnly),
  });
  return {
    ...reader,
    page: (...args: Parameters<typeof reader.page>) => reader.page(...args).catch((error: unknown) => {
      if (isHistoryViewUnavailable(error)) logUnavailablePage(args[0], args[1] ? 'older' : 'latest', error);
      throw error;
    }),
  };
}

function clampLimit(raw: unknown, outline: boolean): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return outline ? HISTORY_OUTLINE_BATCH_SIZE : DEFAULT_LIMIT;
  return Math.min(Math.max(Math.floor(n), 1), outline ? HISTORY_OUTLINE_BATCH_SIZE : MAX_LIMIT);
}

export function getMessageSelectFields() {
  return {
    id: messages.id,
    clientId: messages.clientId,
    sessionId: messages.sessionId,
    role: messages.role,
    content: messages.content,
    toolUseId: messages.toolUseId,
    agentMeta: messages.agentMeta,
    agentKind: messages.agentKind,
    createdAt: messages.createdAt,
    rewindAt: messages.rewindAt,
  };
}

export function messageToCamelWithRowid(row: MessageRowWithRowid): Message {
  return {
    ...messageToCamel(row),
    rowid: row.rowid,
  };
}

export interface HydrateLegacyUserTurnCostsOptions {
  clearedAtMs?: number | null;
  contiguousWindow?: boolean;
}

function agentMetaRecordFromValue(
  raw: string | Message['agentMeta'] | undefined,
): Record<string, unknown> | null {
  if (typeof raw === 'string') return parseAgentMetaRecord(raw);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

function hasFiniteRowid(rowid: number | undefined): rowid is number {
  return typeof rowid === 'number' && Number.isFinite(rowid);
}

export async function hydrateLegacyUserTurnCosts(
  history: Message[],
  opts?: HydrateLegacyUserTurnCostsOptions,
): Promise<Message[]> {
  const pageAssistantClientIds = new Set(history.filter(message => message.role === 'assistant')
    .map(message => message.clientId));
  if (pageAssistantClientIds.size === 0) return history;
  const legacyClientIds = new Set(
    history.flatMap((message) => {
      const agentMeta = message.agentMeta;
      return message.role === 'assistant' &&
        agentMeta &&
        typeof agentMeta === 'object' &&
        !Array.isArray(agentMeta) &&
        typeof agentMeta.turnCostUsd === 'number' &&
        Number.isFinite(agentMeta.turnCostUsd) &&
        agentMeta.turnCostUsd > 0 &&
        !(typeof agentMeta.userTurnCostUsd === 'number' && agentMeta.userTurnCostUsd > 0)
        ? [message.clientId]
        : [];
    }),
  );
  const sessionId = history[0]?.sessionId;
  if (!sessionId) return history;
  const oldestOnPage = oldestHistoryMessage(history);
  const oldestCreatedAtMs = Date.parse(oldestOnPage.createdAt);
  if (!Number.isFinite(oldestCreatedAtMs)) return history;
  const oldestHasFiniteRowid = hasFiniteRowid(oldestOnPage.rowid);
  const oldestIsRealUser =
    oldestOnPage.role === 'user' &&
    agentMetaRecordFromValue(oldestOnPage.agentMeta)?.autoResume !== true &&
    oldestHasFiniteRowid;

  let rows: Array<{
    clientId: string;
    role: string;
    meta: Record<string, unknown> | null;
  }>;

  if (
    opts?.contiguousWindow === true &&
    oldestIsRealUser &&
    history.every((message) => hasFiniteRowid(message.rowid))
  ) {
    rows = history
      .filter((message) => message.role === 'user' || message.role === 'assistant')
      .sort(compareHistoryTimeline)
      .map((message) => ({
        clientId: message.clientId,
        role: message.role,
        meta: agentMetaRecordFromValue(message.agentMeta),
      }));
  } else {
    const db = getDbClient().drizzle;
    const clearedAtMs =
      opts !== undefined && opts.clearedAtMs !== undefined
        ? opts.clearedAtMs
        : (
            await db
              .select({ clearedAt: sessions.clearedAt })
              .from(sessions)
              .where(eq(sessions.id, sessionId))
              .limit(1)
          )[0]?.clearedAt ?? null;
    const visibleAfterClear =
      clearedAtMs == null ? [] : [gt(messages.createdAt, clearedAtMs)];
    const visibleRole = sql`${messages.role} IN ('user', 'assistant')`;
    const olderThanOldestOnPage =
      hasFiniteRowid(oldestOnPage.rowid)
        ? sql`(${messages.createdAt}, ${messageRowid}) < (${oldestCreatedAtMs}, ${oldestOnPage.rowid})`
        : lt(messages.createdAt, oldestCreatedAtMs);
    const priorUser = oldestIsRealUser && hasFiniteRowid(oldestOnPage.rowid)
      ? [{ createdAt: oldestCreatedAtMs, rowid: oldestOnPage.rowid }]
      : await db
      .select({
        createdAt: messages.createdAt,
        rowid: messageRowid,
      })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, sessionId),
          sql`${messages.role} = 'user'`,
          visibleRole,
          isNull(messages.rewindAt),
          ...visibleAfterClear,
          olderThanOldestOnPage,
          notAutoResumeAgentMetaSql(),
        ),
      )
      .orderBy(desc(messages.createdAt), desc(messageRowid))
      .limit(1);
    const newestOnPage = newestHistoryMessage(history);
    const newestCreatedAtMs = Date.parse(newestOnPage.createdAt);
    const fromPriorUser = priorUser[0]
      ? sql`(${messages.createdAt}, ${messageRowid}) >= (${priorUser[0].createdAt}, ${priorUser[0].rowid})`
      : undefined;
    const throughNewestOnPage = Number.isFinite(newestCreatedAtMs)
      ? hasFiniteRowid(newestOnPage.rowid)
        ? sql`(${messages.createdAt}, ${messageRowid}) <= (${newestCreatedAtMs}, ${newestOnPage.rowid})`
        : lte(messages.createdAt, newestCreatedAtMs)
      : undefined;
    const dbRows = await db
      .select({
        clientId: messages.clientId,
        role: messages.role,
        agentMeta: messages.agentMeta,
      })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, sessionId),
          visibleRole,
          isNull(messages.rewindAt),
          ...(fromPriorUser ? [fromPriorUser] : []),
          ...(throughNewestOnPage ? [throughNewestOnPage] : []),
          ...visibleAfterClear,
        ),
      )
      .orderBy(asc(messages.createdAt), asc(messageRowid));
    rows = dbRows.map((row) => ({
      clientId: row.clientId,
      role: row.role,
      meta: parseAgentMetaRecord(row.agentMeta),
    }));
  }

  const totalsByClientId = new Map<string, PriorUserRoundCost>();
  const conversationByClientId = new Map<string, RegionalMoney[]>();
  let conversationAmounts: RegionalMoney[] | undefined;
  const mixedRoundByClientId = new Map<string, RegionalMoney[]>();
  const additionalByClientId = new Map<string, RegionalMoney[]>();
  const roundMoneyByClientId = new Map<string, { money: RegionalMoney; isEstimate: boolean }>();
  let roundAmounts: RegionalMoney[] = [];
  let roundValues: RegionalMoney[] = [];
  let additionalCosts: RegionalMoney[] = [];
  let videoSettlements: VideoSettlementDisplay[] | undefined;
  const videoByClientId = new Map<string, VideoSettlementDisplay[]>();
  let hasRealUserBoundary = false;
  let costUsd = 0;
  let hasEstimatedValue = false;
  for (const row of rows) {
    if (row.role === 'user' && row.meta?.autoResume !== true) {
      hasRealUserBoundary = true;
      videoSettlements = normalizeVideoSettlementDisplays(row.meta?.videoSettlements);
      const recorded = row.meta?.mediaCosts;
      const mediaCosts = Array.isArray(recorded) ? recorded.map(normalizeRegionalMoney)
        .filter((value): value is RegionalMoney => !!value && value.amount > 0) : [];
      const mediaEstimates = mediaValueEstimates(row.meta);
      additionalCosts = [...mediaCosts, ...mediaEstimates];
      conversationAmounts = mediaEstimates.length ? [] : undefined;
      roundValues = [...additionalCosts];
      roundAmounts = sumUsageAmounts(additionalCosts);
      costUsd = additionalCosts.filter(value => value.currency === 'USD').reduce((sum, value) => sum + value.amount, 0);
      hasEstimatedValue = mediaEstimates.some(value => value.currency === 'USD');
      continue;
    }
    if (row.role !== 'assistant') continue;
    if (videoSettlements) videoByClientId.set(row.clientId, videoSettlements);
    if (additionalCosts.length) additionalByClientId.set(row.clientId, additionalCosts);
    const meta = row.meta;
    const rawMoney = normalizeRegionalMoney(meta?.turnCost) ??
      (typeof meta?.turnCostUsd === 'number' && Number.isFinite(meta.turnCostUsd) && meta.turnCostUsd > 0
        ? legacyUsdMoney(meta.turnCostUsd) : null);
    const segmentMoney = rawMoney && meta?.turnCostIsEstimate === true ? asValueEstimateMoney(rawMoney) : rawMoney;
    const segment = supplementalConversationAmounts(meta);
    if (segmentMoney) segment.unshift(segmentMoney);
    if (segment.length) {
      roundValues = sumMoneyByCurrency([...roundValues, ...segment]);
      roundAmounts = sumUsageAmounts([...roundAmounts, ...segment]);
    }
    if (conversationAmounts) {
      conversationAmounts = sumUsageAmounts([...conversationAmounts, ...segment]);
      if (pageAssistantClientIds.has(row.clientId)) conversationByClientId.set(row.clientId, conversationAmounts);
    }
    if (hasRealUserBoundary && roundAmounts.length > 1 && pageAssistantClientIds.has(row.clientId)) {
      mixedRoundByClientId.set(row.clientId, roundAmounts);
    }
    const needsProjection = additionalCosts.length > 0 || (roundAmounts.length > 1 && !meta?.userTurnCost);
    const roundMoney = needsProjection && pageAssistantClientIds.has(row.clientId)
      ? addCompatibleRegionalMoney(roundValues, segmentMoney?.currency) : null;
    if (hasRealUserBoundary && roundMoney) roundMoneyByClientId.set(row.clientId, {
      money: roundMoney,
      isEstimate: roundAmounts.some(value => value.currency === roundMoney.currency && value.kind === 'value-estimate'),
    });
    const segmentCost = meta?.turnCostUsd;
    if (
      !hasRealUserBoundary ||
      typeof segmentCost !== 'number' ||
      !Number.isFinite(segmentCost) ||
      segmentCost <= 0
    ) {
      continue;
    }
    costUsd += segmentCost;
    hasEstimatedValue ||= meta?.turnCostIsEstimate === true;
    if (legacyClientIds.has(row.clientId)) {
      totalsByClientId.set(row.clientId, {
        money: legacyUsdMoney(costUsd, roundValues.every(value => value.kind === 'value-estimate')),
        costUsd,
        hasEstimatedValue,
      });
    }
  }

  let hydrated: Message[] | null = null;
  for (let index = 0; index < history.length; index++) {
    const message = history[index];
    const agentMeta = message.agentMeta;
    const additional = additionalByClientId.get(message.clientId);
    const userTurnAmounts = mixedRoundByClientId.get(message.clientId);
    const videoSettlements = videoByClientId.get(message.clientId);
    if (additional || userTurnAmounts || videoSettlements) {
      const round = roundMoneyByClientId.get(message.clientId);
      hydrated ??= history.slice();
      hydrated[index] = { ...message, agentMeta: { ...agentMeta,
        ...(round ? {
          userTurnCost: round.money,
          userTurnCostUsd: round.money.currency === 'USD' ? round.money.amount : undefined,
          userTurnCostIsEstimate: round.isEstimate,
        } : {}),
        turnUsageDetails: buildTurnUsageDetails({ ...normalizeTurnUsageDetails(agentMeta?.turnUsageDetails, agentMeta?.turnCostIsEstimate === true), additionalCosts: additional, userTurnAmounts,
          userTurnConversationAmounts: conversationByClientId.get(message.clientId), videoSettlements }) ?? undefined,
      } };
      continue;
    }
    if (
      message.role !== 'assistant' ||
      !agentMeta ||
      typeof agentMeta !== 'object' ||
      Array.isArray(agentMeta) ||
      typeof agentMeta.turnCostUsd !== 'number' ||
      !Number.isFinite(agentMeta.turnCostUsd) ||
      agentMeta.turnCostUsd <= 0 ||
      (typeof agentMeta.userTurnCostUsd === 'number' && agentMeta.userTurnCostUsd > 0)
    ) {
      continue;
    }
    const total = totalsByClientId.get(message.clientId);
    if (!total) continue;
    hydrated ??= history.slice();
    hydrated[index] = {
      ...message,
      agentMeta: {
        ...(hydrated[index].agentMeta ?? agentMeta),
        ...(total.money ? { userTurnCost: total.money } : {}),
        userTurnCostUsd: total.costUsd,
        userTurnCostIsEstimate: total.hasEstimatedValue,
      },
    };
  }
  return hydrated ?? history;
}

export function isAutoResumeUserMessage(agentMeta: string | null): boolean {
  return parseAgentMetaRecord(agentMeta)?.autoResume === true;
}

const PRIOR_USER_SCAN_BATCH = 32;

interface MessagePosition {
  createdAt: number;
  rowid: number;
}

interface PriorUserBoundary extends MessagePosition {
  meta: Record<string, unknown> | null;
}

async function readPriorUserRoundBoundary(
  db: DbClient['drizzle'],
  sessionId: string,
  target: MessagePosition,
  visibleAfterClear: SQL[],
): Promise<{ boundary?: PriorUserBoundary; isFirstUserRound: boolean }> {
  let boundary: PriorUserBoundary | undefined;
  let requestCount = 0;
  let cursor: MessagePosition = target;
  for (;;) {
    const page = await db
      .select({ createdAt: messages.createdAt, rowid: messageRowid, agentMeta: messages.agentMeta })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, sessionId),
          eq(messages.role, 'user'),
          isNull(messages.rewindAt),
          sql`(${messages.createdAt}, ${messageRowid}) < (${cursor.createdAt}, ${cursor.rowid})`,
          ...visibleAfterClear,
        ),
      )
      .orderBy(desc(messages.createdAt), desc(messageRowid))
      .limit(PRIOR_USER_SCAN_BATCH);
    for (const row of page) {
      const meta = parseAgentMetaRecord(row.agentMeta);
      if (meta?.autoResume === true) continue;
      boundary ??= { createdAt: row.createdAt, rowid: row.rowid, meta };
      if (meta?.delivery !== 'steer' && ++requestCount > 1) {
        return { boundary, isFirstUserRound: false };
      }
    }
    if (page.length < PRIOR_USER_SCAN_BATCH) return { boundary, isFirstUserRound: requestCount === 1 };
    cursor = page[page.length - 1];
  }
}

function assistantSegmentCost(meta: ReturnType<typeof parseAgentMetaRecord>) {
  const money = normalizeRegionalMoney(meta?.turnCost) ??
    (typeof meta?.turnCostUsd === 'number' && Number.isFinite(meta.turnCostUsd) && meta.turnCostUsd > 0
      ? legacyUsdMoney(meta.turnCostUsd) : undefined);
  return money && (money.kind === 'value-estimate' || meta?.turnCostIsEstimate === true)
    ? asValueEstimateMoney(money) : money;
}

export async function readPriorUserRoundCost(
  sessionId: string,
  assistantClientId: string,
  client: DbClient = getDbClient(),
): Promise<PriorUserRoundCost> {
  const db = client.drizzle;
  const [target] = await db
    .select({ createdAt: messages.createdAt, rowid: messageRowid, agentMeta: messages.agentMeta })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.clientId, assistantClientId),
        eq(messages.role, 'assistant'),
        isNull(messages.rewindAt),
      ),
    )
    .limit(1);
  if (!target) return { money: null, costUsd: 0, hasEstimatedValue: false };

  const [session] = await db
    .select({ clearedAt: sessions.clearedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  const visibleAfterClear =
    session?.clearedAt == null ? [] : [gt(messages.createdAt, session.clearedAt)];
  const beforeTarget = sql`(${messages.createdAt}, ${messageRowid}) < (${target.createdAt}, ${target.rowid})`;

  const { boundary, isFirstUserRound } = await readPriorUserRoundBoundary(
    db,
    sessionId,
    target,
    visibleAfterClear,
  );
  if (!boundary) return { money: null, costUsd: 0, hasEstimatedValue: false };

  const afterBoundary = sql`(${messages.createdAt}, ${messageRowid}) > (${boundary.createdAt}, ${boundary.rowid})`;
  const assistantRows = await db
    .select({ agentMeta: messages.agentMeta })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.role, 'assistant'),
        isNull(messages.rewindAt),
        afterBoundary,
        beforeTarget,
        ...visibleAfterClear,
      ),
    )
    .orderBy(asc(messages.createdAt), asc(messageRowid));

  const values: RegionalMoney[] = [];
  const additionalCosts: RegionalMoney[] = [];
  const videoSettlements = normalizeVideoSettlementDisplays(boundary.meta?.videoSettlements);
  const mediaCosts = boundary.meta?.mediaCosts;
  if (Array.isArray(mediaCosts)) {
    for (const value of mediaCosts) {
      const cost = normalizeRegionalMoney(value);
      if (cost?.kind === 'actual-cost' && cost.amount > 0) {
        values.push(cost);
        additionalCosts.push(cost);
      }
    }
  }
  const estimatedCurrencies = new Set<RegionalMoney['currency']>();
  for (const value of mediaValueEstimates(boundary.meta)) {
    values.push(value);
    additionalCosts.push(value);
    estimatedCurrencies.add(value.currency);
  }
  for (const row of assistantRows) {
    const meta = parseAgentMetaRecord(row.agentMeta);
    const segment = assistantSegmentCost(meta);
    if (segment && segment.amount > 0) {
      values.push(segment);
      if (segment.kind === 'value-estimate') estimatedCurrencies.add(segment.currency);
    }
    for (const value of supplementalConversationAmounts(meta)) {
      values.push(value);
      if (value.kind === 'value-estimate') estimatedCurrencies.add(value.currency);
    }
  }
  const amounts = sumUsageAmounts(values);
  const money = addCompatibleRegionalMoney(values);
  const hasEstimatedValue = money !== null && estimatedCurrencies.has(money.currency);
  const hasMediaEstimate = additionalCosts.some(cost => cost.kind === 'value-estimate');
  const targetMeta = hasMediaEstimate
    ? parseAgentMetaRecord(target.agentMeta) : null;
  return {
    ...(amounts.length > 1 && { amounts }),
    ...(hasMediaEstimate && {
      targetCost: assistantSegmentCost(targetMeta),
      targetUsage: normalizeTurnUsageDetails(targetMeta?.turnUsageDetails, targetMeta?.turnCostIsEstimate === true),
      conversationAmounts: sumUsageAmounts(values.slice(additionalCosts.length)),
    }),
    money,
    costUsd: money?.currency === 'USD' ? money.amount : 0,
    hasEstimatedValue,
    ...(additionalCosts.length ? { additionalCosts } : {}),
    ...(videoSettlements ? { videoSettlements } : {}),
    ...(isFirstUserRound ? { isFirstUserRound } : {}),
  };
}

function oldestHistoryMessage(history: Message[]): Message {
  return history.reduce((oldest, message) =>
    compareHistoryTimeline(message, oldest) < 0 ? message : oldest,
  );
}

function newestHistoryMessage(history: Message[]): Message {
  return history.reduce((newest, message) =>
    compareHistoryTimeline(message, newest) > 0 ? message : newest,
  );
}

function compareHistoryTimeline(a: Message, b: Message): number {
  const timeDiff = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
  const aRowid = typeof a.rowid === 'number' ? a.rowid : Number.NaN;
  const bRowid = typeof b.rowid === 'number' ? b.rowid : Number.NaN;
  if (Number.isFinite(aRowid) && Number.isFinite(bRowid) && aRowid !== bRowid) {
    return aRowid - bRowid;
  }
  return 0;
}
