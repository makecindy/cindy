import {
  HOOK_AUTHORIZATION_OPEN_CHANNEL, type SlackHookView, type ProviderHookView, type ProviderBindingView,
} from '../../../desktop/src/shared/hookControlIpc.js';
import type { HostFamilyAssembly } from './context.js';
import type { HostIpcBinding, ResultFields } from '../ipc-bindings/index.js';
import type { wireWave4ImSettings } from './wiring/wave4-im-settings.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

type Source = ReturnType<typeof wireWave4ImSettings>;
declare module './family-ports.js' {
  interface HostFamilySources extends Source {}
}

function personal(channel: string, result: unknown) {
  const state = result as { status: { kind: string; reason?: string; appId?: string; code?: string };
    appId?: string; ownerUserId?: string; botUsername?: string; lifecycleAnnouncement?: boolean; saveErrorStatus?: object;
    saveTimedOut?: boolean };
  if (!state?.status?.kind) throwIpcError('PRECONDITION_FAILED', 'IM status unavailable');
  if (channel === 'feishuBot:clear') return { ok: true };
  const telegram = channel.startsWith('telegramBot:');
  const status = { ...state.status, ...(!telegram && state.appId && { appId: state.appId }) };
  return {
    status, ownerUserId: state.ownerUserId ?? null,
    ...(telegram ? { botUsername: state.botUsername ?? null } : { lifecycleAnnouncement: state.lifecycleAnnouncement === true }),
    ...(state.saveErrorStatus && { saveErrorStatus: state.saveErrorStatus }),
    ...(state.saveTimedOut && { saveTimedOut: true }),
  };
}

const required = 'required', optional = 'optional';
type TelegramStatus = { kind: string; appId: string | null; code: string | null };
type TelegramView = {
  status: TelegramStatus; ownerUserId: string | null; botUsername: string | null;
  saveErrorStatus?: TelegramStatus; saveTimedOut?: true;
};
type DiscordError = { kind: 'error'; reason: string };
type DiscordView = {
  status: { kind: string; appId?: string } | (DiscordError & { appId?: string });
  ownerUserId: string | null; lifecycleAnnouncement: boolean; saveErrorStatus?: DiscordError;
};
const telegramStatus = { kind: required, appId: required, code: required } satisfies
  ResultFields<TelegramStatus>;
const telegramFields = {
  result: {
    status: required, ownerUserId: required, botUsername: required, saveErrorStatus: optional, saveTimedOut: optional,
  } satisfies ResultFields<TelegramView>,
  'result.status': telegramStatus, 'result.saveErrorStatus': telegramStatus,
};
const discordError = { kind: required, reason: required } satisfies ResultFields<DiscordError>;
const discordFields = {
  result: {
    status: required, ownerUserId: required, lifecycleAnnouncement: required, saveErrorStatus: optional,
  } satisfies ResultFields<DiscordView>,
  'result.status|0': { kind: required, appId: optional } satisfies ResultFields<{ kind: string; appId?: string }>,
  'result.status|1': { ...discordError, appId: optional } satisfies ResultFields<{ kind: 'error'; reason: string; appId?: string }>,
  'result.saveErrorStatus': discordError,
};
const providerBinding = {
  workingDevice: optional, provider: required, state: required, attemptId: required, bindingId: required,
  principalId: required, principalName: required, tenantKey: optional, tenantName: optional, scopeId: required,
  scopeName: required, connectUrl: required, bindCode: required, expiresAt: required, reason: required,
  remediationUrl: required, actions: required,
} satisfies ResultFields<ProviderBindingView>;
const device = { name: required, isCurrent: required } satisfies ResultFields<NonNullable<ProviderBindingView['workingDevice']>>;
function laneFields(provider: 'telegram' | 'x' | 'feishu' | 'discord' | 'wecom' | 'dingtalk' | 'taptap') {
  const path = 'result.hook.' + provider;
  return {
    [path]: {
      applications: optional, companionBotId: optional, enabled: required, url: required, status: required, lastError: required,
      available: required, capabilityPending: required, behaviorAvailable: optional, binding: required, bindings: optional,
      multiBindAvailable: optional, defaultWorkspace: required,
      feishuGroupSettingsAvailable: optional, feishuGroupSettings: optional,
    } satisfies ResultFields<ProviderHookView>,
    [path + '.applications[]']: {
      appId: required, brand: required, appType: required, botName: required, organization: required, tenantName: optional,
    } satisfies ResultFields<NonNullable<ProviderHookView['applications']>[number]>,
    [path + '.binding']: providerBinding, [path + '.bindings[]']: providerBinding,
    [path + '.binding.workingDevice']: device, [path + '.bindings[].workingDevice']: device,
    [path + '.feishuGroupSettings[*]']: { requireMention: required, alwaysUseThread: required, overrides: required },
  };
}
export const hookFields = {
  result: { hook: required } satisfies ResultFields<{ hook: SlackHookView }>,
  'result.hook': {
    enabled: required, companionBotId: optional, lifecycleAnnouncement: required, url: required, workspaces: required,
    removedProjects: optional,
    status: required, lastError: required, binding: required, bindings: required, pendingBind: required, serverMultiTeam: required,
    serverSlackCommunications: optional, telegram: required, x: required, feishu: required, discord: required,
    wecom: required, dingtalk: required, taptap: required,
  } satisfies ResultFields<SlackHookView>,
  'result.hook.binding': {
    state: required, slackUserId: required, slackUserName: required, message: required, authorizeUrl: required,
    reason: required, installUrl: required, teamName: required,
  } satisfies ResultFields<NonNullable<SlackHookView['binding']>>,
  'result.hook.bindings[]': {
    teamId: required, teamName: required, slackUserId: required, slackUserName: required, displaced: required,
    communicationsEnabled: optional,
  } satisfies ResultFields<SlackHookView['bindings'][number]>,
  'result.hook.pendingBind': {
    purpose: optional, state: required, message: required, authorizeUrl: required, reason: required,
    installUrl: required, teamId: required, intent: required,
  } satisfies ResultFields<NonNullable<SlackHookView['pendingBind']>>,
  ...laneFields('telegram'), ...laneFields('x'), ...laneFields('feishu'), ...laneFields('discord'), ...laneFields('wecom'),
  ...laneFields('dingtalk'), ...laneFields('taptap'),
};

export const wave4ImSettingsFamily = {
  family: 'wave4-im-settings',
  ports: { imSettings: 'lazy' },
  nativeOwnerPushChannels: ['maker:hook-control:status-changed', { channel: HOOK_AUTHORIZATION_OPEN_CHANNEL, stampedOnly: true }],
  resultFields: {
    'discordBot:disconnect': discordFields,
    'discordBot:reconnect': discordFields,
    'discordBot:set-config': discordFields,
    'feishuBot:clear': { result: { ok: 'required' } satisfies ResultFields<{ ok: true }> },
    'maker:hook-control:add-binding': hookFields,
    'maker:hook-control:add-project': hookFields,
    'maker:hook-control:remove-project': hookFields,
    'maker:hook-control:get': hookFields,
    'maker:hook-control:provider-bind-revoke': hookFields,
    'maker:hook-control:rebind-team': hookFields,
    'maker:hook-control:revoke-team': hookFields,
    'maker:hook-control:set-enabled': hookFields,
    'maker:hook-control:set-provider-companion': hookFields,
    'maker:hook-control:set-provider-default-workspace': hookFields,
    'maker:hook-control:set-provider-enabled': hookFields,
    'telegramBot:disconnect': telegramFields,
    'telegramBot:set-config': telegramFields,
    'telegramBot:set-online': telegramFields,
  },
  bind(ctx) {
    const command = (channel: string): HostIpcBinding => async (args, caller) => {
      const result = await ctx.imSettings(caller, channel, args);
      return channel.startsWith('maker:hook-control:') ? result : personal(channel, result);
    };
    return {
      'discordBot:disconnect': command('discordBot:disconnect'),
      'discordBot:reconnect': command('discordBot:reconnect'),
      'discordBot:set-config': command('discordBot:set-config'),
      'feishuBot:clear': command('feishuBot:clear'),
      'maker:hook-control:add-binding': command('maker:hook-control:add-binding'),
      'maker:hook-control:add-project': command('maker:hook-control:add-project'),
      'maker:hook-control:remove-project': command('maker:hook-control:remove-project'),
      'maker:hook-control:get': command('maker:hook-control:get'),
      'maker:hook-control:provider-bind-revoke': command('maker:hook-control:provider-bind-revoke'),
      'maker:hook-control:rebind-team': command('maker:hook-control:rebind-team'),
      'maker:hook-control:revoke-team': command('maker:hook-control:revoke-team'),
      'maker:hook-control:set-enabled': command('maker:hook-control:set-enabled'),
      'maker:hook-control:set-provider-companion': command('maker:hook-control:set-provider-companion'),
      'maker:hook-control:set-provider-default-workspace': command('maker:hook-control:set-provider-default-workspace'),
      'maker:hook-control:set-provider-enabled': command('maker:hook-control:set-provider-enabled'),
      'telegramBot:disconnect': command('telegramBot:disconnect'),
      'telegramBot:set-config': command('telegramBot:set-config'),
      'telegramBot:set-online': command('telegramBot:set-online'),
    };
  },
} satisfies HostFamilyAssembly;
