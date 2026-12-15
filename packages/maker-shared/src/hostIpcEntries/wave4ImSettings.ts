import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const local = {
  audience: ['local'], access: 'write', nativeOnly: true, documentScope: 'connection',
  contractVersion: 1, sender: 'trusted-app-renderer', result: { type: 'json' },
} as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const text = { type: 'string', nonBlank: true, maxLength: 512 } as const;
const flag = { type: 'boolean' } as const;
const config = object({ token: text, ownerUserId: { ...text, maxLength: 20 } });
const provider = { type: 'string', enum: ['telegram', 'x', 'feishu', 'discord'] } as const;
const bot = { ...text, nullable: true };
const team = object({ teamId: text });

export const WAVE4_IM_SETTINGS_IPC = [
  { ...local, channel: 'discordBot:disconnect', params: [] },
  { ...local, channel: 'discordBot:reconnect', params: [] },
  { ...local, channel: 'discordBot:set-config', params: [config] },
  { ...local, channel: 'feishuBot:clear', params: [] },
  { ...local, channel: 'maker:hook-control:add-binding', params: [] },
  { ...local, channel: 'maker:hook-control:add-project', params: [object({ directory: { ...text, maxLength: 32768 } })] },
  { ...local, channel: 'maker:hook-control:get', access: 'read', params: [] },
  { ...local, channel: 'maker:hook-control:provider-bind-revoke', params: [object({ provider, bindingId: { ...text, optional: true } })] },
  { ...local, channel: 'maker:hook-control:rebind-team', params: [team] },
  { ...local, channel: 'maker:hook-control:revoke-team', params: [team] },
  { ...local, channel: 'maker:hook-control:set-enabled', params: [object({ enabled: flag })] },
  { ...local, channel: 'maker:hook-control:set-provider-companion', params: [object({
    provider: { ...provider, enum: [...provider.enum, 'slack'] }, botId: bot, expectedBotId: bot,
  })] },
  { ...local, channel: 'maker:hook-control:set-provider-default-workspace', params: [object({ provider, alias: bot })] },
  { ...local, channel: 'maker:hook-control:set-provider-enabled', params: [object({ provider, enabled: flag })] },
  { ...local, channel: 'telegramBot:disconnect', params: [] },
  { ...local, channel: 'telegramBot:set-config', params: [config] },
  { ...local, channel: 'telegramBot:set-online', params: [object({ online: flag })] },
] as const satisfies readonly HostIpcEntry[];
