import type { BlueBubblesIM, DiscordIM, FeishuIM, ImFinalOutput, TelegramIM } from '@cindy/im';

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
  botId: string;
  laneUserId: string;
  chatId: string;
  threadId: string;
  chatKind: 'direct' | 'group';
  requesterIsOwner: boolean;
  triggerMessageId: string;
  companion: boolean;
  assertCurrent?: () => void;
}

export type FeishuToolTransport = Pick<
  FeishuIM,
  | 'cardBindingGeneration'
  | 'getService'
  | 'getBotAppId'
  | 'getCardSetupApp'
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
> & Partial<Pick<FeishuIM, 'resolveGroupTopicReplyAnchor'>>;

export interface FeishuToolScope {
  respondent?: string;
  generatedReplyOwner?: string;
  channel: 'feishu';
  im: FeishuToolTransport;
  botId: string;
  laneUserId: string;
  chatId: string;
  threadId: string;
  chatKind: 'direct' | 'group';
  requesterIsOwner: boolean;
  triggerMessageId: string;
  parentMessageId?: string;
  companion: boolean;
  assertCurrent?: () => void;
}

export interface LaneTurnScope {
  channel: 'wecom' | 'dingtalk' | 'discord' | 'wechat' | 'x' | 'telegram';
  botId: string;
  laneUserId: string;
  chatId: string;
  chatKind: 'direct' | 'group';
  requesterIsOwner: boolean;
  companion: boolean;
  assertCurrent?: () => void;
}

export interface HookTurnScope {
  feishuPlacementRequestId?: string;
  feishuPlacementChatId?: string;
  channel: 'hook';
  hookSource: 'telegram' | 'feishu' | 'slack' | 'discord' | 'wecom' | 'dingtalk';
  botId: string;
  laneUserId: string;
  chatId: string;
  chatKind: 'direct' | 'group';
  requesterIsOwner: boolean;
  companion: boolean;
  assertCurrent?: () => void;
}

export type LaneTurnScopeChannel = Exclude<LaneTurnScope['channel'], 'telegram' | 'x'>;

export function isLaneTurnScopeChannel(channel: string): channel is LaneTurnScopeChannel {
  return channel === 'wecom' || channel === 'dingtalk' || channel === 'discord' || channel === 'wechat';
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
  inputClientId?: string;
  commitChunkedFinal?: (output: ImFinalOutput) => Promise<void>;
};

interface ActiveScope {
  sessionInstanceId: string;
  token: symbol;
  scope: ChannelToolScope;
  outputs?: Map<string, { current(): boolean; name: string; bytes: Buffer }>;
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

export function captureFeishuOutputs(session: { sessionId?: string; sessionInstanceId?: string }) {
  const active = session.sessionId ? activeBySession.get(session.sessionId) : undefined;
  if (!active || active.sessionInstanceId !== session.sessionInstanceId || active.scope.channel !== 'feishu') return;
  return active.outputs ??= new Map();
}

export function hasCurrentFeishuOutput(reference: string, origin: { sessionId: string } | { messageId: string }): boolean {
  if ('sessionId' in origin) return activeBySession.get(origin.sessionId)?.outputs?.get(reference)?.current() === true;
  for (const active of activeBySession.values()) {
    if (active.scope.channel !== 'feishu' || active.scope.triggerMessageId !== origin.messageId) continue;
    if (active.outputs?.get(reference)?.current()) return true;
  }
  return false;
}

export function resetChannelToolScopeForTests(): void {
  activeBySession.clear();
  replyMediaBySession.clear();
  replyFilesBySession.clear();
}

export type TelegramReplyMediaScope = Pick<TelegramToolScope, 'im' | 'laneUserId'> & {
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
