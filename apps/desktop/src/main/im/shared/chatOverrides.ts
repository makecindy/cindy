import { readImDefaults as readImDefaultSettings } from './runtimePorts.js';
import type { PermissionMode } from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';

import { IM_CHAT_DM_KEY, type ImChatRoute, type ImChatSettingsChannel } from '../../../shared/imChatSettings.js';
import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';
import { createLogger } from '../../logger.js';
import { imChatIdOfLane, imChatSettingsKeyOfLane } from './chatLanes.js';
import { readImChatSettings, readImChatSettingsStrict } from './chatSettingsStore.js';
import {
  getImProjectPorts,
  imProjectDefaultsForDir,
  imProjectRouteOf,
  liveImProjectDir,
} from './imProjectPorts.js';
import type { ImLaneProjectDefaults, ImLaneRouteOverride, ImSessionNamespace } from './types.js';

const log = createLogger('im/chat-overrides');

export function imChatRouteOverride(
  channel: ImChatSettingsChannel,
  botId: string,
  userId: string,
): ImLaneRouteOverride | null {
  return readImChatSettings(channel, botId, imChatSettingsKeyOfLane(channel, userId))?.route ?? null;
}

export function imChatPermissionMode(
  channel: ImChatSettingsChannel,
  botId: string | null,
  chatId: string | null,
  projectPermissionMode: PermissionMode | null = null,
): PermissionMode | null {
  if (botId && chatId) {
    const strict = readImChatSettingsStrict(channel, botId, chatId);
    if (strict.status === 'unreadable') return 'ask';
    if (strict.entry?.permissionMode) return strict.entry.permissionMode;
  }
  return projectPermissionMode ?? (channel === 'feishu' ? readImDefaultSettings('feishu').groupPermissionMode : null);
}

export async function resolveImProjectRoute(alias: string, providers?: ProviderView[] | null): Promise<ImChatRoute | null> {
  const ports = getImProjectPorts();
  if (!ports) return null;
  try {
    return imProjectRouteOf(await ports.resolveProject(alias, providers ?? undefined, { dryRun: true }));
  } catch (err) {
    log.warn(`chat project route unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

export async function listImProjectProviders(): Promise<ProviderView[] | null> {
  try {
    return (await getImProjectPorts()?.listProviders()) ?? null;
  } catch {
    return null;
  }
}

export function imChatProjectDefaults(
  channel: ImChatSettingsChannel,
  botId: string,
  userId: string,
  workingDir: string,
): ImLaneProjectDefaults | null {
  const chatId = imChatSettingsKeyOfLane(channel, userId);
  const projectDir = readImChatSettings(channel, botId, chatId)?.projectDir;
  if (!projectDir || normalizeWorkingDirForStorage(workingDir) !== projectDir) return null;
  return imProjectDefaultsForDir(projectDir, `${channel}-group-project`,
    (mode) => {
      const strict = readImChatSettingsStrict(channel, botId, chatId);
      if (strict.status === 'unreadable') return 'ask';
      return strict.entry?.permissionMode ?? mode
        ?? (channel === 'feishu' && chatId !== IM_CHAT_DM_KEY
          ? readImDefaultSettings('feishu').groupPermissionMode
          : readImDefaultSettings(channel).permissionMode);
    });
}

export async function imChatWorkingDir(
  channel: ImChatSettingsChannel,
  botId: string,
  userId: string,
): Promise<string | null | undefined> {
  const groupId = imChatIdOfLane(channel, userId);
  const key = groupId ?? IM_CHAT_DM_KEY;
  const projectDir = readImChatSettings(channel, botId, key)?.projectDir;
  if (!projectDir) return groupId ? null : undefined;
  return liveImProjectDir(projectDir, groupId ? `${channel} group ...${groupId.slice(-6)}` : `${channel} direct messages`);
}

export function withImChatOverrides(
  channel: ImChatSettingsChannel,
  ns: ImSessionNamespace,
  isCompanion: () => boolean,
): ImSessionNamespace {
  if (ns.routeOverrideFor || ns.laneWorkingDirFor || ns.laneProjectDefaultsFor) return ns;
  const ownPermission = ns.permissionModeFor?.bind(ns);
  const wrapped = Object.create(ns) as ImSessionNamespace;
  wrapped.routeOverrideFor = (botId, userId) => (isCompanion() ? null : imChatRouteOverride(channel, botId, userId));
  wrapped.laneWorkingDirFor = async (botId, userId) =>
    (isCompanion() ? undefined : imChatWorkingDir(channel, botId, userId));
  wrapped.laneProjectDefaultsFor = (botId, userId, workingDir) =>
    (isCompanion() ? null : imChatProjectDefaults(channel, botId, userId, workingDir));
  wrapped.permissionModeFor = (userId, projectPermissionMode, botId) => {
    const own = ownPermission?.(userId, projectPermissionMode, botId) ?? null;
    if (isCompanion() || !botId) return own;
    const chatId = imChatIdOfLane(channel, userId);
    const project = projectPermissionMode ?? null;
    const key = chatId ?? IM_CHAT_DM_KEY;
    const strict = readImChatSettingsStrict(channel, botId, key);
    if (strict.status === 'unreadable') return 'ask';
    if (!chatId) return own ?? strict.entry?.permissionMode ?? project;
    return strict.entry?.permissionMode ?? own ?? project;
  };
  return wrapped;
}
