import { and, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import type {
  CompanionCloudHistoryFailure,
  ControlResult,
  GetMessagesArgs,
  HistoryCursor,
  HistoryMessage,
  HistoryOrder,
  HistoryPage,
  HistoryReadErrorCode,
  HistoryRole,
  XdtHelperHistoryDeps,
} from '@cindy/mcps';
import type { CompanionTranscriptMessage } from '../../shared/companionCloud.js';
import { directRoomSourceId } from '../companion-cloud/directRoom.js';
import { COMPANION_HISTORY_CLIENT_PREFIX } from '../companion-cloud/mirror.js';
import type { CompanionCloudRuntime } from '../companion-cloud/runtime.js';
import { resolveBotHistoryScope } from '../localDb/botHistoryScope.js';
import { HISTORY_CLOUD_ID_PREFIX, historyCloudSortId, type GetMessagesParams } from '../localDb/chatHistoryReader.js';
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
    if (directId) knownIds.add(directId);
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

export function compareHistoryMessageOrder(
  a: { createdAt: number; id: string },
  b: { createdAt: number; id: string },
  order: HistoryOrder,
): number {
  const diff = a.createdAt !== b.createdAt
    ? a.createdAt - b.createdAt
    : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  return order === 'desc' ? -diff : diff;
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

export function mergeHistoryMessagesWithCloud(input: {
  localPage: HistoryPage<HistoryMessage>;
  cloudMessages: readonly CompanionTranscriptMessage[];
  cloudSession: CloudHistorySessionMeta;
  filter: {
    fromMs: number | null;
    toMs: number | null;
    roles: HistoryRole[] | null;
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
  const { localPage, cloudMessages, cloudSession, filter, cloudIncomplete, cloudFailed } = input;
  const roleSet = filter.roles && filter.roles.length > 0 ? new Set<string>(filter.roles) : null;
  const cloudAfterCursor: HistoryMessage[] = [];
  for (const msg of cloudMessages) {
    if (roleSet && !roleSet.has(msg.role)) continue;
    if (filter.fromMs !== null && msg.createdAt < filter.fromMs) continue;
    if (filter.toMs !== null && msg.createdAt >= filter.toMs) continue;
    const text = formatCloudMessageText(msg);
    if (!text) continue;
    const id = HISTORY_CLOUD_ID_PREFIX + msg.id;
    if (filter.cursor && compareHistoryMessageOrder({ createdAt: msg.createdAt, id }, filter.cursor, filter.order) <= 0) {
      continue;
    }
    cloudAfterCursor.push({
      id,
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
  cloudAfterCursor.sort((a, b) => compareHistoryMessageOrder(a, b, filter.order));

  const localTail = localPage.items.at(-1);
  const eligibleCloud = localPage.hasMore && localTail
    ? cloudAfterCursor.filter((item) => compareHistoryMessageOrder(item, {
      createdAt: localTail.createdAt,
      id: historyCloudSortId(localTail),
    }, filter.order) < 0)
    : cloudAfterCursor;

  const combined = [...localPage.items, ...eligibleCloud]
    .map((message) => ({ message, createdAt: message.createdAt, id: historyCloudSortId(message) }))
    .sort((a, b) => compareHistoryMessageOrder(a, b, filter.order));
  const sliced = combined.slice(0, filter.limit).map(({ message }) => message);
  const items = historyPageWithinBudget(sliced);
  const hasMore = localPage.hasMore
    || combined.length > items.length
    || cloudAfterCursor.length > eligibleCloud.length;
  const last = items.at(-1);
  const nextCursor: HistoryCursor | null = hasMore && last
    ? { createdAt: last.createdAt, id: historyCloudSortId(last) }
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

async function readLocalDedupRows(
  db: DbClient,
  sessionIds: readonly string[],
  cloudMessages: ReadonlyArray<{ id: string; createdAt: number }>,
  localCandidateIds?: readonly string[],
): Promise<LocalCloudDedupRow[]> {
  if (sessionIds.length === 0 || cloudMessages.length === 0) return [];
  const timestamps = [...new Set(cloudMessages.map((m) => m.createdAt))];
  const cloudClientIds = [...new Set(cloudMessages.map((m) => `${COMPANION_HISTORY_CLIENT_PREFIX}${m.id}`))];
  const collected: LocalCloudDedupRow[] = [];
  const seen = new Set<string>();
  const candidates = localCandidateIds && new Set(localCandidateIds);
  const pushRows = (rows: Array<{ id: string; role: string; createdAt: number; clientId: string; rewindAt: number | null }>) => {
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      const removed = row.rewindAt !== null || row.role === 'message_tombstone';
      if (candidates && !removed && !candidates.has(row.id)) continue;
      seen.add(row.id);
      collected.push({
        role: row.role,
        createdAt: row.createdAt,
        clientId: row.clientId,
        ...(removed ? { removed: true } : {}),
      });
    }
  };
  const selectFields = {
    id: messages.id,
    role: messages.role,
    createdAt: messages.createdAt,
    clientId: messages.clientId,
    rewindAt: messages.rewindAt,
  };
  const sessionList = [...sessionIds];
  for (let i = 0; i < timestamps.length; i += SQL_IN_CHUNK_SIZE) {
    const chunk = timestamps.slice(i, i + SQL_IN_CHUNK_SIZE);
    const rows = await db.drizzle
      .select(selectFields)
      .from(messages)
      .where(and(
        inArray(messages.sessionId, sessionList),
        inArray(messages.role, ['user', 'assistant', 'message_tombstone']),
        inArray(messages.createdAt, chunk),
      ));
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
  return collected;
}

interface CompanionCallerContext {
  botId: string;
  callerRole: string | null;
  directSessionIds: string[];
  canonicalSession: CloudHistorySessionMeta | null;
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
      sessionId: botSessionLinks.sessionId,
      role: botSessionLinks.role,
      archivedAt: botSessionLinks.archivedAt,
      workingDir: sessions.workingDir,
      agentKind: sessions.agentKind,
      title: sessions.title,
    })
    .from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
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

  const directSessionIds = [...new Set(directRows.map((row) => row.sessionId))];
  const primary = directRows[0];
  let canonicalSession: CloudHistorySessionMeta | null = primary
    ? {
      id: primary.sessionId,
      workingDir: primary.workingDir,
      agentKind: primary.agentKind,
      title: primary.title,
    }
    : null;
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
      directSessionIds,
      canonicalSession,
    },
  };
}

function selectDedupSessionIds(
  directSessionIds: readonly string[],
  requestedSessionIds: readonly string[] | null | undefined,
  allowedSessionIds: readonly string[] | null | undefined,
): { targetsOwnDirect: boolean; dedupSessionIds: string[] } {
  const directSet = new Set(directSessionIds);
  const allowedSet = allowedSessionIds ? new Set(allowedSessionIds) : null;
  const matched = [...new Set(requestedSessionIds ?? directSessionIds)]
    .filter((id) => directSet.has(id) && (!allowedSet || allowedSet.has(id)));
  return {
    targetsOwnDirect: requestedSessionIds == null || matched.length > 0,
    dedupSessionIds: matched,
  };
}

export interface CompanionCloudHistoryDeps {
  getDb(): DbClient | null;
  isScopeCurrent(db: DbClient): boolean;
  getRuntime(): Pick<CompanionCloudRuntime, 'searchOtherRooms' | 'searchOwnRoom' | 'readOwnRoomHistory'> | null;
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
      const runtime = deps.getRuntime();
      if (!db || !runtime || !deps.isScopeCurrent(db)) return null;

      const caller = await resolveCompanionCallerContext(db, callerSessionId, callerMemoryScopeKey);
      if (!deps.isScopeCurrent(db)) return null;
      if (caller.kind === 'denied') return null;

      const unrestricted = scopeUnrestricted !== false;
      if (!unrestricted && caller.kind !== 'bot') return null;

      let groupAssertCurrent: (() => void) | undefined;
      let shouldQueryOwn = false;
      let dedupSessionIds: string[] = [];
      if (caller.kind === 'bot') {
        const groupAuth = await authorizeGroupIfNeeded(callerSessionId, caller.context);
        if (!groupAuth.ok || !deps.isScopeCurrent(db)) return null;
        groupAssertCurrent = groupAuth.assertCurrent;
        const selection = selectDedupSessionIds(
          caller.context.directSessionIds,
          requestedSessionIds,
          scopedSessionIds,
        );
        shouldQueryOwn = selection.targetsOwnDirect && (!teammateId || teammateId === caller.context.botId);
        dedupSessionIds = selection.dedupSessionIds;
      }

      const shouldQueryOthers = unrestricted
        && requestedSessionIds == null
        && (!teammateId || caller.kind !== 'bot' || teammateId !== caller.context.botId);

      if (!shouldQueryOwn && !shouldQueryOthers) return null;

      const filter = { roles, fromMs, toMs };
      const [ownResult, otherResult] = await Promise.all([
        shouldQueryOwn && caller.kind === 'bot'
          ? runtime.searchOwnRoom(caller.context.botId, query, filter)
          : Promise.resolve(null),
        shouldQueryOthers
          ? runtime.searchOtherRooms(query, {
            filter,
            ...(teammateId ? { teammateId } : {}),
            ...(caller.kind === 'bot' ? { excludeBotId: caller.context.botId } : {}),
          })
          : Promise.resolve(null),
      ]);

      if (!deps.isScopeCurrent(db)) return null;

      let ownHits: Array<{
        teammateId: string;
        teammateName: string;
        sessionId?: string;
        messageId: string;
        role: 'user' | 'assistant';
        text: string;
        createdAt: number;
      }> = [];
      if (ownResult && ownResult.hits.length > 0 && caller.kind === 'bot') {
        const localRows = await readLocalDedupRows(
          db,
          dedupSessionIds,
          ownResult.hits.map((hit) => ({ id: hit.messageId, createdAt: hit.createdAt })),
          localCandidateIds,
        );
        if (!deps.isScopeCurrent(db)) return null;
        const matcher = buildLocalCloudMessageMatcher(localRows);
        const canonicalId = caller.context.canonicalSession?.id;
        ownHits = ownResult.hits
          .filter((hit) => !matcher.has({ id: hit.messageId, role: hit.role, createdAt: hit.createdAt }))
          .map((hit) => ({ ...hit, ...(canonicalId ? { sessionId: canonicalId } : {}) }));
      }

      try {
        groupAssertCurrent?.();
      } catch {
        return null;
      }
      if (deps.getRuntime() !== runtime || deps.isCallerBlocked(callerSessionId)) return null;

      const hits = [...ownHits, ...(otherResult?.hits ?? [])].sort((a, b) => b.createdAt - a.createdAt);
      const failed = [...(ownResult?.failed ?? []), ...(otherResult?.failed ?? [])];
      const incomplete = Boolean(ownResult?.incomplete || otherResult?.incomplete);
      if (!ownResult && !otherResult) return null;
      return { hits, failed, incomplete };
    },

    wrapGetMessages(baseGetMessages) {
      return async (args) => {
        const { callerSessionId } = args;
        if (!callerSessionId || args.sessionIds?.some((id) => id.includes('::'))) return baseGetMessages(args);

        const db = deps.getDb();
        if (!db || !deps.isScopeCurrent(db)) return accountChanged;
        const readBase = async () => {
          if (!deps.isScopeCurrent(db)) return accountChanged;
          const result = await baseGetMessages(args);
          return deps.isScopeCurrent(db) ? result : accountChanged;
        };

        const hasRoleMatch = args.roles === null || args.roles.some((role) => role === 'user' || role === 'assistant');
        const deniedScope = args.sessionIds?.length === 0 || (args.scopeUnrestricted === false && !args.sessionIds);
        if (
          args.workdir !== null
          || args.agentKind !== null
          || !hasRoleMatch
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
        if (caller.kind !== 'bot' || !caller.context.canonicalSession) return readBase();

        const groupAuth = await authorizeGroupIfNeeded(callerSessionId, caller.context);
        if (!deps.isScopeCurrent(db)) return accountChanged;
        if (!groupAuth.ok) return readBase();

        const selection = selectDedupSessionIds(
          caller.context.directSessionIds,
          args.requestedSessionIds,
          args.sessionIds,
        );
        if (!selection.targetsOwnDirect) return readBase();

        try {
          const runtime = deps.getRuntime();
          const cloudResult = await runtime?.readOwnRoomHistory(caller.context.botId).catch(() => null);
          if (!deps.isScopeCurrent(db)) return accountChanged;

          const roleSet = args.roles?.length ? new Set<string>(args.roles) : null;
          const windowMessages = (cloudResult?.messages ?? []).filter((msg) =>
            (!roleSet || roleSet.has(msg.role))
            && (args.fromMs === null || msg.createdAt >= args.fromMs)
            && (args.toMs === null || msg.createdAt < args.toMs),
          );
          const localRows = await readLocalDedupRows(db, selection.dedupSessionIds, windowMessages);
          if (!deps.isScopeCurrent(db)) return accountChanged;

          const localPage = await deps.readLocalMessages({
            ...args,
            tieBreaker: 'cloud-id',
          }, db);
          if (!deps.isScopeCurrent(db)) return accountChanged;
          try {
            groupAuth.assertCurrent();
          } catch {
            return { ok: true, page: localPage };
          }
          if (!cloudResult || deps.getRuntime() !== runtime || deps.isCallerBlocked(callerSessionId)) {
            return { ok: true, page: localPage };
          }
          if (cloudResult.failed) return { ok: true, page: localPage, cloudFailed: [cloudResult.failed] };

          const dedupSessions = new Set(selection.dedupSessionIds);
          for (const item of localPage.items) {
            if (item.clientId === undefined || !dedupSessions.has(item.sessionId)) continue;
            localRows.push({
              role: item.role,
              createdAt: item.createdAt,
              clientId: item.clientId,
              removed: item.rewindAt !== null || item.role === 'message_tombstone',
            });
          }
          const matcher = buildLocalCloudMessageMatcher(localRows);
          const merged = mergeHistoryMessagesWithCloud({
            localPage,
            cloudMessages: windowMessages.filter((msg) => !matcher.has(msg)),
            cloudSession: caller.context.canonicalSession,
            filter: args,
            cloudIncomplete: cloudResult.incomplete,
            cloudFailed: [],
          });
          return { ok: true, ...merged };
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
