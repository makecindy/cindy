import type {
  HookWorkspacePrefs,
  HookWorkspaceProviderSourceEntry,
  ProviderBindingView,
  ProviderHookView,
  SharedProjectPrefsView,
  SlackHookView,
  TelegramHookBehaviorState,
} from '../../../desktop/src/shared/hookControlIpc.js';
import type { OfficialActionOpenProvider } from '../../../desktop/src/main/im/hostOfficialActionOpen.js';
import type { ProviderOpenAction } from '../../../desktop/src/shared/hookControlIpc.js';
import type { ImWindowRegistrationChannel } from '../agent/wave4/imWindowRegistrationCore.js';
import { getHostDocumentLifetime } from '../ipc/document-lifetime.js';
import type { HostIpcBinding, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';

const required = 'required' as const;
const optional = 'optional' as const;

const bindingFields = {
  workingDevice: optional,
  provider: required,
  state: required,
  attemptId: required,
  bindingId: required,
  principalId: required,
  principalName: required,
  tenantKey: optional,
  tenantName: optional,
  scopeId: required,
  scopeName: required,
  connectUrl: required,
  bindCode: required,
  expiresAt: required,
  reason: required,
  remediationUrl: required,
  actions: required,
} satisfies ResultFields<ProviderBindingView>;

function laneFields(key: string) {
  const device = { name: required, isCurrent: required } satisfies ResultFields<NonNullable<ProviderBindingView['workingDevice']>>;
  return {
    [`result.hook.${key}`]: {
      applications: optional,
      companionBotId: optional,
      enabled: required,
      url: required,
      status: required,
      lastError: required,
      available: required,
      capabilityPending: required,
      behaviorAvailable: optional,
      binding: required,
      bindings: optional,
      multiBindAvailable: optional,
      defaultWorkspace: required,
    } satisfies ResultFields<ProviderHookView>,
    [`result.hook.${key}.applications[]`]: {
      appId: required,
      brand: required,
      appType: required,
      botName: required,
      organization: required,
      tenantName: optional,
    } satisfies ResultFields<NonNullable<ProviderHookView['applications']>[number]>,
    [`result.hook.${key}.binding`]: bindingFields,
    [`result.hook.${key}.bindings[]`]: bindingFields,
    [`result.hook.${key}.binding.workingDevice`]: device,
    [`result.hook.${key}.bindings[].workingDevice`]: device,
  };
}

const hookFields = {
  result: { hook: required },
  'result.hook': {
    enabled: required,
    companionBotId: optional,
    lifecycleAnnouncement: required,
    url: required,
    workspaces: required,
    status: required,
    lastError: required,
    binding: required,
    bindings: required,
    pendingBind: required,
    serverMultiTeam: required,
    serverSlackCommunications: optional,
    telegram: required,
    x: required,
    feishu: required,
    discord: required,
    wecom: required,
  } satisfies ResultFields<SlackHookView>,
  'result.hook.binding': {
    state: required,
    slackUserId: required,
    slackUserName: required,
    message: required,
    authorizeUrl: required,
    reason: required,
    installUrl: required,
    teamName: required,
  } satisfies ResultFields<NonNullable<SlackHookView['binding']>>,
  'result.hook.bindings[]': {
    teamId: required,
    teamName: required,
    slackUserId: required,
    slackUserName: required,
    displaced: required,
    communicationsEnabled: optional,
  } satisfies ResultFields<SlackHookView['bindings'][number]>,
  'result.hook.pendingBind': {
    purpose: optional,
    state: required,
    message: required,
    authorizeUrl: required,
    reason: required,
    installUrl: required,
    teamId: required,
    intent: required,
  } satisfies ResultFields<NonNullable<SlackHookView['pendingBind']>>,
  ...laneFields('telegram'),
  ...laneFields('x'),
  ...laneFields('feishu'),
  ...laneFields('discord'),
  ...laneFields('wecom'),
} as const;

const behaviorFields = {
  result: { behavior: required } satisfies ResultFields<{ behavior: TelegramHookBehaviorState }>,
  'result.behavior': {
    bound: required,
    bindingId: required,
    emojiReactions: required,
    replyQuoteDm: required,
    replyQuoteGroup: required,
    groupActivation: required,
  } satisfies ResultFields<TelegramHookBehaviorState>,
} as const;

const sharedPrefsFields = {
  result: { prefs: required } satisfies ResultFields<{ prefs: SharedProjectPrefsView }>,
  'result.prefs': { prefs: required } satisfies ResultFields<SharedProjectPrefsView>,
  'result.prefs.prefs[]': {
    workspace: required,
    model: required,
    effort: required,
    agentKind: required,
    permissionMode: required,
    teamId: optional,
  } satisfies ResultFields<HookWorkspacePrefs>,
} as const;

const workspaceProviderSourceFields = {
  result: { entries: required } satisfies ResultFields<{ entries: HookWorkspaceProviderSourceEntry[] }>,
  'result.entries[]': {
    agentDeviceId: optional,
    channel: required,
    teamId: required,
    workspace: required,
    providerId: required,
    modelGroup: optional,
  } satisfies ResultFields<HookWorkspaceProviderSourceEntry>,
} as const;

const feishuBeginFields = {
  result: {
    ok: required,
    deviceCode: optional,
    userCode: optional,
    verificationUrl: optional,
    expiresIn: optional,
    interval: optional,
    runId: optional,
    error: optional,
  },
} as const;

const okFields = {
  result: { ok: required } satisfies ResultFields<{ ok: true }>,
} as const;

const providerOpenActionFields = {
  result: {
    ok: required,
    provider: required,
    action: required,
    url: required,
  } satisfies ResultFields<{ ok: true; provider: OfficialActionOpenProvider; action: ProviderOpenAction; url: string }>,
} as const;

const resultFields = {
  'feishuBot:registration-begin': feishuBeginFields,
  'feishuBot:registration-cancel': okFields,
  'maker:hook-control:provider-open-action': providerOpenActionFields,
  'maker:hook-control:set-lifecycle-announcement': hookFields,
  'maker:hook-control:set-slack-communications': hookFields,
  'maker:hook-control:set-x-companion': hookFields,
  'maker:hook-control:shared-prefs-get': sharedPrefsFields,
  'maker:hook-control:shared-prefs-set': sharedPrefsFields,
  'maker:hook-control:telegram-behavior-get': behaviorFields,
  'maker:hook-control:telegram-behavior-set': behaviorFields,
  'maker:hook-control:telegram-group-activation-set': behaviorFields,
  'maker:hook-control:workspace-provider-source-get': workspaceProviderSourceFields,
  'maker:hook-control:workspace-provider-source-set': workspaceProviderSourceFields,
} as const;

export const wave4ImWindowRegistrationFamily = {
  family: 'wave4-im-window-registration',
  ports: { captureImWindowRegistration: 'lazy' },
  nativeOwnerPushChannels: [
    'maker:hook-control:shared-prefs-changed',
    'maker:hook-control:workspace-provider-source-changed',
  ],
  resultFields,
  bind(ctx) {
    const bind = (channel: ImWindowRegistrationChannel): HostIpcBinding => (args, request) => {
      getHostDocumentLifetime(request);
      return ctx.captureImWindowRegistration(request, channel)(args);
    };
    return Object.fromEntries(
      (Object.keys(resultFields) as ImWindowRegistrationChannel[]).map(channel => [channel, bind(channel)]),
    );
  },
} satisfies HostFamilyAssembly;
