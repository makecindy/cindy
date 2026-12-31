import { AsyncLocalStorage } from 'node:async_hooks';
import { readImDefaults as readImDefaultSettings } from './runtimePorts.js';
import type { PermissionMode } from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';

import type { BotModelRoute } from '../../../shared/botModelChain.js';
import {
  IM_CHAT_DM_KEY,
  isImChatSettingsChannel,
  type ImChatRoute,
  type ImChatSettingsChannel,
} from '../../../shared/imChatSettings.js';
import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';
import { createLogger } from '../../logger.js';
import { imChatIdOfLane, imChatSettingsKeyOfLane } from './chatLanes.js';
import {
  listImChatSettings,
  readImChatSettings,
  type StoredImChatSettings,
} from './chatSettingsStore.js';
import { imCompanionSettingsKey } from './guestGate.js';
import {
  getImProjectPorts,
  imProjectDefaultsForDir,
  imProjectRouteOf,
  liveImProjectDir,
} from './imProjectPorts.js';
import type { ImLaneProjectDefaults, ImLaneRouteOverride, ImSessionNamespace } from './types.js';

const log = createLogger('im/chat-overrides');
const companionImDmRouteOverride = new AsyncLocalStorage<ImChatRoute | null>();

export function withCompanionImDmRouteOverride<T>(
  route: ImChatRoute | null,
  run: () => Promise<T>,
): Promise<T> {
  if (!route) return run();
  return companionImDmRouteOverride.run(route, run);
}

export function currentCompanionImDmRouteOverride(): ImChatRoute | null {
  return companionImDmRouteOverride.getStore() ?? null;
}

function imChatRouteToBotModelRoute(route: ImChatRoute): BotModelRoute {
  return {
    harness: route.agentKind === 'claude-code' ? 'claude' : route.agentKind,
    model: route.model,
    providerId: route.providerId,
    agentDeviceId: route.agentDeviceId,
    effort: route.effort,
    fastMode: false,
    ...(route.modelGroup ? { modelGroup: route.modelGroup } : {}),
  };
}

function parseCompanionImRouteKey(
  routeKey: string | null | undefined,
): { channel: ImChatSettingsChannel; botContextId: string; chatId: string } | null {
  if (!routeKey) return null;
  const match = /^im:([a-z]+):/.exec(routeKey);
  if (!match || !isImChatSettingsChannel(match[1])) return null;
  const channel = match[1];
  const rest = routeKey.slice(match[0].length);
  const groupMarker = rest.indexOf(':g:');
  if (groupMarker <= 0) return null;
  const botContextId = rest.slice(0, groupMarker);
  const groupPart = rest.slice(groupMarker + 3);
  const topicMarker = groupPart.indexOf(':t:');
  const chatId = topicMarker >= 0 ? groupPart.slice(0, topicMarker) : groupPart;
  if (!chatId) return null;
  return { channel, botContextId, chatId };
}

function readCompanionImChatEntryForLane(
  botId: string,
  routeKey: string | null | undefined,
): StoredImChatSettings | null {
  const parsed = parseCompanionImRouteKey(routeKey);
  if (!parsed) return null;
  const settingsBotId = imCompanionSettingsKey(parsed.botContextId, botId);
  const direct = readImChatSettings(parsed.channel, settingsBotId, parsed.chatId);
  if (direct) return direct;
  if (parsed.channel === 'discord' && !parsed.chatId.includes('/')) {
    const suffix = `/${parsed.chatId}`;
    return listImChatSettings('discord', settingsBotId).find((item) => item.chatId.endsWith(suffix))?.settings ?? null;
  }
  return null;
}

export function readCompanionImChatModelOverride(
  botId: string,
  role: string,
  routeKey: string | null | undefined,
): BotModelRoute | null {
  if (role === 'canonical') {
    const dmRoute = currentCompanionImDmRouteOverride();
    return dmRoute ? imChatRouteToBotModelRoute(dmRoute) : null;
  }
  if (role !== 'channel') return null;
  const route = readCompanionImChatEntryForLane(botId, routeKey)?.route;
  return route ? imChatRouteToBotModelRoute(route) : null;
}

export async function readCompanionImChatProjectDir(
  botId: string,
  routeKey: string | null | undefined,
): Promise<string | null> {
  const projectDir = readCompanionImChatEntryForLane(botId, routeKey)?.projectDir;
  if (!projectDir) return null;
  return (await liveImProjectDir(projectDir, `companion group ...${routeKey?.slice(-6) ?? ''}`)) ?? null;
}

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
  const override = botId && chatId ? readImChatSettings(channel, botId, chatId)?.permissionMode : null;
  return override ?? projectPermissionMode ?? (channel === 'feishu' ? readImDefaultSettings('feishu').groupPermissionMode : null);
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
    (mode) => readImChatSettings(channel, botId, chatId)?.permissionMode ?? mode
      ?? (channel === 'feishu' && chatId !== IM_CHAT_DM_KEY
        ? readImDefaultSettings('feishu').groupPermissionMode
        : readImDefaultSettings(channel).permissionMode));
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
    if (!chatId) return own ?? readImChatSettings(channel, botId, IM_CHAT_DM_KEY)?.permissionMode ?? project;
    return readImChatSettings(channel, botId, chatId)?.permissionMode ?? own ?? project;
  };
  return wrapped;
}
