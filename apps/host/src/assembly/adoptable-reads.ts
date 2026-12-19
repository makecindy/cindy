import type { BlueBubblesConfig, TelegramBehaviorConfig } from '@cindy/im';
import type {
  GroupBotModelRouteOverride,
  GroupBotRuntimeState,
  GroupBotSettings,
  GroupBotSettingsEntry,
} from '../../../desktop/src/shared/groupBotSettings.js';
import type {
  HookWorkspaceProviderSourceEntry,
  TelegramHookBehaviorState,
} from '../../../desktop/src/shared/hookControlIpc.js';
import type { TelegramPersonaConfig } from '../../../desktop/src/main/im/telegram/behaviorStore.js';
import { createAdoptableReadsCore, type TelegramKnownGroupView } from '../agent/adoptableReadsCore.js';
import type { HostIpcBinding, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { wireAdoptableReads } from './wiring/adoptable-reads.js';

type Source = ReturnType<typeof wireAdoptableReads>;
declare module './family-ports.js' {
  interface HostFamilySources extends Source {}
}

const iMessageFields = {
  serverUrl: 'required',
  ownerAddress: 'required',
  listenHost: 'required',
  listenPort: 'required',
  chatGuids: 'required',
  groupAliases: 'optional',
  mentionAddress: 'optional',
  selfAccountAddresses: 'optional',
} as const satisfies ResultFields<BlueBubblesConfig>;

const groupBotModelRouteFields = {
  agentKind: 'required',
  model: 'required',
  providerId: 'optional',
  effort: 'optional',
  fastMode: 'optional',
  modelGroup: 'optional',
  agentDeviceId: 'optional',
} as const satisfies ResultFields<GroupBotModelRouteOverride>;

const groupBotSettingsFields = {
  projectMode: 'required',
  projectDir: 'required',
  modelRoute: 'required',
  systemPrompt: 'required',
  allowGuestMemory: 'required',
  whoCanAsk: 'required',
  trustedMemberIds: 'required',
  guestPermission: 'required',
  idleGuestLimitEnabled: 'required',
  idleGuestLimitMax: 'required',
} as const satisfies ResultFields<GroupBotSettings>;

const groupBotRuntimeFields = {
  consecutiveGuestReplies: 'required',
  guestPaused: 'required',
  lastOwnerSeq: 'required',
} as const satisfies ResultFields<GroupBotRuntimeState>;

const groupBotEntryFields = {
  settings: 'required',
  runtime: 'required',
} as const satisfies ResultFields<GroupBotSettingsEntry>;

const officialBehaviorFields = {
  bound: 'required',
  bindingId: 'required',
  emojiReactions: 'required',
  replyQuoteDm: 'required',
  replyQuoteGroup: 'required',
  groupActivation: 'required',
} as const satisfies ResultFields<TelegramHookBehaviorState>;

const workspaceProviderSourceFields = {
  channel: 'required',
  teamId: 'required',
  workspace: 'required',
  providerId: 'required',
  agentDeviceId: 'optional',
  modelGroup: 'optional',
} as const satisfies ResultFields<HookWorkspaceProviderSourceEntry>;

const personalBehaviorFields = {
  emojiReactions: 'required',
  replyQuoteGroup: 'required',
  replyQuoteDm: 'required',
  groupActivation: 'optional',
} as const satisfies ResultFields<TelegramBehaviorConfig>;

const personalPersonaFields = {
  botName: 'required',
  soul: 'required',
} as const satisfies ResultFields<TelegramPersonaConfig>;

const personalGroupFields = {
  chatId: 'required',
  chatName: 'required',
  activation: 'required',
} as const satisfies ResultFields<TelegramKnownGroupView>;

export const adoptableReadsFamily = {
  family: 'adoptable-reads',
  ports: { captureAdoptableReads: 'lazy' },
  resultFields: {
    'botImConnection:get-imessage-config': { result: iMessageFields },
    'maker:group-bot-settings:list': {
      'result[*]': groupBotEntryFields,
      'result[*].settings': groupBotSettingsFields,
      'result[*].settings.modelRoute': groupBotModelRouteFields,
      'result[*].runtime': groupBotRuntimeFields,
    },
    'maker:hook-control:telegram-behavior-get': {
      result: { behavior: 'required' },
      'result.behavior': officialBehaviorFields,
    },
    'maker:hook-control:workspace-provider-source-get': {
      result: { entries: 'required' },
      'result.entries[]': workspaceProviderSourceFields,
    },
    'telegramBot:get-behavior': { result: personalBehaviorFields },
    'telegramBot:get-persona': { result: personalPersonaFields },
    'telegramBot:list-groups': {
      result: { groups: 'required' },
      'result.groups[]': personalGroupFields,
    },
  },
  bind(ctx) {
    const core = createAdoptableReadsCore();
    const bind = (run: (scope: ReturnType<Source['captureAdoptableReads']>, args: readonly unknown[]) => Promise<unknown>): HostIpcBinding =>
      (args, caller) => run(ctx.captureAdoptableReads(caller), args);
    return {
      'botImConnection:get-imessage-config': bind((scope, [payload]) => core.readIMessageConfig(scope, payload)),
      'maker:group-bot-settings:list': bind((scope, [groupId]) => core.listGroupBotSettings(scope, groupId)),
      'maker:hook-control:telegram-behavior-get': bind((scope, [payload]) => core.readOfficialTelegramBehavior(scope, payload)),
      'maker:hook-control:workspace-provider-source-get': bind(scope => core.readWorkspaceProviderSources(scope)),
      'telegramBot:get-behavior': bind(scope => core.readTelegramBehavior(scope)),
      'telegramBot:get-persona': bind(scope => core.readTelegramPersona(scope)),
      'telegramBot:list-groups': bind(scope => core.listTelegramGroups(scope)),
    };
  },
} satisfies HostFamilyAssembly;
