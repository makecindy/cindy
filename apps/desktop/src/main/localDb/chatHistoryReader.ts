import { and, asc, desc, eq, gte, lt, inArray, isNotNull, isNull, ne, not, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';

import type { HistoryCompanion } from '@cindy/mcps';
import { COMPANION_DIRECT_CLIENT_PREFIX, COMPANION_HISTORY_CLIENT_PREFIX } from '../companion-cloud/mirror.js';
import { historyCompanionJson, parseHistoryCompanion, teammateHistoryFilter } from './historyCompanion';
import type { DbClient } from './client/DbClient.js';
import { getDbClient } from './client/current';
import { HistoryPageBudget, historyPageWithinBudget } from './historyPageBudget';
import { sessions, messages } from './schema';
import { fetchMessageCounts } from './messageCounts.js';
import { messageToCamel } from './mapper';
import { parseOrcaRemoteLead, type OrcaRemoteLead } from '../../shared/orcaRemoteWorker.js';
import { parseSessionCreatedBy, type SessionCreatedBy } from '../../shared/sessionOrigin.js';
import { remoteVisibleSessionSql } from './ipc/botRemoteVisibility.js';
import {
  historyWorkingDirGroupKey,
  historyWorkingDirKey,
  managedDialogueRootLikePatterns,
  normalizeHistoryWorkingDir,
  resolveStoredWorkingDirCandidates,
} from './workingDirHistoryFilter';

const messageRowid = sql<number>`"messages"."rowid"`;

function remoteOrcaHistoryIdentity(raw: unknown): { orcaRemoteLead?: OrcaRemoteLead } {
  const lead = parseOrcaRemoteLead(raw);
  return lead ? { orcaRemoteLead: lead } : {};
}

function sessionCreatedByHistoryIdentity(raw: unknown): { createdBySession?: SessionCreatedBy } {
  const origin = parseSessionCreatedBy(raw);
  return origin ? { createdBySession: origin } : {};
}

export type HistoryOrder = 'asc' | 'desc';
export type HistoryAgentKind = 'cc' | 'codex' | 'pi' | 'acp';

export interface HistoryCursor {
  createdAt: number;
  id: string;
  rowid?: number;
}

export interface HistoryPage<T> {
  items: T[];
  nextCursor: HistoryCursor | null;
  hasMore: boolean;
}

export interface ListWorkdirsParams {
  sessionIds?: string[] | null;
  limit: number;
  cursor: HistoryCursor | null;
  order: HistoryOrder;
}

export interface WorkdirAggregate {
  workingDir: string;
  sessionCount: number;
  firstSessionAt: number;
  lastSessionAt: number;
  agentKinds: string[];
}

export async function listWorkdirsForHistory(
  params: ListWorkdirsParams,
): Promise<HistoryPage<WorkdirAggregate>> {
  const scopedSessionIds = params.sessionIds ?? null;
  if (scopedSessionIds !== null && scopedSessionIds.length === 0) {
    return { items: [], nextCursor: null, hasMore: false };
  }
  const db = getDbClient().drizzle;
  const orderFn = params.order === 'asc' ? asc : desc;
  const sessionActivityTs = sql<number>`COALESCE(${sessions.lastActivityAt}, ${sessions.userSendAt}, ${sessions.updatedAt}, ${sessions.createdAt})`;
  const lastTs = sql<number>`MAX(${sessionActivityTs})`;
  const firstTs = sql<number>`MIN(${sessions.createdAt})`;
  const cnt = sql<number>`COUNT(*)`;
  const kinds = sql<string>`GROUP_CONCAT(DISTINCT ${sessions.agentKind})`;

  const baseConds = [ne(sessions.status, 'deleted'), isNotNull(sessions.workingDir)];
  if (scopedSessionIds !== null) baseConds.push(inArray(sessions.id, scopedSessionIds));
  for (const pattern of managedDialogueRootLikePatterns()) {
    baseConds.push(sql`${sessions.workingDir} NOT LIKE ${pattern} ESCAPE '!'`);
  }

  const rows = await db
    .select({
      workingDir: sessions.workingDir,
      sessionCount: cnt,
      firstSessionAt: firstTs,
      lastSessionAt: lastTs,
      agentKinds: kinds,
    })
    .from(sessions)
    .where(and(...baseConds))
    .groupBy(sessions.workingDir)
    .orderBy(orderFn(lastTs), orderFn(sessions.workingDir));

  const compareDir = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const displayOf = (raw: string | null): string =>
    normalizeHistoryWorkingDir(raw) ?? (raw as string);
  const foldedBuckets = new Map<string, typeof rows>();
  for (const row of rows) {
    const folded = historyWorkingDirKey(row.workingDir) ?? displayOf(row.workingDir);
    const bucket = foldedBuckets.get(folded);
    if (bucket) bucket.push(row);
    else foldedBuckets.set(folded, [row]);
  }
  const merged = new Map<string, WorkdirAggregate>();
  const mergeRow = (key: string, r: (typeof rows)[number]): void => {
    const display = displayOf(r.workingDir);
    const agentKinds = (r.agentKinds ?? '').split(',').filter((s) => s.length > 0);
    const rowFirst = Number(r.firstSessionAt);
    const rowLast = Number(r.lastSessionAt);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, {
        workingDir: display,
        sessionCount: Number(r.sessionCount),
        firstSessionAt: rowFirst,
        lastSessionAt: rowLast,
        agentKinds,
      });
      return;
    }
    if (
      rowLast > existing.lastSessionAt ||
      (rowLast === existing.lastSessionAt && compareDir(display, existing.workingDir) < 0)
    ) {
      existing.workingDir = display;
    }
    existing.sessionCount += Number(r.sessionCount);
    existing.firstSessionAt = Math.min(existing.firstSessionAt, rowFirst);
    existing.lastSessionAt = Math.max(existing.lastSessionAt, rowLast);
    existing.agentKinds = [...new Set([...existing.agentKinds, ...agentKinds])];
  };
  for (const [folded, bucket] of foldedBuckets) {
    const distinctSpellings = new Set(bucket.map((row) => displayOf(row.workingDir)));
    if (distinctSpellings.size <= 1) {
      for (const row of bucket) mergeRow(folded, row);
      continue;
    }
    for (const row of bucket) {
      mergeRow((await historyWorkingDirGroupKey(row.workingDir)) ?? folded, row);
    }
  }
  const ordered = [...merged.values()].sort((a, b) => {
    const byTime = params.order === 'asc'
      ? a.lastSessionAt - b.lastSessionAt
      : b.lastSessionAt - a.lastSessionAt;
    if (byTime !== 0) return byTime;
    return params.order === 'asc'
      ? compareDir(a.workingDir, b.workingDir)
      : compareDir(b.workingDir, a.workingDir);
  });
  const afterCursor = params.cursor
    ? ordered.filter((item) => params.order === 'asc'
      ? item.lastSessionAt > params.cursor!.createdAt ||
        (item.lastSessionAt === params.cursor!.createdAt && item.workingDir > params.cursor!.id)
      : item.lastSessionAt < params.cursor!.createdAt ||
        (item.lastSessionAt === params.cursor!.createdAt && item.workingDir < params.cursor!.id))
    : ordered;
  const hasMore = afterCursor.length > params.limit;
  const items = hasMore ? afterCursor.slice(0, params.limit) : afterCursor;
  const last = items[items.length - 1];
  const nextCursor: HistoryCursor | null = hasMore && last
    ? { createdAt: last.lastSessionAt, id: last.workingDir }
    : null;
  return { items, nextCursor, hasMore };
}

export interface ListSessionsParams {
  teammateId?: string;
  source?: string;
  timeField?: 'created' | 'activity';
  remoteVisibleOnly?: boolean;
  sessionIds?: string[] | null;
  workdir: string | null;
  fromMs: number | null;
  toMs: number | null;
  agentKind: HistoryAgentKind | null;
  includeDeleted: boolean;
  limit: number;
  cursor: HistoryCursor | null;
  order: HistoryOrder;
}

export interface SessionSummary {
  pinnedAt: number | null;
  hiddenAt: number | null;
  lastActivityAt: number;
  companion: HistoryCompanion | null;
  id: string;
  title: string;
  workingDir: string | null;
  agentKind: string;
  workspaceKind: string;
  model: string;
  status: string;
  source: string;
  orcaRole: string | null;
  orcaRemoteLead?: OrcaRemoteLead;
  createdBySession?: SessionCreatedBy;
  parentSessionId: string | null;
  createdAt: number;
  updatedAt: number;
  userSendAt: number | null;
  messageCount: number;
}

export async function listSessionsForHistory(
  params: ListSessionsParams,
): Promise<HistoryPage<SessionSummary>> {
  const scopedSessionIds = params.sessionIds ?? null;
  if (scopedSessionIds !== null && scopedSessionIds.length === 0) {
    return { items: [], nextCursor: null, hasMore: false };
  }
  const db = getDbClient().drizzle;
  const orderFn = params.order === 'asc' ? asc : desc;

  const lastActivityAt = sql<number>`MAX(${sessions.createdAt}, ${sessions.updatedAt}, COALESCE(${sessions.userSendAt}, 0))`;
  const time = params.timeField === 'activity' ? lastActivityAt : sql<number>`${sessions.createdAt}`;
  const conds = [];
  if (params.teammateId) conds.push(teammateHistoryFilter(sql`${sessions.id}`, params.teammateId));
  if (params.source) conds.push(sql`${sessions.source} = ${params.source}`);
  if (params.remoteVisibleOnly) conds.push(sql.raw(remoteVisibleSessionSql('sessions')));
  if (scopedSessionIds !== null) conds.push(inArray(sessions.id, scopedSessionIds));
  if (!params.includeDeleted) conds.push(ne(sessions.status, 'deleted'));
  if (params.workdir !== null) {
    const candidates = await resolveStoredWorkingDirCandidates(params.workdir);
    if (candidates.length === 0) return { items: [], nextCursor: null, hasMore: false };
    conds.push(inArray(sessions.workingDir, candidates));
  }
  if (params.fromMs !== null) conds.push(gte(time, params.fromMs));
  if (params.toMs !== null) conds.push(lt(time, params.toMs));
  if (params.agentKind !== null) conds.push(eq(sessions.agentKind, params.agentKind));

  if (params.cursor) {
    const { createdAt: c, id } = params.cursor;
    if (params.order === 'desc') {
      conds.push(
        or(lt(time, c), and(eq(time, c), lt(sessions.id, id))),
      );
    } else {
      conds.push(
        or(
          sql`${time} > ${c}`,
          and(eq(time, c), sql`${sessions.id} > ${id}`),
        ),
      );
    }
  }

  const fetchLimit = params.limit + 1;

  const sessionRows = await db
    .select({
      lastActivityAt,
      companionJson: historyCompanionJson(sql`${sessions.id}`),
      id: sessions.id,
      title: sessions.title,
      workingDir: sessions.workingDir,
      agentKind: sessions.agentKind,
      workspaceKind: sessions.workspaceKind,
      model: sessions.model,
      status: sessions.status,
      pinnedAt: sessions.pinnedAt,
      hiddenAt: sessions.hiddenAt,
      source: sessions.source,
      orcaRole: sessions.orcaRole,
      orcaRemoteLead: sessions.orcaRemoteLead,
      createdBySession: sessions.createdBySession,
      parentSessionId: sessions.parentSessionId,
      createdAt: sessions.createdAt,
      updatedAt: sessions.updatedAt,
      userSendAt: sessions.userSendAt,
    })
    .from(sessions)
    .where(and(...conds))
    .orderBy(orderFn(time), orderFn(sessions.id))
    .limit(fetchLimit);

  const sliced = sessionRows.slice(0, params.limit);

  const countMap = await fetchMessageCounts(db, sliced.map(session => session.id));

  const items: SessionSummary[] = historyPageWithinBudget(sliced.map((r) => ({
    lastActivityAt: r.lastActivityAt,
    companion: parseHistoryCompanion(r.companionJson),
    id: r.id,
    title: r.title,
    workingDir: r.workingDir,
    agentKind: r.agentKind,
    workspaceKind: r.workspaceKind,
    model: r.model,
    status: r.status,
    pinnedAt: r.pinnedAt,
    hiddenAt: r.hiddenAt,
    source: r.source,
    orcaRole: r.orcaRole,
    ...remoteOrcaHistoryIdentity(r.orcaRemoteLead),
    ...sessionCreatedByHistoryIdentity(r.createdBySession),
    parentSessionId: r.parentSessionId,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    userSendAt: r.userSendAt,
    messageCount: countMap.get(r.id) ?? 0,
  })));
  const hasMore = sessionRows.length > items.length;
  const last = items[items.length - 1];
  const nextCursor: HistoryCursor | null = hasMore && last
    ? { createdAt: params.timeField === 'activity' ? last.lastActivityAt : last.createdAt, id: last.id }
    : null;
  return { items, nextCursor, hasMore };
}

export type HistoryRole =
  | 'user'
  | 'assistant'
  | 'tool_use'
  | 'tool_result'
  | 'ask_user'
  | 'plan_review'
  | 'thinking'
  | 'error';

export interface GetMessagesParams {
  sessionIds: string[] | null;
  workdir: string | null;
  fromMs: number | null;
  toMs: number | null;
  agentKind: HistoryAgentKind | null;
  roles: HistoryRole[] | null;
  pluginProgressInputId?: string;
  pluginOutputMessageId?: string;
  includeRewound: boolean;
  limit: number;
  cursor: HistoryCursor | null;
  order: HistoryOrder;
  tieBreaker?: 'rowid' | 'id' | 'cloud-id';
  roomOrder?: {
    sessionIds: string[];
    sourceIds: string[];
    positions: ReadonlyMap<string, HistoryCursor>;
  };
}

export interface HistoryMessage {
  id: string;
  clientId?: string;
  sessionId: string;
  sessionWorkingDir: string | null;
  sessionAgentKind: string;
  sessionTitle: string;
  role: string;
  content: unknown;
  toolUseId: string | null;
  agentMeta: unknown;
  createdAt: number;
  rewindAt: number | null;
  historySortId?: string;
}

const MAX_WORKDIR_SESSION_RESOLUTION = 5000;
export const HISTORY_CLOUD_ID_PREFIX = 'cloud:';

export function cloudHistoryPosition(message: { id: string; seq: string; createdAt: number }): HistoryCursor {
  const sequence = /^\d{1,20}$/.test(message.seq) ? message.seq.padStart(20, '0') + ':' : '';
  return { createdAt: message.createdAt, id: HISTORY_CLOUD_ID_PREFIX + sequence + message.id };
}

export function historyCloudSortId(message: Pick<HistoryMessage, 'id' | 'clientId' | 'historySortId'>): string {
  if (message.historySortId !== undefined) return message.historySortId;
  return message.clientId?.startsWith(COMPANION_HISTORY_CLIENT_PREFIX)
    ? HISTORY_CLOUD_ID_PREFIX + message.clientId.slice(COMPANION_HISTORY_CLIENT_PREFIX.length)
    : message.id;
}

export function compareHistoryMessageOrder(a: HistoryCursor, b: HistoryCursor, order: HistoryOrder): number {
  const diff = a.createdAt !== b.createdAt
    ? a.createdAt - b.createdAt
    : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  return order === 'desc' ? -diff : diff;
}

function excludeRoomCopies(
  room: NonNullable<GetMessagesParams['roomOrder']>,
  column: (value: SQLWrapper) => SQLWrapper,
) {
  const startsWith = (prefix: string) => sql`substr(${messages.clientId}, 1, ${prefix.length}) = ${prefix}`;
  const directBody = sql`substr(${messages.clientId}, ${COMPANION_DIRECT_CLIENT_PREFIX.length + 1})`;
  const directSeparator = sql`instr(${directBody}, ':')`;
  const directSource = sql`substr(${directBody}, ${directSeparator} + 1)`;
  const sourceId = sql`CASE
    WHEN ${startsWith(COMPANION_HISTORY_CLIENT_PREFIX)}
      THEN substr(${messages.clientId}, ${COMPANION_HISTORY_CLIENT_PREFIX.length + 1})
    WHEN ${startsWith(COMPANION_DIRECT_CLIENT_PREFIX)} AND ${directSeparator} > 0 AND instr(${directSource}, ':') = 0
      THEN ${directSource}
    END`;
  return not(and(
    inArray(column(messages.sessionId), room.sessionIds),
    sql`coalesce(${sourceId}, '') IN (SELECT value FROM json_each(${JSON.stringify(room.sourceIds)}))`,
  )!);
}

const HYDRATION_BATCH_MAX_BYTES = 1024 * 1024;
const HYDRATION_ALLOWANCE_GROWTH = 4;

interface HistoryMessageScope {
  sessionIds: string[] | null;
  dropSessionTableConds: boolean;
  workdirCandidates: string[] | null;
}

const indexedColumn = (column: SQLWrapper): SQLWrapper => column;
const unindexedColumn = (column: SQLWrapper): SQLWrapper => sql`+${column}`;

function historyMessageConds(
  params: GetMessagesParams,
  scope: HistoryMessageScope,
  column: (column: SQLWrapper) => SQLWrapper,
): Array<SQL | undefined> {
  const conds: Array<SQL | undefined> = [];
  if (!params.includeRewound) conds.push(isNull(column(messages.rewindAt)));
  if (scope.sessionIds !== null && scope.sessionIds.length > 0) {
    conds.push(inArray(column(messages.sessionId), scope.sessionIds));
  }
  if (!scope.dropSessionTableConds) {
    if (scope.workdirCandidates !== null) {
      conds.push(inArray(column(sessions.workingDir), scope.workdirCandidates));
    }
    if (params.agentKind !== null) conds.push(eq(column(sessions.agentKind), params.agentKind));
  }
  if (params.fromMs !== null) conds.push(gte(column(messages.createdAt), params.fromMs));
  if (params.toMs !== null) conds.push(lt(column(messages.createdAt), params.toMs));
  if (params.pluginProgressInputId !== undefined) {
    const progress = sql`json_extract(${messages.agentMeta}, '$.pluginProgressInputId') = ${params.pluginProgressInputId}`;
    conds.push(eq(column(messages.role), 'assistant'),
      params.pluginOutputMessageId === undefined ? progress : or(progress, eq(column(messages.clientId), params.pluginOutputMessageId)),
      sql`json_extract(${messages.agentMeta}, '$.failedSamplingAttempt') IS NULL`);
  }
  if (params.roles !== null && params.roles.length > 0) {
    conds.push(inArray(column(messages.role), params.roles));
  }
  return conds;
}

function hydrationBatchEnd(
  candidates: ReadonlyArray<{ storedBytes: number }>,
  start: number,
  remaining: number,
  growth: number,
): number {
  const allowance = Math.min(HYDRATION_BATCH_MAX_BYTES, remaining * growth);
  let estimated = Number(candidates[start].storedBytes) || 0;
  let end = start + 1;
  while (end < candidates.length) {
    const next = Number(candidates[end].storedBytes) || 0;
    const withinAllowance = estimated + next <= allowance;
    const mayFitAtBudgetEdge = estimated < remaining && next <= remaining;
    if (!withinAllowance && !mayFitAtBudgetEdge) break;
    estimated += next;
    end++;
  }
  return end;
}

export async function getMessagesForHistory(
  params: GetMessagesParams,
  client?: DbClient,
): Promise<HistoryPage<HistoryMessage>> {
  if (params.sessionIds !== null && params.sessionIds.length === 0) {
    return { items: [], nextCursor: null, hasMore: false };
  }
  const db = (client ?? getDbClient()).drizzle;
  const orderFn = params.order === 'asc' ? asc : desc;

  let sessionIdsToFilter = params.sessionIds;
  let dropSessionTableConds = false;
  const workdirCandidates =
    params.workdir !== null ? await resolveStoredWorkingDirCandidates(params.workdir) : null;
  if (workdirCandidates !== null && workdirCandidates.length === 0) {
    return { items: [], nextCursor: null, hasMore: false };
  }
  if (params.workdir !== null || params.agentKind !== null) {
    const sessionConds = [];
    if (workdirCandidates !== null) {
      sessionConds.push(inArray(sessions.workingDir, workdirCandidates));
    }
    if (params.agentKind !== null) sessionConds.push(eq(sessions.agentKind, params.agentKind));
    if (sessionIdsToFilter !== null && sessionIdsToFilter.length > 0) {
      sessionConds.push(inArray(sessions.id, sessionIdsToFilter));
    }
    const sessionRows = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(...sessionConds))
      .limit(MAX_WORKDIR_SESSION_RESOLUTION + 1);
    if (sessionRows.length <= MAX_WORKDIR_SESSION_RESOLUTION) {
      const ids = sessionRows.map((r) => r.id);
      if (ids.length === 0) {
        return { items: [], nextCursor: null, hasMore: false };
      }
      sessionIdsToFilter = ids;
      dropSessionTableConds = true;
    }
  }

  const useCloudOrder = params.tieBreaker === 'cloud-id';
  const roomOrder = useCloudOrder && params.roomOrder?.sessionIds.length && params.roomOrder.sourceIds.length
    ? params.roomOrder
    : undefined;
  const useRowidOrder = params.tieBreaker !== 'id' && !useCloudOrder
    && (!params.cursor || params.cursor.rowid !== undefined);
  const idOrder = useCloudOrder
    ? sql<string>`CASE WHEN substr(${messages.clientId}, 1, ${COMPANION_HISTORY_CLIENT_PREFIX.length}) = ${COMPANION_HISTORY_CLIENT_PREFIX}
      THEN ${HISTORY_CLOUD_ID_PREFIX} || substr(${messages.clientId}, ${COMPANION_HISTORY_CLIENT_PREFIX.length + 1})
      ELSE ${messages.id} END`
    : messages.id;
  const sortOrder = useRowidOrder ? messageRowid : idOrder;
  const pageCondition = (column: (value: SQLWrapper) => SQLWrapper) => {
    const excludeCopies = roomOrder && excludeRoomCopies(roomOrder, column);
    if (!params.cursor) return excludeCopies;
    const { createdAt, id, rowid } = params.cursor;
    const past = sql.raw(params.order === 'desc' ? '<' : '>');
    const sortValue = useRowidOrder && rowid !== undefined ? rowid : id;
    return and(excludeCopies, sql`(${column(messages.createdAt)}, ${column(sortOrder)}) ${past} (${createdAt}, ${sortValue})`);
  };

  const scope = { sessionIds: sessionIdsToFilter, dropSessionTableConds, workdirCandidates };
  const fetchLimit = params.limit + 1;

  const selectCandidates = () => db
    .select({
      id: messages.id,
      sortId: idOrder,
      rowid: messageRowid,
      createdAt: messages.createdAt,
      storedBytes: sql<number>`octet_length(${messages.content})
        + COALESCE(octet_length(${messages.agentMeta}), 0)
        + COALESCE(octet_length(${sessions.title}), 0)
        + COALESCE(octet_length(${sessions.workingDir}), 0)`,
    })
    .from(messages)
    .innerJoin(sessions, eq(messages.sessionId, sessions.id));

  const conds = historyMessageConds(params, scope, indexedColumn);
  const candidates = await selectCandidates()
    .where(and(...conds, pageCondition(indexedColumn)))
    .orderBy(orderFn(messages.createdAt), orderFn(sortOrder))
    .limit(fetchLimit);

  const projectedCandidateIds = new Set<string>();
  if (roomOrder) {
    const cursor = params.cursor;
    const copies = [...roomOrder.positions]
      .filter(([, position]) => !cursor || compareHistoryMessageOrder(position, cursor, params.order) > 0)
      .sort((a, b) => compareHistoryMessageOrder(a[1], b[1], params.order));
    const sourceCopies = new Map<string, string[]>();
    for (const [id, position] of copies) {
      const ids = sourceCopies.get(position.id);
      if (ids) ids.push(id);
      else sourceCopies.set(position.id, [id]);
    }
    const groups = [...sourceCopies.values()];
    if (groups.length) {
      const selectVisibleSources = (sources: string[][], limit: number) => {
        const sourceGroup = sql`json_extract(room_positions.value, '$[1]')`;
        const sourceCandidates = sources.flatMap((ids, group) => ids.map((id) => [id, group]));
        const visibleIds = db.select({ id: sql<string>`min(${messages.id})` })
          .from(sql`json_each(${JSON.stringify(sourceCandidates)}) AS room_positions`)
          .crossJoin(messages)
          .innerJoin(sessions, eq(messages.sessionId, sessions.id))
          .where(and(eq(messages.id, sql`json_extract(room_positions.value, '$[0]')`), ...conds))
          .groupBy(sourceGroup)
          .orderBy(sourceGroup)
          .limit(limit);
        return selectCandidates().where(inArray(messages.id, visibleIds));
      };
      const projected = await selectVisibleSources(groups.slice(0, fetchLimit), fetchLimit);
      if (projected.length < fetchLimit && groups.length > fetchLimit) {
        projected.push(...await selectVisibleSources(groups.slice(fetchLimit), fetchLimit - projected.length));
      }
      for (const candidate of projected) projectedCandidateIds.add(candidate.id);
      candidates.push(...projected);
      const position = (candidate: typeof candidates[number]) => roomOrder.positions.get(candidate.id)
        ?? { createdAt: candidate.createdAt, id: candidate.sortId };
      candidates.sort((a, b) => compareHistoryMessageOrder(position(a), position(b), params.order));
    }
  }

  const sliced = candidates.slice(0, params.limit);
  const budget = new HistoryPageBudget();
  const items: HistoryMessage[] = [];
  const recheckConds = historyMessageConds(params, scope, unindexedColumn);
  const regularPageCondition = pageCondition(unindexedColumn);
  let consumed = 0;
  let allowanceGrowth = 1;
  pageLoop: while (consumed < sliced.length && !budget.full) {
    const batchEnd = hydrationBatchEnd(sliced, consumed, budget.remaining, allowanceGrowth);
    const batch = sliced.slice(consumed, batchEnd);
    const batchIds = batch.map((candidate) => candidate.id);
    const projectedIds = batchIds.filter((id) => projectedCandidateIds.has(id));
    const recheckPage = projectedIds.length > 0
      ? or(regularPageCondition, inArray(unindexedColumn(messages.id), projectedIds))
      : regularPageCondition;
    const rows = await db
      .select({
        m: messages,
        sWorkingDir: sessions.workingDir,
        sAgentKind: sessions.agentKind,
        sTitle: sessions.title,
      })
      .from(messages)
      .innerJoin(sessions, eq(messages.sessionId, sessions.id))
      .where(and(inArray(messages.id, batchIds), ...recheckConds, recheckPage));
    const rowsById = new Map(rows.map((row) => [row.m.id, row]));
    for (const candidate of batch) {
      const row = rowsById.get(candidate.id);
      if (row) {
        const item = historyMessageFromRow(row, roomOrder?.positions.get(candidate.id));
        if (!budget.tryAdd(item)) break pageLoop;
        items.push(item);
      }
      consumed++;
    }
    allowanceGrowth *= HYDRATION_ALLOWANCE_GROWTH;
  }
  const hasMore = candidates.length > consumed;
  const last = sliced[consumed - 1];
  const lastPosition = last && roomOrder?.positions.get(last.id);
  const nextCursor: HistoryCursor | null = hasMore && last
    ? {
      createdAt: lastPosition?.createdAt ?? last.createdAt,
      id: lastPosition?.id ?? last.sortId,
      ...(useRowidOrder && typeof last.rowid === 'number' ? { rowid: last.rowid } : {}),
    }
    : null;
  return { items, nextCursor, hasMore };
}

function historyMessageFromRow(r: {
  m: typeof messages.$inferSelect;
  sWorkingDir: string | null;
  sAgentKind: string;
  sTitle: string;
}, position?: HistoryCursor): HistoryMessage {
  const camel = messageToCamel(r.m);
  return {
    id: camel.id,
    clientId: camel.clientId,
    sessionId: camel.sessionId,
    sessionWorkingDir: r.sWorkingDir,
    sessionAgentKind: r.sAgentKind,
    sessionTitle: r.sTitle,
    role: camel.role,
    content: camel.content,
    toolUseId: camel.toolUseId,
    agentMeta: camel.agentMeta,
    createdAt: position?.createdAt ?? r.m.createdAt,
    rewindAt: r.m.rewindAt,
    ...(position ? { historySortId: position.id } : {}),
  };
}
