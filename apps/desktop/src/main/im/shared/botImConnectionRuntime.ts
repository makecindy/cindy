import { BLUEBUBBLES_SECRET_KEYS, parseBlueBubblesConfig } from '@cindy/im';
/**
 * main/im/shared/botImConnectionRuntime.ts
 * ---------------------------------------------------------------------------
 * 伙伴自有 IM 机器人连接的运行时: 每条记录一份传输层实例 + 一个编排器实例。
 *
 *   - 账号 IM 连接启动时(initializeImConnection)按记录逐条起实例并 init;
 *     停止时逐条 dispose 并注销编排器, 记录保留, 下次登录再起。
 *   - 伙伴页「添加平台」: 建记录 → 起实例 → 把凭证交给传输层建连; 连不上就整条撤销,
 *     不留半配置的记录。
 *   - 「移除」/ 伙伴被删: 归档这条连接的隐藏专线、释放运行时、清凭证、删记录。
 *   - 把 设置 → IM 机器人 那份个人 bot 移给伙伴走 botImPersonalAdoption.ts, 最后一步仍是
 *     这里的 addBotImConnection(带上原用户与群参与模式)。
 *
 * 传输层与编排器的具体装配由 im/index.ts 注入(configureBotImConnectionRuntime),
 * 这里不 import host.ts, 避免把 IM 子系统拽进单测收集期。
 */

import type { TeammateGroupBinding, TeammateGroupRequest } from '@cindy/mcps';
import { BrowserWindow, ipcMain } from 'electron';
import { eq } from 'drizzle-orm';
import type { BlueBubblesIM, DingTalkIM, DiscordIM, FeishuIM, IMStatus, TelegramIM, WecomIM } from '@cindy/im';

import { createLogger } from '../../logger';
import { getDbClient } from '../../localDb/client/current';
import { archiveBotChannelLanes } from '../../localDb/ipc/bots';
import { botProfiles } from '../../localDb/schema';
import { withBotProfileLocks } from '../../maker-ipc/botProfileLock';
import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer';
import { throwIpcError } from '../../utils/ipcValidate';
import { isIpcError } from '../../../shared/ipc-errors';
import { clearDirectDeliveries, directDeliveryDirectory } from '../imessage/directDelivery';
import { ownerScopedImSecrets } from '../ownerScopedStorage';
import { readWechatChannelSettings, writeWechatCompanionBinding } from '../wechat/channelSettings';
import {
  BOT_IM_CONNECTION_CHANGED_EVENT,
  BOT_IM_CONNECT_TIMEOUT_REASON,
  isBotImGroupChatId,
  type BotImChannel,
  type BotImConnectionAddInput,
  type BotImConnectionAddResult,
  type BotImConnectionGroupsPayload,
  BOT_IM_DISCORD_ACCESS_VERSION,
  type BotImDiscordChannelsPayload,
  type BotImConnectionListPayload,
  type BotImConnectionRecord,
  type BotImConnectionRemoveResult,
  type BotImConnectionView,
  type BotImFeishuService,
} from '../../../shared/botImConnection';
import {
  addBotImConnectionRecord,
  claimIMessageGroup,
  authorizedIMessageRoute,
  removeDelegatedIMessageGroups,
  isBotImChannel,
  isBotImConnectionId,
  listBotImConnections,
  listBotImConnectionsForBot,
  readBotImConnection,
  removeBotImConnectionRecord,
  secretKeyPrefixFor,
  setBotImConnectionDiscordChannelAccess,
  setBotImConnectionFeishuResultOnly,
  setBotImConnectionGroupActivation,
  updateBotImConnectionRecord,
} from './botImConnectionStore';
import { companionConnectionRouteKeyPrefix } from './imBotBindingRoute';
import { archiveBotImConnectionLane, listBotImConnectionLanes, resetBotImConnectionLane } from './botImLaneRuntime';
import type { ImOrchestrator } from './orchestrator';
import { readPersonalChannelChoice } from './personalChannelStore';

const log = createLogger('im:bot-connections');

export type BotImTransportInstance =
  | { kind: 'imessage'; im: BlueBubblesIM; orchestrator: ImOrchestrator }
  | { kind: 'telegram'; im: TelegramIM; orchestrator: ImOrchestrator }
  | { kind: 'feishu'; im: FeishuIM; orchestrator: ImOrchestrator }
  | { kind: 'wecom'; im: WecomIM; orchestrator: ImOrchestrator }
  | { kind: 'dingtalk'; im: DingTalkIM; orchestrator: ImOrchestrator }
  | { kind: 'discord'; im: DiscordIM; orchestrator: ImOrchestrator };

/** 设置页那份个人 bot 当前用的各平台身份(用于拒绝同一个 bot 两处同时用); 没配为 null。 */
export interface BotImSettingsIdentity {
  telegramToken: string | null;
  feishuAppId: string | null;
  wecomBotId: string | null;
  dingtalkAppKey: string | null;
  discordToken: string | null;
}

export interface BotImConnectionRuntimeDeps {
  /** Drain the shared WeChat transport and cancel queued work before clearing its owner. */
  removeWechatCompanionBinding(update: () => void, isCurrent: () => boolean): Promise<void>;
  /** 为一条记录装配传输层 + 编排器(不 init)。渠道尚未支持时抛错。 */
  create(record: BotImConnectionRecord): BotImTransportInstance;
  /** 设置页那份个人 bot 当前用的平台身份(用于拒绝同一个 bot 两处同时用)。 */
  settingsIdentity(): BotImSettingsIdentity;
  /** 这个机器人进过的群(群窗口表里出现过的 chat); 没有群参与模式的渠道返回空。 */
  listKnownGroups(record: BotImConnectionRecord): Promise<Array<{ chatId: string; chatName: string | null }>>;
  /** 设置页那份个人飞书机器人(通过「谁来回复」交给伙伴时供该伙伴主对话出站使用)。 */
  personalFeishuIm?: () => FeishuIM | null;
}

interface LiveInstance {
  record: BotImConnectionRecord;
  transport: BotImTransportInstance;
  offStatus: () => void;
}

/** 传输层按前缀写进安全存储的全部键名(移除连接时一并清掉)。 */
const TELEGRAM_SECRET_KEYS = [
  'telegram-bot-token',
  'telegram-owner-user-id',
  'telegram-bot-runtime-active',
  'telegram-updates-offset',
  'telegram-bot-offline',
] as const;
const FEISHU_SECRET_KEYS = [
  'feishu_bot_app_id',
  'feishu_bot_app_secret',
  'feishu_bot_service',
  'feishu_bot_owner_open_id',
  'feishu_bot_lifecycle_announcement',
] as const;
const WECOM_SECRET_KEYS = ['wecom-bot-id', 'wecom-bot-secret', 'wecom-owner-user-id'] as const;
const DINGTALK_SECRET_KEYS = [
  'dingtalk-bot-app-key',
  'dingtalk-bot-app-secret',
  'dingtalk-bot-owner-user-id',
] as const;
const DISCORD_SECRET_KEYS = [
  'discord-bot-token',
  'discord-owner-user-id',
  'discord-bot-runtime-active',
  'discord-bot-lifecycle-announcement',
] as const;
export const SECRET_KEYS_BY_CHANNEL: Record<BotImChannel, readonly string[]> = {
  imessage: BLUEBUBBLES_SECRET_KEYS,
  telegram: TELEGRAM_SECRET_KEYS,
  feishu: FEISHU_SECRET_KEYS,
  wecom: WECOM_SECRET_KEYS,
  dingtalk: DINGTALK_SECRET_KEYS,
  discord: DISCORD_SECRET_KEYS,
};

/**
 * 各渠道「同一个 bot 已在别处连着」的判据: 设置页那份身份字段 + 本机其它连接按前缀存的
 * 同名键。凭证身份只比相等, 不读出来展示。
 */
export const IDENTITY_SECRET_KEY: Record<BotImChannel, string> = {
  imessage: 'bluebubbles-origin',
  telegram: 'telegram-bot-token',
  feishu: 'feishu_bot_app_id',
  wecom: 'wecom-bot-id',
  dingtalk: 'dingtalk-bot-app-key',
  discord: 'discord-bot-token',
};
const IDENTITY_IN_USE_CODE: Record<BotImChannel, string> = {
  imessage: 'APP_IN_USE: this BlueBubbles server is already connected on this computer',
  telegram: 'TOKEN_IN_USE: this Telegram bot is already connected on this computer',
  feishu: 'APP_IN_USE: this Feishu app is already connected on this computer',
  wecom: 'APP_IN_USE: this WeCom bot is already connected on this computer',
  dingtalk: 'APP_IN_USE: this DingTalk app is already connected on this computer',
  discord: 'TOKEN_IN_USE: this Discord bot is already connected on this computer',
};

/** 企业微信建连是异步的: 交完凭证后最多等这么久看终态, 还在连就当 pending 保留连接。 */
const ASYNC_CONNECT_SETTLE_MS = 15_000;

let deps: BotImConnectionRuntimeDeps | null = null;
const instances = new Map<string, LiveInstance>();
let ipcRegistered = false;

export function configureBotImConnectionRuntime(next: BotImConnectionRuntimeDeps): void {
  deps = next;
}

function requireDeps(): BotImConnectionRuntimeDeps {
  if (!deps) throw new Error('bot im connection runtime is not configured');
  return deps;
}

function purgeSecrets(record: Pick<BotImConnectionRecord, 'id' | 'channel'>): void {
  const prefix = secretKeyPrefixFor(record.id);
  for (const key of SECRET_KEYS_BY_CHANNEL[record.channel]) ownerScopedImSecrets.remove(`${prefix}${key}`);
}

function statusOf(transport: BotImTransportInstance | undefined): IMStatus {
  return transport?.im.getStatus() ?? { kind: 'idle' };
}

/**
 * 专线 route key 用的平台身份。多数渠道就是 connected 状态里的 appId(Telegram bot id /
 * 飞书 app id / 企业微信 bot id / 钉钉 AppKey); Discord 的 status.appId 是展示用的 bot 标签,
 * 路由身份是网关拿到的应用 id(与入站 event.contextId 同源)。
 */
function routingIdentityOf(transport: BotImTransportInstance, status: IMStatus): string | null {
  if (status.kind !== 'connected') return null;
  if (transport.kind === 'discord') return transport.im.botContextId || null;
  return status.appId || null;
}

function identityOf(transport: BotImTransportInstance | undefined): BotImConnectionView['identity'] {
  if (!transport) return { username: null, ownerUserId: null };
  switch (transport.kind) {
    case 'telegram': {
      const state = transport.im.getConfigState();
      return { username: state.botUsername ?? null, ownerUserId: state.ownerUserId ?? null };
    }
    case 'feishu':
      return { username: null, ownerUserId: transport.im.getOwnerOpenId() };
    case 'imessage':
    case 'wecom':
    case 'dingtalk':
      return { username: null, ownerUserId: transport.im.getOwnerUserId() || null };
    case 'discord': {
      const status = transport.im.getStatus();
      return {
        username: status.kind === 'connected' ? status.appId || null : null,
        ownerUserId: transport.im.getOwnerUserId() || null,
      };
    }
  }
}

function toView(record: BotImConnectionRecord): BotImConnectionView {
  const transport = instances.get(record.id)?.transport;
  return { ...record, status: statusOf(transport), identity: identityOf(transport),
    ...(transport?.kind === 'imessage' ? { health: transport.im.health() } : {}) };
}

export function buildBotImConnectionListPayload(botId?: string): BotImConnectionListPayload {
  const records = botId === undefined ? listBotImConnections() : listBotImConnectionsForBot(botId);
  return { connections: records.map(toView) };
}

function broadcastChanged(): void {
  const payload = buildBotImConnectionListPayload();
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(BOT_IM_CONNECTION_CHANGED_EVENT, payload);
    } catch {
      // Best-effort UI refresh only.
    }
  }
}

function instantiate(record: BotImConnectionRecord): LiveInstance {
  const transport = requireDeps().create(record);
  const offStatus = transport.im.onStatusChange((status) => {
    // 连上后记下平台身份: 专线 route key 与移除时的归档范围都按它。
    const routingIdentity = routingIdentityOf(transport, status);
    if (routingIdentity && live.record.botContextId !== routingIdentity) {
      void updateBotImConnectionRecord(record.id, { botContextId: routingIdentity })
        .then((next) => {
          if (next) live.record = next;
        })
        .catch((err) => {
          log.warn(`bot im connection ${record.id}: persist botContextId failed: ${String(err)}`);
        });
    }
    broadcastChanged();
  });
  const live: LiveInstance = { record, transport, offStatus };
  instances.set(record.id, live);
  return live;
}

async function releaseInstance(live: LiveInstance): Promise<void> {
  live.offStatus();
  try {
    await live.transport.im.dispose();
  } catch (err) {
    log.warn(`bot im connection ${live.record.id}: dispose failed: ${String(err)}`);
  }
  live.transport.orchestrator.unregister();
  instances.delete(live.record.id);
}

/**
 * 账号 IM 连接启动: 按记录并行起全部伙伴连接, 一条慢或失败不推迟其它(各自失败只记日志)。
 * 连接之间没有顺序依赖: 同一平台身份添加时已拒绝重复, 凭证与传输层状态按连接前缀隔离。
 */
export async function startBotImConnections(): Promise<void> {
  if (!deps) return;
  await Promise.all(listBotImConnections().map(async (record) => {
    if (instances.has(record.id)) return;
    try {
      const live = instantiate(record);
      await live.transport.im.init();
    } catch (err) {
      log.error(`bot im connection ${record.id} (${record.channel}) start failed: ${String(err)}`);
    }
  }));
}

/** 账号 IM 连接停止: 释放全部实例, 记录保留。 */
export async function stopBotImConnections(): Promise<void> {
  for (const live of [...instances.values()]) await releaseInstance(live);
}

/** Match an existing session link against the verified, currently connected direct chat. */
export function getBotIMessageDirectTarget(botId: string, routeKey: string | null) {
  const target = resolveBotIMessageTarget(botId, routeKey);
  return target && /^(?:any|iMessage);-;/.test(target.chat) && !target.im.isGroup(target.chat) ? target : null;
}

/**
 * The connected iMessage chat a teammate's channel lane (private chat or group) talks in. A group
 * handed to this teammate stays on its original connection (only its group route names the
 * teammate), so every live connection is considered and its adapter checks the lane's ownership.
 */
export function getBotIMessageLaneTarget(botId: string, routeKey: string) {
  const matches = [];
  for (const [id, live] of instances) {
    if (live.transport.kind !== 'imessage') continue;
    const { im, orchestrator } = live.transport;
    if (im.getStatus().kind !== 'connected' || !im.connectedOrigin) continue;
    const chat = orchestrator.adapter.connectedChatForLane?.(botId, routeKey);
    if (chat) matches.push({ im, chat, connection: id, origin: im.connectedOrigin });
  }
  return matches.length === 1 ? matches[0] : null;
}

function resolveBotIMessageTarget(botId: string, routeKey: string | null) {
  const connections = listBotImConnectionsForBot(botId).filter(record => record.channel === 'imessage');
  // The canonical task has no connection identity of its own.
  if (routeKey === null && connections.length !== 1) return null;
  const matches = [];
  for (const record of connections) {
    const live = instances.get(record.id);
    if (live?.transport.kind !== 'imessage' || live.record.botId !== botId) continue;
    const { im, orchestrator } = live.transport;
    if (im.getStatus().kind !== 'connected' || !im.connectedOrigin) continue;
    const chat = routeKey === null ? im.getOwnerUserId() : orchestrator.adapter.connectedChatForLane?.(botId, routeKey);
    if (chat) matches.push({ im, chat, connection: record.id, origin: im.connectedOrigin });
  }
  return matches.length === 1 ? matches[0] : null;
}

export function getBotImConnectionOrchestrator(id: string): ImOrchestrator | undefined {
  return instances.get(id)?.transport.orchestrator;
}

/**
 * 某位伙伴当前在线的飞书连接(伙伴主任务出站用)。
 *
 * 伙伴主任务(role='canonical')与桌面共用、不带专线的 `feishuChatId`, 所以非飞书入站轮次
 * (后台任务回执 / 心跳 / scheduler)拿不到逐轮作用域。这些轮次必须仍走伙伴自己的连接,
 * 不能回落到设置页那份可能已被清空的个人 bot —— 否则 `getOwnerOpenId()` 为 null 时
 * `send_message_to_user` / `send_file_to_user` 会误报 NO_CHAT_CONTEXT。
 */
export function getBotFeishuTransport(botId: string, ownerOpenId?: string): FeishuIM | null {
  for (const record of listBotImConnectionsForBot(botId)) {
    if (record.channel !== 'feishu') continue;
    const live = instances.get(record.id);
    if (live?.transport.kind !== 'feishu' || live.record.botId !== botId) continue;
    const im = live.transport.im;
    const owner = im.getOwnerOpenId();
    if (im.getStatus().kind !== 'connected' || !owner) continue;
    // open_id belongs to this app. Never send a previously resolved recipient
    // through a different owner's connection after a disconnect/reconfiguration.
    if (ownerOpenId && owner !== ownerOpenId) continue;
    return im;
  }
  // 设置 → IM 机器人 → 飞书 里通过「谁来回复」交给这位伙伴的个人飞书机器人。
  if (readPersonalChannelChoice('feishu').companionBotId === botId) {
    const im = deps?.personalFeishuIm?.() ?? null;
    const owner = im?.getOwnerOpenId();
    if (im && im.getStatus().kind === 'connected' && owner && (!ownerOpenId || owner === ownerOpenId)) {
      return im;
    }
  }
  return null;
}

export async function readBotProfileStatus(botId: string): Promise<string | null> {
  const [row] = await getDbClient()
    .drizzle.select({ status: botProfiles.status })
    .from(botProfiles)
    .where(eq(botProfiles.id, botId))
    .limit(1);
  return row?.status ?? null;
}

function identityValueOf(input: BotImConnectionAddInput): string {
  switch (input.channel) {
    case 'imessage': return input.serverUrl;
    case 'telegram':
      return input.token;
    case 'feishu':
      return input.appId;
    case 'wecom':
      return input.wecomBotId;
    case 'dingtalk':
      return input.appKey;
    case 'discord':
      return input.token;
  }
}

function settingsIdentityValueOf(settings: BotImSettingsIdentity, channel: BotImChannel): string | null {
  switch (channel) {
    case 'imessage': return null;
    case 'telegram':
      return settings.telegramToken;
    case 'feishu':
      return settings.feishuAppId;
    case 'wecom':
      return settings.wecomBotId;
    case 'dingtalk':
      return settings.dingtalkAppKey;
    case 'discord':
      return settings.discordToken;
  }
}

/** 本机已有的伙伴连接里, 用着同一个平台身份(token / app id / bot id / AppKey)的那条; 没有为 null。 */
export function findBotImConnectionByIdentity(
  channel: BotImChannel,
  identityValue: string,
): BotImConnectionRecord | null {
  const key = IDENTITY_SECRET_KEY[channel];
  return (
    listBotImConnections().find(
      (record) =>
        record.channel === channel &&
        ownerScopedImSecrets.read(`${secretKeyPrefixFor(record.id)}${key}`) === identityValue,
    ) ?? null
  );
}

function assertNoDuplicateIdentity(input: BotImConnectionAddInput, ignoreSettings: boolean): void {
  const value = identityValueOf(input);
  const fromSettings = ignoreSettings ? null : settingsIdentityValueOf(requireDeps().settingsIdentity(), input.channel);
  const sameAsSettings = fromSettings !== null && fromSettings === value;
  const sameAsOther = findBotImConnectionByIdentity(input.channel, value) !== null;
  if (sameAsSettings || sameAsOther) {
    throwIpcError('PRECONDITION_FAILED', IDENTITY_IN_USE_CODE[input.channel]);
  }
}

export interface BotImConnectionAddOptions {
  /**
   * 把 设置 → IM 机器人 那份个人 bot 移过来: 调用方已先停掉个人 bot, 所以不按
   * 「设置页已在用」拒绝(仍拒绝已被另一位伙伴用着的)。
   */
  adoptingSettingsBot?: boolean;
  /**
   * 沿用已绑定的用户: 企业微信 / 钉钉 / 飞书写进本连接, 不再等首个私聊者(TOFU)。
   * Telegram / Discord 的用户本来就在 input 里。
   */
  ownerUserId?: string;
  /** Telegram 群参与模式(chatId → always), 建连前写进记录。 */
  groupActivation?: Record<string, 'always'>;
  /**
   * 排队等待期间可能失效(取消授权 / 切换服务): 轮到执行时先复核, 不满足就不建
   * 记录、不碰凭证。传输层一旦启动就会处理入站消息, 事后删连接撤不掉这些副作用。
   */
  shouldProceed?: () => boolean;
  /**
   * 连上后这么久内转成 conflict(同一个 token 另有进程在轮询, 例如原来的网关还开着)
   * 就当没连上, 整条撤销。缺省不等。
   */
  rejectConflictWithinMs?: number;
}

/** 添加前的检查(伙伴在、可用, 平台身份没被别处用着); 移交个人 bot 前先跑一遍, 免得白停一次。 */
export async function assertBotImConnectionAddable(
  input: BotImConnectionAddInput,
  options: Pick<BotImConnectionAddOptions, 'adoptingSettingsBot'> = {},
): Promise<void> {
  const status = await readBotProfileStatus(input.botId);
  if (status === null) throwIpcError('NOT_FOUND', 'BOT_NOT_FOUND');
  if (status !== 'active') throwIpcError('PRECONDITION_FAILED', `BOT_INACTIVE: ${status}`);
  assertNoDuplicateIdentity(input, options.adoptingSettingsBot === true);
}

/**
 * 等传输层把异步建连跑到终态(connected / error / conflict / offline); 超时仍在
 * connecting 则按「还在连」返回当前状态, 由调用方决定保留。
 */
function awaitSettledStatus(
  im: Pick<BotImTransportInstance['im'], 'getStatus' | 'onStatusChange'>,
  timeoutMs: number,
): Promise<IMStatus> {
  const settled = (status: IMStatus) => status.kind !== 'connecting' && status.kind !== 'idle';
  const current = im.getStatus();
  if (settled(current)) return Promise.resolve(current);
  return new Promise<IMStatus>((resolve) => {
    let done = false;
    const finish = (status: IMStatus) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      off();
      resolve(status);
    };
    const off = im.onStatusChange((status) => {
      if (settled(status)) finish(status);
    });
    const timer = setTimeout(() => finish(im.getStatus()), timeoutMs);
    // 订阅前已经到终态(极短窗口)。
    const now = im.getStatus();
    if (settled(now)) finish(now);
  });
}

/** 在 timeoutMs 内是否转成了 conflict(另一个进程在用同一个 token 轮询)。 */
function awaitConflict(
  im: Pick<BotImTransportInstance['im'], 'getStatus' | 'onStatusChange'>,
  timeoutMs: number,
): Promise<boolean> {
  if (im.getStatus().kind === 'conflict') return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const finish = (value: boolean) => {
      clearTimeout(timer);
      off();
      resolve(value);
    };
    const off = im.onStatusChange((status) => {
      if (status.kind === 'conflict') finish(true);
    });
    const timer = setTimeout(() => finish(im.getStatus().kind === 'conflict'), timeoutMs);
  });
}

function describeStatusFailure(status: IMStatus): string {
  if (status.kind === 'error') return status.code ? `${status.code}: ${status.reason}` : status.reason;
  if (status.kind === 'conflict') return 'conflict';
  return status.kind;
}

/**
 * 添加串行化: 身份查重读的是已落盘的凭证, 而凭证要等记录建好、传输层 setConfig 之后才写;
 * 两次并发添加(另一个窗口、并发导入)会都通过查重, 给同一个 bot 建出两条连接。整段(含前置
 * 检查)排进这条链, 失败不断链。只有 addBotImConnection 自己入队, 调用方先单独跑
 * assertBotImConnectionAddable 不占队列, 不会自锁。
 */
let addQueue: Promise<unknown> = Promise.resolve();

export function addBotImConnection(
  input: BotImConnectionAddInput,
  options: BotImConnectionAddOptions = {},
): Promise<BotImConnectionAddResult> {
  const run = addQueue.then(() => addBotImConnectionNow(input, options));
  addQueue = run.catch(() => undefined);
  return run;
}

async function addBotImConnectionNow(
  input: BotImConnectionAddInput,
  options: BotImConnectionAddOptions,
): Promise<BotImConnectionAddResult> {
  if (options.shouldProceed && !options.shouldProceed()) {
    throw throwIpcError('PRECONDITION_FAILED', 'CANCELLED');
  }
  await assertBotImConnectionAddable(input, options);

  let record = await addBotImConnectionRecord({
    botId: input.botId,
    channel: input.channel,
    ...(input.channel === 'feishu' ? { service: input.service } : {}),
  });
  const groupActivation = input.channel === 'telegram' ? options.groupActivation : undefined;
  if (groupActivation && Object.keys(groupActivation).length > 0) {
    // 传输层的行为 getter 每次现读记录, 建连前写好, 第一条群消息就按原来的参与模式走。
    record = (await updateBotImConnectionRecord(record.id, { groupActivation })) ?? record;
  }
  let live: LiveInstance;
  try {
    // New iMessage connections need an identity independent of the editable URL.
    // Existing records retain their saved identity so their lanes stay reachable.
    if (input.channel === 'imessage') {
      record = (await updateBotImConnectionRecord(record.id, { botContextId: `imessage-${record.id}` })) ?? record;
    }
    live = instantiate(record);
  } catch (err) {
    await removeBotImConnectionRecord(record.id);
    throw err;
  }
  const carriedOwner = options.ownerUserId?.trim() || '';

  const rollback = async (reason: string): Promise<never> => {
    if (live.transport.kind === 'imessage') await live.transport.im.clearCredentials();
    await releaseInstance(live);
    purgeSecrets(record);
    await removeBotImConnectionRecord(record.id);
    broadcastChanged();
    return throwIpcError('PRECONDITION_FAILED', `CONNECT_FAILED: ${reason}`);
  };

  // 建记录 / 起实例之间还有 await: 交接凭证和启动连接前再复核一次。
  if (options.shouldProceed && !options.shouldProceed()) return rollback('CANCELLED');

  const transport = live.transport;
  if (transport.kind !== input.channel) return rollback('channel mismatch');
  try {
    switch (transport.kind) {
      case 'imessage': {
        if (input.channel !== 'imessage') return rollback('channel mismatch');
        await transport.im.saveCredentials(input);
        break;
      }
      case 'telegram': {
        if (input.channel !== 'telegram') return rollback('channel mismatch');
        const state = await transport.im.setConfig({ token: input.token, ownerUserId: input.ownerUserId });
        const failed = state.saveErrorStatus ?? (state.status.kind === 'connected' ? null : state.status);
        // 只是握手超时: 用稳定原因, 页面据此保留输入、提示用原输入重试。
        if (failed) return rollback(state.saveTimedOut ? BOT_IM_CONNECT_TIMEOUT_REASON : describeStatusFailure(failed));
        break;
      }
      case 'feishu': {
        if (input.channel !== 'feishu') return rollback('channel mismatch');
        const { verdict } = await transport.im.saveCredentials({
          appId: input.appId,
          appSecret: input.appSecret,
          service: input.service as BotImFeishuService,
          ...(carriedOwner ? { ownerOpenId: carriedOwner } : {}),
        });
        if (verdict !== 'connected' && verdict !== 'pending') return rollback(verdict);
        break;
      }
      case 'wecom': {
        if (input.channel !== 'wecom') return rollback('channel mismatch');
        // 凭证落盘同步, 建连异步: 等一会儿看终态, 还在连就当 pending 保留(与飞书同口径)。
        const state = await transport.im.setConfig({ botId: input.wecomBotId, secret: input.secret });
        if (state.saveErrorStatus) return rollback(describeStatusFailure(state.saveErrorStatus));
        const settled = await awaitSettledStatus(transport.im, ASYNC_CONNECT_SETTLE_MS);
        if (settled.kind === 'error' || settled.kind === 'conflict') return rollback(describeStatusFailure(settled));
        if (carriedOwner && !transport.im.presetOwnerUserId(carriedOwner)) return rollback('secret-unavailable');
        break;
      }
      case 'dingtalk': {
        if (input.channel !== 'dingtalk') return rollback('channel mismatch');
        // 先连通再落盘, 连不上直接抛错(凭证已回滚)。
        await transport.im.saveCredentials({ appKey: input.appKey, appSecret: input.appSecret });
        const status = transport.im.getStatus();
        if (status.kind === 'error' || status.kind === 'conflict') return rollback(describeStatusFailure(status));
        // 换 AppKey 时 saveCredentials 会清用户, 所以沿用的用户在它之后写。
        if (carriedOwner && !transport.im.presetOwnerUserId(carriedOwner)) return rollback('secret-unavailable');
        break;
      }
      case 'discord': {
        if (input.channel !== 'discord') return rollback('channel mismatch');
        const state = await transport.im.setConfig({ token: input.token, ownerUserId: input.ownerUserId });
        const failed = state.saveErrorStatus ?? (state.status.kind === 'connected' ? null : state.status);
        if (failed) return rollback(describeStatusFailure(failed));
        break;
      }
    }
  } catch (err) {
    return rollback(err instanceof Error ? err.message : String(err));
  }
  if (
    options.rejectConflictWithinMs &&
    options.rejectConflictWithinMs > 0 &&
    (await awaitConflict(live.transport.im, options.rejectConflictWithinMs))
  ) {
    return rollback('conflict');
  }

  const connected = live.transport.im.getStatus();
  const routingIdentity = routingIdentityOf(live.transport, connected);
  if (routingIdentity && live.record.botContextId !== routingIdentity) {
    const next = await updateBotImConnectionRecord(record.id, { botContextId: routingIdentity });
    if (next) live.record = next;
  }
  log.info(
    `bot im connection ${record.id} (${record.channel}) added for bot=...${record.botId.slice(-8)} status=${connected.kind}`,
  );
  broadcastChanged();
  const list = buildBotImConnectionListPayload();
  const view = list.connections.find((item) => item.id === record.id) ?? toView(live.record);
  return { ...list, connection: view };
}

/** Exposes only the caller's delegated lanes, including saved routes whose host is offline. */
export function listTeammateIMessageGroups(botId: string) {
  return listBotImConnections().flatMap(record => {
    if (record.channel !== 'imessage') return [];
    const transport = instances.get(record.id)?.transport;
    const im = transport?.kind === 'imessage' ? transport.im : undefined;
    return Object.entries(record.iMessageGroupRoutes ?? {}).flatMap(([group, route]) => {
      if (route.botId !== botId) return [];
      const status = im?.getStatus().kind ?? 'offline';
      if (status === 'connected' && !authorizedIMessageRoute(record, group, im!.groupAuthorization(group))) return [];
      return [{ channel: 'imessage', connectionId: record.id, group, status, replyMode: route.replyMode }];
    });
  });
}

/** Only matching groups on an already-authorized live transport are eligible. */
export async function configureTeammateIMessageGroup(botId: string, request: TeammateGroupRequest,
  assertCurrent: () => void, authorize: (match: TeammateGroupBinding, replyMode: string) => Promise<boolean>): Promise<TeammateGroupBinding[]> {
  const inspect = () => {
    assertCurrent();
    const matches: TeammateGroupBinding[] = [];
    for (const record of listBotImConnections()) {
      if (record.channel !== 'imessage' || (request.action === 'apply' && record.id !== request.connectionRef)) continue;
      const transport = instances.get(record.id)?.transport;
      if (transport?.kind !== 'imessage' || transport.im.getStatus().kind !== 'connected') continue;
      for (const chat of transport.im.listChats()) {
        if (!/^(?:iMessage|any);\+;/.test(chat.guid) || (chat.guid !== request.group
          && (request.action !== 'inspect' || chat.displayName !== request.group))) continue;
        const authorization = transport.im.groupAuthorization(chat.guid);
        if (!authorization) continue;
        const route = authorizedIMessageRoute(record, chat.guid, authorization);
        const replyMode = route?.replyMode ?? record.groupActivation?.[chat.guid] ?? 'mention';
        matches.push({ connectionRef: record.id, group: chat.guid, name: chat.displayName ?? chat.guid,
          assignedToSelf: (route?.botId ?? record.botId) === botId, replyMode,
          revision: `${authorization}.${route?.revision ?? record.id}.${replyMode}` });
      }
    }
    return matches;
  };
  const matches = inspect();
  if (request.action === 'inspect') return matches;
  const match = matches[0];
  if (!match) throw new Error('GROUP_NOT_CONNECTED');
  const transport = instances.get(match.connectionRef)?.transport;
  if (transport?.kind !== 'imessage') throw new Error('GROUP_NOT_CONNECTED');
  const authorization = transport.im.groupAuthorization(match.group);
  if (!authorization) throw new Error('GROUP_NOT_CONNECTED');
  if (match.assignedToSelf && match.replyMode === request.replyMode) return matches;
  if (match.revision !== request.revision) throw new Error('GROUP_ROUTE_CHANGED');
  const assertTransport = await transport.im.verifyGroupHandoff(match.group);
  const check = () => {
    assertCurrent();
    assertTransport();
    if (instances.get(match.connectionRef)?.transport !== transport) throw new Error('GROUP_ROUTE_CHANGED');
  };
  check();
  if (!match.assignedToSelf && !await authorize(match, request.replyMode)) throw new Error('GROUP_ACCESS_NOT_GRANTED');
  await withBotProfileLocks([botId], async () => {
    check();
    if (await readBotProfileStatus(botId) !== 'active') throw new Error('GROUP_RECIPIENT_UNAVAILABLE');
    await claimIMessageGroup(match.connectionRef, match.group, botId, request.revision, request.replyMode, authorization, check,
      () => transport.orchestrator.turnRunner.detachIdleCompanionGroup(transport.im.botContextId!, match.group));
  });
  broadcastChanged();
  return inspect();
}

/** Same transport and connection ID: no lane archive, rebinding or receipt deletion. */
export function getBotIMessageConfig(id: string) {
  const record = readBotImConnection(id);
  if (!record || record.channel !== 'imessage') throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
  try {
    const raw = ownerScopedImSecrets.read(`${secretKeyPrefixFor(id)}bluebubbles-config`);
    return parseBlueBubblesConfig(JSON.parse(raw ?? 'null'));
  } catch { throwIpcError('PRECONDITION_FAILED', 'BLUEBUBBLES_CONFIG_MISSING'); }
}

export async function updateBotIMessageConfig(id: string, input: unknown): Promise<BotImConnectionListPayload> {
  const connection = readBotImConnection(id);
  if (!connection || connection.channel !== 'imessage') throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
  // Import already holds the profile lock when it enters addQueue. Keep the
  // same order here so a waiting edit cannot block that import's queued add.
  return withBotProfileLocks([connection.botId], () => {
    const run = addQueue.then(async () => {
      const record = readBotImConnection(id);
      if (!record || record.channel !== 'imessage' || record.botId !== connection.botId) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
      if (await readBotProfileStatus(record.botId) !== 'active') throwIpcError('PRECONDITION_FAILED', 'BOT_INACTIVE');
      const previous = getBotIMessageConfig(id);
      const p = (input ?? {}) as Record<string, unknown>;
      let config: ReturnType<typeof parseBlueBubblesConfig>;
      try {
        config = parseBlueBubblesConfig({ ...p, groupAliases: previous.groupAliases });
        if (p.mentionAddress === undefined && previous.mentionAddress &&
          config.serverUrl === previous.serverUrl && config.ownerAddress === previous.ownerAddress) {
          config.mentionAddress = previous.mentionAddress;
        }
        if (p.selfAccountAddresses === undefined && previous.selfAccountAddresses &&
          config.serverUrl === previous.serverUrl && config.ownerAddress === previous.ownerAddress) {
          config.selfAccountAddresses = Object.fromEntries(Object.entries(previous.selfAccountAddresses)
            .filter(([chat]) => config.chatGuids.includes(chat)));
        }
        if (p.password !== undefined && (typeof p.password !== 'string' || p.password.length > 4096)) throw new Error();
      } catch { throwIpcError('INVALID_PARAMS', 'BLUEBUBBLES_INVALID_CONFIG'); }
      const duplicate = findBotImConnectionByIdentity('imessage', config.serverUrl);
      if (duplicate && duplicate.id !== id) throwIpcError('PRECONDITION_FAILED', IDENTITY_IN_USE_CODE.imessage);
      const live = instances.get(id) ?? instantiate(record);
      if (live.transport.kind !== 'imessage') throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
      try { await live.transport.im.updateCredentials({ ...config, password: p.password as string | undefined }); }
      catch { throwIpcError('PRECONDITION_FAILED', 'BLUEBUBBLES_UPDATE_FAILED'); }
      finally { broadcastChanged(); }
      return buildBotImConnectionListPayload();
    });
    addQueue = run.catch(() => undefined);
    return run;
  });
}

/** 伙伴页「群聊」小节: 已知群 + 每群参与模式(仅 @ / 全响应)。 */
export async function listBotImConnectionGroups(id: string): Promise<BotImConnectionGroupsPayload> {
  const record = readBotImConnection(id);
  if (!record) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
  const transport = instances.get(id)?.transport;
  const groups = transport?.kind === 'imessage'
    ? transport.im.listChats().filter(chat => transport.im.isGroup(chat.guid)).map(chat => ({ chatId: chat.guid, chatName: chat.displayName ?? null }))
    : record.botContextId ? await requireDeps().listKnownGroups(record) : [];
  return {
    connectionId: id,
    groups: groups.map((group) => ({
      chatId: group.chatId,
      chatName: group.chatName,
      activation: (transport?.kind === 'imessage' && authorizedIMessageRoute(record, group.chatId, transport.im.groupAuthorization(group.chatId))?.replyMode)
        || record.groupActivation?.[group.chatId] || 'mention',
    })),
  };
}

export async function setBotImConnectionGroupMode(
  id: string,
  chatId: string,
  mode: 'mention' | 'always',
): Promise<BotImConnectionGroupsPayload> {
  const transport = instances.get(id)?.transport;
  const updated = await setBotImConnectionGroupActivation(id, chatId, mode, transport?.kind === 'imessage' ? transport.im.groupAuthorization(chatId) : null);
  if (!updated) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
  const live = instances.get(id);
  if (live) live.record = updated;
  log.info(`bot im connection ${id}: group ${chatId.slice(-6)} activation=${mode}`);
  return listBotImConnectionGroups(id);
}

/** 伙伴页「服务器频道」小节：这条 Discord 连接当前能看到的服务器 / 频道 + 它自己的白名单。 */
export function listBotImDiscordChannels(id: string): BotImDiscordChannelsPayload {
  const record = readBotImConnection(id);
  if (!record || record.channel !== 'discord') throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
  const transport = instances.get(id)?.transport;
  const live = transport?.kind === 'discord' ? transport.im : null;
  return {
    connectionId: id,
    accessVersion: BOT_IM_DISCORD_ACCESS_VERSION,
    online: live?.getStatus().kind === 'connected',
    guilds: live ? live.listGuilds() : [],
    access: record.discordChannelAccess ?? { channels: [] },
  };
}

/** 整份替换这条连接的白名单（含逐频道「允许成员」）；传输层下一条消息就按新配置判定。 */
export async function setBotImDiscordChannelAccess(
  id: string,
  access: unknown,
): Promise<BotImDiscordChannelsPayload> {
  const updated = await setBotImConnectionDiscordChannelAccess(id, access);
  if (!updated) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
  const live = instances.get(id);
  if (live) live.record = updated;
  log.info(`bot im connection ${id}: discord channel access updated (${updated.discordChannelAccess?.channels.length ?? 0})`);
  return listBotImDiscordChannels(id);
}

/** 飞书 / Lark 连接的「只发结果」; 传输层每轮现读, 下一轮即生效。 */
export async function setBotImFeishuResultOnly(id: string, enabled: boolean): Promise<BotImConnectionListPayload> {
  const updated = await setBotImConnectionFeishuResultOnly(id, enabled);
  if (!updated) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
  const live = instances.get(id);
  if (live) live.record = updated;
  log.info(`bot im connection ${id}: feishu result-only=${enabled}`);
  broadcastChanged();
  return buildBotImConnectionListPayload();
}

export async function removeBotImConnection(id: string): Promise<BotImConnectionRemoveResult> {
  const record = readBotImConnection(id);
  if (!record) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
  const live = instances.get(id);
  const deliveryDirectory = record.channel === 'imessage' ? directDeliveryDirectory(id) : undefined;
  // 先归档这条连接的全部隐藏专线, 再放掉它们的运行时。
  let archivedSessionIds: string[] = [];
  if (record.botContextId) {
    try {
      archivedSessionIds = await archiveBotChannelLanes({
        routeKeyPrefix: companionConnectionRouteKeyPrefix(record.channel, record.botContextId),
      });
    } catch (err) {
      log.warn(`bot im connection ${id}: archive lanes failed: ${String(err)}`);
    }
  }
  if (live) {
    for (const sessionId of archivedSessionIds) {
      try {
        await live.transport.orchestrator.turnRunner.disposeOneSession(sessionId);
      } catch (err) {
        log.warn(`bot im connection ${id}: dispose lane ${sessionId} failed: ${String(err)}`);
      }
    }
    try {
      await live.transport.orchestrator.disposeAllSessions();
    } catch (err) {
      log.warn(`bot im connection ${id}: disposeAllSessions failed: ${String(err)}`);
    }
    try {
      // 解绑: 清命令菜单、通知用户、删凭证(传输层自己的那份)。
      const transport = live.transport;
      if (transport.kind === 'telegram' || transport.kind === 'discord') await transport.im.disconnect();
      else await transport.im.clearCredentials();
    } catch (err) {
      log.warn(`bot im connection ${id}: disconnect failed: ${String(err)}`);
    }
    await releaseInstance(live);
  }
  if (deliveryDirectory) clearDirectDeliveries(deliveryDirectory);
  purgeSecrets(record);
  await removeBotImConnectionRecord(id);
  log.info(`bot im connection ${id} (${record.channel}) removed archivedLanes=${archivedSessionIds.length}`);
  broadcastChanged();
  return { ...buildBotImConnectionListPayload(), archivedSessionIds };
}

/** Keep profile validation and deferred WeChat persistence in one lifecycle operation. */
export async function setWechatCompanionBinding(
  botId: string | null,
  apply: (commit: () => void) => Promise<void>,
  options?: { allowReassign?: boolean },
): Promise<void> {
  const allowReassign = options?.allowReassign === true;
  const run = async () => {
    if (botId) {
      if (await readBotProfileStatus(botId) !== 'active') throw new Error('BOT_INACTIVE');
      const current = readWechatChannelSettings().companionBotId;
      if (!allowReassign && current && current !== botId) throw new Error('WECHAT_COMPANION_IN_USE');
    }
    await apply(() => { writeWechatCompanionBinding(botId); });
  };
  // Match deletion lock order: profile first, then the WeChat transport lifecycle.
  const current = allowReassign ? readWechatChannelSettings().companionBotId : undefined;
  const lockIds = [...new Set([botId, current].filter((id): id is string => Boolean(id)))].sort();
  await withBotProfileLocks(lockIds, run);
}

/** 伙伴被删除 / 归档时带走它的全部连接。 */
export async function removeBotImConnectionsForBot(botId: string): Promise<void> {
  await removeDelegatedIMessageGroups(botId);
  // WeChat shares the personal transport: remove only the teammate assignment,
  // even when there are no dedicated connections. Keep its authorization intact.
  if (readWechatChannelSettings().companionBotId === botId) {
    await requireDeps().removeWechatCompanionBinding(() => {
      if (readWechatChannelSettings().companionBotId !== botId) return;
      const settings = writeWechatCompanionBinding(null);
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.webContents.send('wechatBot:channel-settings-changed', settings);
      }
    }, () => readWechatChannelSettings().companionBotId === botId);
  }
  for (const record of listBotImConnectionsForBot(botId)) {
    try {
      await removeBotImConnection(record.id);
    } catch (err) {
      log.warn(`remove bot im connection ${record.id} for bot=...${botId.slice(-8)} failed: ${String(err)}`);
    }
  }
}

/** 校验「添加平台」的入参(IPC 与导入共用); 不合法抛 INVALID_PARAMS。 */
export function parseBotImConnectionAddInput(payload: unknown): BotImConnectionAddInput {
  const p = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  if (typeof p.botId !== 'string' || !p.botId.trim()) throwIpcError('INVALID_PARAMS', 'botId is required');
  if (!isBotImChannel(p.channel)) throwIpcError('INVALID_PARAMS', 'channel is invalid');
  const botId = p.botId.trim();
  if (p.channel === 'imessage') {
    try {
      const config = parseBlueBubblesConfig(p);
      if (typeof p.password !== 'string' || !p.password || p.password.length > 4096) throw new Error('invalid password');
      return { botId, channel: 'imessage', ...config, password: p.password };
    } catch { throwIpcError('INVALID_PARAMS', 'BLUEBUBBLES_INVALID_CONFIG'); }
  }
  if (p.channel === 'telegram') {
    const token = typeof p.token === 'string' ? p.token.trim() : '';
    const ownerUserId = typeof p.ownerUserId === 'string' ? p.ownerUserId.trim() : '';
    if (!/^\d{6,20}:[A-Za-z0-9_-]{20,}$/.test(token)) throwIpcError('INVALID_PARAMS', 'token is invalid');
    if (!/^\d{1,20}$/.test(ownerUserId)) throwIpcError('INVALID_PARAMS', 'ownerUserId is invalid');
    return { botId, channel: 'telegram', token, ownerUserId };
  }
  if (p.channel === 'feishu') {
    const appId = typeof p.appId === 'string' ? p.appId.trim() : '';
    const appSecret = typeof p.appSecret === 'string' ? p.appSecret.trim() : '';
    const service: BotImFeishuService = p.service === 'lark' ? 'lark' : 'feishu';
    if (!appId || appId.length > 128) throwIpcError('INVALID_PARAMS', 'appId is invalid');
    if (!appSecret || appSecret.length > 512) throwIpcError('INVALID_PARAMS', 'appSecret is invalid');
    return { botId, channel: 'feishu', appId, appSecret, service };
  }
  if (p.channel === 'wecom') {
    const wecomBotId = typeof p.wecomBotId === 'string' ? p.wecomBotId.trim() : '';
    const secret = typeof p.secret === 'string' ? p.secret.trim() : '';
    if (!wecomBotId || wecomBotId.length > 128) throwIpcError('INVALID_PARAMS', 'wecomBotId is invalid');
    if (!secret || secret.length > 512) throwIpcError('INVALID_PARAMS', 'secret is invalid');
    return { botId, channel: 'wecom', wecomBotId, secret };
  }
  if (p.channel === 'dingtalk') {
    const appKey = typeof p.appKey === 'string' ? p.appKey.trim() : '';
    const appSecret = typeof p.appSecret === 'string' ? p.appSecret.trim() : '';
    if (!appKey || appKey.length > 256) throwIpcError('INVALID_PARAMS', 'appKey is invalid');
    if (!appSecret || appSecret.length > 512) throwIpcError('INVALID_PARAMS', 'appSecret is invalid');
    return { botId, channel: 'dingtalk', appKey, appSecret };
  }
  const token = typeof p.token === 'string' ? p.token.trim() : '';
  const ownerUserId = typeof p.ownerUserId === 'string' ? p.ownerUserId.trim() : '';
  if (!token || token.length > 256 || /\s/.test(token)) throwIpcError('INVALID_PARAMS', 'token is invalid');
  if (!/^\d{1,20}$/.test(ownerUserId)) throwIpcError('INVALID_PARAMS', 'ownerUserId is invalid');
  return { botId, channel: 'discord', token, ownerUserId };
}

/** 隐藏任务小节(本机设置页与远程桌面的设置页共用): 群名沿用「群聊」小节同一份已知群。 */
const laneOptions = () => ({ knownGroups: (record: BotImConnectionRecord) => requireDeps().listKnownGroups(record) });
export const listBotImConnectionLanesForSettings = (id: string) => listBotImConnectionLanes(id, laneOptions());
export const resetBotImConnectionLaneForSettings = (id: string, sessionId: string) =>
  resetBotImConnectionLane(id, sessionId, laneOptions());

export function registerBotImConnectionIpc(): void {
  if (ipcRegistered) return;
  ipcRegistered = true;
  ipcMain.handle('botImConnection:list', (e) => {
    assertTrustedAppRendererEvent(e);
    return buildBotImConnectionListPayload();
  });
  ipcMain.handle('botImConnection:add', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    return addBotImConnection(parseBotImConnectionAddInput(payload));
  });
  ipcMain.handle('botImConnection:get-imessage-config', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    if (!isBotImConnectionId(payload?.id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    return getBotIMessageConfig(payload.id);
  });
  ipcMain.handle('botImConnection:update-imessage-config', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    if (!isBotImConnectionId(payload?.id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    return updateBotIMessageConfig(payload.id, payload.config);
  });
  ipcMain.handle('botImConnection:remove', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const id = (payload as { id?: unknown } | null)?.id;
    if (!isBotImConnectionId(id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    return removeBotImConnection(id);
  });
  ipcMain.handle('botImConnection:list-groups', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const id = (payload as { id?: unknown } | null)?.id;
    if (!isBotImConnectionId(id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    return listBotImConnectionGroups(id);
  });
  ipcMain.handle('botImConnection:list-discord-channels', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const id = (payload as { id?: unknown } | null)?.id;
    if (!isBotImConnectionId(id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    return listBotImDiscordChannels(id);
  });
  ipcMain.handle('botImConnection:set-discord-channel-access', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const p = (payload ?? {}) as { id?: unknown; access?: unknown };
    if (!isBotImConnectionId(p.id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    return setBotImDiscordChannelAccess(p.id, p.access);
  });
  ipcMain.handle('botImConnection:set-feishu-result-only', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const p = (payload ?? {}) as { id?: unknown; enabled?: unknown };
    if (!isBotImConnectionId(p.id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    if (typeof p.enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled is invalid');
    return setBotImFeishuResultOnly(p.id, p.enabled);
  });
  ipcMain.handle('botImConnection:set-group-activation', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const p = (payload ?? {}) as { id?: unknown; chatId?: unknown; mode?: unknown };
    if (!isBotImConnectionId(p.id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    if (!isBotImGroupChatId(p.chatId)) {
      throwIpcError('INVALID_PARAMS', 'chatId is invalid');
    }
    const mode = p.mode === 'always' ? 'always' : 'mention';
    return setBotImConnectionGroupMode(p.id, p.chatId, mode);
  });
  // 隐藏任务小节: 群名沿用「群聊」小节同一份已知群(deps.listKnownGroups)。
  ipcMain.handle('botImConnection:list-lanes', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const id = (payload as { id?: unknown } | null)?.id;
    if (!isBotImConnectionId(id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    return listBotImConnectionLanesForSettings(id);
  });
  ipcMain.handle('botImConnection:reset-lane', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const p = (payload ?? {}) as { id?: unknown; sessionId?: unknown };
    if (!isBotImConnectionId(p.id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    if (typeof p.sessionId !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(p.sessionId)) {
      throwIpcError('INVALID_PARAMS', 'sessionId is invalid');
    }
    return resetBotImConnectionLaneForSettings(p.id, p.sessionId);
  });
  ipcMain.handle('botImConnection:archive-lane', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const p = (payload ?? {}) as { id?: unknown; sessionId?: unknown };
    if (!isBotImConnectionId(p.id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    if (typeof p.sessionId !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(p.sessionId)) {
      throwIpcError('INVALID_PARAMS', 'sessionId is invalid');
    }
    return archiveBotImConnectionLane(p.id, p.sessionId, laneOptions()).catch((error: unknown) => {
      if (isIpcError(error)) throw error;
      if (error instanceof Error && (error.message === 'ARCHIVE_CAPACITY_REACHED' || error.message === 'OWNER_CHANGED')) {
        throwIpcError('PRECONDITION_FAILED', error.message);
      }
      // Storage errors can include owner-specific absolute paths; keep them in main.
      throwIpcError('INTERNAL', 'LANE_ARCHIVE_FAILED');
    });
  });
}

export const __testing = { instances, purgeSecrets, toView };
