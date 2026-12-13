import { openManagementAuthorization } from '../host-settings/managementAuthorization.js';
import { registerCloudImCall } from '../host-settings/managementCalls.js';
import { routePersonalImCall } from './clientImControl.js';

import path from 'node:path';
import { botProfiles } from '../localDb/schema';
import { eq } from 'drizzle-orm';
import { authorizedIMessageRoute, personalFeishuReply, readBotImConnection } from './shared/botImConnectionStore';
import { app, ipcMain, BrowserWindow, net, shell } from 'electron';
import { fetch as undiciFetch, type RequestInit as UndiciRequestInit } from 'undici';

import {
  createIM,
  BlueBubblesIM,
  LocalWebhookReceiver,
  createDiscordIM,
  createDingTalkIM,
  createFeishuIM,
  createTelegramIM,
  createWecomIM,
  type DingTalkIM,
  type DiscordChannelAccessStore,
  type DiscordIM,
  type DiscordIMOptions,
  type FeishuIM,
  type IMHost,
  type TelegramBehaviorConfig,
  type TelegramIM,
  type WecomIM,
} from '@cindy/im';
import { TencentIlinkTransport } from '@cindy/wechat-ilink';

import { inboundFileStaging } from './shared/inboundFileStaging';
import { createImMediaCache } from './shared/imMediaCache.js';
import { createLogger } from '../logger';
import { resolveSafe as resolveXdtImageUrl } from '../imageCacheStore.desktop';
import { resolveSafe as resolveCindyMediaUrl } from '../cindy-media/blobStore.desktop';
import {
  integrationCacheGet,
  integrationCachePut,
} from '../cindy-media/integrationCache';
import { pinBlob } from '../cindy-media/ledger';
import { t } from '../i18n.desktop';
import { discordUiText } from './discord/uiText';
import { discordChannelAccessStore } from './discord/channelAccessStore';
import { discordFinalTextStorage } from './discord/finalTextStorage';
import { openDiscordWebSocket } from './discord/gatewaySocket';
import { createOutboundHttpAgent, guardedOutboundFetch, resolveOutboundDispatcher } from '../maker-host/outbound-fetch.desktop.js';
import { telegramUiText } from './telegram/uiText';
import {
  patchTelegramBehavior,
  patchTelegramPersona,
  readTelegramBehavior,
  readTelegramPersona,
  setTelegramGroupActivation,
} from './telegram/behaviorStore';
import { listTelegramKnownGroups } from './telegram/groupWindow';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { imHostAccountScope } from './accountScopeBridge';
import { blueBubblesStateStorage } from './imessage/storage';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { ownerScopedImSecrets, assertOwnerScopeSettledForWrite } from './ownerScopedStorage';
import { captureImAccountGeneration, isImAccountGenerationCurrent } from './accountBoundary';
import { getDbClient } from '../localDb/client/current';
import { WechatIM, WECHAT_AUTH_BASE_URL } from './wechat/WechatIM';
import {
  WECHAT_COMPATIBILITY_POLICY_PRODUCTION_CONFIG,
  WechatCompatibilityPolicyService,
} from './wechat/compatibilityPolicy';
import { fetchPublicImageBytes } from './publicImageFetch';
import { buildPersonalBotCommandMenu } from './shared/botCommands';
import { createPersonalTelegramTransport } from './telegram/personalTransport.js';
import { shouldAnnounceFeishuLifecycle } from './feishu/lifecycleAnnouncements';
import './transportText';
import { imChatMembersAllowed } from './shared/chatSettingsStore';
import { clearPersonalChannelState } from './shared/personalChannelIpc';
import { readPersonalChannelChoice, type PersonalChannel } from './shared/personalChannelStore';

const PERSONAL_DISCONNECT_CHANNEL: Partial<Record<string, PersonalChannel>> = {
  'telegramBot:disconnect': 'telegram',
  'feishuBot:clear': 'feishu',
  'discordBot:disconnect': 'discord',
  'wecomBot:disconnect': 'wecom',
  'dingtalkBot:clear': 'dingtalk',
};

function personalChatMembersAllowed(channel: 'feishu' | 'discord' | 'wecom', botId: string, chatId: string): boolean {
  if (readPersonalChannelChoice(channel).companionBotId) return false;
  return imChatMembersAllowed(channel, botId, chatId);
}

const log = createLogger('im/host');

function resolveManagedImageAbsPath(url: string): string {
  return url.startsWith('cindy-media://')
    ? resolveCindyMediaUrl(url).absPath
    : resolveXdtImageUrl(url).absPath;
}

export async function postForm(
  url: string,
  form: URLSearchParams,
): Promise<{ status: number; body: unknown }> {
  const res = await net.fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) as unknown };
  } catch {
    return { status: res.status, body: { error: text || `HTTP ${res.status}` } };
  }
}

export async function getJson(
  url: string,
): Promise<{ status: number; body: unknown }> {
  const res = await net.fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) as unknown };
  } catch {
    return { status: res.status, body: { error: text || `HTTP ${res.status}` } };
  }
}

const host: IMHost = {
  accountScope: imHostAccountScope,
  paths: {
    feishuMediaDir: path.join(app.getPath('userData'), 'cc-agent', 'feishu-media'),
    discordMediaDir: path.join(app.getPath('userData'), 'cc-agent', 'discord-media'),
    telegramMediaDir: path.join(app.getPath('userData'), 'cc-agent', 'telegram-media'),
    wecomMediaDir: path.join(app.getPath('userData'), 'cc-agent', 'wecom-media'),
  },
  media: createImMediaCache({
    put: (...args) => integrationCachePut(...args),
    get: (...args) => integrationCacheGet(...args),
    pin: hash => pinBlob(hash),
    resolveImage: resolveManagedImageAbsPath,
    fetchPublicImage: (url, maxBytes) => fetchPublicImageBytes(url, maxBytes),
  }),
  files: inboundFileStaging,
  secrets: ownerScopedImSecrets,
  ipc: {
    throwIpcError,
    handle(channel, handler) {
      const disconnectChannel = PERSONAL_DISCONNECT_CHANNEL[channel];
      const wrapped = disconnectChannel
        ? async (payload: unknown) => {
            const ownerKey = activeOwnerScopeKey();
            const domestic = disconnectChannel === 'wecom' || disconnectChannel === 'dingtalk';
            const generation = domestic ? captureImAccountGeneration() : null;
            const assertCurrent = () => {
              if (!domestic) return;
              assertOwnerScopeSettledForWrite(ownerKey);
              if (generation === null || !isImAccountGenerationCurrent(generation))
                throwIpcError('PRECONDITION_FAILED', 'Domestic IM owner changed');
            };
            assertCurrent();
            const result = await handler(payload);
            assertCurrent();
            await clearPersonalChannelState(disconnectChannel, ownerKey);
            return result;
          }
        : handler;
      const routed = routePersonalImCall(channel, wrapped);
      registerCloudImCall(channel, routed);
      ipcMain.handle(channel, (e, payload) => {
        assertTrustedAppRendererEvent(e);
        return routed(payload);
      });
    },
    broadcast(channel, payload) {
      for (const w of BrowserWindow.getAllWindows()) {
        if (!w.isDestroyed()) w.webContents.send(channel, payload);
      }
    },
  },
  httpPostForm: postForm,
  httpGetJson: getJson,
  createLogger,
};

export const feishuIm: FeishuIM = createFeishuIM(host, {
  resultOnlyReplies: () => personalFeishuReply()?.progressCard === false,
  reactionsEnabled: () => personalFeishuReply()?.reactions !== false,
  shouldAnnounceLifecycle: shouldAnnounceFeishuLifecycle,
  guests: (chatId) => personalChatMembersAllowed('feishu', feishuIm.getBotAppId() ?? '', chatId),
});
export function createBotFeishuIM(secretKeyPrefix: string, connectionId: string): FeishuIM {
  return createFeishuIM(host, {
    secretKeyPrefix,
    ipc: false,
    guests: true,
    shouldAnnounceLifecycle: shouldAnnounceFeishuLifecycle,
    resultOnlyReplies: () => readBotImConnection(connectionId)?.feishuReply?.progressCard === false,
    reactionsEnabled: () => readBotImConnection(connectionId)?.feishuReply?.reactions !== false,
  });
}

type DiscordGatewayOptions = NonNullable<DiscordIMOptions['gatewayOptions']>;
const discordGatewayOptions: DiscordGatewayOptions = {
  createWebSocket: (url, options, isCurrent) => openDiscordWebSocket(url, options, createOutboundHttpAgent, () => {
    if (!isCurrent()) throw new Error('Discord Gateway connection changed');
  }),
  async makeRequest(url, init, sdkRequest) {
    const dispatcher = await resolveOutboundDispatcher(url, { signal: init.signal ?? undefined });
    if (!dispatcher) return sdkRequest(url, init);
    return undiciFetch(url, {
      method: init.method,
      headers: new Headers(init.headers as HeadersInit),
      body: init.body as UndiciRequestInit['body'],
      signal: init.signal,
      redirect: 'manual',
      dispatcher,
    });
  },
};

export const discordIm = createDiscordIM(host, {
  gatewayOptions: discordGatewayOptions,
  requestAttachment: (url, signal) => guardedOutboundFetch(url, { signal, redirect: 'error' }, () => {}),
  finalTextStorage: () => discordFinalTextStorage('personal', true),
  channelAccess: discordChannelAccessStore,
  ownerOnlyCardNotice: () => t('settings.discordBot.channels.ownerOnlyCardNotice'),
  resolveImageUrl: resolveManagedImageAbsPath,
  expiredCardNotice: () => discordUiText.expiredCardNotice,
  ownerNoticeText: (phase) => t(`settings.discordBot.ownerNotice.${phase}`),
  admitMember: (lane) =>
    personalChatMembersAllowed('discord', discordIm.botContextId, `${lane.guildId}/${lane.channelId}`),
});
export const telegramIm = createPersonalTelegramTransport(host, {
  resolveImageUrl: resolveManagedImageAbsPath,
  expiredCardNotice: () => telegramUiText.expiredCardNotice,
  behavior: readTelegramBehavior,
  translate: key => t(key),
});
export function createBotTelegramIM(
  secretKeyPrefix: string,
  options: { behavior: () => TelegramBehaviorConfig },
): TelegramIM {
  return createTelegramIM(host, {
    resolveImageUrl: resolveManagedImageAbsPath,
    expiredCardNotice: () => telegramUiText.expiredCardNotice,
    ownerNoticeText: (phase) => t(`settings.telegramBot.ownerNotice.${phase}`),
    behavior: options.behavior,
    commandMenu: buildPersonalBotCommandMenu((key) => t(key), { surface: 'companion' }),
    secretKeyPrefix,
    ipc: false,
  });
}
export const dingtalkIm = createDingTalkIM(host, {
  fetcher: (input, init) => net.fetch(input instanceof URL ? input.toString() : input, init),
});
export const wecomIm: WecomIM = createWecomIM(host, {
  shouldAnnounceLifecycle: shouldAnnounceFeishuLifecycle,
  admitMember: (chatId) => personalChatMembersAllowed('wecom', wecomIm.getConfigState().botId ?? '', chatId),
});
export function createBotWecomIM(secretKeyPrefix: string): WecomIM {
  return createWecomIM(host, { secretKeyPrefix, ipc: false });
}
export function createBotDingTalkIM(secretKeyPrefix: string): DingTalkIM {
  return createDingTalkIM(host, {
    fetcher: (input, init) => net.fetch(input instanceof URL ? input.toString() : input, init),
    secretKeyPrefix,
    ipc: false,
  });
}
export function createBotDiscordIM(
  secretKeyPrefix: string,
  options: { channelAccess?: DiscordChannelAccessStore } = {},
): DiscordIM {
  return createDiscordIM(host, {
    gatewayOptions: discordGatewayOptions,
    requestAttachment: (url, signal) => guardedOutboundFetch(url, { signal, redirect: 'error' }, () => {}),
    finalTextStorage: () => discordFinalTextStorage(secretKeyPrefix, false),
    ...(options.channelAccess ? { channelAccess: options.channelAccess } : {}),
    ownerOnlyCardNotice: () => t('settings.discordBot.channels.ownerOnlyCardNotice'),
    resolveImageUrl: resolveManagedImageAbsPath,
    expiredCardNotice: () => discordUiText.expiredCardNotice,
    ownerNoticeText: (phase) => t(`settings.discordBot.ownerNotice.${phase}`),
    secretKeyPrefix,
    ipc: false,
  });
}
export function registerTelegramBotConfigIpc(): void {
  registerCloudImCall('feishuBot:reconnect', routePersonalImCall('feishuBot:reconnect', () => feishuIm.reconnect()));
  const handlers: Record<string, (payload: unknown) => unknown> = {
    'telegramBot:get-behavior': () => readTelegramBehavior(),
    'telegramBot:set-behavior': (patch) =>
      patchTelegramBehavior((patch ?? {}) as Parameters<typeof patchTelegramBehavior>[0]),
    'telegramBot:list-groups': async () => {
      const groups = await listTelegramKnownGroups(telegramIm.botContextId);
      const activation = readTelegramBehavior().groupActivation ?? {};
      return {
        groups: groups.map((g) => ({
          chatId: g.chatId,
          chatName: g.chatName,
          activation: activation[g.chatId] ?? 'mention',
        })),
      };
    },
    'telegramBot:set-group-activation': (payload) => {
      const p = (payload ?? {}) as { chatId?: string; mode?: string };
      const chatId = typeof p.chatId === 'string' && /^-?\d+$/.test(p.chatId) ? p.chatId : null;
      const mode = p.mode === 'always' ? 'always' : 'mention';
      if (!chatId) return readTelegramBehavior();
      return setTelegramGroupActivation(chatId, mode);
    },
    'telegramBot:get-persona': () => readTelegramPersona(),
    'telegramBot:set-persona': async (payload) => {
      const p = (payload ?? {}) as { botName?: string; soul?: string; syncProfile?: boolean };
      const persona = patchTelegramPersona({
        ...(typeof p.botName === 'string' ? { botName: p.botName } : {}),
        ...(typeof p.soul === 'string' ? { soul: p.soul } : {}),
      });
      let profileSynced: boolean | undefined;
      if (p.syncProfile === true) {
        profileSynced = await telegramIm.syncBotProfileName(persona.botName);
      }
      return { persona, ...(profileSynced !== undefined ? { profileSynced } : {}) };
    },
  };
  for (const [channel, handler] of Object.entries(handlers)) {
    const routed = routePersonalImCall(channel, handler);
    registerCloudImCall(channel, routed);
    ipcMain.handle(channel, (e, payload) => {
      assertTrustedAppRendererEvent(e);
      return routed(payload);
    });
  }
}

export const wechatCompatibilityPolicy = new WechatCompatibilityPolicyService({
  ...WECHAT_COMPATIBILITY_POLICY_PRODUCTION_CONFIG,
  cachePath: () =>
    path.join(
      app.getPath('userData'),
      'controlled-config',
      'wechat-compatibility-policy.v1.json',
    ),
  appVersion: () => app.getVersion(),
  fetch: (input, init) => net.fetch(input, init),
});
export const wechatIm = new WechatIM({
  host,
  getDbClient,
  createTransport: ({ credentials, onAuthorizationEvent }) =>
    new TencentIlinkTransport({
      baseUrl: credentials?.baseUrl ?? WECHAT_AUTH_BASE_URL,
      ...(credentials
        ? {
            token: credentials.botToken,
            appId: credentials.ilinkBotId,
          }
        : {}),
      botAgent: `Cindy/${app.getVersion()}`,
      fetch: (input, init) => net.fetch(input instanceof URL ? input.toString() : input, init),
      ...(onAuthorizationEvent
        ? {
            authorizationObserver: {
              onEvent: onAuthorizationEvent,
            },
          }
        : {}),
    }),
  openAuthorizationUrl: (url) => openManagementAuthorization(url, (target) => shell.openExternal(target)),
  captureAccountGeneration: captureImAccountGeneration,
  isAccountGenerationCurrent: isImAccountGenerationCurrent,
  isCompatibilityDisabled: () => wechatCompatibilityPolicy.isDisabled(),
});
wechatCompatibilityPolicy.subscribe((decision) => {
  void wechatIm.setCompatibilityDisabled(decision.disabled).catch(() => {
    log.warn('failed to apply personal WeChat compatibility policy');
  });
});
export const clientModeIm = createIM([wechatIm, dingtalkIm, wecomIm]);
export const im = createIM([
  feishuIm,
  discordIm,
  wechatIm,
  telegramIm,
  dingtalkIm,
  wecomIm,
]);

const localImReceivers = new Map<string, LocalWebhookReceiver>();
export function createBotIMessageIM(secretKeyPrefix: string, connectionId: string): BlueBubblesIM {
  return new BlueBubblesIM(host, {
    secretPrefix: secretKeyPrefix,
    storage: blueBubblesStateStorage(connectionId),
    contextId: () => readBotImConnection(connectionId)?.botContextId ?? null,
    delegatedGroupAlias: async (chat, authorization) => {
      const route = authorizedIMessageRoute(readBotImConnection(connectionId), chat, authorization);
      if (!route) return undefined;
      const [bot] = await getDbClient().drizzle.select({ name: botProfiles.displayName })
        .from(botProfiles).where(eq(botProfiles.id, route.botId)).limit(1);
      return bot?.name;
    },
    receiver: (listenHost, port) => {
      const key = `${listenHost}:${port}`;
      let receiver = localImReceivers.get(key);
      if (!receiver) { receiver = new LocalWebhookReceiver(listenHost, port); localImReceivers.set(key, receiver); }
      return receiver;
    },
  });
}
