import { randomBytes } from 'node:crypto';
import { memberGroupBinding } from '../feishu/memberAccessCore.js';
import {
  IM_CHAT_DM_KEY,
  IM_CHAT_MEMBER_BREAKER_LIMIT,
  type ImChatListSource,
  type ImChatSettingsChannel,
  type ImChatSettingsList,
  type ImChatSettingsPatch,
  type ImChatSettingsView,
} from '../../../shared/imChatSettings.js';
import type { ImDefaultPermissionMode } from '../../../shared/imDefaultSettings.js';
import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';
import { createLogger } from '../../logger.js';
import { listImProjectProviders, resolveImProjectRoute } from './chatOverrides.js';
import { imChatSource, locallyUsedImChats, type ImChatEntry } from './chatSources.js';
import {
  imChatMembersAllowed,
  listImChatSettings,
  readImChatSettings,
  writeImChatSettings,
  type ImChatSettingsUpdate,
  type StoredImChatSettings,
} from './chatSettingsStore.js';
import { listProjectsForControl } from './controlProjects.js';
import { ensureImChatMembersSeeded, imChatMemberSettingsBotId, imCompanionChatSettingsBotId, resetImChatMemberStreak } from './guestGate.js';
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

function memberAccessView(
  channel: ImChatSettingsChannel, chatId: string, settings: StoredImChatSettings | null,
  readBinding = () => imChatSource(channel)?.memberAccessBinding?.(),
) {
  if (channel !== 'feishu' || !/^oc_[\w-]+$/.test(chatId) ||
      settings?.permissionMode !== 'bypassPermissions' || !settings.members) return;
  const binding = readBinding();
  const grant = settings.memberFullAccessGrant;
  if (!binding) return grant ? { enabled: true, binding: memberGroupBinding(grant, chatId) } : undefined;
  const group = memberGroupBinding(binding, chatId);
  return {
    enabled: grant?.split('.')[0] === group,
    binding: memberGroupBinding(group, grant ?? ''),
  };
}

function viewOf(
  channel: ImChatSettingsChannel,
  botId: string,
  chat: ImChatEntry,
  stored: StoredImChatSettings | null,
  projects: ProjectOption[],
  configs: ReadonlyMap<string, ProjectConfig>,
  readBinding?: () => string | null | undefined,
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
  const companionBotId = dm ? botId : imCompanionChatSettingsBotId(channel, botId);
  const memberBotId = imChatMemberSettingsBotId(channel, botId);
  const members = !dm && (imChatSource(channel)?.members?.get(chat.chatId) ?? imChatMembersAllowed(channel, memberBotId, chat.chatId));
  const memberFullAccess = memberBotId === botId && companionBotId === botId && members
    ? memberAccessView(channel, chat.chatId, stored, readBinding) : undefined;
  const memberSettings = memberBotId === botId ? stored : readImChatSettings(channel, memberBotId, chat.chatId);
  return {
    chatId: chat.chatId,
    kind: dm ? 'dm' : chat.kind,
    name: dm ? null : chat.name ?? (channel === 'wecom' ? null : stored?.name ?? null),
    avatarUrl: chat.avatarUrl,
    project,
    route: stored?.route ?? null,
    permissionMode: (companionBotId === botId ? stored : readImChatSettings(channel, companionBotId, chat.chatId))?.permissionMode ?? null,
    members,
    ...(memberFullAccess ? { memberFullAccess } : {}),
    ...(channel === 'feishu' && !dm && companionBotId === botId ? { receiveTopicVideos: stored?.receiveTopicVideos === true } : {}),
    membersPaused: members && memberSettings?.membersPaused === true,
    memberLimit: memberSettings?.memberLimit ?? IM_CHAT_MEMBER_BREAKER_LIMIT,
  };
}

function channelProjectOf(
  channel: ImChatSettingsChannel,
  projects: readonly ProjectOption[],
  configs: ReadonlyMap<string, ProjectConfig>,
): ImChatSettingsList['channelProject'] {
  const dir = readPersonalChannelChoice(channel).projectDir;
  if (!dir) return null;
  const match = projects.find((option) => option.dir === dir);
  return match
    ? { name: match.name, available: true, config: configs.get(match.dir) ?? null }
    : { name: dir.split('/').filter(Boolean).pop() ?? '', available: false, config: null };
}

export async function listImChatSettingsForUi(
  channel: ImChatSettingsChannel,
  options: { refresh?: boolean; summary?: boolean } = {},
): Promise<ImChatSettingsList> {
  const projects = await projectOptions();
  const publicProjects = projects.map(({ token, name, permissionMode }) => ({ token, name, permissionMode }));
  const source = imChatSource(channel);
  const botId = source?.botId() ?? null;
  if (!source || !botId) {
    return {
      channel, connected: false, source: 'local', listError: null, chats: [], projects: publicProjects,
      channelProject: channelProjectOf(channel, projects, new Map()),
    };
  }
  await ensureImChatMembersSeeded(channel, botId);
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
  try {
    listed.push(...await locallyUsedImChats(channel, botId));
  } catch (err) {
    log.warn(`${channel} local chat lookup failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const stored = new Map(listImChatSettings(channel, botId).map((entry) => [entry.chatId, entry.settings]));
  const channelDir = readPersonalChannelChoice(channel).projectDir;
  const boundDirs = new Set([
    ...[...stored.values()].flatMap((settings) => (settings.projectDir ? [settings.projectDir] : [])),
    ...(channelDir ? [channelDir] : []),
  ]);
  const configs = options.summary ? new Map<string, ProjectConfig>() : await projectConfigs(projects, boundDirs);
  let binding: string | null | undefined;
  const readBinding = () => binding === undefined ? (binding = source.memberAccessBinding?.() ?? null) : binding;
  const chats: ImChatSettingsView[] = [
    viewOf(channel, botId, { chatId: IM_CHAT_DM_KEY, name: null, avatarUrl: null, kind: 'group' },
      stored.get(IM_CHAT_DM_KEY) ?? null, projects, configs),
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
    chats.push(viewOf(channel, botId, chat, stored.get(chat.chatId) ?? null, projects, configs, readBinding));
  }
  const companionBotId = imCompanionChatSettingsBotId(channel, botId);
  const configured = new Map(stored);
  if (companionBotId !== botId) {
    for (const { chatId, settings } of listImChatSettings(channel, companionBotId)) {
      if (!configured.has(chatId)) configured.set(chatId, settings);
    }
  }
  for (const [chatId, settings] of configured) {
    if (seen.has(chatId)) continue;
    chats.push(viewOf(channel, botId, { chatId, name: channel === 'wecom' ? null : settings.name, avatarUrl: null, kind: defaultKind },
      stored.get(chatId) ?? null, projects, configs, readBinding));
  }
  return {
    channel, connected, source: listSource, listError, chats, projects: publicProjects,
    channelProject: channelProjectOf(channel, projects, configs),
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
): Promise<ImChatSettingsView> {
  const source = imChatSource(channel);
  const botId = source?.botId() ?? null;
  if (!botId) throw new ImChatSettingsError('not-configured');
  const companionBotId = imCompanionChatSettingsBotId(channel, botId);
  const memberBotId = imChatMemberSettingsBotId(channel, botId);
  const projects = await projectOptions();
  const update: ImChatSettingsUpdate = {};
  if (patch.memberFullAccess !== undefined) {
    beforeWrite();
    const choice = patch.memberFullAccess;
    const view = memberAccessView(channel, chatId, readImChatSettings(channel, botId, chatId));
    if (Object.keys(patch).length !== 1 || !view || companionBotId !== botId || memberBotId !== botId ||
        view.binding !== choice.binding || view.enabled === choice.enabled || source !== imChatSource(channel) ||
        source?.botId() !== botId) throw new Error('IM_CHAT_SETTINGS_INVALID');
    if (choice.enabled) {
      const binding = source.memberAccessBinding?.(true);
      if (!binding) throw new Error('IM_CHAT_SETTINGS_INVALID');
      update.memberFullAccessGrant = memberGroupBinding(binding, chatId) + '.' + randomBytes(16).toString('hex');
    } else {
      update.memberFullAccessGrant = null;
    }
  }
  if (patch.receiveTopicVideos !== undefined) {
    if (channel !== 'feishu' || chatId === IM_CHAT_DM_KEY || companionBotId !== botId) {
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
  const companionUpdate: ImChatSettingsUpdate = {};
  if (patch.permissionMode !== undefined) {
    if (chatId !== IM_CHAT_DM_KEY && companionBotId !== botId) {
      if (patch.permissionMode !== null && patch.permissionMode !== 'ask' && patch.permissionMode !== 'auto') {
        throw new Error('IM_CHAT_SETTINGS_INVALID');
      }
      companionUpdate.permissionMode = patch.permissionMode;
    } else {
      update.permissionMode = patch.permissionMode;
    }
  }
  if (chatId === IM_CHAT_DM_KEY && (patch.members !== undefined || patch.memberLimit !== undefined)) throw new Error('IM_CHAT_SETTINGS_INVALID');
  const platformMembers = patch.members !== undefined ? source?.members : undefined;
  if (patch.members !== undefined) {
    if (memberBotId !== botId) companionUpdate.members = patch.members;
    else if (platformMembers) update.membersPaused = false;
    else update.members = patch.members;
  }
  if (patch.memberLimit !== undefined) {
    const target = memberBotId === botId ? update : companionUpdate;
    target.memberLimit = patch.memberLimit;
    target.membersPaused = false;
  }
  beforeWrite();
  if (source?.botId() !== botId || imCompanionChatSettingsBotId(channel, botId) !== companionBotId) {
    throw new ImChatSettingsError('not-configured');
  }
  if (Object.keys(companionUpdate).length) {
    writeImChatSettings(channel, companionBotId, chatId, companionUpdate, name, undefined, beforeWrite);
  }
  if (platformMembers) {
    beforeWrite();
    if (!platformMembers.set(chatId, patch.members!, name)) throw new Error('IM_CHAT_MEMBERS_NOT_SAVED');
  }
  const saved = Object.keys(update).length
    ? writeImChatSettings(channel, botId, chatId, update, name, undefined, beforeWrite)
    : readImChatSettings(channel, botId, chatId);
  if (patch.members !== undefined || patch.memberLimit !== undefined) resetImChatMemberStreak(channel, memberBotId, chatId);
  const configs = await projectConfigs(projects, new Set(saved?.projectDir ? [saved.projectDir] : []));
  const kind = channel === 'discord' ? 'channel' as const : 'group' as const;
  return viewOf(channel, botId, { chatId, name, avatarUrl: source?.cachedAvatar?.(botId, chatId) ?? null, kind },
    saved ?? null, projects, configs);
}

export async function resumeImChatMembers(
  channel: ImChatSettingsChannel,
  chatId: string,
  name: string | null,
  beforeWrite: () => void = () => {},
): Promise<ImChatSettingsView> {
  const source = imChatSource(channel);
  const botId = source?.botId() ?? null;
  if (!botId) throw new ImChatSettingsError('not-configured');
  beforeWrite();
  const memberBotId = imChatMemberSettingsBotId(channel, botId);
  const memberSettings = writeImChatSettings(channel, memberBotId, chatId, { membersPaused: false }, name, undefined, beforeWrite);
  const saved = memberBotId === botId ? memberSettings : readImChatSettings(channel, botId, chatId);
  resetImChatMemberStreak(channel, memberBotId, chatId);
  const projects = await projectOptions();
  const configs = await projectConfigs(projects, new Set(saved?.projectDir ? [saved.projectDir] : []));
  const kind = channel === 'discord' ? 'channel' as const : 'group' as const;
  return viewOf(channel, botId, { chatId, name, avatarUrl: source?.cachedAvatar?.(botId, chatId) ?? null, kind },
    saved ?? null, projects, configs);
}
