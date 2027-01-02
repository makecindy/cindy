import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const local = {
  audience: ['local'], access: 'write', nativeOnly: true, documentScope: 'connection',
  contractVersion: 1, sender: 'trusted-app-renderer',
} as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const text = { type: 'string', nonBlank: true, maxLength: 512 } as const;
const flag = { type: 'boolean' } as const;
const config = object({ token: text, ownerUserId: { ...text, maxLength: 20 } });
const provider = { type: 'string', enum: ['telegram', 'x', 'feishu', 'discord', 'wecom', 'dingtalk', 'taptap'] } as const;
const bot = { ...text, nullable: true };
const team = object({ teamId: text });

const string = { type: 'string' } as const;
const nullable = { ...string, nullable: true };
const choice = (...values: string[]) => ({ type: 'string', enum: values } as const);
const list = (items: HostIpcSchema) => ({ type: 'array', items } as const);
const optional = (schema: HostIpcSchema): HostIpcSchema => ({ ...schema, optional: true });
const cleared = object({ ok: { ...flag, literal: true } });
const kind = choice('idle', 'connecting', 'connected', 'conflict', 'offline', 'error');
const telegramStatus = object({
  kind, appId: nullable, code: { ...choice('invalid-token', 'provider-api', 'network', 'secret-unavailable'), nullable: true },
});
const telegramResult = object({
  status: telegramStatus, ownerUserId: nullable, botUsername: nullable, saveErrorStatus: optional(telegramStatus),
  saveTimedOut: { ...flag, literal: true, optional: true },
});
const discordError = object({ kind: choice('error'), reason: string });
const discordResult = object({
  status: { type: 'oneOf', variants: [
    object({ kind: choice('idle', 'connecting', 'connected', 'conflict', 'offline'), appId: optional(string) }),
    object({ ...discordError.properties, appId: optional(string) }),
  ] },
  ownerUserId: nullable, lifecycleAnnouncement: flag, saveErrorStatus: optional(discordError),
});
const connection = choice('disabled', 'connecting', 'connected', 'standby', 'error');
const bindingStates = ['none', 'pending', 'confirmed', 'denied', 'expired', 'failed', 'revoked'];
const binding = object({
  workingDevice: optional(object({ name: nullable, isCurrent: flag })),
  provider: choice(...provider.enum, 'slack'), state: choice(...bindingStates, 'awaiting_confirmation', 'superseded'),
  attemptId: nullable, bindingId: nullable, principalId: nullable, principalName: nullable,
  tenantKey: optional(nullable), tenantName: optional(nullable), scopeId: nullable, scopeName: nullable,
  connectUrl: nullable, bindCode: nullable, expiresAt: { type: 'number', nullable: true },
  reason: nullable, remediationUrl: nullable, actions: list(string),
});
const lane = object({
  applications: optional(list(object({
    appId: string, brand: choice('feishu', 'lark'), appType: choice('self_built', 'store'),
    botName: nullable, organization: nullable, tenantName: optional(nullable),
  }))),
  companionBotId: optional(nullable), enabled: flag, url: string, status: connection, lastError: nullable,
  available: flag, capabilityPending: flag, behaviorAvailable: optional(flag), binding: { ...binding, nullable: true },
  bindings: optional(list(binding)), multiBindAvailable: optional(flag), defaultWorkspace: nullable,
  feishuGroupSettingsAvailable: optional(flag),
  feishuGroupSettings: optional({ type: 'record', values: object({
    requireMention: flag, alwaysUseThread: flag, overrides: { type: 'record', values: choice('origin', 'thread') },
  }) }),
});
const slackUser = { slackUserName: nullable, teamName: nullable };
const pending = { message: nullable, authorizeUrl: nullable, reason: nullable, installUrl: nullable };
export const hookResult = object({ hook: object({
  enabled: flag, companionBotId: optional(nullable), lifecycleAnnouncement: flag, url: string,
  workspaces: { type: 'record', values: string }, removedProjects: optional({ type: 'record', values: string }), status: connection, lastError: nullable,
  binding: { ...object({ state: choice(...bindingStates), slackUserId: nullable, ...slackUser, ...pending }), nullable: true },
  bindings: list(object({ ...slackUser, teamId: string, slackUserId: string, displaced: flag, communicationsEnabled: optional(flag) })),
  pendingBind: { ...object({
    purpose: optional(choice('communications')), state: choice('pending', 'denied', 'expired', 'failed'), ...pending,
    teamId: nullable, intent: choice('add', 'rebind'),
  }), nullable: true },
  serverMultiTeam: flag, serverSlackCommunications: optional(flag), telegram: lane, x: lane, feishu: lane, discord: lane, wecom: lane,
  dingtalk: lane, taptap: lane,
}) });

export const WAVE4_IM_SETTINGS_IPC = [
  { ...local, channel: 'discordBot:disconnect', result: discordResult, params: [] },
  { ...local, channel: 'discordBot:reconnect', result: discordResult, params: [] },
  { ...local, channel: 'discordBot:set-config', result: discordResult, params: [config] },
  { ...local, channel: 'feishuBot:clear', result: cleared, params: [] },
  { ...local, channel: 'maker:hook-control:add-binding', result: hookResult, params: [] },
  { ...local, channel: 'maker:hook-control:add-project', result: hookResult, params: [object({ directory: { ...text, maxLength: 32768 } })] },
  { ...local, channel: 'maker:hook-control:get', result: hookResult, access: 'read', params: [] },
  { ...local, channel: 'maker:hook-control:provider-bind-revoke', result: hookResult, params: [object({ provider, bindingId: { ...text, optional: true } })] },
  { ...local, channel: 'maker:hook-control:rebind-team', result: hookResult, params: [team] },
  { ...local, channel: 'maker:hook-control:remove-project', result: hookResult, params: [object({ directory: { ...text, maxLength: 32768 } })] },
  { ...local, channel: 'maker:hook-control:revoke-team', result: hookResult, params: [team] },
  { ...local, channel: 'maker:hook-control:set-enabled', result: hookResult, params: [object({ enabled: flag })] },
  { ...local, channel: 'maker:hook-control:set-provider-companion', result: hookResult, params: [object({
    provider: { ...provider, enum: [...provider.enum, 'slack'] }, botId: bot, expectedBotId: bot,
  })] },
  { ...local, channel: 'maker:hook-control:set-provider-default-workspace', result: hookResult, params: [object({ provider, alias: bot })] },
  { ...local, channel: 'maker:hook-control:set-provider-enabled', result: hookResult, params: [object({ provider, enabled: flag })] },
  { ...local, channel: 'telegramBot:disconnect', result: telegramResult, params: [] },
  { ...local, channel: 'telegramBot:set-config', result: telegramResult, params: [config] },
  { ...local, channel: 'telegramBot:set-online', result: telegramResult, params: [object({ online: flag })] },
] as const satisfies readonly HostIpcEntry[];
