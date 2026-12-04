import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  BOT_GROUP_ASSISTANT_AVATAR, BOT_GROUP_ASSISTANT_NAME, BOT_GROUP_MAX_MEMBERS, BOT_GROUP_NAME_MAX_CHARS,
  botGroupMessageSummaryText, chatGroupNotificationPreference, groupAssistantNoticeCode, groupAssistantNoticeReason,
  isBotGroupAssistantNoticeHidden, readBotGroupAssistantNotice, readBotGroupCapabilityNotice,
  readBotGroupLiveTaskCard, readBotGroupProcessCard, readBotGroupQuote, readBotGroupQuoteCard,
  readBotGroupTaskCard, readBotGroupThreadShareCard, readImportedBotGroupRuntimeFailureCode,
  type BotGroupAttachment, type BotGroupMemberView, type BotGroupMessageView, type BotGroupThreadShareView,
  type GroupRepository,
} from '@cindy/maker-shared/botGroupChat';
import {
  BOT_GROUP_BROADCAST_MENTION_LABELS, stripLeadingBotGroupMentions, type BotGroupMentionMember,
} from '@cindy/maker-shared/botGroupMentions';
import {
  chatGroupHumanDisplayName, chatGroupInvitationActor, chatGroupManagementActor, chatGroupMemberName, chatGroupOwnerName,
  chatGroupOwnCompanionRemoval, botGroupListMessage, botGroupListTaskTitle,
} from '@cindy/maker-shared/botGroupPresentation';
import { notificationPreview } from '../notificationPreview.js';

export interface Actor { id: string; kind: string; externalId: string; name: string; avatar?: string | null; avatarSource?: string | null; homeDeviceId?: string | null; disabled?: boolean }
export interface Member { id: string; kind: 'human' | 'bot' | 'integration'; name: string; state: string; role: 'owner' | 'admin' | 'member' | 'guest';
  displayName: string; avatar: string | null; groupAvatar?: string | null; defaultAvatarUrl?: string | null; nickname: string | null; ownerActorId: string; ownerName: string;
  orgName?: string | null; department?: string | null; departmentPath?: string | null; external?: boolean; showOrgName?: boolean;
  guestAccess: 'none' | 'chat' | 'tools'; accessRevision: number;
  /** The group's own Cindy (servers with `groupAssistant`), nobody's companion. */
  assistant?: boolean }
export interface Message {
  maskAttribution?: BotGroupMessageView['maskAttribution'];
  id: string; seq: string; authorId: string; replyCount?: number; reactions?: Array<{ emoji: string; count: number; me: boolean }>; author: { kind: string; name: string };
  content: Array<{ type: string; text?: string; fallback?: string; namespace?: string; schemaRevision?: number; data?: Record<string, unknown>; mediaId?: string; caption?: string }>;
  origin?: string; createdAt: string; deleted: boolean; threadRootId: string | null; revision?: number;
  /** Actor IDs this message names. */
  mentions?: string[]; mentionAudience?: 'humans' | 'bots' | 'everyone';
  /** On a message by the group's Cindy: the person it spoke for. */
  actingFor?: { actorId: string; name: string } | null;
}
export interface Room {
  state?: string; head?: unknown;
  assistant_device_id?: string | null;
  default_notification_scope?: 'all' | 'mentions';
  id: string; name: string; topic: string; description: string; response_mode: 'all' | 'mentioned'; speaking_mode: 'auto' | 'sequential';
  allow_mention_all_bots?: boolean; allow_member_mention_all?: boolean; allow_member_invites?: boolean; created_at: string; updated_at: string; revision: number; archived: boolean; dissolved_at?: string | null; organizer_id?: string | null; kind?: string;
  org_id?: string | null; org_name?: string | null; external?: boolean;
  /** The group's shared project (servers with `groupProject`); each computer keeps its own folder. */
  project?: GroupRepository | null;
  /** The group's own Cindy is on (servers with `groupAssistant`); absent means on. */
  assistant?: boolean;
  /** The group's live public address (servers with `groupPublicAddress`), e.g. `cindy` for `<shareBaseUrl>/g/cindy`. */
  public_address?: string | null;
}
/**
 * `reads`: this reader's read position per Thread (`thread_key` = root ID, `main` for the main timeline); older servers omit it.
 * `othersRead`: per Thread, the highest read position among the other members, teammates included; only servers
 * that report message readers (`capabilities.messageReaders`) send it.
 */
export interface Snapshot { assistantComputers?: Array<{ id: string; name: string }>; room: Room; members: Member[]; messages: Message[]; cursor: string; mentionReadIds?: string[]; reads?: Array<{ thread_key: string; read_seq: string; following?: boolean; muted?: boolean; notification_scope?: 'all' | 'mentions' | null }>; othersRead?: Array<{ thread_key: string; read_seq: string }> }

export type ChatRequest = <T>(route: string, method?: string, data?: unknown, actorId?: string) => Promise<T>;

export interface ChatMe {
  actor: Actor;
  capabilities?: Record<string, number | boolean | undefined>;
  deviceId?: string | null;
  groupAssistantActorId?: string;
}

export const chatId = z.string().uuid();
export const isGroupRoom = (room: Pick<Room, 'kind'>) => room.kind === 'group';
export const readChatMe = (request: ChatRequest) => request<ChatMe>('/me');
export const readChatActors = (request: ChatRequest) => request<Actor[]>('/actors');
export const groupAssistantId = (me: ChatMe) => me.capabilities?.groupAssistant === 1 && chatId.safeParse(me.groupAssistantActorId).success
  ? me.groupAssistantActorId! : null;
export const readChatRooms = (request: ChatRequest, after?: string) =>
  request<Room[]>(`/conversations?limit=100${after ? `&after=${after}` : ''}`);
export const readChatSnapshot = (request: ChatRequest, roomId: string) => request<Snapshot>(`/conversations/${roomId}/snapshot`);
export const readChatMessages = (request: ChatRequest, roomId: string, query: URLSearchParams) =>
  request<Message[]>(`/conversations/${roomId}/messages?${query}`);

const IDENTITY_TTL_MS = 60_000;
/** A successful registration is reusable for a minute. The caller owns its account fence and policy for starting a refresh. */
export function createChatIdentityCache<T>(now = Date.now) {
  let entry: { promise: Promise<T>; current: () => boolean; validUntil: number } | undefined;
  return {
    pending: () => entry?.current() && !entry.validUntil ? entry.promise : undefined,
    fresh: () => entry?.current() && now() < entry.validUntil ? entry.promise : undefined,
    refresh(read: () => Promise<T>, current: () => boolean) {
      const next = { current, validUntil: 0, promise: read().then(value => {
        next.validUntil = now() + IDENTITY_TTL_MS;
        return value;
      }).catch(error => {
        if (entry === next) entry = undefined;
        throw error;
      }) };
      entry = next;
      return next.promise;
    },
    invalidate() { entry = undefined; },
  };
}

// A recognized quote card is shown as the quote, not as body text; unknown revisions keep their fallback.
// A task card is the message's task only on a teammate's own message; a human may not post one for it.
export const taskCardOf = (m: Message) => m.author.kind === 'bot' ? m.content.map(readBotGroupTaskCard).find(Boolean) ?? null : null;
const liveTaskCardOf = (m: Message) => m.author.kind === 'bot' ? m.content.map(readBotGroupLiveTaskCard).find(Boolean) ?? null : null;
export const bodyBlocks = (m: Message) => m.content.filter(b => !readBotGroupProcessCard(b) && (b.namespace !== 'cindy.local-history' || b.data?.activity === true) && !readBotGroupQuoteCard(b)
  && !(m.author.kind === 'bot' && (readBotGroupTaskCard(b) || readBotGroupLiveTaskCard(b))));
const contentText = (m: Message, forModel: boolean) => m.deleted ? '（消息已删除）' : forModel && readBotGroupCapabilityNotice(m) ? '' : readImportedBotGroupRuntimeFailureCode(m) ? '' : bodyBlocks(m)
  .flatMap(b => b.type !== 'media' ? [b.text ?? b.fallback ?? ''] : forModel ? [b.text ?? b.fallback ?? `[附件: ${b.caption ?? '文件'}]`] : []).join('\n');
/** What a Bot reads: each attachment stays a `[附件: …]` line beside the text. */
// A share's fallback is an old-client display only, never authoritative model context.
export const bodyText = (m: Message) => readBotGroupThreadShareCard(m) ? '' : contentText(m, true);
export const titleWords = (m?: Message) => m && !m.deleted && m.origin !== 'system'
  ? m.content.filter(block => block.type === 'text').map(block => block.text).join(' ').trim() : '';

function titleMentionMembers(members: readonly Member[], labelOf: (member: Member, all: readonly Member[]) => string): BotGroupMentionMember[] {
  const list: BotGroupMentionMember[] = members.map(member => ({
    botId: member.id,
    name: member.kind === 'human' ? chatGroupHumanDisplayName(member) : labelOf(member, members),
    aliases: [member.name],
    displayName: member.displayName || member.name,
    nickname: member.nickname,
  }));
  list.push({ botId: 'cindy-assistant', name: BOT_GROUP_ASSISTANT_NAME });
  return list;
}

/** Strip leading `@member` / broadcast mentions from group task title text. */
export function stripGroupTitleMentions(
  text: string,
  members: readonly Member[],
  labelOf: (member: Member, all: readonly Member[]) => string,
): string {
  return stripLeadingBotGroupMentions(text, {
    members: titleMentionMembers(members, labelOf),
    allLabels: BOT_GROUP_BROADCAST_MENTION_LABELS,
  });
}

/**
 * Derive a readable topic seed for a group task from a triggering or root message:
 * strip leading `@mentions`, and when bare `@bot` replies with a quote, fall back to the quote excerpt.
 */
export function groupTitleSubject(
  message: Message | undefined,
  members: readonly Member[],
  labelOf: (member: Member, all: readonly Member[]) => string,
): string {
  if (!message || message.deleted || message.origin === 'system') return '';
  const mentionMembers = titleMentionMembers(members, labelOf);
  const strip = (text: string) => stripLeadingBotGroupMentions(text, {
    members: mentionMembers,
    allLabels: BOT_GROUP_BROADCAST_MENTION_LABELS,
  });
  const own = strip(titleWords(message));
  if (own) return own;
  const quoted = readBotGroupQuote(message.content)?.excerpt?.trim();
  return quoted ? strip(quoted) : '';
}
/** What people read: attachments render from the media blocks (`messageViews`), not as text. */
export const displayText = (m: Message) => contentText(m, false);
// The server makes a caption optional; an unnamed attachment still needs a visible name.
export const chatAttachmentName = (block: Message['content'][number], untitled: () => string) => block.caption?.trim() || untitled();
export const chatMediaNames = (message: Message, name: (block: Message['content'][number]) => string) =>
  message.deleted ? '' : message.content.flatMap(block => block.type === 'media' ? [name(block)] : []).join(', ');

export function attachmentPlaceholder(mediaId: string, name: string, state?: 'loading' | 'unavailable'): BotGroupAttachment {
  return { id: mediaId, name, category: 'file', mimeType: '', size: 0, url: null, path: null, ...(state ? { state } : {}) };
}

export function chatGroupCapabilities(me: ChatMe): GroupCapabilities {
  const caps = me.capabilities;
  return {
    supportsDissolve: caps?.groupLifecycleVersion === 1, supportsListRemoval: caps?.conversationListStateVersion === 1,
    supportsMemberAvatar: caps?.groupMemberAvatar === 1, supportsMessageReaders: caps?.messageReaders === 1,
    supportsNotificationSettings: caps?.groupNotificationSettings === 1, supportsMemberInvites: caps?.groupMemberInvites === 1,
    supportsMemberMentionAll: caps?.groupMemberMentionAll === 1, supportsMentionAudiences: caps?.groupMentionAudiences === 1,
    supportsPersonalMentionHistory: caps?.personalMentionHistory === 1, independentReplies: caps?.independentReplies === 1,
    groupAssistant: groupAssistantId(me) !== null, supportsPublicAddress: caps?.groupPublicAddress === 1,
  };
}

/** A group's live public address, only where the server supports them and the group is still open. */
export function chatGroupPublicAddress(room: Room, supported: boolean): string | null {
  const address = room.public_address;
  return supported && room.kind === 'group' && !room.archived && !room.dissolved_at
    && typeof address === 'string' && /^[a-z0-9][a-z0-9-]{1,22}[a-z0-9]$/.test(address) ? address : null;
}

interface GroupCapabilities {
  supportsListRemoval: boolean;
  supportsDissolve: boolean;
  supportsMemberAvatar: boolean;
  supportsMessageReaders: boolean;
  supportsNotificationSettings: boolean;
  supportsMemberInvites: boolean;
  supportsMemberMentionAll: boolean;
  supportsMentionAudiences: boolean;
  supportsPersonalMentionHistory: boolean;
  independentReplies: boolean;
  groupAssistant: boolean;
  supportsPublicAddress: boolean;
}

export function createChatGroupProjection(ports: {
  selfId(): string;
  assistantActorId(): string | null;
  selfDeviceId(): string | null;
  canChooseAssistantComputer(): boolean;
  localBot(actorId: string): Pick<BotGroupMemberView, 'avatar' | 'avatarColor' | 'status'> | undefined;
  botId(actorId: string): string | undefined;
  actorHome(actorId: string): string | null | undefined;
  attachmentName(block: Message['content'][number]): string;
  attachment(roomId: string, mediaId: string, name: string): BotGroupAttachment;
}) {
  const isAssistant = (m: { id: string; kind: string; assistant?: boolean }) =>
    m.kind === 'bot' && (m.assistant === true || m.id === ports.assistantActorId());
  const isCompanion = (m: { id: string; kind: string; assistant?: boolean }) => m.kind === 'bot' && !isAssistant(m);
  /** How this account reads a member: its own companions without the owner suffix (bot-group-chat.md「群里显示什么」). */
  const memberName = (m: Member, members: readonly Member[]) => isAssistant(m) ? BOT_GROUP_ASSISTANT_NAME : chatGroupMemberName(m, members, ports.selfId());
  /** A name written into content other members read (quote, share and task cards) keeps every companion's owner. */
  const publicMemberName = (m: Member, members: readonly Member[]) => isAssistant(m) ? BOT_GROUP_ASSISTANT_NAME : chatGroupMemberName(m, members);
  /** The names a companion reads and @s by: as this account sees them, but namesakes stay apart even with nobody else here. */
  const agentMemberName = (m: Member, members: readonly Member[]) => isAssistant(m) ? BOT_GROUP_ASSISTANT_NAME
    : chatGroupMemberName(m, members, ports.selfId(), { everyNamesake: true });
  /** The group Cindy's computer notice in a message written by the group's Cindy. */
  function assistantNoticeOf(m: Message, members: readonly Member[]) {
    const author = members.find(member => member.id === m.authorId) ?? { id: m.authorId, kind: m.author.kind };
    return isAssistant(author) ? readBotGroupAssistantNotice(m) : null;
  }
  /**
   * What this account sees of a room's messages: the group Cindy's computer notices speak only to
   * their requester, who gets an unbound one as a card above the composer (bot-group-chat.md 第 9 节).
   */
  function shownMessages<T extends Message>(messages: T[], members: readonly Member[], assistantDeviceId?: string | null): T[] {
    const selfId = ports.selfId();
    return messages.filter(m => {
      const notice = assistantNoticeOf(m, members);
      if (!notice) return true;
      if (!isBotGroupAssistantNoticeHidden({ ...notice, reason: groupAssistantNoticeReason(notice, assistantDeviceId) }, selfId)) return true;
      // A notice the server marked unbound is always the requester's card. A reason inferred from
      // the room is only kept visible for its own requester, and only when this client cannot offer
      // the choice: someone else's notice never enters this account's view, and a server that
      // advertises the capability gets the composer card instead.
      return notice.requesterId === selfId && notice.reason === undefined && !ports.canChooseAssistantComputer();
    });
  }
  function shownSnapshot<T extends Snapshot>(s: T): T {
    const messages = shownMessages(s.messages, s.members, s.room.assistant_device_id ?? null);
    return messages.length === s.messages.length ? s : { ...s, messages };
  }
  function messageView(m: Message, members: Member[], ownerMembers: readonly Member[] = members, assistantDeviceId?: string | null): BotGroupMessageView {
    const selfId = ports.selfId();
    const selfDeviceId = ports.selfDeviceId();
    // Only the server-owned origin establishes a system event. A user-supplied
    // card with the same namespace must remain an ordinary chat message.
    if (m.origin === 'system') {
      const joined = !m.deleted && m.threadRootId === null ? m.content.find(b => b.type === 'card' &&
        b.namespace === 'cindy.membership' && b.schemaRevision === 1 && b.data?.type === 'member.joined' &&
        chatId.safeParse(b.data.actorId).success && typeof b.data.displayName === 'string' && b.data.displayName.trim()) : undefined;
      return { id: m.id, sequence: Number(m.seq), serverSequence: m.seq, kind: 'notice', authorKind: 'system', isSelf: false,
        authorBotId: null, authorName: joined ? String(joined.data!.displayName) : '', content: displayText(m),
        threadRootId: m.threadRootId, replyCount: 0, reactions: [], mentions: { all: false, botIds: [] },
        noticeCode: joined ? 'member-joined' : null, planId: null, files: [], attachments: [], createdAt: Date.parse(m.createdAt) };
    }
    const notice = m.origin === 'integration' && !m.deleted ? m.content.find(b => b.namespace === 'cindy.group-notice' && b.schemaRevision === 1) : undefined;
    const noticeCode = notice?.data?.noticeCode;
    if (noticeCode === 'member-failed' || noticeCode === 'member-timeout' || noticeCode === 'plan-failed') return {
      id: m.id, sequence: Number(m.seq), serverSequence: m.seq, kind: 'notice', authorKind: 'system', isSelf: false,
      authorBotId: ports.botId(m.authorId) ?? null, authorName: members.find(member => member.id === m.authorId)?.name ?? '',
      content: displayText(m), threadRootId: m.threadRootId, replyCount: 0, reactions: [], mentions: { all: false, botIds: [] },
      noticeCode, planId: null, files: [], attachments: [], createdAt: Date.parse(m.createdAt),
    };
    const member = members.find(member => member.id === m.authorId);
    // The server's notice that the requester had no computer online for the group's Cindy.
    const assistantNotice = member && isAssistant(member) ? readBotGroupAssistantNotice(m) : null;
    // An older server omits `reason`; the room's own binding says whether a choice is needed.
    const noticeReason = assistantNotice ? groupAssistantNoticeReason(assistantNotice, assistantDeviceId) : undefined;
    const spokeFor = (actorId: string | null | undefined, fallback?: string) => {
      const person = actorId ? members.find(candidate => candidate.id === actorId) : undefined;
      return person ? memberName(person, ownerMembers) : fallback?.trim() || '';
    };
    // An unbound notice never reaches a view (shownMessages): its requester gets the composer card instead.
    if (assistantNotice) return { id: m.id, sequence: Number(m.seq), serverSequence: m.seq, kind: 'notice', capabilityNoticeCode: groupAssistantNoticeCode(noticeReason),
      authorKind: 'bot', isSelf: false, authorBotId: m.authorId,
      authorName: spokeFor(assistantNotice.requesterId ?? m.actingFor?.actorId, m.actingFor?.name),
      content: displayText(m), threadRootId: m.threadRootId, replyCount: m.replyCount ?? 0, reactions: m.reactions ?? [], mentions: { all: false, botIds: [] },
      noticeCode: null, planId: null, files: [], attachments: [], createdAt: Date.parse(m.createdAt) };
    const capabilityNoticeCode = readBotGroupCapabilityNotice(m);
    const planCard = m.content.find(b => b.namespace === 'cindy.plan');
    const legacy = m.origin === 'import' ? m.content.find(b => b.namespace === 'cindy.local-history')?.data : undefined;
    const runtimeFailureCode = readImportedBotGroupRuntimeFailureCode(m);
    if (runtimeFailureCode) return { id: m.id, sequence: Number(m.seq), serverSequence: m.seq, kind: 'notice', authorKind: 'system', isSelf: false,
      authorBotId: ports.botId(m.authorId) ?? m.authorId, authorName: typeof legacy?.authorName === 'string' ? legacy.authorName : '',
      content: '', threadRootId: m.threadRootId, replyCount: 0, reactions: [], mentions: { all: false, botIds: [] },
      noticeCode: runtimeFailureCode === 'RUNTIME_TIMEOUT' ? 'member-timeout' : 'member-failed', runtimeFailureCode,
      planId: null, files: [], attachments: [], createdAt: Date.parse(m.createdAt) };
    const quote = m.deleted || planCard ? null : readBotGroupQuote(m.content);
    const task = m.deleted || planCard ? null : taskCardOf(m);
    const liveTask = m.deleted || planCard ? null : liveTaskCardOf(m);
    const process = !m.deleted && m.author.kind === 'bot' ? m.content.map(readBotGroupProcessCard).find(Boolean) : null;
    return { id: m.id, maskAttribution: m.maskAttribution, sequence: Number(m.seq), serverSequence: m.seq, deleted: m.deleted, kind: capabilityNoticeCode ? 'notice' : planCard ? 'plan' : 'message', ...(capabilityNoticeCode ? { capabilityNoticeCode } : {}), authorKind: legacy?.authorKind === 'system' ? 'system' : m.author.kind === 'human' ? 'user' : 'bot',
      isSelf: m.authorId === selfId, threadRootId: m.threadRootId, replyCount: m.replyCount ?? 0, reactions: m.reactions ?? [], ...(quote ? { quote } : {}), ...(task ? { task } : {}), ...(process ? { process } : {}),
      // The teammate's owner opens the task itself; other members see the card as last posted.
      // actingFor identifies the requester for task access, not a personal-mask author.
      ...(liveTask ? { liveTask: { ...liveTask, ...(member?.ownerActorId === selfId || (member && isAssistant(member) && m.actingFor?.actorId === selfId) ? { openable: true } : {}),
        ...(!liveTask.deviceId || liveTask.deviceId === selfDeviceId ? { here: true } : {}) } } : {}),
      authorBotId: ports.botId(m.authorId) ?? m.authorId, authorName: legacy?.authorKind === 'system' && typeof legacy.authorName === 'string' ? legacy.authorName
        : member ? memberName(member, ownerMembers) : m.author.name, content: displayText(m),
      mentions: { all: m.mentionAudience === 'humans' || m.mentionAudience === 'everyone', ...(m.mentionAudience === 'bots' || m.mentionAudience === 'everyone' ? { allBots: true } : {}), botIds: (m.mentions ?? []).map(actorId => ports.botId(actorId) ?? actorId) }, noticeCode: null, planId: typeof planCard?.data?.planId === 'string' ? planCard.data.planId : null, files: [], attachments: [], createdAt: Date.parse(m.createdAt) };
  }
  /**
   * When the newest (up to 99) messages from someone else arrived, oldest first: Bots and other
   * people, not this account, notices or system events, nor deleted messages. Derived from the
   * snapshot already read (its newest 100 messages), so it costs no request.
   */
  function incomingMessageTimes(messages: Message[], members: Member[]): string[] {
    const selfId = ports.selfId();
    const times: Array<{ at: number; iso: string }> = [];
    for (const m of messages) {
      if (m.deleted || m.origin === 'system' || m.authorId === selfId) continue;
      const view = messageView(m, members);
      if (view.isSelf || view.authorKind === 'system' || (view.kind !== 'message' && view.kind !== 'plan')) continue;
      const at = Date.parse(m.createdAt);
      if (Number.isFinite(at)) times.push({ at, iso: new Date(at).toISOString() });
    }
    return times.sort((a, b) => b.at - a.at).slice(0, 99).reverse().map(time => time.iso);
  }

  function messageViews(roomId: string, messages: Message[], members: Member[], ownerMembers: readonly Member[] = members,
    assistantDeviceId?: string | null, attachment = ports.attachment): BotGroupMessageView[] {
    return messages.map(message => {
      const view = messageView(message, members, ownerMembers, assistantDeviceId);
      for (const block of message.content) if (!message.deleted && block.type === 'media' && block.mediaId) {
        const name = ports.attachmentName(block);
        const parsed = chatId.safeParse(block.mediaId);
        view.attachments.push(parsed.success
          ? attachment(roomId, parsed.data, name) : attachmentPlaceholder(block.mediaId, name, 'unavailable'));
      }
      return view;
    });
  }

  function readPosition(s: Snapshot) {
    return s.reads ? { readSequence: s.reads.find(read => read.thread_key === 'main')?.read_seq ?? '0' } : {};
  }

  /**
   * `mainChat`: newest main-chat messages read separately (the server's message page without
   * `threadRootId`). The snapshot holds the newest 100 messages including topic replies, so a busy
   * topic can push every main-chat message out of it; the row then quotes this page instead of
   * claiming the group is empty (bot-group-chat.md「群里显示什么」第 2 条).
   */
  function summary(s: Snapshot, direct: boolean, capabilities: GroupCapabilities, mainChat: readonly Message[] = []) {
    const { supportsListRemoval, supportsDissolve, supportsMemberAvatar, supportsMessageReaders, supportsNotificationSettings,
      supportsMemberInvites, supportsMemberMentionAll, supportsMentionAudiences, independentReplies, supportsPersonalMentionHistory, supportsPublicAddress } = capabilities;
    // Every member may share a group's public address; personal links keep their own permission.
    const publicAddress = direct ? null : chatGroupPublicAddress(s.room, supportsPublicAddress);
    const selfId = ports.selfId();
    const ownerMembers = direct ? [] : s.members;
    const reads = s.reads ? new Map(s.reads.map(read => [read.thread_key, BigInt(read.read_seq)])) : null;
    const unread = reads ? s.messages.filter(m => !m.deleted && m.origin !== 'system' && m.origin !== 'import' && m.authorId !== selfId
      && (!m.threadRootId || m.mentions?.includes(selfId) || s.reads?.some(read => read.thread_key === m.threadRootId && read.following))
      && BigInt(m.seq) > (reads.get(m.threadRootId ?? 'main') ?? 0n)) : null;
    // What the group's row shows (bot-group-chat.md「群里显示什么」): only what this account may see, said to the group.
    const shown = (messages: readonly Message[]) => shownMessages([...messages], s.members, s.room.assistant_device_id ?? null);
    const last = botGroupListMessage(shown(s.messages)) ?? botGroupListMessage(shown(mainChat));
    const lastView = last ? messageView(last, s.members, ownerMembers) : null;
    // The sidebar never resolves shares: it names the sharer and never quotes the card's text.
    const lastIsShare = !!last && !!readBotGroupThreadShareCard(last);
    const lastTask = last && lastView && !lastView.content.trim() ? botGroupListTaskTitle(last) : undefined;
    const mainRead = s.reads?.find(read => read.thread_key === 'main');

    return {
      conversationKind: direct ? 'direct' as const : 'group' as const,
      serverBacked: true, supportsPersonalMentionHistory: !direct && supportsPersonalMentionHistory,
      supportsGroupLeave: !direct, supportsDissolve: !direct && supportsDissolve, supportsListRemoval,
      supportsMemberAvatar: !direct && supportsMemberAvatar, ...(!direct && supportsMessageReaders ? { supportsMessageReaders: true } : {}),
      supportsNotificationSettings: !direct && supportsNotificationSettings,
      ...(!direct && supportsNotificationSettings && s.reads ? chatGroupNotificationPreference(s.room, mainRead) : {}),
      supportsMemberInvites: !direct && supportsMemberInvites, allowMemberInvites: !direct && s.room.allow_member_invites === true,
      supportsMemberMentionAll: !direct && supportsMemberMentionAll, allowMemberMentionAll: !direct && s.room.allow_member_mention_all === true,
      supportsMentionAudiences: !direct && supportsMentionAudiences, allowMentionAllBots: !direct && s.room.allow_mention_all_bots === true,
      dissolvedAt: s.room.dissolved_at ?? null, archived: s.room.archived, selfActorId: selfId, topic: s.room.topic,
      description: s.room.description, revision: s.room.revision,
      canInvite: !direct && !s.room.archived && !s.room.dissolved_at && (!!publicAddress || !!chatGroupInvitationActor(s.members, selfId,
        supportsMemberInvites && s.room.kind === 'group' && s.room.allow_member_invites === true)),
      ...(publicAddress ? { publicAddress } : {}),
      ...(!direct && independentReplies ? { independentReplies: true } : {}),
      id: s.room.id, name: direct ? s.members.filter(m => m.state === 'joined' && m.id !== selfId)
        .map(member => memberName(member, [])).join(', ') || s.room.name : s.room.name,
      ...(!direct && s.room.org_name ? { orgName: s.room.org_name } : {}),
      ...(!direct && s.room.external === true ? { external: true } : {}),
      replyMode: s.room.response_mode, speakingMode: s.room.speaking_mode,
      members: s.members.filter(m => m.state === 'joined').map(m => {
        // The group's own Cindy: plain 「Cindy」 with Cindy's artwork, nobody's companion.
        if (isAssistant(m)) return { botId: m.id, actorId: m.id, actorKind: 'bot' as const, assistant: true, isSelf: false, role: m.role,
          nickname: null, displayName: BOT_GROUP_ASSISTANT_NAME, isOwned: false, avatarUrl: null, name: BOT_GROUP_ASSISTANT_NAME,
          avatar: BOT_GROUP_ASSISTANT_AVATAR, avatarColor: 'violet', status: 'active' as const };
        const p = ports.localBot(m.id);
        return { botId: ports.botId(m.id) ?? m.id, actorId: m.id, actorKind: m.kind, isSelf: m.id === selfId,
          role: m.role, nickname: m.nickname, groupAvatar: m.groupAvatar ?? null, defaultAvatarUrl: m.defaultAvatarUrl ?? null,
          // Keep the undecorated name for old snapshots without identity metadata.
          displayName: m.displayName ?? m.name,
          ...(m.orgName ? { orgName: m.orgName } : {}),
          ...(m.department ? { department: m.department } : {}),
          ...(m.departmentPath ? { departmentPath: m.departmentPath } : {}),
          ...(m.external === true ? { external: true } : {}),
          ...(m.showOrgName === true ? { showOrgName: true } : {}),
          ownerActorId: m.ownerActorId, ownerName: m.kind === 'bot' && !direct ? chatGroupOwnerName(m, ownerMembers) : m.ownerName,
          isOwned: m.ownerActorId === selfId, guestAccess: m.guestAccess, accessRevision: m.accessRevision,
          // Which computer runs my companion: a phone reaching this group through this computer
          // reads the companion's tasks there, not here (bot-group-chat.md §10).
          ...(m.ownerActorId === selfId && m.kind === 'bot' ? { homeDeviceId: ports.actorHome(m.id) ?? null } : {}),
          avatarUrl: m.avatar?.startsWith('https://') ? m.avatar : null,
          name: memberName(m, ownerMembers), avatar: m.groupAvatar ? '' : p?.avatar ?? (m.avatar?.startsWith('https://') ? '' : m.avatar) ?? '', avatarColor: p?.avatarColor ?? 'violet', status: p?.status ?? 'active' };
      }),
      organizerBotId: direct ? null : ((actor?: string) => actor ? ports.botId(actor) ?? actor : null)(
        s.room.organizer_id ?? s.members.find(m => isCompanion(m) && m.state === 'joined')?.id),
      ...(!direct && capabilities.groupAssistant ? { supportsGroupAssistant: true, assistantEnabled: s.room.assistant !== false } : {}),
      lastMessage: last && lastView ? {
        messageId: last.id, threadRootId: last.threadRootId ?? null,
        isSelf: lastView.isSelf, authorKind: lastView.authorKind, authorName: lastView.authorName, noticeCode: lastView.noticeCode,
        preview: lastIsShare ? '' : notificationPreview(lastTask ?? (botGroupMessageSummaryText(lastView) || chatMediaNames(last, ports.attachmentName)), 80), createdAt: lastView.createdAt, ...(lastIsShare ? { threadShare: true } : {}),
        ...(lastTask !== undefined ? { task: true } : {}),
      } : null,
      lastReplyAt: s.messages.reduce((latest, m) => !m.deleted && m.origin !== 'system' && m.authorId !== selfId
        ? Math.max(latest, Date.parse(m.createdAt)) : latest, 0),
      incomingMessageTimes: incomingMessageTimes(s.messages, s.members),
      ...(unread ? { serverUnread: { count: Math.min(99, unread.length), mentioned: unread.some(m => m.mentions?.includes(selfId) && !s.mentionReadIds?.includes(m.id)) } } : {}),
      createdAt: Date.parse(s.room.created_at), updatedAt: Date.parse(s.room.updated_at ?? s.room.created_at),
    };
  }
  return { isAssistant, isCompanion, memberName, publicMemberName, agentMemberName, messageView, messageViews, shownMessages, shownSnapshot, summary, readPosition };
}

/** A share carries identifiers only; display the authorized source, never the share card's fallback. */
export function projectThreadShare(card: { messageId: string; threadRootId: string }, sources: ReadonlyMap<string, Message | null>,
  views: ReadonlyMap<string, BotGroupMessageView>, sharerId?: string, version?: number): BotGroupThreadShareView {
  const source = sources.get(card.messageId);
  const resolved = source && source.threadRootId === card.threadRootId ? views.get(source.id) : undefined;
  return source && resolved ? {
    ...card, status: 'available', authorKind: resolved.authorKind, authorBotId: resolved.authorBotId, authorName: resolved.authorName,
    sharedByAuthor: source.authorId === sharerId, content: resolved.content, attachments: resolved.attachments,
    createdAt: resolved.createdAt, edited: (source.revision ?? 1) > 1, version,
  } : { ...card, status: sources.has(card.messageId) ? 'unavailable' : 'loading', authorKind: 'user', authorBotId: null, authorName: '', sharedByAuthor: false,
    content: '', attachments: [], createdAt: null, edited: false, version };
}

export const groupCreateInput = z.object({
  name: z.string().trim().min(1).max(BOT_GROUP_NAME_MAX_CHARS),
  botIds: z.array(z.string().min(1)).max(BOT_GROUP_MAX_MEMBERS),
});
export const groupMembersInput = z.object({
  groupId: chatId, botIds: z.array(z.string()).max(BOT_GROUP_MAX_MEMBERS), addOnly: z.boolean().optional(),
});
export const groupUpdateInput = z.object({
  groupId: chatId,
  name: z.string().min(1).max(BOT_GROUP_NAME_MAX_CHARS).optional(),
  replyMode: z.enum(['all', 'mentioned']).optional(), speakingMode: z.enum(['auto', 'sequential']).optional(),
  allowMentionAllBots: z.boolean().optional(), allowMemberMentionAll: z.boolean().optional(), allowMemberInvites: z.boolean().optional(),
  organizerBotId: z.string().nullable().optional(), expectedRevision: z.number().int().positive().optional(),
  projectDir: z.string().max(4096).nullable().optional(), autoContinue: z.boolean().optional(),
  repository: z.string().trim().max(600).nullable().optional(),
});

const actorAction = z.object({ actorId: chatId });
export const groupActionInput = z.discriminatedUnion('type', [
  z.object({ type: z.literal('read'), messageId: chatId, conversationKind: z.literal('direct').optional() }).strict(),
  z.object({ type: z.literal('assistantDevice'), deviceId: z.string().min(1).max(200) }).strict(),
  z.object({ type: z.literal('cancelAssistantDeviceWait'), executionId: chatId }).strict(),
  z.object({ type: z.literal('notifications'), mode: z.enum(['all', 'mentions', 'none']) }).strict(),
  z.object({ type: z.literal('update'), name: z.string().trim().min(1).max(BOT_GROUP_NAME_MAX_CHARS),
    topic: z.string().max(250), description: z.string().max(2000), responseMode: z.enum(['all', 'mentioned']).optional(),
    speakingMode: z.enum(['auto', 'sequential']).optional(), allowMentionAllBots: z.boolean().optional(),
    allowMemberMentionAll: z.boolean().optional(), allowMemberInvites: z.boolean().optional(),
    assistant: z.boolean().optional(), expectedRevision: z.number().int().positive() }).strict(),
  actorAction.extend({ type: z.literal('avatar'), avatar: z.discriminatedUnion('type', [
    z.object({ type: z.literal('keep') }).strict(), z.object({ type: z.literal('reset') }).strict(),
    z.object({ type: z.literal('set'), data: z.instanceof(Uint8Array), mimeType: z.string() }).strict(),
  ]) }).strict(),
  actorAction.extend({ type: z.literal('nickname'), nickname: z.string().trim().max(BOT_GROUP_NAME_MAX_CHARS).nullable() }).strict(),
  actorAction.extend({ type: z.literal('member'), action: z.enum(['invite', 'leave', 'remove', 'ban', 'unban', 'role']),
    role: z.enum(['admin', 'member']).optional() }).strict(),
  actorAction.extend({ type: z.literal('transfer') }).strict(),
  actorAction.extend({ type: z.literal('botAccess'), access: z.enum(['none', 'chat', 'tools']),
    expectedRevision: z.number().int().positive() }).strict(),
  z.object({ type: z.literal('hide') }).strict(),
  z.object({ type: z.literal('dissolve'), expectedRevision: z.number().int().positive() }).strict(),
  z.object({ type: z.literal('archive'), archived: z.boolean(), expectedRevision: z.number().int().positive() }).strict(),
  z.object({ type: z.literal('retryAttachment'), mediaId: chatId, name: z.string().max(500).optional() }).strict(),
]);

type GroupAction = Exclude<z.infer<typeof groupActionInput>,
  { type: 'assistantDevice' | 'cancelAssistantDeviceWait' | 'avatar' | 'hide' | 'retryAttachment' }>;
type GroupUpdate = z.infer<typeof groupUpdateInput>;
type ManageCapabilities = Pick<GroupCapabilities, 'supportsDissolve' | 'supportsNotificationSettings' |
  'supportsMemberInvites' | 'supportsMemberMentionAll' | 'supportsMentionAudiences' | 'groupAssistant'>;

function checkSettings(settings: Pick<GroupUpdate, 'allowMemberInvites' | 'allowMemberMentionAll' | 'allowMentionAllBots'>,
  capabilities: ManageCapabilities): void {
  if ((settings.allowMemberInvites !== undefined && !capabilities.supportsMemberInvites)
    || (settings.allowMemberMentionAll !== undefined && !capabilities.supportsMemberMentionAll)
    || (settings.allowMentionAllBots !== undefined && !capabilities.supportsMentionAudiences)) throw new Error('CHAT_UNAVAILABLE');
}

export function createChatGroupManagement(ports: {
  request: ChatRequest;
  snapshot(roomId: string): Promise<Snapshot>;
  recentSnapshot(roomId: string): Promise<Snapshot>;
  writeReadState(roomId: string, body: Record<string, unknown>): Promise<unknown>;
  selfId(): string;
  selfDeviceId(): string | null;
  assistantActorId(): string | null;
  actors(): readonly Actor[];
  localStatus(actor: Actor): string | undefined;
  capabilities(): ManageCapabilities;
}) {
  const { request } = ports;
  const manager = (s: Snapshot) => chatGroupManagementActor(s.members, ports.selfId());
  function addableOwnedBot(actor: Actor): boolean {
    if (actor.kind !== 'bot' || actor.disabled || !actor.externalId) return false;
    // Membership is account-wide; only a companion installed on this computer has to be active here.
    if (actor.homeDeviceId && actor.homeDeviceId !== ports.selfDeviceId()) return true;
    const status = ports.localStatus(actor);
    return status === undefined || status === 'active';
  }
  return {
    ownedBots() {
      return ports.actors().filter(addableOwnedBot).map(actor => ({
        actorId: actor.id, botId: actor.externalId, name: actor.name, avatar: actor.avatar, homeDeviceId: actor.homeDeviceId,
      }));
    },
    prepareCreate(input: z.infer<typeof groupCreateInput>) {
      const participants = input.botIds.map(botId => {
        const actor = ports.actors().find(a => a.externalId === botId && addableOwnedBot(a));
        if (!actor) throw new Error('MEMBER_UNAVAILABLE');
        return actor.id;
      });
      // The same command (including its operationId) can be used for a definite rate-limit retry.
      const body = { operationId: randomUUID(), kind: 'group', name: input.name, participants };
      return () => request<{ id: string }>('/conversations', 'POST', body);
    },
    prepareUpdate(input: GroupUpdate) {
      const organizerId = input.organizerBotId
        ? ports.actors().find(actor => actor.externalId === input.organizerBotId)?.id ?? chatId.parse(input.organizerBotId)
        : input.organizerBotId;
      checkSettings(input, ports.capabilities());
      return async (s: Snapshot, project?: GroupRepository | null) => {
        const patch = {
          name: input.name, responseMode: input.replyMode, speakingMode: input.speakingMode, organizerId,
          allowMentionAllBots: input.allowMentionAllBots, allowMemberMentionAll: input.allowMemberMentionAll,
          allowMemberInvites: input.allowMemberInvites, project,
        };
        const fields = Object.entries(patch).filter(([, value]) => value !== undefined);
        if (!fields.length) return;
        await request(`/conversations/${input.groupId}`, 'PATCH', {
          ...Object.fromEntries(fields), operationId: randomUUID(), expectedRevision: input.expectedRevision ?? s.room.revision,
        }, manager(s));
      };
    },
    async setMembers(room: string, s: Snapshot, input: z.infer<typeof groupMembersInput>) {
      const selected = input.botIds.map(bot => ports.actors().find(a => a.externalId === bot)?.id ?? chatId.parse(bot));
      const assistantId = ports.assistantActorId();
      // The group's own Cindy is managed on its own, outside the picked teammate roster.
      for (const member of s.members.filter(m => !input.addOnly && m.kind === 'bot' && !m.assistant
        && m.id !== assistantId && m.state === 'joined' && !selected.includes(m.id))) {
        await request(`/conversations/${room}/members`, 'POST', { operationId: randomUUID(), actorId: member.id, action: 'remove' }, manager(s));
      }
      for (const actorId of selected.filter(bot => !s.members.some(m => m.id === bot && m.state === 'joined'))) {
        await request(`/conversations/${room}/members`, 'POST', { operationId: randomUUID(), actorId, action: 'invite' }, manager(s));
      }
    },
    async delete(room: string, s: Snapshot) {
      const self = ports.selfId();
      if (s.members.some(m => m.ownerActorId === self && m.role === 'owner')) {
        await request(`/conversations/${room}`, 'PATCH', { operationId: randomUUID(), expectedRevision: s.room.revision, archived: true }, manager(s));
      } else {
        await request(`/conversations/${room}/members`, 'POST', { operationId: randomUUID(), actorId: self, action: 'leave' });
      }
    },
    async manage(room: string, action: GroupAction): Promise<void> {
      const route = `/conversations/${room}`;
      const capabilities = ports.capabilities();
      if (action.type === 'read') {
        const s = await ports.recentSnapshot(room);
        if (!s.reads) return;
        const message = s.messages.find(m => m.id === action.messageId) ?? await request<Message>(`${route}/messages/${action.messageId}`);
        if (message.threadRootId) throw new Error('MAIN_MESSAGE_REQUIRED');
        const read = s.reads.find(entry => entry.thread_key === 'main')?.read_seq ?? '0';
        if (BigInt(message.seq) > BigInt(read)) await ports.writeReadState(room, {
          operationId: `read-main:${room}:${message.seq}`, readSeq: message.seq,
        });
        return;
      }
      if (action.type === 'notifications') {
        if (!capabilities.supportsNotificationSettings) throw new Error('CHAT_UNAVAILABLE');
        await ports.writeReadState(room, { operationId: randomUUID(), readSeq: '0', notificationMode: action.mode });
        return;
      }
      if (action.type === 'dissolve') {
        if (!capabilities.supportsDissolve) throw new Error('LIFECYCLE_UNAVAILABLE');
        const s = await ports.snapshot(room);
        const self = ports.selfId();
        const owner = s.members.find(m => m.state === 'joined' && m.role === 'owner' && (m.id === self || m.ownerActorId === self));
        if (!owner) throw new Error('OWNER_REQUIRED');
        z.object({ revision: z.number().int().positive(), dissolvedAt: z.string().refine(value => Number.isFinite(Date.parse(value))), dissolvedBy: chatId })
          .parse(await request(`${route}/dissolve`, 'POST', { operationId: randomUUID(), expectedRevision: action.expectedRevision }, owner.id));
        return;
      }
      if (action.type === 'update') {
        checkSettings(action, capabilities);
        if (action.assistant !== undefined && !capabilities.groupAssistant) throw new Error('CHAT_UNAVAILABLE');
      }
      const { type, ...payload } = action;
      const patch = type === 'update' || type === 'archive';
      const suffix = patch ? '' : type === 'member' ? '/members' : type === 'botAccess' ? '/bot-access' : `/${type}`;
      const asManager = patch || type === 'transfer' || (type === 'member' && !['leave', 'invite'].includes(action.action));
      const s = await ports.snapshot(room);
      if (action.type === 'transfer') {
        const recipient = s.members.find(member => member.id === action.actorId && member.state === 'joined');
        if (!recipient) throw new Error('MEMBER_NOT_FOUND');
        if (recipient.kind !== 'human') throw new Error('HUMAN_OWNER_REQUIRED');
      }
      // An owned companion withdraws on its own authority, even if the owner cannot manage other members.
      const ownCompanion = action.type === 'member' && action.action === 'remove'
        ? chatGroupOwnCompanionRemoval(s.members, ports.selfId(), action.actorId, ports.assistantActorId()) : undefined;
      const actorId = ownCompanion?.id ?? (asManager ? manager(s) : undefined);
      await request(`${route}${suffix}`, patch ? 'PATCH' : 'POST', {
        operationId: randomUUID(), ...payload, ...(ownCompanion ? { action: 'leave' } : {}),
      }, actorId);
    },
  };
}
