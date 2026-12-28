import { and, desc, eq, exists, inArray, isNull, not, or, sql } from 'drizzle-orm';

import { HOOK_CHAT_WORKSPACE_ALIAS } from '../../../shared/hookControlIpc.js';
import { IM_CHAT_DM_KEY, isImChatSettingsChannel } from '../../../shared/imChatSettings.js';
import { IM_DEFAULT_SETTINGS_CHANNELS, type ImDefaultSettingsChannel } from '../../../shared/imDefaultSettings.js';
import {
  IM_EXISTING_TASKS_MAX,
  type ImExistingTask,
  type ImExistingTasksFollowResult,
  type ImExistingTasksView,
  type ImProjectUse,
} from '../../../shared/imExistingTasks.js';
import { getManagedWorktreeBasePath } from '../../../shared/managedWorktreePaths.js';
import type { SessionSource } from '../../../shared/sessionSource.js';
import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';
import { HOOK_REFOLLOW_FINGERPRINT } from '../../hook-control/defaultRouteFollow.js';
import { availableProjectRoots } from '../../hook-control/paths.js';
import { getDbClient } from '../../localDb/client/current.js';
import { drizzleForWrite } from '../../localDb/client/drizzleProxy.js';
import { botSessionLinks, sessions } from '../../localDb/schema.js';
import { parseSessionModelChoice } from '../../localDb/sessionModelChoice.js';
import { createLogger } from '../../logger.js';
import { readModelGroupBindingForDispatch, unbindModelGroupSession } from '../../model-groups/sessionBindings.js';
import {
  buildImDefaultRouteRecord,
  parseImDefaultRouteRecord,
  recordClaimsPendingIntent,
  sameImDefaultRoute,
  type ImDefaultRoute,
} from './channelDefaultRoute.js';
import {
  currentRouteOf,
  isChannelOwnedRow,
  movedByDefaultModelGroup,
  providerNormalizer,
  readSessionPendingRoute,
} from './channelDefaultRouteSync.js';
import { imChatProjectDefaults, imChatRouteOverride } from './chatOverrides.js';
import { listImChatSettings } from './chatSettingsStore.js';
import { imChatSource } from './chatSources.js';
import { getImProjectPorts, imProjectAliasForDir, personalChannelProjectDefaults } from './imProjectPorts.js';
import { isPersonalChannel, PERSONAL_CHANNELS, readPersonalChannelChoice } from './personalChannelStore.js';
import { peekImRuntimePorts } from './runtimePorts.js';

const log = createLogger('im:existing-tasks');
const pendingRouteOf = (row: Pick<TaskRow, 'id' | 'agentDeviceId'>) =>
  peekImRuntimePorts() ? readSessionPendingRoute(row.id, row.agentDeviceId) : null;
const IM_REFOLLOW_FINGERPRINT = JSON.stringify(['im', 'refollow']);

const OFFICIAL_CHANNELS: Partial<Record<SessionSource, string>> = {
  telegram: 'telegram',
  slack: 'slack',
  x: 'x',
  feishu: 'feishu',
  'discord-hook': 'discord',
  'wecom-hook': 'wecom',
  'dingtalk-hook': 'dingtalk',
};

type NormalizeProvider = (route: ImDefaultRoute) => string | null;

function readRows(dbClient: ReturnType<typeof getDbClient>) {
  const db = dbClient.drizzle;
  return db
    .select({
      id: sessions.id,
      title: sessions.title,
      source: sessions.source,
      imChannel: sessions.imChannel,
      status: sessions.status,
      workspaceKind: sessions.workspaceKind,
      workingDir: sessions.workingDir,
      remoteHostId: sessions.remoteHostId,
      orcaRole: sessions.orcaRole,
      agentKind: sessions.agentKind,
      model: sessions.model,
      providerId: sessions.providerId,
      agentDeviceId: sessions.agentDeviceId,
      effort: sessions.effort,
      imDefaultRoute: sessions.imDefaultRoute,
      pendingModelChoice: sessions.pendingModelChoice,
      feishuBotAppId: sessions.feishuBotAppId,
      feishuOpenId: sessions.feishuOpenId,
      imBotContextId: sessions.imBotContextId,
      imUserId: sessions.imUserId,
    })
    .from(sessions)
    .where(and(
      eq(sessions.status, 'active'),
      isNull(sessions.remoteHostId),
      isNull(sessions.orcaRole),
      isNull(sessions.hiddenAt),
      or(
        inArray(sessions.source, [...new Set([...IM_DEFAULT_SETTINGS_CHANNELS, ...Object.keys(OFFICIAL_CHANNELS)])] as SessionSource[]),
        and(eq(sessions.source, 'desktop'), eq(sessions.imChannel, 'slack')),
      ),
      not(exists(db.select({ one: sql`1` }).from(botSessionLinks).where(eq(botSessionLinks.sessionId, sessions.id)))),
    ))
    .orderBy(desc(sql`COALESCE(${sessions.userSendAt}, ${sessions.updatedAt})`))
    .limit(IM_EXISTING_TASKS_MAX);
}

type TaskRow = Awaited<ReturnType<typeof readRows>>[number];
type TaskScope = Pick<ImExistingTask, 'channel' | 'personal' | 'workspace'>;

function officialWorkspaceOf(row: TaskRow): string | null {
  if (row.workspaceKind === 'dialogue') return HOOK_CHAT_WORKSPACE_ALIAS;
  const dir = row.workingDir && normalizeWorkingDirForStorage(row.workingDir);
  if (!dir) return null;
  const project = getManagedWorktreeBasePath(dir) ?? dir;
  const ports = getImProjectPorts();
  const projects = Object.entries(ports?.projectWorkspaces() ?? {}).filter(([alias]) => alias !== HOOK_CHAT_WORKSPACE_ALIAS);
  const available = availableProjectRoots(
    projects.map(([, root]) => root), Object.values(ports?.removedProjects?.() ?? {}), project);
  return projects
    .sort((a, b) => b[1].length - a[1].length)
    .find(([, base]) => available.includes(base))?.[0] ?? null;
}

function personalScopeOf(row: TaskRow, channel: ImDefaultSettingsChannel): TaskScope | null {
  const botId = channel === 'feishu' ? row.feishuBotAppId : row.imBotContextId;
  const userId = channel === 'feishu' ? row.feishuOpenId : row.imUserId;
  const dir = row.workingDir;
  const chat = isImChatSettingsChannel(channel) && botId && userId ? { channel, botId, userId } : null;
  if (chat && imChatRouteOverride(chat.channel, chat.botId, chat.userId)) return null;
  const inProject = !!dir && !!((chat && imChatProjectDefaults(chat.channel, chat.botId, chat.userId, dir))
    ?? (isPersonalChannel(channel) ? personalChannelProjectDefaults(channel, dir) : null));
  return { channel, personal: true, workspace: inProject ? imProjectAliasForDir(dir) : null };
}

function scopeOf(row: TaskRow): TaskScope | null {
  if (!row.model) return null;
  const channel = IM_DEFAULT_SETTINGS_CHANNELS.find((item) => item === row.source);
  if (channel && isChannelOwnedRow(row, channel)) return personalScopeOf(row, channel);
  if (row.imBotContextId || row.feishuBotAppId) return null;
  const officialSource = row.source === 'desktop' && row.imChannel?.trim() === 'slack' ? 'slack' : row.source;
  const official = OFFICIAL_CHANNELS[officialSource as SessionSource];
  return official ? { channel: official, personal: false, workspace: officialWorkspaceOf(row) } : null;
}

async function followsDefault(row: TaskRow, normalize: NormalizeProvider): Promise<boolean> {
  const record = parseImDefaultRouteRecord(row.imDefaultRoute);
  if (!record || record.manual || parseSessionModelChoice(row.pendingModelChoice)) return false;
  const pending = pendingRouteOf(row);
  if (pending) return recordClaimsPendingIntent(record, pending.route, pending.rev, normalize);
  const current = currentRouteOf(row);
  return sameImDefaultRoute(current, record.route, normalize)
    || (!!record.pendingRoute && sameImDefaultRoute(current, record.pendingRoute, normalize))
    || movedByDefaultModelGroup(row.id, record, current);
}

async function readTasks(dbClient: ReturnType<typeof getDbClient>): Promise<Array<{ row: TaskRow; task: ImExistingTask }>> {
  const scoped = (await readRows(dbClient)).flatMap((row) => {
    const scope = scopeOf(row);
    return scope ? [{ row, scope }] : [];
  });
  if (scoped.length === 0) return [];
  const normalize = providerNormalizer(await peekImRuntimePorts()?.listProviders(false).catch(() => []) ?? []);
  return Promise.all(scoped.map(async ({ row, scope }) => ({
    row,
    task: { sessionId: row.id, title: row.title, ...scope, followsDefault: await followsDefault(row, normalize) },
  })));
}

function readProjectUses(): ImProjectUse[] {
  return PERSONAL_CHANNELS.flatMap((channel) => {
    const { projectDir, companionBotId } = readPersonalChannelChoice(channel);
    if (companionBotId) return [];
    const uses: ImProjectUse[] = [];
    const channelProject = projectDir && imProjectAliasForDir(projectDir);
    if (channelProject) uses.push({ workspace: channelProject, channel, scope: 'default', name: null });
    const botId = isImChatSettingsChannel(channel) ? imChatSource(channel)?.botId() : null;
    if (!isImChatSettingsChannel(channel) || !botId) return uses;
    for (const { chatId, settings } of listImChatSettings(channel, botId)) {
      const workspace = settings.projectDir && imProjectAliasForDir(settings.projectDir);
      if (!workspace) continue;
      const dm = chatId === IM_CHAT_DM_KEY;
      uses.push({ workspace, channel, scope: dm ? 'dm' : 'chat', name: dm ? null : settings.name });
    }
    return uses;
  });
}

export async function listImExistingTasks(): Promise<ImExistingTasksView> {
  return { tasks: (await readTasks(getDbClient())).map(({ task }) => task), projectUses: readProjectUses() };
}

export async function followImDefaultsForTasks(
  sessionIds: readonly string[],
  assertWrite: () => void,
): Promise<ImExistingTasksFollowResult> {
  const dbClient = getDbClient();
  const wanted = new Set(sessionIds);
  const entries = await readTasks(dbClient);
  let changed = 0;
  for (const { row, task } of entries) {
    if (!wanted.has(task.sessionId) || task.followsDefault) continue;
    assertWrite();
    const existing = parseImDefaultRouteRecord(row.imDefaultRoute);
    const result = await drizzleForWrite(dbClient, assertWrite)
      .update(sessions)
      .set({
        imDefaultRoute: buildImDefaultRouteRecord(
          task.personal ? IM_REFOLLOW_FINGERPRINT : HOOK_REFOLLOW_FINGERPRINT,
          currentRouteOf(row),
          undefined,
          existing?.laneWorkingDir ? { laneWorkingDir: true } : undefined,
        ),
        pendingModelChoice: null,
      })
      .where(and(
        eq(sessions.id, row.id),
        eq(sessions.status, 'active'),
        row.imDefaultRoute === null ? isNull(sessions.imDefaultRoute) : eq(sessions.imDefaultRoute, row.imDefaultRoute),
      ))
      .run();
    if (result.changes !== 1) continue;
    if (row.pendingModelChoice || pendingRouteOf(row)) {
      peekImRuntimePorts()?.sessionControl.cancelPendingAgentSwitchForSession(row.id);
    }
    if ((await readModelGroupBindingForDispatch(row.id))?.taskEffort) unbindModelGroupSession(row.id);
    task.followsDefault = true;
    changed += 1;
  }
  if (changed > 0) log.info(`${changed} IM task(s) follow the default model again`);
  return { tasks: entries.map(({ task }) => task), changed };
}
