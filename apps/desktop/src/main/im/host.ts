import { openManagementAuthorization } from '../host-settings/managementAuthorization.js';
import { registerCloudImCall } from '../host-settings/managementCalls.js';
/**
 * main/im/host.ts
 * ---------------------------------------------------------------------------
 * Compose the IM facade for this electron app: build the IMHost adapter
 * (secrets / ipc / paths) and instantiate one FeishuIM. Other channels would
 * be added to the `createIM([...])` array.
 *
 * @cindy/im is electron-free; this file is the *only* place that translates
 * between Electron APIs (safeStorage / ipcMain / BrowserWindow / app.getPath)
 * and the IMHost contract.
 */

import path from 'node:path';
import { botProfiles } from '../localDb/schema';
import { eq } from 'drizzle-orm';
import { authorizedIMessageRoute, readBotImConnection } from './shared/botImConnectionStore';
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
import { ownerScopedImSecrets } from './ownerScopedStorage';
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
// lizi-im 传输层文案随界面语言：注册一次解析器，缺 key 时回退包内中文。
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

/**
 * 设置页那份个人机器人的「群成员也能提问」(由 Cindy 自己回复时)。交给伙伴回复期间「群聊」总表
 * 收起, 这几个原本只认主人的平台照旧只认主人。
 */
function personalChatMembersAllowed(channel: 'feishu' | 'discord' | 'wecom', botId: string, chatId: string): boolean {
  if (readPersonalChannelChoice(channel).companionBotId) return false;
  return imChatMembersAllowed(channel, botId, chatId);
}

const log = createLogger('im/host');

/** IM 托管媒体 URL → 绝对路径:媒体总仓 cindy-media 与历史 xdt-image 双协议。 */
function resolveManagedImageAbsPath(url: string): string {
  return url.startsWith('cindy-media://')
    ? resolveCindyMediaUrl(url).absPath
    : resolveXdtImageUrl(url).absPath;
}

/** 表单 POST: 飞书授权协议与各渠道 API 共用的唯一出口。 */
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

/** JSON GET: 企微扫码建机器人等协议共用的出口(经 Electron net.fetch 走系统代理)。 */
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
  // cindy-media 媒体总仓回调(规则 25):IM 入站图片按平台 token
  // 免重下、内容寻址去重、isCache=true 吃缓存回收策略;包侧只摸字节和字符串。
  media: createImMediaCache({
    put: (...args) => integrationCachePut(...args),
    get: (...args) => integrationCacheGet(...args),
    pin: hash => pinBlob(hash),
    resolveImage: resolveManagedImageAbsPath,
    fetchPublicImage: (url, maxBytes) => fetchPublicImageBytes(url, maxBytes),
  }),
  // 入站非媒体文件: 按账号暂存, 路由到任务后由 turnRunner 移入任务附件目录;
  // 不再写下方 paths 里的 cc-agent/*-media(冻结的历史兼容层, 仅供读取旧消息)。
  files: inboundFileStaging,
  secrets: ownerScopedImSecrets,
  ipc: {
    throwIpcError,
    handle(channel, handler) {
      const disconnectChannel = PERSONAL_DISCONNECT_CHANNEL[channel];
      const wrapped = disconnectChannel
        ? async (payload: unknown) => {
            const ownerKey = activeOwnerScopeKey();
            const result = await handler(payload);
            await clearPersonalChannelState(disconnectChannel, ownerKey);
            return result;
          }
        : handler;
      registerCloudImCall(channel, wrapped);
      // IM 凭证/配置通道(set-config/get-status/disconnect 等)全部是敏感面:
      // 统一在适配器入口验可信 app renderer, 包侧 handler 拿不到 event 也
      // 不会漏鉴权(review P1 — 不受信 WebContents 不得读 owner id/换 token)。
      ipcMain.handle(channel, (e, payload) => {
        assertTrustedAppRendererEvent(e);
        return wrapped(payload);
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
  shouldAnnounceLifecycle: shouldAnnounceFeishuLifecycle,
  // 设置 → IM 机器人 → 飞书 →「群聊」里勾了「群成员也能提问」的群(按群现读)。
  guests: (chatId) => personalChatMembersAllowed('feishu', feishuIm.getBotAppId() ?? '', chatId),
});
/**
 * 伙伴自有飞书 / Lark 连接的传输层实例: 凭证与 TOFU 主人按连接前缀隔离、不注册设置卡
 * IPC。非主人仅可通过群 @ 进业务层，私聊只认已绑定主人。
 */
export function createBotFeishuIM(secretKeyPrefix: string): FeishuIM {
  return createFeishuIM(host, {
    secretKeyPrefix,
    ipc: false,
    guests: true,
    shouldAnnounceLifecycle: shouldAnnounceFeishuLifecycle,
  });
}

type DiscordGatewayOptions = NonNullable<DiscordIMOptions['gatewayOptions']>;
const discordGatewayOptions: DiscordGatewayOptions = {
  createWebSocket: (url, options, isCurrent) => openDiscordWebSocket(url, options, createOutboundHttpAgent, () => {
    if (!isCurrent()) throw new Error('Discord Gateway connection changed');
  }),
  async makeRequest(url, init, sdkRequest) {
    // The REST discovery request also needs the proxy in order to reach the
    // socket factory. Use the same undici version as the proxy dispatcher.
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
  // 白名单里的频道再按「群聊」总表的「群成员也能提问」放行成员(按频道现读)。
  admitMember: (lane) =>
    personalChatMembersAllowed('discord', discordIm.botContextId, `${lane.guildId}/${lane.channelId}`),
});
export const telegramIm = createPersonalTelegramTransport(host, {
  resolveImageUrl: resolveManagedImageAbsPath,
  expiredCardNotice: () => telegramUiText.expiredCardNotice,
  // 行为配置 getter: transport 每次使用时现读 → 设置卡改动即生效。
  behavior: readTelegramBehavior,
  translate: key => t(key),
});
/**
 * 伙伴自有 Telegram 连接的传输层实例: 与设置页那份同一套宿主能力, 但凭证按连接
 * 前缀隔离、不注册设置卡 IPC；私聊只认已绑定主人，群参与方式沿用原配置。
 * 行为配置由连接记录给(群参与模式按连接各一份, 表情 / 引用档位用默认值 —— 伙伴的
 * 身份与分寸来自它的 SOUL, 不读设置页的人格); 命令菜单去掉交给伙伴后不在渠道里改的
 * 模型 / 权限 / 工作目录三条。
 */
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
  // 「群聊」总表里勾了「群成员也能提问」的群(按群现读)。
  admitMember: (chatId) => personalChatMembersAllowed('wecom', wecomIm.getConfigState().botId ?? '', chatId),
});
/**
 * 伙伴自有企业微信 / 钉钉 / Discord 连接的传输层实例: 与设置页那份同一套宿主能力,
 * 凭证按连接前缀隔离、不注册设置卡 IPC。三者的主人认定沿用各自传输层(企业微信 / 钉钉
 * TOFU 首个私聊者, Discord 填主人 id), 群消息只有企业微信与钉钉有(钉钉 @ 触发)。
 */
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
    // 服务器频道白名单按连接各一份、由连接记录提供（缺省 = 不开放任何频道）。
    ...(options.channelAccess ? { channelAccess: options.channelAccess } : {}),
    ownerOnlyCardNotice: () => t('settings.discordBot.channels.ownerOnlyCardNotice'),
    resolveImageUrl: resolveManagedImageAbsPath,
    expiredCardNotice: () => discordUiText.expiredCardNotice,
    ownerNoticeText: (phase) => t(`settings.discordBot.ownerNotice.${phase}`),
    secretKeyPrefix,
    ipc: false,
  });
}
/**
 * Telegram 个人 bot 的行为/人格/群参与配置 IPC(设置卡数据通道)。
 * 必须由 bootstrap 显式调用(与 im.registerIpc() 同期) — 不能放模块顶层:
 * host.ts 被 mock 掉 electron 的单测传递 import 时, 顶层 ipcMain.handle
 * 会在收集期炸掉(2026-07-30 全量门禁 device-link TEST_COLLECT_FAILED 教训)。
 * payload 在 store 内白名单校验, 未知字段/非法值一律丢弃。
 */
export function registerTelegramBotConfigIpc(): void {
  registerCloudImCall('feishuBot:reconnect', () => feishuIm.reconnect());
  // 每个 handler 先验事件来自可信 app renderer(与 bootstrap 内敏感通道同口径):
  // 共享的 host.ipc.handle 适配器会丢弃 event, 所以这组通道直接走 ipcMain。
  // The same domain functions back the owner's cloud settings page (cloud:im-settings:v1).
  const handlers: Record<string, (payload: unknown) => unknown> = {
    'telegramBot:get-behavior': () => readTelegramBehavior(),
    'telegramBot:set-behavior': (patch) =>
      patchTelegramBehavior((patch ?? {}) as Parameters<typeof patchTelegramBehavior>[0]),
    // 群聊节: 已知群列表(窗口表 distinct chat)+ per-chat 参与模式读写。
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
    // 人格配置(soul + 名字); 保存后可选把名字同步到 Telegram 资料页(setMyName)。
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
    registerCloudImCall(channel, handler);
    ipcMain.handle(channel, (e, payload) => {
      assertTrustedAppRendererEvent(e);
      return handler(payload);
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
  publishExpiry: async (rows, generation) => {
    const { broadcastMessageRow } = await import('../localDb/ipc/messages');
    if (!isImAccountGenerationCurrent(generation)) return;
    for (const row of rows) {
      broadcastMessageRow(row.sessionId, {
        id: row.id, clientId: row.id, rowid: row.rowid, sessionId: row.sessionId,
        role: 'assistant', content: row.text, toolUseId: null, agentMeta: null,
        createdAt: new Date(row.createdAt).toISOString(),
      });
    }
  },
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
