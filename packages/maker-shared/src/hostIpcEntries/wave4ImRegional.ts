import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const nonBlank = { ...text, nonBlank: true } as const;
const nullableText = { ...text, nullable: true } as const;
const flag = { type: 'boolean' } as const;
const integer = { type: 'number', integer: true } as const;
const number = { type: 'number' } as const;
const choice = (...values: string[]) => ({ ...text, enum: values });
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const optional = (schema: HostIpcSchema) => ({ ...schema, optional: true } as const);

const okResult = object({ ok: { ...flag, literal: true } });

const imStatus = object({
  kind: choice('idle', 'connecting', 'connected', 'conflict', 'offline', 'error'),
  appId: optional(text),
  reason: optional(text),
  code: optional(choice('invalid-token', 'provider-api', 'network', 'secret-unavailable')),
});

const dingtalkState = object({
  status: imStatus,
  appKey: nullableText,
  hasSecret: flag,
  ownerUserId: nullableText,
});

const wechatState = object({
  phase: choice(
    'disconnected', 'authorizing', 'waiting_confirmation', 'connected',
    'reconnecting', 'needs_reauth', 'disabled_by_policy', 'error',
  ),
  bound: flag,
  connectedAt: optional(number),
  lastInboundAt: optional(number),
  queuedTasks: integer,
  errorCode: optional(text),
});

const wechatChannelSettings = object({
  version: integer,
  workingDir: nullableText,
  companionBotId: optional(text),
  workingDirAvailable: flag,
});
const wechatChannelSettingsWithSync = object({
  ...wechatChannelSettings.properties,
  syncDesktopReplies: optional(flag),
});
const wechatChannelSettingsWithNotice = object({
  ...wechatChannelSettingsWithSync.properties,
  longTaskProcessingNotice: optional(flag),
});

const wecomNotificationState = object({
  configured: flag,
  enabled: flag,
  maskedKey: optional(text),
});

const native = {
  contractVersion: 1,
  nativeOnly: true,
  documentScope: 'connection',
  sender: 'trusted-app-renderer',
  audience: ['local'],
} as const;

export const WAVE4_IM_REGIONAL_IPC = [
  { ...native, channel: 'dingtalkBot:clear', access: 'write', params: [], result: okResult },
  { ...native, channel: 'dingtalkBot:get-state', access: 'read', params: [], result: dingtalkState },
  { ...native, channel: 'dingtalkBot:reconnect', access: 'write', params: [], result: dingtalkState },
  {
    ...native,
    channel: 'dingtalkBot:save',
    access: 'write',
    params: [object({ appKey: { ...nonBlank, maxLength: 256 }, appSecret: { ...nonBlank, maxLength: 512 } })],
    result: dingtalkState,
  },
  { ...native, channel: 'wechatBot:get-state', access: 'read', params: [], result: wechatState },
  { ...native, channel: 'wechatBot:reset-working-directory', access: 'write', params: [], result: wechatChannelSettings },
  {
    ...native,
    channel: 'wechatBot:set-companion',
    access: 'write',
    params: [
      { ...text, nullable: true, maxLength: 128 },
      optional(object({ allowReassign: optional(flag) })),
    ],
    result: wechatChannelSettings,
  },
  // No argument reads the current settings. Keep both older Host contracts byte-for-byte compatible.
  { ...native, channel: 'wechatBot:set-long-task-processing-notice', access: 'write', params: [optional(flag)], result: wechatChannelSettingsWithNotice },
  { ...native, channel: 'wechatBot:set-sync-desktop-replies', access: 'write', params: [flag], result: wechatChannelSettingsWithSync },
  { ...native, channel: 'wechatBot:unbind', access: 'write', params: [], result: okResult },
  { ...native, channel: 'wecomGroupNotification:clear', access: 'write', params: [], result: wecomNotificationState },
  { ...native, channel: 'wecomGroupNotification:get-state', access: 'read', params: [], result: wecomNotificationState },
  {
    ...native,
    channel: 'wecomGroupNotification:save-and-test',
    access: 'write',
    params: [
      { ...nonBlank, maxLength: 2048 },
      { ...nonBlank, maxLength: 4000 },
    ],
    result: wecomNotificationState,
  },
  {
    ...native,
    channel: 'wecomGroupNotification:set-enabled',
    access: 'write',
    params: [flag],
    result: wecomNotificationState,
  },
  {
    ...native,
    channel: 'wecomGroupNotification:test',
    access: 'write',
    params: [{ ...nonBlank, maxLength: 4000 }],
    result: okResult,
  },
] as const satisfies readonly HostIpcEntry[];
