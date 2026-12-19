import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const id = { ...text, nonBlank: true };
const nullable = { ...text, nullable: true };
const flag = { type: 'boolean' } as const;
const choice = (...values: string[]) => ({ ...text, enum: values });
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const array = (items: HostIpcSchema) => ({ type: 'array', items } as const);
const optional = (schema: HostIpcSchema) => ({ ...schema, optional: true } as const);
const channel = choice('telegram', 'feishu', 'wecom', 'dingtalk', 'discord', 'imessage');
const provider = choice('telegram', 'x', 'feishu', 'discord', 'wecom', 'dingtalk');
const status = choice('disabled', 'connecting', 'connected', 'standby', 'error');
const binding = object({
  provider: choice('slack', ...provider.enum),
  state: choice('none', 'pending', 'awaiting_confirmation', 'confirmed', 'denied', 'expired', 'failed', 'revoked', 'superseded'),
  attemptId: nullable, bindingId: nullable, principalId: nullable, principalName: nullable,
  tenantKey: optional(nullable), tenantName: optional(nullable), scopeId: nullable, scopeName: nullable,
  connectUrl: nullable, bindCode: nullable, expiresAt: { type: 'number', nullable: true }, reason: nullable,
  remediationUrl: nullable, actions: array(text), workingDevice: optional(object({ name: nullable, isCurrent: flag })),
});
const lane = object({
  applications: optional(array(object({ appId: text, brand: choice('feishu', 'lark'), appType: choice('self_built', 'store'),
    botName: nullable, organization: nullable, tenantName: optional(nullable) }))),
  companionBotId: optional(nullable), enabled: flag, url: text, status, lastError: nullable, available: flag,
  capabilityPending: flag, behaviorAvailable: optional(flag), binding: { ...binding, nullable: true },
  bindings: optional(array(binding)), multiBindAvailable: optional(flag), defaultWorkspace: nullable,
  feishuGroupSettingsAvailable: optional(flag),
  feishuGroupSettings: optional({ type: 'record', values: object({
    requireMention: flag, alwaysUseThread: flag, overrides: { type: 'record', values: choice('origin', 'thread') },
  }) }),
});
const result = object({ hook: object({
  enabled: flag, companionBotId: optional(nullable), lifecycleAnnouncement: flag, url: text,
  workspaces: { type: 'record', values: text }, status, lastError: nullable,
  binding: { ...object({ state: choice('none', 'pending', 'confirmed', 'denied', 'expired', 'failed', 'revoked'),
    slackUserId: nullable, slackUserName: nullable, message: nullable, authorizeUrl: nullable, reason: nullable,
    installUrl: nullable, teamName: nullable }), nullable: true },
  bindings: array(object({ teamId: text, teamName: nullable, slackUserId: text, slackUserName: nullable,
    displaced: flag, communicationsEnabled: optional(flag) })),
  pendingBind: { ...object({ purpose: optional(choice('communications')), state: choice('pending', 'denied', 'expired', 'failed'),
    message: nullable, authorizeUrl: nullable, reason: nullable, installUrl: nullable, teamId: nullable,
    intent: choice('add', 'rebind') }), nullable: true },
  serverMultiTeam: flag, serverSlackCommunications: optional(flag), telegram: lane, x: lane, feishu: lane, discord: lane, wecom: lane,
  dingtalk: lane,
}) });
const native = { contractVersion: 1, nativeOnly: true, documentScope: 'connection',
  sender: 'trusted-app-renderer', audience: ['local'] } as const;
const change = { ...native, access: 'write', result } as const;

export const WAVE4_IM_PAIRING_IPC = [
  { ...native, channel: 'botImConnection:list-adoptable', access: 'read', params: [], result: object({
    bots: array(object({ channel,
      identity: nullable, service: optional(choice('feishu', 'lark')) })),
  }) },
  { ...change, channel: 'maker:hook-control:cancel-pending-bind', params: [] },
  { ...change, channel: 'maker:hook-control:provider-bind-cancel', params: [object({ provider })] },
  { ...change, channel: 'maker:hook-control:provider-bind-select', params: [object({ provider, bindingId: optional(id) })] },
  { ...change, channel: 'maker:hook-control:provider-bind-start', params: [object({ provider, scopeId: optional(id) })] },
  { ...native, channel: 'maker:hook-control:telegram-groups-list', access: 'read', params: [object({ bindingId: id })],
    result: object({ groups: array(object({ chatId: text, chatName: nullable, activation: choice('mention', 'always') })) }) },
] as const satisfies readonly HostIpcEntry[];
