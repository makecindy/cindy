import { randomUUID } from 'node:crypto';
import { z, ZodError } from 'zod';
import type { GroupChatToolCallbacks, GroupToolOutcome } from '@cindy/mcps';
import { botGroupMentionAudience } from '@cindy/maker-shared/botGroupMentions';
import {
  botGroupThreadShareOperationId,
  buildBotGroupQuoteCard,
  buildBotGroupThreadShareCard,
  readBotGroupQuote,
  readBotGroupThreadShareCard,
  type BotGroupMention,
  type BotGroupQuoteView,
} from '../../shared/botGroupChat.js';
import { ChatResponseError, chatGroupFailure, missingGroupCode } from './chatServerErrors.js';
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
import { isShareableThreadReply, threadPreviewAttachments, threadPreviewText } from './chatServerThreads.js';

const MAX_ROOM_PAGES = 10;
const MAX_FALLBACK_ROOMS = 6;
const MAX_FALLBACK_IDS_CONCURRENCY = 6;

class AgentGroupToolError extends Error {
  constructor(
    readonly errorCode: string,
    message: string,
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export interface ChatServerAgentToolsPorts {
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
    shownMessages(messages: Message[], members: Member[], assistantDeviceId: string | null): Message[];
    isAssistant(member: Member): boolean;
    attachmentName?(block: Message['content'][number]): string;
  };
  localBot?(actorId: string): { id: string; status: string } | undefined;
  assistantSessions?(): Record<string, { sessionId: string }>;
  taskCards?(): Record<string, { roomId: string; taskId: string; deviceId: string | null }>;
}

type StripCaller<T> = Omit<T, 'callerSessionId'> & { defaultGroupId?: string };

export interface GroupChatAgentService {
  defaultGroupForSession(sessionId: string): string | undefined;
  listGroups(input: { query?: string; includeArchived?: boolean }): Promise<GroupToolOutcome>;
  getGroup(input: StripCaller<Parameters<GroupChatToolCallbacks['getGroup']>[0]>): Promise<GroupToolOutcome>;
  searchMessages(input: StripCaller<Parameters<GroupChatToolCallbacks['searchMessages']>[0]>): Promise<GroupToolOutcome>;
  readMessages(input: StripCaller<Parameters<GroupChatToolCallbacks['readMessages']>[0]>): Promise<GroupToolOutcome>;
  listThreads(input: StripCaller<Parameters<GroupChatToolCallbacks['listThreads']>[0]>): Promise<GroupToolOutcome>;
  sendMessage(input: StripCaller<Parameters<GroupChatToolCallbacks['sendMessage']>[0]>): Promise<GroupToolOutcome>;
  replyThread(input: StripCaller<Parameters<GroupChatToolCallbacks['replyThread']>[0]>): Promise<GroupToolOutcome>;
  setReaction(input: StripCaller<Parameters<GroupChatToolCallbacks['setReaction']>[0]>): Promise<GroupToolOutcome>;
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
    return mapToolError(error);
  }
}

export function createChatServerAgentTools(ports: ChatServerAgentToolsPorts): GroupChatAgentService {
  const attachmentLabel = (block: Message['content'][number]) =>
    ports.projection.attachmentName
      ? ports.projection.attachmentName(block)
      : chatAttachmentName(block, () => '文件');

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

  function defaultGroupForSession(sessionId: string): string | undefined {
    if (!sessionId) return undefined;
    try {
      const assistants = ports.assistantSessions?.() ?? {};
      for (const [key, record] of Object.entries(assistants)) {
        if (record.sessionId === sessionId) {
          const roomId = key.split(':thread:')[0] ?? '';
          if (chatId.safeParse(roomId).success) return roomId;
        }
      }
    } catch {
      // Ignore uninitialized owner store reads.
    }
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
      // Ignore uninitialized owner store reads.
    }
    return undefined;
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
    const isAssistant = member ? ports.projection.isAssistant(member) : false;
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
    return {
      actor_id: member.id,
      ...(botProfile ? { bot_id: botProfile.id } : {}),
      kind: ports.projection.isAssistant(member) ? 'assistant' : member.kind,
      name: ports.projection.memberName(member, members),
      raw_name: member.displayName || member.name,
      ...(member.nickname ? { nickname: member.nickname } : {}),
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
    // CRITICAL anti-loop invariant: when the caller did not explicitly @ anyone, address the post
    // to `[self]` so chat-server treats it as a directed human post and never auto-queues @Cindy
    // or companion bots in `response_mode === 'all'` rooms or Bot-authored threads/quotes.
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
    defaultGroupForSession,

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
          const roomIds = [...new Set(serverHits.map(item => item.conversationId))];
          const snapshotsByRoom = new Map<string, Snapshot>();
          await Promise.all(
            roomIds.map(async id => {
              const snap = await ports.recentSnapshot(id).catch(() => null);
              if (snap) snapshotsByRoom.set(id, snap);
            }),
          );

          const hits = serverHits.flatMap(item => {
            const snap = snapshotsByRoom.get(item.conversationId);
            const members = snap?.members ?? [];
            const assistantDevice = snap?.room.assistant_device_id ?? null;
            const visibleHit = ports.projection.shownMessages([item.message], members, assistantDevice);
            if (visibleHit.length === 0) return [];
            const hitMessage = visibleHit[0]!;
            const hitSeq = BigInt(hitMessage.seq);
            const visibleContext = ports.projection
              .shownMessages(item.context ?? [], members, assistantDevice)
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
                group_name: snap?.room.name ?? item.conversationName,
                message: projectMessage(item.conversationId, hitMessage, members, assistantDevice),
                context_before: before.map(m => projectMessage(item.conversationId, m, members, assistantDevice)),
                context_after: after.map(m => projectMessage(item.conversationId, m, members, assistantDevice)),
              },
            ];
          });

          return {
            hits,
            next_cursor: response.nextCursor ?? null,
            server_search: true,
          };
        }

        // Legacy fallback when talking to an older chat-server deployment without `messageSearch: 1`.
        const q = input.query?.trim();
        if (!q) {
          throw new AgentGroupToolError(
            'QUERY_REQUIRED_ON_LEGACY_SERVER',
            '当前连接的旧版服务端暂不支持无关键词的结构化筛选，请传入 query 关键词或使用 read_group_messages。',
          );
        }
        const targetRooms = singleRoomId
          ? [{ id: singleRoomId, name: (await ports.recentSnapshot(singleRoomId)).room.name }]
          : (await listJoinedRooms(input.includeArchived === true))
              .slice(0, MAX_FALLBACK_ROOMS)
              .map(r => ({ id: r.id, name: r.name }));

        const collected: Array<{ group_id: string; group_name: string; raw: Message; snap: Snapshot }> = [];
        await Promise.all(
          targetRooms.map(async room => {
            const [snap, rows] = await Promise.all([
              ports.recentSnapshot(room.id).catch(() => null),
              ports.api<Message[]>(
                `/conversations/${room.id}/search?${new URLSearchParams({
                  q,
                  limit: String(limit),
                  ...(input.cursor && /^\d+$/.test(input.cursor) ? { before: input.cursor } : {}),
                })}`,
              ).catch(() => [] as Message[]),
            ]);
            if (!snap) return;
            const visible = ports.projection.shownMessages(rows, snap.members, snap.room.assistant_device_id ?? null);
            for (const msg of visible) {
              if (authorId && msg.authorId !== authorId) continue;
              if (mentionedActorId && !msg.mentions?.includes(mentionedActorId)) continue;
              if (input.threadRootId && msg.threadRootId !== input.threadRootId && msg.id !== input.threadRootId) continue;
              if (input.scope === 'main' && msg.threadRootId !== null) continue;
              if (input.scope === 'threads' && msg.threadRootId === null) continue;
              collected.push({ group_id: room.id, group_name: snap.room.name, raw: msg, snap });
            }
          }),
        );
        collected.sort((a, b) => Date.parse(b.raw.createdAt) - Date.parse(a.raw.createdAt));
        const sliced = collected.slice(0, limit);
        return {
          hits: sliced.map(entry => ({
            group_id: entry.group_id,
            group_name: entry.group_name,
            message: projectMessage(
              entry.group_id,
              entry.raw,
              entry.snap.members,
              entry.snap.room.assistant_device_id ?? null,
            ),
            context_before: [],
            context_after: [],
          })),
          next_cursor: singleRoomId && sliced.length === limit ? sliced.at(-1)!.raw.seq : null,
          server_search: false,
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

        // Mode 1: Batch read by explicit message IDs.
        if (input.messageIds?.length) {
          const uniqueIds = [...new Set(input.messageIds.map(id => chatId.parse(id)))];
          let raw: Message[];
          if (ports.supportsMessageSearch()) {
            const params = new URLSearchParams({ ids: uniqueIds.join(','), limit: String(Math.min(uniqueIds.length, 50)) });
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

        // Normalize threadRootId if the caller passed a child reply ID instead of the thread root.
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

        // Mode 2: Context window around a target message or sequence.
        if (input.aroundMessageId || input.aroundSeq) {
          let anchorSeq = input.aroundSeq;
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

        // Mode 3 & 4: Thread messages or main timeline pagination.
        const params = new URLSearchParams({
          limit: String(limit),
          ...(normalizedRootId ? { threadRootId: normalizedRootId } : {}),
          ...(input.beforeSeq ? { before: input.beforeSeq } : {}),
          ...(input.afterSeq ? { after: input.afterSeq } : {}),
          ...(input.includeThreads && !normalizedRootId ? { all: 'true' } : {}),
        });
        const page = await readChatMessages(ports.api, roomId, params);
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
          oldest_seq: ordered[0]?.seq ?? null,
          newest_seq: ordered.at(-1)?.seq ?? null,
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

        if (ports.supportsMessageSearch()) {
          const params = new URLSearchParams({
            limit: String(limit),
            ...(input.beforeSeq ? { before: input.beforeSeq } : {}),
          });
          const res = await ports.api<ServerThreadListResponse>(`/conversations/${roomId}/threads?${params}`);
          const threadRows = Array.isArray(res.threads) ? res.threads : [];
          return {
            group_id: roomId,
            group_name: s.room.name,
            threads: threadRows.map(item => ({
              thread_root_id: item.root.id,
              reply_count: item.replyCount,
              last_reply_seq: item.lastReplySeq,
              last_reply_at: item.lastReplyAt,
              root_message: projectMessage(roomId, item.root, s.members, assistantDevice),
              latest_reply: projectMessage(roomId, item.latestReply, s.members, assistantDevice),
            })),
            next_before_seq: res.nextBefore ?? null,
          };
        }

        // Legacy fallback: inspect roots with replyCount > 0 from main timeline.
        const params = new URLSearchParams({
          limit: '100',
          ...(input.beforeSeq ? { before: input.beforeSeq } : {}),
        });
        const page = await readChatMessages(ports.api, roomId, params);
        const roots = ports.projection
          .shownMessages(page, s.members, assistantDevice)
          .filter(m => !m.threadRootId && !m.deleted && (m.replyCount ?? 0) > 0)
          .slice(0, limit);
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
          next_before_seq: page.length === 100 ? page.at(-1)?.seq ?? null : null,
        };
      }),

    sendMessage: input =>
      runSafe(async () => {
        await ports.ensureReady();
        const roomId = await resolveRoomId(input.groupId, input.defaultGroupId);
        const s = await ports.recentSnapshot(roomId);
        if (!isGroupRoom(s.room)) throw new Error('NOT_A_GROUP');
        const text = z.string().trim().min(1).max(8000).parse(input.text);
        const operationId = input.idempotencyKey ?? randomUUID();
        const quote = input.quoteMessageId
          ? await ports.quoteSnapshot(roomId, chatId.parse(input.quoteMessageId), Promise.resolve(s.members), false)
          : null;
        const mentionPayload = resolveHumanWriteMentions(s, input.mentionActorIds, input.mentionAll);
        const caps = ports.caps();
        const posted = await ports.api<{ id: string; seq?: string }>(`/conversations/${roomId}/messages`, 'POST', {
          operationId,
          content: [...(quote ? [buildBotGroupQuoteCard(quote)] : []), { type: 'text', text }],
          mentions: mentionPayload.recipients,
          ...(mentionPayload.namedMentions ? { namedMentions: mentionPayload.namedMentions } : {}),
          ...(mentionPayload.mentionAudience ? { mentionAudience: mentionPayload.mentionAudience } : {}),
          ...(caps.independentReplies ? { independentReplies: true } : {}),
        });
        ports.changed(roomId);
        return {
          group_id: roomId,
          group_name: s.room.name,
          message_id: posted.id,
          ...(posted.seq ? { seq: posted.seq } : {}),
          author_actor_id: ports.selfId(),
          quoted_message_id: quote?.messageId ?? null,
        };
      }),

    replyThread: input =>
      runSafe(async () => {
        await ports.ensureReady();
        const roomId = await resolveRoomId(input.groupId, input.defaultGroupId);
        const s = await ports.recentSnapshot(roomId);
        if (!isGroupRoom(s.room)) throw new Error('NOT_A_GROUP');
        const text = z.string().trim().min(1).max(8000).parse(input.text);
        const targetId = chatId.parse(input.targetMessageId);
        const target = await readSingleMessage(roomId, targetId);
        if (!target || target.deleted || target.origin === 'system') {
          throw new AgentGroupToolError(
            'TARGET_MESSAGE_UNAVAILABLE',
            `目标消息 ${targetId} 不存在、已删除或是系统通知，无法在其上发起或回复话题。`,
          );
        }
        const createdNewThread = target.threadRootId === null && (target.replyCount ?? 0) === 0;
        const rootId = target.threadRootId ?? target.id;
        if (target.threadRootId !== null) {
          const root = await readSingleMessage(roomId, rootId);
          if (!root || root.deleted) {
            throw new AgentGroupToolError('THREAD_ROOT_UNAVAILABLE', `该话题的根消息 ${rootId} 已删除或不可见。`);
          }
        }
        const operationId = input.idempotencyKey ?? randomUUID();
        const mentionPayload = resolveHumanWriteMentions(s, input.mentionActorIds, false);
        const caps = ports.caps();
        const posted = await ports.api<{ id: string; seq?: string }>(`/conversations/${roomId}/messages`, 'POST', {
          operationId,
          threadRootId: rootId,
          content: [{ type: 'text', text }],
          mentions: mentionPayload.recipients,
          ...(caps.independentReplies ? { independentReplies: true } : {}),
        });

        let sharedMessageId: string | null = null;
        if (input.alsoShareToMain) {
          const replySource = await readSingleMessage(roomId, posted.id);
          if (replySource && isShareableThreadReply(replySource)) {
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
            try {
              const shared = await ports.api<{ id: string }>(`/conversations/${roomId}/messages`, 'POST', {
                operationId: botGroupThreadShareOperationId(replySource.id),
                content: [card],
                mentions: [ports.selfId()],
              });
              sharedMessageId = shared.id;
            } catch (error) {
              if (!(error instanceof ChatResponseError && error.message === 'OPERATION_CONFLICT')) throw error;
            }
          }
        }

        ports.changed(roomId);
        return {
          group_id: roomId,
          group_name: s.room.name,
          thread_root_id: rootId,
          message_id: posted.id,
          ...(posted.seq ? { seq: posted.seq } : {}),
          created_new_thread: createdNewThread,
          author_actor_id: ports.selfId(),
          ...(input.alsoShareToMain ? { shared_main_message_id: sharedMessageId } : {}),
        };
      }),

    setReaction: input =>
      runSafe(async () => {
        await ports.ensureReady();
        const roomId = await resolveRoomId(input.groupId, input.defaultGroupId);
        const s = await ports.recentSnapshot(roomId);
        if (!isGroupRoom(s.room)) throw new Error('NOT_A_GROUP');
        const messageId = chatId.parse(input.messageId);
        const emoji = z.string().trim().min(1).max(128).parse(input.emoji);
        await ports.api(`/conversations/${roomId}/messages/${messageId}/reactions`, 'POST', {
          operationId: randomUUID(),
          emoji,
          present: input.present,
        });
        ports.changed(roomId);
        return {
          group_id: roomId,
          message_id: messageId,
          emoji,
          present: input.present,
          actor_id: ports.selfId(),
        };
      }),
  };
}
