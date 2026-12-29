import { and, eq, exists, inArray, isNull, sql } from 'drizzle-orm';
import { parseBotDmThreadRouteKey } from '../../shared/botDmThread.js';
import type { BotModelRoute } from '../../shared/botModelChain.js';
import { parseScheduledModelBaseline } from '../../shared/scheduledModelBaseline.js';
import type { DbClient } from './client/DbClient.js';
import { botLifecycleEvents, botSessionLinks, sessions } from './schema.js';
import { invalidateSessionGetFlight } from './ipc/sessionGetSingleFlight.js';

type Client = Pick<DbClient, 'drizzle'>;

export function dmThreadRoot(link: { role: string; routeKey: string | null }) {
  return link.role === 'thread' ? parseBotDmThreadRouteKey(link.routeKey)?.rootSessionId : undefined;
}

export async function recordDmThreadModelChoice(client: Client, sessionId: string, expected?: string) {
  const thread = (await followingDmThreads(client, [sessionId])).get(sessionId);
  if (!thread) return;
  const current = expected === undefined ? sql`1` : exists(client.drizzle.select({ id: sessions.id }).from(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.pendingModelChoice, expected))));
  const { changes } = await client.drizzle.insert(botLifecycleEvents)
    .select(sql`SELECT ${`dm-thread-choice:${sessionId}`}, ${thread.botId}, ${sessionId},
      'dm-thread-model-selected', '{}', ${Date.now()} WHERE ${current}`)
    .onConflictDoNothing().run();
  if (changes) invalidateSessionGetFlight(sessionId);
}

export async function readDmRootModel(client: Client, botId: string, rootSessionId: string) {
  const [root] = await client.drizzle.select({
    agentKind: sessions.agentKind, model: sessions.model, providerId: sessions.providerId,
    agentDeviceId: sessions.agentDeviceId, effort: sessions.effort, fastMode: sessions.fastMode,
    permissionMode: sessions.permissionMode, scheduledModelBaseline: sessions.scheduledModelBaseline,
    pendingModelChoice: sessions.pendingModelChoice,
  }).from(sessions).innerJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
    .where(and(eq(sessions.id, rootSessionId), eq(sessions.source, 'bot'), eq(sessions.status, 'active'),
      eq(botSessionLinks.botId, botId), eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt))).limit(1);
  if (!root) return null;
  const baseline = parseScheduledModelBaseline(root.scheduledModelBaseline);
  const selected = baseline && !baseline.pendingBotProfileVersion ? baseline : root;
  const route: BotModelRoute = {
    harness: selected.agentKind === 'pi' || selected.agentKind === 'codex' || selected.agentKind === 'acp'
      ? selected.agentKind : 'claude',
    model: selected.model, providerId: selected.providerId, effort: selected.effort ?? '', fastMode: selected.fastMode,
    agentDeviceId: selected.agentDeviceId === undefined ? root.agentDeviceId : selected.agentDeviceId,
  };
  if (baseline?.modelGroupId && !baseline.pendingBotProfileVersion) route.modelGroup = baseline.modelGroupId;
  return {
    route: !baseline && resolveRoot ? resolveRoot(rootSessionId, route, root.pendingModelChoice) : route,
    permissionMode: root.permissionMode, pendingProfile: !!baseline?.pendingBotProfileVersion,
    pendingModelChoice: root.pendingModelChoice,
  };
}

export const dmThreadFollowsRoot = sql<number>`CASE WHEN ${botSessionLinks.role} = 'thread' THEN
  EXISTS (SELECT 1 FROM bot_lifecycle_events follow
    WHERE follow.id = 'dm-thread-follow:' || ${botSessionLinks.sessionId}
      AND follow.session_id = ${botSessionLinks.sessionId} AND follow.bot_id = ${botSessionLinks.botId})
  AND NOT EXISTS (SELECT 1 FROM bot_lifecycle_events choice
    WHERE choice.id = 'dm-thread-choice:' || ${botSessionLinks.sessionId})
  ELSE 0 END`;

export async function followingDmThreads(client: Client, ids: string[]) {
  const links = await client.drizzle.select({
    sessionId: botSessionLinks.sessionId, botId: botSessionLinks.botId, role: botSessionLinks.role, routeKey: botSessionLinks.routeKey,
  }).from(botSessionLinks)
    .where(and(inArray(botSessionLinks.sessionId, ids), isNull(botSessionLinks.archivedAt), dmThreadFollowsRoot));
  const result = new Map<string, { botId: string; rootSessionId: string }>();
  for (const link of links) {
    const rootSessionId = dmThreadRoot(link);
    if (rootSessionId) result.set(link.sessionId, { botId: link.botId, rootSessionId });
  }
  return result;
}

type ThreadPreview = (id: string, rootId: string) => Promise<(
  Pick<BotModelRoute, 'model' | 'providerId' | 'agentDeviceId' | 'effort' | 'fastMode'> & {
    agentKind: import('../../shared/agentKindConversion.js').DbEngineKind;
  }
) | null>;
type RootResolver = (id: string, route: BotModelRoute, pending: string | null) => BotModelRoute;
let resolveRoot: RootResolver | undefined;
let previewThread: ThreadPreview | undefined;

export function configureDmThreadModels(preview?: ThreadPreview, root?: RootResolver) {
  previewThread = preview;
  resolveRoot = root;
}

export async function projectDmThreadModels<T extends { id: string; source?: string; status?: string }>(
  client: Client, rows: T[],
): Promise<T[]> {
  const preview = previewThread;
  if (!preview) return rows;
  const ids = rows.filter(row => row.source === 'bot' && row.status === 'active').map(row => row.id);
  if (!ids.length) return rows;
  const links = await followingDmThreads(client, ids);
  return Promise.all(rows.map(async row => {
    const rootId = links.get(row.id)?.rootSessionId;
    if (!rootId) return row;
    const route = await preview(row.id, rootId);
    return route ? { ...row, ...route } : row;
  }));
}
