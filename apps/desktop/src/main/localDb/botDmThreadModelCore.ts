import { and, eq, exists, inArray, isNull, sql } from 'drizzle-orm';
import { parseBotDmThreadRouteKey } from '../../shared/botDmThread.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import type { BotModelRoute } from '../../shared/botModelChain.js';
import { parseScheduledModelBaseline } from '../../shared/scheduledModelBaseline.js';
import type { DbClient } from './client/DbClient.js';
import { botLifecycleEvents, botProfiles, botProfileVersions, botSessionLinks, sessions } from './schema.js';
import { invalidateSessionGetFlight, type SessionGetCallerScope } from './ipc/sessionGetSingleFlight.js';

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
  if (changes) {
    invalidateSessionGetFlight(sessionId);
    onThreadModelSelected?.(client, sessionId);
  }
}

export async function readDmRootModel(client: Client, botId: string, rootSessionId: string) {
  const [root] = await readDmRootRows(client, [rootSessionId]);
  return root?.botId === botId ? resolveDmRootModel(root) : null;
}

async function readDmRootRows(client: Client, ids: string[]) {
  return client.drizzle.select({
    id: sessions.id, botId: botSessionLinks.botId,
    agentKind: sessions.agentKind, model: sessions.model, providerId: sessions.providerId,
    agentDeviceId: sessions.agentDeviceId, effort: sessions.effort, fastMode: sessions.fastMode,
    permissionMode: sessions.permissionMode, scheduledModelBaseline: sessions.scheduledModelBaseline,
    pendingModelChoice: sessions.pendingModelChoice,
  }).from(sessions).innerJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
    .where(and(inArray(sessions.id, ids), eq(sessions.source, 'bot'), eq(sessions.status, 'active'),
      eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt)));
}

function resolveDmRootModel(root: Awaited<ReturnType<typeof readDmRootRows>>[number]) {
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
    route: !baseline && resolveRoot ? resolveRoot(root.id, route, root.pendingModelChoice) : route,
    permissionMode: root.permissionMode, pendingProfile: !!baseline?.pendingBotProfileVersion,
    pendingModelChoice: root.pendingModelChoice,
  };
}

const dmThreadFollowsRoot = sql<number>`CASE WHEN ${botSessionLinks.role} = 'thread' THEN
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

export async function readBotRouteRows(client: Client, ids: string[], purpose: 'apply' | 'preview') {
  return client.drizzle.select({
    sessionId: sessions.id, followsRoot: dmThreadFollowsRoot,
    sdkSessionId: sessions.sdkSessionId,
    capabilitiesJson: botProfileVersions.capabilitiesJson,
    botId: botSessionLinks.botId,
    role: botSessionLinks.role,
    routeKey: botSessionLinks.routeKey,
    agentKind: sessions.agentKind,
    agentDeviceId: sessions.agentDeviceId,
    model: sessions.model,
    providerId: sessions.providerId,
    effort: sessions.effort,
    fastMode: sessions.fastMode,
    pendingModelChoice: sessions.pendingModelChoice,
    scheduledModelBaseline: sessions.scheduledModelBaseline,
  }).from(botSessionLinks)
    .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .innerJoin(botProfileVersions, and(
      eq(botProfileVersions.botId, botProfiles.id),
      eq(botProfileVersions.version, botProfiles.currentVersion),
    ))
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(
      inArray(botSessionLinks.sessionId, ids),
      inArray(botSessionLinks.role, ['canonical', 'group', 'channel', 'thread', 'routine']),
      isNull(botSessionLinks.archivedAt),
      purpose === 'preview'
        ? inArray(botProfiles.status, ['active', 'paused'])
        : eq(botProfiles.status, 'active'),
      eq(sessions.source, 'bot'),
      eq(sessions.status, 'active'),
    ));
}

export type DmThreadPreview = {
  client: Client;
  row: Awaited<ReturnType<typeof readBotRouteRows>>[number];
  root: ReturnType<typeof resolveDmRootModel>;
};

export async function releaseDmThreadPendingProfile(client: Client, row: DmThreadPreview['row']) {
  const raw = row.scheduledModelBaseline;
  if (!raw || !dmThreadRoot(row) || row.followsRoot || row.pendingModelChoice) return false;
  const saved = parseScheduledModelBaseline(raw);
  if (!saved?.pendingBotProfileVersion) return false;
  const { pendingBotProfileVersion, ...baseline } = saved;
  const next = baseline.scopeId.startsWith(`${row.sessionId}:profile:`) ? null : JSON.stringify(baseline);
  const { changes } = await client.drizzle.update(sessions).set({ scheduledModelBaseline: next })
    .where(and(eq(sessions.id, row.sessionId), eq(sessions.status, 'active'), eq(sessions.source, 'bot'),
      eq(sessions.scheduledModelBaseline, raw), isNull(sessions.pendingModelChoice))).run();
  return changes === 1;
}

type ThreadPreview = (id: string, rootId: string, preview: DmThreadPreview) => Promise<(
  Pick<BotModelRoute, 'model' | 'providerId' | 'agentDeviceId' | 'effort' | 'fastMode'> & {
    agentKind: import('../../shared/agentKindConversion.js').DbEngineKind;
  }
) | null>;
type RootResolver = (id: string, route: BotModelRoute, pending: string | null) => BotModelRoute;
let resolveRoot: RootResolver | undefined;
let previewThread: ThreadPreview | undefined;
let onThreadModelSelected: ((client: Client, sessionId: string) => void) | undefined;

export function configureDmThreadModels(
  preview?: ThreadPreview, root?: RootResolver, onSelected?: typeof onThreadModelSelected,
) {
  onThreadModelSelected = onSelected;
  previewThread = preview;
  resolveRoot = root;
}

export async function projectDmThreadModels<T extends { id: string; source?: string; status?: string }>(
  client: Client, rows: T[], caller: SessionGetCallerScope = 'local',
): Promise<(T & { dmThreadFollowsRoot?: boolean })[]> {
  const preview = previewThread;
  if (!preview) return rows;
  const ids = rows.filter(row => row.source === 'bot' && row.status === 'active').map(row => row.id);
  if (!ids.length) return rows;
  const links = new Map((await readBotRouteRows(client, ids, 'preview'))
    .filter(link => link.followsRoot).map(link => [link.sessionId, link]));
  const rootIds = new Set<string>();
  for (const link of links.values()) {
    const id = dmThreadRoot(link);
    if (id) rootIds.add(id);
  }
  if (!rootIds.size) return rows;
  const roots = new Map((await readDmRootRows(client, [...rootIds])).map(root => [root.id, root]));
  return Promise.all(rows.map(async row => {
    const link = links.get(row.id);
    const rootId = link && dmThreadRoot(link);
    const root = rootId && roots.get(rootId);
    if (!link || !rootId || !root || root.botId !== link.botId) return row;
    const topic = caller === 'local' ? { ...row, dmThreadFollowsRoot: true } : row;
    try {
      const route = await preview(row.id, rootId, { client, row: link, root: resolveDmRootModel(root) });
      return route ? { ...topic, ...route } : topic;
    } catch (error) {
      if (rows.length === 1 || isIpcError(error)) throw error;
      return topic;
    }
  }));
}
