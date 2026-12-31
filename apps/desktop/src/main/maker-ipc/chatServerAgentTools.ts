import { randomUUID } from 'node:crypto';
import { z, ZodError } from 'zod';
import { isValidPluginResourceId } from '@cindy/plugin-protocol';
import type { GroupChatToolCallbacks, GroupToolOutcome } from '@cindy/mcps';
import { botGroupMessageHeadline } from '@cindy/maker-shared/botGroupChat';
import { botGroupMentionAudience, resolveBotGroupMentions } from '@cindy/maker-shared/botGroupMentions';
import {
  BOT_GROUP_ATTACHMENTS_MAX,
  botGroupPictureUrl,
  botGroupThreadShareOperationId,
  buildBotGroupQuoteCard,
  buildBotGroupThreadShareCard,
  buildBotGroupPluginCard,
  type BotGroupPluginCard,
  readBotGroupQuote,
  readBotGroupThreadShareCard,
  type BotGroupMention,
  type BotGroupQuoteView,
} from '../../shared/botGroupChat.js';
import { unlinkLocalFileLinks } from '../im/shared/localFileLinks.js';
import {
  ChatResponseError,
  chatGroupFailure,
  isPermanentAttachmentUploadError,
  missingGroupCode,
} from './chatServerErrors.js';
import {
  GroupAttachmentError,
  prepareExplicitGroupAttachments,
  prepareScheduledGroupReply,
  type GroupAttachmentResolverDeps,
  type ScheduledGroupTurnContext,
} from './chatServerGroupAttachmentsCore.js';
import type { createChatMediaCore } from './chatServerMediaCore.js';
import {
  finalizeInlineAttachmentLinks,
  stripReplyImageLinks,
  trimGroupReplyText,
} from './chatServerReplyAttachments.js';
import type { prepareChatReplyFiles } from './chatServerReplyFiles.js';
import type { prepareChatReplyImages } from './chatServerReplyImages.js';
import {
  bodyText,
  chatAttachmentName,
  chatGroupPublicAddress,
  chatId,
  isGroupRoom,
  readChatMessages,
  readChatRooms,
  type ChatRequest,
  type Member,
  type Message,
  type Room,
  type Snapshot,
} from './chatServerGroupCore.js';
import type { ChatUploadAttachment, ChatUploadOptions } from './chatServerMediaCore.js';
import type { ChatContentBlock } from './chatServerMigration.js';
import { isShareableThreadReply, threadPreviewAttachments, threadPreviewText } from './chatServerThreads.js';
import { issueAttachmentRef, resolveAttachmentRefs, type AttachmentDestination } from './teammateAttachmentRefs.js';

export type TeammateAttachmentSource = Parameters<typeof issueAttachmentRef>[0]['source'];
export type TeammateAttachmentLookup = NonNullable<Parameters<typeof issueAttachmentRef>[0]['lookup']>;

const MAX_ROOM_PAGES = 10;
const MAX_FALLBACK_ROOMS = 6;
const MAX_FALLBACK_IDS_CONCURRENCY = 6;
const MAX_BATCH_READ_IDS = 50;
const MAX_IDEMPOTENT_SEND_CACHE = 64;
const seqParam = z.string().regex(/^\d+$/, 'seq 必须是非负整数字符串');

class AgentGroupToolError extends Error {
  constructor(
    readonly errorCode: string,
    message: string,
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

class WriteGuardError extends Error {
  constructor(readonly causeError: unknown) {
    super('WRITE_GUARD_FAILED');
  }
}

async function assertBeforeWrite(beforeWrite?: () => Promise<void> | void): Promise<void> {
  if (!beforeWrite) return;
  try {
    await beforeWrite();
  } catch (error) {
    throw new WriteGuardError(error);
  }
}

export interface GroupMessageWriteGuard {
  prepare?: () => Promise<void> | void;
  check?: () => void;
  acceptResponse?: () => boolean;
}

export interface GroupAvatarPorts {
  api: ChatRequest;
  upload(image: { type: 'set'; data: Uint8Array; mimeType: string }, check: () => void, signal: AbortSignal): Promise<string>;
  patch<T>(route: string, method: string, data: unknown, actor: string | undefined, guard: GroupMessageWriteGuard): Promise<T>;
  changed(roomId: string): void;
}

export interface ChatServerAgentToolsPorts {
  groupAvatar?: Pick<GroupAvatarPorts, 'upload' | 'patch'>;
  ensureReady(): Promise<void>;
  selfId(): string;
  supportsMessageSearch(): boolean;
  supportsListRemoval?(): boolean;
  supportsPublicAddress?(): boolean;
  caps(): {
    independentReplies: boolean;
    supportsMemberMentionAll: boolean;
    supportsMentionAudiences: boolean;
    supportsPersonalMentionHistory: boolean;
  };
  api: ChatRequest;
  postMessage<T>(roomId: string, body: Record<string, unknown>, actorId?: string, guard?: GroupMessageWriteGuard): Promise<T>;
  postReaction(
    roomId: string,
    messageId: string,
    body: Record<string, unknown>,
    actorId?: string,
    guard?: GroupMessageWriteGuard,
  ): Promise<unknown>;
  uploadAttachments?(
    roomId: string,
    source: string,
    attachments: ChatUploadAttachment[],
    actorId: string,
    assertCurrent?: () => void | Promise<void>,
    options?: ChatUploadOptions,
  ): Promise<ChatContentBlock[]>;
  changed(roomId: string): void;
  isHiddenRoom?(roomId: string): boolean;
  resolveGroup?(groupId: string): Promise<string>;
  recentSnapshot(roomId: string): Promise<Snapshot>;
  quoteSnapshot(
    roomId: string,
    messageId: string,
    members: Promise<Member[]>,
    direct: boolean,
  ): Promise<BotGroupQuoteView & { recipientActorId?: string }>;
  readMessage?(roomId: string, messageId: string): Promise<Message | null | undefined>;
  projection: {
    memberName(member: Member, members: Member[]): string;
    shownMessages(messages: Message[], members: Member[], assistantDeviceId?: string | null): Message[];
    isAssistant(member: { id: string; kind: string; assistant?: boolean }): boolean;
    attachmentName?(block: Message['content'][number]): string;
  };
  localBot?(actorId: string): { id: string; status: string } | undefined;
  assistantActorId?(): string | null;
  canPostAsBot?(actorId: string): boolean;
  ensureAssistantSessionsReady(): Promise<void>;
  assistantSessions?(): Record<string, { sessionId: string; previousSessionIds?: string[] }>;
  taskCards?(): Record<string, { roomId: string; taskId: string; deviceId: string | null }>;
  uploadMedia?: ReturnType<typeof createChatMediaCore>['upload'];
  attachments?: GroupAttachmentResolverDeps & {
    prepareReplyFiles?: typeof prepareChatReplyFiles;
    prepareReplyImages: typeof prepareChatReplyImages;
    translate?: (key: string) => string;
  };
}

export interface GroupPluginMarket {
  lookup(id: string): Promise<{ scope: 'public' | 'organization' | 'personal'; name: string } | null>;
}

type StripCaller<T> = Omit<T, 'callerSessionId'> & { defaultGroupId?: string };
type WriteInput<T> = StripCaller<T> & {
  callerSessionId?: string;
  beforeWrite?: () => Promise<void> | void;
  asBotId?: string;
  pluginMarket?: GroupPluginMarket;
};

export interface ResolvedGroupActorTarget {
  ok: true;
  groupId: string;
  groupName: string;
  threadRootId?: string;
  actorId: string;
  actorName: string;
  sender: 'assistant' | 'bot';
  botId?: string;
}

export type GroupActorTargetLookup =
  | ResolvedGroupActorTarget
  | {
      ok: false;
      reason: 'CONNECTION' | 'GROUP_UNAVAILABLE' | 'NOT_GROUP_MEMBER' | 'ASSISTANT_DISABLED' | 'BOT_UNAVAILABLE';
    };

export interface GroupChatAgentService {
  groupAvatar?: GroupAvatarPorts;
  defaultGroupForSession(sessionId: string): string | undefined;
  canPostAsGroupBuddy?(actorId: string, botId: string): boolean;
  resolveSessionGroupBinding(sessionId: string): { groupId: string; threadRootId?: string; sender: 'assistant' } | undefined;
  resolveScheduledAssistantBinding(sessionId: string): Promise<ReturnType<GroupChatAgentService['resolveSessionGroupBinding']>>;
  resolveGroupActorTarget(input: {
    groupId: string;
    threadRootId?: string;
    sender: 'assistant' | 'bot';
    botId?: string;
  }): Promise<GroupActorTargetLookup>;
  postScheduledGroupMessage(input: {
    groupId: string;
    threadRootId?: string;
    actorId: string;
    botId?: string;
    text: string;
    operationId: string;
    turn?: ScheduledGroupTurnContext;
    beforeWrite?: () => Promise<void> | void;
    assertWriteCurrent?: () => void;
  }): Promise<{ messageId: string; seq?: string }>;
  listGroups(input: { query?: string; includeArchived?: boolean }): Promise<GroupToolOutcome>;
  getGroup(input: StripCaller<Parameters<GroupChatToolCallbacks['getGroup']>[0]>): Promise<GroupToolOutcome>;
  searchMessages(input: StripCaller<Parameters<GroupChatToolCallbacks['searchMessages']>[0]>): Promise<GroupToolOutcome>;
  readMessages(input: StripCaller<Parameters<GroupChatToolCallbacks['readMessages']>[0]>): Promise<GroupToolOutcome>;
  listThreads(input: StripCaller<Parameters<GroupChatToolCallbacks['listThreads']>[0]>): Promise<GroupToolOutcome>;
  resolveAttachmentDestination?(input: {
    sessionId: string;
    asBotId: string;
    groupId?: string;
    defaultGroupId?: string;
    targetMessageId?: string;
  }): Promise<AttachmentDestination | null>;
  prepareAttachment?(input: {
    callerSessionId: string;
    asBotId: string;
    groupId?: string;
    defaultGroupId?: string;
    targetMessageId?: string;
    source: TeammateAttachmentSource;
    lookup: TeammateAttachmentLookup;
    beforeWrite?: () => Promise<void> | void;
  }): Promise<GroupToolOutcome>;
  sendMessage(input: WriteInput<Parameters<GroupChatToolCallbacks['sendMessage']>[0]>): Promise<GroupToolOutcome>;
  replyThread(input: WriteInput<Parameters<GroupChatToolCallbacks['replyThread']>[0]>): Promise<GroupToolOutcome>;
  setReaction(input: WriteInput<Parameters<GroupChatToolCallbacks['setReaction']>[0]>): Promise<GroupToolOutcome>;
}

interface ServerSearchHit {
  conversationId: string;
  conversationName: string;
  message: Message;
  context?: Message[];
}

interface ServerSearchResponse {
  hits: ServerSearchHit[];
  hasMore?: boolean;
  nextCursor: string | null;
}

interface ServerThreadSummaryItem {
  replyCount: number;
  lastReplySeq: string;
  lastReplyAt: string;
  root: Message;
  latestReply: Message;
}

interface ServerThreadListResponse {
  threads: ServerThreadSummaryItem[];
  hasMore?: boolean;
  nextBefore: string | null;
}

function mapToolError(error: unknown): GroupToolOutcome {
  if (error instanceof AgentGroupToolError) {
    return {
      ok: false,
      errorCode: error.errorCode,
      message: error.message,
      ...(error.data ? { data: error.data } : {}),
    };
  }
  if (error instanceof GroupAttachmentError) {
    return {
      ok: false,
      errorCode: error.errorCode,
      message: error.message,
    };
  }
  if (error instanceof ZodError) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      message: error.issues.map(issue => issue.message).join('; ') || '参数格式无效。',
    };
  }
  if (error instanceof ChatResponseError) {
    if (error.status === 429) {
      return {
        ok: false,
        errorCode: 'RATE_LIMITED',
        message: '群聊服务请求过于频繁，请稍后重试。',
        ...(error.retryAt ? { data: { retry_after_ms: Math.max(0, error.retryAt - Date.now()) } } : {}),
      };
    }
    if (error.status === 404) {
      return {
        ok: false,
        errorCode: missingGroupCode(error.message),
        message: '目标群聊或消息不存在，或当前账号无权访问。',
      };
    }
    if (error.status === 403) {
      return {
        ok: false,
        errorCode: 'PERMISSION_DENIED',
        message: `当前账号无权执行该群聊操作（${error.message}）。`,
      };
    }
    const mapped = chatGroupFailure(error);
    return { ok: false, errorCode: mapped.errorCode, message: mapped.message };
  }
  if (error instanceof Error) {
    switch (error.message) {
      case 'QUOTE_UNAVAILABLE':
        return {
          ok: false,
          errorCode: 'QUOTE_UNAVAILABLE',
          message: '目标引用消息不存在、已删除或位于话题楼层内（回复话题请改用 reply_group_thread）。',
        };
      case 'MENTION_UNAVAILABLE':
        return {
          ok: false,
          errorCode: 'MENTION_UNAVAILABLE',
          message: 'mention_actor_ids 中包含不在当前群内的成员，请先调用 get_group 核对 actor_id。',
        };
      case 'ALL_HUMANS_MENTION_FORBIDDEN':
        return {
          ok: false,
          errorCode: 'ALL_HUMANS_MENTION_FORBIDDEN',
          message: '当前群未开启普通成员 @所有人，仅群主或管理员可使用 mention_all。',
        };
      case 'CONVERSATION_NOT_FOUND':
      case 'NOT_A_GROUP':
        return {
          ok: false,
          errorCode: 'NOT_FOUND',
          message: '目标群聊不存在或当前账号未加入该群。',
        };
      case 'SHARE_UNAVAILABLE':
        return {
          ok: false,
          errorCode: 'SHARE_UNAVAILABLE',
          message: '该话题回复无法转发到主群。',
        };
      default: {
        const mapped = chatGroupFailure(error);
        return { ok: false, errorCode: mapped.errorCode, message: mapped.message };
      }
    }
  }
  return { ok: false, errorCode: 'CHAT_ERROR', message: '群聊操作失败。' };
}

async function runSafe(fn: () => Promise<Record<string, unknown>>): Promise<GroupToolOutcome> {
  try {
    return { ok: true, ...(await fn()) };
  } catch (error) {
    if (error instanceof WriteGuardError) throw error.causeError;
    return mapToolError(error);
  }
}

function mapShareFailure(error: unknown, shareOperationId: string): Record<string, unknown> {
  const raw = error instanceof WriteGuardError ? error.causeError : error;
  if (raw && typeof raw === 'object' && 'code' in raw && typeof (raw as { code?: unknown }).code === 'string') {
    const record = raw as { code: string; message?: unknown; reason?: unknown };
    return {
      code: record.code,
      message:
        typeof record.reason === 'string'
          ? record.reason
          : typeof record.message === 'string'
            ? record.message
            : '话题回复已发送，但转发到主群的权限校验未通过。',
      retryable: false,
      share_operation_id: shareOperationId,
    };
  }
  const mapped = mapToolError(raw);
  const retryable =
    !(error instanceof WriteGuardError) &&
    !(raw instanceof AgentGroupToolError) &&
    !(raw instanceof ChatResponseError && raw.status >= 400 && raw.status < 500 && raw.status !== 429);
  return {
    code: mapped.ok ? 'SHARE_FAILED' : mapped.errorCode,
    message: mapped.ok ? '话题回复已发送，但转发到主群失败。' : mapped.message,
    retryable,
    ...(!mapped.ok && mapped.data?.retry_after_ms !== undefined ? { retry_after_ms: mapped.data.retry_after_ms } : {}),
    share_operation_id: shareOperationId,
  };
}

type GroupPostBody = Record<string, unknown> & { mentions: string[] };

type SavedSend = {
  signature: string;
  quotedMessageId: string | null;
  body?: GroupPostBody;
  pluginScope?: 'public' | 'organization';
  hasAttachments?: boolean;
  uploadedBlocks?: Map<string, ChatContentBlock>;
  receipt?: Record<string, unknown>;
  inFlight?: Promise<Record<string, unknown>>;
};

function attachmentErrorMessage(code: string): string {
  switch (code) {
    case 'INVALID_PDF':
      return '目标文件不是有效的 PDF（文件头须为 %PDF-）。';
    case 'INVALID_FILENAME':
      return '附件文件名不合法，仅支持 .pdf 文件。';
    case 'OUTSIDE_WORKSPACE':
      return '目标文件不在当前伙伴工作目录内，拒绝签发。';
    case 'SYMLINK_OUTSIDE_WORKSPACE':
      return '目标符号链接指向工作目录之外，拒绝签发。';
    case 'UNSAFE_FILE':
      return '目标文件不是安全的常规文件，拒绝签发。';
    case 'FILE_TOO_LARGE':
      return '单个 PDF 附件不能超过 25 MiB。';
    case 'ATTACHMENTS_TOO_LARGE':
      return '单条消息附件合计大小不能超过 100 MiB。';
    case 'INVALID_ATTACHMENT_COUNT':
      return '附件数量须为 1 到 10 份。';
    case 'ATTACHMENT_EXPIRED':
      return '附件凭证已过期（有效期 10 分钟），请重新调用 prepare_group_attachment。';
    case 'FILE_CHANGED':
      return '签发后附件文件内容已变更，请核对后重新调用 prepare_group_attachment。';
    case 'TARGET_MISMATCH':
      return '附件凭证与当前会话、伙伴、目标群或话题不匹配，请重新签发。';
    case 'EXTERNAL_GROUP':
      return '带 PDF 附件的群发送仅支持已明确标记为内部群的群聊。';
    case 'UNKNOWN_ATTACHMENT':
      return '找不到对应的附件凭证，请先调用 prepare_group_attachment 签发。';
    case 'ATTACHMENT_STORE_FULL':
      return '当前待发送的附件凭证数量已达上限，请稍后重试。';
    default:
      return `附件校验失败（${code}）。`;
  }
}

function attachmentReceipts(content: unknown): Array<{ media_id: string | null; name: string }> {
  if (!Array.isArray(content)) return [];
  const receipts: Array<{ media_id: string | null; name: string }> = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const block = item as { type?: unknown; mediaId?: unknown; caption?: unknown };
    if (block.type !== 'media') continue;
    receipts.push({
      media_id: typeof block.mediaId === 'string' && block.mediaId ? block.mediaId : null,
      name: typeof block.caption === 'string' && block.caption ? block.caption : 'file',
    });
  }
  return receipts;
}

const explicitAttachmentListParam = z
  .array(z.string().trim().min(1).max(4096))
  .min(1)
  .max(BOT_GROUP_ATTACHMENTS_MAX);

function teammateMentionReceipt(snapshot: Snapshot, mentions: string[]) {
  const targets = new Set(mentions);
  const teammates = snapshot.members.filter(member => member.kind === 'bot' && targets.has(member.id));
  if (teammates.length === 0) return {};
  return {
    mentioned_teammate_actor_ids: teammates.map(member => member.id),
    teammate_execution_status: 'unconfirmed',
    note: '群消息已发送。仅凭发送回执无法确认被提及的伙伴是否已开始处理。请查看原消息下的回复或失败提示，避免重复发送。',
  };
}

export function createChatServerAgentTools(ports: ChatServerAgentToolsPorts): GroupChatAgentService {
  const idempotentSendCache = new Map<string, SavedSend>();
  const rememberIdempotentSend = (key: string, entry: SavedSend) => {
    idempotentSendCache.delete(key);
    idempotentSendCache.set(key, entry);
    if (idempotentSendCache.size > MAX_IDEMPOTENT_SEND_CACHE) {
      const oldest = idempotentSendCache.keys().next().value;
      if (oldest !== undefined) idempotentSendCache.delete(oldest);
    }
  };

  async function resolvePluginCard(
    input: { pluginId?: string; pluginMarket?: GroupPluginMarket },
    guard: GroupMessageWriteGuard,
  ): Promise<{ scope: 'public' | 'organization'; card: BotGroupPluginCard }> {
    const { pluginId, pluginMarket } = input;
    if (!isValidPluginResourceId(pluginId) || !pluginMarket) {
      throw new AgentGroupToolError('INVALID_PARAMS', '请使用市场中可分享的插件编号。');
    }
    await guard.prepare?.();
    guard.check?.();
    const plugin = await pluginMarket.lookup(pluginId).catch(() => null);
    const scope = plugin?.scope;
    if (!plugin || (scope !== 'public' && scope !== 'organization')) {
      throw new AgentGroupToolError('PLUGIN_UNAVAILABLE', '插件不可用或当前账号无权分享。');
    }
    await guard.prepare?.();
    guard.check?.();
    return { scope, card: buildBotGroupPluginCard(pluginId, scope, plugin.name) };
  }

  async function uploadExplicitAttachments(
    roomId: string,
    operationId: string,
    authorActorId: string,
    callerSessionId: string | undefined,
    rawAttachments: readonly string[] | undefined,
    guard: GroupMessageWriteGuard,
  ): Promise<ChatContentBlock[]> {
    if (!rawAttachments?.length) return [];
    const parsed = explicitAttachmentListParam.parse(rawAttachments);
    if (!ports.uploadMedia || !ports.attachments) {
      throw new AgentGroupToolError('CAPABILITY_NOT_AVAILABLE', '当前群聊服务暂不支持上传附件。');
    }
    if (!callerSessionId) {
      throw new AgentGroupToolError('PERMISSION_DENIED', '无法识别调用方任务身份，不能读取附件。');
    }
    const assertCurrent = async () => {
      await guard.prepare?.();
      guard.check?.();
    };
    await assertCurrent();
    const prepared = await prepareExplicitGroupAttachments(
      { sessionId: callerSessionId, attachments: parsed, assertCurrent },
      ports.attachments,
    );
    await assertCurrent();
    return ports.uploadMedia(
      roomId,
      `agent-tool:${operationId}`,
      prepared.attachments,
      authorActorId,
      assertCurrent,
    );
  }

  const attachmentLabel = (block: Message['content'][number]) =>
    ports.projection.attachmentName
      ? ports.projection.attachmentName(block)
      : chatAttachmentName(block, () => '文件');

  const resolveThreadTitle = (root: Message): string => {
    const headline = botGroupMessageHeadline({ title: root.title, content: bodyText(root) }).trim();
    if (headline) return headline.slice(0, 120);
    const preview = threadPreviewText(root).trim();
    if (preview) return preview.slice(0, 120);
    const files = threadPreviewAttachments(root, attachmentLabel).map(file => file.name).join(', ').trim();
    return (files || root.id).slice(0, 120);
  };

  async function resolveAndUploadAttachments(params: {
    roomId: string;
    operationId: string;
    postActorId: string;
    files: Array<{ name: string; size: number; sha256: string; bytes: Buffer }>;
    guard: GroupMessageWriteGuard;
    cacheKey: string | null;
    signature: string | null;
    quotedMessageId: string | null;
    reused?: ReadonlyMap<string, ChatContentBlock>;
  }): Promise<ChatContentBlock[]> {
    const upload = ports.uploadAttachments;
    if (!upload) {
      throw new AgentGroupToolError('CAPABILITY_NOT_AVAILABLE', '当前环境不支持上传群聊 PDF 附件。');
    }
    const items: ChatUploadAttachment[] = params.files.map((file, index) => ({
      id: `${index}:${file.sha256}`,
      name: file.name,
      category: 'file',
      mimeType: 'application/pdf',
      size: file.size,
      path: null,
      url: null,
      readBytes: async () => file.bytes,
      assertCurrent: params.guard.check,
    }));
    const blocks = await upload(
      params.roomId,
      `tool:${params.operationId}`,
      items,
      params.postActorId,
      async () => {
        await params.guard.prepare?.();
        params.guard.check?.();
      },
      {
        ...(params.reused ? { reused: params.reused } : {}),
        ...(params.cacheKey && params.signature
          ? {
              onPartialSuccess(partial) {
                const existing = idempotentSendCache.get(params.cacheKey!);
                if (existing && existing.signature !== params.signature) return;
                const merged = new Map(existing?.uploadedBlocks);
                for (const [id, block] of partial) merged.set(id, block);
                rememberIdempotentSend(params.cacheKey!, {
                  ...(existing ?? { signature: params.signature!, quotedMessageId: params.quotedMessageId }),
                  signature: params.signature!,
                  quotedMessageId: existing?.quotedMessageId ?? params.quotedMessageId,
                  hasAttachments: true,
                  uploadedBlocks: merged,
                });
              },
            }
          : {}),
      },
    );
    if (blocks.length !== params.files.length) {
      throw new AgentGroupToolError('ATTACHMENT_UPLOAD_INCOMPLETE', '部分 PDF 附件未能上传成功，消息未发送。');
    }
    return blocks;
  }

  const readSingleMessage = async (roomId: string, messageId: string): Promise<Message | null> => {
    if (ports.readMessage) return (await ports.readMessage(roomId, messageId)) ?? null;
    try {
      const msg = await ports.api<Message>(`/conversations/${roomId}/messages/${chatId.parse(messageId)}`);
      return msg?.id === messageId ? msg : null;
    } catch (error) {
      if (error instanceof ChatResponseError && [403, 404].includes(error.status)) return null;
      throw error;
    }
  };

  function resolveSessionGroupBinding(
    sessionId: string,
  ): { groupId: string; threadRootId?: string; sender: 'assistant' } | undefined {
    if (!sessionId) return undefined;
    try {
      const assistants = ports.assistantSessions?.() ?? {};
      for (const [key, record] of Object.entries(assistants)) {
        if (record.sessionId !== sessionId && !record.previousSessionIds?.includes(sessionId)) continue;
        const [roomId, threadPart] = key.split(':thread:');
        if (!roomId || !chatId.safeParse(roomId).success) continue;
        const threadRootId = threadPart && chatId.safeParse(threadPart).success ? threadPart : undefined;
        return { groupId: roomId, ...(threadRootId ? { threadRootId } : {}), sender: 'assistant' };
      }
    } catch {
    }
    return undefined;
  }

  function defaultGroupForSession(sessionId: string): string | undefined {
    const assistantBinding = resolveSessionGroupBinding(sessionId);
    if (assistantBinding) return assistantBinding.groupId;
    try {
      const cards = ports.taskCards?.() ?? {};
      const rooms = new Set<string>();
      for (const card of Object.values(cards)) {
        if (card.deviceId === null && card.taskId === sessionId && chatId.safeParse(card.roomId).success) {
          rooms.add(card.roomId);
        }
      }
      if (rooms.size === 1) return [...rooms][0];
    } catch {
    }
    return undefined;
  }

  function canPostAsGroupBuddy(actorId: string, botId: string): boolean {
    const profile = ports.localBot?.(actorId);
    return profile?.id === botId && profile.status === 'active'
      && (ports.canPostAsBot?.(actorId) ?? true);
  }

  function resolveBotActorInSnapshot(s: Snapshot, botId: string): { actorId: string; actorName: string } | { reason: 'NOT_GROUP_MEMBER' | 'BOT_UNAVAILABLE' } {
    const member = s.members.find(
      m => m.kind === 'bot' && m.state === 'joined' && ports.localBot?.(m.id)?.id === botId,
    );
    if (!member) return { reason: 'NOT_GROUP_MEMBER' };
    if (!canPostAsGroupBuddy(member.id, botId)) return { reason: 'BOT_UNAVAILABLE' };
    return { actorId: member.id, actorName: ports.projection.memberName(member, s.members) };
  }

  function companionWriteGuard(
    s: Snapshot,
    botId: string | undefined,
    actorId: string | undefined,
    denied: (reason: 'NOT_GROUP_MEMBER' | 'BOT_UNAVAILABLE') => Error = reason => new AgentGroupToolError(
      reason,
      '当前电脑已无法代表该伙伴发言。',
    ),
  ): (() => void) | undefined {
    if (!botId) return undefined;
    return () => {
      const bot = resolveBotActorInSnapshot(s, botId);
      if ('reason' in bot) throw denied(bot.reason);
      if (bot.actorId !== actorId) throw denied('BOT_UNAVAILABLE');
    };
  }

  function interactiveWriteGuard(
    s: Snapshot,
    input: { asBotId?: string; beforeWrite?: () => Promise<void> | void },
    actorId: string | undefined,
    denied?: (reason: 'NOT_GROUP_MEMBER' | 'BOT_UNAVAILABLE') => Error,
  ): GroupMessageWriteGuard {
    return {
      prepare: input.beforeWrite ? () => assertBeforeWrite(input.beforeWrite) : undefined,
      check: companionWriteGuard(s, input.asBotId, actorId, denied),
    };
  }

  function resolveHumanMentionIdsFromText(s: Snapshot, text: string, excludeActorId: string): string[] {
    const humanMembers = s.members
      .filter(m => m.kind === 'human' && m.state === 'joined' && m.id !== excludeActorId)
      .map(m => ({
        botId: m.id,
        name: ports.projection.memberName(m, s.members),
        displayName: m.displayName,
        nickname: m.nickname,
      }));
    if (humanMembers.length === 0) return [];
    return resolveBotGroupMentions(text, { members: humanMembers, allLabels: [] }).botIds;
  }

  async function listJoinedRooms(includeArchived: boolean): Promise<Room[]> {
    const rooms: Room[] = [];
    let after: string | undefined;
    const canIncludeHidden = includeArchived && ports.supportsListRemoval?.() === true;
    for (let pageIndex = 0; pageIndex < MAX_ROOM_PAGES; pageIndex += 1) {
      const page = canIncludeHidden
        ? await ports.api<Room[]>(
            `/conversations?limit=100&includeHidden=true${after ? `&after=${encodeURIComponent(after)}` : ''}`,
          )
        : await readChatRooms(ports.api, after);
      if (!Array.isArray(page)) throw new Error('CHAT_RESPONSE_INVALID');
      for (const room of page) {
        if (room.state !== 'joined' || !isGroupRoom(room) || room.dissolved_at) continue;
        const hidden = ports.isHiddenRoom?.(room.id) === true;
        if (!includeArchived && (room.archived || hidden)) continue;
        rooms.push(room);
      }
      if (page.length < 100) break;
      const next = page.at(-1)?.id;
      if (!next || next === after) break;
      after = next;
    }
    return rooms;
  }

  async function resolveRoomId(selector: string | undefined, defaultGroupId?: string): Promise<string> {
    const trimmed = selector?.trim();
    if (!trimmed || trimmed === 'current') {
      if (!defaultGroupId) {
        throw new AgentGroupToolError(
          'GROUP_REQUIRED',
          '当前会话不在特定群聊内，请传入 group_id（UUID 或群名），或先调用 list_groups 查找目标群。',
        );
      }
      return ports.resolveGroup ? ports.resolveGroup(defaultGroupId) : chatId.parse(defaultGroupId);
    }
    if (chatId.safeParse(trimmed).success) {
      return ports.resolveGroup ? ports.resolveGroup(trimmed) : trimmed;
    }
    const rooms = await listJoinedRooms(true);
    const lower = trimmed.toLowerCase();
    const activeRooms = rooms.filter(r => !r.archived && ports.isHiddenRoom?.(r.id) !== true);
    const pickFrom = (pool: Room[]): Room[] => {
      const exactCase = pool.filter(r => r.name === trimmed);
      if (exactCase.length > 0) return exactCase;
      const exactFold = pool.filter(r => r.name.toLowerCase() === lower);
      if (exactFold.length > 0) return exactFold;
      return pool.filter(r => r.name.toLowerCase().includes(lower));
    };
    const candidates = pickFrom(activeRooms).length > 0 ? pickFrom(activeRooms) : pickFrom(rooms);
    if (candidates.length === 1) return candidates[0]!.id;
    if (candidates.length > 1) {
      throw new AgentGroupToolError(
        'AMBIGUOUS_GROUP_NAME',
        `匹配到多个群名包含 "${trimmed}" 的群聊，请改传具体的 group_id。`,
        {
          candidates: candidates.slice(0, 15).map(r => ({
            group_id: r.id,
            name: r.name,
            topic: r.topic,
            archived: r.archived,
          })),
        },
      );
    }
    throw new AgentGroupToolError(
      'GROUP_NOT_FOUND',
      `未找到名称匹配 "${trimmed}" 的已加入群聊，请调用 list_groups 查看当前可用群聊。`,
    );
  }

  function projectMessage(roomId: string, m: Message, members: Member[], assistantDeviceId: string | null) {
    const self = ports.selfId();
    const member = members.find(candidate => candidate.id === m.authorId);
    const authorName = member ? ports.projection.memberName(member, members) : m.author.name;
    const botProfile = ports.localBot?.(m.authorId);
    const isAssistant = ports.projection.isAssistant(member ?? { id: m.authorId, kind: m.author.kind });
    const quote = readBotGroupQuote(m.content);
    const shareCard = readBotGroupThreadShareCard(m);
    const attachments = m.deleted
      ? []
      : m.content
          .filter(block => block.type === 'media')
          .map(block => ({
            media_id: block.mediaId ?? null,
            name: attachmentLabel(block),
          }));
    return {
      id: m.id,
      group_id: roomId,
      seq: m.seq,
      thread_root_id: m.threadRootId,
      reply_count: m.replyCount ?? 0,
      author_actor_id: m.authorId,
      ...(botProfile ? { author_bot_id: botProfile.id } : {}),
      author_kind: isAssistant ? 'assistant' : m.author.kind,
      author_name: authorName,
      is_self: m.authorId === self,
      deleted: m.deleted,
      text: bodyText(m),
      ...(quote
        ? {
            quote: {
              message_id: quote.messageId,
              author_name: quote.authorName,
              excerpt: quote.excerpt,
              ...(quote.sequence ? { seq: String(quote.sequence) } : {}),
            },
          }
        : {}),
      ...(shareCard
        ? {
            shared_thread_reply: {
              message_id: shareCard.messageId,
              thread_root_id: shareCard.threadRootId,
            },
          }
        : {}),
      ...(m.mentions?.length ? { mentions: m.mentions } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(m.reactions?.length ? { reactions: m.reactions } : {}),
      created_at: m.createdAt,
    };
  }

  function projectMember(member: Member, members: Member[]) {
    const self = ports.selfId();
    const botProfile = ports.localBot?.(member.id);
    const isAssistant = ports.projection.isAssistant(member);
    const avatarUrl = isAssistant
      ? null
      : (botGroupPictureUrl(member.groupAvatar)
        ?? botGroupPictureUrl(member.avatar)
        ?? botGroupPictureUrl(member.defaultAvatarUrl));
    return {
      actor_id: member.id,
      ...(botProfile ? { bot_id: botProfile.id } : {}),
      kind: isAssistant ? 'assistant' : member.kind,
      name: ports.projection.memberName(member, members),
      raw_name: member.displayName || member.name,
      ...(member.nickname ? { nickname: member.nickname } : {}),
      ...(avatarUrl ? { avatar_url: avatarUrl } : {}),
      role: member.role,
      is_self: member.id === self,
      is_owned: member.ownerActorId === self || Boolean(botProfile),
      ...(member.assistant ? { is_group_assistant: true } : {}),
    };
  }

  function resolveHumanWriteMentions(
    snapshot: Snapshot,
    mentionActorIds: readonly string[] | undefined,
    mentionAll: boolean | undefined,
  ): {
    recipients: string[];
    namedMentions?: string[];
    mentionAudience?: 'humans' | 'bots' | 'everyone';
  } {
    const self = ports.selfId();
    const caps = ports.caps();
    const explicitIds = mentionActorIds?.filter(Boolean) ?? [];
    const broadcastAll = mentionAll === true;
    if (!broadcastAll && explicitIds.length === 0) {
      return { recipients: [self] };
    }
    const joined = snapshot.members.filter(m => m.state === 'joined');
    if (broadcastAll && caps.supportsMemberMentionAll && !snapshot.room.allow_member_mention_all) {
      const selfMember = joined.find(m => m.id === self);
      if (!['owner', 'admin'].includes(selfMember?.role ?? '')) {
        throw new Error('ALL_HUMANS_MENTION_FORBIDDEN');
      }
    }
    const named = explicitIds.map(target => {
      const found = joined.find(m => m.id === target || ports.localBot?.(m.id)?.id === target);
      if (!found) throw new Error('MENTION_UNAVAILABLE');
      return found.id;
    });
    const broadcastHumans = broadcastAll
      ? joined.filter(m => m.id !== self && m.kind === 'human').map(m => m.id)
      : [];
    const recipients = [...new Set([...named, ...broadcastHumans])];
    const effectiveRecipients =
      broadcastAll && recipients.length === 0 && !caps.supportsMentionAudiences ? [self] : recipients;
    const mentionSpec: BotGroupMention = { all: broadcastAll, botIds: named };
    const audience = caps.supportsMentionAudiences ? botGroupMentionAudience(mentionSpec) : undefined;
    const namedMentions =
      caps.supportsPersonalMentionHistory && broadcastAll && named.length > 0 ? [...new Set(named)] : undefined;
    return {
      recipients: effectiveRecipients,
      ...(namedMentions ? { namedMentions } : {}),
      ...(audience ? { mentionAudience: audience } : {}),
    };
  }

  async function resolveAuthorFilter(author: string | undefined, roomId: string | undefined): Promise<string | undefined> {
    const trimmed = author?.trim();
    if (!trimmed) return undefined;
    if (chatId.safeParse(trimmed).success) return trimmed;
    if (!roomId) {
      throw new AgentGroupToolError(
        'AUTHOR_REQUIRES_GROUP_OR_UUID',
        '跨群全局检索时 author 需传 actor_id（UUID）；按成员名字检索请同时指定 group_id。',
      );
    }
    const s = await ports.recentSnapshot(roomId);
    const lower = trimmed.toLowerCase();
    const joinedOrKnown = s.members;
    const exact = joinedOrKnown.filter(m => {
      const display = ports.projection.memberName(m, joinedOrKnown).toLowerCase();
      return display === lower || m.name.toLowerCase() === lower || (m.nickname?.toLowerCase() ?? '') === lower;
    });
    const matches =
      exact.length > 0
        ? exact
        : joinedOrKnown.filter(m => {
            const display = ports.projection.memberName(m, joinedOrKnown).toLowerCase();
            return display.includes(lower) || m.name.toLowerCase().includes(lower);
          });
    if (matches.length === 1) return matches[0]!.id;
    if (matches.length > 1) {
      throw new AgentGroupToolError(
        'AMBIGUOUS_AUTHOR_NAME',
        `群内有多个成员匹配 "${trimmed}"，请改传具体的 actor_id。`,
        {
          candidates: matches.map(m => ({
            actor_id: m.id,
            name: ports.projection.memberName(m, joinedOrKnown),
            kind: m.kind,
          })),
        },
      );
    }
    throw new AgentGroupToolError(
      'AUTHOR_NOT_FOUND',
      `群内未找到名称匹配 "${trimmed}" 的成员，可调用 get_group 查看完整成员列表。`,
    );
  }

  return {
    ...(ports.groupAvatar ? { groupAvatar: { ...ports.groupAvatar, api: ports.api, changed: ports.changed } } : {}),
    defaultGroupForSession,
    canPostAsGroupBuddy,
    resolveSessionGroupBinding,
    async resolveScheduledAssistantBinding(sessionId) {
      await ports.ensureAssistantSessionsReady();
      return resolveSessionGroupBinding(sessionId);
    },

    async resolveGroupActorTarget(input) {
      try {
        await ports.ensureReady();
      } catch {
        return { ok: false, reason: 'CONNECTION' };
      }
      let roomId: string;
      try {
        roomId = ports.resolveGroup ? await ports.resolveGroup(input.groupId) : chatId.parse(input.groupId);
      } catch {
        return { ok: false, reason: 'GROUP_UNAVAILABLE' };
      }
      let s: Snapshot;
      try {
        s = await ports.recentSnapshot(roomId);
      } catch (error) {
        if (error instanceof ChatResponseError && [403, 404].includes(error.status)) {
          return { ok: false, reason: 'GROUP_UNAVAILABLE' };
        }
        return { ok: false, reason: 'CONNECTION' };
      }
      if (!isGroupRoom(s.room) || s.room.state !== 'joined' || s.room.archived || s.room.dissolved_at) {
        return { ok: false, reason: 'GROUP_UNAVAILABLE' };
      }
      if (input.sender === 'assistant') {
        if (s.room.assistant === false) return { ok: false, reason: 'ASSISTANT_DISABLED' };
        const assistantMember = s.members.find(m => m.state === 'joined' && ports.projection.isAssistant(m));
        const assistantActorId = assistantMember?.id ?? ports.assistantActorId?.() ?? null;
        if (!assistantActorId) return { ok: false, reason: 'ASSISTANT_DISABLED' };
        return {
          ok: true,
          groupId: roomId,
          groupName: s.room.name,
          ...(input.threadRootId ? { threadRootId: input.threadRootId } : {}),
          actorId: assistantActorId,
          actorName: assistantMember ? ports.projection.memberName(assistantMember, s.members) : 'Cindy',
          sender: 'assistant',
        };
      }
      if (!input.botId) return { ok: false, reason: 'BOT_UNAVAILABLE' };
      const bot = resolveBotActorInSnapshot(s, input.botId);
      if ('reason' in bot) return { ok: false, reason: bot.reason };
      return {
        ok: true,
        groupId: roomId,
        groupName: s.room.name,
        ...(input.threadRootId ? { threadRootId: input.threadRootId } : {}),
        actorId: bot.actorId,
        actorName: bot.actorName,
        sender: 'bot',
        botId: input.botId,
      };
    },

    async postScheduledGroupMessage(input) {
      await ports.ensureReady();
      const roomId = ports.resolveGroup ? await ports.resolveGroup(input.groupId) : chatId.parse(input.groupId);
      const s = await ports.recentSnapshot(roomId);
      if (!isGroupRoom(s.room) || s.room.state !== 'joined' || s.room.archived || s.room.dissolved_at) {
        throw new Error('GROUP_UNAVAILABLE');
      }
      const rawText = z.string().parse(input.text);
      const threadRootId = input.threadRootId ? chatId.parse(input.threadRootId) : undefined;
      const assertCompanion = companionWriteGuard(s, input.botId, input.actorId, reason => new Error(reason));
      const assertCurrent = () => {
        input.assertWriteCurrent?.();
        assertCompanion?.();
      };
      const validateUpload = async () => {
        await input.beforeWrite?.();
        assertCurrent();
      };
      const translateNotice = (key: string, fallback: string) =>
        ports.attachments?.translate?.(key) ?? fallback;

      let contentText = rawText.trim().slice(0, 16_000);
      let uploadedMedia: ChatContentBlock[] = [];
      if (input.turn && ports.uploadMedia && ports.attachments) {
        await validateUpload();
        const prepared = await prepareScheduledGroupReply(
          { text: rawText, turn: input.turn, assertCurrent },
          ports.attachments,
        );
        let omittedDuringUpload = false;
        const uploadedMediaIds = new Map<string, string>();
        if (prepared.attachments.length > 0) {
          try {
            await validateUpload();
            uploadedMedia = await ports.uploadMedia(
              roomId,
              input.operationId,
              prepared.attachments,
              input.actorId,
              validateUpload,
              () => { omittedDuringUpload = true; },
              (attachment, block) => {
                if (block.type !== 'media' || !block.mediaId || !attachment.inlineRefKeys?.length) return;
                for (const refKey of attachment.inlineRefKeys) uploadedMediaIds.set(refKey, block.mediaId);
              },
            );
          } catch (error) {
            if (!isPermanentAttachmentUploadError(error)) throw error;
            await validateUpload();
            uploadedMedia = [];
            omittedDuringUpload = true;
          }
        }
        contentText = uploadedMedia.length > 0
          ? finalizeInlineAttachmentLinks(prepared.text, uploadedMediaIds)
          : finalizeInlineAttachmentLinks(
              stripReplyImageLinks(unlinkLocalFileLinks(prepared.text)),
              new Map(),
            );
        if (prepared.omittedFiles > 0) {
          const notice = translateNotice(
            'bots.groupChat.assistant.filesOutsideWorkingDir',
            '部分工作目录外的文件未随消息发送。',
          );
          contentText = contentText.trim() ? `${notice}\n\n${contentText}` : notice;
        }
        if (omittedDuringUpload || prepared.unavailableFiles > 0 || prepared.unavailableMedia) {
          const notice = translateNotice(
            'bots.groupChat.assistant.filesUnavailable',
            '部分附件无法上传，已跳过。',
          );
          contentText = contentText.trim() ? `${notice}\n\n${contentText}` : notice;
        }
        contentText = trimGroupReplyText(contentText.trim(), 16_000);
      } else {
        contentText = z.string().trim().min(1).parse(rawText).slice(0, 16_000);
      }
      const content: ChatContentBlock[] = [
        ...(contentText ? [{ type: 'text', text: contentText } as ChatContentBlock] : []),
        ...uploadedMedia,
      ];
      if (content.length === 0) {
        throw new Error('INVALID_INPUT');
      }
      const humanIds = resolveHumanMentionIdsFromText(s, contentText, input.actorId);
      const { recipients, mentionAudience } = resolveHumanWriteMentions(s, humanIds, false);
      const posted = await ports.postMessage<{ id: string; seq?: string }>(
        roomId,
        {
          operationId: input.operationId,
          ...(threadRootId ? { threadRootId } : {}),
          content,
          mentions: recipients,
          ...(mentionAudience ? { mentionAudience } : {}),
          ...(ports.caps().independentReplies ? { independentReplies: true } : {}),
        },
        input.actorId,
        {
          prepare: input.beforeWrite,
          check() {
            assertCurrent();
          },
        },
      );
      ports.changed(roomId);
      return { messageId: posted.id, ...(posted.seq ? { seq: posted.seq } : {}) };
    },

    listGroups: input =>
      runSafe(async () => {
        await ports.ensureReady();
        const includeArchived = input.includeArchived === true;
        const rooms = await listJoinedRooms(includeArchived);
        const q = input.query?.trim().toLowerCase();
        const filtered = q
          ? rooms.filter(
              r =>
                r.name.toLowerCase().includes(q) ||
                r.topic.toLowerCase().includes(q) ||
                r.description.toLowerCase().includes(q),
            )
          : rooms;
        return {
          self_actor_id: ports.selfId(),
          total: filtered.length,
          groups: filtered.map(room => ({
            group_id: room.id,
            name: room.name,
            topic: room.topic,
            description: room.description,
            response_mode: room.response_mode,
            archived: room.archived,
            hidden: ports.isHiddenRoom?.(room.id) === true,
            public_address: chatGroupPublicAddress(room, ports.supportsPublicAddress?.() === true),
            updated_at: room.updated_at,
          })),
        };
      }),

    getGroup: input =>
      runSafe(async () => {
        await ports.ensureReady();
        const roomId = await resolveRoomId(input.groupId, input.defaultGroupId);
        const s = await ports.recentSnapshot(roomId);
        if (!isGroupRoom(s.room)) throw new Error('NOT_A_GROUP');
        const joinedMembers = s.members.filter(m => m.state === 'joined');
        return {
          group_id: s.room.id,
          name: s.room.name,
          topic: s.room.topic,
          description: s.room.description,
          response_mode: s.room.response_mode,
          speaking_mode: s.room.speaking_mode,
          archived: s.room.archived,
          allow_member_mention_all: s.room.allow_member_mention_all ?? false,
          allow_mention_all_bots: s.room.allow_mention_all_bots ?? false,
          public_address: chatGroupPublicAddress(s.room, ports.supportsPublicAddress?.() === true),
          latest_seq: s.cursor,
          self_actor_id: ports.selfId(),
          member_count: joinedMembers.length,
          members: joinedMembers.map(m => projectMember(m, joinedMembers)),
        };
      }),

    searchMessages: input =>
      runSafe(async () => {
        await ports.ensureReady();
        const singleRoomId =
          input.groupId !== undefined ? await resolveRoomId(input.groupId, input.defaultGroupId) : undefined;
        const authorId = await resolveAuthorFilter(input.author, singleRoomId);
        const mentionedActorId = input.mentionsActorId ?? (input.mentionsMe ? ports.selfId() : undefined);
        const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
        const contextRadius = Math.min(Math.max(input.contextRadius ?? 2, 0), 5);

        if (ports.supportsMessageSearch()) {
          const params = new URLSearchParams();
          if (input.query?.trim()) params.set('q', input.query.trim());
          if (authorId) params.set('authorId', authorId);
          if (mentionedActorId) params.set('mentionsActorId', mentionedActorId);
          if (input.threadRootId) params.set('threadRootId', chatId.parse(input.threadRootId));
          if (input.scope) params.set('scope', input.scope);
          if (input.hasMedia !== undefined) params.set('hasMedia', String(input.hasMedia));
          if (input.includeArchived) params.set('includeArchived', 'true');
          if (input.from) params.set('from', input.from);
          if (input.to) params.set('to', input.to);
          params.set('contextRadius', String(contextRadius));
          if (input.cursor) params.set('cursor', input.cursor);
          params.set('limit', String(limit));

          const route = singleRoomId
            ? `/conversations/${singleRoomId}/messages/search?${params}`
            : `/messages/search?${params}`;
          const response = await ports.api<ServerSearchResponse>(route);
          const serverHits = Array.isArray(response.hits) ? response.hits : [];
          const emptyMembers: Member[] = [];
          const hits = serverHits.flatMap(item => {
            const visibleHit = ports.projection.shownMessages([item.message], emptyMembers, undefined);
            if (visibleHit.length === 0) return [];
            const hitMessage = visibleHit[0]!;
            const hitSeq = BigInt(hitMessage.seq);
            const visibleContext = ports.projection
              .shownMessages(item.context ?? [], emptyMembers, undefined)
              .filter(m => m.id !== hitMessage.id)
              .sort((a, b) => {
                const diff = BigInt(a.seq) - BigInt(b.seq);
                return diff < 0n ? -1 : diff > 0n ? 1 : 0;
              });
            const before = visibleContext.filter(m => BigInt(m.seq) < hitSeq);
            const after = visibleContext.filter(m => BigInt(m.seq) > hitSeq);
            return [
              {
                group_id: item.conversationId,
                group_name: item.conversationName,
                message: projectMessage(item.conversationId, hitMessage, emptyMembers, null),
                context_before: before.map(m => projectMessage(item.conversationId, m, emptyMembers, null)),
                context_after: after.map(m => projectMessage(item.conversationId, m, emptyMembers, null)),
              },
            ];
          });

          return {
            hits,
            next_cursor: response.nextCursor ?? null,
            server_search: true,
          };
        }

        const q = input.query?.trim();
        if (!q) {
          throw new AgentGroupToolError(
            'QUERY_REQUIRED_ON_LEGACY_SERVER',
            '当前连接的旧版服务端暂不支持无关键词的结构化筛选，请传入 query 关键词或使用 read_group_messages。',
          );
        }
        const fromMs = input.from ? Date.parse(input.from) : undefined;
        if (fromMs !== undefined && !Number.isFinite(fromMs)) {
          throw new AgentGroupToolError('INVALID_ARGS', 'from 参数必须是有效的 ISO-8601 时间戳。');
        }
        const toMs = input.to ? Date.parse(input.to) : undefined;
        if (toMs !== undefined && !Number.isFinite(toMs)) {
          throw new AgentGroupToolError('INVALID_ARGS', 'to 参数必须是有效的 ISO-8601 时间戳。');
        }
        const allRooms = singleRoomId
          ? [{ id: singleRoomId, name: (await listJoinedRooms(true)).find(r => r.id === singleRoomId)?.name ?? '' }]
          : (await listJoinedRooms(input.includeArchived === true)).map(r => ({ id: r.id, name: r.name }));
        const targetRooms = singleRoomId ? allRooms : allRooms.slice(0, MAX_FALLBACK_ROOMS);
        const omittedRooms = singleRoomId ? [] : allRooms.slice(MAX_FALLBACK_ROOMS);

        const emptyMembers: Member[] = [];
        const collected: Array<{ group_id: string; group_name: string; raw: Message }> = [];
        const failedRooms: Array<{ group_id: string; group_name: string; error: unknown }> = [];
        const truncatedGroupIds: string[] = [];
        let singleRoomRawCount = 0;
        let singleRoomTailSeq: string | null = null;

        await Promise.all(
          targetRooms.map(async room => {
            try {
              const rows = await ports.api<Message[]>(
                `/conversations/${room.id}/search?${new URLSearchParams({
                  q,
                  limit: String(limit),
                  ...(input.cursor && /^\d+$/.test(input.cursor) ? { before: input.cursor } : {}),
                })}`,
              );
              if (singleRoomId) {
                singleRoomRawCount = rows.length;
                singleRoomTailSeq = rows.at(-1)?.seq ?? null;
              } else if (rows.length === limit) {
                truncatedGroupIds.push(room.id);
              }
              const visible = ports.projection.shownMessages(rows, emptyMembers, undefined);
              for (const msg of visible) {
                if (authorId && msg.authorId !== authorId) continue;
                if (mentionedActorId && !msg.mentions?.includes(mentionedActorId)) continue;
                if (input.threadRootId && msg.threadRootId !== input.threadRootId && msg.id !== input.threadRootId)
                  continue;
                if (input.scope === 'main' && msg.threadRootId !== null) continue;
                if (input.scope === 'threads' && msg.threadRootId === null) continue;
                const msgHasMedia = !msg.deleted && msg.content.some(block => block.type === 'media');
                if (input.hasMedia === true && !msgHasMedia) continue;
                if (input.hasMedia === false && msgHasMedia) continue;
                const createdMs = Date.parse(msg.createdAt);
                if (fromMs !== undefined && !(createdMs >= fromMs)) continue;
                if (toMs !== undefined && !(createdMs <= toMs)) continue;
                collected.push({ group_id: room.id, group_name: room.name, raw: msg });
              }
            } catch (error) {
              failedRooms.push({ group_id: room.id, group_name: room.name, error });
            }
          }),
        );

        if (targetRooms.length > 0 && failedRooms.length === targetRooms.length) {
          throw failedRooms[0]!.error;
        }

        if (singleRoomId) {
          collected.sort((a, b) => {
            const diff = BigInt(b.raw.seq) - BigInt(a.raw.seq);
            return diff < 0n ? -1 : diff > 0n ? 1 : 0;
          });
        } else {
          collected.sort((a, b) => Date.parse(b.raw.createdAt) - Date.parse(a.raw.createdAt));
        }
        const sliced = collected.slice(0, limit);
        const resultsTruncated = !singleRoomId && (collected.length > limit || truncatedGroupIds.length > 0);
        const incomplete = omittedRooms.length > 0 || failedRooms.length > 0 || resultsTruncated;
        return {
          hits: sliced.map(entry => ({
            group_id: entry.group_id,
            group_name: entry.group_name,
            message: projectMessage(entry.group_id, entry.raw, emptyMembers, null),
            context_before: [],
            context_after: [],
          })),
          next_cursor: singleRoomId && singleRoomRawCount === limit ? singleRoomTailSeq : null,
          server_search: false,
          ...(incomplete
            ? {
                incomplete: true,
                searched_group_count: targetRooms.length - failedRooms.length,
                total_group_count: allRooms.length,
                ...(resultsTruncated
                  ? {
                      truncated: true,
                      total_collected_hits: collected.length,
                      ...(truncatedGroupIds.length > 0 ? { truncated_group_ids: truncatedGroupIds } : {}),
                      hint: '旧版服务端跨群搜索不支持跨群翻页；如需完整匹配请指定 group_id 逐群调用 search_group_messages。',
                    }
                  : {}),
                ...(omittedRooms.length > 0
                  ? {
                      omitted_group_count: omittedRooms.length,
                      omitted_group_ids: omittedRooms.slice(0, 20).map(r => r.id),
                    }
                  : {}),
                ...(failedRooms.length > 0
                  ? {
                      failed_groups: failedRooms.map(entry => {
                        const mapped = mapToolError(entry.error);
                        return {
                          group_id: entry.group_id,
                          group_name: entry.group_name,
                          error_code: mapped.ok ? 'CHAT_ERROR' : mapped.errorCode,
                          message: mapped.ok ? '群消息搜索失败。' : mapped.message,
                          ...(!mapped.ok && mapped.data?.retry_after_ms !== undefined
                            ? { retry_after_ms: mapped.data.retry_after_ms }
                            : {}),
                        };
                      }),
                    }
                  : {}),
              }
            : {}),
        };
      }),

    readMessages: input =>
      runSafe(async () => {
        await ports.ensureReady();
        const roomId = await resolveRoomId(input.groupId, input.defaultGroupId);
        const s = await ports.recentSnapshot(roomId);
        if (!isGroupRoom(s.room)) throw new Error('NOT_A_GROUP');
        const assistantDevice = s.room.assistant_device_id ?? null;
        const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
        const sortAsc = (list: Message[]) =>
          [...list].sort((a, b) => {
            const diff = BigInt(a.seq) - BigInt(b.seq);
            return diff < 0n ? -1 : diff > 0n ? 1 : 0;
          });

        if (input.messageIds?.length) {
          const uniqueIds = [...new Set(input.messageIds.map(id => chatId.parse(id)))].slice(0, MAX_BATCH_READ_IDS);
          let raw: Message[];
          if (ports.supportsMessageSearch()) {
            const params = new URLSearchParams({ ids: uniqueIds.join(','), limit: String(uniqueIds.length) });
            raw = await ports.api<Message[]>(`/conversations/${roomId}/messages?${params}`);
          } else {
            const results: Array<Message | null> = [];
            for (let idx = 0; idx < uniqueIds.length; idx += MAX_FALLBACK_IDS_CONCURRENCY) {
              const batch = uniqueIds.slice(idx, idx + MAX_FALLBACK_IDS_CONCURRENCY);
              results.push(...(await Promise.all(batch.map(id => readSingleMessage(roomId, id)))));
            }
            raw = results.filter((m): m is Message => m !== null);
          }
          const visible = sortAsc(ports.projection.shownMessages(raw, s.members, assistantDevice));
          return {
            group_id: roomId,
            group_name: s.room.name,
            mode: 'ids',
            messages: visible.map(m => projectMessage(roomId, m, s.members, assistantDevice)),
          };
        }

        let normalizedRootId: string | undefined;
        let rootMessage: Message | null = null;
        if (input.threadRootId) {
          const candidate = await readSingleMessage(roomId, input.threadRootId);
          if (!candidate) {
            throw new AgentGroupToolError('MESSAGE_NOT_FOUND', `未找到话题消息 ${input.threadRootId}。`);
          }
          if (candidate.threadRootId) {
            normalizedRootId = candidate.threadRootId;
            rootMessage = await readSingleMessage(roomId, normalizedRootId);
          } else {
            normalizedRootId = candidate.id;
            rootMessage = candidate;
          }
        }

        if (input.aroundMessageId || input.aroundSeq) {
          let anchorSeq = input.aroundSeq ? seqParam.parse(input.aroundSeq) : undefined;
          let anchorRootId = normalizedRootId;
          if (input.aroundMessageId) {
            const anchor = await readSingleMessage(roomId, input.aroundMessageId);
            if (!anchor) {
              throw new AgentGroupToolError('MESSAGE_NOT_FOUND', `未找到锚点消息 ${input.aroundMessageId}。`);
            }
            anchorSeq = anchor.seq;
            if (!anchorRootId && anchor.threadRootId) {
              anchorRootId = anchor.threadRootId;
              rootMessage = await readSingleMessage(roomId, anchorRootId);
            }
          }
          let raw: Message[];
          if (ports.supportsMessageSearch()) {
            const params = new URLSearchParams({
              around: anchorSeq!,
              limit: String(limit),
              ...(anchorRootId ? { threadRootId: anchorRootId } : {}),
              ...(input.includeThreads && !anchorRootId ? { all: 'true' } : {}),
            });
            raw = await ports.api<Message[]>(`/conversations/${roomId}/messages?${params}`);
          } else {
            const half = Math.max(1, Math.floor(limit / 2));
            const nextSeq = String(BigInt(anchorSeq!) + 1n);
            const common = {
              ...(anchorRootId ? { threadRootId: anchorRootId } : {}),
              ...(input.includeThreads && !anchorRootId ? { all: 'true' } : {}),
            };
            const [older, newer] = await Promise.all([
              readChatMessages(ports.api, roomId, new URLSearchParams({ ...common, before: nextSeq, limit: String(half + 1) })),
              readChatMessages(ports.api, roomId, new URLSearchParams({ ...common, after: anchorSeq!, limit: String(limit - half) })),
            ]);
            const merged = new Map<string, Message>();
            for (const m of [...older, ...newer]) merged.set(m.id, m);
            raw = [...merged.values()];
          }
          const visible = sortAsc(ports.projection.shownMessages(raw, s.members, assistantDevice));
          const visibleRoot = rootMessage
            ? ports.projection.shownMessages([rootMessage], s.members, assistantDevice)[0] ?? null
            : null;
          return {
            group_id: roomId,
            group_name: s.room.name,
            mode: 'around',
            anchor_seq: anchorSeq,
            ...(anchorRootId ? { thread_root_id: anchorRootId } : {}),
            ...(visibleRoot ? { thread_root: projectMessage(roomId, visibleRoot, s.members, assistantDevice) } : {}),
            messages: visible.map(m => projectMessage(roomId, m, s.members, assistantDevice)),
          };
        }

        const beforeSeq = input.beforeSeq ? seqParam.parse(input.beforeSeq) : undefined;
        const afterSeq = input.afterSeq ? seqParam.parse(input.afterSeq) : undefined;
        const params = new URLSearchParams({
          limit: String(limit),
          ...(normalizedRootId ? { threadRootId: normalizedRootId } : {}),
          ...(beforeSeq ? { before: beforeSeq } : {}),
          ...(afterSeq ? { after: afterSeq } : {}),
          ...(input.includeThreads && !normalizedRootId ? { all: 'true' } : {}),
        });
        const page = await readChatMessages(ports.api, roomId, params);
        const rawOrdered = sortAsc(page);
        const ordered = sortAsc(ports.projection.shownMessages(page, s.members, assistantDevice));
        const visibleRoot = rootMessage
          ? ports.projection.shownMessages([rootMessage], s.members, assistantDevice)[0] ?? null
          : null;
        return {
          group_id: roomId,
          group_name: s.room.name,
          mode: normalizedRootId ? 'thread' : 'timeline',
          ...(normalizedRootId ? { thread_root_id: normalizedRootId } : {}),
          ...(visibleRoot ? { thread_root: projectMessage(roomId, visibleRoot, s.members, assistantDevice) } : {}),
          messages: ordered.map(m => projectMessage(roomId, m, s.members, assistantDevice)),
          has_more: page.length === limit,
          oldest_seq: rawOrdered[0]?.seq ?? null,
          newest_seq: rawOrdered.at(-1)?.seq ?? null,
        };
      }),

    listThreads: input =>
      runSafe(async () => {
        await ports.ensureReady();
        const roomId = await resolveRoomId(input.groupId, input.defaultGroupId);
        const s = await ports.recentSnapshot(roomId);
        if (!isGroupRoom(s.room)) throw new Error('NOT_A_GROUP');
        const assistantDevice = s.room.assistant_device_id ?? null;
        const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
        const beforeSeq = input.beforeSeq ? seqParam.parse(input.beforeSeq) : undefined;

        if (ports.supportsMessageSearch()) {
          const params = new URLSearchParams({
            limit: String(limit),
            ...(beforeSeq ? { before: beforeSeq } : {}),
          });
          const res = await ports.api<ServerThreadListResponse>(`/conversations/${roomId}/threads?${params}`);
          const threadRows = Array.isArray(res.threads) ? res.threads : [];
          return {
            group_id: roomId,
            group_name: s.room.name,
            threads: threadRows.flatMap(item => {
              const visibleRoot = ports.projection.shownMessages([item.root], s.members, assistantDevice)[0];
              if (!visibleRoot) return [];
              const visibleLatest =
                ports.projection.shownMessages([item.latestReply], s.members, assistantDevice)[0] ?? null;
              return [
                {
                  thread_root_id: visibleRoot.id,
                  reply_count: item.replyCount,
                  last_reply_seq: item.lastReplySeq,
                  last_reply_at: item.lastReplyAt,
                  root_message: projectMessage(roomId, visibleRoot, s.members, assistantDevice),
                  latest_reply: visibleLatest
                    ? projectMessage(roomId, visibleLatest, s.members, assistantDevice)
                    : null,
                },
              ];
            }),
            next_before_seq: res.nextBefore ?? null,
          };
        }

        const params = new URLSearchParams({
          limit: '100',
          ...(beforeSeq ? { before: beforeSeq } : {}),
        });
        const page = await readChatMessages(ports.api, roomId, params);
        const allRoots = ports.projection
          .shownMessages(page, s.members, assistantDevice)
          .filter(m => !m.threadRootId && !m.deleted && (m.replyCount ?? 0) > 0)
          .sort((a, b) => {
            const diff = BigInt(b.seq) - BigInt(a.seq);
            return diff < 0n ? -1 : diff > 0n ? 1 : 0;
          });
        const hasUnreturnedRoots = allRoots.length > limit;
        const roots = hasUnreturnedRoots ? allRoots.slice(0, limit) : allRoots;
        const nextBeforeSeq = hasUnreturnedRoots
          ? roots.at(-1)?.seq ?? null
          : page.length === 100
            ? page.at(-1)?.seq ?? null
            : null;
        return {
          group_id: roomId,
          group_name: s.room.name,
          threads: roots.map(root => ({
            thread_root_id: root.id,
            reply_count: root.replyCount ?? 0,
            last_reply_seq: root.seq,
            last_reply_at: root.createdAt,
            root_message: projectMessage(roomId, root, s.members, assistantDevice),
            latest_reply: null,
          })),
          next_before_seq: nextBeforeSeq,
        };
      }),

    resolveAttachmentDestination: async input => {
      try {
        await ports.ensureReady();
        const roomId = await resolveRoomId(input.groupId, input.defaultGroupId);
        const s = await ports.recentSnapshot(roomId);
        if (!isGroupRoom(s.room) || s.room.archived || s.room.dissolved_at) return null;
        const bot = resolveBotActorInSnapshot(s, input.asBotId);
        if ('reason' in bot) return null;
        let threadRootId: string | undefined;
        let threadTitle: string | undefined;
        if (input.targetMessageId) {
          const targetId = chatId.parse(input.targetMessageId);
          const target = await readSingleMessage(roomId, targetId);
          if (!target || target.deleted || target.origin === 'system') return null;
          const rootId = target.threadRootId ?? target.id;
          const root = target.threadRootId !== null ? await readSingleMessage(roomId, rootId) : target;
          if (!root || root.deleted) return null;
          threadRootId = rootId;
          threadTitle = resolveThreadTitle(root);
        }
        return {
          sessionId: input.sessionId,
          teammateId: input.asBotId,
          groupId: roomId,
          groupName: s.room.name,
          ...(typeof s.room.external === 'boolean' ? { isExternal: s.room.external } : {}),
          ...(threadRootId ? { threadRootId, threadTitle } : {}),
        };
      } catch {
        return null;
      }
    },

    prepareAttachment: input =>
      runSafe(async () => {
        await ports.ensureReady();
        const roomId = await resolveRoomId(input.groupId, input.defaultGroupId);
        const s = await ports.recentSnapshot(roomId);
        if (!isGroupRoom(s.room)) throw new Error('NOT_A_GROUP');
        if (s.room.archived || s.room.dissolved_at) {
          throw new AgentGroupToolError('GROUP_INACTIVE', '目标群已归档或已解散，无法签发群附件凭证。');
        }
        if (s.room.external !== false) {
          throw new AgentGroupToolError('EXTERNAL_GROUP', attachmentErrorMessage('EXTERNAL_GROUP'));
        }
        const bot = resolveBotActorInSnapshot(s, input.asBotId);
        if ('reason' in bot) {
          throw new AgentGroupToolError(
            bot.reason,
            bot.reason === 'NOT_GROUP_MEMBER'
              ? '当前伙伴尚未加入目标群聊，无法签发群附件凭证。'
              : '当前电脑无法代表该伙伴在群内发言（伙伴未启用或宿主在另一台电脑）。',
          );
        }
        let threadRootId: string | undefined;
        let threadTitle: string | undefined;
        if (input.targetMessageId) {
          const targetId = chatId.parse(input.targetMessageId);
          const target = await readSingleMessage(roomId, targetId);
          if (!target || target.deleted || target.origin === 'system') {
            throw new AgentGroupToolError(
              'TARGET_MESSAGE_UNAVAILABLE',
              `目标消息 ${targetId} 不存在、已删除或是系统通知，无法为其签发话题附件凭证。`,
            );
          }
          const rootId = target.threadRootId ?? target.id;
          const root = target.threadRootId !== null ? await readSingleMessage(roomId, rootId) : target;
          if (!root || root.deleted) {
            throw new AgentGroupToolError('THREAD_ROOT_UNAVAILABLE', `该话题的根消息 ${rootId} 已删除或不可见。`);
          }
          threadRootId = rootId;
          threadTitle = resolveThreadTitle(root);
        }
        await assertBeforeWrite(input.beforeWrite);
        const issued = await issueAttachmentRef({
          sessionId: input.callerSessionId,
          teammateId: input.asBotId,
          groupId: roomId,
          ...(threadRootId ? { threadRootId } : {}),
          source: input.source,
          lookup: input.lookup,
        });
        if (!issued.ok) {
          throw new AgentGroupToolError(issued.errorCode, attachmentErrorMessage(issued.errorCode));
        }
        return {
          attachment_ref: issued.ref,
          group_id: roomId,
          group_name: s.room.name,
          ...(threadRootId ? { thread_root_id: threadRootId, thread_title: threadTitle } : {}),
          name: issued.name,
          size: issued.size,
          sha256: issued.sha256,
          expires_at: issued.expiresAt,
        };
      }),

    sendMessage: input =>
      runSafe(async () => {
        await ports.ensureReady();
        const roomId = await resolveRoomId(input.groupId, input.defaultGroupId);
        const s = await ports.recentSnapshot(roomId);
        if (!isGroupRoom(s.room)) throw new Error('NOT_A_GROUP');
        let postActorId: string | undefined;
        if (input.asBotId) {
          if (input.mentionAll === true) {
            throw new AgentGroupToolError(
              'ALL_HUMANS_MENTION_FORBIDDEN',
              '以伙伴身份发送群消息时不支持 @所有人。',
            );
          }
          const bot = resolveBotActorInSnapshot(s, input.asBotId);
          if ('reason' in bot) {
            throw new AgentGroupToolError(
              bot.reason,
              bot.reason === 'NOT_GROUP_MEMBER'
                ? '当前伙伴尚未加入目标群聊，无法以伙伴身份发送消息。'
                : '当前电脑无法代表该伙伴在群内发言（伙伴未启用或宿主在另一台电脑）。',
            );
          }
          postActorId = bot.actorId;
        }
        const refs = input.attachmentRefs?.length ? input.attachmentRefs : undefined;
        if (input.attachmentRefs && input.attachments) {
          throw new AgentGroupToolError('INVALID_PARAMS', 'attachments 与 attachment_refs 不能同时使用。');
        }
        if (refs && input.pluginId) {
          throw new AgentGroupToolError('INVALID_PARAMS', '请分开发送插件卡片和 PDF 附件。');
        }
        const text = z.string().trim().min(input.pluginId || refs || input.attachments?.length ? 0 : 1).max(8000).parse(input.text);
        let resolvedFiles: Array<{ name: string; size: number; sha256: string; bytes: Buffer }> | undefined;
        if (refs) {
          if (!input.asBotId || !postActorId || !input.callerSessionId) {
            throw new AgentGroupToolError('TEAMMATE_IDENTITY_REQUIRED', '发送 PDF 附件仅支持以当前伙伴身份发送，请传 as_teammate=true。');
          }
          if (s.room.external !== false) {
            throw new AgentGroupToolError('EXTERNAL_GROUP', attachmentErrorMessage('EXTERNAL_GROUP'));
          }
          const resolved = await resolveAttachmentRefs({
            sessionId: input.callerSessionId,
            teammateId: input.asBotId,
            groupId: roomId,
            refs,
          });
          if (!resolved.ok) {
            throw new AgentGroupToolError(resolved.errorCode, attachmentErrorMessage(resolved.errorCode));
          }
          resolvedFiles = resolved.files;
        }
        const quotedId = input.quoteMessageId ? chatId.parse(input.quoteMessageId) : null;
        const operationId = input.idempotencyKey ?? randomUUID();
        const authorActorId = postActorId ?? ports.selfId();
        const cacheKey = input.idempotencyKey ? `${authorActorId}:${roomId}:${operationId}` : null;
        const signature = cacheKey
          ? JSON.stringify({
              kind: 'main',
              text,
              pluginId: input.pluginId ?? null,
              quoteMessageId: quotedId,
              mentionActorIds: input.mentionActorIds ?? [],
              mentionAll: input.mentionAll === true,
              asBotId: input.asBotId ?? null,
              attachments: input.attachments ?? [],
              referencedFiles: resolvedFiles ? resolvedFiles.map(file => ({ name: file.name, size: file.size, sha256: file.sha256 })) : null,
            })
          : null;
        const hasAttachments = Boolean(refs || input.attachments?.length);
        const saved = cacheKey ? idempotentSendCache.get(cacheKey) : undefined;
        const cached = saved?.signature === signature ? saved : undefined;
        const guard = interactiveWriteGuard(s, input, postActorId);
        if (saved && !cached && (saved.hasAttachments || hasAttachments || saved.pluginScope || input.pluginId)) {
          throw new AgentGroupToolError('INVALID_PARAMS', '同一幂等键只能重试原消息。');
        }
        const resolvedPlugin = input.pluginId ? await resolvePluginCard(input, guard) : null;
        if (cached && resolvedPlugin && cached.pluginScope !== resolvedPlugin.scope) {
          throw new AgentGroupToolError('INVALID_PARAMS', '同一幂等键只能重试原消息。');
        }
        if (cached && cached.receipt && !input.pluginId) {
          await guard.prepare?.();
          guard.check?.();
          return cached.receipt;
        }
        const pendingSend = cached?.inFlight;
        if (pendingSend && !input.pluginId) {
          await guard.prepare?.();
          guard.check?.();
          const settled = await pendingSend;
          guard.check?.();
          return settled;
        }
        const executeSend = async (): Promise<Record<string, unknown>> => {
          let postBody: GroupPostBody;
          let quotedMessageId: string | null;
          if (cached?.body) {
            postBody = cached.body;
            quotedMessageId = cached.quotedMessageId;
          } else {
            const quote = quotedId && !cached?.pluginScope
              ? await ports.quoteSnapshot(roomId, quotedId, Promise.resolve(s.members), false)
              : null;
            const mentionPayload = resolveHumanWriteMentions(s, input.mentionActorIds, input.mentionAll);
            const recipients = postActorId
              ? mentionPayload.recipients.filter(id => id !== postActorId)
              : mentionPayload.recipients;
            const caps = ports.caps();
            quotedMessageId = cached?.pluginScope ? cached.quotedMessageId : quote?.messageId ?? null;
            const mediaBlocks = resolvedFiles
              ? await resolveAndUploadAttachments({
                  roomId,
                  operationId,
                  postActorId: postActorId!,
                  files: resolvedFiles,
                  guard,
                  cacheKey,
                  signature,
                  quotedMessageId,
                  reused: cached?.uploadedBlocks,
                })
              : await uploadExplicitAttachments(roomId, operationId, authorActorId, input.callerSessionId, input.attachments, guard);
            const build = (finalText: string, pluginCard?: BotGroupPluginCard) => ({
              operationId,
              content: [
                ...(quote ? [buildBotGroupQuoteCard(quote)] : []),
                ...(finalText ? [{ type: 'text', text: finalText }] : []),
                ...(pluginCard ? [pluginCard] : []),
                ...mediaBlocks,
              ],
              mentions: recipients,
              ...(mentionPayload.namedMentions ? { namedMentions: mentionPayload.namedMentions } : {}),
              ...(mentionPayload.mentionAudience ? { mentionAudience: mentionPayload.mentionAudience } : {}),
              ...(caps.independentReplies ? { independentReplies: true } : {}),
            });
            postBody = build(text, resolvedPlugin?.card);
          }
          let insertedCacheEntry = false;
          let posted: { id: string; seq?: string };
          try {
            posted = await ports.postMessage<{ id: string; seq?: string }>(roomId, postBody, postActorId, {
              prepare: guard.prepare,
              check() {
                guard.check?.();
                if (!insertedCacheEntry && cacheKey && signature && !cached?.body) {
                  const current = idempotentSendCache.get(cacheKey);
                  rememberIdempotentSend(cacheKey, {
                    ...(current ?? { signature, quotedMessageId }),
                    ...(resolvedPlugin ? { pluginScope: resolvedPlugin.scope } : {}),
                    hasAttachments,
                    signature,
                    quotedMessageId,
                    body: postBody,
                  });
                  insertedCacheEntry = true;
                }
              },
            });
          } catch (error) {
            if (
              insertedCacheEntry &&
              !cached &&
              cacheKey &&
              (error instanceof WriteGuardError || error instanceof AgentGroupToolError ||
                (error instanceof ChatResponseError && error.status >= 400 && error.status < 500 &&
                  error.status !== 429 && error.status !== 409))
            ) {
              idempotentSendCache.delete(cacheKey);
            }
            throw error;
          }
          ports.changed(roomId);
          const uploadedAttachments = attachmentReceipts(postBody.content);
          const receipt: Record<string, unknown> = {
            group_id: roomId,
            group_name: s.room.name,
            message_id: posted.id,
            ...(posted.seq ? { seq: posted.seq } : {}),
            author_actor_id: authorActorId,
            quoted_message_id: quotedMessageId,
            ...(uploadedAttachments.length ? { attachments: uploadedAttachments } : {}),
            ...(postActorId && input.mentionActorIds?.length ? teammateMentionReceipt(s, postBody.mentions) : {}),
          };
          if (cacheKey && signature && !input.attachments?.length && !input.pluginId) {
            const current = idempotentSendCache.get(cacheKey);
            rememberIdempotentSend(cacheKey, {
              ...(current ?? { signature, quotedMessageId }),
              signature,
              quotedMessageId,
              body: postBody,
              hasAttachments,
              receipt,
              inFlight: undefined,
            });
          }
          return receipt;
        };
        if (cacheKey && signature && !input.pluginId) {
          const pending = executeSend();
          rememberIdempotentSend(cacheKey, {
            ...(cached ?? { signature, quotedMessageId: quotedId }),
            signature,
            quotedMessageId: cached?.quotedMessageId ?? quotedId,
            hasAttachments,
            inFlight: pending,
          });
          try {
            return await pending;
          } finally {
            const latest = idempotentSendCache.get(cacheKey);
            if (latest?.inFlight === pending) {
              if (!latest.receipt && !latest.body && !latest.uploadedBlocks?.size) {
                idempotentSendCache.delete(cacheKey);
              } else {
                latest.inFlight = undefined;
              }
            }
          }
        }
        return executeSend();
      }),

    replyThread: input =>
      runSafe(async () => {
        await ports.ensureReady();
        const roomId = await resolveRoomId(input.groupId, input.defaultGroupId);
        const s = await ports.recentSnapshot(roomId);
        if (!isGroupRoom(s.room)) throw new Error('NOT_A_GROUP');
        let postActorId: string | undefined;
        if (input.asBotId) {
          const bot = resolveBotActorInSnapshot(s, input.asBotId);
          if ('reason' in bot) {
            throw new AgentGroupToolError(
              bot.reason,
              bot.reason === 'NOT_GROUP_MEMBER'
                ? '当前伙伴尚未加入目标群聊，无法以伙伴身份回复话题。'
                : '当前电脑无法代表该伙伴在群内发言（伙伴未启用或宿主在另一台电脑）。',
            );
          }
          postActorId = bot.actorId;
        }
        const refs = input.attachmentRefs?.length ? input.attachmentRefs : undefined;
        if (input.attachmentRefs && input.attachments) {
          throw new AgentGroupToolError('INVALID_PARAMS', 'attachments 与 attachment_refs 不能同时使用。');
        }
        if (refs && input.pluginId) {
          throw new AgentGroupToolError('INVALID_PARAMS', '请分开发送插件卡片和 PDF 附件。');
        }
        if (refs && input.alsoShareToMain === true) {
          throw new AgentGroupToolError('INVALID_PARAMS', '带 PDF 附件的话题回复不支持同步转发到主群（also_share_to_main=true）。');
        }
        const authorActorId = postActorId ?? ports.selfId();
        const text = z.string().trim().min(input.pluginId || refs || input.attachments?.length ? 0 : 1).max(8000).parse(input.text);
        const targetId = chatId.parse(input.targetMessageId);
        const target = await readSingleMessage(roomId, targetId);
        if (!target || target.deleted || target.origin === 'system') {
          throw new AgentGroupToolError(
            'TARGET_MESSAGE_UNAVAILABLE',
            `目标消息 ${targetId} 不存在、已删除或是系统通知，无法在其上发起或回复话题。`,
          );
        }
        const rootId = target.threadRootId ?? target.id;
        const createdNewThread = target.threadRootId === null && (target.replyCount ?? 0) === 0
          && ports.projection.shownMessages(
            s.messages.filter(message => message.threadRootId === rootId && !message.deleted && message.origin !== 'system'),
            s.members, s.room.assistant_device_id ?? null,
          ).length === 0;
        if (target.threadRootId !== null) {
          const root = await readSingleMessage(roomId, rootId);
          if (!root || root.deleted) {
            throw new AgentGroupToolError('THREAD_ROOT_UNAVAILABLE', `该话题的根消息 ${rootId} 已删除或不可见。`);
          }
        }
        let resolvedFiles: Array<{ name: string; size: number; sha256: string; bytes: Buffer }> | undefined;
        if (refs) {
          if (!input.asBotId || !postActorId || !input.callerSessionId) {
            throw new AgentGroupToolError('TEAMMATE_IDENTITY_REQUIRED', '发送 PDF 附件仅支持以当前伙伴身份回复话题，请传 as_teammate=true。');
          }
          if (s.room.external !== false) {
            throw new AgentGroupToolError('EXTERNAL_GROUP', attachmentErrorMessage('EXTERNAL_GROUP'));
          }
          const resolved = await resolveAttachmentRefs({
            sessionId: input.callerSessionId,
            teammateId: input.asBotId,
            groupId: roomId,
            threadRootId: rootId,
            refs,
          });
          if (!resolved.ok) {
            throw new AgentGroupToolError(resolved.errorCode, attachmentErrorMessage(resolved.errorCode));
          }
          resolvedFiles = resolved.files;
        }
        const operationId = input.idempotencyKey ?? randomUUID();
        const mentionPayload = resolveHumanWriteMentions(s, input.mentionActorIds, false);
        const recipients = postActorId
          ? mentionPayload.recipients.filter(id => id !== postActorId)
          : mentionPayload.recipients;
        const caps = ports.caps();
        const guard = interactiveWriteGuard(s, input, postActorId);
        const cacheKey = input.idempotencyKey ? `${authorActorId}:${roomId}:${operationId}` : null;
        const signature = cacheKey
          ? JSON.stringify({
              kind: 'thread',
              text,
              rootId,
              pluginId: input.pluginId ?? null,
              mentionActorIds: input.mentionActorIds ?? [],
              alsoShareToMain: input.attachments?.length ? undefined : input.alsoShareToMain === true,
              asBotId: input.asBotId ?? null,
              attachments: input.attachments ?? [],
              referencedFiles: resolvedFiles ? resolvedFiles.map(file => ({ name: file.name, size: file.size, sha256: file.sha256 })) : null,
            })
          : null;
        const hasAttachments = Boolean(refs || input.attachments?.length);
        const saved = cacheKey ? idempotentSendCache.get(cacheKey) : undefined;
        let cached = saved?.signature === signature ? saved : undefined;
        if (saved && !cached && (saved.hasAttachments || hasAttachments || saved.pluginScope || input.pluginId)) {
          throw new AgentGroupToolError('INVALID_PARAMS', '同一幂等键只能重试原消息。');
        }
        const resolvedPlugin = input.pluginId ? await resolvePluginCard(input, guard) : null;
        if (cached && resolvedPlugin && cached.pluginScope !== resolvedPlugin.scope) {
          throw new AgentGroupToolError('INVALID_PARAMS', '同一幂等键只能重试原消息。');
        }
        if (cached && cached.receipt && !input.pluginId) {
          await guard.prepare?.();
          guard.check?.();
          return cached.receipt;
        }
        const pendingSend = cached?.inFlight;
        if (pendingSend && !input.pluginId) {
          await guard.prepare?.();
          guard.check?.();
          const settled = await pendingSend;
          guard.check?.();
          if (!input.attachments?.length || Boolean(input.alsoShareToMain) === ('shared_to_main' in settled)) {
            return settled;
          }
          const completed = cacheKey ? idempotentSendCache.get(cacheKey) : undefined;
          if (completed?.signature !== signature || !completed?.body) {
            throw new AgentGroupToolError('INVALID_PARAMS', '同一幂等键只能重试原消息。');
          }
          cached = completed;
        }
        const executeReply = async (): Promise<Record<string, unknown>> => {
          let body: GroupPostBody;
          if (cached?.body) {
            body = cached.body;
          } else {
            const mediaBlocks = resolvedFiles
              ? await resolveAndUploadAttachments({
                  roomId,
                  operationId,
                  postActorId: postActorId!,
                  files: resolvedFiles,
                  guard,
                  cacheKey,
                  signature,
                  quotedMessageId: null,
                  reused: cached?.uploadedBlocks,
                })
              : await uploadExplicitAttachments(roomId, operationId, authorActorId, input.callerSessionId, input.attachments, guard);
            const build = (finalText: string, pluginCard?: BotGroupPluginCard) => ({
              operationId,
              threadRootId: rootId,
              content: [
                ...(finalText ? [{ type: 'text', text: finalText }] : []),
                ...(pluginCard ? [pluginCard] : []),
                ...mediaBlocks,
              ],
              mentions: recipients,
              ...(caps.independentReplies ? { independentReplies: true } : {}),
            });
            body = build(text, resolvedPlugin?.card);
          }
          let insertedCacheEntry = false;
          let posted: { id: string; seq?: string };
          try {
            posted = await ports.postMessage<{ id: string; seq?: string }>(roomId, body, postActorId, {
              prepare: guard.prepare,
              check() {
                guard.check?.();
                if (!insertedCacheEntry && cacheKey && signature && !cached?.body) {
                  const current = idempotentSendCache.get(cacheKey);
                  rememberIdempotentSend(cacheKey, {
                    ...(current ?? { signature, quotedMessageId: null }),
                    ...(resolvedPlugin ? { pluginScope: resolvedPlugin.scope } : {}),
                    hasAttachments,
                    signature,
                    quotedMessageId: null,
                    body,
                  });
                  insertedCacheEntry = true;
                }
              },
            });
          } catch (error) {
            if (
              insertedCacheEntry &&
              !cached &&
              cacheKey &&
              (error instanceof WriteGuardError || error instanceof AgentGroupToolError ||
                (error instanceof ChatResponseError && error.status >= 400 && error.status < 500 &&
                  error.status !== 429 && error.status !== 409))
            ) {
              idempotentSendCache.delete(cacheKey);
            }
            throw error;
          }
          ports.changed(roomId);

          let sharedToMain = false;
          let sharedMessageId: string | null = null;
          let shareError: Record<string, unknown> | undefined;
          if (input.alsoShareToMain) {
            const shareOperationId = botGroupThreadShareOperationId(posted.id);
            if (s.room.chat_mode === 'topic') {
              shareError = {
                code: 'THREAD_SHARE_FORBIDDEN',
                message: '话题模式群聊不支持将话题回复贴回主群。',
                retryable: false,
                share_operation_id: shareOperationId,
              };
            } else {
              try {
                const replySource = await readSingleMessage(roomId, posted.id);
                if (!replySource || !isShareableThreadReply(replySource)) {
                  shareError = {
                    code: 'SHARE_UNAVAILABLE',
                    message: '话题回复已发送，但读取回复快照失败或暂不支持转发到主群。',
                    retryable: !replySource,
                    share_operation_id: shareOperationId,
                  };
                } else {
                  const authorMember = s.members.find(m => m.id === replySource.authorId);
                  const card = buildBotGroupThreadShareCard({
                    messageId: replySource.id,
                    threadRootId: rootId,
                    authorName: authorMember ? ports.projection.memberName(authorMember, s.members) : replySource.author.name,
                    text:
                      threadPreviewText(replySource) ||
                      threadPreviewAttachments(replySource, attachmentLabel)
                        .map(file => file.name)
                        .join(', '),
                  });
                  const shared = await ports.postMessage<{ id: string }>(roomId, {
                    operationId: shareOperationId,
                    content: [card],
                    mentions: [authorActorId],
                  }, postActorId, guard);
                  sharedToMain = true;
                  sharedMessageId = shared.id;
                  ports.changed(roomId);
                }
              } catch (error) {
                if (error instanceof ChatResponseError && error.message === 'OPERATION_CONFLICT') {
                  sharedToMain = true;
                } else {
                  shareError = mapShareFailure(error, shareOperationId);
                }
              }
            }
          }

          const uploadedAttachments = attachmentReceipts(body.content);
          const receipt: Record<string, unknown> = {
            group_id: roomId,
            group_name: s.room.name,
            thread_root_id: rootId,
            message_id: posted.id,
            ...(posted.seq ? { seq: posted.seq } : {}),
            created_new_thread: createdNewThread,
            author_actor_id: authorActorId,
            ...(uploadedAttachments.length ? { attachments: uploadedAttachments } : {}),
            ...(postActorId && input.mentionActorIds?.length ? teammateMentionReceipt(s, recipients) : {}),
            ...(input.alsoShareToMain
              ? {
                  shared_to_main: sharedToMain,
                  shared_main_message_id: sharedMessageId,
                  ...(shareError ? { share_error: shareError } : {}),
                }
              : {}),
          };
          if (cacheKey && signature && !input.attachments?.length && !input.pluginId && !shareError) {
            const current = idempotentSendCache.get(cacheKey);
            rememberIdempotentSend(cacheKey, {
              ...(current ?? { signature, quotedMessageId: null }),
              signature,
              quotedMessageId: null,
              body,
              hasAttachments,
              receipt,
              inFlight: undefined,
            });
          }
          return receipt;
        };
        if (cacheKey && signature && !input.pluginId) {
          const pending = executeReply();
          rememberIdempotentSend(cacheKey, {
            ...(cached ?? { signature, quotedMessageId: null }),
            signature,
            quotedMessageId: null,
            hasAttachments,
            inFlight: pending,
          });
          try {
            return await pending;
          } finally {
            const latest = idempotentSendCache.get(cacheKey);
            if (latest?.inFlight === pending) {
              if (!latest.receipt && !latest.body && !latest.uploadedBlocks?.size) {
                idempotentSendCache.delete(cacheKey);
              } else {
                latest.inFlight = undefined;
              }
            }
          }
        }
        return executeReply();
      }),

    setReaction: input =>
      runSafe(async () => {
        await ports.ensureReady();
        const roomId = await resolveRoomId(input.groupId, input.defaultGroupId);
        const s = await ports.recentSnapshot(roomId);
        if (!isGroupRoom(s.room)) throw new Error('NOT_A_GROUP');
        let reactActorId: string | undefined;
        if (input.asBotId) {
          const bot = resolveBotActorInSnapshot(s, input.asBotId);
          if ('reason' in bot) {
            throw new AgentGroupToolError(
              bot.reason,
              bot.reason === 'NOT_GROUP_MEMBER'
                ? '当前伙伴尚未加入目标群聊，无法以伙伴身份操作表情。'
                : '当前电脑无法代表该伙伴在群内操作表情（伙伴未启用或宿主在另一台电脑）。',
            );
          }
          reactActorId = bot.actorId;
        }
        const actorId = reactActorId ?? ports.selfId();
        const messageId = chatId.parse(input.messageId);
        const emoji = z.string().trim().min(1).max(128).parse(input.emoji);
        const guard = interactiveWriteGuard(
          s,
          input,
          reactActorId,
          reason => new AgentGroupToolError(reason, '当前电脑已无法代表该伙伴操作表情。'),
        );
        await ports.postReaction(
          roomId,
          messageId,
          {
            operationId: randomUUID(),
            emoji,
            present: input.present,
          },
          reactActorId,
          guard,
        );
        ports.changed(roomId);
        return {
          group_id: roomId,
          message_id: messageId,
          emoji,
          present: input.present,
          actor_id: actorId,
        };
      }),
  };
}
