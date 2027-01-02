import { randomBytes } from 'node:crypto';
import { and, eq, inArray, isNull } from 'drizzle-orm';

import { isDeletedCustomRoute } from '../../model-groups/botRoutes.js';
import { readModelGroupsConfigForSelected } from '../../model-groups/store.js';
import { dbToMakerEngineKind } from '../../../shared/agentKindConversion.js';
import { readExplicitBotModelChain, type BotModelRoute } from '../../../shared/botModelChain.js';
import {
  IM_CHAT_DM_KEY,
  IM_CHAT_MEMBER_BREAKER_LIMIT,
  type ImChatCompanionDefaults,
  type ImChatListSource,
  type ImChatRoute,
  type ImChatSettingsChannel,
  type ImChatSettingsList,
  type ImChatSettingsPatch,
  type ImChatSettingsView,
} from '../../../shared/imChatSettings.js';
import { isImDefaultEffort, type ImDefaultPermissionMode } from '../../../shared/imDefaultSettings.js';
import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';
import { getDbClient } from '../../localDb/client/current.js';
import { botProfileVersions, botProfiles, botSessionLinks, sessions } from '../../localDb/schema.js';
import { botSessionPermissionMode } from '../../localDb/ipc/botSessionCore.js';
import { createLogger } from '../../logger.js';
import { memberGroupBinding } from '../feishu/memberAccessCore.js';
import { listImProjectProviders, resolveImProjectRoute } from './chatOverrides.js';
import {
  allCompanionIds,
  locallyUsedCompanionImChats,
  locallyUsedImChats,
  resolveImChatSource,
  type ImChatEntry,
  type ImChatSource,
} from './chatSources.js';
import {
  imChatMembersAllowed,
  listImChatSettings,
  readImChatSettings,
  writeImChatSettings,
  type ImChatSettingsUpdate,
  type StoredImChatSettings,
} from './chatSettingsStore.js';
import { listProjectsForControl } from './controlProjects.js';
import {
  ensureImChatMembersSeeded,
  imCompanionSettingsKey,
  resetImChatMemberStreak,
} from './guestGate.js';
import { imProjectAliasForDir, imProjectPermissionMode, syncImProjectWorkspaces } from './imProjectPorts.js';
import { readPersonalChannelChoice } from './personalChannelStore.js';
import { projectToken } from './projectToken.js';

const log = createLogger('im/chat-settings-service');

const PERMISSION_ERROR_CODES = new Set([99991672, 99991679]);

function isPermissionError(err: unknown): boolean {
  const e = err as { code?: unknown; httpStatus?: unknown };
  return (typeof e?.code === 'number' && PERMISSION_ERROR_CODES.has(e.code)) || e?.httpStatus === 403;
}

interface ProjectOption {
  token: string;
  name: string;
  dir: string;
  alias: string | null;
  permissionMode: ImDefaultPermissionMode | null;
}

type ProjectConfig = NonNullable<NonNullable<ImChatSettingsView['project']>['config']>;

async function projectOptions(): Promise<ProjectOption[]> {
  await syncImProjectWorkspaces();
  const projects = await listProjectsForControl({ projectsOnly: true, all: true });
  return projects.flatMap((project) => {
    const dir = normalizeWorkingDirForStorage(project.workingDir);
    if (!dir) return [];
    const alias = imProjectAliasForDir(dir);
    return [{
      token: projectToken(project.workingDir),
      name: project.displayName,
      dir,
      alias,
      permissionMode: alias ? imProjectPermissionMode(alias) : null,
    }];
  });
}

async function projectConfigs(
  projects: readonly ProjectOption[],
  boundDirs: ReadonlySet<string>,
): Promise<Map<string, ProjectConfig>> {
  const bound = projects.filter((project) => project.alias && boundDirs.has(project.dir));
  if (bound.length === 0) return new Map();
  const providers = await listImProjectProviders();
  const entries = await Promise.all(
    bound.map(async (project): Promise<[string, ProjectConfig]> => [
      project.dir,
      { route: await resolveImProjectRoute(project.alias!, providers), permissionMode: project.permissionMode },
    ]),
  );
  return new Map(entries);
}

function companionIdForSource(
  channel: ImChatSettingsChannel,
  source: ImChatSource | null,
  connectionId?: string | null,
): string | null {
  if (connectionId) return source?.companionBotId?.() ?? null;
  if (channel === 'imessage') return source?.companionBotId?.() ?? null;
  return readPersonalChannelChoice(channel).companionBotId;
}

function companionIdForChat(
  channel: ImChatSettingsChannel,
  source: ImChatSource | null,
  chatId: string,
  connectionId?: string | null,
): string | null {
  if (chatId !== IM_CHAT_DM_KEY && source?.companionBotIdForChat) {
    return source.companionBotIdForChat(chatId);
  }
  return companionIdForSource(channel, source, connectionId);
}

function settingsKeyForChat(
  channel: ImChatSettingsChannel,
  source: ImChatSource | null,
  botId: string,
  chatId: string,
  connectionId?: string | null,
): string {
  return imCompanionSettingsKey(botId, companionIdForChat(channel, source, chatId, connectionId));
}

type ReadCompanionRoute = (config: Record<string, unknown>) => Promise<BotModelRoute | null>;

function routeOfBotConfig(
  primary: BotModelRoute | null,
  canonical: {
    agentKind: string;
    model: string | null;
    providerId: string | null;
    agentDeviceId: string | null;
    effort: string | null;
  } | null,
): ImChatRoute | null {
  if (primary) {
    const agentKind = primary.harness === 'claude' ? 'claude-code' : primary.harness;
    const effort = isImDefaultEffort(primary.effort) ? primary.effort : '';
    return {
      agentKind,
      model: primary.model,
      providerId: primary.providerId,
      agentDeviceId: primary.agentDeviceId ?? null,
      effort,
      ...(primary.modelGroup ? { modelGroup: primary.modelGroup } : {}),
    };
  }
  if (canonical?.model) {
    const agentKind = dbToMakerEngineKind(canonical.agentKind);
    const effort = isImDefaultEffort(canonical.effort) ? canonical.effort : '';
    return {
      agentKind,
      model: canonical.model,
      providerId: canonical.providerId ?? null,
      agentDeviceId: canonical.agentDeviceId ?? null,
      effort,
    };
  }
  return null;
}

async function resolveCompanionDefaults(companionId: string | null, readRoute?: ReadCompanionRoute): Promise<ImChatCompanionDefaults | null> {
  if (!companionId) return null;
  try {
    const db = getDbClient().drizzle;
    const [profile] = await db
      .select({
        id: botProfiles.id,
        name: botProfiles.displayName,
        capabilitiesJson: botProfileVersions.capabilitiesJson,
      })
      .from(botProfiles)
      .innerJoin(
        botProfileVersions,
        and(eq(botProfileVersions.botId, botProfiles.id), eq(botProfileVersions.version, botProfiles.currentVersion)),
      )
      .where(and(eq(botProfiles.id, companionId), inArray(botProfiles.status, ['active', 'paused'])))
      .limit(1);
    if (!profile) return null;
    const [canonical] = await db
      .select({
        agentKind: sessions.agentKind,
        model: sessions.model,
        providerId: sessions.providerId,
        agentDeviceId: sessions.agentDeviceId,
        effort: sessions.effort,
        permissionMode: sessions.permissionMode,
      })
      .from(botSessionLinks)
      .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
      .where(and(
        eq(botSessionLinks.botId, companionId),
        eq(botSessionLinks.role, 'canonical'),
        isNull(botSessionLinks.archivedAt),
        eq(sessions.source, 'bot'),
        eq(sessions.status, 'active'),
      ))
      .limit(1);
    let config: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(profile.capabilitiesJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        config = parsed as Record<string, unknown>;
      }
    } catch {
    }
    const primary = readRoute
      ? await readRoute(config).catch(() => null)
      : readExplicitBotModelChain(config)?.[0] ?? null;
    const canonicalMode = canonical?.permissionMode;
    const permissionMode: ImDefaultPermissionMode =
      canonicalMode === 'ask' || canonicalMode === 'auto' || canonicalMode === 'bypassPermissions'
        ? canonicalMode
        : botSessionPermissionMode(config);
    return {
      botId: profile.id,
      name: profile.name,
      route: routeOfBotConfig(primary, canonical ?? null),
      permissionMode,
    };
  } catch {
    return null;
  }
}

function resolveMembersState(
  channel: ImChatSettingsChannel,
  source: ImChatSource | null,
  settingsBotId: string,
  botId: string,
  chatId: string,
  stored: StoredImChatSettings | null,
  connectionId?: string | null,
): boolean {
  if (chatId === IM_CHAT_DM_KEY) return false;
  if (source?.members) {
    if (connectionId) {
      if (typeof stored?.members === 'boolean') return stored.members;
      return source.members.seedDefault === true ? source.members.get(chatId) : false;
    }
    if (settingsBotId !== botId) {
      return stored?.members === true && source.members.get(chatId);
    }
    if (stored?.members === false) return false;
    return source.members.get(chatId);
  }
  return imChatMembersAllowed(channel, settingsBotId, chatId);
}

function viewOf(
  channel: ImChatSettingsChannel,
  source: ImChatSource | null,
  botId: string,
  chat: ImChatEntry,
  stored: StoredImChatSettings | null,
  projects: ProjectOption[],
  configs: ReadonlyMap<string, ProjectConfig>,
  connectionId?: string | null,
  readBinding = () => source?.memberAccessBinding?.(),
): ImChatSettingsView {
  let project: ImChatSettingsView['project'] = null;
  if (stored?.projectDir) {
    const match = projects.find((option) => option.dir === stored.projectDir);
    project = match
      ? { token: match.token, name: match.name, available: true, config: configs.get(match.dir) ?? null }
      : {
          token: '',
          name: stored.projectDir.split('/').filter(Boolean).pop() ?? '',
          available: false,
          config: null,
        };
  }
  const dm = chat.chatId === IM_CHAT_DM_KEY;
  const settingsBotId = settingsKeyForChat(channel, source, botId, chat.chatId, connectionId);
  const members = resolveMembersState(channel, source, settingsBotId, botId, chat.chatId, stored, connectionId);
  const binding = members && stored?.memberPermission === 'all' && !connectionId && settingsBotId === botId
    ? readBinding() : undefined;
  const bindingMatches = !binding || stored?.memberFullAccessGrant?.split('.')[0] === memberGroupBinding(binding, chat.chatId);
  const groupActivation = !dm && source?.groupActivation ? source.groupActivation.get(chat.chatId) : undefined;
  return {
    chatId: chat.chatId,
    kind: dm ? 'dm' : chat.kind,
    name: dm ? null : chat.name ?? (channel === 'wecom' ? null : stored?.name ?? null),
    avatarUrl: chat.avatarUrl,
    project,
    route: stored?.route?.modelGroup && isDeletedCustomRoute(stored.route.modelGroup, readModelGroupsConfigForSelected())
      ? null : stored?.route ?? null,
    ...(stored?.inheritedEffort ? { inheritedEffort: stored.inheritedEffort } : {}),
    permissionMode: stored?.permissionMode ?? null,
    members,
    ...(!dm ? { memberPermission: members && bindingMatches && stored?.memberPermission === 'all' ? 'all' : 'default' } : {}),
    ...(groupActivation ? { groupActivation } : {}),
    ...(channel === 'feishu' && !dm ? { receiveTopicVideos: stored?.receiveTopicVideos === true } : {}),
    membersPaused: members && stored?.membersPaused === true,
    memberLimit: stored?.memberLimit ?? IM_CHAT_MEMBER_BREAKER_LIMIT,
  };
}

function channelProjectOf(
  channel: ImChatSettingsChannel,
  projects: readonly ProjectOption[],
  configs: ReadonlyMap<string, ProjectConfig>,
  companionId: string | null,
  connectionId?: string | null,
): ImChatSettingsList['channelProject'] {
  if (connectionId || companionId || channel === 'imessage') return null;
  const dir = readPersonalChannelChoice(channel).projectDir;
  if (!dir) return null;
  const match = projects.find((option) => option.dir === dir);
  return match
    ? { name: match.name, available: true, config: configs.get(match.dir) ?? null }
    : { name: dir.split('/').filter(Boolean).pop() ?? '', available: false, config: null };
}

export async function listImChatSettingsForUi(
  channel: ImChatSettingsChannel,
  options: { refresh?: boolean; summary?: boolean; connectionId?: string | null; assertWriter?: () => void; readCompanionRoute?: ReadCompanionRoute } = {},
): Promise<ImChatSettingsList> {
  const connectionId = options.connectionId ?? null;
  const projects = await projectOptions();
  const publicProjects = projects.map(({ token, name, permissionMode }) => ({ token, name, permissionMode }));
  const source = resolveImChatSource(channel, connectionId);
  const companionId = companionIdForSource(channel, source, connectionId);
  const companionDefaults = await resolveCompanionDefaults(companionId, options.readCompanionRoute);
  const botId = source?.botId() ?? null;
  if (!source || !botId) {
    return {
      channel,
      connected: false,
      source: 'local',
      listError: null,
      chats: [],
      projects: publicProjects,
      channelProject: channelProjectOf(channel, projects, new Map(), companionId, connectionId),
      ...(companionDefaults !== null || companionId ? { companionDefaults } : {}),
    };
  }
  const primarySettingsBotId = imCompanionSettingsKey(botId, companionId);
  await ensureImChatMembersSeeded(channel, botId, companionId, options.assertWriter);
  const connected = source.connected();
  let listSource: ImChatListSource = 'local';
  let listError: ImChatSettingsList['listError'] = null;
  const listed: ImChatEntry[] = [];
  if (connected && source.remote) {
    try {
      listed.push(...await source.remote(options.refresh === true));
      listSource = 'remote';
    } catch (err) {
      listError = isPermissionError(err) ? 'permission' : 'unavailable';
      log.warn(`${channel} chat list unavailable (${listError}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (listSource === 'local') {
    try {
      if (source.known) listed.push(...await source.known(botId));
    } catch (err) {
      log.warn(`${channel} known chats unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!connectionId) {
    try {
      listed.push(...await locallyUsedImChats(channel, botId));
    } catch (err) {
      log.warn(`${channel} local chat lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (companionId) {
    try {
      listed.push(...await locallyUsedCompanionImChats(channel, botId, companionId));
    } catch (err) {
      log.warn(`${channel} companion chat lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (source.companionBotIdForChat) {
    const delegated = new Set(listed.map((chat) => companionIdForChat(channel, source, chat.chatId, connectionId)));
    delegated.delete(companionId);
    for (const id of delegated) await ensureImChatMembersSeeded(channel, botId, id, options.assertWriter);
  }

  const storedPrimary = new Map(listImChatSettings(channel, primarySettingsBotId).map((entry) => [entry.chatId, entry.settings]));
  const storedForChat = (chatId: string): StoredImChatSettings | null => {
    const key = settingsKeyForChat(channel, source, botId, chatId, connectionId);
    return key === primarySettingsBotId ? storedPrimary.get(chatId) ?? null : readImChatSettings(channel, key, chatId);
  };
  const channelDir = !connectionId && !companionId && channel !== 'imessage'
    ? readPersonalChannelChoice(channel).projectDir
    : null;
  const boundDirs = new Set<string>(channelDir ? [channelDir] : []);
  for (const settings of storedPrimary.values()) {
    if (settings.projectDir) boundDirs.add(settings.projectDir);
  }
  for (const chat of listed) {
    const dir = storedForChat(chat.chatId)?.projectDir;
    if (dir) boundDirs.add(dir);
  }
  const configs = options.summary ? new Map<string, ProjectConfig>() : await projectConfigs(projects, boundDirs);
  let binding: string | null | undefined;
  const readBinding = () => binding === undefined ? (binding = source.memberAccessBinding?.() ?? null) : binding;
  const chats: ImChatSettingsView[] = [
    viewOf(
      channel,
      source,
      botId,
      { chatId: IM_CHAT_DM_KEY, name: null, avatarUrl: null, kind: 'group' },
      storedPrimary.get(IM_CHAT_DM_KEY) ?? null,
      projects,
      configs,
      connectionId,
    ),
  ];
  const seen = new Map<string, number>([[IM_CHAT_DM_KEY, 0]]);
  const defaultKind = channel === 'discord' ? 'channel' as const : 'group' as const;
  for (const chat of listed) {
    const index = seen.get(chat.chatId);
    if (index !== undefined) {
      if (!chats[index].name && chat.name) chats[index] = { ...chats[index], name: chat.name };
      continue;
    }
    seen.set(chat.chatId, chats.length);
    chats.push(viewOf(channel, source, botId, chat, storedForChat(chat.chatId), projects, configs, connectionId, readBinding));
  }
  for (const [chatId, settings] of storedPrimary) {
    if (seen.has(chatId)) continue;
    seen.set(chatId, chats.length);
    chats.push(viewOf(
      channel,
      source,
      botId,
      { chatId, name: channel === 'wecom' ? null : settings.name, avatarUrl: null, kind: defaultKind },
      settings,
      projects,
      configs,
      connectionId,
      readBinding,
    ));
  }
  if (!connectionId && primarySettingsBotId !== botId) {
    for (const { chatId, settings } of listImChatSettings(channel, botId)) {
      if (seen.has(chatId)) continue;
      seen.set(chatId, chats.length);
      chats.push(viewOf(
        channel,
        source,
        botId,
        { chatId, name: channel === 'wecom' ? null : settings.name, avatarUrl: null, kind: defaultKind },
        storedForChat(chatId),
        projects,
        configs,
        connectionId,
        readBinding,
      ));
    }
  }
  return {
    channel,
    connected,
    source: listSource,
    listError,
    chats,
    projects: publicProjects,
    channelProject: channelProjectOf(channel, projects, configs, companionId, connectionId),
    ...(companionDefaults !== null || companionId ? { companionDefaults } : {}),
  };
}

export class ImChatSettingsError extends Error {
  constructor(readonly reason: 'not-configured' | 'project-unavailable') {
    super(reason === 'not-configured' ? 'bot is not configured' : 'project is no longer available');
  }
}

export async function saveImChatSettings(
  channel: ImChatSettingsChannel,
  chatId: string,
  patch: ImChatSettingsPatch,
  name: string | null,
  beforeWrite: () => void = () => {},
  connectionId: string | null = null,
): Promise<ImChatSettingsView> {
  const source = resolveImChatSource(channel, connectionId);
  const botId = source?.botId() ?? null;
  if (!botId) throw new ImChatSettingsError('not-configured');
  const settingsBotId = settingsKeyForChat(channel, source, botId, chatId, connectionId);
  const dm = chatId === IM_CHAT_DM_KEY;
  const bindMembers = channel === 'feishu' && !dm && !connectionId && settingsBotId === botId &&
    patch.memberPermission === 'all';
  let binding = bindMembers ? source?.memberAccessBinding?.() : undefined;
  if (binding === null) throw new ImChatSettingsError('not-configured');
  const projects = await projectOptions();
  const update: ImChatSettingsUpdate = {};
  if (patch.receiveTopicVideos !== undefined) {
    if (channel !== 'feishu' || dm) {
      throw new Error('IM_CHAT_SETTINGS_INVALID');
    }
    update.receiveTopicVideos = patch.receiveTopicVideos;
  }
  if (patch.projectToken !== undefined) {
    if (patch.projectToken === null) update.projectDir = null;
    else {
      const project = projects.find((option) => option.token === patch.projectToken);
      if (!project) throw new ImChatSettingsError('project-unavailable');
      update.projectDir = project.dir;
    }
  }
  if (patch.route !== undefined) update.route = patch.route;
  if (patch.inheritedEffort !== undefined) {
    if (patch.route !== null || !companionIdForChat(channel, source, chatId, connectionId)) {
      throw new Error('IM_CHAT_SETTINGS_INVALID');
    }
    update.inheritedEffort = patch.inheritedEffort;
  }
  if (patch.permissionMode !== undefined) update.permissionMode = patch.permissionMode;
  if (dm && (patch.members !== undefined || patch.memberLimit !== undefined || patch.memberPermission !== undefined || patch.groupActivation !== undefined)) {
    throw new Error('IM_CHAT_SETTINGS_INVALID');
  }
  if (patch.groupActivation !== undefined && !source?.groupActivation) {
    throw new Error('IM_CHAT_SETTINGS_INVALID');
  }
  const previousStored = readImChatSettings(channel, settingsBotId, chatId);
  const currentlyAllowed = resolveMembersState(channel, source, settingsBotId, botId, chatId, previousStored, connectionId);
  const nextMembersAllowed = patch.members !== undefined ? patch.members : currentlyAllowed;
  if (patch.memberPermission === 'all' && !nextMembersAllowed) {
    throw new Error('IM_CHAT_SETTINGS_INVALID');
  }
  const platformMembers = patch.members !== undefined ? source?.members : undefined;
  if (patch.members !== undefined) {
    if (connectionId || settingsBotId !== botId) {
      update.members = patch.members;
      if (patch.members === false) update.memberPermission = null;
    } else if (platformMembers) {
      if (previousStored?.members !== null && previousStored?.members !== undefined) update.members = null;
      if (patch.members === false && previousStored?.memberPermission) update.memberPermission = null;
      update.membersPaused = false;
    } else {
      update.members = patch.members;
      if (patch.members === false) update.memberPermission = null;
    }
  }
  if (patch.memberPermission !== undefined) {
    update.memberPermission = patch.memberPermission === 'all' ? 'all' : null;
  }
  if (patch.memberLimit !== undefined) {
    update.memberLimit = patch.memberLimit;
    update.membersPaused = false;
  }
  const checkBinding = () => {
    beforeWrite();
    const liveSource = resolveImChatSource(channel, connectionId);
    if (liveSource?.botId() !== botId || settingsKeyForChat(channel, liveSource, botId, chatId, connectionId) !== settingsBotId ||
        (binding && liveSource.memberAccessBinding?.() !== binding)) {
      throw new ImChatSettingsError('not-configured');
    }
  };
  checkBinding();
  if (binding) {
    binding = source?.memberAccessBinding?.(true);
    if (!binding) throw new ImChatSettingsError('not-configured');
    const group = memberGroupBinding(binding, chatId);
    if (previousStored?.memberFullAccessGrant?.split('.')[0] !== group) {
      update.memberFullAccessGrant = group + '.' + randomBytes(16).toString('hex');
    }
  }
  if (platformMembers) {
    if (!connectionId && settingsBotId !== botId) {
      if (patch.members === true) {
        if (!platformMembers.get(chatId) && readImChatSettings(channel, botId, chatId)?.members == null) {
          writeImChatSettings(channel, botId, chatId, { members: false }, name, undefined, checkBinding);
        }
        checkBinding();
        if (!platformMembers.set(chatId, true, name)) throw new Error('IM_CHAT_MEMBERS_NOT_SAVED');
      }
    } else {
      checkBinding();
      if (!platformMembers.set(chatId, patch.members!, name)) throw new Error('IM_CHAT_MEMBERS_NOT_SAVED');
    }
  }
  if (patch.groupActivation !== undefined && source?.groupActivation) {
    checkBinding();
    await source.groupActivation.set(chatId, patch.groupActivation);
  }
  let membersOffFor: string[] = [];
  if (patch.members === false && source?.recordedCompanions) {
    const { revision } = source.recordedCompanions(chatId);
    const companionIds = await allCompanionIds();
    const recorded = source.recordedCompanions(chatId);
    if (recorded.revision !== revision) throw new ImChatSettingsError('not-configured');
    membersOffFor = [...new Set([...recorded.botIds, ...companionIds])].map((id) => imCompanionSettingsKey(botId, id));
  }
  const saved = Object.keys(update).length
    ? writeImChatSettings(channel, settingsBotId, chatId, update, name, undefined, checkBinding, membersOffFor)
    : readImChatSettings(channel, settingsBotId, chatId);
  if (patch.members !== undefined || patch.memberLimit !== undefined) {
    resetImChatMemberStreak(channel, settingsBotId, chatId);
  }
  const configs = await projectConfigs(projects, new Set(saved?.projectDir ? [saved.projectDir] : []));
  const kind = channel === 'discord' ? 'channel' as const : 'group' as const;
  return viewOf(
    channel,
    source,
    botId,
    { chatId, name, avatarUrl: source?.cachedAvatar?.(botId, chatId) ?? null, kind },
    saved ?? null,
    projects,
    configs,
    connectionId,
  );
}

export async function resumeImChatMembers(
  channel: ImChatSettingsChannel,
  chatId: string,
  name: string | null,
  beforeWrite: () => void = () => {},
  connectionId: string | null = null,
): Promise<ImChatSettingsView> {
  const source = resolveImChatSource(channel, connectionId);
  const botId = source?.botId() ?? null;
  if (!botId) throw new ImChatSettingsError('not-configured');
  const settingsBotId = settingsKeyForChat(channel, source, botId, chatId, connectionId);
  const checkBinding = () => {
    beforeWrite();
    const liveSource = resolveImChatSource(channel, connectionId);
    if (liveSource?.botId() !== botId || settingsKeyForChat(channel, liveSource, botId, chatId, connectionId) !== settingsBotId) {
      throw new ImChatSettingsError('not-configured');
    }
  };
  checkBinding();
  const saved = writeImChatSettings(channel, settingsBotId, chatId, { membersPaused: false }, name, undefined, checkBinding);
  resetImChatMemberStreak(channel, settingsBotId, chatId);
  const projects = await projectOptions();
  const configs = await projectConfigs(projects, new Set(saved?.projectDir ? [saved.projectDir] : []));
  const kind = channel === 'discord' ? 'channel' as const : 'group' as const;
  return viewOf(
    channel,
    source,
    botId,
    { chatId, name, avatarUrl: source?.cachedAvatar?.(botId, chatId) ?? null, kind },
    saved ?? null,
    projects,
    configs,
    connectionId,
  );
}
