import type { BotImAdoptablePersonalBot, BotImAdoptablePersonalBotsPayload } from '../../../desktop/src/shared/botImConnection.js';
import type { ProviderBindingView, ProviderHookView, SlackHookView } from '../../../desktop/src/shared/hookControlIpc.js';
import type { TelegramGroupActivationView } from '../../../desktop/src/main/hook-control/groupWindow.js';
import { getHostDocumentLifetime } from '../ipc/document-lifetime.js';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';

const binding = {
  workingDevice: 'optional', provider: 'required', state: 'required', attemptId: 'required', bindingId: 'required',
  principalId: 'required', principalName: 'required', tenantKey: 'optional', tenantName: 'optional', scopeId: 'required',
  scopeName: 'required', connectUrl: 'required', bindCode: 'required', expiresAt: 'required', reason: 'required',
  remediationUrl: 'required', actions: 'required',
} satisfies ResultFields<ProviderBindingView>;

function lane(key: string) {
  const device = { name: 'required', isCurrent: 'required' } satisfies ResultFields<NonNullable<ProviderBindingView['workingDevice']>>;
  return {
    [key]: {
      applications: 'optional', companionBotId: 'optional', enabled: 'required', url: 'required', status: 'required',
      lastError: 'required', available: 'required', capabilityPending: 'required', behaviorAvailable: 'optional',
      binding: 'required', bindings: 'optional', multiBindAvailable: 'optional', defaultWorkspace: 'required',
      feishuGroupSettingsAvailable: 'optional', feishuGroupSettings: 'optional',
    } satisfies ResultFields<ProviderHookView>,
    [key + '.applications[]']: { appId: 'required', brand: 'required', appType: 'required', botName: 'required',
      organization: 'required', tenantName: 'optional' } satisfies ResultFields<NonNullable<ProviderHookView['applications']>[number]>,
    [key + '.binding']: binding, [key + '.bindings[]']: binding,
    [key + '.binding.workingDevice']: device, [key + '.bindings[].workingDevice']: device,
    [key + '.feishuGroupSettings[*]']: { requireMention: 'required', alwaysUseThread: 'required', overrides: 'required' },
  };
}

const hook = {
  result: { hook: 'required' },
  'result.hook': {
    enabled: 'required', companionBotId: 'optional', lifecycleAnnouncement: 'required', url: 'required',
    workspaces: 'required', status: 'required', lastError: 'required', binding: 'required', bindings: 'required',
    pendingBind: 'required', serverMultiTeam: 'required', serverSlackCommunications: 'optional',
    telegram: 'required', x: 'required', feishu: 'required', discord: 'required', wecom: 'required', dingtalk: 'required',
  } satisfies ResultFields<SlackHookView>,
  'result.hook.binding': { state: 'required', slackUserId: 'required', slackUserName: 'required', message: 'required',
    authorizeUrl: 'required', reason: 'required', installUrl: 'required', teamName: 'required' } satisfies ResultFields<NonNullable<SlackHookView['binding']>>,
  'result.hook.bindings[]': { teamId: 'required', teamName: 'required', slackUserId: 'required', slackUserName: 'required',
    displaced: 'required', communicationsEnabled: 'optional' } satisfies ResultFields<SlackHookView['bindings'][number]>,
  'result.hook.pendingBind': { purpose: 'optional', state: 'required', message: 'required', authorizeUrl: 'required',
    reason: 'required', installUrl: 'required', teamId: 'required', intent: 'required' } satisfies ResultFields<NonNullable<SlackHookView['pendingBind']>>,
  ...lane('result.hook.telegram'), ...lane('result.hook.x'), ...lane('result.hook.feishu'), ...lane('result.hook.discord'),
  ...lane('result.hook.wecom'), ...lane('result.hook.dingtalk'),
} as const;

const resultFields = {
  'botImConnection:list-adoptable': {
    result: { bots: 'required' } satisfies ResultFields<BotImAdoptablePersonalBotsPayload>,
    'result.bots[]': { channel: 'required', identity: 'required', service: 'optional' } satisfies ResultFields<BotImAdoptablePersonalBot>,
  },
  'maker:hook-control:cancel-pending-bind': hook,
  'maker:hook-control:provider-bind-cancel': hook,
  'maker:hook-control:provider-bind-select': hook,
  'maker:hook-control:provider-bind-start': hook,
  'maker:hook-control:telegram-groups-list': {
    result: { groups: 'required' },
    'result.groups[]': { chatId: 'required', chatName: 'required', activation: 'required' } satisfies ResultFields<TelegramGroupActivationView>,
  },
} as const;

type Channel = keyof typeof resultFields;

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly captureImPairing: (request: HostIpcHandlerContext, channel: Channel) => (args: readonly unknown[]) => Promise<unknown>;
  }
}

export const wave4ImPairingFamily = {
  family: 'wave4-im-pairing',
  ports: { captureImPairing: 'lazy' },
  resultFields,
  bind(ctx) {
    const bind = (name: Channel): HostIpcBinding => (args, request) => {
      getHostDocumentLifetime(request);
      return ctx.captureImPairing(request, name)(args);
    };
    return Object.fromEntries((Object.keys(resultFields) as Channel[]).map(name => [name, bind(name)]));
  },
} satisfies HostFamilyAssembly;
