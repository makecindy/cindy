import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, notInArray, or, sql } from 'drizzle-orm';
import { BOT_GROUP_PAGE_SIZE, type BotGroupGetResult, type BotGroupListResult, type BotGroupSummary } from '@cindy/maker-shared/botGroupChat';
import { getActiveAppSession, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../../desktop/src/main/appSessionState.js';
import type { DbClient } from '../../desktop/src/main/localDb/client/DbClient.js';
import { getCurrentDbClientSnapshot } from '../../desktop/src/main/localDb/client/current.js';
import { BOT_GROUP_ORIGIN_META_PREFIX } from '../../desktop/src/main/localDb/client/tx/types.js';
import { botInboxSnooze, countCanonicalUnread, readBotThreadActivity, readCanonicalChatPreview, readLastReadAtMap } from '../../desktop/src/main/localDb/ipc/botChatReads.js';
import { botGroupMembers, botGroups, botProfiles, botSessionLinks, chatCacheRooms, migrationMeta, sessions } from '../../desktop/src/main/localDb/schema.js';
import { createLocalBotGroupReads, projectLocalGroupSummary, toLocalGroupRow } from '../../desktop/src/main/maker-ipc/botGroupLocalReads.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import { portableBotAvatarOrFallback } from '../../desktop/src/shared/botAvatarValue.js';
import { parseBotDmThreadRouteKey, type BotDmThreadSummary } from '../../desktop/src/shared/botDmThread.js';
import { BOT_FAILURE_REASONS, isBotFailureAttentionWorthy, type BotFailureReason } from '../../desktop/src/shared/botFailureReason.js';

type Database = DbClient['drizzle'];
type Scope = { db: Database; historyRevision: string; assertCurrent(): void };
type Body = { botId?: unknown; groupId?: unknown; rootSessionId?: unknown; rootClientId?: unknown; options?: Record<string, unknown> };

function requireId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 128) throwIpcError('INVALID_PARAMS', field + ' is invalid');
  return value;
}

const visibleProfile = and(or(isNull(botProfiles.hiddenAt), eq(botProfiles.hiddenAt, 0)),
  inArray(botProfiles.status, ['active', 'paused', 'error']));

async function personalTasks(db: Database, botId: string) {
  const personalChat = and(inArray(botSessionLinks.role, ['canonical', 'history']), isNull(sessions.hiddenAt),
    or(isNull(botSessionLinks.routeKey), eq(botSessionLinks.routeKey, '')));
  return db.select({ id: sessions.id, title: sessions.title, status: sessions.status, updatedAt: sessions.updatedAt,
    role: botSessionLinks.role, routeKey: botSessionLinks.routeKey, profileVersion: botSessionLinks.profileVersion,
    createdAt: botSessionLinks.createdAt, clearedAt: sessions.clearedAt, snoozedUntil: sessions.snoozedUntil,
    snoozedAt: sessions.snoozedAt, userSendAt: sessions.userSendAt, activeTurnStartedAt: sessions.activeTurnStartedAt,
    lastTurnEndedAt: sessions.lastTurnEndedAt })
    .from(botSessionLinks).innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(eq(botSessionLinks.botId, botId), eq(sessions.source, 'bot'),
      sql`NULLIF(trim(${sessions.remoteHostId}), '') IS NULL`, inArray(sessions.status, ['active', 'archived']),
      or(personalChat, eq(botSessionLinks.role, 'thread')),
      or(eq(botSessionLinks.role, 'history'), and(isNull(botSessionLinks.archivedAt), eq(sessions.status, 'active')))))
    .orderBy(desc(botSessionLinks.createdAt), asc(sessions.id));
}

function visibleProfiles(db: Database, id?: string) {
  return db.select({ id: botProfiles.id, name: botProfiles.displayName, description: botProfiles.description,
    avatar: botProfiles.avatar, avatarColor: botProfiles.avatarColor, status: botProfiles.status,
    pinnedAt: botProfiles.pinnedAt, currentVersion: botProfiles.currentVersion, attentionAt: botProfiles.attentionAt,
    attentionReason: botProfiles.attentionReason, createdAt: botProfiles.createdAt, updatedAt: botProfiles.updatedAt })
    .from(botProfiles).where(and(visibleProfile, id === undefined ? undefined : eq(botProfiles.id, id)))
    .orderBy(desc(botProfiles.updatedAt), asc(botProfiles.id));
}

async function existingTopics(scope: Scope, body: Body | null) {
  const botId = requireId(body?.botId, 'botId');
  const rootId = requireId(body?.rootSessionId, 'rootSessionId');
  const [profile] = await visibleProfiles(scope.db, botId);
  if (!profile) throwIpcError('NOT_FOUND', 'Companion not found');
  const tasks = await personalTasks(scope.db, botId);
  const canonical = tasks.filter(task => task.role === 'canonical');
  if (canonical.length !== 1 || canonical[0].id !== rootId) throwIpcError('NOT_FOUND', 'Companion task not found');
  return tasks.flatMap(task => {
    const root = task.role === 'thread' ? parseBotDmThreadRouteKey(task.routeKey) : null;
    return root?.rootSessionId === rootId ? [{ task, root }] : [];
  });
}

async function botProfile(scope: Scope, profile: Awaited<ReturnType<typeof visibleProfiles>>[number],
  lastReadAt: number | null, isRunning: (id: string) => boolean) {
  const tasks = await personalTasks(scope.db, profile.id);
  scope.assertCurrent();
  const bindings = tasks.filter(task => task.role === 'canonical');
  const main = bindings.length === 1 ? bindings[0] : undefined;
  const roots = new Set(tasks.filter(task => task === main || task.role === 'history').map(task => task.id));
  const running = !!main && isRunning(main.id);
  const [latest, unreadCount] = await Promise.all([
    readCanonicalChatPreview(scope.db, main?.id ?? null, main?.clearedAt ?? null, running),
    countCanonicalUnread(scope.db, main?.id ?? null, main?.clearedAt ?? null, lastReadAt, running),
  ]);
  const { attentionAt, attentionReason, ...identity } = profile;
  const failureReason = BOT_FAILURE_REASONS.includes(attentionReason as BotFailureReason) ? attentionReason as BotFailureReason : null;
  return { ...identity, avatar: portableBotAvatarOrFallback(profile.avatar), enabled: profile.status === 'active',
    failureReason, needsAttention: attentionAt !== null && failureReason !== null && isBotFailureAttentionWorthy(failureReason),
    canonicalSessionId: main?.id, lastMessagePreview: latest.preview, lastMessageRole: latest.role,
    lastMessageAt: latest.createdAt, unreadCount, ...(main ? { inboxSnooze: botInboxSnooze(main, latest) } : {}),
    sessions: tasks.flatMap(task => {
      const threadRoot = task.role === 'thread' ? parseBotDmThreadRouteKey(task.routeKey) : null;
      if ((task.role === 'canonical' && task !== main) || (task.role === 'thread' && (!threadRoot || !roots.has(threadRoot.rootSessionId)))) return [];
      return [{ id: task.id, title: task.title, updatedAt: task.updatedAt, status: task.status, role: task.role,
        kind: task.role === 'canonical' ? 'chat' : task.role, profileVersion: task.profileVersion, ...(threadRoot ? { threadRoot } : {}) }];
    }),
  };
}

function localGroupScope(db: Database) {
  const visibleIds = db.select({ id: botProfiles.id }).from(botProfiles).where(visibleProfile);
  const unavailableMembers = db.select({ id: botGroupMembers.groupId }).from(botGroupMembers).where(notInArray(botGroupMembers.botId, visibleIds));
  const declaredLocal = sql`(SELECT value IS ('local:' || ${botGroups.createdAt}) FROM ${migrationMeta}
    WHERE key = ${BOT_GROUP_ORIGIN_META_PREFIX} || ${botGroups.id})`;
  const legacyLocal = or(eq(botGroups.replyMode, 'mentioned'), eq(botGroups.speakingMode, 'sequential'),
    sql`${botGroups.organizerBotId} IS NOT NULL OR ${botGroups.projectDir} IS NOT NULL`,
    sql`EXISTS (SELECT 1 FROM bot_group_messages WHERE group_id = bot_groups.id)`,
    sql`EXISTS (SELECT 1 FROM bot_group_plans WHERE group_id = bot_groups.id)`,
    sql`EXISTS (SELECT 1 FROM bot_session_links AS lane WHERE lane.role = 'group' AND lane.route_key = 'group:' || bot_groups.id)`);
  return and(notInArray(botGroups.id, unavailableMembers),
    notInArray(botGroups.id, db.select({ id: chatCacheRooms.roomId }).from(chatCacheRooms)),
    sql`NOT EXISTS (SELECT 1 FROM bot_session_links AS lane WHERE lane.role IN ('group', 'history')
      AND instr(lane.route_key, 'group:' || bot_groups.id || ':access:') = 1)`,
    sql`COALESCE(${declaredLocal}, ${legacyLocal})`);
}

type GroupQueries = ReturnType<typeof createLocalBotGroupReads>;
async function groupSummary(queries: GroupQueries, row: typeof botGroups.$inferSelect): Promise<BotGroupSummary> {
  const [members, activity, plan] = await Promise.all([
    queries.readMembers(row.id), queries.latestMessages(row.id), queries.readOpenPlanRow(row.id),
  ]);
  const steps = plan ? await queries.readSteps(plan.id) : [];
  return projectLocalGroupSummary({ ...toLocalGroupRow(row), projectDir: null },
    members.map(member => ({ ...member, avatar: portableBotAvatarOrFallback(member.avatar) })), activity, plan, steps);
}

export function createHostCompanionReads(verifiedOwner: () => string | null, isRunning: (id: string) => boolean) {
  const revision = randomUUID();
  async function read<Result>(operation: (scope: Scope) => Promise<Result>): Promise<Result> {
    const snapshot = getCurrentDbClientSnapshot();
    const generation = getActiveAppSession().generation;
    if (!snapshot) throwIpcError('PRECONDITION_FAILED', 'Companion owner unavailable');
    let invalidated = false;
    const assertCurrent = () => {
      const session = getActiveAppSession();
      if (invalidated || isAppSessionBoundaryPending() || session.generation !== generation || session.mode !== 'cloud'
        || !session.dataOwnerId || session.dataOwnerId !== snapshot.userId || verifiedOwner() !== snapshot.userId
        || getCurrentDbClientSnapshot() !== snapshot) throwIpcError('PRECONDITION_FAILED', 'Companion owner changed');
    };
    assertCurrent();
    const unsubscribe = onAppSessionInvalidated(() => { invalidated = true; });
    try { return await operation({ db: snapshot.client.drizzle, historyRevision: [revision, generation, snapshot.clientEpoch].join('-'), assertCurrent }); }
    finally { unsubscribe(); assertCurrent(); }
  }

  function readGroups(scope: Scope, id?: string) {
    return scope.db.select().from(botGroups).where(and(localGroupScope(scope.db), id === undefined ? undefined : eq(botGroups.id, id)))
      .orderBy(desc(botGroups.updatedAt), asc(botGroups.id));
  }

  return {
    listBots: (body: Body | null) => read(async scope => {
      const positions = readLastReadAtMap(body);
      const profiles = await visibleProfiles(scope.db);
      const result = [];
      for (const profile of profiles) {
        scope.assertCurrent();
        result.push(await botProfile(scope, profile, positions.get(profile.id) ?? null, isRunning));
      }
      return result;
    }),
    getBot: (body: Body | null) => read(async scope => {
      const [profile] = await visibleProfiles(scope.db, requireId(body?.botId, 'botId'));
      if (!profile) throwIpcError('NOT_FOUND', 'Companion not found');
      return botProfile(scope, profile, null, isRunning);
    }),
    listThreads: (body: Body | null) => read(async scope => {
      const result: BotDmThreadSummary[] = [];
      for (const { task, root } of await existingTopics(scope, body)) {
        scope.assertCurrent();
        const activity = await readBotThreadActivity(scope.db, task.id, task.clearedAt, isRunning(task.id));
        if (activity.replyCount) result.push({ sessionId: task.id, ...root, ...activity, createdAt: task.createdAt });
      }
      return result;
    }),
    findThread: (body: Body | null) => read(async scope => {
      const clientId = body?.rootClientId;
      if (typeof clientId !== 'string' || !clientId.trim() || clientId.length > 256) throwIpcError('INVALID_PARAMS', 'rootClientId is invalid');
      const matches = (await existingTopics(scope, body)).filter(({ root }) => root.rootClientId === clientId);
      if (matches.length !== 1) return { ok: false, errorCode: 'ROOT_UNAVAILABLE', message: 'Existing topic not found' };
      return { ok: true, sessionId: matches[0].task.id, created: false };
    }),
    listGroups: () => read(async (scope): Promise<BotGroupListResult> => {
      const rows = await readGroups(scope);
      const queries = createLocalBotGroupReads(() => scope.db);
      const groups = [];
      for (const row of rows) {
        scope.assertCurrent();
        groups.push(await groupSummary(queries, row));
      }
      return { ok: true, groups };
    }),
    getGroup: (body: Body | null) => read(async (scope): Promise<BotGroupGetResult> => {
      const id = requireId(body?.groupId, 'groupId');
      const options = body?.options;
      const missing = { ok: false, errorCode: 'NOT_FOUND', message: 'Group not found' } as const;
      if (options?.conversationKind === 'direct' || options?.cacheOnly === true) return missing;
      const [row] = await readGroups(scope, id);
      if (!row) return missing;
      scope.assertCurrent();
      const queries = createLocalBotGroupReads(() => scope.db);
      const before = typeof options?.beforeSequence === 'number' && Number.isSafeInteger(options.beforeSequence) ? options.beforeSequence : null;
      const limit = typeof options?.limit === 'number' && Number.isSafeInteger(options.limit)
        ? Math.max(1, Math.min(options.limit, BOT_GROUP_PAGE_SIZE)) : BOT_GROUP_PAGE_SIZE;
      const [summary, page] = await Promise.all([groupSummary(queries, row), queries.readMessagePage(id, before, limit)]);
      const planIds = new Set(page.messages.flatMap(message => message.planId ? [message.planId] : []));
      if (summary.openPlan) planIds.add(summary.openPlan.id);
      const plans = await queries.readPlanViews([...planIds], id);
      const readablePlans = new Set(plans.map(plan => plan.id));
      return { ok: true, group: { ...summary, historyRevision: scope.historyRevision, hasMoreBefore: page.hasMoreBefore,
        messages: page.messages.map(message => ({ ...message, planId: message.planId && readablePlans.has(message.planId) ? message.planId : null,
          files: [], attachments: message.attachments.map(attachment => ({
          ...attachment, url: null, path: null,
        })) })), plans: plans.map(plan => ({ ...plan, workDir: null, branch: null })),
        round: { status: 'idle', speakers: [], canContinue: false } } };
    }),
  };
}
