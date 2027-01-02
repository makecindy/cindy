import type { OfficialTelegramStatus } from './hookControlIpc.js';

export const BOT_SETTINGS_ACTION_ID = 'management:settings';
export const BOT_SETTINGS_PROTOCOL_VERSION = 1;

export const BOT_SETTINGS_OPS = [
  'caps',
  'profile.get',
  'profile.update',
  'profile.acceptModelSelection',
  'profile.chooseAvatar',
  'profile.retryInvitation',
  'project.repository',
  'project.retryRepository',
  'lifecycle.run',
  'lifecycle.deleteKeepLocalProject',
  'models.default',
  'models.setDefault',
  'memory.list',
  'memory.read',
  'memory.update',
  'memory.delete',
  'capabilities.catalog',
  'skills.core',
  'skills.read',
  'skills.save',
  'skills.setEnabled',
  'skills.delete',
  'autonomy.get',
  'autonomy.set',
  'autonomy.reset',
  'history.search',
  'routines.list',
  'routines.sources',
  'routines.history',
  'routines.save',
  'routines.saveWithModel',
  'routines.saveWithSessionMode',
  'routines.saveWithDelivery',
  'routines.deliveryTargets',
  'routines.runNow',
  'routines.remove',
  'voice.models',
  'voice.voices',
  'voice.preference',
  'voice.setPreference',
  'channels.im.list',
  'channels.im.remove',
  'channels.im.listGroups',
  'channels.im.setGroupActivation',
  'channels.im.listDiscordChannels',
  'channels.im.setDiscordChannelAccess',
  'channels.im.listLanes',
  'channels.im.resetLane',
  'channels.im.listAdoptable',
  'channels.im.adopt',
  'channels.im.personalDiscord.status',
  'channels.im.personalDiscord.listChannels',
  'channels.im.personalDiscord.setChannelAccess',
  'channels.wechat.get',
  'channels.wechat.setCompanion',
  'channels.wechat.unbind',
  'channels.wechat.cancelAuthorization',
  'channels.x.get',
  'channels.x.setCompanion',
  'groupSettings.list',
  'groupSettings.get',
  'groupSettings.set',
  'groupSettings.resumeGuests',
] as const;
export type BotSettingsOp = (typeof BOT_SETTINGS_OPS)[number];

export const BOT_SETTINGS_HOST_OPS: readonly BotSettingsOp[] = [
  'caps',
  'models.default',
  'models.setDefault',
  'autonomy.get',
  'autonomy.set',
  'autonomy.reset',
  'routines.sources',
  'voice.models',
  'voice.voices',
  'channels.im.listAdoptable',
  'channels.im.personalDiscord.status',
  'channels.im.personalDiscord.listChannels',
  'channels.im.personalDiscord.setChannelAccess',
  'groupSettings.list',
];

export interface BotSettingsCaps {
  version: number;
  ops: BotSettingsOp[];
  officialTelegram?: OfficialTelegramStatus & { managementLabel: string };
}

export type BotSettingsResult<T = unknown> =
  | { ok: true; value: T }
  | { ok: false; code: string; message: string };

const OP_SET: ReadonlySet<string> = new Set(BOT_SETTINGS_OPS);
export const isBotSettingsOp = (value: unknown): value is BotSettingsOp =>
  typeof value === 'string' && OP_SET.has(value);

export type BotSettingsPageId =
  | 'profile'
  | 'personality'
  | 'memory'
  | 'model'
  | 'voice'
  | 'capabilities'
  | 'channels'
  | 'history'
  | 'advanced';

export const BOT_SETTINGS_CORE_OPS: readonly BotSettingsOp[] = [
  'profile.get',
  'profile.update',
  'profile.chooseAvatar',
  'profile.retryInvitation',
  'lifecycle.run',
  'models.default',
  'memory.list',
  'memory.read',
  'memory.update',
  'memory.delete',
  'capabilities.catalog',
  'history.search',
];

export const BOT_SETTINGS_RETIRED_OPS: readonly BotSettingsOp[] = [
  'autonomy.get',
  'autonomy.set',
  'autonomy.reset',
  'routines.list',
  'routines.sources',
  'routines.history',
  'routines.save',
  'routines.saveWithModel',
  'routines.saveWithSessionMode',
  'routines.saveWithDelivery',
  'routines.deliveryTargets',
  'routines.runNow',
  'routines.remove',
];

export const BOT_SETTINGS_PATCH_FIELDS = [
  'name',
  'description',
  'identitySource',
  'userContextSource',
  'avatar',
  'avatarColor',
  'expectedAvatar',
  'skills',
  'capabilityBaseline',
  'capabilities',
] as const;

export const BOT_SETTINGS_RETIRED_CAPABILITY_FIELDS = ['taskModelOverride'] as const;

export const BOT_SETTINGS_CAPABILITY_FIELDS = [
  'model',
  'modelOverride',
  'providerId',
  'agentDeviceId',
  'effort',
  'fastMode',
  'harness',
  'modelChain',
  'modelChainOverride',
  'skillMode',
  'toolsetMode',
  'toolsets',
  'mcpMode',
  'mcpServers',
  'memory',
  'inputHandoff',
  'allowSchedulerFollow',
  'systemSkillsOff',
] as const;
