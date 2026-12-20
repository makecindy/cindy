import type { TelegramBehaviorConfig } from '@cindy/im';
import type {
  BotImConnectionLane,
  BotImConnectionLanesPayload,
} from '../../../desktop/src/shared/botImConnection.js';
import type { TelegramPersonaConfig } from '../../../desktop/src/main/im/telegram/behaviorStore.js';
import {
  createImColdSettingsCore,
  type DiscordLifecycleSetResult,
  type TelegramPersonaSetResult,
} from '../agent/imColdSettingsCore.js';
import type { HostIpcBinding, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { wireImConnections } from './wiring/im-connections.js';

type Source = ReturnType<typeof wireImConnections>;
declare module './family-ports.js' {
  interface HostFamilySources extends Source {}
}

const required = 'required', optional = 'optional';

const telegramBehaviorFields = {
  result: {
    emojiReactions: required,
    replyQuoteGroup: required,
    replyQuoteDm: required,
    groupActivation: optional,
  } satisfies ResultFields<TelegramBehaviorConfig>,
};

const telegramPersonaSetFields = {
  result: {
    persona: required,
    profileSynced: optional,
  } satisfies ResultFields<TelegramPersonaSetResult>,
  'result.persona': {
    botName: required,
    soul: required,
  } satisfies ResultFields<TelegramPersonaConfig>,
};

const lanesFields = {
  result: {
    connectionId: required,
    lanes: required,
  } satisfies ResultFields<BotImConnectionLanesPayload>,
  'result.lanes[]': {
    sessionId: required,
    kind: required,
    chatId: required,
    threadId: required,
    name: required,
    state: required,
    lastActivityAt: required,
    contextMessageCount: required,
  } satisfies ResultFields<BotImConnectionLane>,
};

export const imColdSettingsFamily = {
  family: 'im-cold-settings',
  ports: { captureImColdSettings: 'lazy' },
  resultFields: {
    'botImConnection:archive-lane': lanesFields,
    'botImConnection:list-lanes': lanesFields,
    'botImConnection:reset-lane': lanesFields,
    'discordBot:set-lifecycle-announcement': {
      result: { ok: required, lifecycleAnnouncement: required } satisfies ResultFields<DiscordLifecycleSetResult>,
    },
    'feishuBot:set-lifecycle-announcement': {
      result: { ok: required } satisfies ResultFields<{ ok: true }>,
    },
    'telegramBot:set-behavior': telegramBehaviorFields,
    'telegramBot:set-group-activation': telegramBehaviorFields,
    'telegramBot:set-persona': telegramPersonaSetFields,
  },
  bind(ctx) {
    const core = createImColdSettingsCore();
    const bind = <T>(run: (scope: ReturnType<Source['captureImColdSettings']>, payload: unknown) => Promise<T>): HostIpcBinding =>
      ([payload], caller) => run(ctx.captureImColdSettings(caller), payload);
    return {
      'botImConnection:archive-lane': bind((scope, payload) => core.archiveBotImLane(scope, payload)),
      'botImConnection:list-lanes': bind((scope, payload) => core.listBotImLanes(scope, payload)),
      'botImConnection:reset-lane': bind((scope, payload) => core.resetBotImLane(scope, payload)),
      'discordBot:set-lifecycle-announcement': bind((scope, payload) => core.setDiscordLifecycleAnnouncement(scope, payload)),
      'feishuBot:set-lifecycle-announcement': bind((scope, payload) => core.setFeishuLifecycleAnnouncement(scope, payload)),
      'telegramBot:set-behavior': bind((scope, payload) => core.setTelegramBehavior(scope, payload)),
      'telegramBot:set-group-activation': bind((scope, payload) => core.setTelegramGroupActivation(scope, payload)),
      'telegramBot:set-persona': bind((scope, payload) => core.setTelegramPersona(scope, payload)),
    };
  },
} satisfies HostFamilyAssembly;
