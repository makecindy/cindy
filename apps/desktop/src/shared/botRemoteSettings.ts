/**
 * Wire contract of the desktop teammate-settings target (`docs/product-rules/cindy-bots-runtime.md`
 * 「远程设置」).
 *
 * The controller renders the same settings pages as the local Desktop; every read and write is
 * executed by the teammate's computer. It rides the existing `maker:remote-resources:invoke`
 * channel on the `teammates` collection (no new device-link channel, no allowlist change): one
 * collection action, `management:settings`, whose `input.op` selects a fixed operation. The host
 * answers with `{ effects: [], result: BotSettingsResult }`.
 *
 * Hosts declare the action in the collection manifest; the `caps` operation then lists the
 * operations they implement so a controller can fall back (per page) when the host is older.
 * Credentials, filesystem paths and runtime objects never appear in a result.
 */

import type { OfficialTelegramStatus } from './hookControlIpc.js';

/** Collection action id declared by hosts that implement this contract. */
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
  'models.default',
  // 2026-11-26: the controller's model settings page sets this computer's default buddy model in place.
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
] as const;
export type BotSettingsOp = (typeof BOT_SETTINGS_OPS)[number];

/** Operations without a teammate (`resourceRef`) in the request. */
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
];

export interface BotSettingsCaps {
  version: number;
  ops: BotSettingsOp[];
  officialTelegram?: OfficialTelegramStatus & { managementLabel: string };
}

/**
 * A failed operation is returned as data rather than thrown: the registry adapter collapses every
 * non-registry error into a generic INTERNAL, which would hide revision conflicts (`PRECONDITION_FAILED`)
 * from the page that has to react to them.
 */
export type BotSettingsResult<T = unknown> =
  | { ok: true; value: T }
  | { ok: false; code: string; message: string };

const OP_SET: ReadonlySet<string> = new Set(BOT_SETTINGS_OPS);
export const isBotSettingsOp = (value: unknown): value is BotSettingsOp =>
  typeof value === 'string' && OP_SET.has(value);

/** Pages of the settings home, in display order. A page is shown for a host only if its ops exist. */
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

/** Operations a host must implement for the full page set rendered by the local components. */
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

/**
 * Operations a host still answers for older controllers but no longer advertises in `caps`:
 * the V1 follow-up setting (`autonomy.*`) answers "off" and refuses writes; the V1 routines
 * (`routines.*`) refuse every call with UNSUPPORTED_CAPABILITY.
 */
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

/** Profile fields a remote autosave may write; anything else is rejected by the host. */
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

/**
 * Capability keys an older controller may still send but this host no longer writes: the teammate
 * task model (`taskModelOverride`, retired 2026-11-09). The host drops them from a patch.
 */
export const BOT_SETTINGS_RETIRED_CAPABILITY_FIELDS = ['taskModelOverride'] as const;

/**
 * Capability keys writable through the settings pages. `permissions` is deliberately absent:
 * raising the permission level keeps its confirmation in the generic remote form.
 */
export const BOT_SETTINGS_CAPABILITY_FIELDS = [
  'model',
  'modelOverride',
  'providerId',
  'agentDeviceId',
  'effort',
  'fastMode',
  'harness',
  // The buddy settings model page sets this teammate's default context window
  // (capabilities.contextWindowBudget); without it a controller's save would be stripped.
  'contextWindowBudget',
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
