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
import { createImHookReadsCore, type ImHookReadScope, type TelegramKnownGroupView } from '../agent/imHookReadsCore.js';
import type { HostIpcBinding, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { wireImHookReads } from './wiring/im-hook-reads.js';

type Source = ReturnType<typeof wireImHookReads>;
declare module './family-ports.js' {
  interface HostFamilySources extends Source {}
}

const required = 'required', optional = 'optional';

const groupBotSettingsFields = {
  'result[*]': {
    settings: required,
    runtime: required,
  } satisfies ResultFields<GroupBotSettingsEntry>,
  'result[*].settings': {
    projectMode: required,
    projectDir: required,
    modelRoute: required,
    systemPrompt: required,
    allowGuestMemory: required,
    whoCanAsk: required,
    trustedMemberIds: required,
    guestPermission: required,
    idleGuestLimitEnabled: required,
    idleGuestLimitMax: required,
  } satisfies ResultFields<GroupBotSettings>,
  'result[*].settings.modelRoute': {
    agentKind: required,
    model: required,
    providerId: optional,
    effort: optional,
    fastMode: optional,
    modelGroup: optional,
    agentDeviceId: optional,
  } satisfies ResultFields<GroupBotModelRouteOverride>,
  'result[*].runtime': {
    consecutiveGuestReplies: required,
    guestPaused: required,
    lastOwnerSeq: required,
  } satisfies ResultFields<GroupBotRuntimeState>,
};

export const imHookReadsFamily = {
  family: 'im-hook-reads',
  ports: { captureImHookReads: 'lazy' },
  resultFields: {
    'botImConnection:get-imessage-config': {
      result: {
        serverUrl: required,
        ownerAddress: required,
        listenHost: required,
        listenPort: required,
        chatGuids: required,
        groupAliases: optional,
        mentionAddress: optional,
        selfAccountAddresses: optional,
      } satisfies ResultFields<BlueBubblesConfig>,
    },
    'maker:group-bot-settings:list': groupBotSettingsFields,
    'maker:hook-control:telegram-behavior-get': {
      result: { behavior: required } satisfies ResultFields<{ behavior: TelegramHookBehaviorState }>,
      'result.behavior': {
        bound: required,
        bindingId: required,
        emojiReactions: required,
        replyQuoteDm: required,
        replyQuoteGroup: required,
        groupActivation: required,
      } satisfies ResultFields<TelegramHookBehaviorState>,
    },
    'maker:hook-control:workspace-provider-source-get': {
      result: { entries: required } satisfies ResultFields<{ entries: HookWorkspaceProviderSourceEntry[] }>,
      'result.entries[]': {
        channel: required,
        teamId: required,
        workspace: required,
        providerId: required,
        agentDeviceId: optional,
        modelGroup: optional,
      } satisfies ResultFields<HookWorkspaceProviderSourceEntry>,
    },
    'telegramBot:get-behavior': {
      result: {
        emojiReactions: required,
        replyQuoteGroup: required,
        replyQuoteDm: required,
        groupActivation: optional,
      } satisfies ResultFields<TelegramBehaviorConfig>,
    },
    'telegramBot:get-persona': {
      result: { botName: required, soul: required } satisfies ResultFields<TelegramPersonaConfig>,
    },
    'telegramBot:list-groups': {
      result: { groups: required } satisfies ResultFields<{ groups: TelegramKnownGroupView[] }>,
      'result.groups[]': {
        chatId: required,
        chatName: required,
        activation: required,
      } satisfies ResultFields<TelegramKnownGroupView>,
    },
  },
  bind(ctx) {
    const core = createImHookReadsCore();
    const bind = (run: (scope: ImHookReadScope, args: readonly unknown[]) => Promise<unknown>): HostIpcBinding =>
      (args, caller) => run(ctx.captureImHookReads(caller), args);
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
