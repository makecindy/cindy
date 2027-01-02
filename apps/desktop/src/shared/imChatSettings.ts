import {
  isImDefaultAgentKind,
  isImDefaultEffort,
  isImDefaultPermissionMode,
  isImDefaultPluginEngineEffort,
  type ImDefaultAgentKind,
  type ImDefaultEffort,
  type ImDefaultPermissionMode,
} from './imDefaultSettings.js';
import { pluginEngineKeyFromProviderId } from './pluginEngines.js';

export const IM_CHAT_SETTINGS_CHANNELS = ['feishu', 'telegram', 'discord', 'dingtalk', 'wecom', 'imessage'] as const;
export type ImChatSettingsChannel = (typeof IM_CHAT_SETTINGS_CHANNELS)[number];

export function isImChatSettingsChannel(value: unknown): value is ImChatSettingsChannel {
  return typeof value === 'string' && (IM_CHAT_SETTINGS_CHANNELS as readonly string[]).includes(value);
}

export const IM_CHAT_LEGACY_MEMBER_CHANNELS: readonly ImChatSettingsChannel[] = ['dingtalk'];

export const IM_CHAT_LEGACY_COMPANION_MEMBER_CHANNELS: readonly ImChatSettingsChannel[] = ['dingtalk', 'feishu', 'imessage'];

export const IM_CHAT_COMPANION_MEMBER_GATE_INTRODUCED_AT = Date.UTC(2026, 11, 31, 14, 35, 56);

export const IM_CHAT_TRANSPORT_MEMBER_CHANNELS: readonly ImChatSettingsChannel[] = ['telegram'];

export const IM_CHAT_MEMBER_PERMISSIONS = ['default', 'all'] as const;
export type ImChatMemberPermission = (typeof IM_CHAT_MEMBER_PERMISSIONS)[number];

export function isImChatMemberPermission(value: unknown): value is ImChatMemberPermission {
  return value === 'default' || value === 'all';
}

export const IM_CHAT_GROUP_ACTIVATIONS = ['mention', 'always'] as const;
export type ImChatGroupActivation = (typeof IM_CHAT_GROUP_ACTIVATIONS)[number];

export function isImChatGroupActivation(value: unknown): value is ImChatGroupActivation {
  return value === 'mention' || value === 'always';
}

export const IM_CHAT_MEMBER_BREAKER_LIMIT = 10;
export const IM_CHAT_MEMBER_QUEUE_LIMIT = 5;
export const IM_CHAT_MEMBER_UNLIMITED = 0;
export const IM_CHAT_MEMBER_LIMITS = [IM_CHAT_MEMBER_BREAKER_LIMIT, 30, 50, 100, IM_CHAT_MEMBER_UNLIMITED] as const;
export type ImChatMemberLimit = (typeof IM_CHAT_MEMBER_LIMITS)[number];

export function isImChatMemberLimit(value: unknown): value is ImChatMemberLimit {
  return typeof value === 'number' && (IM_CHAT_MEMBER_LIMITS as readonly number[]).includes(value);
}

export interface ImChatRoute {
  agentKind: ImDefaultAgentKind;
  model: string;
  providerId: string | null;
  agentDeviceId: string | null;
  effort: ImDefaultEffort | '';
  modelGroup?: string | null;
}

export interface ImChatCompanionDefaults {
  botId: string;
  name: string;
  route: ImChatRoute | null;
  permissionMode: ImDefaultPermissionMode;
}

export interface ImChatSettingsView {
  chatId: string;
  kind: 'group' | 'channel' | 'dm';
  name: string | null;
  avatarUrl: string | null;
  project: {
    token: string;
    name: string;
    available: boolean;
    config: { route: ImChatRoute | null; permissionMode: ImDefaultPermissionMode | null } | null;
  } | null;
  route: ImChatRoute | null;
  inheritedEffort?: ImDefaultEffort;
  permissionMode: ImDefaultPermissionMode | null;
  members: boolean;
  memberPermission?: ImChatMemberPermission;
  membersPaused: boolean;
  memberLimit?: ImChatMemberLimit;
  groupActivation?: ImChatGroupActivation;
  receiveTopicVideos?: boolean;
}

export type ImChatListSource = 'remote' | 'local';

export interface ImChatSettingsList {
  channel: ImChatSettingsChannel;
  connected: boolean;
  source: ImChatListSource;
  listError: 'permission' | 'unavailable' | null;
  chats: ImChatSettingsView[];
  projects: Array<{ token: string; name: string; permissionMode: ImDefaultPermissionMode | null }>;
  channelProject: {
    name: string;
    available: boolean;
    config: { route: ImChatRoute | null; permissionMode: ImDefaultPermissionMode | null } | null;
  } | null;
  companionDefaults?: ImChatCompanionDefaults | null;
}

export interface ImChatSettingsPatch {
  projectToken?: string | null;
  route?: ImChatRoute | null;
  inheritedEffort?: ImDefaultEffort;
  permissionMode?: ImDefaultPermissionMode | null;
  members?: boolean;
  memberPermission?: ImChatMemberPermission;
  memberLimit?: ImChatMemberLimit;
  groupActivation?: ImChatGroupActivation;
  receiveTopicVideos?: boolean;
}

const TOKEN_RE = /^[0-9a-f]{24}$/;
const MAX_ID_LENGTH = 256;
const MAX_AVATAR_URL_LENGTH = 2048;
const SNOWFLAKE = '\\d{1,25}';
const CHAT_ID_RES: Record<ImChatSettingsChannel, RegExp> = {
  feishu: /^oc_[A-Za-z0-9_-]{1,128}$/,
  telegram: /^-\d{1,20}$/,
  discord: new RegExp(`^${SNOWFLAKE}/${SNOWFLAKE}$`),
  dingtalk: /^[^\s\u0000-\u001f\u007f]{1,256}$/,
  wecom: /^[^\s\u0000-\u001f\u007f]{1,256}$/,
  imessage: /^(?:iMessage|any);\+;[^\r\n]{1,480}$/,
};

export function isImChatId(channel: ImChatSettingsChannel, value: unknown): value is string {
  return typeof value === 'string' && CHAT_ID_RES[channel].test(value);
}

export const IM_CHAT_DM_KEY = '@dm';

export function isImChatSettingsKey(channel: ImChatSettingsChannel, value: unknown): value is string {
  return value === IM_CHAT_DM_KEY || isImChatId(channel, value);
}

const PERMISSION_ORDER: readonly string[] = ['ask', 'default', 'plan', 'acceptEdits', 'auto', 'bypassPermissions'];

export function isWiderPermissionMode(next: string, current: string): boolean {
  const nextRank = PERMISSION_ORDER.indexOf(next);
  const currentRank = PERMISSION_ORDER.indexOf(current);
  if (nextRank === -1) return next !== current;
  return currentRank !== -1 && nextRank > currentRank;
}

export function safeImAvatarUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > MAX_AVATAR_URL_LENGTH) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function optionalId(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length <= MAX_ID_LENGTH ? trimmed : undefined;
}

export function parseImChatRoute(value: unknown): ImChatRoute | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!isImDefaultAgentKind(raw.agentKind)) return null;
  const effortValid = raw.agentKind === 'acp'
    ? isImDefaultPluginEngineEffort(raw.effort)
    : isImDefaultEffort(raw.effort);
  if (!effortValid) return null;
  if (typeof raw.model !== 'string') return null;
  const model = raw.model.trim();
  if (!model || model.length > MAX_ID_LENGTH) return null;
  const providerId = optionalId(raw.providerId ?? null);
  const agentDeviceId = optionalId(raw.agentDeviceId ?? null);
  const modelGroup = optionalId(raw.modelGroup ?? null);
  if (providerId === undefined || agentDeviceId === undefined || modelGroup === undefined) return null;
  if (raw.agentKind === 'acp' && !pluginEngineKeyFromProviderId(providerId)) return null;
  return {
    agentKind: raw.agentKind,
    model,
    providerId,
    agentDeviceId,
    effort: raw.effort as ImDefaultEffort | '',
    ...(modelGroup ? { modelGroup } : {}),
  };
}

export function parseImChatSettingsPatch(value: unknown): ImChatSettingsPatch {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('IM_CHAT_SETTINGS_INVALID');
  }
  const raw = value as Record<string, unknown>;
  const patch: ImChatSettingsPatch = {};
  if ('projectToken' in raw) {
    if (raw.projectToken === null) patch.projectToken = null;
    else if (typeof raw.projectToken === 'string' && TOKEN_RE.test(raw.projectToken)) {
      patch.projectToken = raw.projectToken;
    } else throw new Error('IM_CHAT_SETTINGS_INVALID');
  }
  if ('route' in raw) {
    if (raw.route === null) patch.route = null;
    else {
      const route = parseImChatRoute(raw.route);
      if (!route) throw new Error('IM_CHAT_SETTINGS_INVALID');
      patch.route = route;
    }
  }
  if ('inheritedEffort' in raw) {
    if (patch.route !== null || !isImDefaultEffort(raw.inheritedEffort)) throw new Error('IM_CHAT_SETTINGS_INVALID');
    patch.inheritedEffort = raw.inheritedEffort;
  }
  if ('permissionMode' in raw) {
    if (raw.permissionMode === null) patch.permissionMode = null;
    else if (isImDefaultPermissionMode(raw.permissionMode)) patch.permissionMode = raw.permissionMode;
    else throw new Error('IM_CHAT_SETTINGS_INVALID');
  }
  if ('members' in raw) {
    if (typeof raw.members !== 'boolean') throw new Error('IM_CHAT_SETTINGS_INVALID');
    patch.members = raw.members;
  }
  if ('memberPermission' in raw) {
    if (!isImChatMemberPermission(raw.memberPermission)) throw new Error('IM_CHAT_SETTINGS_INVALID');
    patch.memberPermission = raw.memberPermission;
  }
  if ('receiveTopicVideos' in raw) {
    if (typeof raw.receiveTopicVideos !== 'boolean') throw new Error('IM_CHAT_SETTINGS_INVALID');
    patch.receiveTopicVideos = raw.receiveTopicVideos;
  }
  if ('memberLimit' in raw) {
    if (!isImChatMemberLimit(raw.memberLimit)) throw new Error('IM_CHAT_SETTINGS_INVALID');
    patch.memberLimit = raw.memberLimit;
  }
  if ('groupActivation' in raw) {
    if (!isImChatGroupActivation(raw.groupActivation)) throw new Error('IM_CHAT_SETTINGS_INVALID');
    patch.groupActivation = raw.groupActivation;
  }
  return patch;
}
