import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  BOT_GROUP_ASSISTANT_AVATAR, BOT_GROUP_ASSISTANT_NAME, BOT_GROUP_JOIN_REQUEST_REASON_MAX_CHARS,
  BOT_GROUP_MAX_MEMBERS, BOT_GROUP_NAME_MAX_CHARS,
  BOT_GROUP_SLOWMODE_MAX_SECONDS, botGroupPictureUrl,
  botGroupMessageHeadline, botGroupMessageSummaryText, botGroupOwnWords, canDeleteBotGroupMessage, canLockBotGroupTopic,
  canRenameBotGroupTopic, chatGroupNotificationPreference,
  groupAssistantNoticeCode, groupAssistantNoticeReason, isBotGroupAssistantNoticeHidden,
  normalizeBotGroupJoinNote, normalizeBotGroupSlowmodeSeconds, normalizeBotGroupTopicTitle,
  readBotGroupAssistantNotice, readBotGroupCapabilityNotice, readBotGroupChatModeChangeEvent,
  readBotGroupLiveTaskCard, readBotGroupLiveTaskCards, readBotGroupProcessCard, readBotGroupQuote, readBotGroupPluginCard, readBotGroupQuoteCard,
  readBotGroupTaskCard, readBotGroupThreadShareCard, readImportedBotGroupRuntimeFailureCode,
  resolveBotGroupBotInvitePermission, resolveBotGroupMemberInvitePermission, stripBotGroupAttachmentLinks,
  type BotGroupAttachment, type BotGroupChatMode, type BotGroupInvitePermission, type BotGroupJoinScope,
  type BotGroupJoinVerification, type BotGroupMemberView, type BotGroupMessageView,
  type BotGroupOrgPolicyLocks, type BotGroupThreadShareView, type BotGroupTopicPostPermission,
  type ChatJoinRequestItem, type ChatJoinRequestPage, type GroupRepository,
} from '@cindy/maker-shared/botGroupChat';
import {
  BOT_GROUP_BROADCAST_MENTION_LABELS, stripLeadingBotGroupMentions, type BotGroupMentionMember,
} from '@cindy/maker-shared/botGroupMentions';
import {
  chatGroupCanInviteBots, chatGroupHumanDisplayName, chatGroupInvitationActor, chatGroupManagementActor, chatGroupMemberName, chatGroupOwnerName,
  chatGroupOwnCompanionRemoval, chatGroupQualifiedMemberName, botGroupListMessage, botGroupListTaskTitle,
} from '@cindy/maker-shared/botGroupPresentation';
import { isUnreadGroupMentionForSelf } from '@cindy/maker-shared/teammate-status';
import { notificationPreview } from '../notificationPreview.js';

export interface Actor {
  id: string;
  kind: string;
  externalId: string;
  name: string;
  avatar?: string | null;
  avatarSource?: string | null;
  homeDeviceId?: string | null;
  disabled?: boolean;
  deleteDisposition?: 'purge' | 'keep_project' | null;
}

export function applyActorChangedEvent(
  actors: Actor[],
  change: { entityId?: unknown; data?: unknown },
): boolean {
  if (typeof change.entityId !== 'string' || !change.data || typeof change.data !== 'object' || Array.isArray(change.data)) {
    return false;
  }
  const target = actors.find(actor => actor.id === change.entityId);
  if (!target) return false;
  const data = change.data as { homeDeviceId?: unknown; disabled?: unknown; deleteDisposition?: unknown };
  if (typeof data.homeDeviceId === 'string' || data.homeDeviceId === null) {
    target.homeDeviceId = data.homeDeviceId;
  }
  if (typeof data.disabled === 'boolean') {
    target.disabled = data.disabled;
    if (data.disabled === false) {
      target.deleteDisposition = null;
    } else if ('deleteDisposition' in data) {
      target.deleteDisposition = data.deleteDisposition === 'purge' || data.deleteDisposition === 'keep_project'
        ? data.deleteDisposition
        : null;
    }
  } else if ('deleteDisposition' in data) {
    target.deleteDisposition = data.deleteDisposition === 'purge' || data.deleteDisposition === 'keep_project'
      ? data.deleteDisposition
      : null;
  }
  return true;
}
export interface Member { id: string; kind: 'human' | 'bot' | 'integration'; name: string; state: string; role: 'owner' | 'admin' | 'member' | 'guest';
  displayName?: string; avatar: string | null; groupAvatar?: string | null; defaultAvatarUrl?: string | null; nickname: string | null; ownerActorId: string; ownerName: string;
  orgName?: string | null; department?: string | null; departmentPath?: string | null; external?: boolean; showOrgName?: boolean;
  guestAccess: 'none' | 'chat' | 'tools'; accessRevision: number;
  assistant?: boolean }
export interface Message {
  maskAttribution?: BotGroupMessageView['maskAttribution'];
  id: string; seq: string; authorId: string; replyCount?: number; reactions?: Array<{ emoji: string; count: number; me: boolean }>; author: { kind: string; name: string };
  content: Array<{ type: string; text?: string; fallback?: string; namespace?: string; schemaRevision?: number; data?: Record<string, unknown>; mediaId?: string; caption?: string }>;
  origin?: string; createdAt: string; deleted: boolean; threadRootId: string | null; replyToId?: string | null; title?: string | null; revision?: number;
  entry_mode?: BotGroupChatMode; entryMode?: BotGroupChatMode;
  locked?: boolean; lockedAt?: string | null; lockedBy?: string | null; locked_at?: string | null; locked_by?: string | null;
  mentions?: string[]; mentionAudience?: 'humans' | 'bots' | 'everyone';
  actingFor?: { actorId: string; name: string } | null;
}
export interface Room {
  state?: string; head?: unknown;
  assistant_device_id?: string | null;
  default_notification_scope?: 'all' | 'mentions';
  id: string; name: string; topic: string; description: string; response_mode: 'all' | 'mentioned'; speaking_mode: 'auto' | 'sequential';
  bot_reply_in_thread?: boolean;
  chat_mode?: BotGroupChatMode; topic_post_permission?: BotGroupTopicPostPermission;
  chat_mode_changed_seq?: string | null;
  slowmode_seconds?: number | null; topic_post_slowmode_seconds?: number | null;
  allow_mention_all_bots?: boolean; allow_member_mention_all?: boolean; allow_member_invites?: boolean; created_at: string; updated_at: string; revision: number; archived: boolean; dissolved_at?: string | null; organizer_id?: string | null; kind?: string;
  join_scope?: BotGroupJoinScope;
  join_verification?: BotGroupJoinVerification;
  member_invite_permission?: BotGroupInvitePermission;
  bot_invite_permission?: BotGroupInvitePermission;
  pending_join_request_count?: number;
  org_policy_locks?: BotGroupOrgPolicyLocks | null;
  org_id?: string | null; org_name?: string | null; external?: boolean;
  project?: GroupRepository | null;
  assistant?: boolean;
  public_address?: string | null;
  avatar?: string | null;
}
export interface Snapshot {
  confirmedReads?: Array<{ thread_key: string; read_seq: string }>;
  assistantComputers?: Array<{ id: string; name: string }>; room: Room; members: Member[]; messages: Message[]; cursor: string; mentionReadIds?: string[]; historicalMutationCursor?: string; historicalTailCursor?: string; deletedRootIds?: string[]; reads?: Array<{ thread_key: string; read_seq: string; following?: boolean; muted?: boolean; notification_scope?: 'all' | 'mentions' | null }>; othersRead?: Array<{ thread_key: string; read_seq: string }> }

export type ChatRequest = <T>(route: string, method?: string, data?: unknown, actorId?: string) => Promise<T>;

export interface ChatMe {
  actor: Actor;
  capabilities?: Record<string, number | boolean | undefined>;
  deviceId?: string | null;
  groupAssistantActorId?: string;
}

export const chatId = z.string().uuid();
export const chatOperationId = z.string().min(8).max(160).regex(/^[a-zA-Z0-9_.:-]+$/);
export const isGroupRoom = (room: Pick<Room, 'kind'>) => room.kind === 'group';
export const readChatMe = (request: ChatRequest) => request<ChatMe>('/me');
export const readChatActors = (request: ChatRequest) => request<Actor[]>('/actors');
export const groupAssistantId = (me: ChatMe) => me.capabilities?.groupAssistant === 1 && chatId.safeParse(me.groupAssistantActorId).success
  ? me.groupAssistantActorId! : null;
export const readChatRooms = (request: ChatRequest, after?: string, includeHidden = false) =>
  request<Room[]>(`/conversations?limit=100${includeHidden ? '&includeHidden=true' : ''}${after ? `&after=${after}` : ''}`);
export const readChatSnapshot = (request: ChatRequest, roomId: string) => request<Snapshot>(`/conversations/${roomId}/snapshot`);
export const readChatMessages = (request: ChatRequest, roomId: string, query: URLSearchParams) =>
  request<Message[]>(`/conversations/${roomId}/messages?${query}`);

const IDENTITY_TTL_MS = 60_000;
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

export const taskCardOf = (m: Message) => m.author.kind === 'bot' ? m.content.map(readBotGroupTaskCard).find(Boolean) ?? null : null;
export const liveTaskCardsOf = (m: Message) => m.author.kind === 'bot' ? readBotGroupLiveTaskCards(m.content) : [];
export const bodyBlocks = (m: Message) => m.content.filter(b => !readBotGroupProcessCard(b) && (b.namespace !== 'cindy.local-history' || b.data?.activity === true) && !readBotGroupQuoteCard(b)
  && !(m.author.kind === 'bot' && (readBotGroupTaskCard(b) || readBotGroupLiveTaskCard(b))));
const contentText = (m: Message, forModel: boolean) => m.deleted ? '（消息已删除）' : forModel && readBotGroupCapabilityNotice(m) ? '' : readImportedBotGroupRuntimeFailureCode(m) ? '' : bodyBlocks(m)
  .flatMap(b => b.type !== 'media' ? [b.text ?? b.fallback ?? ''] : forModel ? [b.text ?? b.fallback ?? `[附件: ${b.caption ?? '文件'}]`] : []).join('\n');
export const bodyText = (m: Message) => readBotGroupThreadShareCard(m) ? '' : stripBotGroupAttachmentLinks(contentText(m, true));
export const titleWords = (m?: Message) => {
  if (!m || m.deleted || m.origin === 'system') return '';
  const titled = normalizeBotGroupTopicTitle(m.title);
  if (titled) return titled;
  return m.content.filter(block => block.type === 'text').map(block => botGroupOwnWords(block.text ?? '')).join(' ').trim();
};

function titleMentionMembers(members: readonly Member[], labelOf: (member: Member, all: readonly Member[]) => string): BotGroupMentionMember[] {
  const list: BotGroupMentionMember[] = members.map(member => ({
    botId: member.id,
    name: member.kind === 'human' ? chatGroupHumanDisplayName(member) : labelOf(member, members),
    aliases: [member.name, chatGroupQualifiedMemberName(member, members)],
    displayName: member.displayName || member.name,
    nickname: member.nickname,
  }));
  list.push({ botId: 'cindy-assistant', name: BOT_GROUP_ASSISTANT_NAME });
  return list;
}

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

export const displayText = (m: Message) => contentText(m, false);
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
    supportsMemberAvatar: caps?.groupMemberAvatar === 1, supportsGroupAvatar: caps?.groupAvatar === 1, supportsMessageReaders: caps?.messageReaders === 1,
    supportsNotificationSettings: caps?.groupNotificationSettings === 1, supportsMemberInvites: caps?.groupMemberInvites === 1,
    supportsMemberMentionAll: caps?.groupMemberMentionAll === 1, supportsMentionAudiences: caps?.groupMentionAudiences === 1,
    supportsPersonalMentionHistory: caps?.personalMentionHistory === 1, independentReplies: caps?.independentReplies === 1,
    groupAssistant: groupAssistantId(me) !== null, supportsPublicAddress: caps?.groupPublicAddress === 1,
    supportsGroupThreadIndex: caps?.groupThreadIndex === 1,
    supportsBotReplyInThread: caps?.groupBotReplyInThread === 1,
    supportsTopicMode: caps?.groupTopicMode === 1,
    supportsMessageDelete: caps?.groupMessageDelete === 1,
    supportsOwnerTransferLeave: caps?.groupOwnerTransferLeave === 1,
    supportsDissolveHide: caps?.groupDissolveHide === 1,
    supportsSlowmode: caps?.groupSlowmode === 1,
    supportsTopicLock: caps?.groupTopicLock === 1,
    supportsTopicRename: caps?.groupTopicRename === 1,
    supportsJoinControl: caps?.groupJoinControl === 1,
  };
}

export function chatGroupAvatarUrl(room: Pick<Room, 'kind' | 'avatar'>, supported: boolean): string | null {
  return supported && room.kind === 'group' ? botGroupPictureUrl(room.avatar) : null;
}

export function chatGroupPublicAddress(room: Room, supported: boolean): string | null {
  const address = room.public_address;
  return supported && room.kind === 'group' && !room.archived && !room.dissolved_at
    && typeof address === 'string' && /^[a-z0-9][a-z0-9-]{1,22}[a-z0-9]$/.test(address) ? address : null;
}

interface GroupCapabilities {
  supportsListRemoval: boolean;
  supportsDissolve: boolean;
  supportsOwnerTransferLeave?: boolean;
  supportsDissolveHide?: boolean;
  supportsMemberAvatar: boolean;
  supportsGroupAvatar?: boolean;
  supportsMessageReaders: boolean;
  supportsNotificationSettings: boolean;
  supportsMemberInvites: boolean;
  supportsMemberMentionAll: boolean;
  supportsMentionAudiences: boolean;
  supportsPersonalMentionHistory: boolean;
  independentReplies: boolean;
  groupAssistant: boolean;
  supportsPublicAddress: boolean;
  supportsGroupThreadIndex?: boolean;
  supportsBotReplyInThread?: boolean;
  supportsTopicMode?: boolean;
  supportsMessageDelete?: boolean;
  supportsSlowmode?: boolean;
  supportsTopicLock?: boolean;
  supportsTopicRename?: boolean;
  supportsJoinControl?: boolean;
}

export function createChatGroupProjection(ports: {
  selfId(): string;
  assistantActorId(): string | null;
  selfDeviceId(): string | null;
  canChooseAssistantComputer(): boolean;
  supportsMessageDelete?(): boolean;
  supportsTopicLock?(): boolean;
  supportsTopicRename?(): boolean;
  roomChatMode?(roomId: string): BotGroupChatMode | undefined;
  localBot(actorId: string): Pick<BotGroupMemberView, 'avatar' | 'avatarColor' | 'status'> | undefined;
  botId(actorId: string): string | undefined;
  actorHome(actorId: string): string | null | undefined;
  attachmentName(block: Message['content'][number]): string;
  attachment(roomId: string, mediaId: string, name: string): BotGroupAttachment;
}) {
  const isAssistant = (m: { id: string; kind: string; assistant?: boolean }) =>
    m.kind === 'bot' && (m.assistant === true || m.id === ports.assistantActorId());
  const isCompanion = (m: { id: string; kind: string; assistant?: boolean }) => m.kind === 'bot' && !isAssistant(m);
  const normalizeAssistantRoster = (members: readonly Member[]) => {
    const assistantId = ports.assistantActorId();
    return assistantId && members.some(candidate => candidate.id === assistantId && candidate.assistant !== true)
      ? members.map(candidate => (candidate.id === assistantId ? { ...candidate, assistant: true } : candidate))
      : members;
  };
  const memberName = (m: Member, members: readonly Member[]) => isAssistant(m) ? BOT_GROUP_ASSISTANT_NAME : chatGroupMemberName(m, normalizeAssistantRoster(members), ports.selfId());
  const publicMemberName = (m: Member, members: readonly Member[]) => isAssistant(m) ? BOT_GROUP_ASSISTANT_NAME : chatGroupMemberName(m, normalizeAssistantRoster(members));
  const agentMemberName = (m: Member, members: readonly Member[]) => isAssistant(m) ? BOT_GROUP_ASSISTANT_NAME
    : chatGroupMemberName(m, normalizeAssistantRoster(members), ports.selfId(), { everyNamesake: true });
  function assistantNoticeOf(m: Message, members: readonly Member[]) {
    const author = members.find(member => member.id === m.authorId) ?? { id: m.authorId, kind: m.author.kind };
    return isAssistant(author) ? readBotGroupAssistantNotice(m) : null;
  }
  function shownMessages<T extends Message>(messages: T[], members: readonly Member[], assistantDeviceId?: string | null): T[] {
    const selfId = ports.selfId();
    return messages.filter(m => {
      const notice = assistantNoticeOf(m, members);
      if (!notice) return true;
      if (!isBotGroupAssistantNoticeHidden({ ...notice, reason: groupAssistantNoticeReason(notice, assistantDeviceId) }, selfId)) return true;
      return notice.requesterId === selfId && notice.reason === undefined && !ports.canChooseAssistantComputer();
    });
  }
  function shownSnapshot<T extends Snapshot>(s: T): T {
    const messages = shownMessages(s.messages, s.members, s.room.assistant_device_id ?? null);
    return messages.length === s.messages.length ? s : { ...s, messages };
  }
  function messageView(
    m: Message,
    members: Member[],
    ownerMembers: readonly Member[] = members,
    assistantDeviceId?: string | null,
    supportsMessageDelete = ports.supportsMessageDelete?.() === true,
    supportsTopicLock = ports.supportsTopicLock?.() === true,
    roomChatMode?: BotGroupChatMode,
    supportsTopicRename = ports.supportsTopicRename?.() === true,
  ): BotGroupMessageView {
    const selfId = ports.selfId();
    const selfDeviceId = ports.selfDeviceId();
    const selfMember = members.find(candidate => candidate.id === selfId);
    if (m.origin === 'system') {
      const joined = !m.deleted && m.threadRootId === null ? m.content.find(b => b.type === 'card' &&
        b.namespace === 'cindy.membership' && b.schemaRevision === 1 && b.data?.type === 'member.joined' &&
        chatId.safeParse(b.data.actorId).success && typeof b.data.displayName === 'string' && b.data.displayName.trim()) : undefined;
      const chatModeChange = !m.deleted && m.threadRootId === null ? readBotGroupChatModeChangeEvent(m) : null;
      return { id: m.id, sequence: Number(m.seq), serverSequence: m.seq, kind: 'notice', authorKind: 'system', isSelf: false,
        authorBotId: null, authorName: joined ? String(joined.data!.displayName) : (chatModeChange?.actorName ?? ''), content: displayText(m),
        threadRootId: m.threadRootId, replyCount: 0, reactions: [], mentions: { all: false, botIds: [] },
        ...(chatModeChange ? { chatModeChange } : {}),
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
    const assistantNotice = member && isAssistant(member) ? readBotGroupAssistantNotice(m) : null;
    const noticeReason = assistantNotice ? groupAssistantNoticeReason(assistantNotice, assistantDeviceId) : undefined;
    const spokeFor = (actorId: string | null | undefined, fallback?: string) => {
      const person = actorId ? members.find(candidate => candidate.id === actorId) : undefined;
      return person ? memberName(person, ownerMembers) : fallback?.trim() || '';
    };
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
      authorBotId: null, authorName: typeof legacy?.authorName === 'string' ? legacy.authorName : '',
      content: '', threadRootId: m.threadRootId, replyCount: 0, reactions: [], mentions: { all: false, botIds: [] },
      noticeCode: runtimeFailureCode === 'RUNTIME_TIMEOUT' ? 'member-timeout' : 'member-failed', runtimeFailureCode,
      planId: null, files: [], attachments: [], createdAt: Date.parse(m.createdAt) };
    const quote = m.deleted || planCard ? null : readBotGroupQuote(m.content);
    const task = m.deleted || planCard ? null : taskCardOf(m);
    const liveTaskCards = m.deleted || planCard ? [] : liveTaskCardsOf(m);
    const liveTaskOpenable = Boolean(
      member?.ownerActorId === selfId
      || (member && isAssistant(member) && m.actingFor?.actorId === selfId)
      || (m.authorId === selfId && m.maskAttribution),
    );
    const liveTasks = liveTaskCards.map(card => ({
      ...card,
      ...(liveTaskOpenable ? { openable: true } : {}),
      ...(!card.deviceId || card.deviceId === selfDeviceId ? { here: true } : {}),
    }));
    const rawProcess = !m.deleted && (m.author.kind === 'bot' || Boolean(m.maskAttribution))
      ? m.content.map(readBotGroupProcessCard).find(Boolean) ?? null : null;
    const process = rawProcess && !liveTaskOpenable && rawProcess.startedTasks
      ? (({ startedTasks: _omitted, ...rest }) => rest)(rawProcess)
      : rawProcess;
    const topicTitle = !m.deleted && m.threadRootId === null ? normalizeBotGroupTopicTitle(m.title) : null;
    const rawEntryMode = m.entryMode ?? m.entry_mode;
    const entryMode = m.threadRootId === null && (rawEntryMode === 'standard' || rawEntryMode === 'topic') ? rawEntryMode : undefined;
    const locked = m.threadRootId === null && m.locked === true;
    const rawLockedAt = m.lockedAt ?? m.locked_at;
    const rawLockedBy = m.lockedBy ?? m.locked_by;
    const lockedAt = locked && typeof rawLockedAt === 'string' && Number.isFinite(Date.parse(rawLockedAt)) ? Date.parse(rawLockedAt) : null;
    const lockedBy = locked && typeof rawLockedBy === 'string' && rawLockedBy.trim() ? rawLockedBy.trim() : null;
    const canDelete = canDeleteBotGroupMessage({
      supportsMessageDelete,
      viewerActorId: selfId,
      viewerRole: selfMember?.role ?? null,
      messageAuthorId: m.authorId,
      messageAuthorRole: member?.role ?? null,
      messageAuthorKind: m.author.kind === 'human' || m.author.kind === 'bot' || m.author.kind === 'integration' ? m.author.kind : null,
      messageOrigin: m.origin ?? null,
      deleted: m.deleted,
    });
    const revision = typeof m.revision === 'number' && Number.isSafeInteger(m.revision) && m.revision > 0 ? m.revision : 1;
    const canLock = canLockBotGroupTopic({
      supportsTopicLock,
      chatMode: roomChatMode,
      viewerRole: selfMember?.role ?? null,
      threadRootId: m.threadRootId,
      messageAuthorKind: m.author.kind === 'human' || m.author.kind === 'bot' || m.author.kind === 'integration' ? m.author.kind : null,
      messageOrigin: m.origin ?? null,
      deleted: m.deleted,
      locked,
    });
    const isSpecialCard = Boolean(planCard || readBotGroupThreadShareCard(m));
    const canRenameTopic = canRenameBotGroupTopic({
      supportsTopicRename,
      chatMode: roomChatMode,
      viewerActorId: selfId,
      viewerRole: selfMember?.role ?? null,
      threadRootId: m.threadRootId,
      messageAuthorId: m.authorId,
      messageAuthorKind: m.author.kind === 'human' || m.author.kind === 'bot' || m.author.kind === 'integration' ? m.author.kind : null,
      messageOrigin: m.origin ?? null,
      deleted: m.deleted,
      title: topicTitle,
      entryMode,
      isSpecialCard,
    });
    return { id: m.id, maskAttribution: m.maskAttribution, sequence: Number(m.seq), serverSequence: m.seq, deleted: m.deleted, revision, ...(!m.deleted && revision > 1 ? { edited: true } : {}), ...(canDelete ? { canDelete: true } : {}), ...(locked ? { locked: true, ...(lockedAt !== null ? { lockedAt } : {}), ...(lockedBy ? { lockedBy } : {}) } : {}), ...(canLock ? { canLock: true } : {}), ...(canRenameTopic ? { canRenameTopic: true } : {}), ...(entryMode ? { entryMode } : {}), kind: capabilityNoticeCode ? 'notice' : planCard ? 'plan' : 'message', ...(capabilityNoticeCode ? { capabilityNoticeCode } : {}), authorKind: legacy?.authorKind === 'system' ? 'system' : m.author.kind === 'human' ? 'user' : 'bot',
      isSelf: m.authorId === selfId, threadRootId: m.threadRootId, ...(topicTitle ? { title: topicTitle } : {}), replyCount: m.replyCount ?? 0, reactions: m.reactions ?? [], ...(quote ? { quote } : {}), ...(task ? { task } : {}), ...(process ? { process } : {}),
      ...(liveTasks.length ? { liveTask: liveTasks[0], liveTasks } : {}),
      authorBotId: ports.botId(m.authorId) ?? m.authorId, authorName: legacy?.authorKind === 'system' && typeof legacy.authorName === 'string' ? legacy.authorName
        : member ? memberName(member, ownerMembers) : m.author.name, content: displayText(m), pluginCard: readBotGroupPluginCard(m),
      mentions: { all: m.mentionAudience === 'humans' || m.mentionAudience === 'everyone', ...(m.mentionAudience === 'bots' || m.mentionAudience === 'everyone' ? { allBots: true } : {}), botIds: (m.mentions ?? []).map(actorId => ports.botId(actorId) ?? actorId) }, noticeCode: null, planId: typeof planCard?.data?.planId === 'string' ? planCard.data.planId : null, files: [], attachments: [], createdAt: Date.parse(m.createdAt) };
  }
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
    assistantDeviceId?: string | null, attachment = ports.attachment, supportsMessageDelete = ports.supportsMessageDelete?.() === true,
    supportsTopicLock = ports.supportsTopicLock?.() === true, roomChatMode = ports.roomChatMode?.(roomId),
    supportsTopicRename = ports.supportsTopicRename?.() === true): BotGroupMessageView[] {
    return messages.map(message => {
      const view = messageView(message, members, ownerMembers, assistantDeviceId, supportsMessageDelete, supportsTopicLock, roomChatMode, supportsTopicRename);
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

  function summary(s: Snapshot, direct: boolean, capabilities: GroupCapabilities, mainChat: readonly Message[] = []) {
    const { supportsListRemoval, supportsDissolve, supportsMemberAvatar, supportsMessageReaders, supportsNotificationSettings,
      supportsMemberInvites, supportsMemberMentionAll, supportsMentionAudiences, independentReplies, supportsPersonalMentionHistory, supportsPublicAddress } = capabilities;
    const supportsTopicMode = !direct && capabilities.supportsTopicMode === true;
    const supportsMessageDelete = !direct && capabilities.supportsMessageDelete === true;
    const supportsSlowmode = !direct && capabilities.supportsSlowmode === true;
    const supportsTopicLock = !direct && capabilities.supportsTopicLock === true;
    const supportsTopicRename = !direct && capabilities.supportsTopicRename === true;
    const supportsJoinControl = !direct && capabilities.supportsJoinControl === true;
    const supportsGroupAvatar = !direct && capabilities.supportsGroupAvatar === true;
    const publicAddress = direct ? null : chatGroupPublicAddress(s.room, supportsPublicAddress);
    const avatarUrl = chatGroupAvatarUrl(s.room, supportsGroupAvatar);
    const selfId = ports.selfId();
    const isOrgGroup = Boolean(s.room.org_id || s.room.org_name);
    const memberInvitePermission = resolveBotGroupMemberInvitePermission({
      memberInvitePermission: s.room.member_invite_permission,
      allowMemberInvites: s.room.allow_member_invites,
    });
    const botInvitePermission = resolveBotGroupBotInvitePermission({
      botInvitePermission: s.room.bot_invite_permission,
      isOrgGroup,
    });
    const joinScope: BotGroupJoinScope = s.room.join_scope === 'org_only' ? 'org_only' : 'any';
    const joinVerification: BotGroupJoinVerification = s.room.join_verification === 'external_approval'
      || s.room.join_verification === 'approval_required'
      || s.room.join_verification === 'closed'
      ? s.room.join_verification
      : 'open';
    const pendingJoinRequestCount = typeof s.room.pending_join_request_count === 'number'
      && Number.isSafeInteger(s.room.pending_join_request_count)
      && s.room.pending_join_request_count >= 0
      ? s.room.pending_join_request_count
      : undefined;
    const orgPolicyLocks = s.room.org_policy_locks && typeof s.room.org_policy_locks === 'object'
      ? s.room.org_policy_locks
      : undefined;
    const ownerMembers = direct ? [] : s.room.assistant === false ? s.members.filter(m => !isAssistant(m)) : s.members;
    const confirmedReads = s.confirmedReads ?? s.reads;
    const readByKey = s.reads ? new Map(s.reads.map(read => [read.thread_key, read])) : null;
    const unreadEvents: NonNullable<import('../../shared/botGroupChat').BotGroupSummary['unreadEvents']> = [];
    const unread = readByKey
      ? (s.room.archived || s.room.dissolved_at
          ? []
          : s.messages.filter(m => {
              if (m.deleted || m.origin === 'system' || m.origin === 'import' || m.authorId === selfId) return false;
              const read = readByKey.get(m.threadRootId ?? 'main');
              if (m.threadRootId && read?.muted) return false;
              if (BigInt(m.seq) <= BigInt(read?.read_seq ?? '0')) return false;
              const mentioned = isUnreadGroupMentionForSelf(m, selfId, s.mentionReadIds);
              const listed = !m.threadRootId || read?.following === true || mentioned;
              if (unreadEvents.length < 100) unreadEvents.push({ id: m.id, seq: m.seq, root: m.threadRootId ?? '', mentioned, listed });
              return listed;
            }))
      : null;
    const shown = (messages: readonly Message[]) => shownMessages([...messages], s.members, s.room.assistant_device_id ?? null);
    const last = botGroupListMessage(shown(s.messages)) ?? botGroupListMessage(shown(mainChat));
    const lastView = last ? messageView(last, s.members, ownerMembers) : null;
    const lastIsShare = !!last && !!readBotGroupThreadShareCard(last);
    const lastTask = last && lastView && !lastView.content.trim() ? botGroupListTaskTitle(last) : undefined;
    const mainRead = s.reads?.find(read => read.thread_key === 'main');

    return {
      conversationKind: direct ? 'direct' as const : 'group' as const,
      serverBacked: true, supportsPersonalMentionHistory: !direct && supportsPersonalMentionHistory,
      supportsGroupLeave: !direct, supportsDissolve: !direct && supportsDissolve, supportsListRemoval,
      supportsMemberAvatar: !direct && supportsMemberAvatar, ...(supportsGroupAvatar ? { supportsGroupAvatar: true } : {}),
      ...(avatarUrl ? { avatarUrl } : {}), ...(!direct && supportsMessageReaders ? { supportsMessageReaders: true } : {}),
      supportsNotificationSettings: !direct && supportsNotificationSettings,
      ...(!direct && supportsNotificationSettings && s.reads ? chatGroupNotificationPreference(s.room, mainRead) : {}),
      supportsMemberInvites: !direct && supportsMemberInvites, allowMemberInvites: !direct && s.room.allow_member_invites === true,
      supportsMemberMentionAll: !direct && supportsMemberMentionAll, allowMemberMentionAll: !direct && s.room.allow_member_mention_all === true,
      supportsMentionAudiences: !direct && supportsMentionAudiences, allowMentionAllBots: !direct && s.room.allow_mention_all_bots === true,
      ...(!direct && capabilities.supportsBotReplyInThread ? { supportsBotReplyInThread: true, botReplyInThread: s.room.bot_reply_in_thread === true } : {}),
      ...(supportsTopicMode ? {
        supportsTopicMode: true,
        chatMode: s.room.chat_mode ?? 'standard',
        topicPostPermission: s.room.topic_post_permission ?? 'all',
        ...(s.room.chat_mode_changed_seq ? { chatModeChangedSeq: s.room.chat_mode_changed_seq } : {}),
      } : {}),
      ...(supportsMessageDelete ? { supportsMessageDelete: true } : {}),
      ...(supportsSlowmode ? {
        supportsSlowmode: true,
        slowmodeSeconds: normalizeBotGroupSlowmodeSeconds(s.room.slowmode_seconds),
        topicPostSlowmodeSeconds: normalizeBotGroupSlowmodeSeconds(s.room.topic_post_slowmode_seconds),
      } : {}),
      ...(supportsTopicLock ? { supportsTopicLock: true } : {}),
      ...(supportsTopicRename ? { supportsTopicRename: true } : {}),
      ...(supportsJoinControl ? {
        supportsJoinControl: true,
        joinScope,
        joinVerification,
        memberInvitePermission,
        botInvitePermission,
        canInviteBots: !s.room.archived && !s.room.dissolved_at && chatGroupCanInviteBots(s.members, selfId, botInvitePermission),
        ...(pendingJoinRequestCount !== undefined ? { pendingJoinRequestCount } : {}),
        ...(orgPolicyLocks ? { orgPolicyLocks } : {}),
      } : {}),
      dissolvedAt: s.room.dissolved_at ?? null, archived: s.room.archived, selfActorId: selfId, topic: s.room.topic,
      description: s.room.description, revision: s.room.revision,
      canInvite: !direct && !s.room.archived && !s.room.dissolved_at && (!!publicAddress || !!chatGroupInvitationActor(s.members, selfId,
        supportsJoinControl
          ? memberInvitePermission
          : (supportsMemberInvites && s.room.kind === 'group' && s.room.allow_member_invites === true))),
      ...(publicAddress ? { publicAddress } : {}),
      ...(!direct && independentReplies ? { independentReplies: true } : {}),
      id: s.room.id, name: direct ? s.members.filter(m => m.state === 'joined' && m.id !== selfId)
        .map(member => memberName(member, [])).join(', ') || s.room.name : s.room.name,
      ...(!direct && s.room.org_name ? { orgName: s.room.org_name } : {}),
      ...(!direct && s.room.external === true ? { external: true } : {}),
      replyMode: s.room.response_mode, speakingMode: s.room.speaking_mode,
      members: s.members.filter(m => m.state === 'joined').map(m => {
        if (isAssistant(m)) return { botId: m.id, actorId: m.id, actorKind: 'bot' as const, assistant: true, isSelf: false, role: m.role,
          nickname: null, displayName: BOT_GROUP_ASSISTANT_NAME, isOwned: false, avatarUrl: null, name: BOT_GROUP_ASSISTANT_NAME,
          avatar: BOT_GROUP_ASSISTANT_AVATAR, avatarColor: 'violet', status: 'active' as const };
        const p = ports.localBot(m.id);
        return { botId: ports.botId(m.id) ?? m.id, actorId: m.id, actorKind: m.kind, isSelf: m.id === selfId,
          role: m.role, nickname: m.nickname, groupAvatar: m.groupAvatar ?? null, defaultAvatarUrl: m.defaultAvatarUrl ?? null,
          displayName: m.displayName ?? m.name,
          ...(m.orgName ? { orgName: m.orgName } : {}),
          ...(m.department ? { department: m.department } : {}),
          ...(m.departmentPath ? { departmentPath: m.departmentPath } : {}),
          ...(m.external === true ? { external: true } : {}),
          ...(m.showOrgName === true ? { showOrgName: true } : {}),
          ownerActorId: m.ownerActorId, ownerName: m.kind === 'bot' && !direct ? chatGroupOwnerName(m, ownerMembers) : m.ownerName,
          isOwned: m.ownerActorId === selfId, guestAccess: m.guestAccess, accessRevision: m.accessRevision,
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
        preview: lastIsShare ? '' : notificationPreview(lastTask ?? (botGroupMessageHeadline({ title: lastView.title, content: botGroupMessageSummaryText(lastView) }) || chatMediaNames(last, ports.attachmentName)), 80), createdAt: lastView.createdAt, ...(lastIsShare ? { threadShare: true } : {}),
        ...(lastTask !== undefined ? { task: true } : {}),
      } : null,
      lastReplyAt: s.messages.reduce((latest, m) => !m.deleted && m.origin !== 'system' && m.authorId !== selfId
        ? Math.max(latest, Date.parse(m.createdAt)) : latest, 0),
      incomingMessageTimes: incomingMessageTimes(s.messages, s.members),
      ...(unreadEvents.length >= 100 ? { unreadEventsTruncated: true } : {}),
      ...(confirmedReads?.length ? { unreadReadPositions: confirmedReads.map(read => ({
        root: read.thread_key === 'main' ? '' : read.thread_key, seq: read.read_seq,
      })) } : {}),
      ...(unreadEvents.length > 0 && unreadEvents.length < 100 ? { unreadEvents } : {}),
      ...(unread ? { serverUnread: { count: Math.min(99, unread.length), mentioned: unread.some(m => isUnreadGroupMentionForSelf(m, selfId, s.mentionReadIds)) } } : {}),
      createdAt: Date.parse(s.room.created_at), updatedAt: Date.parse(s.room.updated_at ?? s.room.created_at),
    };
  }
  return { isAssistant, isCompanion, memberName, publicMemberName, agentMemberName, messageView, messageViews, shownMessages, shownSnapshot, summary, readPosition };
}

export function projectThreadShare(card: { messageId: string; threadRootId: string }, sources: ReadonlyMap<string, Message | null>,
  views: ReadonlyMap<string, BotGroupMessageView>, sharerId?: string, version?: number): BotGroupThreadShareView {
  const source = sources.get(card.messageId);
  const resolved = source && source.threadRootId === card.threadRootId ? views.get(source.id) : undefined;
  return source && resolved ? {
    ...card, status: 'available', authorKind: resolved.authorKind, authorBotId: resolved.authorBotId, authorName: resolved.authorName,
    sharedByAuthor: source.authorId === sharerId, content: resolved.content, pluginCard: resolved.pluginCard, attachments: resolved.attachments,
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
  allowMentionAllBots: z.boolean().optional(), allowMemberMentionAll: z.boolean().optional(), allowMemberInvites: z.boolean().optional(), botReplyInThread: z.boolean().optional(),
  chatMode: z.enum(['standard', 'topic']).optional(), topicPostPermission: z.enum(['all', 'managers']).optional(),
  slowmodeSeconds: z.number().int().min(0).max(BOT_GROUP_SLOWMODE_MAX_SECONDS).optional(),
  topicPostSlowmodeSeconds: z.number().int().min(0).max(BOT_GROUP_SLOWMODE_MAX_SECONDS).optional(),
  joinScope: z.enum(['any', 'org_only']).optional(),
  joinVerification: z.enum(['open', 'external_approval', 'approval_required', 'closed']).optional(),
  memberInvitePermission: z.enum(['managers_only', 'org_members', 'all_members']).optional(),
  botInvitePermission: z.enum(['managers_only', 'org_members', 'all_members']).optional(),
  disablePublicAddress: z.boolean().optional(),
  organizerBotId: z.string().nullable().optional(), expectedRevision: z.number().int().positive().optional(),
  projectDir: z.string().max(4096).nullable().optional(), autoContinue: z.boolean().optional(),
  repository: z.string().trim().max(600).nullable().optional(),
});

const actorAction = z.object({ actorId: chatId });
export const groupActionInput = z.discriminatedUnion('type', [
  z.object({ type: z.literal('read'), messageId: chatId, readSeq: z.string().regex(/^\d{1,30}$/).optional(), conversationKind: z.literal('direct').optional(), failureReadAt: z.number().int().nonnegative().optional() }).strict(),
  z.object({ type: z.literal('assistantDevice'), deviceId: z.string().min(1).max(200) }).strict(),
  z.object({ type: z.literal('cancelAssistantDeviceWait'), executionId: chatId }).strict(),
  z.object({ type: z.literal('notifications'), mode: z.enum(['all', 'mentions', 'none']) }).strict(),
  z.object({ type: z.literal('update'), name: z.string().trim().min(1).max(BOT_GROUP_NAME_MAX_CHARS),
    topic: z.string().max(250), description: z.string().max(2000), responseMode: z.enum(['all', 'mentioned']).optional(),
    speakingMode: z.enum(['auto', 'sequential']).optional(), allowMentionAllBots: z.boolean().optional(),
    allowMemberMentionAll: z.boolean().optional(), allowMemberInvites: z.boolean().optional(), botReplyInThread: z.boolean().optional(),
    chatMode: z.enum(['standard', 'topic']).optional(), topicPostPermission: z.enum(['all', 'managers']).optional(),
    slowmodeSeconds: z.number().int().min(0).max(BOT_GROUP_SLOWMODE_MAX_SECONDS).optional(),
    topicPostSlowmodeSeconds: z.number().int().min(0).max(BOT_GROUP_SLOWMODE_MAX_SECONDS).optional(),
    joinScope: z.enum(['any', 'org_only']).optional(),
    joinVerification: z.enum(['open', 'external_approval', 'approval_required', 'closed']).optional(),
    memberInvitePermission: z.enum(['managers_only', 'org_members', 'all_members']).optional(),
    botInvitePermission: z.enum(['managers_only', 'org_members', 'all_members']).optional(),
    disablePublicAddress: z.boolean().optional(),
    assistant: z.boolean().optional(), expectedRevision: z.number().int().positive() }).strict(),
  z.object({ type: z.literal('deleteMessage'), messageId: chatId }).strict(),
  z.object({ type: z.literal('lockTopic'), messageId: chatId, locked: z.boolean() }).strict(),
  z.object({ type: z.literal('renameTopic'), messageId: chatId, title: z.string().max(400) }).strict(),
  z.object({
    type: z.literal('listJoinRequests'),
    status: z.literal('pending').optional(),
    before: z.string().max(128).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }).strict(),
  z.object({ type: z.literal('withdrawJoinRequest') }).strict(),
  z.object({
    type: z.literal('decideJoinRequest'),
    requestId: chatId,
    decision: z.enum(['approve', 'reject', 'reject_and_ban']),
    reason: z.string().max(BOT_GROUP_JOIN_REQUEST_REASON_MAX_CHARS).optional(),
  }).strict(),
  actorAction.extend({ type: z.literal('avatar'), avatar: z.discriminatedUnion('type', [
    z.object({ type: z.literal('keep') }).strict(), z.object({ type: z.literal('reset') }).strict(),
    z.object({ type: z.literal('set'), data: z.instanceof(Uint8Array), mimeType: z.string() }).strict(),
  ]) }).strict(),
  z.object({ type: z.literal('groupAvatar'), avatar: z.discriminatedUnion('type', [
    z.object({ type: z.literal('reset') }).strict(),
    z.object({ type: z.literal('set'), data: z.instanceof(Uint8Array), mimeType: z.string() }).strict(),
  ]) }).strict(),
  actorAction.extend({ type: z.literal('nickname'), nickname: z.string().trim().max(BOT_GROUP_NAME_MAX_CHARS).nullable() }).strict(),
  actorAction.extend({ type: z.literal('member'), action: z.enum(['invite', 'leave', 'remove', 'ban', 'unban', 'role']),
    role: z.enum(['admin', 'member']).optional(),
    transferToActorId: chatId.optional() }).strict(),
  actorAction.extend({ type: z.literal('transfer') }).strict(),
  actorAction.extend({ type: z.literal('botAccess'), access: z.enum(['none', 'chat', 'tools']),
    expectedRevision: z.number().int().positive() }).strict(),
  z.object({ type: z.literal('hide') }).strict(),
  z.object({ type: z.literal('dissolve'), expectedRevision: z.number().int().positive() }).strict(),
  z.object({ type: z.literal('archive'), archived: z.boolean(), expectedRevision: z.number().int().positive() }).strict(),
  z.object({ type: z.literal('retryAttachment'), mediaId: chatId, name: z.string().max(500).optional() }).strict(),
]);

type GroupAction = Exclude<z.infer<typeof groupActionInput>,
  { type: 'assistantDevice' | 'cancelAssistantDeviceWait' | 'avatar' | 'groupAvatar' | 'hide' | 'retryAttachment' }>;
type GroupUpdate = z.infer<typeof groupUpdateInput>;
type ManageCapabilities = Pick<GroupCapabilities, 'supportsDissolve' | 'supportsOwnerTransferLeave' | 'supportsDissolveHide' |
  'supportsNotificationSettings' | 'supportsMemberInvites' | 'supportsMemberMentionAll' | 'supportsMentionAudiences' |
  'groupAssistant' | 'supportsBotReplyInThread' | 'supportsTopicMode' | 'supportsMessageDelete' | 'supportsSlowmode' | 'supportsTopicLock' | 'supportsTopicRename' |
  'supportsJoinControl'>;

function checkSettings(settings: Pick<GroupUpdate, 'allowMemberInvites' | 'allowMemberMentionAll' | 'allowMentionAllBots' | 'botReplyInThread' | 'chatMode' | 'topicPostPermission' | 'slowmodeSeconds' | 'topicPostSlowmodeSeconds' | 'joinScope' | 'joinVerification' | 'memberInvitePermission' | 'botInvitePermission' | 'disablePublicAddress'>,
  capabilities: ManageCapabilities): void {
  if ((settings.allowMemberInvites !== undefined && !capabilities.supportsMemberInvites)
    || (settings.botReplyInThread !== undefined && !capabilities.supportsBotReplyInThread)
    || (settings.allowMemberMentionAll !== undefined && !capabilities.supportsMemberMentionAll)
    || (settings.allowMentionAllBots !== undefined && !capabilities.supportsMentionAudiences)
    || ((settings.chatMode !== undefined || settings.topicPostPermission !== undefined) && !capabilities.supportsTopicMode)
    || ((settings.slowmodeSeconds !== undefined || settings.topicPostSlowmodeSeconds !== undefined) && !capabilities.supportsSlowmode)
    || ((settings.joinScope !== undefined || settings.joinVerification !== undefined || settings.memberInvitePermission !== undefined
      || settings.botInvitePermission !== undefined || settings.disablePublicAddress !== undefined) && !capabilities.supportsJoinControl)) throw new Error('CHAT_UNAVAILABLE');
}

const joinRequestItemSchema = z.object({
  id: chatId,
  groupId: chatId.optional(),
  status: z.enum(['pending', 'approved', 'rejected', 'withdrawn', 'expired']),
  actorId: chatId,
  displayName: z.string(),
  avatarUrl: z.string().nullable().optional(),
  orgName: z.string().nullable().optional(),
  department: z.string().nullable().optional(),
  external: z.boolean().optional(),
  sourceKind: z.enum(['invite_link', 'public_address']).optional(),
  inviterName: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  createdAt: z.string(),
  expiresAt: z.string().nullable().optional(),
});

const joinRequestPageSchema = z.object({
  requests: z.array(joinRequestItemSchema),
  hasMore: z.boolean().optional(),
  nextBefore: z.string().nullable().optional(),
});

function parseJoinRequestPage(room: string, value: unknown): ChatJoinRequestPage {
  const parsed = joinRequestPageSchema.safeParse(value);
  if (!parsed.success) throw new Error('CHAT_RESPONSE_INVALID');
  const requests: ChatJoinRequestItem[] = parsed.data.requests.map(item => ({
    id: item.id,
    groupId: item.groupId ?? room,
    status: item.status,
    actorId: item.actorId,
    displayName: item.displayName,
    ...(item.avatarUrl !== undefined ? { avatarUrl: item.avatarUrl } : {}),
    ...(item.orgName !== undefined ? { orgName: item.orgName } : {}),
    ...(item.department !== undefined ? { department: item.department } : {}),
    ...(item.external === true ? { external: true } : {}),
    sourceKind: item.sourceKind ?? 'invite_link',
    ...(item.inviterName !== undefined ? { inviterName: item.inviterName } : {}),
    ...(item.note !== undefined ? { note: item.note } : {}),
    createdAt: item.createdAt,
    ...(item.expiresAt !== undefined ? { expiresAt: item.expiresAt } : {}),
  }));
  return {
    requests,
    hasMore: parsed.data.hasMore === true,
    nextBefore: parsed.data.nextBefore ?? null,
  };
}

export async function setGroupAvatar(
  request: ChatRequest, room: string, expectedRevision: number, avatar: string | null, actor: string | undefined,
) {
  await request(`/conversations/${room}`, 'PATCH', { operationId: randomUUID(), expectedRevision, avatar }, actor);
}

export function createChatGroupManagement(ports: {
  request: ChatRequest;
  snapshot(roomId: string): Promise<Snapshot>;
  recentSnapshot(roomId: string): Promise<Snapshot>;
  cachedSnapshot(roomId: string): Snapshot | undefined;
  cachedMainMessageSeq?(roomId: string, messageId: string): string | undefined;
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
          allowMemberInvites: input.allowMemberInvites, botReplyInThread: input.botReplyInThread, chatMode: input.chatMode,
          topicPostPermission: input.topicPostPermission,
          slowmodeSeconds: input.slowmodeSeconds,
          topicPostSlowmodeSeconds: input.topicPostSlowmodeSeconds,
          joinScope: input.joinScope,
          joinVerification: input.joinVerification,
          memberInvitePermission: input.memberInvitePermission,
          botInvitePermission: input.botInvitePermission,
          disablePublicAddress: input.disablePublicAddress,
          project,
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
      for (const member of s.members.filter(m => !input.addOnly && m.kind === 'bot' && !m.assistant
        && m.id !== assistantId && m.state === 'joined' && !selected.includes(m.id))) {
        await request(`/conversations/${room}/members`, 'POST', { operationId: randomUUID(), actorId: member.id, action: 'remove' }, manager(s));
      }
      for (const actorId of selected.filter(bot => !s.members.some(m => m.id === bot && m.state === 'joined'))) {
        await request(`/conversations/${room}/members`, 'POST', { operationId: randomUUID(), actorId, action: 'invite' }, manager(s));
      }
    },
    async setGroupAvatar(room: string, avatar: string | null) {
      const s = await ports.snapshot(room);
      await setGroupAvatar(request, room, s.room.revision, avatar, manager(s));
    },
    async delete(room: string, s: Snapshot) {
      const self = ports.selfId();
      if (s.members.some(m => m.ownerActorId === self && m.role === 'owner')) {
        await request(`/conversations/${room}`, 'PATCH', { operationId: randomUUID(), expectedRevision: s.room.revision, archived: true }, manager(s));
      } else {
        await request(`/conversations/${room}/members`, 'POST', { operationId: randomUUID(), actorId: self, action: 'leave' });
      }
    },
    async manage(room: string, action: GroupAction): Promise<unknown> {
      const route = `/conversations/${room}`;
      const capabilities = ports.capabilities();
      if (action.type === 'read') {
        const cached = ports.cachedSnapshot(room);
        const s = cached ?? await ports.recentSnapshot(room);
        if (!s.reads) return;
        let seq: string;
        const known = s.messages.find(m => m.id === action.messageId);
        if (known) {
          if (known.threadRootId) throw new Error('MAIN_MESSAGE_REQUIRED');
          seq = known.seq;
        } else {
          const cachedSeq = ports.cachedMainMessageSeq?.(room, action.messageId);
          if (cachedSeq) {
            seq = cachedSeq;
          } else {
            const message = await request<Message>(`${route}/messages/${action.messageId}`);
            if (message.threadRootId) throw new Error('MAIN_MESSAGE_REQUIRED');
            seq = message.seq;
          }
        }
        const read = s.reads.find(entry => entry.thread_key === 'main')?.read_seq ?? '0';
        if (BigInt(seq) > BigInt(read)) await ports.writeReadState(room, {
          operationId: `read-main:${room}:${seq}`, readSeq: seq,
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
        return z.object({
          revision: z.number().int().positive(),
          dissolvedAt: z.string().refine(value => Number.isFinite(Date.parse(value))),
          dissolvedBy: chatId,
          listState: z.unknown().optional(),
        }).parse(await request(`${route}/dissolve`, 'POST', {
          operationId: randomUUID(),
          expectedRevision: action.expectedRevision,
          ...(capabilities.supportsDissolveHide ? { hideFromList: true } : {}),
        }, owner.id));
      }
      if (action.type === 'deleteMessage') {
        if (!capabilities.supportsMessageDelete) throw new Error('CHAT_UNAVAILABLE');
        const s = await ports.recentSnapshot(room);
        const targetMessage = s.messages.find(message => message.id === action.messageId)
          ?? await request<Message>(`${route}/messages/${action.messageId}`);
        const self = ports.selfId();
        const selfMember = s.members.find(member => member.id === self);
        const authorMember = s.members.find(member => member.id === targetMessage.authorId);
        if (!canDeleteBotGroupMessage({
          supportsMessageDelete: true,
          viewerActorId: self,
          viewerRole: selfMember?.role ?? null,
          messageAuthorId: targetMessage.authorId,
          messageAuthorRole: authorMember?.role ?? null,
          messageAuthorKind: targetMessage.author.kind === 'human' || targetMessage.author.kind === 'bot' || targetMessage.author.kind === 'integration' ? targetMessage.author.kind : null,
          messageOrigin: targetMessage.origin ?? null,
          deleted: targetMessage.deleted,
        })) throw new Error('MESSAGE_DELETE_FORBIDDEN');
        const actorId = targetMessage.authorId === self ? undefined : manager(s);
        await request(`${route}/messages/${action.messageId}`, 'DELETE', { operationId: randomUUID() }, actorId);
        return;
      }
      if (action.type === 'lockTopic') {
        if (!capabilities.supportsTopicLock) throw new Error('CHAT_UNAVAILABLE');
        const s = await ports.recentSnapshot(room);
        const targetMessage = s.messages.find(message => message.id === action.messageId)
          ?? await request<Message>(`${route}/messages/${action.messageId}`);
        const self = ports.selfId();
        const selfMember = s.members.find(member => member.id === self);
        if (!canLockBotGroupTopic({
          supportsTopicLock: true,
          chatMode: s.room.chat_mode ?? 'standard',
          viewerRole: selfMember?.role ?? null,
          threadRootId: targetMessage.threadRootId,
          messageAuthorKind: targetMessage.author.kind === 'human' || targetMessage.author.kind === 'bot' || targetMessage.author.kind === 'integration' ? targetMessage.author.kind : null,
          messageOrigin: targetMessage.origin ?? null,
          deleted: targetMessage.deleted,
          locked: targetMessage.locked === true,
        })) throw new Error('TOPIC_LOCK_FORBIDDEN');
        await request(`${route}/messages/${action.messageId}/lock`, 'PATCH', {
          operationId: randomUUID(),
          locked: action.locked,
        }, manager(s));
        return;
      }
      if (action.type === 'renameTopic') {
        if (!capabilities.supportsTopicRename) throw new Error('CHAT_UNAVAILABLE');
        const nextTitle = normalizeBotGroupTopicTitle(action.title);
        if (!nextTitle) throw new Error('TOPIC_TITLE_REQUIRED');
        const s = await ports.recentSnapshot(room);
        const targetMessage = s.messages.find(message => message.id === action.messageId)
          ?? await request<Message>(`${route}/messages/${action.messageId}`);
        const self = ports.selfId();
        const selfMember = s.members.find(member => member.id === self);
        const rawEntryMode = targetMessage.entryMode ?? targetMessage.entry_mode;
        const entryMode = targetMessage.threadRootId === null && (rawEntryMode === 'standard' || rawEntryMode === 'topic') ? rawEntryMode : undefined;
        const isSpecialCard = Boolean(
          targetMessage.content.find(block => block.namespace === 'cindy.plan')
          || readBotGroupThreadShareCard(targetMessage),
        );
        if (!canRenameBotGroupTopic({
          supportsTopicRename: true,
          chatMode: s.room.chat_mode ?? 'standard',
          viewerActorId: self,
          viewerRole: selfMember?.role ?? null,
          threadRootId: targetMessage.threadRootId,
          messageAuthorId: targetMessage.authorId,
          messageAuthorKind: targetMessage.author.kind === 'human' || targetMessage.author.kind === 'bot' || targetMessage.author.kind === 'integration' ? targetMessage.author.kind : null,
          messageOrigin: targetMessage.origin ?? null,
          deleted: targetMessage.deleted,
          title: targetMessage.title,
          entryMode,
          isSpecialCard,
        })) throw new Error('TOPIC_RENAME_FORBIDDEN');
        const actorId = targetMessage.authorId === self ? undefined : manager(s);
        await request(`${route}/messages/${action.messageId}/title`, 'PATCH', {
          operationId: randomUUID(),
          title: nextTitle,
        }, actorId);
        return;
      }
      if (action.type === 'listJoinRequests') {
        if (!capabilities.supportsJoinControl) throw new Error('CHAT_UNAVAILABLE');
        const s = await ports.recentSnapshot(room);
        const actorId = manager(s);
        if (!actorId) throw new Error('ROLE_REQUIRED');
        const query = new URLSearchParams();
        query.set('status', action.status ?? 'pending');
        if (action.before) query.set('before', action.before);
        if (action.limit !== undefined) query.set('limit', String(action.limit));
        const raw = await request<unknown>(`${route}/join-requests?${query}`, 'GET', undefined, actorId);
        return { joinRequests: parseJoinRequestPage(room, raw) };
      }
      if (action.type === 'withdrawJoinRequest') {
        if (!capabilities.supportsJoinControl) throw new Error('CHAT_UNAVAILABLE');
        return await request(`${route}/join-requests/mine`, 'DELETE', { operationId: randomUUID() });
      }
      if (action.type === 'decideJoinRequest') {
        if (!capabilities.supportsJoinControl) throw new Error('CHAT_UNAVAILABLE');
        const s = await ports.recentSnapshot(room);
        const actorId = manager(s);
        if (!actorId) throw new Error('ROLE_REQUIRED');
        const reason = normalizeBotGroupJoinNote(action.reason, BOT_GROUP_JOIN_REQUEST_REASON_MAX_CHARS);
        return await request(`${route}/join-requests/${action.requestId}/decide`, 'POST', {
          operationId: randomUUID(),
          decision: action.decision,
          ...(reason ? { reason } : {}),
        }, actorId);
      }
      if (action.type === 'update') {
        checkSettings(action, capabilities);
        if (action.assistant !== undefined && !capabilities.groupAssistant) throw new Error('CHAT_UNAVAILABLE');
      }
      if (action.type === 'member' && action.action === 'leave' && action.transferToActorId) {
        const self = ports.selfId();
        if (action.actorId !== self) throw new Error('ACTOR_NOT_OWNED');
        const s = await ports.snapshot(room);
        const selfMember = s.members.find(member => member.state === 'joined' && member.id === self);
        const selfIsOwner = s.members.some(member => member.state === 'joined' && member.role === 'owner' && (member.id === self || member.ownerActorId === self));
        const hasOtherOwner = s.members.some(member => member.state === 'joined' && member.role === 'owner' && member.id !== self && member.ownerActorId !== self);
        if (selfIsOwner && !hasOtherOwner) {
          const recipient = s.members.find(member => member.id === action.transferToActorId && member.state === 'joined');
          if (!recipient) throw new Error('MEMBER_NOT_FOUND');
          if (recipient.kind !== 'human') throw new Error('HUMAN_OWNER_REQUIRED');
          if (capabilities.supportsOwnerTransferLeave && selfMember?.role === 'owner') {
            await request(`${route}/members`, 'POST', {
              operationId: randomUUID(),
              actorId: action.actorId,
              action: 'leave',
              transferOwnerTo: action.transferToActorId,
            });
            return;
          }
          await request(`${route}/transfer`, 'POST', { operationId: randomUUID(), actorId: action.transferToActorId }, manager(s));
        }
        const leaveOpId = randomUUID();
        try {
          await request(`${route}/members`, 'POST', { operationId: leaveOpId, actorId: action.actorId, action: 'leave' });
        } catch (error) {
          const status = (error as { status?: number } | null)?.status;
          if (typeof status === 'number' && status >= 400 && status < 500) throw error;
          await request(`${route}/members`, 'POST', { operationId: leaveOpId, actorId: action.actorId, action: 'leave' });
        }
        return;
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
      const ownCompanion = action.type === 'member' && action.action === 'remove'
        ? chatGroupOwnCompanionRemoval(s.members, ports.selfId(), action.actorId, ports.assistantActorId()) : undefined;
      const actorId = ownCompanion?.id ?? (asManager ? manager(s) : undefined);
      return await request(`${route}${suffix}`, patch ? 'PATCH' : 'POST', {
        operationId: randomUUID(),
        ...payload,
        ...(ownCompanion ? { action: 'leave' } : {}),
      }, actorId);
    },
  };
}

export function isStandaloneGroupTopicRoot(message: Message): boolean {
  return !message.threadRootId
    && !message.deleted
    && message.origin !== 'system'
    && message.origin !== 'integration'
    && !readBotGroupThreadShareCard(message)
    && !message.content.some(block =>
      block.type === 'card'
      && (block.namespace === 'cindy.plan'
        || block.namespace === 'cindy.group-notice'
        || block.namespace === 'cindy.local-history'),
    );
}

export function hasGroupThreadReplyHydrationHint(params: {
  rootId: string;
  rootSeq?: string;
  followedRootIds: ReadonlySet<string>;
  mentionRootIds?: ReadonlySet<string>;
  readSeqByRoot: ReadonlyMap<string, bigint>;
  priorityRootIds: ReadonlySet<string>;
}): boolean {
  if (params.mentionRootIds?.has(params.rootId) || params.followedRootIds.has(params.rootId)) {
    return true;
  }
  return params.rootSeq !== undefined
    ? (params.readSeqByRoot.get(params.rootId) ?? 0n) > BigInt(params.rootSeq)
    : params.priorityRootIds.has(params.rootId);
}

export function resolveGroupThreadSummaryLocked(
  root: Pick<Message, 'locked'> | undefined,
  cachedLocked: boolean | undefined,
): boolean | undefined {
  return root ? Boolean(root.locked) : cachedLocked;
}
