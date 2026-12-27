import {
  BlueBubblesIM, LocalWebhookReceiver, createDiscordIM, createDingTalkIM, createFeishuIM,
  createTelegramIM, createWecomIM, type BlueBubblesOptions, type DiscordChannelAccessStore,
  type DiscordIMOptions, type DingTalkIMOptions, type FeishuIMOptions, type IMHost,
  type TelegramBehaviorConfig, type TelegramIMOptions, type WecomIMOptions,
} from '@cindy/im';
import { authorizedIMessageRoute, readBotImConnection } from './shared/botImConnectionStore.js';
import { buildPersonalBotCommandMenu } from './shared/botCommands.js';

export function createWebhookReceivers(): BlueBubblesOptions['receiver'] {
  const receivers = new Map<string, LocalWebhookReceiver>();
  return (host, port) => {
    const key = `${host}:${port}`;
    let receiver = receivers.get(key);
    if (!receiver) {
      receiver = new LocalWebhookReceiver(host, port);
      receivers.set(key, receiver);
    }
    return receiver;
  };
}

interface BotTransportPorts {
  translate(key: string): string;
  telegramExpired(): string;
  discordExpired(): string;
  resolveImageUrl(url: string): string;
  shouldAnnounceFeishuLifecycle(): boolean;
  discordLifecycle?: Pick<DiscordIMOptions, 'lifecycleAnnouncementDefault' | 'automaticLifecycleNotices'>;
  feishuRequestGuard?: FeishuIMOptions['requestGuard'];
  discordGatewayOptions: NonNullable<DiscordIMOptions['gatewayOptions']>;
  requestAttachment: NonNullable<DiscordIMOptions['requestAttachment']>;
  finalTextStorage(prefix: string): ReturnType<NonNullable<DiscordIMOptions['finalTextStorage']>>;
  dingTalkFetch: NonNullable<DingTalkIMOptions['fetcher']>;
  dingTalkClient?: DingTalkIMOptions['clientFactory'];
  wecomClient?: WecomIMOptions['clientFactory'];
  captureOwnership?: DingTalkIMOptions['captureOwnership'];
  telegramApi?: TelegramIMOptions['apiFactory'];
  storage(id: string): BlueBubblesOptions['storage'];
  receiver: BlueBubblesOptions['receiver'];
  botName(id: string): Promise<string | undefined>;
  check?(): void;
}

export function createBotImTransports(host: IMHost, ports: BotTransportPorts) {
  function read(id: string) {
    ports.check?.();
    return readBotImConnection(id);
  }
  return {
    createBotFeishuIM(secretKeyPrefix: string, connectionId: string) {
      return createFeishuIM(host, {
        secretKeyPrefix, ipc: false, guests: true,
        shouldAnnounceLifecycle: ports.shouldAnnounceFeishuLifecycle,
        requestGuard: ports.feishuRequestGuard,
        directTopics: () => read(connectionId)?.feishuReply?.directTopics === true,
        resultOnlyReplies: () => read(connectionId)?.feishuReply?.progressCard === false,
        reactionsEnabled: () => read(connectionId)?.feishuReply?.reactions !== false,
      });
    },
    createBotTelegramIM(secretKeyPrefix: string, options: { behavior: () => TelegramBehaviorConfig }) {
      return createTelegramIM(host, {
        resolveImageUrl: ports.resolveImageUrl,
        expiredCardNotice: ports.telegramExpired,
        ownerNoticeText: phase => ports.translate(`settings.telegramBot.ownerNotice.${phase}`),
        behavior: options.behavior,
        commandMenu: buildPersonalBotCommandMenu(ports.translate, { surface: 'companion' }),
        apiFactory: ports.telegramApi,
        secretKeyPrefix, ipc: false,
      });
    },
    createBotWecomIM(secretKeyPrefix: string) {
      return createWecomIM(host, {
        secretKeyPrefix, ipc: false, captureOwnership: ports.captureOwnership, clientFactory: ports.wecomClient,
      });
    },
    createBotDingTalkIM(secretKeyPrefix: string) {
      return createDingTalkIM(host, {
        fetcher: ports.dingTalkFetch, captureOwnership: ports.captureOwnership, clientFactory: ports.dingTalkClient,
        secretKeyPrefix, ipc: false,
      });
    },
    createBotDiscordIM(secretKeyPrefix: string, options: { channelAccess?: DiscordChannelAccessStore } = {}) {
      return createDiscordIM(host, {
        gatewayOptions: ports.discordGatewayOptions,
        requestAttachment: ports.requestAttachment,
        finalTextStorage: () => ports.finalTextStorage(secretKeyPrefix),
        ...(options.channelAccess ? { channelAccess: options.channelAccess } : {}),
        ownerOnlyCardNotice: () => ports.translate('settings.discordBot.channels.ownerOnlyCardNotice'),
        resolveImageUrl: ports.resolveImageUrl,
        expiredCardNotice: ports.discordExpired,
        ownerNoticeText: phase => ports.translate(`settings.discordBot.ownerNotice.${phase}`),
        ...ports.discordLifecycle,
        secretKeyPrefix, ipc: false,
      });
    },
    createBotIMessageIM(secretKeyPrefix: string, connectionId: string) {
      return new BlueBubblesIM(host, {
        secretPrefix: secretKeyPrefix,
        storage: ports.storage(connectionId),
        contextId: () => read(connectionId)?.botContextId ?? null,
        delegatedGroupAlias: async (chat, authorization) => {
          const route = authorizedIMessageRoute(read(connectionId), chat, authorization);
          if (!route) return undefined;
          const name = await ports.botName(route.botId);
          ports.check?.();
          return name;
        },
        receiver: ports.receiver,
      });
    },
  };
}
