/**
 * 渠道工具的逐 turn 作用域租约。
 *
 * `cindy_telegram_bot` / `cindy_feishu_bot` / `cindy_discord` MCP 让 Agent 在渠道轮次里直接驱动平台 API。它和群历史
 * 检索一样不信任模型参数或持久 session 配置来判断"当前在哪个 chat、谁触发的":渠道
 * 只在 provider 真正开始当前 turn 前登记作用域,终态 / 重排 / 失败时同步释放。
 * `sessionInstanceId` 阻断同一业务 session 重建后,旧 MCP 请求借用新实例权限。
 *
 * Telegram / 飞书的作用域带 transport(`TelegramToolTransport` / `FeishuToolTransport`),就是这条
 * 连接自己的 TelegramIM / FeishuIM:工具永远经触发本轮的那个 bot 出站,不会串到别的连接(个人
 * 设置页 bot 与伙伴自有连接各走各的)。Discord 同样携带自己的 transport。企业微信 / 钉钉没有渠道直通工具,伙伴专线轮次
 * 只登记不带 transport 的 `LaneTurnScope`,供伙伴技能等按「这一轮是不是用户触发」授权。
 */

import type { BlueBubblesIM, DiscordIM, FeishuIM, ImFinalOutput, TelegramIM } from '@cindy/im';

/** MCP 侧用到的 TelegramIM 子集(结构类型, 测试可用假对象)。 */
export type TelegramToolTransport = Pick<
  TelegramIM,
  | 'getBotApi'
  | 'getBotId'
  | 'getBotUsername'
  | 'resolveSendTarget'
  | 'recordOutboundEcho'
  | 'sendMedia'
  | 'downloadFile'
>;

export interface TelegramToolScope {
  channel: 'telegram';
  im: TelegramToolTransport;
  /** 连接 id(个人 bot 为 bot 数字 id; 伙伴连接为连接 id)。 */
  botId: string;
  /** lane userId(私聊数字 id 或 `g/{chatId}[/{threadId}]`), 出站目标由 transport 解码。 */
  laneUserId: string;
  /** Telegram 原生 chat id(私聊 = 对方 user id)。 */
  chatId: string;
  /** forum topic id; 非话题为空串。 */
  threadId: string;
  chatKind: 'direct' | 'group';
  /** 触发本轮的是不是用户(Main 校验过的身份, 不来自模型参数)。 */
  requesterIsOwner: boolean;
  /** 触发消息的原生 message_id(回复 / 表情的默认目标)。 */
  triggerMessageId: string;
  /** 伙伴自有连接(true)还是设置页个人 bot(false)。 */
  companion: boolean;
}

/** MCP 侧用到的 FeishuIM 子集(结构类型, 测试可用假对象); 与 @cindy/mcps 的 FeishuBotLaneTransport 对齐。 */
export type FeishuToolTransport = Pick<
  FeishuIM,
  | 'cardBindingGeneration'
  | 'getService'
  | 'getBotAppId'
  | 'getOwnerOpenId'
  | 'sendText'
  | 'sendMarkdownText'
  | 'replyText'
  | 'replyMarkdownText'
  | 'sendFile'
  | 'reactToMessage'
  | 'removeMessageReaction'
  | 'getChatInfo'
  | 'listChatMembers'
  | 'getMessage'
  | 'pinMessage'
  | 'unpinMessage'
  | 'recallMessage'
  | 'callApi'
>;

export interface FeishuToolScope {
  respondent?: string;
  channel: 'feishu';
  im: FeishuToolTransport;
  /** 连接 id(个人 bot 为 app_id; 伙伴连接为连接 id)。 */
  botId: string;
  /** lane userId(私聊 open_id 或 `g/{chatId}[/{threadId}]`), 出站目标由 transport 解码。 */
  laneUserId: string;
  /** 飞书原生 chat_id(私聊是 p2p chat)。 */
  chatId: string;
  /** 话题 id; 非话题为空串。 */
  threadId: string;
  chatKind: 'direct' | 'group';
  requesterIsOwner: boolean;
  /** 触发消息的 message_id(om_ 开头; 回复 / 表情 / 置顶的默认目标)。 */
  triggerMessageId: string;
  parentMessageId?: string;
  companion: boolean;
}

/**
 * 企业微信 / 钉钉 / Discord 伙伴专线轮次，或无直通工具的 Telegram 轮次作用域:
 * 没有渠道直通工具,不带 transport,只回答「当前在哪个对话、这一轮是不是用户触发」
 * (伙伴技能读写与跨任务发起人原话转交按它授权)。
 */
export interface LaneTurnScope {
  channel: 'wecom' | 'dingtalk' | 'discord' | 'wechat' | 'x' | 'telegram';
  /** 连接的 botContextId。 */
  botId: string;
  laneUserId: string;
  chatId: string;
  chatKind: 'direct' | 'group';
  /** 触发本轮的是不是用户(与本轮权限策略同一判定, 不来自模型参数)。 */
  requesterIsOwner: boolean;
  companion: boolean;
}

/**
 * 官方 Hook（Telegram / 飞书 / Slack / Discord）本人轮次的轻量作用域:
 * 不带个人 bot transport，只向宿主登记已核实的用户身份与落库消息锚点（inputClientId），
 * 让跨任务转交（send_to_session）和账号作用域工具识别出这是绑定用户的授权轮次。
 */
export interface HookTurnScope {
  channel: 'hook';
  hookSource: 'telegram' | 'feishu' | 'slack' | 'discord';
  botId: string;
  laneUserId: string;
  chatId: string;
  chatKind: 'direct' | 'group';
  requesterIsOwner: boolean;
  companion: boolean;
}

export type LaneTurnScopeChannel = Exclude<LaneTurnScope['channel'], 'telegram'>;

export function isLaneTurnScopeChannel(channel: string): channel is LaneTurnScopeChannel {
  return channel === 'wecom' || channel === 'dingtalk' || channel === 'discord' || channel === 'wechat' || channel === 'x';
}

export interface IMessageToolScope {
  channel: 'imessage';
  readDirectDelivery?: (after: number) => { text: string; createdAt: number } | null;
  readArchive?: (query: string | undefined, before: number | undefined, limit: number) => Promise<unknown>;
  im: Pick<BlueBubblesIM, 'sendText' | 'sendFile' | 'readHistory' | 'listChats' | 'health' | 'fetchAttachment'>;
  botId: string;
  laneUserId: string;
  chatId: string;
  chatKind: 'direct' | 'group';
  requesterIsOwner: boolean;
  companion: true;
  /** Host-resolved lane scopes (no inbound lease): throws once the turn it was resolved for is gone. */
  assertCurrent?: () => void;
}

export interface DiscordToolScope {
  channel: 'discord';
  im: Pick<DiscordIM, 'captureTools' | 'getStatus' | 'getFinalTextDeliveryStatus' | 'botContextId'>;
  botId: string;
  laneUserId: string;
  chatId: string;
  chatKind: 'direct' | 'group';
  requesterIsOwner: boolean;
  triggerMessageId: string;
  companion: boolean;
  /** Captured at ingress; an old scope cannot acquire the next account's reinitialized transport. */
  assertCurrent?: () => void;
}

export type ChannelToolScope = (
  | TelegramToolScope
  | FeishuToolScope
  | IMessageToolScope
  | DiscordToolScope
  | LaneTurnScope
  | HookTurnScope
) & {
  /** Local durable input, stamped by the IM runner after persistence succeeds. */
  inputClientId?: string;
  /** Optional terminal reply bound to the same inbound scope as the channel tools. */
  commitChunkedFinal?: (output: ImFinalOutput) => Promise<void>;
};

interface ActiveScope {
  sessionInstanceId: string;
  token: symbol;
  scope: ChannelToolScope;
}

const activeBySession = new Map<string, ActiveScope>();

export function beginChannelToolScope(args: {
  sessionId: string;
  sessionInstanceId: string;
  scope: ChannelToolScope;
}): () => void {
  if (!args.sessionId) throw new Error('channel tool scope sessionId is required');
  if (!args.sessionInstanceId) throw new Error('channel tool scope sessionInstanceId is required');
  if (!args.scope.chatId.trim()) throw new Error('channel tool scope chatId is required');
  const token = Symbol('channel-tool-scope');
  activeBySession.set(args.sessionId, {
    sessionInstanceId: args.sessionInstanceId,
    token,
    scope: args.scope,
  });
  return () => {
    const active = activeBySession.get(args.sessionId);
    if (active?.token === token) activeBySession.delete(args.sessionId);
  };
}

export function readChannelToolScope(args: {
  sessionId?: string;
  sessionInstanceId?: string;
}): ChannelToolScope | null {
  if (!args.sessionId || !args.sessionInstanceId) return null;
  const active = activeBySession.get(args.sessionId);
  if (!active || active.sessionInstanceId !== args.sessionInstanceId) return null;
  return active.scope;
}

/** 测试/进程级 teardown;生产授权仍必须通过租约 release 收口。 */
export function resetChannelToolScopeForTests(): void {
  activeBySession.clear();
  replyMediaBySession.clear();
  replyFilesBySession.clear();
}

/** Output-only lease: deliberately separate from requester / channel API authority. */
export type TelegramReplyMediaScope = Pick<TelegramToolScope, 'im' | 'laneUserId'> & {
  /** Present for replies continuing a specific requester's question. */
  requesterIsOwner?: boolean;
};
const replyMediaBySession = new Map<string, {
  sessionInstanceId: string;
  scope: TelegramReplyMediaScope;
  isActive: () => boolean;
}>();

export function beginTelegramReplyMediaScope(args: {
  sessionId: string;
  sessionInstanceId: string;
  scope: TelegramReplyMediaScope;
  isActive: () => boolean;
}): () => void {
  if (!args.sessionId || !args.sessionInstanceId) throw new Error('reply media scope requires a live session instance');
  replyMediaBySession.set(args.sessionId, args);
  return () => {
    if (replyMediaBySession.get(args.sessionId) === args) replyMediaBySession.delete(args.sessionId);
  };
}

export function readTelegramReplyMediaScope(args: {
  sessionId?: string;
  sessionInstanceId?: string;
}): TelegramReplyMediaScope | null {
  if (!args.sessionId || !args.sessionInstanceId) return null;
  const entry = replyMediaBySession.get(args.sessionId);
  return entry && entry.sessionInstanceId === args.sessionInstanceId && entry.isActive() ? entry.scope : null;
}

/** Attachment-only authority for an admitted background reply; never a channel API lease. */
export interface FeishuReplyFileScope {
  sendFile(path: string, displayName?: string): Promise<{ ok: boolean; messageId?: string; reason?: string }>;
}
const replyFilesBySession = new Map<string, {
  sessionInstanceId: string; scope: FeishuReplyFileScope; isActive(): boolean;
}>();
export function beginFeishuReplyFileScope(args: {
  sessionId: string; sessionInstanceId: string; scope: FeishuReplyFileScope; isActive(): boolean;
}): () => void {
  replyFilesBySession.set(args.sessionId, args);
  return () => { if (replyFilesBySession.get(args.sessionId) === args) replyFilesBySession.delete(args.sessionId); };
}
export function readFeishuReplyFileScope(args: {
  sessionId?: string; sessionInstanceId?: string;
}): FeishuReplyFileScope | null {
  const entry = args.sessionId ? replyFilesBySession.get(args.sessionId) : undefined;
  return entry && entry.sessionInstanceId === args.sessionInstanceId && entry.isActive() ? entry.scope : null;
}
