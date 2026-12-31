import { z } from 'zod';
import { isBotGroupPluginCard, type BotGroupPluginCard } from '../../shared/botGroupChat.js';
import { randomUUID } from 'node:crypto';
import { botGroupMentionAudience } from '@cindy/maker-shared/botGroupMentions';
import type { ChatHistory } from '@cindy/maker-shared/chat-history';
import { BOT_GROUP_ATTACHMENTS_MAX, buildBotGroupQuoteCard, type BotGroupQuoteView, buildBotGroupThreadShareCard, botGroupThreadShareOperationId, type BotGroupMention } from '../../shared/botGroupChat.js';
import type { BotGroupChatServiceDeps, BotGroupPreparedAttachments } from './botGroupChatService.js';
import { chatId as id, chatOperationId as operationId, type Member, type Message, type Room, type Snapshot } from './chatServerGroupCore.js';
import type { ChatContentBlock } from './chatServerMigration.js';
import { ChatResponseError } from './chatServerErrors.js';
import { isShareableThreadReply, threadPreviewAttachments, threadPreviewText } from './chatServerThreads.js';
import type { createChatGroupSend } from './chatGroupSend.js';
import type { createChatMedia } from './chatServerMedia.js';
import type { GroupWriteAdmission } from './cloudGroupRoomsCore.js';

export interface GroupThreadWritePorts {
  self(): string;
  groupRoom(id: string): Promise<string>;
  resolveGroup(id: string): Promise<string>;
  recentSnapshot(id: string): Promise<Snapshot>;
  replySnapshot(id: string): Snapshot | undefined | Promise<Snapshot | undefined>;
  cachedSnapshot(id: string): Snapshot | undefined;
  history(): ChatHistory | undefined;
  readMessage(room: string, id: string): Promise<Message | undefined>;
  publishMessages(room: string, rows: Message[], known: Message[]): Promise<void>;
  api<T>(route: string, method?: string, data?: unknown): Promise<T>;
  writeReadState<T>(room: string, data: Record<string, unknown>): Promise<T>;
  publicMemberName(member: Member, members: Member[]): string;
  attachmentName(block: Message['content'][number]): string;
  changed(room: string): void;
  resolveReply(room: string, mentions: BotGroupMention, root: string, snapshot: Room | undefined, quoteId?: string, skipRootAuthorInference?: boolean): Promise<{ recipients: string[]; quote?: BotGroupQuoteView }>;
  namedBroadcastMentions: ReturnType<typeof createChatGroupSend>['namedBroadcastMentions'];
  caps(): { supportsMemberMentionAll: boolean; supportsMentionAudiences: boolean; independentReplies: boolean };
  prepareAttachments?: BotGroupChatServiceDeps['prepareAttachments'];
  upload: ReturnType<typeof createChatMedia>['upload'];
}

export function createGroupThreadWrites(deps: GroupThreadWritePorts, admission?: GroupWriteAdmission) {
  const { groupRoom, resolveGroup, recentSnapshot, history, readMessage, publicMemberName, attachmentName,
    publishMessages, api, changed, resolveReply, namedBroadcastMentions } = deps;
  const { assertCurrent, canFinalize } = admission ?? {};
  interface ThreadPost {
    body: { operationId: string; threadRootId: string; replyToId?: string; content: ChatContentBlock[]; mentions: string[]; mentionAudience?: Message['mentionAudience'] };
    prepared?: BotGroupPreparedAttachments;
  }
  const postedThreads = new Map<string, ThreadPost>();
  const commitThreadPost = (post: ThreadPost) => {
    if (post.prepared) {
      assertCurrent?.();
      post.prepared.commit();
      post.prepared = undefined;
    }
  };
  async function followThread(input: unknown) {
    assertCurrent?.();
    const i = z.object({ groupId: id, rootId: id, following: z.boolean() }).strict().parse(input);
    const room = await groupRoom(i.groupId);
    const snapshot = await recentSnapshot(room);
    if (!snapshot.reads) throw new Error('CHAT_UNAVAILABLE');
    const read = snapshot.reads.find(entry => entry.thread_key === i.rootId);
    assertCurrent?.();
    const { following } = await deps.writeReadState<{ following: boolean }>(room, {
      operationId: randomUUID(), threadRootId: i.rootId, readSeq: read?.read_seq ?? '0', following: i.following,
    });
    if (following === undefined) throw new Error('CHAT_UNAVAILABLE');
    canFinalize?.();
    return { following };
  }

  async function shareToMain(input: unknown) {
    assertCurrent?.();
    const i = z.object({ groupId: id, messageId: id }).strict().parse(input);
    const room = await groupRoom(i.groupId);
    assertCurrent?.();
    const known = history()?.committedSnapshot<Snapshot>(room) ?? deps.cachedSnapshot(room);
    if (known?.room.chat_mode === 'topic') throw new Error('THREAD_SHARE_FORBIDDEN');
    const membersRead = known ? Promise.resolve(known.members) : api<Member[]>(`/conversations/${room}/members`);
    membersRead.catch(() => undefined);
    const reusable = history()?.hasFreshMessages(room);
    const liveSource = reusable ? known?.messages.find(message => message.id === i.messageId) : undefined;
    const source = liveSource ?? await readMessage(room, i.messageId);
    if (!source || !isShareableThreadReply(source)) throw new Error('SHARE_UNAVAILABLE');
    const members = await membersRead;
    const author = members.find(member => member.id === source.authorId);
    const card = buildBotGroupThreadShareCard({ messageId: source.id, threadRootId: source.threadRootId!,
      authorName: author ? publicMemberName(author, members) : source.author.name,
      text: threadPreviewText(source) || threadPreviewAttachments(source, attachmentName).map(file => file.name).join(', ') });
    try {
      assertCurrent?.();
      const posted = await api<{ id: string }>(`/conversations/${room}/messages`, 'POST', {
        operationId: botGroupThreadShareOperationId(source.id), content: [card],
        mentions: [deps.self()],
      });
      if (canFinalize?.() !== false) {
        const generation = history()?.generation(room);
        void readMessage(room, posted.id).then(message => {
          assertCurrent?.();
          if (message && generation && history()?.generation(room) === generation) return publishMessages(room, [message], [source]);
        }).catch(() => undefined);
        if (canFinalize?.() !== false) changed(room);
      }
      return { messageId: posted.id, alreadyShared: false };
    } catch (error) {
      if (error instanceof ChatResponseError && error.message === 'OPERATION_CONFLICT') {
        if (canFinalize?.() !== false) changed(room);
        return { messageId: null, alreadyShared: true };
      }
      throw error;
    }
  }

  async function reply(input: unknown) {
    assertCurrent?.();
    const i = z.object({ groupId: id, rootId: id, text: z.string().trim().max(8000), clientId: operationId,
      mentions: z.object({ all: z.boolean(), allBots: z.boolean().optional(), botIds: z.array(z.string()).max(100) }),
      quote: z.object({ messageId: id }).strict().optional(),
      pluginCard: z.custom<BotGroupPluginCard>(isBotGroupPluginCard).optional(),
      attachments: z.array(z.unknown()).max(BOT_GROUP_ATTACHMENTS_MAX).optional(),
      skipRootAuthorInference: z.boolean().optional(),
    }).refine(value => value.text.length > 0 || !!value.pluginCard || !!value.attachments?.length).parse(input);
    i.groupId = await resolveGroup(i.groupId);
    const key = JSON.stringify(i);
    let post = postedThreads.get(key);
    const snapshot = await deps.replySnapshot(i.groupId);
    if (!post && i.mentions.all && deps.caps().supportsMemberMentionAll) {
      const snap = await recentSnapshot(i.groupId);
      const selfMember = snap.members.find(m => m.id === deps.self());
      if (!snap.room.allow_member_mention_all && !['owner', 'admin'].includes(selfMember?.role ?? '')) throw new Error('ALL_HUMANS_MENTION_FORBIDDEN');
    }
    if (!post && i.mentions.allBots
      && (!deps.caps().supportsMentionAudiences || !(await recentSnapshot(i.groupId)).room.allow_mention_all_bots)) throw new Error('ALL_BOTS_MENTION_DISABLED');
    assertCurrent?.();
    const { recipients, quote } = post ? { recipients: post.body.mentions, quote: undefined }
      : await resolveReply(i.groupId, i.mentions, i.rootId, snapshot?.room, i.quote?.messageId, i.skipRootAuthorInference);
    assertCurrent?.();
    const prepared = !post && i.attachments?.length
      ? await deps.prepareAttachments?.({ groupId: i.groupId, attachments: i.attachments, ...(assertCurrent && { assertCurrent }) }) : undefined;
    if (!post && i.attachments?.length && (!prepared || !prepared.ok)) {
      throw new Error(prepared && !prepared.ok && prepared.errorCode !== 'INVALID_PARAMS' ? prepared.errorCode : 'INVALID_ATTACHMENT');
    }
    let posted: { id: string };
    try {
      if (!post) {
        assertCurrent?.();
        const uploaded = prepared?.ok ? await deps.upload(i.groupId, i.clientId, prepared.attachments, deps.self(), ...(assertCurrent ? [assertCurrent] as const : [])) : [];
        assertCurrent?.();
        post = { body: { operationId: i.clientId, threadRootId: i.rootId,
          ...(deps.caps().independentReplies ? { independentReplies: true } : {}),
          ...(quote ? { replyToId: quote.messageId } : {}),
          content: [...(quote ? [buildBotGroupQuoteCard(quote)] : []), ...(i.text ? [{ type: 'text', text: i.text }] : []), ...(i.pluginCard ? [i.pluginCard] : []), ...uploaded], mentions: recipients,
          ...namedBroadcastMentions(i.mentions, recipients),
          ...(deps.caps().supportsMentionAudiences && botGroupMentionAudience(i.mentions) ? { mentionAudience: botGroupMentionAudience(i.mentions) } : {}) },
          prepared: prepared?.ok ? prepared : undefined };
        postedThreads.set(key, post);
        if (postedThreads.size > 128) {
          const oldest = postedThreads.keys().next().value!;
          commitThreadPost(postedThreads.get(oldest)!);
          postedThreads.delete(oldest);
        }
      }
      assertCurrent?.();
      posted = await api<{ id: string }>(`/conversations/${i.groupId}/messages`, 'POST', post.body);
    } catch (error) {
      if (!post || (error instanceof ChatResponseError && error.status >= 400 && error.status < 500 && error.status !== 408)) {
        const rejected = post ? post.prepared : prepared?.ok ? prepared : undefined;
        if (rejected) {
          assertCurrent?.();
          await rejected.discard();
        }
        if (post) post.prepared = undefined;
        postedThreads.delete(key);
      }
      throw error;
    }
    if (canFinalize?.() !== false) {
      commitThreadPost(post);
      changed(i.groupId);
    }
    return { messageId: posted.id };
  }

  function dispose() {
    try { assertCurrent?.(); } catch { postedThreads.clear(); return; }
    for (const post of postedThreads.values()) commitThreadPost(post);
    postedThreads.clear();
  }
  return { followThread, shareToMain, reply, dispose };
}
