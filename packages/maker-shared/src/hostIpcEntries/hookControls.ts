import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';
import { hookResult } from './wave4ImSettings.js';

const local = {
  audience: ['local'], access: 'write', nativeOnly: true, documentScope: 'connection',
  contractVersion: 1, sender: 'trusted-app-renderer',
} as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const list = (items: HostIpcSchema) => ({ type: 'array', items } as const);
const choice = (...values: string[]) => ({ type: 'string', enum: values } as const);
const optional = (schema: HostIpcSchema): HostIpcSchema => ({ ...schema, optional: true });
const text = { type: 'string' } as const;
const nullable = { ...text, nullable: true };
const enabled = { type: 'boolean' } as const;
const workspace = { ...text, maxLength: 64, nonBlank: true };
const bindingId = { ...text, maxLength: 512, nonBlank: true };
const bot = { ...bindingId, nullable: true };
const field = optional({ ...nullable, maxLength: 128 });
const worktreeMode = optional({ ...choice('on-demand', 'direct'), nullable: true });
const prefs = object({ prefs: object({ prefs: list(object({
  workspace: text, teamId: optional(nullable), model: nullable, effort: nullable, agentKind: nullable, permissionMode: nullable,
})) }) });
const prefsV2 = object({ prefs: object({ prefs: list(object({
  workspace: text, teamId: optional(nullable), model: nullable, effort: nullable, agentKind: nullable, permissionMode: nullable,
  worktreeMode,
})) }) });
const source = choice('shared', 'slack', 'telegram', 'x', 'feishu');
const entries = object({ entries: list(object({
  'channel': source, teamId: nullable, workspace: text, providerId: text, agentDeviceId: optional(nullable), modelGroup: optional(text),
})) });
const emojiReactions = choice('off', 'minimal', 'expressive');
const replyQuoteDm = choice('off', 'first');
const replyQuoteGroup = choice('off', 'first', 'all');
const behavior = object({ behavior: object({
  bound: enabled, bindingId, emojiReactions, replyQuoteDm, replyQuoteGroup,
  groupActivation: { type: 'record', values: choice('always') },
}) });

export const HOOK_CONTROLS_IPC = [
  { ...local, channel: 'maker:hook-control:set-lifecycle-announcement', result: hookResult, params: [object({ enabled })] },
  { ...local, channel: 'maker:hook-control:set-slack-communications', result: hookResult, params: [object({
    teamId: { ...text, nonBlank: true, maxLength: 128 }, enabled,
  })] },
  { ...local, channel: 'maker:hook-control:set-x-companion', result: hookResult, params: [object({ botId: bot, expectedBotId: bot })] },
  { ...local, channel: 'maker:hook-control:shared-prefs-get', result: prefs, params: [] },
  { ...local, channel: 'maker:hook-control:shared-prefs-get:v2', result: prefsV2, params: [] },
  { ...local, channel: 'maker:hook-control:shared-prefs-set', result: prefs, params: [object({
    workspace, patch: object({ model: field, effort: field, agentKind: field, permissionMode: field }),
  })] },
  { ...local, channel: 'maker:hook-control:shared-prefs-set:v2', result: prefsV2, params: [object({
    workspace, patch: object({ model: field, effort: field, agentKind: field, permissionMode: field, worktreeMode }),
  })] },
  { ...local, channel: 'maker:hook-control:telegram-behavior-set', result: behavior, params: [object({
    bindingId, patch: object({
      emojiReactions: optional(emojiReactions), replyQuoteDm: optional(replyQuoteDm), replyQuoteGroup: optional(replyQuoteGroup),
    }),
  })] },
  { ...local, channel: 'maker:hook-control:telegram-group-activation-set', result: behavior, params: [object({
    bindingId, chatId: { ...text, maxLength: 32 }, mode: choice('mention', 'always'),
  })] },
  { ...local, channel: 'maker:hook-control:workspace-provider-source-set', result: entries, params: [object({
    workspace, 'channel': source, teamId: optional({ ...nullable, maxLength: 64 }),
    providerId: field, agentDeviceId: field, modelGroup: field,
  })] },
] as const satisfies readonly HostIpcEntry[];
