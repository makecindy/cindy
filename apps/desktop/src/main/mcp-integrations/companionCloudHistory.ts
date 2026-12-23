import { createHash } from 'node:crypto';
import { companionHistoryRoles } from '@cindy/mcps/history-roles';
import { and, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import type {
  CompanionCloudHistoryFailure,
  ControlResult,
  GetMessagesArgs,
  HistoryCursor,
  HistoryOrder,
  HistoryPage,
  HistoryReadErrorCode,
  XdtHelperHistoryDeps,
} from '@cindy/mcps';
import type { CompanionTranscriptMessage } from '../../shared/companionCloud.js';
import { directRoomSourceId } from '../companion-cloud/directRoom.js';
import { COMPANION_HISTORY_CLIENT_PREFIX, mirrorUploadTextPieces, partialMirrorUploadTail, type CompanionMirrorRow } from '../companion-cloud/mirror.js';
import type { CompanionCloudRuntime } from '../companion-cloud/runtime.js';
import { resolveBotHistoryScope } from '../localDb/botHistoryScope.js';
import { cloudHistoryPosition, compareHistoryMessageOrder, HISTORY_CLOUD_ID_PREFIX, historyCloudSortId, type GetMessagesParams, type HistoryMessage } from '../localDb/chatHistoryReader.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { isDbClientNotReadyError } from '../localDb/client/current.js';
import { historyPageWithinBudget } from '../localDb/historyPageBudget.js';
import { botProfiles, botSessionLinks, messages, sessions } from '../localDb/schema.js';

export interface LocalCloudDedupRow {
  role: string;
  createdAt: number;
  clientId: string;
  removed?: boolean;
}

export interface LocalCloudMessageMatcher {
  has(message: { id: string; role: 'user' | 'assistant'; createdAt: number }): boolean;
}

export function buildLocalCloudMessageMatcher(rows: readonly LocalCloudDedupRow[]): LocalCloudMessageMatcher {
  const knownIds = new Set<string>();
  const presentKeys = new Set<string>();
  for (const row of rows) {
    if (row.clientId.startsWith(COMPANION_HISTORY_CLIENT_PREFIX)) {
      knownIds.add(row.clientId.slice(COMPANION_HISTORY_CLIENT_PREFIX.length));
      continue;
    }
    const directId = directRoomSourceId(row.clientId);
    if (directId) {
      knownIds.add(directId);
      if (!row.removed) continue;
    }
    if (row.removed) {
      presentKeys.add(`user:${row.createdAt}`);
      presentKeys.add(`assistant:${row.createdAt}`);
    } else {
      presentKeys.add(`${row.role}:${row.createdAt}`);
    }
  }
  return {
    has(message) {
      return knownIds.has(message.id) || presentKeys.has(`${message.role}:${message.createdAt}`);
    },
  };
}

function formatCloudMessageText(message: CompanionTranscriptMessage): string {
  const attachmentLines = (message.attachments ?? []).map((file) => `[附件: ${file.name}]`);
  return [message.text, ...attachmentLines].filter(Boolean).join('\n').trim();
}

export interface CloudHistorySessionMeta {
  id: string;
  workingDir: string | null;
  agentKind: string;
  title: string;
}

type HistoryWindow = Pick<GetMessagesArgs, 'fromMs' | 'toMs' | 'roles'>;

function historyWindowMatcher({ fromMs, toMs, roles }: HistoryWindow) {
  const roleSet = roles?.length ? new Set<string>(roles) : null;
  return ({ createdAt, role }: { createdAt: number; role: string }) =>
    (fromMs === null || createdAt >= fromMs)
    && (toMs === null || createdAt < toMs)
    && (!roleSet || roleSet.has(role));
}

export function mergeHistoryMessagesWithCloud(input: {
  localPage: HistoryPage<HistoryMessage>;
  cloudMessages: ReadonlyArray<{ message: CompanionTranscriptMessage; session: CloudHistorySessionMeta }>;
  filter: HistoryWindow & {
    cursor: HistoryCursor | null;
    limit: number;
    order: HistoryOrder;
  };
  cloudIncomplete: boolean;
  cloudFailed: CompanionCloudHistoryFailure[];
}): {
  page: HistoryPage<HistoryMessage>;
  cloudIncomplete?: boolean;
  cloudFailed?: CompanionCloudHistoryFailure[];
} {
  const { localPage, cloudMessages, filter, cloudIncomplete, cloudFailed } = input;
  const matchesWindow = historyWindowMatcher(filter);
  const cloudAfterCursor: HistoryMessage[] = [];
  for (const { message: msg, session: cloudSession } of cloudMessages) {
    if (!matchesWindow(msg)) continue;
    const text = formatCloudMessageText(msg);
    if (!text) continue;
    const position = cloudHistoryPosition(msg);
    if (filter.cursor && compareHistoryMessageOrder(position, filter.cursor, filter.order) <= 0) {
      continue;
    }
    cloudAfterCursor.push({
      id: HISTORY_CLOUD_ID_PREFIX + msg.id,
      historySortId: position.id,
      sessionId: cloudSession.id,
      sessionWorkingDir: cloudSession.workingDir,
      sessionAgentKind: cloudSession.agentKind,
      sessionTitle: cloudSession.title,
      role: msg.role,
      content: msg.role === 'user' ? { text } : text,
      toolUseId: null,
      agentMeta: { cloudHistory: true, cloudMessageId: msg.id },
      createdAt: msg.createdAt,
      rewindAt: null,
    });
  }
  const localTail = localPage.items.at(-1);
  const positionOf = (message: HistoryMessage) => ({ createdAt: message.createdAt, id: historyCloudSortId(message) });
  const eligibleCloud = localPage.hasMore && localTail
    ? cloudAfterCursor.filter((item) => compareHistoryMessageOrder(positionOf(item), positionOf(localTail), filter.order) < 0)
    : cloudAfterCursor;

  const combined = [...localPage.items, ...eligibleCloud]
    .map((message) => ({ message, ...positionOf(message) }))
    .sort((a, b) => compareHistoryMessageOrder(a, b, filter.order));
  const sliced = combined.slice(0, filter.limit).map(({ message }) => message);
  const items = historyPageWithinBudget(sliced);
  const hasMore = localPage.hasMore
    || combined.length > items.length
    || cloudAfterCursor.length > eligibleCloud.length;
  const last = items.at(-1);
  const nextCursor: HistoryCursor | null = hasMore && last
    ? positionOf(last)
    : null;
  return {
    page: { items, nextCursor, hasMore },
    ...(cloudIncomplete ? { cloudIncomplete: true } : {}),
    ...(cloudFailed.length > 0 ? { cloudFailed } : {}),
  };
}

const DIRECT_CLIENT_PREFIX_START = 'chat-direct:';
const DIRECT_CLIENT_PREFIX_END = 'chat-direct;';
const SQL_IN_CHUNK_SIZE = 400;

function roomSourceId(clientId: string) {
  return clientId.startsWith(COMPANION_HISTORY_CLIENT_PREFIX)
    ? clientId.slice(COMPANION_HISTORY_CLIENT_PREFIX.length)
    : directRoomSourceId(clientId);
}

interface LocalRoomCloudMessage {
  id: string;
  createdAt: number;
  role: string;
  text: string;
  attachments?: CompanionTranscriptMessage['attachments'];
}

type LocalRoomMatchRow = {
  id: string;
  sessionId: string;
  role: string;
  createdAt: number;
  clientId: string;
  rewindAt: number | null;
  content?: string;
  agentMeta?: string | null;
};

function mirrorMatchKey(role: string, createdAt: number, text: string) {
  return `${role}\u0000${createdAt}\u0000${text}`;
}

async function readLocalRoomMatches(
  db: DbClient,
  room: SelectedRoom,
  cloudMessages: ReadonlyArray<LocalRoomCloudMessage>,
  matchesWindow: ReturnType<typeof historyWindowMatcher>,
  localCandidateIds?: readonly string[],
) {
  const localRows: Array<LocalCloudDedupRow & { id: string }> = [];
  const sources = new Map<string, { session: CloudHistorySessionMeta | null }>();
  const fallback = room.fallbackSession && { session: room.fallbackSession };
  const resolveSource = (id: string) => {
    const source = sources.get(id);
    if (!source) return fallback;
    return source.session && !room.sessions.has(source.session.id) ? { session: null } : source;
  };
  const mirrorSessions = room.fallbackSession ? null : new Map<string, CloudHistorySessionMeta | null>();
  const sessionList = [...room.directSessions.keys()];
  if (sessionList.length === 0 || cloudMessages.length === 0) return { localRows, resolveSource };
  const mediaTimes = new Set(cloudMessages.filter(m => m.role === 'user' && m.attachments?.length).map(m => m.createdAt));
  const mediaRows = new Map<number, Array<{ row: CompanionMirrorRow; session: CloudHistorySessionMeta }>>();
  const timestamps = [...new Set(cloudMessages.map((m) => m.createdAt))];
  const cloudClientIds = [...new Set(cloudMessages.map((m) => `${COMPANION_HISTORY_CLIENT_PREFIX}${m.id}`))];
  const seen = new Set<string>();
  const candidates = localCandidateIds && new Set(localCandidateIds);
  const pushRows = (rows: ReadonlyArray<LocalRoomMatchRow>) => {
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const sourceId = roomSourceId(row.clientId);
      const session = room.directSessions.get(row.sessionId);
      if (sourceId && session) {
        const previous = sources.get(sourceId);
        if (!previous) sources.set(sourceId, { session });
        else if (previous.session !== session) previous.session = null;
      }
      if (mirrorSessions && session && row.content !== undefined) {
        const mirrorRow = {
          id: row.id,
          clientId: row.clientId,
          role: row.role,
          content: row.content,
          agentMeta: row.agentMeta ?? null,
          createdAt: row.createdAt,
        };
        if (row.role === 'user' && mediaTimes.has(row.createdAt)) {
          const group = mediaRows.get(row.createdAt) ?? [];
          group.push({ row: mirrorRow, session });
          mediaRows.set(row.createdAt, group);
        }
        for (const text of mirrorUploadTextPieces(mirrorRow)) {
          const key = mirrorMatchKey(row.role, row.createdAt, text);
          if (!mirrorSessions.has(key)) mirrorSessions.set(key, session);
          else if (mirrorSessions.get(key) !== session) mirrorSessions.set(key, null);
        }
      }
      if (!room.sessions.has(row.sessionId)) continue;
      const removed = row.rewindAt !== null || row.role === 'message_tombstone';
      if (!removed && (!matchesWindow(row) || (candidates && !candidates.has(row.id)))) continue;
      localRows.push({
        id: row.id,
        sessionId: row.sessionId,
        role: row.role,
        createdAt: row.createdAt,
        clientId: row.clientId,
        ...(removed ? { removed: true } : {}),
      });
    }
  };
  const selectFields = {
    id: messages.id,
    sessionId: messages.sessionId,
    role: messages.role,
    createdAt: messages.createdAt,
    clientId: messages.clientId,
    rewindAt: messages.rewindAt,
  };
  for (let i = 0; i < timestamps.length; i += SQL_IN_CHUNK_SIZE) {
    const chunk = timestamps.slice(i, i + SQL_IN_CHUNK_SIZE);
    const where = and(
      inArray(messages.sessionId, sessionList),
      inArray(messages.role, ['user', 'assistant', 'message_tombstone']),
      inArray(messages.createdAt, chunk),
    );
    const rows = mirrorSessions
      ? await db.drizzle.select({ ...selectFields, content: messages.content, agentMeta: messages.agentMeta }).from(messages).where(where)
      : await db.drizzle.select(selectFields).from(messages).where(where);
    pushRows(rows);
  }
  for (let i = 0; i < cloudClientIds.length; i += SQL_IN_CHUNK_SIZE) {
    const chunk = cloudClientIds.slice(i, i + SQL_IN_CHUNK_SIZE);
    const rows = await db.drizzle
      .select(selectFields)
      .from(messages)
      .where(and(
        inArray(messages.sessionId, sessionList),
        inArray(messages.clientId, chunk),
      ));
    pushRows(rows);
  }
  const directRows = await db.drizzle
    .select(selectFields)
    .from(messages)
    .where(and(
      inArray(messages.sessionId, sessionList),
      gte(messages.clientId, DIRECT_CLIENT_PREFIX_START),
      lt(messages.clientId, DIRECT_CLIENT_PREFIX_END),
    ));
  pushRows(directRows);
  if (mirrorSessions) {
    for (const message of cloudMessages) {
      if (sources.has(message.id)) continue;
      const key = mirrorMatchKey(message.role, message.createdAt, message.text.trim());
      let session = mirrorSessions.get(key);
      if (message.role === 'user' && message.attachments?.length) {
        for (const candidate of mediaRows.get(message.createdAt) ?? []) {
          if (partialMirrorUploadTail(candidate.row, message.attachments) !== message.text.trim()) continue;
          session = session === undefined || session === candidate.session ? candidate.session : null;
        }
      }
      if (session !== undefined) sources.set(message.id, { session });
    }
  }
  return { localRows, resolveSource };
}

interface CompanionCallerContext {
  botId: string;
  callerRole: string | null;
  directSessions: CloudHistorySessionMeta[];
  hasMultipleDirectSessions: boolean;
  canonicalSession: CloudHistorySessionMeta | null;
  hasActiveCanonicalSession: boolean;
}

async function resolveCompanionCallerContext(
  db: DbClient,
  callerSessionId: string,
  callerMemoryScopeKey: string | undefined,
): Promise<{ kind: 'unscoped' } | { kind: 'denied' } | { kind: 'bot'; context: CompanionCallerContext }> {
  const scope = await resolveBotHistoryScope(callerSessionId, callerMemoryScopeKey, db);
  if (scope.kind === 'unscoped') return { kind: 'unscoped' };
  if (scope.kind === 'denied') return { kind: 'denied' };
  const [profile] = await db.drizzle
    .select({ status: botProfiles.status, displayName: botProfiles.displayName })
    .from(botProfiles)
    .where(eq(botProfiles.id, scope.botId))
    .limit(1);
  if (!profile || profile.status !== 'active') return { kind: 'denied' };

  const [callerLink] = await db.drizzle
    .select({ role: botSessionLinks.role })
    .from(botSessionLinks)
    .where(eq(botSessionLinks.sessionId, callerSessionId))
    .limit(1);

  const directRows = await db.drizzle
    .select({
      role: botSessionLinks.role,
      archivedAt: botSessionLinks.archivedAt,
      session: { id: sessions.id, workingDir: sessions.workingDir, agentKind: sessions.agentKind, title: sessions.title },
    })
    .from(botSessionLinks)
    .leftJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(
      eq(botSessionLinks.botId, scope.botId),
      inArray(botSessionLinks.role, ['canonical', 'history']),
      sql`(${botSessionLinks.routeKey} IS NULL OR ${botSessionLinks.routeKey} NOT LIKE 'delegation:%')`,
      sql`NOT EXISTS (SELECT 1 FROM bot_delegations d WHERE d.child_session_id = ${botSessionLinks.sessionId} AND d.target_bot_id = ${scope.botId})`,
    ))
    .orderBy(
      sql`CASE WHEN ${botSessionLinks.role} = 'canonical' AND ${botSessionLinks.archivedAt} IS NULL THEN 0 WHEN ${botSessionLinks.role} = 'canonical' THEN 1 ELSE 2 END`,
      desc(botSessionLinks.createdAt),
    );

  const directSessions = directRows.flatMap(row => row.session ?? []);
  const primary = directRows.find(row => row.session !== null);
  let canonicalSession: CloudHistorySessionMeta | null = primary?.session ?? null;
  if (!canonicalSession) {
    const [callerSession] = await db.drizzle
      .select({ id: sessions.id, workingDir: sessions.workingDir, agentKind: sessions.agentKind, title: sessions.title })
      .from(sessions)
      .where(eq(sessions.id, callerSessionId))
      .limit(1);
    canonicalSession = callerSession
      ? {
        id: callerSession.id,
        workingDir: callerSession.workingDir,
        agentKind: callerSession.agentKind,
        title: callerSession.title,
      }
      : {
        id: callerSessionId,
        workingDir: null,
        agentKind: 'pi',
        title: profile.displayName,
      };
  }
  return {
    kind: 'bot',
    context: {
      botId: scope.botId,
      callerRole: callerLink?.role ?? null,
      directSessions,
      hasMultipleDirectSessions: directRows.length > 1,
      canonicalSession,
      hasActiveCanonicalSession: primary?.role === 'canonical' && primary.archivedAt === null,
    },
  };
}

interface SelectedRoom {
  directSessions: ReadonlyMap<string, CloudHistorySessionMeta>;
  sessions: ReadonlyMap<string, CloudHistorySessionMeta>;
  sessionIds: string[];
  fallbackSession: CloudHistorySessionMeta | null;
}

function selectOwnRoom(
  { canonicalSession, directSessions, hasActiveCanonicalSession, hasMultipleDirectSessions }: CompanionCallerContext,
  requestedSessionIds: readonly string[] | null | undefined,
  allowedSessionIds: readonly string[] | null | undefined,
): SelectedRoom | null {
  if (!canonicalSession) return null;
  const isSelected = (id: string) => (requestedSessionIds?.includes(id) ?? true)
    && (allowedSessionIds?.includes(id) ?? true);
  if (!isSelected(canonicalSession.id)
    || (requestedSessionIds != null && !hasActiveCanonicalSession)) return null;
  const selected = new Map(directSessions.filter(session => isSelected(session.id)).map(session => [session.id, session]));
  const requiresSource = hasMultipleDirectSessions && (requestedSessionIds != null || selected.size < directSessions.length);
  return {
    directSessions: new Map(directSessions.map(session => [session.id, session])),
    sessions: selected,
    sessionIds: [...selected.keys()],
    fallbackSession: requiresSource ? null : canonicalSession,
  };
}

export type CompanionHistoryRuntime = Pick<CompanionCloudRuntime, 'searchOtherRooms' | 'searchOwnRoom' | 'readOwnRoomHistory'>;

export interface CompanionCloudHistoryDeps {
  getDb(): DbClient | null;
  isScopeCurrent(db: DbClient): boolean;
  getRuntime(botId?: string): CompanionHistoryRuntime | 'unavailable' | null;
  isCallerBlocked(callerSessionId: string): boolean;
  authorizeGroupOwner?: (callerSessionId: string, botId: string) => Promise<{ assertCurrent: () => void } | null>;
  readLocalMessages(args: GetMessagesParams, db: DbClient): Promise<HistoryPage<HistoryMessage>>;
}

type GetMessagesResult = ControlResult<{
  page: HistoryPage<HistoryMessage>;
  cloudIncomplete?: boolean;
  cloudFailed?: CompanionCloudHistoryFailure[];
}, HistoryReadErrorCode>;

const accountChanged = { ok: false, errorCode: 'HOST_NOT_READY', message: 'Account changed' } as const;
const restartHistory = { ok: false, errorCode: 'INVALID_ARGS', message: '当前查询无法沿用伙伴历史游标，请从首页重新读取。' } as const;
const ROOM_CURSOR_PREFIX = 'room-order:';
const INCOMPLETE_BASE_CURSOR_PREFIX = 'cloud-incomplete:';
const incompleteSearch = { hits: [], failed: [], incomplete: true };

function tagHistoryCursor(page: HistoryPage<HistoryMessage>, prefix: string): HistoryPage<HistoryMessage> {
  return page.nextCursor
    ? { ...page, nextCursor: { ...page.nextCursor, id: prefix + page.nextCursor.id } }
    : page;
}

export function createCompanionCloudHistoryCallbacks(deps: CompanionCloudHistoryDeps): {
  searchCompanionRooms: NonNullable<XdtHelperHistoryDeps['searchCompanionRooms']>;
  wrapGetMessages(
    baseGetMessages: (args: GetMessagesArgs) => Promise<GetMessagesResult>,
  ): (args: GetMessagesArgs) => Promise<GetMessagesResult>;
} {
  async function authorizeGroupIfNeeded(
    callerSessionId: string,
    botContext: CompanionCallerContext,
  ): Promise<{ ok: true; assertCurrent: () => void } | { ok: false }> {
    if (botContext.callerRole !== 'group') return { ok: true, assertCurrent: () => undefined };
    if (!deps.authorizeGroupOwner) return { ok: false };
    try {
      const grant = await deps.authorizeGroupOwner(callerSessionId, botContext.botId);
      if (!grant) return { ok: false };
      grant.assertCurrent();
      return { ok: true, assertCurrent: grant.assertCurrent };
    } catch {
      return { ok: false };
    }
  }

  return {
    async searchCompanionRooms({
      callerSessionId,
      callerMemoryScopeKey,
      query,
      localCandidateIds,
      teammateId,
      requestedSessionIds,
      scopedSessionIds,
      scopeUnrestricted,
      roles,
      fromMs,
      toMs,
    }) {
      if (requestedSessionIds?.length === 0 || scopedSessionIds?.length === 0 || deps.isCallerBlocked(callerSessionId)) return null;
      const db = deps.getDb();
      if (!db || !deps.isScopeCurrent(db)) return null;

      const caller = await resolveCompanionCallerContext(db, callerSessionId, callerMemoryScopeKey);
      if (!deps.isScopeCurrent(db)) return null;
      if (caller.kind === 'denied') return null;

      const unrestricted = scopeUnrestricted !== false;
      if (!unrestricted && caller.kind !== 'bot') return null;

      let groupAssertCurrent: (() => void) | undefined;
      let ownRoom: ReturnType<typeof selectOwnRoom> = null;
      if (caller.kind === 'bot') {
        const groupAuth = await authorizeGroupIfNeeded(callerSessionId, caller.context);
        if (!groupAuth.ok || !deps.isScopeCurrent(db)) return null;
        groupAssertCurrent = groupAuth.assertCurrent;
        if (!teammateId || teammateId === caller.context.botId) {
          ownRoom = selectOwnRoom(caller.context, requestedSessionIds, scopedSessionIds);
        }
      }

      const shouldQueryOthers = unrestricted
        && requestedSessionIds == null
        && (!teammateId || caller.kind !== 'bot' || teammateId !== caller.context.botId);

      if (!ownRoom && !shouldQueryOthers) return null;

      const ownBotId = ownRoom && caller.kind === 'bot' ? caller.context.botId : undefined;
      const runtimeScope = shouldQueryOthers ? undefined : ownBotId;
      if (deps.isCallerBlocked(callerSessionId)) return null;
      const runtime = deps.getRuntime(runtimeScope);
      if (runtime === 'unavailable') return incompleteSearch;
      if (!runtime) return null;

      const filter = { roles, fromMs, toMs };
      const [ownResult, otherResult] = await Promise.all([
        ownBotId && deps.getRuntime(ownBotId) === runtime
          ? runtime.searchOwnRoom(ownBotId, query, filter).catch(() => incompleteSearch)
          : Promise.resolve(null),
        shouldQueryOthers
          ? runtime.searchOtherRooms(query, {
            filter,
            ...(teammateId ? { teammateId } : {}),
            ...(caller.kind === 'bot' ? { excludeBotId: caller.context.botId } : {}),
          }).catch(() => incompleteSearch)
          : Promise.resolve(null),
      ]);

      if (!deps.isScopeCurrent(db)) return null;

      let ownIncomplete = false;
      let ownHits: Array<{
        teammateId: string;
        teammateName: string;
        sessionId?: string;
        messageId: string;
        role: 'user' | 'assistant';
        text: string;
        createdAt: number;
        attachments?: CompanionTranscriptMessage['attachments'];
      }> = [];
      if (ownRoom && ownResult && ownResult.hits.length > 0) {
        const { localRows, resolveSource } = await readLocalRoomMatches(
          db,
          ownRoom,
          ownResult.hits.map((hit) => ({
            id: hit.messageId, createdAt: hit.createdAt, role: hit.role, text: hit.text,
            ...(hit.attachments ? { attachments: hit.attachments } : {}),
          })),
          historyWindowMatcher(filter),
          localCandidateIds,
        );
        if (!deps.isScopeCurrent(db)) return null;
        const matcher = buildLocalCloudMessageMatcher(localRows);
        ownHits = ownResult.hits.flatMap(hit => {
          const resolved = resolveSource(hit.messageId);
          const session = resolved?.session;
          if (!session) {
            if (!resolved) ownIncomplete = true;
            return [];
          }
          if (matcher.has({ id: hit.messageId, role: hit.role, createdAt: hit.createdAt })) return [];
          return [{ ...hit, sessionId: session.id }];
        });
      }

      let otherHits: typeof ownHits = otherResult?.hits ?? [];
      if (otherHits.length > 0) {
        const localLinks = await db.drizzle
          .select({ botId: botSessionLinks.botId, session: { id: sessions.id, workingDir: sessions.workingDir, agentKind: sessions.agentKind, title: sessions.title } })
          .from(botSessionLinks)
          .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
          .where(and(
            inArray(botSessionLinks.botId, [...new Set(otherHits.map((hit) => hit.teammateId))]),
            inArray(botSessionLinks.role, ['canonical', 'history']),
            sql`(${botSessionLinks.routeKey} IS NULL OR ${botSessionLinks.routeKey} NOT LIKE 'delegation:%')`,
            sql`NOT EXISTS (SELECT 1 FROM bot_delegations d WHERE d.child_session_id = ${botSessionLinks.sessionId} AND d.target_bot_id = ${botSessionLinks.botId})`,
          ))
          .orderBy(sql`CASE WHEN ${botSessionLinks.role} = 'canonical' AND ${botSessionLinks.archivedAt} IS NULL THEN 0 WHEN ${botSessionLinks.role} = 'canonical' THEN 1 ELSE 2 END`, desc(botSessionLinks.createdAt));
        if (!deps.isScopeCurrent(db)) return null;
        if (localLinks.length > 0) {
          const linksByBot = new Map<string, CloudHistorySessionMeta[]>();
          for (const row of localLinks) (linksByBot.get(row.botId) ?? linksByBot.set(row.botId, []).get(row.botId)!).push(row.session);
          const filtered: typeof ownHits = [];
          const hitsByBot = new Map<string, typeof ownHits>();
          for (const hit of otherHits) {
            if (!linksByBot.has(hit.teammateId)) { filtered.push(hit); continue; }
            (hitsByBot.get(hit.teammateId) ?? hitsByBot.set(hit.teammateId, []).get(hit.teammateId)!).push(hit);
          }
          for (const [botId, botHits] of hitsByBot) {
            const botSessions = linksByBot.get(botId) ?? [];
            const sessionsById = new Map(botSessions.map((session) => [session.id, session]));
            const room: SelectedRoom = {
              directSessions: sessionsById,
              sessions: sessionsById,
              sessionIds: [...sessionsById.keys()],
              fallbackSession: botSessions[0] ?? null,
            };
            const { localRows, resolveSource } = await readLocalRoomMatches(db, room, botHits.map((hit) => ({
              id: hit.messageId, createdAt: hit.createdAt, role: hit.role, text: hit.text,
              ...(hit.attachments ? { attachments: hit.attachments } : {}),
            })), historyWindowMatcher(filter), localCandidateIds);
            if (!deps.isScopeCurrent(db)) return null;
            const matcher = buildLocalCloudMessageMatcher(localRows);
            for (const hit of botHits) {
              if (matcher.has({ id: hit.messageId, role: hit.role, createdAt: hit.createdAt })) continue;
              const session = resolveSource(hit.messageId)?.session;
              filtered.push(session ? { ...hit, sessionId: session.id } : hit);
            }
          }
          otherHits = filtered;
        }
      }

      try {
        groupAssertCurrent?.();
      } catch {
        return null;
      }
      if (deps.isCallerBlocked(callerSessionId)) return null;
      const currentRuntime = deps.getRuntime(runtimeScope);
      if (currentRuntime !== runtime) return currentRuntime ? incompleteSearch : null;

      const useOwnRoom = ownBotId !== undefined && deps.getRuntime(ownBotId) === runtime;
      if ((!useOwnRoom || !ownResult) && !otherResult) return null;
      const hits = [...(useOwnRoom ? ownHits : []), ...otherHits]
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((hit) => {
          const publicHit = { ...hit };
          delete publicHit.attachments;
          return publicHit;
        });
      const failed = [...(useOwnRoom ? ownResult?.failed ?? [] : []), ...(otherResult?.failed ?? [])];
      const incomplete = Boolean((useOwnRoom && (ownResult?.incomplete || ownIncomplete)) || otherResult?.incomplete);
      return { hits, failed, incomplete };
    },

    wrapGetMessages(baseGetMessages) {
      return async (args) => {
        const { callerSessionId } = args;
        const originalCursor = args.cursor;
        const cursorId = originalCursor?.id ?? '';
        const roomCursor = cursorId.startsWith(ROOM_CURSOR_PREFIX);
        const incompleteBaseCursor = cursorId.startsWith(INCOMPLETE_BASE_CURSOR_PREFIX);
        if (cursorId.startsWith('local-order:')) return restartHistory;
        if (!callerSessionId || args.sessionIds?.some((id) => id.includes('::'))) {
          return roomCursor || incompleteBaseCursor ? restartHistory : baseGetMessages(args);
        }
        const roomSnapshot = roomCursor
          ? /^(\d{1,21}):([a-f0-9]{64}):([\s\S]+)$/.exec(cursorId.slice(ROOM_CURSOR_PREFIX.length))
          : null;
        if (roomCursor && !roomSnapshot) return restartHistory;
        const cursor = !originalCursor ? null : {
          ...originalCursor,
          id: roomSnapshot?.[3] ?? (incompleteBaseCursor ? cursorId.slice(INCOMPLETE_BASE_CURSOR_PREFIX.length) : cursorId),
        };
        const db = deps.getDb();
        if (!db || !deps.isScopeCurrent(db)) return accountChanged;
        const readBase = async (incomplete = false, failure?: CompanionCloudHistoryFailure): Promise<GetMessagesResult> => {
          if (!deps.isScopeCurrent(db)) return accountChanged;
          if (roomCursor && !incomplete) return restartHistory;
          const result = roomCursor
            ? { ok: true as const, page: { items: [], hasMore: true, nextCursor: originalCursor } }
            : await baseGetMessages({ ...args, cursor });
          if (!deps.isScopeCurrent(db)) return accountChanged;
          if (!result.ok || (!incomplete && !incompleteBaseCursor)) return result;
          return {
            ok: true,
            page: roomCursor ? result.page : tagHistoryCursor(result.page, INCOMPLETE_BASE_CURSOR_PREFIX),
            cloudIncomplete: true,
            ...(failure ? { cloudFailed: [failure] } : {}),
          };
        };
        if (originalCursor && !roomCursor) return readBase();

        const deniedScope = args.sessionIds?.length === 0 || (args.scopeUnrestricted === false && !args.sessionIds);
        if (
          args.workdir !== null
          || args.agentKind !== null
          || companionHistoryRoles(args.roles).length === 0
          || deniedScope
          || deps.isCallerBlocked(callerSessionId)
        ) {
          return readBase();
        }

        let caller: Awaited<ReturnType<typeof resolveCompanionCallerContext>>;
        try {
          caller = await resolveCompanionCallerContext(db, callerSessionId, args.callerMemoryScopeKey);
        } catch {
          return readBase();
        }
        if (!deps.isScopeCurrent(db)) return accountChanged;
        if (caller.kind !== 'bot') return readBase();

        const groupAuth = await authorizeGroupIfNeeded(callerSessionId, caller.context);
        if (!deps.isScopeCurrent(db)) return accountChanged;
        if (!groupAuth.ok) return readBase();

        const ownRoom = selectOwnRoom(caller.context, args.requestedSessionIds, args.sessionIds);
        if (!ownRoom) return readBase();

        try {
          const botId = caller.context.botId;
          const currentRoom = () => {
            try {
              groupAuth.assertCurrent();
            } catch {
              return null;
            }
            return deps.isCallerBlocked(callerSessionId) ? null : deps.getRuntime(botId);
          };
          const runtime = currentRoom();
          if (runtime === 'unavailable') return await readBase(true);
          if (!runtime) return await readBase();

          const cloudResult = await runtime.readOwnRoomHistory(botId, roomSnapshot?.[1]).catch(() => 'unavailable' as const);
          if (!deps.isScopeCurrent(db)) return accountChanged;
          const afterCloud = currentRoom();
          if (afterCloud !== runtime) return await readBase(afterCloud !== null);
          if (cloudResult === 'unavailable') return await readBase(true);
          if (!cloudResult) return await readBase();
          if (cloudResult.failed) return await readBase(true, cloudResult.failed);

          const matchesWindow = historyWindowMatcher(args);
          const windowMessages = cloudResult.messages.filter(matchesWindow);
          const { localRows, resolveSource } = await readLocalRoomMatches(db, ownRoom, windowMessages, matchesWindow);
          if (!deps.isScopeCurrent(db)) return accountChanged;
          let unattributedCloud = false;
          const scopedMessages = windowMessages.flatMap(message => {
            const source = resolveSource(message.id);
            if (!source) {
              unattributedCloud = true;
              return [];
            }
            return [{ message, session: source.session }];
          });
          const snapshotDigest = createHash('sha256')
            .update(JSON.stringify(scopedMessages.map(({ message: { id, seq, createdAt, role }, session }) =>
              [id, seq, createdAt, role, session?.id])))
            .digest('hex');
          if (roomSnapshot && roomSnapshot[2] !== snapshotDigest) return restartHistory;

          const sourcePositions = new Map(scopedMessages.map(({ message }) => [message.id, cloudHistoryPosition(message)]));
          const localLinkBySource = new Map<string, { id: string; position: HistoryCursor }>();
          for (const row of localRows) {
            if (!matchesWindow(row) || (row.removed && !args.includeRewound)) continue;
            const sourceId = roomSourceId(row.clientId);
            if (!sourceId) continue;
            const position = sourcePositions.get(sourceId);
            if (!position) continue;
            const existing = localLinkBySource.get(sourceId);
            if (!existing || row.id < existing.id) localLinkBySource.set(sourceId, { id: row.id, position });
          }
          const localPage = await deps.readLocalMessages({
            ...args,
            cursor,
            tieBreaker: 'cloud-id',
            roomOrder: {
              sessionIds: ownRoom.sessionIds,
              sourceIds: [...sourcePositions.keys()],
              positions: new Map([...localLinkBySource.values()].map(({ id, position }) => [id, position])),
            },
          }, db);
          if (!deps.isScopeCurrent(db)) return accountChanged;
          const afterLocal = currentRoom();
          if (afterLocal !== runtime) return await readBase(afterLocal !== null);

          const snapshotRowIds = new Set(localRows.map((row) => row.id));
          for (const item of localPage.items) {
            if (item.clientId === undefined || !ownRoom.sessions.has(item.sessionId) || snapshotRowIds.has(item.id)) continue;
            localRows.push({
              id: item.id,
              sessionId: item.sessionId,
              role: item.role,
              createdAt: item.createdAt,
              clientId: item.clientId,
              removed: item.rewindAt !== null || item.role === 'message_tombstone',
            });
          }
          const matcher = buildLocalCloudMessageMatcher(localRows);
          const merged = mergeHistoryMessagesWithCloud({
            localPage,
            cloudMessages: scopedMessages.flatMap(({ message, session }) =>
              session && !matcher.has(message) ? [{ message, session }] : []),
            filter: { ...args, cursor },
            cloudIncomplete: cloudResult.incomplete || unattributedCloud,
            cloudFailed: [],
          });
          const prefix = `${ROOM_CURSOR_PREFIX}${cloudResult.snapshotBefore}:${snapshotDigest}:`;
          return { ok: true, ...merged, page: tagHistoryCursor(merged.page, prefix) };
        } catch (err) {
          if (!deps.isScopeCurrent(db)) return accountChanged;
          const message = err instanceof Error ? err.message : String(err);
          const errorCode = isDbClientNotReadyError(err) || /localDb not ready/i.test(message)
            ? 'HOST_NOT_READY'
            : 'INTERNAL';
          return { ok: false, errorCode, message };
        }

      };
    },
  };
}
