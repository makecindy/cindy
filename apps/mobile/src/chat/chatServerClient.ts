import { botGroupMentionAudience } from '@cindy/maker-shared/botGroupMentions';
import { BOT_GROUP_PERSONAL_REPLIES_ENABLED, chatGroupNotificationPreference, botGroupStopRunEpoch, canStopBotGroupWork, canStopBotGroupPlan } from '@cindy/maker-shared/botGroupChat';
import { readBotGroupProcessCard, type BotGroupMention } from '@cindy/maker-shared/botGroupChat';
import type { ChatMaskAction, ChatMaskState, ChatMaskMention, ChatGroupNotificationMode } from '@cindy/maker-shared/botGroupChat';
import { teammateChatActivity, type TeammateActivity } from '@cindy/maker-shared/teammate-status';
import { inferBotTemplatePresetId } from '@cindy/maker-shared/bot-template-preset';
import { parseChatInvitationShareId, parseChatInvitationToken, parseGroupPublicAddress } from '@cindy/device-link';
import type { ChatInviteShares } from './chatInviteShare';
import { createConversationListState } from '@cindy/maker-shared/chatConversationList';
import type { ChatHistory, ChatHistoryBatch } from '@cindy/maker-shared/chat-history';
import { GROUP_READING_PAGE_SIZE } from '@cindy/maker-shared/bot-group-unread-window';
import { isBotGroupAssistantDeviceWait, isBotGroupAssistantNoticeHidden, isBotGroupAssistantWaitPrivate, type BotGroupAssistantDeviceWait, BOT_GROUP_ASSISTANT_AVATAR, readBotGroupAssistantNotice, groupAssistantNoticeCode, groupAssistantNoticeReason, readBotGroupCapabilityNotice, botGroupMessageSummaryText, botGroupQuoteFromMessage, buildBotGroupQuoteCard, readBotGroupExecutionFailure, readBotGroupLiveTaskCard, readBotGroupQuote, readBotGroupQuoteCard, readBotGroupTaskCard, readImportedBotGroupRuntimeFailureCode, type BotGroupAttachment, type BotGroupMemberView, type BotGroupMessageView, type BotGroupRemoteChatData } from '@cindy/maker-shared/botGroupChat';
import { chatGroupMemberName as memberName, chatGroupOwnerName, botGroupActivityAt, botGroupListMessage, botGroupListTaskTitle, botGroupExecutionFailureBatches, projectBotGroupExecutionFailures, extractBotGroupThreadCodeRefsFromMessages, describeBotGroupThreadRootFallback, type BotGroupThreadFilter } from '@cindy/maker-shared/botGroupPresentation';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
// The app's `@/i18n` sets up this default instance; importing it here would pull React bindings into a plain client.
import i18next from 'i18next';
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from '@/i18n/locale';
import { mobileMarkdownPreviewText } from '@/session/messageMarkdown';
import { buildBotGroupThreadShareCard, botGroupThreadMutationSignature, botGroupThreadReadSignature, botGroupThreadShareOperationId, readBotGroupThreadShareCard, type BotGroupThreadShareView, type BotGroupThreadSummary } from '@cindy/maker-shared/botGroupChat';
import type { RemoteSerializedAttachment } from '@/session/types';
import type { BotGroupPlanView } from '@cindy/maker-shared/botGroupChat';
import { noteChatServerMediaAuthorized } from './chatServerMediaCache';


/** Maximum older pages fetched while re-syncing a previously scrolled room; preserves `before` for manual scrollback. */
export const CHAT_LOAD_MAX_BACKFILL_PAGES = 4;

/** A Chat Server attachment read; `thumbnail` marks the bounded timeline rendition of an image. */
export type ChatServerMedia = BotGroupAttachment & { thumbnail?: true };
export interface ChatServerMediaOptions { thumbnail?: boolean }
export type ResolveChatServerMedia = (id: string, signal?: AbortSignal, options?: ChatServerMediaOptions) => Promise<ChatServerMedia>;
export interface MobileChatInviteMemberAvatar { avatar: string | null; initial: string }

/** Preview-only fields are optional for older Chat Servers. Never infer count from an avatar. */
export interface MobileChatInvitePreview {
  groupId: string; name: string; joined: boolean;
  /** Who created a personal invitation; absent for a group's public address. */
  inviterName?: string;
  /** Set when the link is the group's own public address rather than someone's invitation. */
  publicAddress?: string;
  expiresAt?: string | null; reusable?: boolean;
  avatar?: string | null; memberCount?: number;
  /** At most five joined members in server order; not the total member count. */
  memberAvatars?: MobileChatInviteMemberAvatar[];
}
function invitationToken(link: string) {
  const token = parseChatInvitationToken(link);
  if (!token) throw new Error('INVALID_INVITATION_LINK');
  return token;
}
function invitationPreview(value: MobileChatInvitePreview): MobileChatInvitePreview {
  if (!value || typeof value.name !== 'string' || (typeof value.inviterName !== 'string' && !value.publicAddress) || typeof value.joined !== 'boolean'
    || (value.expiresAt !== undefined && value.expiresAt !== null && (typeof value.expiresAt !== 'string' || !Number.isFinite(Date.parse(value.expiresAt))))
    || (value.reusable !== undefined && typeof value.reusable !== 'boolean')
    || (value.expiresAt === null && value.reusable !== true)) throw new Error('INVALID_CHAT_RESPONSE');
  return { groupId: chatId(value.groupId), name: value.name, joined: value.joined,
    ...(typeof value.inviterName === 'string' ? { inviterName: value.inviterName } : {}),
    ...(value.publicAddress ? { publicAddress: value.publicAddress } : {}),
    expiresAt: value.expiresAt, reusable: value.reusable,
    ...(Array.isArray(value.memberAvatars) ? { memberAvatars: value.memberAvatars.slice(0, 5).map(member => ({
      avatar: member && typeof member.avatar === 'string' ? member.avatar : null,
      initial: member && typeof member.initial === 'string' ? member.initial : '',
    })) } : {}),
    // Optional metadata can be absent on old servers; malformed metadata is unknown, never zero.
    ...(typeof value.avatar === 'string' || value.avatar === null ? { avatar: value.avatar } : {}),
    ...(Number.isSafeInteger(value.memberCount) && value.memberCount! >= 0 ? { memberCount: value.memberCount } : {}) };
}

export interface ChatRoom {
  /** The group's own Cindy is on (servers with `groupAssistant`); absent means on. */
  assistant?: boolean;
  assistant_device_id?: string | null;
  default_notification_scope?: 'all' | 'mentions';
  id: string; name: string; state?: string; kind: string; archived: boolean; dissolved_at?: string | null;
  org_id?: string | null; org_name?: string | null; external?: boolean;
  topic?: string; description?: string; allow_mention_all_bots?: boolean; allow_member_mention_all?: boolean; allow_member_invites?: boolean;
  /** The group's live public address (servers with `groupPublicAddress`). */
  public_address?: string | null;
  created_at: string; updated_at: string; revision: number; head?: string;
  response_mode: 'all' | 'mentioned'; speaking_mode: 'auto' | 'sequential'; organizer_id?: string | null;
}
export interface ChatMember {
  assistant?: boolean;
  id: string; kind: 'human' | 'bot' | 'integration'; name: string; state: string;
  ownerActorId: string; ownerName: string; avatar: string | null;
  role: 'owner' | 'admin' | 'member' | 'guest';
  /** Group-scoped identity and grants; older servers omit them. */
  displayName?: string; nickname?: string | null; groupAvatar?: string | null; defaultAvatarUrl?: string | null;
  orgName?: string | null; department?: string | null; departmentPath?: string | null; external?: boolean; showOrgName?: boolean;
  guestAccess?: 'none' | 'chat' | 'tools'; accessRevision?: number;
}
export interface ChatMessage {
  maskAttribution?: BotGroupMessageView['maskAttribution'];
  id: string; seq: string; authorId: string; author: { kind: string; name: string };
  createdAt: string; deleted: boolean; threadRootId: string | null; origin?: string; mentions?: string[]; mentionAudience?: 'humans' | 'bots' | 'everyone';
  replyCount?: number; revision?: number;
  reactions?: Array<{ emoji: string; count: number; me: boolean }>;
  content: Array<{ type: string; text?: string; fallback?: string; mediaId?: string; caption?: string;
    namespace?: string; schemaRevision?: number; data?: Record<string, unknown> }>;
}
export interface ChatSnapshot { assistantComputers?: Array<{ id: string; name: string }>; cacheGeneration?: string; room: ChatRoom; members: ChatMember[]; messages: ChatMessage[]; cursor: string; mentionReadIds?: string[]; historicalMutationCursor?: string; historicalTailCursor?: string; deletedRootIds?: string[]; reads?: Array<{ thread_key: string; read_seq: string; muted?: boolean; following?: boolean; notification_scope?: 'all' | 'mentions' | null }> }
export interface ChatExecutionFailure {
  id: string; conversation_id?: string; source_message_id: string; bot_id: string; epoch: number; status?: string;
  failure_code?: unknown; updated_at?: string; plan_id?: string | null;
}
export interface ChatExecution extends ChatExecutionFailure { threadRootId?: string | null; requester_id?: string; mask_owner_id?: string; created_at?: string; status: string;
  /** The requester's own group-Cindy turn: which of their computers took it (the server shows it to them only). */
  executor?: { deviceId?: string } | null }
function mayStopWork(members: ChatMember[], selfId: string, botId: string, requesterId?: string) {
  const member = members.find(member => member.id === botId && member.kind === 'bot');
  return canStopBotGroupWork(member && { assistant: member.assistant, isOwned: member.ownerActorId === selfId }, requesterId === selfId);
}
/** Existing Chat Server plan contract, also consumed by Desktop's chatServer adapter. */
export interface ChatPlan {
  activeExecution?: { id: string; status: string };
  supportsPendingSkip?: boolean;
  id: string; revision: number; creator_id: string; organizer_id: string;
  status: BotGroupPlanView['status']; current_step: number | null; steps: BotGroupPlanView['steps'];
  kind?: 'work' | 'talk'; created_at: string; updated_at: string;
}
export type ChatPlanAction = { action: 'start' | 'dismiss' | 'continue' | 'retry' }
  | { action: 'remove' | 'reassign'; position: number; botId?: string }
  | { action: 'skip'; position: number; executionId?: string };
export interface ChatPage { threadRootId?: string; snapshot: ChatSnapshot; messages: ChatMessage[]; before: string | null; failures?: ChatExecutionFailure[]; executions?: ChatExecution[]; historyRevision?: string;
  plans?: ChatPlan[];
  /** Authoritative projections for messages currently held outside the latest page (e.g. unread reading window). */
  messageUpdates?: ChatMessage[];
  /** Retained in-memory room messages from durable history (used for in-group 话题 index). */
  cachedMessages?: ChatMessage[];
  /** Authorized enrichments only; raw card fallback is never a resolved source. */
  threadSources?: Record<string, ChatMessage | null>; threadRoots?: Record<string, ChatMessage | null>; threadRetryAt?: number; previewMessages?: ChatMessage[];
  /** Secondary metadata (executions/failures/plans) degraded on rate limit or transient error while messages remained authoritative. */
  metadataIncomplete?: boolean;
  metadataRetryAt?: number;
}
export interface ChatLoadOptions {
  previous?: ChatPage;
  skipMetadata?: boolean;
  onMessages?: (partial: ChatPage) => void;
  shownMessageIds?: readonly string[];
  /** Cap on uncached network backfill pages (cached local pages are never truncated). */
  maxBackfillNetworkPages?: number;
}
/** `actorId` acts as one of the account's own actors (Chat Server `X-Chat-Actor`). */
export type ChatRequest = <T>(path: string, method?: 'GET' | 'POST' | 'PATCH', body?: unknown, actorId?: string, signal?: AbortSignal) => Promise<T>;
/** An actor the account owns; a companion's `externalId` is its bot id on every computer. */
export interface ChatActor { id: string; kind: string; externalId: string; name: string; avatar: string | null; homeDeviceId: string | null }
export interface ChatCapabilities { companionHome: boolean }
/** Compare-and-set result: a conflict carries the main computer another device already chose. */
export type ChatSetHomeResult = { ok: true; homeDeviceId: string } | { ok: false; homeDeviceId: string | null };
export interface ChatHistoryPage { messages: ChatMessage[]; before: string | null; historyRevision?: string; messageUpdates?: ChatMessage[] }
export type ChatGroupSettingsAction =
  | { type: 'assistantDevice'; deviceId: string }
  | { type: 'notifications'; mode: ChatGroupNotificationMode }
  | { type: 'update'; expectedRevision: number; name?: string; topic?: string; description?: string; responseMode?: 'all' | 'mentioned'; speakingMode?: 'auto' | 'sequential'; organizerId?: string | null; archived?: boolean; allowMentionAllBots?: boolean; allowMemberMentionAll?: boolean; allowMemberInvites?: boolean; assistant?: boolean }
  | { type: 'member'; actorId: string; action: 'invite' | 'leave' | 'remove' | 'role'; role?: 'admin' | 'member' }
  /** Your own group identity: a nickname, or a public avatar URL (null resets it). */
  | { type: 'nickname'; actorId: string; nickname: string | null }
  | { type: 'avatar'; actorId: string; avatar: string | null }
  | { type: 'transfer'; actorId: string }
  | { type: 'botAccess'; actorId: string; access: 'none' | 'chat' | 'tools'; expectedRevision: number };

/** Same routes as Desktop's chatServer.manage; update/member keep their original bodies. */
const SETTINGS_ROUTES: Record<Exclude<ChatGroupSettingsAction['type'], 'notifications' | 'assistantDevice'>, [string, 'POST' | 'PATCH']> = {
  update: ['', 'PATCH'], member: ['/members', 'POST'], nickname: ['/nickname', 'POST'], avatar: ['/nickname', 'POST'],
  transfer: ['/transfer', 'POST'], botAccess: ['/bot-access', 'POST'],
};

export interface ChatInviteLink { link: string; expiresAt: string | null; reusable?: boolean; /** The group's public address rather than a personal link; not revocable from the app. */ publicAddress?: boolean }
const INVITE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** Only a companion's profile row; an older server ignores `key` and returns every row, picked the same way. */
const PROFILE_ONLY = `/preferences?key=${encodeURIComponent('companion.profile.v1')}`;
/** A profile too large for the preferences is kept in the companion store (Desktop companion-cloud/store.ts). */
const PROFILE_STORED = `/companion-store/entry?key=${encodeURIComponent('companion.profile.v1')}`;
/** The stored profile is in the private bucket: present, but not downloaded for a check. */
const PROFILE_IN_BUCKET = Symbol('profile-in-bucket');

/** Prefer an owned owner, then the human's admin role, as on Desktop. */
export function chatGroupManager(snapshot: ChatSnapshot, self: string) {
  const managers = snapshot.members.filter(member => member.state === 'joined'
    && (member.id === self || member.ownerActorId === self) && ['owner', 'admin'].includes(member.role));
  return managers.find(member => member.role === 'owner') ?? managers.find(member => member.id === self) ?? managers[0];
}

const planCardOf = (message: ChatMessage) => !message.deleted && message.content.find(block => block.type === 'card' && block.namespace === 'cindy.plan');
function messagePlanId(message: ChatMessage): string | null {
  const card = planCardOf(message);
  if (!card || card.schemaRevision !== 1 || typeof card.data?.planId !== 'string') return null;
  try { return chatId(card.data.planId); } catch { return null; }
}

function chatPlanView(plan: ChatPlan, snapshot: ChatSnapshot, self: string): BotGroupPlanView {
  return { id: plan.id, revision: plan.revision, status: plan.status, organizerBotId: plan.organizer_id,
    organizerName: snapshot.members.find(member => member.id === plan.organizer_id)?.name ?? '',
    supportsPendingSkip: plan.supportsPendingSkip === true,
    steps: plan.steps.map(step => ({ ...step, canStop: mayStopWork(snapshot.members, self, step.botId, plan.creator_id), ...(step.position === plan.current_step && plan.activeExecution
      ? { executionId: plan.activeExecution.id, executionStatus: plan.activeExecution.status } : {}) })), currentStep: plan.current_step, workDir: null, branch: null,
    ...(plan.kind ? { kind: plan.kind } : {}),
    canStop: !snapshot.room.archived && !snapshot.room.dissolved_at && canStopBotGroupPlan(plan, self, (bot, requester) => mayStopWork(snapshot.members, self, bot, requester)),
    canManage: !snapshot.room.archived && !snapshot.room.dissolved_at && (plan.creator_id === self || !!chatGroupManager(snapshot, self)),
    // Direct sends do not yet use the computer's plan-comment/arrangement pipeline.
    canAdd: false, createdAt: Date.parse(plan.created_at), updatedAt: Date.parse(plan.updated_at) };
}

export interface ChatSendInput {
  conversationKind?: 'direct';
  clientId: string; text: string; mentions: BotGroupMention;
  quote?: { messageId: string }; threadRootId?: string;
  /** Local delivery intent; never sent as a new server protocol field. */
  alsoSendToMain?: true;
  attachments?: readonly RemoteSerializedAttachment[];
}
export interface ChatSendBody {
  independentReplies?: boolean;
  operationId: string; content: ChatMessage['content']; namedMentions?: string[]; mentions: string[]; mentionAudience?: 'humans' | 'bots' | 'everyone'; threadRootId?: string;
}

export function chatId(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw new Error('INVALID_CHAT_ID');
  return value;
}
/** Desktop reads `groupAssistantActorId` with Zod's `uuid()` (RFC 9562 version and variant); this is
 * the same pattern, so a server both clients see offers the group's Cindy to both or to neither. */
const GROUP_ASSISTANT_ID = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;
export function chatCursor(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{1,30}$/.test(value)) throw new Error('INVALID_CHAT_CURSOR');
  return value;
}
export function chatHttpsUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('INVALID_CHAT_URL');
  return url.href;
}
export function chatAccessLost(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'status' in error && (error.status === 403 || error.status === 404);
}
/** A server POST receipt that carries the full canonical message body for immediate display/cache projection. */
export function isCompleteChatMessage(value: unknown): value is ChatMessage {
  const message = value as ChatMessage | null;
  return !!message && typeof message === 'object'
    && typeof message.id === 'string' && message.id.length > 0
    && typeof message.seq === 'string' && /^\d{1,30}$/.test(message.seq)
    && typeof message.authorId === 'string' && message.authorId.length > 0
    && !!message.author && typeof message.author.kind === 'string' && typeof message.author.name === 'string'
    && Array.isArray(message.content) && message.content.every(block => !!block && typeof block.type === 'string')
    && typeof message.createdAt === 'string' && message.createdAt.length > 0;
}
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(Object.assign(new Error('Request cancelled'), { name: 'AbortError' }));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(Object.assign(new Error('Request cancelled'), { name: 'AbortError' }));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}
/** A typed server rejection: its `details` object (possibly empty), or null when it is another error. */
export function chatRejection(error: unknown, status: number, code: string): Record<string, unknown> | null {
  if (!error || typeof error !== 'object' || !('status' in error) || error.status !== status) return null;
  if ((error as { code?: unknown }).code !== code) return null;
  const details = (error as { details?: unknown }).details;
  return details && typeof details === 'object' && !Array.isArray(details) ? details as Record<string, unknown> : {};
}
// A recognized 引用回复 card renders as the quote; an unknown revision keeps its readable fallback.
// A task card is the message's task only on a teammate's own message (bot-group-chat.md §10).
const taskCardOf = (message: ChatMessage) => message.author.kind === 'bot' ? message.content.map(readBotGroupTaskCard).find(Boolean) ?? null : null;
// The live card (revision 2) is drawn as a card, never as its fallback line (bot-group-chat.md「群里显示什么」第 3 条).
const liveTaskCardOf = (message: ChatMessage) => message.author.kind === 'bot' ? message.content.map(readBotGroupLiveTaskCard).find(Boolean) ?? null : null;
const bodyBlocks = (message: ChatMessage) => message.deleted || readImportedBotGroupRuntimeFailureCode(message) ? []
  : message.content.filter(block => !readBotGroupProcessCard(block) && !readBotGroupQuoteCard(block)
    && !(message.author.kind === 'bot' && (readBotGroupTaskCard(block) || readBotGroupLiveTaskCard(block))));
// Media blocks are the message's attachments; only the list preview falls back to their names.
const contentText = (message: ChatMessage) => readBotGroupThreadShareCard(message) ? '' : bodyBlocks(message)
  .flatMap(block => block.type === 'media' ? [] : [block.text ?? block.fallback ?? '']).join('\n');
// The cloud companion transcript draws the same attachment strip as the group chat, so its text leaves media out too.
export const chatMessageText = contentText;
// The server makes a caption optional; an unnamed attachment still needs a visible name.
const attachmentName = (block: ChatMessage['content'][number]) => block.caption?.trim()
  || (i18next.isInitialized ? i18next.t('groupChat.files.untitled') : '') || 'Attachment';
/** The message's media blocks as attachments; the address is fetched when one is opened (`media`). */
export const chatMessageAttachments = (message: ChatMessage): BotGroupAttachment[] => message.deleted ? [] : message.content.flatMap(block => {
  if (block.type !== 'media' || !block.mediaId) return [];
  return [{ id: block.mediaId, name: attachmentName(block), category: 'file' as const, mimeType: '', size: 0, url: null, path: null }];
});
const mediaNames = (message: ChatMessage) => message.deleted ? '' : message.content
  .flatMap(block => block.type === 'media' ? [attachmentName(block)] : []).join(', ');

function joinedMemberName(message: ChatMessage): string | undefined {
  const joined = message.origin === 'system' && !message.deleted && !message.threadRootId && message.content.find(block =>
    block.type === 'card' && block.namespace === 'cindy.membership' && block.schemaRevision === 1 && block.data?.type === 'member.joined');
  return joined && typeof joined.data?.displayName === 'string' && joined.data.displayName.trim() ? joined.data.displayName : undefined;
}

/**
 * What this account sees of a room's messages: the group Cindy's computer notices speak only to their
 * requester, who gets an unbound one as a card above the composer (bot-group-chat.md 第 9 节).
 */
export function chatShownMessages<T extends ChatMessage>(messages: readonly T[], members: readonly ChatMember[], selfId: string): T[] {
  return messages.filter(message => {
    const notice = members.some(member => member.id === message.authorId && member.assistant) ? readBotGroupAssistantNotice(message) : null;
    return !notice || !isBotGroupAssistantNoticeHidden(notice, selfId);
  });
}
function chatShownSnapshot(snapshot: ChatSnapshot, selfId: string): ChatSnapshot {
  const messages = chatShownMessages(snapshot.messages, snapshot.members, selfId);
  return messages.length === snapshot.messages.length ? snapshot : { ...snapshot, messages };
}

/**
 * A room row's line, always naming who spoke in a group (「你：」「名字：」); a task card reads as
 * 「[任务] 标题」. Cached rows resolve their copy at render time, even after an offline language change.
 */
function chatRowPreview(last: ChatMessage, room: ChatRoom, members: ChatMember[], ownerMembers: ChatMember[],
  joinedName: string | undefined, selfId?: string): string | { fallback: string; translations: Record<string, string> } {
  const member = members.find(candidate => candidate.id === last.authorId);
  const name = joinedName ?? (member ? memberName(member, ownerMembers, selfId) : last.author.name).trim();
  const taskTitle = !contentText(last).trim() ? botGroupListTaskTitle(last) : undefined;
  const body = mobileMarkdownPreviewText(taskTitle ?? (botGroupMessageSummaryText({ content: contentText(last), deleted: last.deleted }) || mediaNames(last))).slice(0, 160);
  const line = (lng?: string) => {
    if (joinedName !== undefined) return i18next.t('groupChat.notice.memberJoined', { name: joinedName, lng });
    if (readBotGroupThreadShareCard(last)) {
      return i18next.t(last.authorId === selfId ? 'groupChat.thread.sidebarOwn' : 'groupChat.thread.sidebarOther', { name, lng });
    }
    const text = taskTitle !== undefined ? i18next.t('groupChat.list.task', { text: body, lng }) : body;
    if (last.origin === 'system') return text;
    if (last.authorId === selfId) return i18next.t('groupChat.list.previewYou', { text, lng });
    // A direct chat has one other person; a group always says who.
    return room.kind === 'direct' || !name ? text : i18next.t('groupChat.list.preview', { name, text, lng });
  };
  if (!i18next.isInitialized) return body;
  return { fallback: line(DEFAULT_LOCALE), translations: Object.fromEntries(SUPPORTED_LOCALES.map(lng => [lng, line(lng)])) };
}

/** Empty device identity means a server-owned conversation, never a fictitious computer. */
/**
 * `mainChat`: the newest main-chat page (`rowMainChat`), used only when the snapshot's newest 100
 * messages are all topic replies or other things not said to the group, so the row never reads as empty.
 */
export function chatRoomRow(room: ChatRoom, serverSnapshot?: ChatSnapshot, selfId?: string, activity?: TeammateActivity, mainChat?: readonly ChatMessage[]): HostedRemoteCollectionItem {
  const snapshot = serverSnapshot && selfId ? chatShownSnapshot(serverSnapshot, selfId) : serverSnapshot;
  const members = snapshot?.members.filter(member => member.state === 'joined') ?? [];
  // The row quotes the newest thing said to the group (bot-group-chat.md「群里显示什么」), never topic replies or task progress.
  const last = botGroupListMessage(snapshot?.messages ?? [])
    ?? (snapshot && mainChat ? botGroupListMessage(selfId ? chatShownMessages(mainChat, snapshot.members, selfId) : mainChat) : undefined);
  const joinedName = last && joinedMemberName(last);
  const ownerMembers = room.kind === 'direct' ? [] : members;
  const subtitle = members.map(member => memberName(member, ownerMembers, selfId)).join(' · ');
  const preview = last ? chatRowPreview(last, room, members, ownerMembers, joinedName, selfId) : '';
  const externalBadge = room.kind !== 'direct' && room.external === true ? (i18next.isInitialized ? {
    fallback: i18next.t('groupChat.externalBadge', { lng: DEFAULT_LOCALE }),
    translations: Object.fromEntries(SUPPORTED_LOCALES.map(lng => [lng, i18next.t('groupChat.externalBadge', { lng })])),
  } : 'External') : undefined;
  return { key: `chat:${room.id}`, host: { deviceId: '', deviceName: '' },
    lastReplySequence: snapshot && selfId ? chatLastReplySequence(snapshot.messages, selfId) : undefined,
    chatUnread: snapshot?.reads && selfId ? chatUnread(snapshot, selfId) : undefined,
    groupMembers: snapshot ? members.map(member => chatMemberIdentity(member, ownerMembers, selfId)) : undefined, item: {
    ref: { collectionId: 'bot-groups', kind: 'bot-group', id: room.id },
    revision: String(room.head ?? room.revision), display: { title: room.name,
      subtitle,
      ...(activity ? { teammateActivity: activity } : {}),
      ...(snapshot ? { preview } : {}),
      ...(externalBadge ? { badges: [{ tone: 'external', label: externalBadge, accessibilityLabel: externalBadge }] } : {}),
      timestamp: botGroupActivityAt({ createdAt: Date.parse(room.created_at), lastMessage: last ? { createdAt: Date.parse(last.createdAt) } : null }),
      lastReplyAt: snapshot && selfId ? chatLastReplyAt(snapshot.messages, selfId) : undefined },
    links: members.map(member => ({ rel: 'member', label: memberName(member, ownerMembers, selfId),
      target: { kind: 'resource', ref: { collectionId: 'teammates', kind: 'bot', id: member.id } } })),
  } };
}

/** Server-owned read/mute positions include followed and mentioned threads. */
function chatUnread(snapshot: ChatSnapshot, selfId: string): NonNullable<HostedRemoteCollectionItem['chatUnread']> {
  const main = snapshot.reads?.find(read => read.thread_key === 'main');
  if (main?.muted || snapshot.room.archived || snapshot.room.dissolved_at) return { count: 0, mentioned: false, threadCount: 0, threadMentioned: false };
  const messages = snapshot.messages.filter(message => {
    if (message.deleted || message.authorId === selfId || message.origin === 'system' || message.origin === 'import') return false;
    const read = message.threadRootId ? snapshot.reads?.find(read => read.thread_key === message.threadRootId) : main;
    return !read?.muted && BigInt(chatCursor(message.seq)) > BigInt(chatCursor(read?.read_seq ?? '0'))
      && (!message.threadRootId || read?.following || message.mentions?.includes(selfId));
  });
  return { count: messages.length, mentioned: messages.some(message => message.mentions?.includes(selfId)),
    threadCount: messages.filter(message => message.threadRootId).length,
    threadMentioned: messages.some(message => message.threadRootId && message.mentions?.includes(selfId)) };
}

/** Only incoming main-timeline messages count; a system notice or our own send is not a reply. */
const incomingReply = (message: ChatMessage, selfId: string) => !message.deleted && !message.threadRootId
  && message.origin !== 'system' && message.authorId !== selfId;

export function chatLastReplyAt(messages: readonly ChatMessage[], selfId: string): number {
  return messages.reduce((latest, message) => incomingReply(message, selfId)
    ? Math.max(latest, Date.parse(message.createdAt)) : latest, 0);
}

export function chatLastReplySequence(messages: readonly ChatMessage[], selfId: string): string {
  return messages.reduce((latest, message) => incomingReply(message, selfId) && BigInt(chatCursor(message.seq)) > BigInt(latest)
    ? message.seq : latest, '0');
}

export function chatReadSequence(snapshot: ChatSnapshot): string {
  return chatCursor(snapshot.reads?.find(read => read.thread_key === 'main')?.read_seq ?? '0');
}

export function chatThreadMetadata(page: ChatPage, selfId: string) {
  const known = new Map([...page.snapshot.messages, ...(page.previewMessages ?? []), ...page.messages].map(message => [message.id, message]));
  const shares: Record<string, { messageId: string; bySelf: boolean }> = {};
  for (const message of known.values()) {
    const card = message.deleted ? null : readBotGroupThreadShareCard(message);
    if (!card || shares[card.messageId]?.bySelf) continue;
    shares[card.messageId] = { messageId: message.id, bySelf: message.authorId === selfId };
  }
  const read = page.snapshot.reads?.find(read => read.thread_key === (page.threadRootId ?? 'main'));
  return { shares, readSeq: page.snapshot.reads ? read?.read_seq ?? '0' : undefined,
    following: page.snapshot.reads && page.threadRootId ? read?.following === true : undefined };
}

/** Import only the server's acknowledged position, never mark an unseen reply as read. */
export function chatReadAt(snapshot: ChatSnapshot, selfId: string): number {
  const sequence = chatReadSequence(snapshot);
  return chatLastReplyAt(snapshot.messages.filter(message => BigInt(chatCursor(message.seq)) <= BigInt(chatCursor(sequence))), selfId);
}

/** Public profile images never enter the computer's local media resolver. */
export function chatMemberAvatar(value: string | null): Pick<BotGroupMemberView, 'avatar' | 'avatarUrl'> {
  const raw = value ?? '';
  try { return { avatar: '', avatarUrl: chatHttpsUrl(raw) }; } catch { /* Not a public HTTPS image. */ }
  // The server also accepts the existing bundled presets and short emoji identities.
  const avatar = /^cindy:\/\/avatar\/preset\/(cindy|dash|lizi)$/.test(raw)
    || (raw.length <= 16 && !/[a-zA-Z0-9/:\x00-\x1f]/.test(raw)) ? raw : '';
  return { avatar, avatarUrl: null };
}

function chatMemberIdentity(member: ChatMember, members: readonly ChatMember[], selfId?: string) {
  // The group avatar wins in its group, as on Desktop. The group's own Cindy always shows
  // Cindy's artwork, whatever the server sends, also as on Desktop (chatServer.ts members).
  const avatar = member.kind === 'bot' && member.assistant === true ? BOT_GROUP_ASSISTANT_AVATAR
    : member.groupAvatar ?? member.avatar ?? member.defaultAvatarUrl ?? null;
  return { botId: member.id, name: memberName(member, members, selfId), ...chatMemberAvatar(avatar), avatarColor: '' };
}

function chatMessageMentions(message: ChatMessage): BotGroupMention {
  return { all: message.mentionAudience === 'humans' || message.mentionAudience === 'everyone',
    ...(message.mentionAudience === 'bots' || message.mentionAudience === 'everyone' ? { allBots: true } : {}),
    botIds: message.mentions ?? [] };
}

/**
 * Sequence strings stay on the wire; numeric positions below are presentation order only.
 * `actors` (the account's own, from `/actors`) tell which computer runs each owned companion.
 */
export function chatGroupView(serverPage: ChatPage, selfId: string, actors: readonly ChatActor[] = [], activityScope: 'thread' | 'group' = 'thread'): BotGroupRemoteChatData {
  const page: ChatPage = { ...serverPage, snapshot: chatShownSnapshot(serverPage.snapshot, selfId),
    messages: chatShownMessages(serverPage.messages, serverPage.snapshot.members, selfId),
    ...(serverPage.messageUpdates ? { messageUpdates: chatShownMessages(serverPage.messageUpdates, serverPage.snapshot.members, selfId) } : {}),
    ...(serverPage.previewMessages ? { previewMessages: chatShownMessages(serverPage.previewMessages, serverPage.snapshot.members, selfId) } : {}) };
  const { room, members } = page.snapshot;
  const ownerMembers = room.kind === 'direct' ? [] : members;
  const active = members.filter(member => member.state === 'joined');
  const memberViews: BotGroupMemberView[] = active.map(member => ({
    ...chatMemberIdentity(member, ownerMembers, selfId), actorId: member.id, actorKind: member.kind, isSelf: member.id === selfId,
    isOwned: member.ownerActorId === selfId, role: member.role, ownerActorId: member.ownerActorId,
    ...(member.assistant === true ? { assistant: true } : {}),
    // Older servers send only the plain group name. Keep it separately from the decorated label
    // so a literal owner suffix remains part of the old complete @ name.
    ...(member.displayName !== undefined || member.kind === 'bot'
      ? { displayName: member.displayName ?? member.name } : {}),
    ...(member.nickname !== undefined ? { nickname: member.nickname } : {}),
    ...(member.orgName ? { orgName: member.orgName } : {}),
    ...(member.department ? { department: member.department } : {}),
    ...(member.departmentPath ? { departmentPath: member.departmentPath } : {}),
    ...(member.external === true ? { external: true } : {}),
    ...(member.showOrgName === true ? { showOrgName: true } : {}),
    ...(member.groupAvatar !== undefined ? { groupAvatar: member.groupAvatar } : {}),
    ...(member.defaultAvatarUrl !== undefined ? { defaultAvatarUrl: member.defaultAvatarUrl } : {}),
    ...(member.guestAccess ? { guestAccess: member.guestAccess, accessRevision: member.accessRevision } : {}),
    ...(member.kind === 'bot' && room.kind !== 'direct' ? { ownerName: chatGroupOwnerName(member, ownerMembers) } : {}),
    ...(member.ownerActorId === selfId && member.kind === 'bot'
      ? { homeDeviceId: actors.find(actor => actor.id === member.id)?.homeDeviceId ?? null } : {}),
    status: 'active',
  }));
  const deletedIds = new Set([...page.messages, ...(page.messageUpdates ?? [])].filter(message => message.deleted).map(message => message.id));
  const sorted = [...new Map(page.messages.map(message => [message.id, message])).values()].filter(message => !message.deleted)
    .sort((a, b) => BigInt(chatCursor(a.seq)) < BigInt(chatCursor(b.seq)) ? -1 : BigInt(a.seq) > BigInt(b.seq) ? 1 : 0);
  const projectMessage = (message: ChatMessage, sequence: number): BotGroupMessageView => {
    const assistantNotice = page.snapshot.members.some(candidate => candidate.id === message.authorId && candidate.assistant) ? readBotGroupAssistantNotice(message) : null;
    // Servers that predate per-member binding omit `reason`; the room's own binding decides.
    const noticeReason = assistantNotice ? groupAssistantNoticeReason(assistantNotice, room.assistant_device_id ?? null) : undefined;
    const capabilityNoticeCode = assistantNotice ? groupAssistantNoticeCode(noticeReason) : readBotGroupCapabilityNotice(message);
    const requester = assistantNotice && page.snapshot.members.find(candidate => candidate.id === assistantNotice.requesterId);
    const runtimeFailureCode = readImportedBotGroupRuntimeFailureCode(message);
    const legacy = runtimeFailureCode ? message.content.find(block => block.type === 'card' && block.namespace === 'cindy.local-history' && block.schemaRevision === 1)?.data : undefined;
    if (runtimeFailureCode) return { id: message.id, sequence, serverSequence: chatCursor(message.seq), kind: 'notice', authorKind: 'system',
      authorBotId: message.authorId, authorName: typeof legacy?.authorName === 'string' ? legacy.authorName : '', isSelf: false,
      content: '', mentions: { all: false, botIds: [] }, noticeCode: runtimeFailureCode === 'RUNTIME_TIMEOUT' ? 'member-timeout' : 'member-failed',
      runtimeFailureCode, planId: null, files: [], attachments: [], createdAt: Date.parse(message.createdAt) };
    const member = active.find(candidate => candidate.id === message.authorId);
    // The server's 回复失败／超时 line is a notice, never the teammate speaking (same as Desktop's projection).
    const groupNotice = message.origin === 'integration' ? message.content.find(block => block.namespace === 'cindy.group-notice' && block.schemaRevision === 1) : undefined;
    const groupNoticeCode = groupNotice?.data?.noticeCode;
    if (groupNoticeCode === 'member-failed' || groupNoticeCode === 'member-timeout' || groupNoticeCode === 'plan-failed') return {
      id: message.id, sequence, serverSequence: chatCursor(message.seq), kind: 'notice', authorKind: 'system', isSelf: false,
      authorBotId: message.authorId, authorName: member ? memberName(member, ownerMembers, selfId) : message.author.name,
      content: contentText(message), threadRootId: message.threadRootId, replyCount: 0, reactions: [], mentions: { all: false, botIds: [] },
      noticeCode: groupNoticeCode, planId: null, files: [], attachments: [], createdAt: Date.parse(message.createdAt) };
    const joinedName = joinedMemberName(message);
    const planCard = planCardOf(message);
    const quote = message.origin === 'system' || planCard ? null : readBotGroupQuote(message.content);
    const task = message.origin === 'system' || planCard ? null : taskCardOf(message);
    const liveTask = message.origin === 'system' || planCard ? null : liveTaskCardOf(message);
    const process = !message.deleted && message.origin !== 'system' && message.author.kind === 'bot' ? message.content.map(readBotGroupProcessCard).find(Boolean) : null;
    return { id: message.id, sequence, serverSequence: chatCursor(message.seq), kind: capabilityNoticeCode ? 'notice' : planCard ? 'plan' : message.origin === 'system' ? 'notice' : 'message', ...(capabilityNoticeCode ? { capabilityNoticeCode } : {}),
      ...(noticeReason === 'unbound' && assistantNotice?.requesterId === selfId && page.snapshot.assistantComputers && !room.assistant_device_id ? { canChooseAssistantDevice: true as const } : {}),
      ...(message.maskAttribution ? { maskAttribution: message.maskAttribution } : {}),
      ...(task ? { task } : {}), ...(liveTask ? { liveTask } : {}), ...(process ? { process } : {}), threadRootId: message.threadRootId, replyCount: message.replyCount, reactions: message.reactions,
      authorKind: message.origin === 'system' ? 'system' : message.author.kind === 'human' ? 'user' : 'bot',
      authorBotId: message.authorId, authorName: requester ? memberName(requester, ownerMembers, selfId) : joinedName !== undefined ? joinedName
        : member ? memberName(member, ownerMembers, selfId) : message.author.name,
      isSelf: message.authorId === selfId, content: contentText(message), mentions: chatMessageMentions(message),
      ...(quote ? { quote: deletedIds.has(quote.messageId) ? { ...quote, originalDeleted: true } : quote } : {}),
      noticeCode: joinedName !== undefined ? 'member-joined' : null, planId: messagePlanId(message), files: [],
      attachments: chatMessageAttachments(message), createdAt: Date.parse(message.createdAt) };
  };
  const messages: BotGroupMessageView[] = sorted.map((message, index) => projectMessage(message, index + 1));
  const known = new Map([...page.snapshot.messages, ...(page.previewMessages ?? []), ...page.messages, ...(page.messageUpdates ?? [])].map(message => [message.id, message]));
  const authorName = (message: ChatMessage) => {
    const member = members.find(member => member.id === message.authorId);
    return member ? memberName(member, ownerMembers, selfId) : message.author.name;
  };
  const preview = (message: ChatMessage) => ({ id: message.id, authorKind: message.author.kind === 'human' ? 'user' as const : 'bot' as const,
    authorBotId: message.authorId, authorName: authorName(message), isSelf: message.authorId === selfId,
    text: mobileMarkdownPreviewText(contentText(message)), attachments: chatMessageAttachments(message).map(({ name, category }) => ({ name, category })),
    createdAt: Date.parse(message.createdAt) });
  const threadRepliesFor = (rootId: string, extra?: ChatMessage) => {
    const replies = new Map([...known.values(), ...(extra ? [extra] : [])]
      .filter(reply => reply.threadRootId === rootId && !reply.deleted && reply.origin !== 'system')
      .map(reply => [reply.id, reply] as const));
    return [...replies.values()].sort((a, b) => BigInt(a.seq) > BigInt(b.seq) ? -1 : 1);
  };
  const threadPreviewFor = (rootId: string, extra?: ChatMessage) => {
    const replies = threadRepliesFor(rootId, extra);
    if (!replies.length) return undefined;
    const authors = new Set<string>();
    return { replies: replies.slice(0, 2).reverse().map(preview),
      responders: replies.filter(reply => { if (authors.has(reply.authorId)) return false; authors.add(reply.authorId); return true; }).slice(0, 3).reverse().map(preview) };
  };
  const threadUnreadFor = (rootId: string) => {
    if (!page.snapshot.reads) return undefined;
    const read = page.snapshot.reads.find(read => read.thread_key === rootId)?.read_seq ?? '0';
    const unread = page.snapshot.messages.filter(reply => reply.threadRootId === rootId && !reply.deleted && reply.origin !== 'system'
      && reply.origin !== 'import' && reply.authorId !== selfId && BigInt(chatCursor(reply.seq)) > BigInt(chatCursor(read)));
    const latest = unread.reduce((max, reply) => Math.max(max, Number(chatCursor(reply.seq))), 0);
    const mentionReadIds = page.snapshot.mentionReadIds;
    return {
      count: unread.length,
      mentioned: unread.some(reply => reply.mentions?.includes(selfId) && !mentionReadIds?.includes(reply.id)),
      ...(unread.length ? { latest } : {}),
    };
  };
  const groupThreads = (() => {
    if (room.kind === 'direct' || !page.snapshot.reads) return undefined;
    const poolById = new Map<string, ChatMessage>();
    for (const message of [...(page.cachedMessages ?? []), ...(page.previewMessages ?? []), ...page.messages, ...page.snapshot.messages]) {
      const existing = poolById.get(message.id);
      if (!existing || (message.revision ?? 0) >= (existing.revision ?? 0)) poolById.set(message.id, message);
    }
    for (const root of Object.values(page.threadRoots ?? {})) {
      if (root) {
        const existing = poolById.get(root.id);
        if (!existing || (root.revision ?? 0) >= (existing.revision ?? 0)) poolById.set(root.id, root);
      }
    }
    const rootIds = new Set<string>();
    const repliesByRoot = new Map<string, ChatMessage[]>();
    for (const message of poolById.values()) {
      if (message.threadRootId) {
        rootIds.add(message.threadRootId);
        if (!message.deleted && message.origin !== 'system') {
          const list = repliesByRoot.get(message.threadRootId) ?? [];
          list.push(message);
          repliesByRoot.set(message.threadRootId, list);
        }
      } else if (!message.deleted && (message.replyCount ?? 0) > 0) {
        rootIds.add(message.id);
      }
    }
    for (const read of page.snapshot.reads) {
      if (read.thread_key !== 'main' && poolById.has(read.thread_key)) rootIds.add(read.thread_key);
    }
    const followed = new Set(page.snapshot.reads.filter(read => read.following).map(read => read.thread_key));
    const isSelfActivity = (message: ChatMessage) => !message.deleted && message.origin !== 'system'
      && (message.authorId === selfId || message.maskAttribution?.self.id === selfId);
    const compareSeqDesc = (a: ChatMessage, b: ChatMessage) => {
      const diff = BigInt(chatCursor(b.seq)) - BigInt(chatCursor(a.seq));
      return diff > 0n ? 1 : diff < 0n ? -1 : 0;
    };
    const plainTextFor = (message: ChatMessage) => {
      if (message.deleted || readBotGroupThreadShareCard(message)) return '';
      const raw = bodyBlocks(message)
        .filter(block => !(message.author.kind === 'bot' && readBotGroupLiveTaskCard(block)))
        .flatMap(block => block.type === 'media' ? [] : [block.text ?? block.fallback ?? ''])
        .join('\n');
      return mobileMarkdownPreviewText(raw);
    };
    const snippetFor = (message: ChatMessage) => {
      const text = plainTextFor(message);
      if (text) return text;
      const media = chatMessageAttachments(message)[0];
      return media ? media.name : '';
    };
    const summaries: BotGroupThreadSummary[] = [];
    for (const rootId of rootIds) {
      if (page.threadRoots?.[rootId] === null) continue;
      const root = poolById.get(rootId);
      if (root?.deleted) continue;
      const replies = (repliesByRoot.get(rootId) ?? []).sort(compareSeqDesc);
      if (root && (root.replyCount ?? 0) === 0 && replies.length === 0) continue;
      const latest = replies[0];
      const participated = (root ? isSelfActivity(root) : false) || replies.some(isSelfActivity);
      const mentions = [
        ...(root && !root.deleted && root.origin !== 'system' ? [root] : []),
        ...replies,
      ].filter(message => message.authorId !== selfId
        && message.mentions?.includes(selfId)
        && message.mentionAudience !== 'humans'
        && message.mentionAudience !== 'everyone').sort(compareSeqDesc);
      const latestMention = mentions[0];
      const seenResponders = new Set<string>();
      const responders = replies.filter(reply => {
        if (seenResponders.has(reply.authorId)) return false;
        seenResponders.add(reply.authorId);
        return true;
      }).slice(0, 3).reverse().map(reply => ({
        id: reply.id,
        authorBotId: reply.authorId,
        authorName: authorName(reply),
      }));
      const refs = extractBotGroupThreadCodeRefsFromMessages([
        ...replies,
        ...(root && !root.deleted && root.origin !== 'system' ? [root] : []),
      ]);
      const rootCreatedAt = root ? Date.parse(root.createdAt) : undefined;
      const rootPlainText = root && !root.deleted ? plainTextFor(root) : '';
      const rootFallback = root && !root.deleted && !rootPlainText ? describeBotGroupThreadRootFallback(root) : null;
      summaries.push({
        rootId,
        rootAuthorName: root ? authorName(root) : '',
        rootAuthorBotId: root ? root.authorId : null,
        rootText: rootPlainText || rootFallback?.text || '',
        ...(rootFallback ? { rootKind: rootFallback.kind } : {}),
        ...(rootCreatedAt !== undefined && Number.isFinite(rootCreatedAt) ? { rootCreatedAt } : {}),
        replyCount: Math.max(root?.replyCount ?? 0, replies.length),
        unread: threadUnreadFor(rootId) ?? { count: 0, mentioned: false },
        following: followed.has(rootId),
        ...(participated ? { participated: true } : {}),
        ...(mentions.length > 0 ? { mentionedMe: true } : {}),
        ...(latestMention ? {
          lastMention: {
            messageId: latestMention.id,
            authorName: authorName(latestMention),
            text: snippetFor(latestMention),
            createdAt: Date.parse(latestMention.createdAt),
          },
        } : {}),
        ...(responders.length > 0 ? { responders } : {}),
        ...(refs.length > 0 ? { refs } : {}),
        lastReply: latest ? { authorName: authorName(latest), text: snippetFor(latest), createdAt: Date.parse(latest.createdAt) } : null,
      });
    }
    const sortSummaries = (a: BotGroupThreadSummary, b: BotGroupThreadSummary) =>
      Number(b.unread.count > 0) - Number(a.unread.count > 0)
      || (b.lastReply?.createdAt ?? b.rootCreatedAt ?? 0) - (a.lastReply?.createdAt ?? a.rootCreatedAt ?? 0);
    summaries.sort(sortSummaries);
    if (summaries.length <= 100) return summaries;
    const isRelevant = (item: BotGroupThreadSummary) => !!(item.participated || item.mentionedMe || item.following || item.unread.mentioned);
    const relevant = summaries.filter(isRelevant).slice(0, 200);
    const relevantIds = new Set(relevant.map(item => item.rootId));
    const remainingBudget = Math.max(0, 100 - relevant.length);
    const others = remainingBudget > 0 ? summaries.filter(item => !relevantIds.has(item.rootId)).slice(0, remainingBudget) : [];
    return [...relevant, ...others].sort(sortSummaries);
  })();
  const decorateMessage = (view: BotGroupMessageView, message: ChatMessage) => {
    if (!message.threadRootId && message.replyCount) {
      view.threadPreview = threadPreviewFor(message.id);
    }
    if (!message.threadRootId) view.threadUnread = threadUnreadFor(message.id);
    const card = readBotGroupThreadShareCard(message);
    if (card) {
      const source = page.threadSources && Object.hasOwn(page.threadSources, card.messageId) ? page.threadSources[card.messageId] : known.get(card.messageId);
      const available = source && source.id === card.messageId && source.threadRootId === card.threadRootId && !source.deleted && source.origin !== 'system';
      const root = page.threadRoots && Object.hasOwn(page.threadRoots, card.threadRootId)
        ? page.threadRoots[card.threadRootId] : known.get(card.threadRootId);
      const threadPreview = threadPreviewFor(card.threadRootId, available ? source : undefined);
      const replyCount = root?.replyCount ?? (threadPreview ? Math.max(threadPreview.replies.length, 1) : available ? 1 : undefined);
      view.threadShare = { ...card, status: source === undefined ? 'loading' : available ? 'available' : 'unavailable',
        authorKind: available && source.author.kind !== 'human' ? 'bot' : 'user', authorBotId: available ? source.authorId : null,
        authorName: available ? authorName(source) : '', sharedByAuthor: !!available && source.authorId === message.authorId,
        ...(available ? { mentions: chatMessageMentions(source) } : {}),
        content: available ? contentText(source) : '', attachments: available ? chatMessageAttachments(source) : [],
        createdAt: available ? Date.parse(source.createdAt) : null, edited: !!available && (source.revision ?? 1) > 1,
        ...(replyCount !== undefined ? { replyCount } : {}), ...(threadPreview ? { threadPreview } : {}),
        ...(threadUnreadFor(card.threadRootId) ? { threadUnread: threadUnreadFor(card.threadRootId) } : {}) } satisfies BotGroupThreadShareView;
    }
  };
  for (const view of messages) decorateMessage(view, known.get(view.id)!);
  const projectedMessageUpdates: BotGroupMessageView[] = (page.messageUpdates ?? []).map(message => {
    const seq = chatCursor(message.seq);
    const numericSeq = Number.isSafeInteger(Number(seq)) ? Number(seq) : 0;
    if (message.deleted) {
      return {
        id: message.id, sequence: numericSeq, serverSequence: seq, kind: 'message',
        authorKind: message.origin === 'system' ? 'system' : message.author.kind === 'human' ? 'user' : 'bot',
        authorBotId: message.authorId, authorName: '', isSelf: message.authorId === selfId,
        content: '', deleted: true, mentions: { all: false, botIds: [] },
        noticeCode: null, planId: null, files: [], attachments: [], createdAt: Date.parse(message.createdAt) || 0,
      };
    }
    const view = projectMessage(message, numericSeq);
    decorateMessage(view, message);
    return view;
  });
  const mainRead = page.snapshot.reads?.find(read => read.thread_key === 'main');
  const last = messages.at(-1);
  const failures = (page.failures ?? []).flatMap(row => {
    const failure = readBotGroupExecutionFailure(row, room.id);
    if (!failure) return [];
    const member = members.find(candidate => candidate.id === failure.botId);
    return [{ ...failure, botName: member ? memberName(member, ownerMembers, selfId) : '' }];
  });
  // A group-Cindy request waiting only on one member is not group activity (bot-group-chat.md 第 9 节):
  // others see nothing of it, and its requester gets a card to choose a computer.
  const waitInput = (row: ChatExecution) => ({ assistant: members.some(member => member.id === row.bot_id && member.assistant === true),
    requesterId: row.requester_id, status: row.status });
  // A turn one of this account's computers already took is not waiting for one.
  const deviceWait = (row: ChatExecution) => room.kind === 'group' && !!page.snapshot.assistantComputers && !row.executor?.deviceId
    && isBotGroupAssistantDeviceWait(waitInput(row), selfId, room.assistant_device_id);
  const assistantDeviceWaits: BotGroupAssistantDeviceWait[] = (page.executions ?? []).filter(deviceWait).map(row => {
    const source = messages.find(message => message.id === row.source_message_id);
    return { executionId: row.id, sourceMessageId: row.source_message_id,
      requestText: source ? mobileMarkdownPreviewText(botGroupMessageSummaryText(source)).slice(0, 120) : '' };
  });
  const executions = (page.executions ?? []).filter(row => ['queued', 'running', 'needs_input', 'stopping'].includes(row.status)
    && !isBotGroupAssistantWaitPrivate(waitInput(row), selfId) && !deviceWait(row));
  // Enqueue time anchors history; it is not an elapsed-work start.
  const publicAddress = room.kind === 'group' && !room.archived && !room.dissolved_at && typeof room.public_address === 'string'
    && /^[a-z0-9][a-z0-9-]{1,22}[a-z0-9]$/.test(room.public_address) ? room.public_address : null;
  const speakers = executions.map(row => {
    const bot = page.snapshot.members.find(member => member.id === row.bot_id);
    const requester = page.snapshot.members.find(member => member.id === row.requester_id);
    const source = [...page.messages, ...page.snapshot.messages].find(message => message.id === row.source_message_id);
    const threadRootId = row.plan_id ? null : row.threadRootId !== undefined ? row.threadRootId : source ? source.threadRootId ?? null : undefined;
    return { sourceMessageId: row.source_message_id, ...(threadRootId !== undefined ? { threadRootId } : {}), botId: row.bot_id, sessionId: null, executionId: row.id,
    isSelfRequested: row.requester_id === selfId,
    ...(bot?.kind === 'bot' && bot.assistant === true && requester ? { requesterName: memberName(requester, ownerMembers, selfId) } : {}),
    ...(row.created_at && Number.isFinite(Date.parse(row.created_at)) ? { timelineAt: Date.parse(row.created_at) } : {}),
    executionStatus: row.status as 'queued' | 'running' | 'needs_input' | 'stopping', stopping: row.status === 'stopping',
    activity: row.plan_id ? 'step' as const : 'reply' as const };
  }).filter(speaker => activityScope === 'group' || speaker.threadRootId === (page.threadRootId ?? null));
  const plans = (page.plans ?? []).map(plan => chatPlanView(plan, page.snapshot, selfId));
  const open = plans.find(plan => ['proposed', 'running', 'waiting'].includes(plan.status));
  const currentStep = open?.steps.find(step => step.position === open.currentStep);
  return { ...(page.snapshot.assistantComputers ? { assistantComputers: page.snapshot.assistantComputers, assistantDeviceId: room.assistant_device_id ?? null } : {}),
    ...(assistantDeviceWaits.length ? { assistantDeviceWaits } : {}), id: room.id, conversationKind: room.kind === 'direct' ? 'direct' : 'group',
    name: room.kind === 'direct' ? active.filter(member => member.id !== selfId).map(member => memberName(member, [])).join(', ') || room.name : room.name,
    ...(room.kind !== 'direct' && room.org_name ? { orgName: room.org_name } : {}),
    ...(room.kind !== 'direct' && room.external === true ? { external: true } : {}),
    ...(room.kind !== 'direct' && page.snapshot.reads ? chatGroupNotificationPreference(room, mainRead) : {}),
    serverBacked: true, supportsGroupLeave: room.kind !== 'direct', dissolvedAt: room.dissolved_at ?? null, archived: room.archived, selfActorId: selfId,
    // Invite links are created by an owner or admin this account controls, as on Desktop.
    canStopAll: false, supportsOwnedStop: true,
    // Every member may share a group's public address; personal links keep their own permission. Only servers with it send the field.
    canInvite: room.kind !== 'direct' && !room.archived && !room.dissolved_at && (!!publicAddress || active.some(member => member.ownerActorId === selfId && (['owner', 'admin'].includes(member.role) || (room.kind === 'group' && room.allow_member_invites === true)))),
    ...(publicAddress ? { publicAddress } : {}),
    topic: room.topic, description: room.description,
    supportsSettingsManagement: room.kind === 'group', supportsMemberRemoval: room.kind === 'group',
    revision: room.revision, members: memberViews, allowMentionAllBots: room.allow_mention_all_bots === true, allowMemberMentionAll: room.allow_member_mention_all === true, allowMemberInvites: room.allow_member_invites === true, replyMode: room.response_mode, speakingMode: room.speaking_mode,
    organizerBotId: room.organizer_id ?? null, projectDir: null, projectDirName: null,
    createdAt: Date.parse(room.created_at), updatedAt: Date.parse(room.updated_at),
    lastMessage: last ? { authorKind: last.authorKind, authorName: last.authorName, preview: mobileMarkdownPreviewText(last.threadShare ? i18next.t(last.isSelf ? 'groupChat.thread.sidebarOwn' : 'groupChat.thread.sidebarOther', { name: last.authorName }) : botGroupMessageSummaryText(last)).slice(0, 80), createdAt: last.createdAt } : null,
    speakingBotIds: speakers.map(speaker => speaker.botId), planningBotId: null,
    openPlan: open ? { id: open.id, status: open.status, currentStep: open.currentStep, stepCount: open.steps.length,
      currentBotName: currentStep?.botName ?? null, currentStepStatus: currentStep?.status ?? null, ...(open.kind ? { kind: open.kind } : {}) } : null,
    plans, messages: projectBotGroupExecutionFailures(messages, failures),
    ...(projectedMessageUpdates.length ? { messageUpdates: projectedMessageUpdates } : {}),
    ...(page.historyRevision ? { historyRevision: page.historyRevision } : {}),
    ...(groupThreads ? { threads: groupThreads } : {}),
    ...(room.kind !== 'direct' && page.snapshot.reads
      ? { threadReadSignature: botGroupThreadReadSignature(page.snapshot.reads, page.snapshot.mentionReadIds) }
      : {}),
    ...(room.kind !== 'direct'
      ? (() => {
          const sig = botGroupThreadMutationSignature(page.snapshot.historicalMutationCursor, page.snapshot.deletedRootIds, page.snapshot.historicalTailCursor);
          return sig ? { threadMutationSignature: sig } : {};
        })()
      : {}),
    ...(page.before !== null && /^\d+$/.test(page.before) && Number.isSafeInteger(Number(page.before))
      ? { pageOldestSequence: Number(page.before) } : {}),
    hasMoreBefore: page.before !== null, round: { canStop: (page.plans ?? []).some(p => canStopBotGroupPlan(p, selfId, (bot, requester) => mayStopWork(members, selfId, bot, requester)) && ['proposed', 'running', 'waiting'].includes(p.status)) || executions.some(e => ['queued', 'running', 'needs_input'].includes(e.status)
        && mayStopWork(members, selfId, e.bot_id, e.requester_id)), status: executions.length ? 'running' : 'idle', speakers, canContinue: false,
      othersActive: executions.some(execution => ['queued', 'running', 'needs_input'].includes(execution.status)
        && !mayStopWork(members, selfId, execution.bot_id, execution.requester_id)) }, supportsAttachments: true };
}

type ChatMe = { actor: { id: string; kind: string }; groupAssistantActorId?: unknown; capabilities?: { groupLifecycleVersion?: number; conversationListStateVersion?: number; groupSingleSpeaker?: number; independentReplies?: number; personalMentionHistory?: number; personalMask?: number; groupMemberAvatar?: number; groupMentionAudiences?: number; groupMemberMentionAll?: number; groupMemberInvites?: number; groupNotificationSettings?: number; groupAssistant?: number; groupThreadIndex?: number } };

export interface ChatThreadListOptions {
  scope?: BotGroupThreadFilter;
  before?: string;
  limit?: number;
  query?: string;
  members?: readonly ChatMember[];
}

export interface ChatThreadListPage {
  threads: BotGroupThreadSummary[];
  hasMore: boolean;
  nextBefore: string | null;
}
/** What every screen of one signed-in account may share: who it is on the Chat Server and the
 * read in flight for it. `request` must be fenced to the account, never to one screen, so a
 * screen that closes cannot fail the read another screen is waiting on. */
export const CHAT_RATE_LIMIT_FALLBACK_MS = 5_000;
export const CHAT_METADATA_RATE_LIMIT_FALLBACK_MS = 15_000;
// Retry-After is advisory. Probe again after ten minutes even if the server sent a far-future date.
const CHAT_MAX_RETRY_WAIT_MS = 10 * 60_000;
export function chatRetryWaitMs(retryAt: number | undefined, now = Date.now()): number {
  if (retryAt === undefined || !Number.isFinite(retryAt)) return 0;
  return Math.min(CHAT_MAX_RETRY_WAIT_MS, Math.max(0, retryAt - now));
}
/** Returns an absolute epoch deadline when the error is a Chat Server 429 rate limit. */
export function chatRateLimitDeadline(error: unknown, fallbackMs = CHAT_RATE_LIMIT_FALLBACK_MS): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const status = 'status' in error ? (error as { status?: unknown }).status : undefined;
  const code = 'code' in error ? (error as { code?: unknown }).code : undefined;
  if (status !== 429 && code !== 'RATE_LIMITED') return undefined;
  const now = Date.now();
  const retryAt = 'retryAt' in error && typeof (error as { retryAt?: unknown }).retryAt === 'number'
    ? (error as { retryAt: number }).retryAt
    : undefined;
  const deadline = Number.isFinite(retryAt) ? retryAt : now + fallbackMs;
  return now + Math.max(1_000, chatRetryWaitMs(deadline, now));
}
/** Secondary metadata (executions/plans/failures) degrades on 429 rate limits (parity with Desktop PR #12616), never on access loss, owner change, or hard server errors. */
export function chatDegradableMetadataError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (chatAccessLost(error)) return false;
  if (error instanceof Error && (error.message === 'OWNER_CHANGED' || error.name === 'AbortError')) return false;
  return chatRateLimitDeadline(error) !== undefined;
}

export interface ChatAccountIdentity {
  request?: ChatRequest;
  known?: { id: string; at: number; capabilities: ChatMe['capabilities'] };
  readGeneration?: number;
  reading?: Promise<{ id: string; capabilities: ChatMe['capabilities'] }>;
  peekHistory?: (human: string) => ChatHistory | undefined;
  /** The newest 「群里的 Cindy」 value this account has read for each group, by room revision, keyed by
   * `<self actor>\n<room>`. Memory only: it goes with the account session and is cleared when the account changes. */
  groupAssistant?: Map<string, { revision: number; assistant: boolean }>;
  /** Screens showing 「群里的 Cindy」, told when `groupAssistant` or `known` changes; see chatGroupAssistantChanged. */
  groupAssistantListeners?: Set<() => void>;
  groupAssistantNotifying?: boolean;
}

/** The account's known 「群里的 Cindy」 values or its `/me` (capability, own actor) changed: open screens recompute.
 * A chat page may record while it renders, so listeners hear about it once that render is over. */
export function chatGroupAssistantChanged(account: ChatAccountIdentity) {
  if (!account.groupAssistantListeners?.size || account.groupAssistantNotifying) return;
  account.groupAssistantNotifying = true;
  queueMicrotask(() => {
    account.groupAssistantNotifying = false;
    for (const listener of [...account.groupAssistantListeners ?? []]) listener();
  });
}

const THREAD_BACKFILL_PAGE_SIZE = 100;
const THREAD_BACKFILL_MAX_PAGES = 10;
const THREAD_HYDRATE_MAX_THREADS = 40;
const THREAD_HYDRATE_CONCURRENCY = 4;
export const THREAD_BACKFILL_MAX_MESSAGES = 400;

export interface ThreadBackfill {
  messages: ChatMessage[];
  roots: Record<string, ChatMessage | null>;
  retryRoots: string[];
  pendingEdits: Set<string>;
}

export function createChatServerClient(request: ChatRequest, personalList = createConversationListState(),
  openHistory?: (human: string) => Promise<ChatHistory>, inviteShares?: ChatInviteShares, account: ChatAccountIdentity = {}) {
  function postMessage(roomId: string, body: ChatSendBody, signal?: AbortSignal) {
    const path = `/conversations/${chatId(roomId)}/messages`;
    return signal ? request<ChatMessage>(path, 'POST', body, undefined, signal)
      : request<ChatMessage>(path, 'POST', body);
  }
  const threadFailures = new Map<string, { attempts: number; at: number }>();
  /**
   * Newest main-chat page per room for its list row, read only while the snapshot holds nothing said
   * to the group (a busy topic filled its newest 100 messages). A later main-chat message lands in the
   * snapshot itself, so the entry is dropped once the snapshot has one again (bot-group-chat.md「群里显示什么」第 2 条).
   */
  const rowMainChats = new Map<string, Promise<ChatMessage[]>>();
  const retryDelays = [30_000, 60_000, 120_000, 240_000, 480_000];
  let historyCache: Promise<ChatHistory> | undefined;
  const cache = () => openHistory ? historyCache ??= identity().then(openHistory).catch(error => { historyCache = undefined; throw error; }) : undefined;
  /** A companion's profile: the preference row, else the companion store (absent on older servers or when switched off). */
  async function companionProfile(actorId: string): Promise<unknown> {
    const rows = await request<Array<{ key?: unknown; value?: unknown }>>(PROFILE_ONLY, 'GET', undefined, chatId(actorId));
    const row = (Array.isArray(rows) ? rows : []).find(candidate => candidate?.key === 'companion.profile.v1');
    if (row) return row.value;
    try {
      const entry = await request<{ deleted?: unknown; value?: unknown; blob?: unknown } | null>(PROFILE_STORED, 'GET', undefined, chatId(actorId));
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || entry.deleted !== false) return undefined;
      if (entry.blob === true) return PROFILE_IN_BUCKET;
      // Desktop keeps the value wrapped with the preference revision it supersedes (companion-cloud/store.ts).
      const wrapped = entry.value as { companionStore?: unknown; value?: unknown } | null;
      return wrapped && typeof wrapped === 'object' && wrapped.companionStore === 1 ? wrapped.value : entry.value;
    } catch (error) {
      // 404: an older server or the store switched off. Anything else is a failed read, not "no profile".
      if (error && typeof error === 'object' && 'status' in error && error.status === 404) return undefined;
      throw error;
    }
  }
  async function readPlans(room: string, messages: readonly ChatMessage[]): Promise<ChatPlan[] | undefined> {
    const ids = [...new Set(messages.map(messagePlanId).filter((id): id is string => id !== null))];
    try {
      // Like Desktop, request historical cards in the displayed window as well as open plans.
      const plans = await request<ChatPlan[]>(`/conversations/${room}/plans${ids.length ? `?ids=${ids.join(',')}` : ''}`);
      if (!Array.isArray(plans)) throw new Error('INVALID_CHAT_RESPONSE');
      return plans;
    } catch (error) {
      // Only a missing route is an older server; access loss and failed reads stay errors.
      if (chatRejection(error, 404, 'NOT_FOUND')) return undefined;
      throw error;
    }
  }
  async function messagePage(room: string, query: string) {
    const stored = await cache();
    return stored ? stored.page<ChatMessage>(room, new URLSearchParams(query)) : request<ChatMessage[]>(`/conversations/${room}/messages?${query}`);
  }
  // Preserve the posted quote through a lost response. Retrying an operation must
  // not change its content/recipients if the original is subsequently edited or removed.
  const postedQuotes = new Map<string, { content: ChatMessage['content']; mentions: string[] }>();
  async function failures(roomId: string, messages: ChatMessage[]): Promise<ChatExecutionFailure[]> {
    const sources = new Set(messages.map(message => chatId(message.id)));
    let value: ChatExecutionFailure[] = [];
    try {
      for (const batch of botGroupExecutionFailureBatches([...sources])) {
        const page = await request<ChatExecutionFailure[]>(`/conversations/${chatId(roomId)}/execution-failures?sourceIds=${batch.join(',')}`);
        if (!Array.isArray(page)) throw new Error('INVALID_CHAT_EXECUTIONS');
        value.push(...page);
      }
    }
    catch (error) {
      if (!error || typeof error !== 'object' || !('status' in error) || error.status !== 404) throw error;
      value = await request<ChatExecutionFailure[]>(`/conversations/${chatId(roomId)}/executions`);
    }
    if (!Array.isArray(value)) throw new Error('INVALID_CHAT_EXECUTIONS');
    return value.filter(row => sources.has(row.source_message_id));
  }
  async function history(roomId: string, before?: string | null, shownIds: string[] = [], attempt = 0): Promise<ChatHistoryPage> {
    const stored = await cache();
    if (!before) stored?.invalidate(roomId);
    const snapshot = await stored?.snapshot(roomId);
    const messages = await messagePage(chatId(roomId), `limit=100${before ? `&before=${chatCursor(before)}` : ''}`);
    if (!Array.isArray(messages)) throw new Error('INVALID_CHAT_MESSAGES');
    const next = messages.length === 100 ? chatCursor(messages.at(-1)!.seq) : null;
    if (before && next && BigInt(next) >= BigInt(before)) throw new Error('INVALID_CHAT_PAGE');
    const projection = await stored?.projection<ChatMessage>(roomId, shownIds);
    if (projection && snapshot?.cacheGeneration !== projection.generation) {
      if (attempt >= 2) throw new Error('CHAT_HISTORY_CHANGED');
      return history(roomId, before, shownIds, attempt + 1);
    }
    return { messages, before: next, ...(projection ? { historyRevision: projection.generation, messageUpdates: projection.messages } : {}) };
  }
  let supportsDissolve = false;
  let supportsListRemoval = false;
  let singleSpeaker = false;
  let independentReplies = false;
  let personalMask = false;
  let supportsPersonalMentionHistory = false;
  let supportsMemberAvatar = false;
  let supportsNotificationSettings = false;
  let supportsMentionAudiences = false;
  let supportsMemberMentionAll = false;
  let supportsMemberInvites = false;
  let supportsGroupAssistant = false;
  let supportsGroupThreadIndex = false;
  function adopt(capabilities: ChatMe['capabilities']) {
    supportsDissolve = capabilities?.groupLifecycleVersion === 1;
    supportsListRemoval = capabilities?.conversationListStateVersion === 1;
    independentReplies = capabilities?.independentReplies === 1;
    singleSpeaker = capabilities?.groupSingleSpeaker === 1;
    supportsPersonalMentionHistory = capabilities?.personalMentionHistory === 1;
    personalMask = capabilities?.personalMask === 1;
    supportsMemberAvatar = capabilities?.groupMemberAvatar === 1;
    supportsNotificationSettings = capabilities?.groupNotificationSettings === 1;
    supportsMentionAudiences = capabilities?.groupMentionAudiences === 1;
    supportsMemberMentionAll = capabilities?.groupMemberMentionAll === 1;
    supportsMemberInvites = capabilities?.groupMemberInvites === 1;
    supportsGroupAssistant = capabilities?.groupAssistant === 1;
    supportsGroupThreadIndex = capabilities?.groupThreadIndex === 1;
  }
  // A screen opened after another already knows what the account's server supports.
  if (account.known) adopt(account.known.capabilities);
  async function identity(options?: { allowStale?: boolean; signal?: AbortSignal }) {
    if (account.known && (options?.allowStale || (openHistory && Date.now() - account.known.at < 60_000))) {
      adopt(account.known.capabilities);
      return account.known.id;
    }
    const generation = account.readGeneration;
    const reading = account.reading ??= (async () => {
      const me = await (account.request ?? request)<ChatMe>('/me');
      if (generation !== account.readGeneration) throw new Error('CHAT_READ_INTERRUPTED');
      if (me.actor.kind !== 'human') throw new Error('INVALID_CHAT_IDENTITY');
      const id = chatId(me.actor.id);
      // As on Desktop, the group's Cindy needs both the capability and a valid actor.
      const capabilities = me.capabilities?.groupAssistant === 1 && !(typeof me.groupAssistantActorId === 'string' && GROUP_ASSISTANT_ID.test(me.groupAssistantActorId))
        ? { ...me.capabilities, groupAssistant: undefined } : me.capabilities;
      account.known = { id, at: Date.now(), capabilities };
      chatGroupAssistantChanged(account);
      return { id, capabilities };
    })().finally(() => { if (account.reading === reading) account.reading = undefined; });
    const me = await raceAbort(reading, options?.signal);
    adopt(me.capabilities);
    return me.id;
  }
  /** Bounded parallel single-message reads; a failure belongs to its own ID. */
  async function fetchMessages(room: string, ids: readonly string[], signal?: AbortSignal): Promise<Map<string, { message: ChatMessage } | { error: unknown }>> {
    const found = new Map<string, { message: ChatMessage } | { error: unknown }>();
    const wanted = [...new Set(ids)];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, wanted.length) }, async () => {
      while (next < wanted.length && !signal?.aborted) {
        const id = wanted[next++]!;
        try { found.set(id, { message: await request<ChatMessage>(`/conversations/${room}/messages/${chatId(id)}`, 'GET', undefined, undefined, signal) }); }
        catch (error) { found.set(id, { error }); }
      }
    }));
    return found;
  }
  async function lookup(room: string, ids: readonly string[]) {
    const stored = await cache();
    return stored ? stored.lookup<ChatMessage>(room, ids) : fetchMessages(room, ids);
  }
  const denied = (error: unknown) => [403, 404, 410].includes((error as { status?: number })?.status ?? 0);
  return {
    async previewInvite(link: string, signal?: AbortSignal): Promise<MobileChatInvitePreview> {
      // A group's public address previews by the address itself; there is no invitation token.
      const address = parseGroupPublicAddress(link);
      if (address) return invitationPreview({ ...await request<MobileChatInvitePreview>('/public-addresses/preview', 'POST', { address }, undefined, signal),
        expiresAt: null, reusable: true, publicAddress: address });
      return invitationPreview(await request<MobileChatInvitePreview>('/invite-links/preview', 'POST', { token: invitationToken(link) }, undefined, signal));
    },
    async acceptInvite(link: string, operationId: string, signal?: AbortSignal): Promise<{ groupId: string }> {
      const address = parseGroupPublicAddress(link);
      const token = address ? null : invitationToken(link);
      if (!/^[a-zA-Z0-9_.:-]{8,160}$/.test(operationId)) throw new Error('INVALID_OPERATION_ID');
      const result = address
        ? await request<{ groupId: string }>('/public-addresses/join', 'POST', { address, operationId }, undefined, signal)
        : await request<{ groupId: string }>('/invite-links/accept', 'POST', { token, operationId }, undefined, signal);
      const groupId = chatId(result?.groupId);
      this.invalidateHistory(groupId, true);
      return { groupId };
    },
    invalidateHistory(room: string, metadata = false) {
      if (metadata) for (const key of threadFailures.keys()) if (key.startsWith(`${room}:`)) threadFailures.delete(key);
      // Open the account's history if this screen has not used it yet: the next read must see this.
      void cache()?.then(value => value.invalidate(room, metadata)).catch(() => undefined); },
    /** The account's own read position, from its POST receipt or its `read.changed` event. Merging
     * it locally keeps reading a room from costing a snapshot download; anything else refreshes. */
    async acceptRead(room: string, value: unknown, threadRootId?: string | null, receipt = false): Promise<boolean> {
      const stored = await cache();
      const read = receipt && value && typeof value === 'object' && !Array.isArray(value) ? { ...value, threadRootId: threadRootId ?? null } : value;
      const applied = !!stored && await stored.readState(room, read, receipt).catch(() => false);
      if (!applied) stored?.invalidate(room, true);
      return applied;
    },
    async refreshHistory(room: string, metadata = false) { const value = await cache(); value?.invalidate(room, metadata); await value?.snapshot(room); },
    /** Synchronous read of an already-authorized in-memory snapshot for instant first-frame display. */
    peekSnapshot(roomId: string): (ChatSnapshot & { cacheGeneration: string }) | undefined {
      const human = account.known?.id;
      if (!human) return undefined;
      try { return account.peekHistory?.(human)?.committedSnapshot<ChatSnapshot>(chatId(roomId)); }
      catch { return undefined; }
    },
    /** Apply an authenticated WebSocket change batch directly into ChatHistory (0 HTTP when contiguous). */
    async receiveChanges(roomId: string, batch: ChatHistoryBatch, subscribedAfter?: string): Promise<string | undefined> {
      const stored = await cache();
      return stored ? stored.receive(chatId(roomId), batch, subscribedAfter) : undefined;
    },
    /** Explicitly clear already-opened ChatHistory on room access loss without triggering network identity lookup. */
    async clearHistory(roomId: string): Promise<void> {
      const human = account.known?.id;
      const existing = (human ? account.peekHistory?.(human) : undefined) ?? (historyCache ? await historyCache.catch(() => undefined) : undefined);
      if (existing) await existing.clear(chatId(roomId));
    },
    personalList,
    async mask(roomId: string, action?: ChatMaskAction, operationId?: string): Promise<ChatMaskState | null> {
      await identity();
      if (action && !BOT_GROUP_PERSONAL_REPLIES_ENABLED) throw new Error('UNSUPPORTED_OPERATION');
      if (!personalMask) return null;
      return request<ChatMaskState>(`/conversations/${chatId(roomId)}/mask`, action ? 'POST' : 'GET',
        action ? { ...action, operationId } : undefined);
    },
    async mentionOriginal(roomId: string, originalId: string) {
      const message = await request<ChatMessage>(`/conversations/${chatId(roomId)}/messages/${chatId(originalId)}`);
      return { messageId: message.id, authorName: message.author.name,
        text: message.deleted ? '' : [contentText(message), mediaNames(message)].filter(Boolean).join('\n'), deleted: message.deleted };
    },
    async maskMentions(roomId: string, before?: string, readIds?: string[], operationId?: string, history = false) {
      await identity();
      if (history && !supportsPersonalMentionHistory) throw new Error('UNSUPPORTED_OPERATION');
      const scope = supportsPersonalMentionHistory ? `&scope=${history ? 'personal-history' : 'personal-unread'}` : '';
      if (!personalMask) return { mentions: [] as ChatMaskMention[], hasMore: false };
      const path = `/conversations/${chatId(roomId)}/mentions`;
      if (readIds?.length) await request(`${path}/read`, 'POST', { operationId, messageIds: readIds.map(chatId) });
      const page = await request<{ messages: Array<ChatMessage & { reply?: { content: ChatMessage['content']; maskAttribution: NonNullable<ChatMessage['maskAttribution']> } }> ; hasMore: boolean }>(`${path}?limit=100${scope}${before ? `&before=${chatCursor(before)}` : ''}`);
      const threadMessages = page.messages.filter(message => !message.deleted && message.threadRootId
        && message.mentionAudience !== 'everyone' && message.mentionAudience !== 'humans');
      return { hasMore: page.hasMore, threadMessages, mentions: page.messages.map((message): ChatMaskMention => ({
        messageId: message.id, sequence: message.seq, threadRootId: message.threadRootId ?? undefined,
        authorName: message.author.name, text: contentText(message),
        ...(message.reply ? { reply: { companion: message.reply.maskAttribution.companion,
          text: message.reply.content.map(block => block.text ?? block.fallback ?? block.caption ?? '').join('\n') } } : {}),
      })) };
    },
    /** 「群里的 Cindy」 as on Desktop: only with the server's groupAssistant; an absent value means on.
     * Every room read (the chat page's and the settings') is recorded, and the newest by revision is shown,
     * so a view built from an older read never shows over a newer one. */
    groupAssistant(room: Pick<ChatRoom, 'id' | 'revision' | 'assistant'>, self: string): { assistantEnabled?: boolean } {
      if (!supportsGroupAssistant) return {};
      const rooms = account.groupAssistant ??= new Map();
      const key = `${self}\n${room.id}`;
      const known = rooms.get(key);
      if (Number.isSafeInteger(room.revision) && (!known || room.revision >= known.revision)) {
        const assistant = room.assistant !== false;
        if (known?.revision !== room.revision || known.assistant !== assistant) { rooms.set(key, { revision: room.revision, assistant }); chatGroupAssistantChanged(account); }
      }
      return { assistantEnabled: rooms.get(key)?.assistant ?? room.assistant !== false };
    },
    /** Tells `listener` whenever knownGroupAssistant may answer differently, until the returned function is called. */
    subscribeGroupAssistant(listener: () => void) {
      const listeners = account.groupAssistantListeners ??= new Set();
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** The newest value this account has read for a group, looked up by the account's own verified actor and the
     * room only, never by what a view carries. `null`: the account's latest `/me` says the server has no switch;
     * `undefined`: nothing known (no `/me` read yet in this account session, or no value read for the room). */
    knownGroupAssistant(roomId: string): boolean | null | undefined {
      const known = account.known;
      if (!known) return undefined;
      if (known.capabilities?.groupAssistant !== 1) return null;
      return account.groupAssistant?.get(`${known.id}\n${roomId}`)?.assistant;
    },
    /** The room revision of that newest value, when the account's /me offers the switch. */
    knownGroupAssistantRevision(roomId: string): number | undefined {
      const known = account.known;
      return known?.capabilities?.groupAssistant === 1 ? account.groupAssistant?.get(`${known.id}\n${roomId}`)?.revision : undefined;
    },
    lifecycleCapabilities: () => ({ supportsPersonalMentionHistory, supportsDissolve, supportsListRemoval, singleSpeaker, supportsMemberAvatar, supportsMentionAudiences, supportsMemberMentionAll, supportsMemberInvites, supportsNotificationSettings, supportsGroupAssistant, supportsGroupThreadIndex, supportsScopedStop: singleSpeaker }),
    async groupSettings(roomId: string) {
      const [snapshot, self] = await Promise.all([
        request<ChatSnapshot>(`/conversations/${chatId(roomId)}/snapshot`), identity(),
      ]);
      if (snapshot.room.id !== roomId || snapshot.room.kind !== 'group' || !Array.isArray(snapshot.members)) throw new Error('INVALID_CHAT_SNAPSHOT');
      return { snapshot, self, manager: chatGroupManager(snapshot, self) };
    },
    /**
     * The server rechecks the selected owned actor's live role for every write. Your own
     * identity, grants and teammates are written as yourself (no `managerId`).
     */
    async manageGroup(roomId: string, managerId: string | undefined, action: ChatGroupSettingsAction, operationId: string) {
      if (action.type === 'assistantDevice') {
        const saved = await request(`/conversations/${chatId(roomId)}/assistant-device`, 'POST', { operationId, deviceId: action.deviceId });
        (await cache())?.invalidate(roomId, true);
        return saved;
      }
      if (action.type === 'notifications') {
        await identity();
        if (!supportsNotificationSettings) throw new Error('CHAT_UNAVAILABLE');
        if (!['all', 'mentions', 'none'].includes(action.mode)) throw new Error('INVALID_PARAMS');
        const saved = await request(`/conversations/${chatId(roomId)}/read`, 'POST', { operationId, readSeq: '0', notificationMode: action.mode });
        const stored = await cache(); stored?.invalidate(roomId, true);
        return saved;
      }
      // As on Desktop: an older server has no group Cindy switch to write.
      if (action.type === 'update' && action.assistant !== undefined) {
        await identity();
        if (!supportsGroupAssistant) throw new Error('CHAT_UNAVAILABLE');
      }
      const [route, method] = SETTINGS_ROUTES[action.type];
      const { type: _type, ...body } = action;
      return request(`/conversations/${chatId(roomId)}${route}`, method, { operationId, ...body }, managerId ? chatId(managerId) : undefined);
    },
    /** The group's public address under this edition's share site; the same link for every member. */
    publicAddressLink(address: string): string {
      if (!inviteShares) throw new Error('CHAT_ENDPOINT_UNAVAILABLE');
      return inviteShares.publicAddress(address);
    },
    /** A reusable or expiring join link; the server checks current invitation rights. */
    async createInvite(roomId: string, managerId: string, operationId: string): Promise<ChatInviteLink> {
      if (!inviteShares) throw new Error('CHAT_ENDPOINT_UNAVAILABLE');
      const invite = await request<{ token?: unknown; expiresAt?: unknown; reusable?: unknown }>(`/conversations/${chatId(roomId)}/invite-links`, 'POST', { operationId }, chatId(managerId));
      const expiresAt = typeof invite?.expiresAt === 'string' && Number.isFinite(Date.parse(invite.expiresAt)) ? invite.expiresAt : invite?.expiresAt === null ? null : undefined;
      const reusable = typeof invite?.reusable === 'boolean' ? invite.reusable : undefined;
      if (typeof invite?.token !== 'string' || !INVITE_TOKEN.test(invite.token) || expiresAt === undefined || (expiresAt === null && reusable !== true)) throw new Error('CHAT_RESPONSE_INVALID');
      const link = await inviteShares.create(roomId, invite.token, managerId);
      return { link, expiresAt, ...(reusable !== undefined ? { reusable } : {}) };
    },
    async revokeInvite(roomId: string, managerId: string, link: string, operationId: string) {
      const shareId = parseChatInvitationShareId(link);
      if (shareId && !inviteShares) throw new Error('CHAT_ENDPOINT_UNAVAILABLE');
      const token = shareId ? await inviteShares!.resolve(shareId) : parseChatInvitationToken(link);
      if (!token || !INVITE_TOKEN.test(token)) throw new Error('INVALID_INVITE_LINK');
      const result = await request<{ revoked?: unknown }>(`/conversations/${chatId(roomId)}/invite-links/revoke`, 'POST', { token, operationId }, chatId(managerId));
      if (result?.revoked !== true) throw new Error('CHAT_RESPONSE_INVALID');
      if (shareId) await inviteShares!.revoked(shareId);
    },
    interruptPendingReads() {
      if (account.reading) { account.readGeneration = (account.readGeneration ?? 0) + 1; account.reading = undefined; }
      personalList.interruptPendingSync();
    },
    async syncListState(force = false, options?: { allowStaleIdentity?: boolean; signal?: AbortSignal }) {
      await identity({ allowStale: options?.allowStaleIdentity, signal: options?.signal });
      if (supportsListRemoval) await raceAbort(force ? personalList.sync(request) : personalList.ensureSynced(request), options?.signal);
    },
    async resyncListState() { await identity(); if (supportsListRemoval) await personalList.resync(request); },
    async hide(roomId: string, operationId: string) {
      await identity();
      if (!supportsListRemoval) throw new Error('LIFECYCLE_UNAVAILABLE');
      await personalList.setHidden(request, chatId(roomId), true, operationId);
    },
    async dissolve(roomId: string, expectedRevision: unknown, operationId: string) {
      const self = await identity();
      if (!supportsDissolve) throw new Error('LIFECYCLE_UNAVAILABLE');
      if (!Number.isSafeInteger(expectedRevision) || Number(expectedRevision) < 1) throw new Error('REVISION_CONFLICT');
      const snapshot = await request<ChatSnapshot>(`/conversations/${chatId(roomId)}/snapshot`);
      if (snapshot.room.kind !== 'group') throw new Error('GROUP_REQUIRED');
      const owner = snapshot.members.find(m => m.state === 'joined' && m.role === 'owner' && (m.id === self || m.ownerActorId === self));
      if (!owner) throw new Error('OWNER_REQUIRED');
      const result = await request<{ revision: number; dissolvedAt: string; dissolvedBy: string }>(`/conversations/${roomId}/dissolve`, 'POST', { operationId, expectedRevision }, owner.id);
      if (!Number.isSafeInteger(result?.revision) || result.revision < 1 || !Number.isFinite(Date.parse(result.dissolvedAt))) throw new Error('INVALID_CHAT_RESPONSE');
      chatId(result.dissolvedBy);
    },
    async leave(roomId: string, operationId: string) {
      const self = await identity();
      const snapshot = await request<ChatSnapshot>(`/conversations/${chatId(roomId)}/snapshot`);
      if (snapshot.room.kind !== 'group') throw new Error('GROUP_REQUIRED');
      await request(`/conversations/${roomId}/members`, 'POST', { operationId, actorId: self, action: 'leave' });
    },
    async list(): Promise<ChatRoom[]> {
      const rooms = new Map<string, ChatRoom>();
      let after: string | undefined;
      do {
        const page = await request<ChatRoom[]>(`/conversations?limit=100${after ? `&after=${after}` : ''}`);
        if (!Array.isArray(page)) throw new Error('INVALID_CHAT_LIST');
        for (const room of page) {
          chatId(room.id);
          if (!['direct', 'group', 'channel'].includes(room.kind)) throw new Error('INVALID_CHAT_LIST');
          if (room.state === 'joined' && room.kind === 'group' && !personalList.hidden(room.id)) rooms.set(room.id, room);
        }
        const next = page.length === 100 ? chatId(page.at(-1)!.id) : undefined;
        if (next && next === after) throw new Error('INVALID_CHAT_PAGE');
        after = next;
      } while (after);
      return [...rooms.values()].filter(room => !personalList.hidden(room.id));
    },
    async me(options?: { allowStale?: boolean; signal?: AbortSignal }): Promise<string> {
      return identity(options);
    },
    /** Server feature switches; an older server without them keeps per-computer companions. */
    async capabilities(): Promise<ChatCapabilities> {
      const me = await request<{ actor?: { kind?: string }; capabilities?: { companionHome?: unknown } }>('/me');
      return { companionHome: me?.actor?.kind === 'human' && me.capabilities?.companionHome === true };
    },
    async actors(): Promise<ChatActor[]> {
      const rows = await request<Array<ChatActor & { disabled?: unknown }>>('/actors');
      if (!Array.isArray(rows)) throw new Error('INVALID_CHAT_ACTORS');
      return rows.flatMap(row => {
        // Retired in the cloud (deleted on its main computer): not a companion any more.
        if (row.disabled === true) return [];
        try { chatId(row.id); } catch { return []; }
        if (typeof row.externalId !== 'string' && row.externalId != null) return [];
        return [{ id: row.id, kind: String(row.kind), externalId: row.externalId ?? '', name: typeof row.name === 'string' ? row.name : '',
          avatar: typeof row.avatar === 'string' ? row.avatar : null, homeDeviceId: typeof row.homeDeviceId === 'string' && row.homeDeviceId ? row.homeDeviceId : null }];
      });
    },
    /** Same preset identity as Desktop. Read profile metadata only; never infer from a name/avatar. */
    async cindyCompanionIds(actors: readonly ChatActor[], previous: readonly string[] = [], current = () => true): Promise<string[]> {
      const ids: string[] = [];
      for (const actor of actors) {
        if (!current()) break;
        if (actor.kind !== 'bot') continue;
        if (actor.externalId === 'cindy-default') { ids.push(actor.externalId); continue; }
        try {
          const value = await companionProfile(actor.id);
          if (value === PROFILE_IN_BUCKET) { if (previous.includes(actor.externalId)) ids.push(actor.externalId); continue; }
          const profile = value as { templateId?: unknown; soul?: unknown } | undefined;
          if (profile?.templateId === 'cindy' || (typeof profile?.soul === 'string' && inferBotTemplatePresetId(profile.soul) === 'cindy')) ids.push(actor.externalId);
        } catch { if (previous.includes(actor.externalId)) ids.push(actor.externalId); }
      }
      return ids;
    },
    /** The main computer has uploaded the profile snapshot another computer builds the companion from. */
    async hasProfileSnapshot(actorId: string): Promise<boolean> {
      const stored = await companionProfile(actorId);
      // Only Desktop writes the bucket copy, from a complete snapshot.
      if (stored === PROFILE_IN_BUCKET) return true;
      // Same check as Desktop (companion-cloud/uploader.ts isCompanionProfileSnapshot): a complete profile.
      const value = stored as Record<string, unknown> | null | undefined;
      return !!value && typeof value === 'object' && !Array.isArray(value)
        && ['name', 'description', 'soul', 'systemPrompt', 'user'].every(field => typeof value[field] === 'string');
    },
    /** Move a companion's main computer only if it is still `expected` (no two devices race it). */
    async setHome(actorId: string, homeDeviceId: string, expected: string | null): Promise<ChatSetHomeResult> {
      try {
        const actor = await request<{ homeDeviceId?: unknown } | null>(`/actors/${chatId(actorId)}`, 'PATCH', { homeDeviceId, expectedHomeDeviceId: expected });
        return { ok: true, homeDeviceId: typeof actor?.homeDeviceId === 'string' ? actor.homeDeviceId : homeDeviceId };
      } catch (error) {
        const conflict = chatRejection(error, 409, 'HOME_DEVICE_CONFLICT');
        if (!conflict) throw error;
        return { ok: false, homeDeviceId: typeof conflict.homeDeviceId === 'string' && conflict.homeDeviceId ? conflict.homeDeviceId : null };
      }
    },
    /**
     * The companion's fixed 1:1 room. Every device asks with the same operation and gets the same
     * room; a room first created under another name answers OPERATION_CONFLICT, then the name-keyed
     * operation (the desktop's) resolves the same room.
     */
    async companionRoom(actorId: string, name: string, hash: (text: string) => Promise<string>): Promise<string> {
      const body = { kind: 'direct', name: name.trim().slice(0, 160) || '伙伴', participants: [chatId(actorId)], sourceId: actorId };
      let room: { id: string };
      try {
        room = await request<{ id: string }>('/conversations', 'POST', { operationId: `companion-room:${actorId}`, ...body });
      } catch (error) {
        if (!chatRejection(error, 409, 'OPERATION_CONFLICT')) throw error;
        const suffix = (await hash(body.name)).slice(0, 12);
        room = await request<{ id: string }>('/conversations', 'POST', { operationId: `companion-room:${actorId}:${suffix}`, ...body });
      }
      return chatId(room?.id ?? '');
    },
    /** Main-timeline messages of any room kind (a companion's room is `direct`), newest first. */
    history,
    async message(roomId: string, messageId: string): Promise<ChatMessage> {
      const room = chatId(roomId), id = chatId(messageId);
      const stored = await cache();
      return stored ? stored.message<ChatMessage>(room, id) : request<ChatMessage>(`/conversations/${room}/messages/${id}`);
    },
    /** Read-only roster state; independent of message heads because an approval can arrive silently. */
    async rowMainChat(roomId: string, snapshot: ChatSnapshot): Promise<ChatMessage[] | undefined> {
      const room = chatId(roomId);
      if (!snapshot.messages.length || botGroupListMessage(snapshot.messages)) { rowMainChats.delete(room); return undefined; }
      let entry = rowMainChats.get(room);
      if (!entry) {
        // No threadRootId: the server returns main-chat messages only.
        entry = messagePage(room, 'limit=20').catch(() => { rowMainChats.delete(room); return [] as ChatMessage[]; });
        rowMainChats.set(room, entry);
        if (rowMainChats.size > 64) rowMainChats.delete(rowMainChats.keys().next().value!);
      }
      return entry;
    },
    async rosterActivity(roomId: string, snapshot: ChatSnapshot): Promise<TeammateActivity | undefined> {
      const room = chatId(roomId);
      const results = await Promise.allSettled([
        request<ChatExecution[]>(`/conversations/${room}/executions`),
        request<Array<Partial<ChatPlan> & { id?: string; status: string }>>(`/conversations/${room}/plans`),
      ]);
      // Older servers can lack these reads. Never manufacture a result from an ordinary unread message.
      if (results.some(result => result.status === 'rejected')) return undefined;
      const executions = results[0].status === 'fulfilled' ? results[0].value : [];
      let plans = results[1].status === 'fulfilled' ? results[1].value : [];
      if (!Array.isArray(executions) || !Array.isArray(plans)) return undefined;
      const last = botGroupListMessage(snapshot.messages);
      const lastMessageAt = last ? Date.parse(last.createdAt) : 0;
      // Closed plans may no longer be in the server's default window. Only a
      // failure inside teammateChatActivity's alert time window needs this read.
      const missingPlans = [...new Set(executions.flatMap(row => row.status === 'failed' && row.plan_id
        && row.updated_at && Number.isFinite(Date.parse(row.updated_at)) && Date.parse(row.updated_at) >= lastMessageAt
        && !plans.some(plan => plan.id === row.plan_id) ? [chatId(row.plan_id)] : []))];
      if (missingPlans.length) {
        const closed = await request<Array<Partial<ChatPlan> & { id?: string; status: string }>>(`/conversations/${room}/plans?ids=${missingPlans.join(',')}`).catch(() => []);
        if (Array.isArray(closed)) plans = [...plans, ...closed];
      }
      // Another member's private group-Cindy wait is not this account's to answer (bot-group-chat.md 第 9 节).
      // The roster reads no identity of its own; before one is known, no such wait is treated as ours.
      const selfId = account.known?.id ?? '';
      const answerable = executions.filter(row => !isBotGroupAssistantWaitPrivate({ requesterId: row.requester_id, status: row.status,
        assistant: snapshot.members.some(member => member.id === row.bot_id && member.assistant === true) }, selfId));
      return teammateChatActivity({ executions: answerable, plans, archived: snapshot.room.archived, lastMessageAt });
    },
    async snapshot(roomId: string, metadata = false): Promise<ChatSnapshot> {
      const stored = await cache();
      let value: ChatSnapshot;
      if (stored) { stored.invalidate(roomId, metadata); value = await stored.snapshot<ChatSnapshot>(chatId(roomId)); }
      else value = await request(`/conversations/${chatId(roomId)}/snapshot`);
      // A readable room may put images (emoji, previews) in the image cache again.
      noteChatServerMediaAuthorized(roomId);
      return value;
    },
    async members(roomId: string, signal?: AbortSignal): Promise<ChatMember[]> {
      const members = await request<ChatMember[]>(`/conversations/${chatId(roomId)}/members`, 'GET', undefined, undefined, signal);
      if (!Array.isArray(members)) throw new Error('INVALID_CHAT_MEMBERS');
      return members;
    },
    /** `shown` is the page this screen read moments ago. While the room's change cursor and
     * history generation have not moved, nothing in the room changed (messages, executions and
     * plans all advance that cursor), so only the personal metadata in the snapshot is replaced. */
    async load(roomId: string, oldest?: string, threadRootId?: string, attempt = 0, shown?: ChatPage, options?: ChatLoadOptions): Promise<ChatPage> {
      const room = chatId(roomId);
      const threadQuery = threadRootId ? `&threadRootId=${chatId(threadRootId)}` : '';
      const stored = await cache();
      const snapshot = stored ? await stored.snapshot<ChatSnapshot>(room) : await request<ChatSnapshot>(`/conversations/${room}/snapshot`);
      if (snapshot.room.id !== room || !Array.isArray(snapshot.members)) throw new Error('INVALID_CHAT_SNAPSHOT');
      chatCursor(snapshot.cursor);
      if (shown && !shown.metadataIncomplete && snapshot.cacheGeneration !== undefined && shown.historyRevision === snapshot.cacheGeneration
        && shown.snapshot.room.id === room && shown.snapshot.cursor === snapshot.cursor && shown.threadRootId === threadRootId) {
        return { ...shown, snapshot, messageUpdates: undefined };
      }
      const previous = options?.previous;
      const skipMetadata = !!options?.skipMetadata && !!previous;
      // Read after the snapshot's cursor, so a later change is still announced after it. It
      // does not depend on the message page; let both travel together.
      const executionsRead = skipMetadata ? undefined : request<ChatExecution[]>(`/conversations/${room}/executions`);
      executionsRead?.catch(() => undefined); // Reported below; an earlier failure must not leave it unhandled.
      // Snapshot includes Thread replies; the message endpoint selects the main timeline.
      let batch = await messagePage(room, `limit=100${threadQuery}`);
      const messages = [...batch];
      let before = batch.length === 100 ? chatCursor(batch.at(-1)!.seq) : null;
      // Reauthorize and re-read the displayed window on invalidation, including edits/removals.
      // Only cap actual uncached network fetches so deeply scrolled rooms served from the local
      // ChatHistory cache never truncate on foreground/push; preserve `before` for manual scrollback.
      const maxNetworkBackfill = options?.maxBackfillNetworkPages ?? CHAT_LOAD_MAX_BACKFILL_PAGES;
      let networkBackfillPages = 0;
      while (oldest && before && networkBackfillPages < maxNetworkBackfill && BigInt(before) > BigInt(chatCursor(oldest))) {
        const query = `limit=100&before=${before}${threadQuery}`;
        const cachedLocally = stored?.hasCachedPage?.(room, new URLSearchParams(query)) === true;
        batch = await messagePage(room, query);
        if (!cachedLocally) networkBackfillPages += 1;
        const next = batch.length === 100 ? chatCursor(batch.at(-1)!.seq) : null;
        if (next && BigInt(next) >= BigInt(before)) throw new Error('INVALID_CHAT_PAGE');
        messages.push(...batch); before = next;
      }
      if (threadRootId) {
        try {
          const root = stored ? await stored.message<ChatMessage>(room, chatId(threadRootId))
            : await request<ChatMessage>(`/conversations/${room}/messages/${chatId(threadRootId)}`);
          messages.push(root);
        } catch (error) {
          // Replies were authorized above. A missing root is not room-wide access
          // loss: retain these replies, but let the UI disable further sends.
          // Other 404s and permission failures must still clear unauthorized history.
          if (!chatRejection(error, 404, 'MESSAGE_NOT_FOUND')) throw error;
        }
      }
      const needsPlansForNewCard = skipMetadata && snapshot.room.kind === 'group' && !threadRootId
        && messages.some(message => {
          const planId = messagePlanId(message);
          return planId !== null && !(previous?.plans ?? []).some(plan => plan.id === planId);
        });
      const shouldReadMetadata = !skipMetadata || needsPlansForNewCard;
      const messagesChanged = !previous
        || previous.snapshot.cursor !== snapshot.cursor
        || previous.messages.length !== messages.length
        || previous.messages[0]?.id !== messages[0]?.id
        || previous.messages[0]?.revision !== messages[0]?.revision;
      const shownMessageIds = options?.shownMessageIds?.length ? [...new Set(options.shownMessageIds)] : [];
      if (shouldReadMetadata && options?.onMessages && messagesChanged) {
        const earlyProjection = await stored?.projection<ChatMessage>(room, shownMessageIds);
        if (!earlyProjection || snapshot.cacheGeneration === earlyProjection.generation) {
          const cachedMessages = stored?.cachedMessages?.<ChatMessage>(room);
          options.onMessages({
            snapshot, messages, before,
            ...(earlyProjection?.messages.length ? { messageUpdates: earlyProjection.messages } : {}),
            ...(cachedMessages?.length ? { cachedMessages } : {}),
            ...(previous?.plans ? { plans: previous.plans } : {}),
            ...(earlyProjection ? { historyRevision: earlyProjection.generation } : {}),
            ...(threadRootId ? { threadRootId } : {}),
            ...(previous?.failures ? { failures: previous.failures } : {}),
            ...(previous?.executions ? { executions: previous.executions } : {}),
            metadataIncomplete: true,
            ...(previous?.metadataRetryAt ? { metadataRetryAt: previous.metadataRetryAt } : {}),
          });
        }
      }
      let executions: ChatExecution[] | undefined = previous?.executions;
      let executionFailures: ChatExecutionFailure[] | undefined = previous?.failures;
      let plans: ChatPlan[] | undefined = previous?.plans;
      let metadataIncomplete = shouldReadMetadata ? false : !!previous?.metadataIncomplete;
      let metadataRetryAt: number | undefined = shouldReadMetadata ? undefined : previous?.metadataRetryAt;
      const noteMetadataFailure = (reason: unknown) => {
        if (!chatDegradableMetadataError(reason)) throw reason;
        metadataIncomplete = true;
        const deadline = chatRateLimitDeadline(reason, CHAT_METADATA_RATE_LIMIT_FALLBACK_MS) ?? Date.now() + 2_000;
        metadataRetryAt = Math.max(metadataRetryAt ?? 0, deadline);
      };
      if (shouldReadMetadata) {
        // Use the same execution snapshot for running status and stop controls. Failure notices
        // and plan cards only need the page's message IDs; none of the three waits for another.
        // Non-degradable failures (e.g. 403 NOT_MEMBER) reject Promise.all immediately without
        // waiting for slower sibling metadata reads.
        const degrade = <T>(promise: Promise<T>, fallback: T): Promise<T> =>
          promise.catch(reason => { noteMetadataFailure(reason); return fallback; });
        const [nextExecutions, nextFailures, nextPlans] = await Promise.all([
          degrade(executionsRead ?? request<ChatExecution[]>(`/conversations/${room}/executions`), executions),
          degrade(failures(room, messages), executionFailures),
          snapshot.room.kind === 'group' && !threadRootId ? degrade(readPlans(room, messages), plans) : Promise.resolve(plans),
        ]);
        executions = nextExecutions;
        executionFailures = nextFailures;
        plans = nextPlans;
        const sourceMessages = new Map<string, ChatMessage | undefined>([...snapshot.messages, ...messages].map(message => [message.id, message]));
        const live = (Array.isArray(executions) ? executions : [])
          .filter(execution => !execution.plan_id && ['queued', 'running', 'needs_input', 'stopping'].includes(execution.status));
        const unknown = [...new Set(live.map(execution => execution.source_message_id).filter(id => !sourceMessages.has(id)))];
        if (unknown.length) {
          try {
            for (const [id, result] of await lookup(room, unknown.map(chatId))) {
              // Source-level denial leaves this execution unresolved, not the readable room.
              if ('error' in result && !denied(result.error)) {
                noteMetadataFailure(result.error);
                continue;
              }
              sourceMessages.set(id, 'message' in result ? result.message : undefined);
            }
          } catch (error) {
            noteMetadataFailure(error);
          }
        }
        for (const execution of live) {
          const source = sourceMessages.get(execution.source_message_id);
          if (source) execution.threadRootId = source.threadRootId ?? null;
        }
      }
      const projection = await stored?.projection<ChatMessage>(room, shownMessageIds);
      if (projection && snapshot.cacheGeneration !== projection.generation) {
        if (attempt >= 2) throw new Error('CHAT_HISTORY_CHANGED');
        return this.load(roomId, undefined, threadRootId, attempt + 1, undefined, options);
      }
      const cachedMessages = stored?.cachedMessages?.<ChatMessage>(room);
      return { snapshot, messages, before, ...(plans ? { plans } : {}), ...(projection ? { historyRevision: projection.generation } : {}),
        ...(projection?.messages.length ? { messageUpdates: projection.messages } : {}),
        ...(cachedMessages?.length ? { cachedMessages } : {}),
        ...(threadRootId ? { threadRootId } : {}), failures: executionFailures ?? [],
        ...(Array.isArray(executions) ? { executions } : {}),
        ...(metadataIncomplete ? { metadataIncomplete: true, ...(metadataRetryAt ? { metadataRetryAt } : {}) } : {}) };
    },
    /** Bounded historical backfill for the in-group 话题 index without bloating durable room history. */
    async backfillThreads(roomId: string, snapshot: ChatSnapshot, seedMessages: readonly ChatMessage[], signal?: AbortSignal,
      mentions: readonly ChatMessage[] = [], previous?: ThreadBackfill, previousCoveredCursor?: string): Promise<ThreadBackfill> {
      const room = chatId(roomId);
      const stored = await cache();
      const byId = new Map<string, ChatMessage>();
      const put = (m: ChatMessage) => {
        const existing = byId.get(m.id);
        if (!existing || (m.revision ?? 0) >= (existing.revision ?? 0)) byId.set(m.id, m);
      };
      for (const m of [...(previous?.messages ?? []), ...mentions, ...(stored?.cachedMessages?.<ChatMessage>(room) ?? []), ...seedMessages, ...snapshot.messages]) put(m);
      const pendingEdits = new Set(previous?.pendingEdits);
      for (const id of pendingEdits) byId.delete(id);
      if (pendingEdits.size) {
        const batch = [...pendingEdits].slice(0, THREAD_HYDRATE_MAX_THREADS);
        for (const [id, result] of await fetchMessages(room, batch, signal)) {
          if ('message' in result) put(result.message);
          else if (!denied(result.error)) continue;
          pendingEdits.delete(id);
        }
      }
      if (seedMessages.length >= THREAD_BACKFILL_PAGE_SIZE || snapshot.messages.length >= THREAD_BACKFILL_PAGE_SIZE) {
        const incremental = !!previous && previousCoveredCursor !== undefined;
        // Incremental gap scans anchor on the contiguous snapshot tail (seedMessages may still carry pre-gap pages).
        let minSeq = (incremental ? snapshot.messages : [...seedMessages, ...snapshot.messages].filter(m => !m.threadRootId))
          .reduce<bigint | null>((min, m) => {
            const seq = BigInt(chatCursor(m.seq));
            return min === null || seq < min ? seq : min;
          }, null);
        const stopAtSeq = incremental ? BigInt(chatCursor(previousCoveredCursor!)) : 0n;
        const needScan = minSeq !== null && minSeq > 1n
          && (!previous || (incremental && snapshot.messages.length >= THREAD_BACKFILL_PAGE_SIZE && minSeq > stopAtSeq));
        for (let step = 0; needScan && step < THREAD_BACKFILL_MAX_PAGES && minSeq !== null && minSeq > 1n && minSeq > stopAtSeq; step += 1) {
          if (signal?.aborted) break;
          const query = new URLSearchParams({ limit: String(THREAD_BACKFILL_PAGE_SIZE), before: String(minSeq) });
          const batch = await request<ChatMessage[]>(`/conversations/${room}/messages?${query}`, 'GET', undefined, undefined, signal);
          if (!Array.isArray(batch) || !batch.length) break;
          for (const m of batch) {
            if (m.threadRootId || (!m.deleted && (m.replyCount ?? 0) > 0)) put(m);
          }
          let nextMin = minSeq;
          for (const m of batch) {
            const seq = BigInt(chatCursor(m.seq));
            if (seq < nextMin) nextMin = seq;
          }
          if (batch.length < THREAD_BACKFILL_PAGE_SIZE || nextMin >= minSeq) break;
          minSeq = nextMin;
        }
      }
      const rootIds = new Set<string>();
      const mentionRoots = new Set(mentions.flatMap(message => message.threadRootId ?? []));
      const followedRoots = new Set<string>();
      const priorityRootIds = new Set(mentionRoots);
      const latestSeqByRoot = new Map<string, bigint>();
      const noteSeq = (rootId: string, seqStr: string) => {
        const seq = BigInt(chatCursor(seqStr));
        const prev = latestSeqByRoot.get(rootId);
        if (prev === undefined || seq > prev) latestSeqByRoot.set(rootId, seq);
      };
      for (const m of byId.values()) {
        if (m.threadRootId) {
          rootIds.add(m.threadRootId);
          noteSeq(m.threadRootId, m.seq);
        } else if (!m.deleted && (m.replyCount ?? 0) > 0) {
          rootIds.add(m.id);
          noteSeq(m.id, m.seq);
        }
      }
      for (const read of snapshot.reads ?? []) {
        if (read.thread_key !== 'main') {
          rootIds.add(read.thread_key);
          priorityRootIds.add(read.thread_key);
          if (read.following) followedRoots.add(read.thread_key);
          if (read.read_seq) noteSeq(read.thread_key, read.read_seq);
        }
      }
      const isKnownDeletedRoot = (id: string) => {
        const local = byId.get(id);
        if (local) return local.deleted === true;
        const prev = previous?.roots[id];
        return prev === null || prev?.deleted === true;
      };
      const orderedLiveRootIds = [...rootIds]
        .filter(id => !isKnownDeletedRoot(id))
        .sort((a, b) => {
          const mentionDiff = Number(mentionRoots.has(b)) - Number(mentionRoots.has(a));
          if (mentionDiff) return mentionDiff;
          const followDiff = Number(followedRoots.has(b)) - Number(followedRoots.has(a));
          if (followDiff) return followDiff;
          const prioDiff = Number(priorityRootIds.has(b)) - Number(priorityRootIds.has(a));
          if (prioDiff !== 0) return prioDiff;
          const diff = (latestSeqByRoot.get(b) ?? 0n) - (latestSeqByRoot.get(a) ?? 0n);
          return diff > 0n ? 1 : diff < 0n ? -1 : 0;
        });
      const retryRoots = new Set<string>();
      const roots: Record<string, ChatMessage | null> = {};
      for (const id of rootIds) {
        const local = byId.get(id);
        if (local) {
          if (local.deleted) roots[id] = local;
          continue;
        }
        const prev = previous?.roots[id];
        if (prev === null || prev?.deleted) roots[id] = prev;
      }
      const missingRoots = orderedLiveRootIds
        .slice(0, THREAD_HYDRATE_MAX_THREADS)
        .filter(id => !byId.has(id) && roots[id] !== null);
      if (missingRoots.length && !signal?.aborted) {
        for (const [id, result] of await lookup(room, missingRoots.map(chatId))) {
          if ('message' in result) { put(result.message); roots[id] = result.message; }
          else if (denied(result.error)) roots[id] = null;
          else retryRoots.add(id);
        }
      }
      const replyCounts = new Map<string, number>();
      for (const m of byId.values()) {
        if (m.threadRootId && !m.deleted && m.origin !== 'system') {
          replyCounts.set(m.threadRootId, (replyCounts.get(m.threadRootId) ?? 0) + 1);
        }
      }
      const needReplies = orderedLiveRootIds
        .filter(id => roots[id] !== null && byId.get(id)?.deleted !== true)
        .slice(0, THREAD_HYDRATE_MAX_THREADS)
        .filter(id => {
          if (retryRoots.has(id)) return false;
          const root = byId.get(id);
          const expected = Math.min(root?.replyCount ?? 1, THREAD_BACKFILL_PAGE_SIZE);
          return (replyCounts.get(id) ?? 0) < expected;
        });
      if (needReplies.length && !signal?.aborted && snapshot.messages.length >= THREAD_BACKFILL_PAGE_SIZE) {
        let cursor = 0;
        const workers = Math.min(THREAD_HYDRATE_CONCURRENCY, needReplies.length);
        await Promise.all(Array.from({ length: workers }, async () => {
          while (cursor < needReplies.length && !signal?.aborted) {
            const rootId = needReplies[cursor++]!;
            try {
              const query = new URLSearchParams({ threadRootId: rootId, limit: String(THREAD_BACKFILL_PAGE_SIZE) });
              const batch = await request<ChatMessage[]>(`/conversations/${room}/messages?${query}`, 'GET', undefined, undefined, signal);
              if (!Array.isArray(batch)) throw new Error('INVALID_CHAT_MESSAGES');
              for (const m of batch) put(m);
            } catch (error) {
              if (denied(error)) roots[rootId] = null;
              else retryRoots.add(rootId);
              if ((error as { status?: number })?.status === 429) cursor = needReplies.length;
            }
          }
        }));
      }
      const mentionIds = new Set(mentions.map(message => message.id));
      const keepMention = (id: string) => mentionIds.has(id) || mentionRoots.has(id);
      const messages = [...byId.values()]
        .filter(m => !!m.threadRootId || (!m.deleted && (m.replyCount ?? 0) > 0))
        .sort((a, b) => {
          const priority = Number(keepMention(b.id)) - Number(keepMention(a.id));
          if (priority) return priority;
          const diff = BigInt(chatCursor(b.seq)) - BigInt(chatCursor(a.seq));
          return diff > 0n ? 1 : diff < 0n ? -1 : 0;
        })
        .slice(0, THREAD_BACKFILL_MAX_MESSAGES);
      return { messages, roots, retryRoots: [...retryRoots], pendingEdits };
    },
    async actPlan(roomId: string, plan: ChatPlan, input: ChatPlanAction, operationId: string, current = () => true, signal?: AbortSignal) {
      const room = chatId(roomId);
      const planId = chatId(plan.id);
      if (!Number.isSafeInteger(plan.revision) || plan.revision < 1) throw new Error('INVALID_CHAT_RESPONSE');
      if (!current()) throw new Error('OWNER_CHANGED');
      const [snapshot, self] = await Promise.all([
        request<ChatSnapshot>(`/conversations/${room}/snapshot`), identity(),
      ]);
      if (!current()) throw new Error('OWNER_CHANGED');
      if (snapshot.room.id !== room || snapshot.room.kind !== 'group') throw new Error('GROUP_REQUIRED');
      if (snapshot.room.archived) throw new Error('GROUP_ARCHIVED');
      if (snapshot.room.dissolved_at) throw new Error('GROUP_DISSOLVED');
      const manager = plan.creator_id === self ? undefined : chatGroupManager(snapshot, self);
      if (plan.creator_id !== self && !manager) throw new Error('ROLE_REQUIRED');
      const step = plan.steps.find(step => step.position === plan.current_step);
      const action = input.action === 'dismiss' && plan.status === 'waiting' ? 'stop' : input.action;
      if (action === 'stop' && !canStopBotGroupPlan(plan, self, (bot, requester) => mayStopWork(snapshot.members, self, bot, requester))) throw new Error('ROLE_REQUIRED');
      if (input.action === 'skip') {
        const target = plan.steps.find(step => step.position === input.position);
        if (!target || !mayStopWork(snapshot.members, self, target.botId, plan.creator_id)) throw new Error('ROLE_REQUIRED');
      }
      if ((action === 'start' || action === 'dismiss') && plan.status !== 'proposed'
        || action === 'stop' && plan.status !== 'waiting'
        || action === 'continue' && (plan.status !== 'waiting' || !(step?.status === 'done' || plan.kind === 'talk' && step?.status === 'skipped'))
        || action === 'retry' && (plan.status !== 'waiting' || step?.status !== 'failed')) throw new Error('PLAN_CLOSED');
      let edit: { position: number; botId?: string; executionId?: string } | undefined;
      if (input.action === 'skip') {
        if (plan.kind !== 'talk' || !['running', 'waiting'].includes(plan.status) || plan.current_step === null) throw new Error('PLAN_CLOSED');
        const target = plan.steps.find(step => step.position === input.position);
        if (input.position > plan.current_step && plan.supportsPendingSkip === true && target?.status === 'pending' && !input.executionId) {
          edit = { position: input.position };
        } else {
          if (plan.status !== 'running' || input.position !== plan.current_step
            || !input.executionId || input.executionId !== plan.activeExecution?.id) throw new Error('PLAN_CLOSED');
          if (plan.activeExecution.status !== 'queued') throw new Error('TURN_ALREADY_STARTED');
          edit = { position: input.position, executionId: chatId(input.executionId) };
        }
      }
      if (input.action === 'remove' || input.action === 'reassign') {
        const target = plan.steps.find(step => step.position === input.position);
        if (plan.kind === 'talk' || !target || (plan.status !== 'proposed'
          && !(plan.status === 'waiting' && input.action === 'reassign' && ['pending', 'failed'].includes(target.status)))) throw new Error('PLAN_CLOSED');
        if (input.action === 'remove' && plan.steps.length <= 1) throw new Error('INVALID_PARAMS');
        if (input.action === 'reassign' && !snapshot.members.some(member => member.id === input.botId && member.kind === 'bot' && member.state === 'joined')) throw new Error('MEMBER_UNAVAILABLE');
        edit = { position: input.position, ...(input.action === 'reassign' ? { botId: chatId(input.botId!) } : {}) };
      }
      // Use the revision the user saw. Never rebase a click onto a later step/revision.
      await request(`/conversations/${room}/plans/${planId}`, 'POST',
        { operationId, expectedRevision: plan.revision, action, ...edit }, manager?.id === self ? undefined : manager?.id, signal);
    },
    /** End this account's own group-Cindy request still waiting for a computer; a settled one needs nothing. */
    async cancelAssistantDeviceWait(roomId: string, executionId: string, operationId: string) {
      const room = chatId(roomId);
      const [self, snapshot, executions] = await Promise.all([identity(),
        request<ChatSnapshot>(`/conversations/${room}/snapshot`), request<ChatExecution[]>(`/conversations/${room}/executions`)]);
      const execution = executions.find(row => row.id === executionId);
      if (!execution || !['queued', 'needs_input'].includes(execution.status)) return;
      if (!snapshot.members.some(member => member.id === execution.bot_id && member.assistant === true) || execution.requester_id !== self) throw new Error('ROLE_REQUIRED');
      const epoch = botGroupStopRunEpoch(execution);
      await request(`/conversations/${room}/executions/${chatId(execution.id)}/control${epoch === undefined ? '' : `?runEpoch=${epoch}`}`, 'POST',
        { operationId, action: 'stop' });
      (await cache())?.invalidate(roomId, true);
    },
    async stop(roomId: string, operationId: string, scope?: 'all', current = () => true) {
      if (scope === 'all') throw new Error('ROLE_REQUIRED');
      const room = chatId(roomId);
      const check = () => { if (!current()) throw new Error('OWNER_CHANGED'); };
      const call: ChatRequest = async <T,>(path: string, method?: 'GET' | 'POST' | 'PATCH', body?: unknown, actorId?: string) => {
        check();
        const result = await request<T>(path, method, body, actorId);
        check();
        return result;
      };
      check();
      const self = await identity(); check();
      const snapshot = await call<ChatSnapshot>(`/conversations/${room}/snapshot`);

      const plans = await call<ChatPlan[]>(`/conversations/${room}/plans`);
      const stoppedPlans = new Set<string>();
      const refusedPlans = new Map<string, unknown>();
      const refusedExecutions = new Map<string, unknown>();
      const refused = (error: unknown) => !!error && typeof error === 'object' && 'status' in error && [403, 404, 409].includes(Number(error.status));
      const fail = (error: unknown) => {
        if (error && typeof error === 'object' && 'status' in error && Number(error.status) === 409) throw new Error('REVISION_CONFLICT');
        throw error;
      };
      let stopped = false;
      let unknownRequester = false;
      for (const plan of plans.filter(plan => canStopBotGroupPlan(plan, self, (bot, requester) => mayStopWork(snapshot.members, self, bot, requester)) && ['proposed', 'running', 'waiting'].includes(plan.status))) {
        try {
          await call(`/conversations/${room}/plans/${chatId(plan.id)}`, 'POST',
            { operationId: `${operationId}:plan:${plan.id}`, expectedRevision: plan.revision, action: 'stop' },
            undefined);
          stoppedPlans.add(plan.id); stopped = true;
        } catch (error) { if (!refused(error)) throw error; refusedPlans.set(plan.id, error); }
      }
      const executions = await call<ChatExecution[]>(`/conversations/${room}/executions`);
      for (const execution of executions.filter(execution => ['queued', 'running', 'needs_input'].includes(execution.status) && !(execution.plan_id && stoppedPlans.has(execution.plan_id)))) {

        if (!mayStopWork(snapshot.members, self, execution.bot_id, execution.requester_id)) {
          const member = snapshot.members.find(member => member.id === execution.bot_id);
          if (!member || (member.assistant ? !execution.requester_id : !member.ownerActorId)) unknownRequester = true;
          continue;
        }
        try {
          const epoch = botGroupStopRunEpoch(execution);
          const query = epoch === undefined ? '' : `?runEpoch=${epoch}`;
          await call(`/conversations/${room}/executions/${chatId(execution.id)}/control${query}`, 'POST',
            { operationId: `${operationId}:execution:${execution.id}`, action: 'stop' },
            undefined);
          stopped = true;
        } catch (error) { if (!refused(error)) throw error; refusedExecutions.set(execution.id, error); }
      }
      // A simultaneous completion may explain a refusal, but absence from a recent
      // page does not prove completion. Keep the original rejection until settled.
      if (refusedPlans.size) {
        const latest = await call<ChatPlan[]>(`/conversations/${room}/plans`);
        for (const [planId, error] of refusedPlans) {
          if (!latest.some(plan => plan.id === planId && ['done', 'stopped', 'dismissed', 'superseded'].includes(plan.status))) fail(error);
          stopped = true;
        }
      }
      if (refusedExecutions.size) {
        const latest = await call<ChatExecution[]>(`/conversations/${room}/executions`);
        for (const [executionId, error] of refusedExecutions) {
          if (!latest.some(execution => execution.id === executionId && ['succeeded', 'failed', 'cancelled', 'stopping'].includes(execution.status))) fail(error);
          stopped = true;
        }
      }
      if (unknownRequester) throw new Error('STOP_OWNERSHIP_UNKNOWN');
      if (!stopped) throw new Error(executions.some(execution => ['queued', 'running', 'needs_input'].includes(execution.status))
        || plans.some(plan => ['proposed', 'running', 'waiting'].includes(plan.status)) ? 'ROLE_REQUIRED' : 'NOTHING_TO_STOP');
    },
    async readingPage(roomId: string, page: ChatPage, cursor: string, direction: 'after' | 'before') {
      const room = chatId(roomId);
      const messages = await messagePage(room, `limit=${GROUP_READING_PAGE_SIZE}&${direction}=${chatCursor(cursor)}`);
      const next = messages.length === GROUP_READING_PAGE_SIZE ? chatCursor(messages.at(-1)!.seq) : null;
      const [pagePlans, pageFailures] = await Promise.all([readPlans(room, messages), failures(room, messages)]);
      const projection = await (await cache())?.projection<ChatMessage>(room, messages.map(message => message.id));
      if (projection && page.historyRevision && projection.generation !== page.historyRevision) throw new Error('STALE_HISTORY');
      const updates = new Map(projection?.messages.map(message => [message.id, message]));
      const reconciled = updates.size ? messages.map(message => updates.get(message.id) ?? message) : messages;
      return { page: { ...page, messages: reconciled, plans: pagePlans, failures: pageFailures, messageUpdates: undefined }, next };
    },
    async older(roomId: string, page: ChatPage): Promise<ChatPage> {
      if (!page.before) return page;
      const messages = await messagePage(chatId(roomId), `limit=100&before=${chatCursor(page.before)}${page.threadRootId ? `&threadRootId=${chatId(page.threadRootId)}` : ''}`);
      const projection = await (await cache())?.projection<ChatMessage>(roomId, page.messages.map(message => message.id));
      if (projection && projection.generation !== page.historyRevision) return this.load(roomId, undefined, page.threadRootId);
      const updates = new Map(projection?.messages.map(message => [message.id, message]));
      const loaded = [...page.messages.map(message => updates.get(message.id) ?? message), ...messages];
      const executionFailures = await failures(roomId, loaded);
      const plans = page.snapshot.room.kind === 'group' && !page.threadRootId ? await readPlans(chatId(roomId), loaded) : undefined;
      if (projection && (await cache())?.generation(roomId) !== projection.generation) return this.load(roomId, undefined, page.threadRootId);
      return { ...page, plans, messages: loaded, failures: executionFailures,
        before: messages.length === 100 ? chatCursor(messages.at(-1)!.seq) : null };
    },
    async media(roomId: string, mediaId: string, signal?: AbortSignal, options?: ChatServerMediaOptions): Promise<ChatServerMedia> {
      // Timeline previews ask for the server-rendered thumbnail; servers without it ignore the
      // query and return the original, which then carries no `thumbnail` mark.
      const query = options?.thumbnail ? '?variant=thumbnail' : '';
      const media = await request<{ name: string; type: string; size: string | number; url: string; variant?: string }>(`/conversations/${chatId(roomId)}/media/${chatId(mediaId)}${query}`, 'GET', undefined, undefined, signal);
      const size = Number(media.size);
      if (!Number.isSafeInteger(size) || size < 0) throw new Error('INVALID_MEDIA_SIZE');
      noteChatServerMediaAuthorized(roomId);
      return { id: mediaId, name: media.name, mimeType: media.type, size, category: media.type.startsWith('image/') ? 'image' : 'file',
        url: chatHttpsUrl(media.url), path: null, ...(options?.thumbnail && media.variant === 'thumbnail' ? { thumbnail: true as const } : {}) };
    },
    /** Enrich the already visible page without holding its first paint behind extra reads. */
    async hydrateThreads(roomId: string, page: ChatPage): Promise<ChatPage> {
      const room = chatId(roomId);
      const threadSources: Record<string, ChatMessage | null> = {};
      const threadRoots: Record<string, ChatMessage | null> = {};
      const previewMessages: ChatMessage[] = [];
      const known = new Map([...page.snapshot.messages, ...page.messages].map(message => [message.id, message]));
      const work: Array<() => Promise<void>> = [];
      let threadRetryAt: number | undefined;
      const schedule = (at: number) => { if (Number.isFinite(at)) threadRetryAt = Math.min(threadRetryAt ?? at, at); };
      const due = (id: string) => {
        const failed = threadFailures.get(`${room}:${id}`);
        if (failed && failed.at > Date.now()) { schedule(failed.at); return false; }
        return true;
      };
      const settle = (id: string, ok: boolean) => {
        const key = `${room}:${id}`, failed = threadFailures.get(key);
        if (ok) { threadFailures.delete(key); return; }
        const attempts = (failed?.attempts ?? 0) + 1;
        const at = attempts <= retryDelays.length ? Date.now() + retryDelays[attempts - 1]! : Infinity;
        threadFailures.set(key, { attempts, at }); schedule(at);
      };
      const read = (id: string, task: () => Promise<void>) => {
        if (!due(id)) return;
        work.push(async () => {
          try { await task(); settle(id, true); }
          catch { settle(id, false); }
        });
      };
      // Sources and roots are single-message reads of one room: fetch them as one batch
      // (one local commit) instead of one queued read and one commit per message.
      const singles = new Map<string, Array<{ key: string; put(value: ChatMessage | null): void }>>();
      const single = (key: string, id: string, put: (value: ChatMessage | null) => void) => {
        if (!due(key)) return;
        try { chatId(id); } catch { settle(key, false); return; }
        singles.set(id, [...(singles.get(id) ?? []), { key, put }]);
      };
      for (const sourceId of new Set(page.messages.flatMap(message => readBotGroupThreadShareCard(message)?.messageId ?? []))) {
        if (known.has(sourceId)) { threadSources[sourceId] = known.get(sourceId)!; continue; }
        // Source-level denial hides this reference, never the entire room.
        single(`source:${sourceId}`, sourceId, value => { threadSources[sourceId] = value; });
      }
      // A recent reply does not prove that its root is in the current window.
      // Resolve roots independently; a transient failure stays loading, never deleted.
      const rootIds = new Set([...known.values()].flatMap(message => {
        const sharedRoot = readBotGroupThreadShareCard(message)?.threadRootId;
        return [...(message.threadRootId ? [message.threadRootId] : []), ...(sharedRoot ? [sharedRoot] : [])];
      }));
      for (const rootId of rootIds) {
        if (known.has(rootId)) continue;
        single(`root:${rootId}`, rootId, value => { threadRoots[rootId] = value; });
      }
      if (singles.size) {
        // A failed batch (for example the room itself became unreadable, which the page read
        // reports) leaves every reference loading and due for its own retry.
        const results = await lookup(room, [...singles.keys()])
          .catch(() => new Map<string, { message: ChatMessage } | { error: unknown }>());
        for (const [id, readers] of singles) {
          const result = results.get(id);
          for (const reader of readers) {
            if (result && 'message' in result) { reader.put(result.message); settle(reader.key, true); }
            else if (result && denied(result.error)) { reader.put(null); settle(reader.key, true); }
            else settle(reader.key, false);
          }
        }
      }
      let index = 0;
      const drain = () => Promise.all(Array.from({ length: Math.min(4, work.length) }, async () => {
        while (index < work.length) await work[index++]!();
      }));
      const previewRoots = new Map([...page.messages, ...[...rootIds].flatMap(id => threadRoots[id] ?? known.get(id) ?? [])]
        .map(message => [message.id, message]));
      if (!page.threadRootId) for (const root of previewRoots.values()) {
        if (root.threadRootId || root.deleted || !root.replyCount) continue;
        const latest = page.snapshot.messages.filter(message => message.threadRootId === root.id && !message.deleted);
        if (page.snapshot.messages.length < 100 || latest.length >= Math.min(root.replyCount, 2)) continue;
        read(`preview:${root.id}`, async () => {
          let before: string | undefined;
          const found: ChatMessage[] = [];
          for (let count = 0; count < 4 && found.length < Math.min(root.replyCount!, 2); count++) {
            const batch = await messagePage(room, `limit=6&threadRootId=${chatId(root.id)}${before ? `&before=${before}` : ''}`);
            found.push(...batch.filter(message => !message.deleted && message.threadRootId === root.id));
            if (batch.length < 6) break;
            const next = batch.reduce((min, message) => BigInt(chatCursor(message.seq)) < BigInt(min) ? message.seq : min, batch[0]!.seq);
            if (before && BigInt(next) >= BigInt(before)) break;
            before = next;
          }
          previewMessages.push(...found);
        });
      }
      await drain();
      return { ...page, threadSources, threadRoots, previewMessages, threadRetryAt };
    },
    async listThreads(roomId: string, options: ChatThreadListOptions = {}, signal?: AbortSignal): Promise<ChatThreadListPage> {
      const room = chatId(roomId);
      const self = await identity();
      if (!supportsGroupThreadIndex) throw new Error('UNSUPPORTED_OPERATION');
      const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 20)));
      const scope = options.scope === 'mine' ? 'mine' : 'all';
      const query = options.query?.trim() ?? '';
      const before = options.before?.trim() ?? '';
      const params = new URLSearchParams({
        limit: String(limit),
        scope,
        ...(before ? { before: chatCursor(before) } : {}),
        ...(query ? { q: query } : {}),
      });
      type ServerThreadRow = {
        replyCount: number;
        lastReplySeq: string;
        lastReplyAt: string;
        following?: boolean;
        participated?: boolean;
        mentionedMe?: boolean;
        unread?: { count: number; mentioned: boolean; latestSeq?: string | null };
        root: ChatMessage | null;
        latestReply: ChatMessage | null;
        lastMention?: ChatMessage | null;
        recentResponders?: Array<{ id: string; authorId: string; authorName: string }>;
        codeRefUrls?: string[];
      };
      const [page, members] = await Promise.all([
        request<{ threads: ServerThreadRow[]; hasMore: boolean; nextBefore: string | null }>(
          `/conversations/${room}/threads?${params}`, 'GET', undefined, undefined, signal,
        ),
        options.members ? Promise.resolve(options.members) : request<ChatMember[]>(`/conversations/${room}/members`, 'GET', undefined, undefined, signal),
      ]);
      const authorName = (message: ChatMessage) => {
        const member = members.find(candidate => candidate.id === message.authorId);
        return member ? memberName(member, members, self) : message.author.name;
      };
      const plainTextFor = (message: ChatMessage) => {
        if (message.deleted || readBotGroupThreadShareCard(message)) return '';
        const raw = bodyBlocks(message)
          .filter(block => !(message.author.kind === 'bot' && readBotGroupLiveTaskCard(block)))
          .flatMap(block => block.type === 'media' ? [] : [block.text ?? block.fallback ?? ''])
          .join('\n');
        return mobileMarkdownPreviewText(raw);
      };
      const snippetFor = (message: ChatMessage) => {
        const text = plainTextFor(message);
        if (text) return text;
        const media = chatMessageAttachments(message)[0];
        return media ? media.name : '';
      };
      const threads: BotGroupThreadSummary[] = [];
      for (const row of page.threads ?? []) {
        const root = row.root;
        if (!root || root.deleted) continue;
        const rootCreatedAt = Date.parse(root.createdAt);
        const rootPlainText = plainTextFor(root);
        const rootFallback = !rootPlainText ? describeBotGroupThreadRootFallback(root) : null;
        const latest = row.latestReply;
        const mention = row.lastMention;
        const unreadCount = Math.max(0, Number(row.unread?.count ?? 0));
        const unreadLatest = unreadCount > 0 && row.unread?.latestSeq ? Number(row.unread.latestSeq) : undefined;
        const responders = row.recentResponders?.length
          ? row.recentResponders.map(r => {
              const member = members.find(candidate => candidate.id === r.authorId);
              return {
                id: r.id,
                authorBotId: r.authorId,
                authorName: member ? memberName(member, members, self) : r.authorName,
              };
            })
          : latest ? [{ id: latest.id, authorBotId: latest.authorId, authorName: authorName(latest) }] : [];
        const refs = extractBotGroupThreadCodeRefsFromMessages([
          ...(latest ? [latest] : []),
          ...(row.codeRefUrls ?? []).map(url => ({ content: [{ type: 'text', text: url }] })),
          ...(root.origin !== 'system' ? [root] : []),
        ]);
        threads.push({
          rootId: root.id,
          rootAuthorName: authorName(root),
          rootAuthorBotId: root.authorId,
          rootText: rootPlainText || rootFallback?.text || '',
          ...(rootFallback ? { rootKind: rootFallback.kind } : {}),
          ...(Number.isFinite(rootCreatedAt) ? { rootCreatedAt } : {}),
          replyCount: Math.max(0, Number(row.replyCount ?? 0)),
          unread: {
            count: unreadCount,
            mentioned: row.unread?.mentioned === true,
            ...(unreadLatest !== undefined && Number.isFinite(unreadLatest) ? { latest: unreadLatest } : {}),
          },
          following: row.following === true,
          ...(row.participated ? { participated: true } : {}),
          ...(row.mentionedMe ? { mentionedMe: true } : {}),
          ...(mention ? {
            lastMention: {
              messageId: mention.id,
              authorName: authorName(mention),
              text: snippetFor(mention),
              createdAt: Date.parse(mention.createdAt),
            },
          } : {}),
          ...(responders.length > 0 ? { responders } : {}),
          ...(refs.length > 0 ? { refs } : {}),
          ...(row.lastReplySeq ? { lastReplySeq: String(row.lastReplySeq) } : {}),
          lastReply: latest ? { authorName: authorName(latest), text: snippetFor(latest), createdAt: Date.parse(latest.createdAt) } : null,
        });
      }
      return {
        threads,
        hasMore: page.hasMore === true,
        nextBefore: typeof page.nextBefore === 'string' && page.nextBefore.length > 0 ? page.nextBefore : null,
      };
    },
    async followThread(roomId: string, rootId: string, following: boolean, operationId: string) {
      const room = chatId(roomId);
      const snapshot = await request<ChatSnapshot>(`/conversations/${room}/snapshot`);
      if (!snapshot.reads) throw new Error('THREAD_FOLLOW_UNSUPPORTED');
      const readSeq = chatCursor(snapshot.reads.find(read => read.thread_key === rootId)?.read_seq ?? '0');
      return request<{ following: boolean }>(`/conversations/${room}/read`, 'POST', {
        operationId, threadRootId: chatId(rootId), readSeq, following,
      });
    },
    async shareToMain(roomId: string, messageId: string, threadRootId: string, durable?: { body?: ChatSendBody; signal?: AbortSignal; beforePost?(): void; save(body: ChatSendBody): Promise<void> }) {
      const room = chatId(roomId);
      let body = durable?.body;
      if (body) {
        const self = await identity();
        const card = readBotGroupThreadShareCard({ content: body.content });
        if (body.operationId !== botGroupThreadShareOperationId(messageId) || card?.messageId !== messageId
          || card.threadRootId !== threadRootId || body.threadRootId || body.mentions.length !== 1 || body.mentions[0] !== self) throw new Error('SHARE_UNAVAILABLE');
      }
      if (!body) {
        let source: ChatMessage;
        try { source = await request<ChatMessage>(`/conversations/${room}/messages/${chatId(messageId)}`); }
        catch (error) {
          if ([403, 404, 410].includes((error as { status?: number })?.status ?? 0)) throw new Error('SHARE_UNAVAILABLE');
          throw error;
        }
        if (source.id !== messageId || source.threadRootId !== chatId(threadRootId) || source.deleted || source.origin === 'system') throw new Error('SHARE_UNAVAILABLE');
        const [members, self] = await Promise.all([request<ChatMember[]>(`/conversations/${room}/members`), identity()]);
        const author = members.find(member => member.id === source.authorId);
        body = { operationId: botGroupThreadShareOperationId(source.id), mentions: [self], content: [buildBotGroupThreadShareCard({
          messageId: source.id, threadRootId: source.threadRootId,
          // Everyone reads the card, so a companion keeps its owner's name even for the one who brought it.
          authorName: author ? memberName(author, members) : source.author.name,
          text: mobileMarkdownPreviewText(contentText(source)) || mediaNames(source),
        })] };
        await durable?.save(body);
      }
      try {
        durable?.beforePost?.();
        const result = await postMessage(room, body, durable?.signal);
        return { messageId: chatId(result.id), alreadyShared: false };
      } catch (error) {
        if ((error as { code?: string })?.code === 'OPERATION_CONFLICT' || (error instanceof Error && error.message === 'OPERATION_CONFLICT')) {
          return { messageId: null, alreadyShared: true };
        }
        throw error;
      }
    },
    async react(roomId: string, messageId: string, emoji: string, present: boolean, operationId: string) {
      return request(`/conversations/${chatId(roomId)}/messages/${chatId(messageId)}/reactions`, 'POST', { operationId, emoji, present });
    },
    async reactors(roomId: string, messageId: string, emoji: string, signal?: AbortSignal) {
      if (signal?.aborted) return [];
      const room = chatId(roomId);
      const message = chatId(messageId);
      const [members, self] = await Promise.all([request<ChatMember[]>(`/conversations/${room}/members`, 'GET', undefined, undefined, signal), identity()]);
      const actorIds = new Set<string>();
      for (let after = ''; !signal?.aborted;) {
        const query = new URLSearchParams({ emoji, limit: '100', ...(after ? { after } : {}) });
        const rows = await request<Array<{ actor_id: string }>>(`/conversations/${room}/messages/${message}/reactions?${query}`, 'GET', undefined, undefined, signal);
        if (signal?.aborted || !Array.isArray(rows)) break;
        const known = actorIds.size;
        for (const row of rows) {
          if (typeof row?.actor_id === 'string' && row.actor_id) actorIds.add(row.actor_id);
        }
        if (rows.length < 100 || actorIds.size === known) break;
        after = rows[rows.length - 1]!.actor_id;
      }
      if (signal?.aborted) return [];
      return [...actorIds].map(actorId => {
        const member = members.find(candidate => candidate.id === actorId);
        return {
          actorId,
          name: member ? memberName(member, members, self) : null,
          isSelf: actorId === self,
          formerMember: !!member && member.state !== 'joined',
        };
      });
    },
    async markRead(roomId: string, page: ChatPage, messageIds: readonly string[]) {
      // Old servers omit reads. Never infer a read position from a presentation index.
      if (!page.snapshot.reads) return;
      const seen = new Set(messageIds);
      const key = page.threadRootId ?? 'main';
      const before = page.snapshot.reads.find(read => read.thread_key === key)?.read_seq ?? '0';
      const newest = page.messages.reduce((latest, message) => seen.has(message.id) && (message.threadRootId ?? undefined) === page.threadRootId
        && BigInt(chatCursor(message.seq)) > BigInt(latest) ? message.seq : latest, before);
      if (BigInt(newest) <= BigInt(before)) return;
      const saved = await request<{ readSeq: string }>(`/conversations/${chatId(roomId)}/read`, 'POST', {
        operationId: `read-${key}:${newest}`, readSeq: newest, ...(page.threadRootId ? { threadRootId: page.threadRootId } : {}),
      });
      const readSeq = chatCursor(saved.readSeq);
      const current = page.snapshot.reads.find(read => read.thread_key === key);
      if (current) { if (BigInt(readSeq) > BigInt(current.read_seq)) current.read_seq = readSeq; }
      else page.snapshot.reads.push({ thread_key: key, read_seq: readSeq });
    },
    async send(roomId: string, input: ChatSendInput, durable?: {
      body?: ChatSendBody;
      signal?: AbortSignal;
      members?: readonly ChatMember[];
      beforePost?(): void;
      save(body: ChatSendBody): Promise<void>;
    }) {
      if (durable?.body) {
        durable.beforePost?.();
        return postMessage(roomId, durable.body, durable.signal);
      }
      const self = input.mentions.all || input.mentions.allBots ? await identity({ allowStale: true, signal: durable?.signal }) : undefined;
      if (input.mentions.allBots && (!supportsMentionAudiences || input.conversationKind === 'direct')) throw new Error('ALL_BOTS_MENTION_DISABLED');
      const key = JSON.stringify([roomId, input.clientId, input.text, input.mentions, input.quote?.messageId, input.threadRootId, input.attachments]);
      const known = input.quote ? postedQuotes.get(key) : undefined;
      const content: ChatMessage['content'] = known?.content ?? [
        ...(input.text ? [{ type: 'text', text: input.text }] : []),
        ...(input.attachments ?? []).map(attachment => ({ type: 'media', mediaId: chatId(attachment.id), caption: attachment.name })),
      ];
      const mentions = new Set(known?.mentions ?? input.mentions.botIds.map(chatId));
      if (input.quote && !known) {
        const [original, members] = await Promise.all([
          request<ChatMessage>(`/conversations/${chatId(roomId)}/messages/${chatId(input.quote.messageId)}`, 'GET', undefined, undefined, durable?.signal),
          durable?.members ? Promise.resolve(durable.members)
            : request<ChatMember[]>(`/conversations/${chatId(roomId)}/members`, 'GET', undefined, undefined, durable?.signal),
        ]);
        if (original.deleted || (original.threadRootId && original.threadRootId !== input.threadRootId) || original.origin === 'system') throw new Error('QUOTE_UNAVAILABLE');
        const shareCard = readBotGroupThreadShareCard(original);
        let source = original;
        if (shareCard) {
          source = await request<ChatMessage>(`/conversations/${chatId(roomId)}/messages/${chatId(shareCard.messageId)}`, 'GET', undefined, undefined, durable?.signal);
          if (source.deleted || source.origin === 'system') throw new Error('QUOTE_UNAVAILABLE');
        }
        const member = members.find(member => member.id === source.authorId);
        // The posted quote is read by everyone: no `selfId`, so a companion keeps its owner's name.
        const quote = botGroupQuoteFromMessage({ id: original.id, sequence: Number(original.seq), authorKind: source.author.kind === 'human' ? 'user' : 'bot',
          authorName: member ? memberName(member, input.conversationKind === 'direct' ? [] : members) : source.author.name, content: contentText(source), task: taskCardOf(source) ?? undefined,
          attachments: source.content.filter(block => block.type === 'media').map(block => ({ name: attachmentName(block) })) });
        // Quote positions are only an optional UI hint; never round a server cursor into it.
        if (!Number.isSafeInteger(quote.sequence)) quote.sequence = null;
        content.unshift(buildBotGroupQuoteCard(quote));
        if (!input.mentions.all && !input.mentions.allBots && member?.kind === 'bot' && member.state === 'joined') mentions.add(chatId(member.id));
      }
      if (input.quote) {
        postedQuotes.set(key, { content, mentions: [...mentions] });
        if (postedQuotes.size > 128) postedQuotes.delete(postedQuotes.keys().next().value!);
      }
      try {
        if (input.mentions.all && !mentions.size && !supportsMentionAudiences && self) mentions.add(self);
        const body: ChatSendBody = { operationId: input.clientId,
          ...(supportsPersonalMentionHistory && input.mentions.all && input.mentions.botIds.length ? { namedMentions: input.mentions.botIds.map(chatId) } : {}),
          ...(independentReplies && input.conversationKind !== 'direct' ? { independentReplies: true } : {}),
          ...(supportsMentionAudiences && input.conversationKind !== 'direct' && botGroupMentionAudience(input.mentions) ? { mentionAudience: botGroupMentionAudience(input.mentions) } : {}),
          content, mentions: [...mentions], ...(input.threadRootId ? { threadRootId: chatId(input.threadRootId) } : {}) };
        // The exact body is durable before POST. A lost response/restart must not
        // rebuild its quote or recipients under the same operationId.
        await durable?.save(body);
        durable?.beforePost?.();
        const result = await postMessage(roomId, body, durable?.signal);
        postedQuotes.delete(key);
        return result;
      } catch (error) {
        const status = (error as { status?: number })?.status;
        if (status && status >= 400 && status < 500 && status !== 408) postedQuotes.delete(key);
        throw error;
      }
    },
  };
}
