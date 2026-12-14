import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const array = (items: HostIpcSchema, maxItems?: number) => ({ type: 'array', items, ...(maxItems !== undefined && { maxItems }) } as const);
const id = { ...text, nonBlank: true, maxLength: 25 };
const savedChannel = { channelId: id, allowMembers: { ...flag, optional: true } };
const access = object({
  channels: array(object({ guildId: id, ...savedChannel }), 200),
  guilds: { ...array(object({ guildId: id, enabled: flag, mode: { ...text, enum: ['all', 'selected'] },
    allowMembers: { ...flag, optional: true }, savedChannels: { ...array(object(savedChannel), 200), optional: true } }), 100), optional: true },
  allowedBotUserIds: { ...array(id, 100), optional: true },
});
const listing = object({
  status: object({ kind: text, appId: { ...text, optional: true }, reason: { ...text, optional: true } }),
  guilds: array(object({ id, name: text, channels: array(object({ id, name: text, permissions: object({
    view: flag, send: flag, readHistory: flag, embed: flag, attachFiles: flag, sendInThreads: flag,
  }) })) })),
});
const native = { audience: ['local'], sender: 'trusted-app-renderer', nativeOnly: true, contractVersion: 1 } as const;
const verdict = object({ verdict: { ...text, enum: ['connected', 'conflict', 'error', 'pending'] } });
export const IM_MOUNT_IPC = [
  { ...native, channel: 'discordBot:get-channel-access', access: 'read', params: [], result: access },
  { ...native, channel: 'discordBot:list-channels', access: 'read', params: [], result: listing },
  { ...native, channel: 'discordBot:set-channel-access', access: 'write', params: [access], result: access, awaitsAcceptedWork: true },
  { ...native, channel: 'feishuBot:reconnect', access: 'write', params: [], result: verdict, awaitsAcceptedWork: true },
  { ...native, channel: 'feishuBot:save', access: 'write', params: [object({ appId: { ...text, nonBlank: true, maxLength: 128 },
    appSecret: { ...text, nonBlank: true, maxLength: 512 }, service: { ...text, enum: ['feishu', 'lark'] } })], result: verdict, awaitsAcceptedWork: true },
] as const satisfies readonly HostIpcEntry[];
