import { chatMessageMentions } from '../session/botGroupMentions';
import { botGroupMentionAudience } from '@cindy/maker-shared/botGroupMentions';
import { BOT_GROUP_JOIN_REQUEST_NOTE_MAX_CHARS, BOT_GROUP_JOIN_REQUEST_REASON_MAX_CHARS, BOT_GROUP_PERSONAL_REPLIES_ENABLED, botGroupMessageHeadline, botGroupOwnWords, canDeleteBotGroupMessage, canLockBotGroupTopic, canRenameBotGroupTopic, chatGroupNotificationPreference, botGroupStopRunEpoch, botGroupExecutionThreadScope, canStopBotGroupWork, canStopBotGroupPlan, isBotGroupThreadShareAllowed, normalizeBotGroupJoinNote, normalizeBotGroupSlowmodeSeconds, normalizeBotGroupTopicTitle, readBotGroupChatModeChangeEvent, resolveBotGroupBotInvitePermission, resolveBotGroupMemberInvitePermission, type BotGroupChatMode, type BotGroupInvitePermission, type BotGroupJoinScope, type BotGroupJoinVerification, type BotGroupOrgPolicyLocks, type BotGroupTopicPostPermission, type ChatJoinRequestDecision, type ChatJoinRequestItem, type ChatJoinRequestPage, type ChatJoinRequestPendingSummary } from '@cindy/maker-shared/botGroupChat';
import { readBotGroupPluginCard, type BotGroupPluginCard, botGroupPictureAvatar, botGroupPictureUrl, readBotGroupProcessCard, type BotGroupMention } from '@cindy/maker-shared/botGroupChat';
import type { ChatMaskAction, ChatMaskState, ChatMaskMention, ChatGroupNotificationMode } from '@cindy/maker-shared/botGroupChat';
import { isRelevantBotGroupInteraction, isUnreadGroupMentionForSelf, teammateChatActivity, type TeammateActivity } from '@cindy/maker-shared/teammate-status';
import { inferBotTemplatePresetId } from '@cindy/maker-shared/bot-template-preset';
import { parseChatInvitationShareId, parseChatInvitationToken, parseGroupPublicAddress, resolveRemoteText } from '@cindy/device-link';
import type { ChatInviteShares } from './chatInviteShare';
import { createConversationListState } from '@cindy/maker-shared/chatConversationList';
import type { ChatHistory, ChatHistoryBatch } from '@cindy/maker-shared/chat-history';
import { GROUP_READING_PAGE_SIZE } from '@cindy/maker-shared/bot-group-unread-window';
import { isBotGroupAssistantDeviceWait, isBotGroupAssistantNoticeHidden, isBotGroupAssistantWaitPrivate, type BotGroupAssistantDeviceWait, BOT_GROUP_ASSISTANT_AVATAR, readBotGroupAssistantNotice, groupAssistantNoticeCode, groupAssistantNoticeReason, readBotGroupCapabilityNotice, botGroupMessageSummaryText, botGroupQuoteFromMessage, isBotGroupQuoteSource, buildBotGroupQuoteCard, readBotGroupExecutionFailure, readBotGroupLiveTaskCard, readBotGroupLiveTaskCards, readBotGroupQuote, readBotGroupQuoteCard, readBotGroupTaskCard, readImportedBotGroupRuntimeFailureCode, type BotGroupAttachment, type BotGroupMemberView, type BotGroupMessageView, type BotGroupRemoteChatData } from '@cindy/maker-shared/botGroupChat';
import { chatGroupCanInviteBots, chatGroupInvitationActor, chatGroupMemberName as memberName, chatGroupOwnerName, botGroupActivityAt, botGroupListMessage, readBotGroupListMessagePage, botGroupListTaskTitle, botGroupExecutionFailureBatches, projectBotGroupExecutionFailures, extractBotGroupThreadCodeRefsFromMessages, describeBotGroupThreadRootFallback, type BotGroupThreadFilter } from '@cindy/maker-shared/botGroupPresentation';
import type { ChatRowPreviewDescriptor, HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import i18next from 'i18next';
import { DEFAULT_LOCALE, isSupportedLocale, requiredLocalesFor, type SupportedLocale } from '@/i18n/locale';
import { mobileMarkdownPreviewText } from '@/session/messageMarkdown';
import { buildBotGroupThreadShareCard, botGroupThreadMutationSignature, botGroupThreadReadSignature, botGroupThreadShareOperationId, readBotGroupThreadShareCard, type BotGroupThreadShareView, type BotGroupThreadSummary } from '@cindy/maker-shared/botGroupChat';
import type { RemoteSerializedAttachment } from '@/session/types';
import type { BotGroupPlanView } from '@cindy/maker-shared/botGroupChat';
import { noteChatServerMediaAuthorized } from './chatServerMediaCache';


export const CHAT_LOAD_MAX_BACKFILL_PAGES = 4;

export type ChatServerMedia = BotGroupAttachment & { thumbnail?: true };
export interface ChatServerMediaOptions { thumbnail?: boolean }
export type ResolveChatServerMedia = (id: string, signal?: AbortSignal, options?: ChatServerMediaOptions) => Promise<ChatServerMedia>;
export interface MobileChatInviteMemberAvatar { avatar: string | null; initial: string }

export interface MobileChatInvitePreview {
  groupId: string; name: string; joined: boolean;
  inviterName?: string;
  publicAddress?: string;
  expiresAt?: string | null; reusable?: boolean;
  avatar?: string | null; memberCount?: number;
  memberAvatars?: MobileChatInviteMemberAvatar[];
  joinScope?: BotGroupJoinScope;
  joinVerification?: BotGroupJoinVerification;
  requiresApproval?: boolean;
  orgName?: string | null;
  externalNotice?: boolean;
  pendingRequest?: ChatJoinRequestPendingSummary | null;
}
function invitationToken(link: string) {
  const token = parseChatInvitationToken(link);
  if (!token) throw new Error('INVALID_INVITATION_LINK');
  return token;
}
function parsePendingRequest(value: unknown): ChatJoinRequestPendingSummary | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.id !== 'string' || !candidate.id || candidate.status !== 'pending' || typeof candidate.createdAt !== 'string') return undefined;
  const expiresAt = candidate.expiresAt === null
    ? null
    : typeof candidate.expiresAt === 'string' && Number.isFinite(Date.parse(candidate.expiresAt))
      ? candidate.expiresAt
      : null;
  return {
    id: candidate.id,
    status: 'pending',
    ...(typeof candidate.note === 'string' || candidate.note === null ? { note: candidate.note } : {}),
    createdAt: candidate.createdAt,
    expiresAt,
  };
}
function invitationPreview(value: MobileChatInvitePreview): MobileChatInvitePreview {
  if (!value || typeof value.name !== 'string' || (typeof value.inviterName !== 'string' && !value.publicAddress) || typeof value.joined !== 'boolean'
    || (value.expiresAt !== undefined && value.expiresAt !== null && (typeof value.expiresAt !== 'string' || !Number.isFinite(Date.parse(value.expiresAt))))
    || (value.reusable !== undefined && typeof value.reusable !== 'boolean')
    || (value.expiresAt === null && value.reusable !== true)) throw new Error('INVALID_CHAT_RESPONSE');
  const pendingRequest = parsePendingRequest(value.pendingRequest);
  return { groupId: chatId(value.groupId), name: value.name, joined: value.joined,
    ...(typeof value.inviterName === 'string' ? { inviterName: value.inviterName } : {}),
    ...(value.publicAddress ? { publicAddress: value.publicAddress } : {}),
    expiresAt: value.expiresAt, reusable: value.reusable,
    ...(value.joinScope === 'any' || value.joinScope === 'org_only' ? { joinScope: value.joinScope } : {}),
    ...(value.joinVerification === 'open' || value.joinVerification === 'external_approval' || value.joinVerification === 'approval_required' || value.joinVerification === 'closed'
      ? { joinVerification: value.joinVerification } : {}),
    ...(typeof value.requiresApproval === 'boolean' ? { requiresApproval: value.requiresApproval } : {}),
    ...(typeof value.orgName === 'string' || value.orgName === null ? { orgName: value.orgName } : {}),
    ...(value.externalNotice === true ? { externalNotice: true } : {}),
    ...(pendingRequest !== undefined ? { pendingRequest } : {}),
    ...(Array.isArray(value.memberAvatars) ? { memberAvatars: value.memberAvatars.slice(0, 5).map(member => ({
      avatar: member && typeof member.avatar === 'string' ? member.avatar : null,
      initial: member && typeof member.initial === 'string' ? member.initial : '',
    })) } : {}),
    ...(typeof value.avatar === 'string' || value.avatar === null ? { avatar: value.avatar } : {}),
    ...(Number.isSafeInteger(value.memberCount) && value.memberCount! >= 0 ? { memberCount: value.memberCount } : {}) };
}

export interface ChatRoom {
  assistant?: boolean;
  assistant_device_id?: string | null;
  default_notification_scope?: 'all' | 'mentions';
  id: string; name: string; state?: string; kind: string; archived: boolean; dissolved_at?: string | null;
  org_id?: string | null; org_name?: string | null; external?: boolean;
  topic?: string; description?: string; allow_mention_all_bots?: boolean; allow_member_mention_all?: boolean; allow_member_invites?: boolean;
  join_scope?: BotGroupJoinScope;
  join_verification?: BotGroupJoinVerification;
  member_invite_permission?: BotGroupInvitePermission;
  bot_invite_permission?: BotGroupInvitePermission;
  pending_join_request_count?: number;
  org_policy_locks?: BotGroupOrgPolicyLocks | null;
  public_address?: string | null;
  avatar?: string | null;
  created_at: string; updated_at: string; revision: number; head?: string;
  response_mode: 'all' | 'mentioned'; speaking_mode: 'auto' | 'sequential'; organizer_id?: string | null;
  bot_reply_in_thread?: boolean;
  chat_mode?: BotGroupChatMode; topic_post_permission?: BotGroupTopicPostPermission;
  chat_mode_changed_seq?: string | null;
  slowmode_seconds?: number | null; topic_post_slowmode_seconds?: number | null;
}
export interface ChatMember {
  assistant?: boolean;
  id: string; kind: 'human' | 'bot' | 'integration'; name: string; state: string;
  ownerActorId: string; ownerName: string; avatar: string | null;
  role: 'owner' | 'admin' | 'member' | 'guest';
  displayName?: string; nickname?: string | null; groupAvatar?: string | null; defaultAvatarUrl?: string | null;
  orgName?: string | null; department?: string | null; departmentPath?: string | null; external?: boolean; showOrgName?: boolean;
  guestAccess?: 'none' | 'chat' | 'tools'; accessRevision?: number;
}
export interface ChatMessage {
  maskAttribution?: BotGroupMessageView['maskAttribution'];
  actingFor?: { actorId?: string; name?: string } | null;
  id: string; seq: string; authorId: string; author: { kind: string; name: string };
  createdAt: string; deleted: boolean; threadRootId: string | null; title?: string | null; entry_mode?: BotGroupChatMode; entryMode?: BotGroupChatMode; locked?: boolean; lockedAt?: string | null; lockedBy?: string | null; locked_at?: string | null; locked_by?: string | null; origin?: string; mentions?: string[]; mentionAudience?: 'humans' | 'bots' | 'everyone';
  replyCount?: number; revision?: number;
  reactions?: Array<{ emoji: string; count: number; me: boolean }>;
  content: Array<{ type: string; text?: string; fallback?: string; mediaId?: string; caption?: string;
    namespace?: string; schemaRevision?: number; data?: Record<string, unknown> }>;
}
export interface ChatSnapshot { assistantComputers?: Array<{ id: string; name: string }>; cacheGeneration?: string; room: ChatRoom; members: ChatMember[]; messages: ChatMessage[]; cursor: string; mentionReadIds?: string[]; historicalMutationCursor?: string; historicalTailCursor?: string; deletedRootIds?: string[]; reads?: Array<{ thread_key: string; read_seq: string; muted?: boolean; following?: boolean; notification_scope?: 'all' | 'mentions' | null }> }
export interface ChatExecutionFailure {
  id: string; conversation_id?: string; source_message_id: string; bot_id: string; epoch: number; status?: string;
  failure_code?: unknown; failure_reason?: unknown; updated_at?: string; plan_id?: string | null;
  requester_id?: string; mask_owner_id?: string;
}
export interface ChatExecution extends ChatExecutionFailure { target_thread_root_id?: string | null; threadRootId?: string | null; sourceDeleted?: boolean; requester_id?: string; mask_owner_id?: string; created_at?: string; status: string;
  executor?: { deviceId?: string } | null }
function mayStopWork(members: ChatMember[], selfId: string, botId: string, requesterId?: string) {
  const member = members.find(member => member.id === botId && member.kind === 'bot');
  return canStopBotGroupWork(member && { assistant: member.assistant, isOwned: member.ownerActorId === selfId }, requesterId === selfId);
}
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
  messageUpdates?: ChatMessage[];
  cachedMessages?: ChatMessage[];
  threadSources?: Record<string, ChatMessage | null>; threadRoots?: Record<string, ChatMessage | null>; threadRetryAt?: number; previewMessages?: ChatMessage[];
  metadataIncomplete?: boolean;
  metadataRetryAt?: number;
}
export interface ChatLoadOptions {
  previous?: ChatPage;
  skipMetadata?: boolean;
  onMessages?: (partial: ChatPage) => void;
  shownMessageIds?: readonly string[];
  maxBackfillNetworkPages?: number;
}
export type ChatRequest = <T>(path: string, method?: 'GET' | 'POST' | 'PATCH' | 'DELETE', body?: unknown, actorId?: string, signal?: AbortSignal) => Promise<T>;
export interface ChatActor { id: string; kind: string; externalId: string; name: string; avatar: string | null; homeDeviceId: string | null; retired?: true }
export interface ChatCapabilities { companionHome: boolean; companionDeleteDisposition?: boolean }
export type ChatSetHomeResult = { ok: true; homeDeviceId: string } | { ok: false; homeDeviceId: string | null };
export interface ChatHistoryPage { messages: ChatMessage[]; before: string | null; historyRevision?: string; messageUpdates?: ChatMessage[] }
export type ChatGroupSettingsAction =
  | { type: 'assistantDevice'; deviceId: string }
  | { type: 'notifications'; mode: ChatGroupNotificationMode }
  | { type: 'update'; expectedRevision: number; name?: string; topic?: string; description?: string; responseMode?: 'all' | 'mentioned'; speakingMode?: 'auto' | 'sequential'; organizerId?: string | null; archived?: boolean; allowMentionAllBots?: boolean; allowMemberMentionAll?: boolean; allowMemberInvites?: boolean; botReplyInThread?: boolean; chatMode?: BotGroupChatMode; topicPostPermission?: BotGroupTopicPostPermission; slowmodeSeconds?: number; topicPostSlowmodeSeconds?: number; joinScope?: BotGroupJoinScope; joinVerification?: BotGroupJoinVerification; memberInvitePermission?: BotGroupInvitePermission; botInvitePermission?: BotGroupInvitePermission; disablePublicAddress?: boolean; assistant?: boolean; avatar?: string | null }
  | { type: 'member'; actorId: string; action: 'invite' | 'leave' | 'remove' | 'role'; role?: 'admin' | 'member' }
  | { type: 'nickname'; actorId: string; nickname: string | null }
  | { type: 'avatar'; actorId: string; avatar: string | null }
  | { type: 'transfer'; actorId: string }
  | { type: 'botAccess'; actorId: string; access: 'none' | 'chat' | 'tools'; expectedRevision: number }
  | { type: 'deleteMessage'; messageId: string }
  | { type: 'lockTopic'; messageId: string; locked: boolean }
  | { type: 'renameTopic'; messageId: string; title: string }
  | { type: 'listJoinRequests'; status?: 'pending'; before?: string; limit?: number }
  | { type: 'withdrawJoinRequest' }
  | { type: 'decideJoinRequest'; requestId: string; decision: ChatJoinRequestDecision; reason?: string };

const SETTINGS_ROUTES: Record<Exclude<ChatGroupSettingsAction['type'], 'notifications' | 'assistantDevice' | 'deleteMessage' | 'lockTopic' | 'renameTopic' | 'listJoinRequests' | 'withdrawJoinRequest' | 'decideJoinRequest'>, [string, 'POST' | 'PATCH']> = {
  update: ['', 'PATCH'], member: ['/members', 'POST'], nickname: ['/nickname', 'POST'], avatar: ['/nickname', 'POST'],
  transfer: ['/transfer', 'POST'], botAccess: ['/bot-access', 'POST'],
};

export interface ChatInviteLink { link: string; expiresAt: string | null; reusable?: boolean; publicAddress?: boolean }
const INVITE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const PROFILE_ONLY = `/preferences?key=${encodeURIComponent('companion.profile.v1')}`;
const PROFILE_STORED = `/companion-store/entry?key=${encodeURIComponent('companion.profile.v1')}`;
const PROFILE_IN_BUCKET = Symbol('profile-in-bucket');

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
    canAdd: false, createdAt: Date.parse(plan.created_at), updatedAt: Date.parse(plan.updated_at) };
}

export interface ChatSendInput {
  pluginCard?: BotGroupPluginCard;
  conversationKind?: 'direct';
  clientId: string; text: string; title?: string | null; mentions: BotGroupMention;
  quote?: { messageId: string }; threadRootId?: string;
  alsoSendToMain?: true;
  attachments?: readonly RemoteSerializedAttachment[];
}
export interface ChatSendBody {
  replyToId?: string;
  independentReplies?: boolean;
  operationId: string; title?: string; content: ChatMessage['content']; namedMentions?: string[]; mentions: string[]; mentionAudience?: 'humans' | 'bots' | 'everyone'; threadRootId?: string;
}

export function chatId(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw new Error('INVALID_CHAT_ID');
  return value;
}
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
export function chatRejection(error: unknown, status: number, code: string): Record<string, unknown> | null {
  if (!error || typeof error !== 'object' || !('status' in error) || error.status !== status) return null;
  if ((error as { code?: unknown }).code !== code) return null;
  const details = (error as { details?: unknown }).details;
  return details && typeof details === 'object' && !Array.isArray(details) ? details as Record<string, unknown> : {};
}
const taskCardOf = (message: ChatMessage) => message.author.kind === 'bot' ? message.content.map(readBotGroupTaskCard).find(Boolean) ?? null : null;
const liveTaskCardsOf = (message: ChatMessage) => message.author.kind === 'bot' ? readBotGroupLiveTaskCards(message.content) : [];
const bodyBlocks = (message: ChatMessage) => message.deleted || readImportedBotGroupRuntimeFailureCode(message) ? []
  : message.content.filter(block => !readBotGroupProcessCard(block) && !readBotGroupQuoteCard(block)
    && !(message.author.kind === 'bot' && (readBotGroupTaskCard(block) || readBotGroupLiveTaskCard(block))));
const contentText = (message: ChatMessage) => readBotGroupThreadShareCard(message) ? '' : bodyBlocks(message)
  .flatMap(block => block.type === 'media' ? [] : [block.text ?? block.fallback ?? '']).join('\n');
export const chatMessageText = contentText;
const attachmentName = (block: ChatMessage['content'][number]) => block.caption?.trim()
  || (i18next.isInitialized ? i18next.t('groupChat.files.untitled') : '') || 'Attachment';
export const chatMessageAttachments = (message: ChatMessage): BotGroupAttachment[] => message.deleted ? [] : message.content.flatMap(block => {
  if (block.type !== 'media' || !block.mediaId) return [];
  return [{ id: block.mediaId, name: attachmentName(block), category: 'file' as const, mimeType: '', size: 0, url: null, path: null }];
});
const mediaNames = (message: ChatMessage) => message.deleted ? '' : message.content
  .flatMap(block => block.type === 'media' ? [attachmentName(block)] : []).join(', ');

function isStandaloneTopicRoot(message: ChatMessage, room: Pick<ChatRoom, 'chat_mode_changed_seq'>): boolean {
  const entryMode = message.entryMode ?? message.entry_mode;
  if (entryMode === 'standard') return false;
  const changedSeq = room.chat_mode_changed_seq;
  if (entryMode !== 'topic' && changedSeq && /^\d+$/.test(changedSeq) && /^\d+$/.test(message.seq) && BigInt(message.seq) < BigInt(changedSeq)) return false;
  return !message.threadRootId
    && !message.deleted
    && message.origin !== 'system'
    && message.origin !== 'integration'
    && !readBotGroupThreadShareCard(message)
    && !message.content.some(block =>
      block.type === 'card'
      && (block.namespace === 'cindy.plan' || block.namespace === 'cindy.group-notice' || block.namespace === 'cindy.local-history'));
}

function joinedMemberName(message: ChatMessage): string | undefined {
  const joined = message.origin === 'system' && !message.deleted && !message.threadRootId && message.content.find(block =>
    block.type === 'card' && block.namespace === 'cindy.membership' && block.schemaRevision === 1 && block.data?.type === 'member.joined');
  return joined && typeof joined.data?.displayName === 'string' && joined.data.displayName.trim() ? joined.data.displayName : undefined;
}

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

function activePreviewLocales(): SupportedLocale[] {
  const current = i18next.resolvedLanguage || i18next.language;
  return requiredLocalesFor(isSupportedLocale(current) ? current : DEFAULT_LOCALE);
}

function formatChatRowPreviewDescriptor(preview: ChatRowPreviewDescriptor, lng?: string): string {
  if (!i18next.isInitialized) {
    return preview.kind === 'message' ? preview.text : '';
  }
  if (preview.kind === 'threadShare') {
    return i18next.t(
      preview.own ? 'groupChat.thread.sidebarOwn' : 'groupChat.thread.sidebarOther',
      { name: preview.name, lng },
    );
  }
  const text = preview.isTask ? i18next.t('groupChat.list.task', { text: preview.text, lng }) : preview.text;
  if (preview.speaker === 'system') return text;
  if (preview.speaker === 'self') return i18next.t('groupChat.list.previewYou', { text, lng });
  if (preview.speaker === 'direct' || !preview.name) return text;
  return i18next.t('groupChat.list.preview', { name: preview.name, text, lng });
}

export function resolveChatRowPreview(
  row: Pick<HostedRemoteCollectionItem, 'chatPreview' | 'item'>,
  locale?: string,
): string {
  if (row.chatPreview && i18next.isInitialized) {
    const active = i18next.resolvedLanguage || i18next.language;
    const target = locale && isSupportedLocale(locale)
      ? locale
      : (isSupportedLocale(active) ? active : DEFAULT_LOCALE);
    return formatChatRowPreviewDescriptor(row.chatPreview, target);
  }
  return row.item.display.preview ? resolveRemoteText(row.item.display.preview, locale) : '';
}

function buildChatRowPreview(
  last: ChatMessage,
  room: ChatRoom,
  members: ChatMember[],
  ownerMembers: ChatMember[],
  selfId?: string,
): {
  preview: string | { fallback: string; translations: Record<string, string> };
  descriptor: ChatRowPreviewDescriptor;
} {
  const member = members.find(candidate => candidate.id === last.authorId);
  const name = (member ? memberName(member, ownerMembers, selfId) : last.author.name).trim();
  const taskTitle = !contentText(last).trim() ? botGroupListTaskTitle(last) : undefined;
  const body = mobileMarkdownPreviewText(
    taskTitle ?? (botGroupMessageSummaryText({ content: contentText(last), deleted: last.deleted }) || mediaNames(last)),
  ).slice(0, 160);
  const descriptor: ChatRowPreviewDescriptor = readBotGroupThreadShareCard(last)
    ? { kind: 'threadShare', own: last.authorId === selfId, name }
    : {
        kind: 'message',
        speaker: last.origin === 'system'
          ? 'system'
          : last.authorId === selfId
            ? 'self'
            : room.kind === 'direct'
              ? 'direct'
              : 'other',
        name,
        text: body,
        isTask: taskTitle !== undefined,
      };
  if (!i18next.isInitialized) return { preview: body, descriptor };
  const locales = activePreviewLocales();
  return {
    preview: {
      fallback: formatChatRowPreviewDescriptor(descriptor, DEFAULT_LOCALE),
      translations: Object.fromEntries(locales.map(lng => [lng, formatChatRowPreviewDescriptor(descriptor, lng)])),
    },
    descriptor,
  };
}

export const chatRoomPicture = (room: Pick<ChatRoom, 'kind' | 'avatar'>) => room.kind === 'direct' ? null : botGroupPictureUrl(room.avatar);

export function chatRoomRow(room: ChatRoom, serverSnapshot?: ChatSnapshot, selfId?: string, activity?: TeammateActivity, mainChat?: readonly ChatMessage[]): HostedRemoteCollectionItem {
  const snapshot = serverSnapshot && selfId ? chatShownSnapshot(serverSnapshot, selfId) : serverSnapshot;
  const members = snapshot?.members.filter(member => member.state === 'joined') ?? [];
  const last = botGroupListMessage(snapshot?.messages ?? [])
    ?? (snapshot && mainChat ? botGroupListMessage(selfId ? chatShownMessages(mainChat, snapshot.members, selfId) : mainChat) : undefined);
  const ownerMembers = room.kind === 'direct' ? [] : room.assistant === false ? members.filter(member => member.assistant !== true) : members;
  const subtitle = members.map(member => memberName(member, ownerMembers, selfId)).join(' · ');
  const builtPreview = last ? buildChatRowPreview(last, room, members, ownerMembers, selfId) : null;
  const preview = builtPreview ? builtPreview.preview : '';
  const externalBadge = room.kind !== 'direct' && room.external === true ? (i18next.isInitialized ? {
    fallback: i18next.t('groupChat.externalBadge', { lng: DEFAULT_LOCALE }),
    translations: Object.fromEntries(
      activePreviewLocales().map(lng => [lng, i18next.t('groupChat.externalBadge', { lng })]),
    ),
  } : 'External') : undefined;
  const avatar = botGroupPictureAvatar(room.name, chatRoomPicture(room));
  const mainRead = snapshot?.reads?.find(read => read.thread_key === 'main');
  const notificationMode = room.kind !== 'direct' && snapshot?.reads
    ? chatGroupNotificationPreference(room, mainRead).notificationMode
    : undefined;
  return { key: `chat:${room.id}`, host: { deviceId: '', deviceName: '' },
    lastReplySequence: snapshot && selfId ? chatLastReplySequence(snapshot.messages, selfId) : undefined,
    chatUnread: snapshot?.reads && selfId ? chatUnread(snapshot, selfId) : undefined,
    ...(notificationMode ? { notificationMode } : {}),
    ...(snapshot && builtPreview ? { chatPreview: builtPreview.descriptor } : {}),
    groupMembers: snapshot ? members.map(member => chatMemberIdentity(member, ownerMembers, selfId)) : undefined, item: {
    ref: { collectionId: 'bot-groups', kind: 'bot-group', id: room.id },
    revision: String(room.head ?? room.revision), display: { title: room.name,
      ...(avatar ? { avatar } : {}),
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

function chatUnread(snapshot: ChatSnapshot, selfId: string): NonNullable<HostedRemoteCollectionItem['chatUnread']> {
  const main = snapshot.reads?.find(read => read.thread_key === 'main');
  if (main?.muted || snapshot.room.archived || snapshot.room.dissolved_at) return { count: 0, mentioned: false, threadCount: 0, threadMentioned: false };
  const messages = snapshot.messages.filter(message => {
    if (message.deleted || message.authorId === selfId || message.origin === 'system' || message.origin === 'import') return false;
    const read = message.threadRootId ? snapshot.reads?.find(read => read.thread_key === message.threadRootId) : main;
    return !read?.muted && BigInt(chatCursor(message.seq)) > BigInt(chatCursor(read?.read_seq ?? '0'))
      && (!message.threadRootId || read?.following || isUnreadGroupMentionForSelf(message, selfId, snapshot.mentionReadIds));
  });
  return { count: messages.length, mentioned: messages.some(message => isUnreadGroupMentionForSelf(message, selfId, snapshot.mentionReadIds)),
    threadCount: messages.filter(message => message.threadRootId).length,
    threadMentioned: messages.some(message => message.threadRootId && isUnreadGroupMentionForSelf(message, selfId, snapshot.mentionReadIds)) };
}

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

export function chatReadAt(snapshot: ChatSnapshot, selfId: string): number {
  const sequence = chatReadSequence(snapshot);
  return chatLastReplyAt(snapshot.messages.filter(message => BigInt(chatCursor(message.seq)) <= BigInt(chatCursor(sequence))), selfId);
}

export function chatMemberAvatar(value: string | null): Pick<BotGroupMemberView, 'avatar' | 'avatarUrl'> {
  const raw = value ?? '';
  try { return { avatar: '', avatarUrl: chatHttpsUrl(raw) }; } catch { }
  const avatar = /^cindy:\/\/avatar\/preset\/(cindy|dash|lizi)$/.test(raw)
    || (raw.length <= 16 && !/[a-zA-Z0-9/:\x00-\x1f]/.test(raw)) ? raw : '';
  return { avatar, avatarUrl: null };
}

function chatMemberIdentity(member: ChatMember, members: readonly ChatMember[], selfId?: string) {
  const avatar = member.kind === 'bot' && member.assistant === true ? BOT_GROUP_ASSISTANT_AVATAR
    : member.groupAvatar ?? member.avatar ?? member.defaultAvatarUrl ?? null;
  return { botId: member.id, name: memberName(member, members, selfId), ...chatMemberAvatar(avatar), avatarColor: '' };
}

export function chatGroupView(
  serverPage: ChatPage,
  selfId: string,
  actors: readonly ChatActor[] = [],
  activityScope: 'thread' | 'group' = 'thread',
  capabilities?: { supportsMessageDelete?: boolean; supportsTopicLock?: boolean; supportsTopicRename?: boolean },
): BotGroupRemoteChatData {
  const page: ChatPage = { ...serverPage, snapshot: chatShownSnapshot(serverPage.snapshot, selfId),
    messages: chatShownMessages(serverPage.messages, serverPage.snapshot.members, selfId),
    ...(serverPage.messageUpdates ? { messageUpdates: chatShownMessages(serverPage.messageUpdates, serverPage.snapshot.members, selfId) } : {}),
    ...(serverPage.previewMessages ? { previewMessages: chatShownMessages(serverPage.previewMessages, serverPage.snapshot.members, selfId) } : {}) };
  const { room, members } = page.snapshot;
  const ownerMembers = room.kind === 'direct' ? [] : room.assistant === false ? members.filter(member => member.assistant !== true) : members;
  const active = members.filter(member => member.state === 'joined');
  const selfMember = active.find(member => member.id === selfId);
  const viewerRole = selfMember?.role ?? null;
  const supportsMessageDelete = capabilities?.supportsMessageDelete === true;
  const supportsTopicLock = capabilities?.supportsTopicLock === true;
  const supportsTopicRename = room.kind === 'group' && capabilities?.supportsTopicRename === true;
  const memberViews: BotGroupMemberView[] = active.map(member => ({
    ...chatMemberIdentity(member, ownerMembers, selfId), actorId: member.id, actorKind: member.kind, isSelf: member.id === selfId,
    isOwned: member.ownerActorId === selfId, role: member.role, ownerActorId: member.ownerActorId,
    ...(member.assistant === true ? { assistant: true } : {}),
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
  const retainedRoot = (message: ChatMessage) => room.kind === 'group' && room.chat_mode === 'topic'
    && !message.threadRootId && ((message.replyCount ?? 0) > 0 || page.threadRootId === message.id);
  const timelineById = new Map(page.messages.map(message => [message.id, message]));
  for (const update of [...page.snapshot.messages, ...(page.messageUpdates ?? [])]) {
    if (update.deleted && timelineById.has(update.id)) timelineById.set(update.id, update);
  }
  const sorted = [...timelineById.values()].filter(message => !message.deleted || retainedRoot(message))
    .sort((a, b) => BigInt(chatCursor(a.seq)) < BigInt(chatCursor(b.seq)) ? -1 : BigInt(a.seq) > BigInt(b.seq) ? 1 : 0);
  const projectMessage = (message: ChatMessage, sequence: number): BotGroupMessageView => {
    if (message.deleted) {
      return {
        id: message.id, sequence, serverSequence: chatCursor(message.seq), kind: 'message',
        authorKind: message.origin === 'system' ? 'system' : message.author.kind === 'human' ? 'user' : 'bot',
        authorBotId: message.authorId, authorName: '', isSelf: message.authorId === selfId,
        threadRootId: message.threadRootId, replyCount: message.replyCount ?? 0,
        content: '', deleted: true, mentions: { all: false, botIds: [] },
        noticeCode: null, planId: null, files: [], attachments: [], createdAt: Date.parse(message.createdAt) || 0,
      };
    }
    const assistantNotice = page.snapshot.members.some(candidate => candidate.id === message.authorId && candidate.assistant) ? readBotGroupAssistantNotice(message) : null;
    const noticeReason = assistantNotice ? groupAssistantNoticeReason(assistantNotice, room.assistant_device_id ?? null) : undefined;
    const capabilityNoticeCode = assistantNotice ? groupAssistantNoticeCode(noticeReason) : readBotGroupCapabilityNotice(message);
    const requester = assistantNotice && page.snapshot.members.find(candidate => candidate.id === assistantNotice.requesterId);
    const runtimeFailureCode = readImportedBotGroupRuntimeFailureCode(message);
    const legacy = runtimeFailureCode ? message.content.find(block => block.type === 'card' && block.namespace === 'cindy.local-history' && block.schemaRevision === 1)?.data : undefined;
    if (runtimeFailureCode) return { id: message.id, sequence, serverSequence: chatCursor(message.seq), kind: 'notice', authorKind: 'system',
      authorBotId: null, authorName: typeof legacy?.authorName === 'string' ? legacy.authorName : '', isSelf: false,
      content: '', mentions: { all: false, botIds: [] }, noticeCode: runtimeFailureCode === 'RUNTIME_TIMEOUT' ? 'member-timeout' : 'member-failed',
      runtimeFailureCode, planId: null, files: [], attachments: [], createdAt: Date.parse(message.createdAt) };
    const member = active.find(candidate => candidate.id === message.authorId);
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
    const liveTaskCards = message.origin === 'system' || planCard || message.deleted ? [] : liveTaskCardsOf(message);
    const canOpenOwnTasks = Boolean(
      member?.ownerActorId === selfId
      || (member?.assistant === true && message.actingFor?.actorId === selfId)
      || (message.authorId === selfId && message.maskAttribution),
    );
    const liveTasks = liveTaskCards.map(card => ({
      ...card,
      ...(canOpenOwnTasks ? { openable: true } : {}),
    }));
    const rawProcess = !message.deleted && message.origin !== 'system' && (message.author.kind === 'bot' || Boolean(message.maskAttribution))
      ? message.content.map(readBotGroupProcessCard).find(Boolean) ?? null : null;
    const process = rawProcess && !canOpenOwnTasks && rawProcess.startedTasks
      ? (({ startedTasks: _omitted, ...rest }) => rest)(rawProcess)
      : rawProcess;
    const title = !message.threadRootId && message.origin !== 'system' ? normalizeBotGroupTopicTitle(message.title) : null;
    const chatModeChange = message.origin === 'system' && !message.threadRootId ? readBotGroupChatModeChangeEvent(message) : null;
    const rawEntryMode = message.entryMode ?? message.entry_mode;
    const entryMode = !message.threadRootId && (rawEntryMode === 'standard' || rawEntryMode === 'topic') ? rawEntryMode : undefined;
    const locked = !message.threadRootId && message.locked === true;
    const rawLockedAt = message.lockedAt ?? message.locked_at;
    const rawLockedBy = message.lockedBy ?? message.locked_by;
    const lockedAt = locked && typeof rawLockedAt === 'string' && Number.isFinite(Date.parse(rawLockedAt)) ? Date.parse(rawLockedAt) : null;
    const lockedBy = locked && typeof rawLockedBy === 'string' && rawLockedBy.trim() ? rawLockedBy.trim() : null;
    const authorMember = member ?? members.find(candidate => candidate.id === message.authorId);
    const messageAuthorKind = message.origin === 'system'
      ? 'system'
      : message.author.kind === 'human' || message.author.kind === 'bot' || message.author.kind === 'integration'
        ? message.author.kind
        : null;
    const canDelete = canDeleteBotGroupMessage({
      supportsMessageDelete,
      viewerActorId: selfId,
      viewerRole,
      messageAuthorId: message.authorId,
      messageAuthorRole: authorMember?.role ?? null,
      messageAuthorKind,
      messageOrigin: message.origin ?? null,
      deleted: message.deleted,
    });
    const canLock = canLockBotGroupTopic({
      supportsTopicLock,
      chatMode: room.chat_mode ?? 'standard',
      viewerRole,
      threadRootId: message.threadRootId,
      messageAuthorKind,
      messageOrigin: message.origin ?? null,
      deleted: message.deleted,
      locked,
    });
    const isSpecialCard = Boolean(planCard || readBotGroupThreadShareCard(message));
    const canRenameTopic = canRenameBotGroupTopic({
      supportsTopicRename,
      chatMode: room.chat_mode ?? 'standard',
      viewerActorId: selfId,
      viewerRole,
      threadRootId: message.threadRootId,
      messageAuthorId: message.authorId,
      messageAuthorKind,
      messageOrigin: message.origin ?? null,
      deleted: message.deleted,
      title,
      entryMode,
      isSpecialCard,
    });
    return { id: message.id, sequence, serverSequence: chatCursor(message.seq), kind: capabilityNoticeCode ? 'notice' : planCard ? 'plan' : message.origin === 'system' ? 'notice' : 'message', ...(capabilityNoticeCode ? { capabilityNoticeCode } : {}),
      ...(noticeReason === 'unbound' && assistantNotice?.requesterId === selfId && page.snapshot.assistantComputers && !room.assistant_device_id ? { canChooseAssistantDevice: true as const } : {}),
      ...(message.maskAttribution ? { maskAttribution: message.maskAttribution } : {}),
      ...(title ? { title } : {}),
      ...(chatModeChange ? { chatModeChange } : {}),
      ...(entryMode ? { entryMode } : {}),
      ...(locked ? { locked: true as const, ...(lockedAt !== null ? { lockedAt } : {}), ...(lockedBy ? { lockedBy } : {}) } : {}),
      ...(canLock ? { canLock: true as const } : {}),
      ...(canRenameTopic ? { canRenameTopic: true as const } : {}),
      ...(canDelete ? { canDelete: true as const } : {}),
      ...(task ? { task } : {}), ...(liveTasks.length ? { liveTask: liveTasks[0], liveTasks } : {}), ...(process ? { process } : {}), threadRootId: message.threadRootId, replyCount: message.replyCount, reactions: message.reactions,
      authorKind: message.origin === 'system' ? 'system' : message.author.kind === 'human' ? 'user' : 'bot',
      authorBotId: message.authorId, authorName: requester ? memberName(requester, ownerMembers, selfId) : joinedName !== undefined ? joinedName
        : member ? memberName(member, ownerMembers, selfId) : message.author.name,
      isSelf: message.authorId === selfId, content: contentText(message), pluginCard: readBotGroupPluginCard(message), mentions: chatMessageMentions(message),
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
    text: mobileMarkdownPreviewText(contentText(message)), attachments: chatMessageAttachments(message).map(({ name, category }) => ({ name,
      category: describeBotGroupThreadRootFallback({ content: [{ type: 'media', caption: name }] })?.kind === 'image' ? 'image' as const : category })),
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
  const threadReadSeq = (rootId: string) =>
    BigInt(chatCursor(page.snapshot.reads?.find(read => read.thread_key === rootId)?.read_seq ?? '0'));
  const threadUnreadFor = (rootId: string, read = threadReadSeq(rootId)) => {
    if (!page.snapshot.reads) return undefined;
    const unread = page.snapshot.messages.filter(reply => reply.threadRootId === rootId && !reply.deleted && reply.origin !== 'system'
      && reply.origin !== 'import' && reply.authorId !== selfId && BigInt(chatCursor(reply.seq)) > read);
    const latest = unread.reduce((max, reply) => Math.max(max, Number(chatCursor(reply.seq))), 0);
    const mentionReadIds = page.snapshot.mentionReadIds;
    return {
      count: unread.length,
      mentioned: unread.some(reply => isUnreadGroupMentionForSelf(reply, selfId, mentionReadIds)),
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
    for (const update of page.messageUpdates ?? []) if (update.deleted) poolById.set(update.id, update);
    const isTopicMode = room.chat_mode === 'topic';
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
      } else if ((!message.deleted || retainedRoot(message)) && ((message.replyCount ?? 0) > 0 || (isTopicMode && isStandaloneTopicRoot(message, room)))) {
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
      return mobileMarkdownPreviewText(botGroupOwnWords(raw));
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
      if (root?.deleted && !retainedRoot(root)) continue;
      const replies = (repliesByRoot.get(rootId) ?? []).sort(compareSeqDesc);
      if (root && (root.replyCount ?? 0) === 0 && replies.length === 0 && !(isTopicMode && isStandaloneTopicRoot(root, room))) continue;
      const latest = replies[0];
      const participated = (root ? isSelfActivity(root) : false) || replies.some(isSelfActivity);
      const mentions = [
        ...(root && !root.deleted && root.origin !== 'system' ? [root] : []),
        ...replies,
      ].filter(message => message.authorId !== selfId
        && message.mentions?.includes(selfId)
        && message.mentionAudience !== 'humans'
        && message.mentionAudience !== 'everyone').sort(compareSeqDesc);
      const read = threadReadSeq(rootId);
      const unread = threadUnreadFor(rootId, read) ?? { count: 0, mentioned: false };
      const unreadMention = unread.mentioned && page.snapshot.mentionReadIds?.length
        ? mentions.find(message => message.threadRootId === rootId && message.origin !== 'import'
          && BigInt(chatCursor(message.seq)) > read && !page.snapshot.mentionReadIds?.includes(message.id))
        : undefined;
      const latestMention = unreadMention ?? mentions[0];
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
      const rootPlainText = root && !root.deleted ? (root.title?.trim() || plainTextFor(root)) : '';
      const rootFallback = root && !root.deleted && !rootPlainText ? describeBotGroupThreadRootFallback(root) : null;
      summaries.push({
        rootId,
        rootAuthorName: root ? authorName(root) : '',
        rootAuthorBotId: root ? root.authorId : null,
        rootText: rootPlainText || rootFallback?.text || '',
        ...(root?.deleted ? { rootDeleted: true as const } : {}),
        ...(root?.locked ? { locked: true as const } : {}),
        ...(rootFallback ? { rootKind: rootFallback.kind } : {}),
        ...(rootCreatedAt !== undefined && Number.isFinite(rootCreatedAt) ? { rootCreatedAt } : {}),
        replyCount: Math.max(root?.replyCount ?? 0, replies.length),
        unread,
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
    if (view.deleted || message.deleted) return;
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
        content: available ? contentText(source) : '', pluginCard: available ? readBotGroupPluginCard(source) : undefined, attachments: available ? chatMessageAttachments(source) : [],
        createdAt: available ? Date.parse(source.createdAt) : null, edited: !!available && (source.revision ?? 1) > 1,
        ...(replyCount !== undefined ? { replyCount } : {}), ...(threadPreview ? { threadPreview } : {}),
        ...(threadUnreadFor(card.threadRootId) ? { threadUnread: threadUnreadFor(card.threadRootId) } : {}) } satisfies BotGroupThreadShareView;
    }
  };
  for (const view of messages) decorateMessage(view, known.get(view.id)!);
  const projectedMessageUpdates: BotGroupMessageView[] = (page.messageUpdates ?? []).map(message => {
    const seq = chatCursor(message.seq);
    const numericSeq = Number.isSafeInteger(Number(seq)) ? Number(seq) : 0;
    const view = projectMessage(message, numericSeq);
    decorateMessage(view, message);
    return view;
  });
  const mainRead = page.snapshot.reads?.find(read => read.thread_key === 'main');
  const last = messages.at(-1);
  const planCreatorsById = new Map((page.plans ?? []).flatMap(plan => plan.id && plan.creator_id ? [[plan.id, plan.creator_id] as const] : []));
  const failures = (page.failures ?? []).flatMap(row => {
    const failure = readBotGroupExecutionFailure(row, room.id);
    if (!failure) return [];
    const member = members.find(candidate => candidate.id === failure.botId);
    const planCreatorId = failure.planId ? planCreatorsById.get(failure.planId) : undefined;
    return [{
      ...failure,
      botName: member ? memberName(member, ownerMembers, selfId) : '',
      ...(planCreatorId ? { planCreatorId } : {}),
    }];
  });
  const waitInput = (row: ChatExecution) => ({ assistant: members.some(member => member.id === row.bot_id && member.assistant === true),
    requesterId: row.requester_id, status: row.status });
  const deviceWait = (row: ChatExecution) => room.kind === 'group' && !!page.snapshot.assistantComputers && !row.executor?.deviceId
    && isBotGroupAssistantDeviceWait(waitInput(row), selfId, room.assistant_device_id);
  const assistantDeviceWaits: BotGroupAssistantDeviceWait[] = (page.executions ?? []).filter(deviceWait).map(row => {
    const source = messages.find(message => message.id === row.source_message_id);
    return { executionId: row.id, sourceMessageId: row.source_message_id,
      requestText: source ? mobileMarkdownPreviewText(botGroupMessageSummaryText(source)).slice(0, 120) : '' };
  });
  const executions = (page.executions ?? []).filter(row => ['queued', 'running', 'needs_input', 'stopping'].includes(row.status)
    && !isBotGroupAssistantWaitPrivate(waitInput(row), selfId) && !deviceWait(row));
  const picture = chatRoomPicture(room);
  const publicAddress = room.kind === 'group' && !room.archived && !room.dissolved_at && typeof room.public_address === 'string'
    && /^[a-z0-9][a-z0-9-]{1,22}[a-z0-9]$/.test(room.public_address) ? room.public_address : null;
  const speakers = executions.map(row => {
    const bot = page.snapshot.members.find(member => member.id === row.bot_id);
    const requester = page.snapshot.members.find(member => member.id === row.requester_id);
    const source = [...page.messages, ...page.snapshot.messages].find(message => message.id === row.source_message_id);
    const threadRootId = botGroupExecutionThreadScope(room.chat_mode, row, source ?? (row.threadRootId !== undefined ? row : undefined));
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
  const isOrgGroup = room.kind === 'group' && Boolean(room.org_id || room.org_name);
  const memberInvitePermission = resolveBotGroupMemberInvitePermission({
    memberInvitePermission: room.member_invite_permission,
    allowMemberInvites: room.allow_member_invites,
  });
  const botInvitePermission = resolveBotGroupBotInvitePermission({
    botInvitePermission: room.bot_invite_permission,
    isOrgGroup,
  });
  const joinScope: BotGroupJoinScope = room.join_scope === 'org_only' ? 'org_only' : 'any';
  const joinVerification: BotGroupJoinVerification = room.join_verification === 'external_approval'
    || room.join_verification === 'approval_required'
    || room.join_verification === 'closed'
    ? room.join_verification
    : 'open';
  const pendingJoinRequestCount = typeof room.pending_join_request_count === 'number'
    && Number.isSafeInteger(room.pending_join_request_count)
    && room.pending_join_request_count >= 0
    ? room.pending_join_request_count
    : undefined;
  const orgPolicyLocks = room.org_policy_locks && typeof room.org_policy_locks === 'object' ? room.org_policy_locks : undefined;
  return { ...(page.snapshot.assistantComputers ? { assistantComputers: page.snapshot.assistantComputers, assistantDeviceId: room.assistant_device_id ?? null } : {}),
    ...(assistantDeviceWaits.length ? { assistantDeviceWaits } : {}), id: room.id, conversationKind: room.kind === 'direct' ? 'direct' : 'group',
    name: room.kind === 'direct' ? active.filter(member => member.id !== selfId).map(member => memberName(member, [])).join(', ') || room.name : room.name,
    ...(room.kind !== 'direct' && room.org_name ? { orgName: room.org_name } : {}),
    ...(room.kind !== 'direct' && room.external === true ? { external: true } : {}),
    ...(picture ? { avatarUrl: picture } : {}),
    ...(room.kind !== 'direct' && page.snapshot.reads ? chatGroupNotificationPreference(room, mainRead) : {}),
    serverBacked: true, supportsGroupLeave: room.kind !== 'direct', dissolvedAt: room.dissolved_at ?? null, archived: room.archived, selfActorId: selfId,
    canStopAll: false, supportsOwnedStop: true,
    canInvite: room.kind !== 'direct' && !room.archived && !room.dissolved_at && (!!publicAddress || !!chatGroupInvitationActor(active, selfId,
      room.member_invite_permission ? memberInvitePermission : (room.kind === 'group' && room.allow_member_invites === true))),
    ...(room.kind === 'group' ? {
      joinScope,
      joinVerification,
      memberInvitePermission,
      botInvitePermission,
      canInviteBots: !room.archived && !room.dissolved_at && chatGroupCanInviteBots(active, selfId, botInvitePermission),
      ...(pendingJoinRequestCount !== undefined ? { pendingJoinRequestCount } : {}),
      ...(orgPolicyLocks ? { orgPolicyLocks } : {}),
    } : {}),
    ...(publicAddress ? { publicAddress } : {}),
    topic: room.topic, description: room.description,
    supportsSettingsManagement: room.kind === 'group', supportsMemberRemoval: room.kind === 'group',
    revision: room.revision, members: memberViews, allowMentionAllBots: room.allow_mention_all_bots === true, allowMemberMentionAll: room.allow_member_mention_all === true, allowMemberInvites: room.allow_member_invites === true,
    botReplyInThread: room.bot_reply_in_thread === true,
    chatMode: room.chat_mode === 'topic' ? 'topic' : 'standard',
    topicPostPermission: room.topic_post_permission === 'managers' ? 'managers' : 'all',
    ...(room.chat_mode_changed_seq ? { chatModeChangedSeq: room.chat_mode_changed_seq } : {}),
    slowmodeSeconds: normalizeBotGroupSlowmodeSeconds(room.slowmode_seconds),
    topicPostSlowmodeSeconds: normalizeBotGroupSlowmodeSeconds(room.topic_post_slowmode_seconds),
    replyMode: room.response_mode, speakingMode: room.speaking_mode,
    organizerBotId: room.organizer_id ?? null, projectDir: null, projectDirName: null,
    createdAt: Date.parse(room.created_at), updatedAt: Date.parse(room.updated_at),
    lastMessage: last ? { authorKind: last.authorKind, authorName: last.authorName, preview: mobileMarkdownPreviewText(last.threadShare ? i18next.t(last.isSelf ? 'groupChat.thread.sidebarOwn' : 'groupChat.thread.sidebarOther', { name: last.authorName }) : last.title ? botGroupMessageHeadline(last) : botGroupMessageSummaryText(last)).slice(0, 80), createdAt: last.createdAt } : null,
    speakingBotIds: speakers.map(speaker => speaker.botId), planningBotId: null,
    openPlan: open ? { id: open.id, status: open.status, currentStep: open.currentStep, stepCount: open.steps.length,
      currentBotName: currentStep?.botName ?? null, currentStepStatus: currentStep?.status ?? null, ...(open.kind ? { kind: open.kind } : {}) } : null,
    plans, messages: projectBotGroupExecutionFailures(messages, failures),
    executionFailures: failures,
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

type ChatMe = { actor: { id: string; kind: string }; groupAssistantActorId?: unknown; capabilities?: { companionHome?: boolean; companionDeleteDisposition?: number; groupLifecycleVersion?: number; conversationListStateVersion?: number; groupSingleSpeaker?: number; independentReplies?: number; personalMentionHistory?: number; personalMask?: number; groupMemberAvatar?: number; groupAvatar?: number; groupMentionAudiences?: number; groupMemberMentionAll?: number; groupMemberInvites?: number; groupNotificationSettings?: number; groupAssistant?: number; groupThreadIndex?: number; groupBotReplyInThread?: number; groupTopicMode?: number; groupMessageDelete?: number; groupSlowmode?: number; groupTopicLock?: number; groupTopicRename?: number; groupJoinControl?: number; groupOwnerTransferLeave?: number; groupDissolveHide?: number } };

export interface ChatThreadListOptions {
  chatMode?: BotGroupChatMode;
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
export const CHAT_RATE_LIMIT_FALLBACK_MS = 5_000;
export const CHAT_METADATA_RATE_LIMIT_FALLBACK_MS = 15_000;
const CHAT_MAX_RETRY_WAIT_MS = 10 * 60_000;
export function chatRetryWaitMs(retryAt: number | undefined, now = Date.now()): number {
  if (retryAt === undefined || !Number.isFinite(retryAt)) return 0;
  return Math.min(CHAT_MAX_RETRY_WAIT_MS, Math.max(0, retryAt - now));
}
const RATE_LIMIT_SPECIFIC_CODE = /^[A-Z][A-Z0-9_]{2,64}$/;
const RATE_LIMIT_GENERIC_CODE = /^(?:HTTP_\d+|INVALID_PARAMS|INTERNAL)$/;
export function chatRateLimitDeadline(error: unknown, fallbackMs = CHAT_RATE_LIMIT_FALLBACK_MS): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const status = 'status' in error ? (error as { status?: unknown }).status : undefined;
  const code = 'code' in error ? (error as { code?: unknown }).code : undefined;
  const message = error instanceof Error ? error.message : undefined;
  const hasSpecificCode = typeof code === 'string'
    && RATE_LIMIT_SPECIFIC_CODE.test(code)
    && !RATE_LIMIT_GENERIC_CODE.test(code);
  if (code === 'SLOWMODE_LIMITED' || (!hasSpecificCode && typeof message === 'string' && /\bSLOWMODE_LIMITED\b/.test(message))) return undefined;
  if (status !== 429 && code !== 'RATE_LIMITED') return undefined;
  const now = Date.now();
  const retryAt = 'retryAt' in error && typeof (error as { retryAt?: unknown }).retryAt === 'number'
    ? (error as { retryAt: number }).retryAt
    : undefined;
  const deadline = Number.isFinite(retryAt) ? retryAt : now + fallbackMs;
  return now + Math.max(1_000, chatRetryWaitMs(deadline, now));
}
export function chatDegradableMetadataError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (chatAccessLost(error)) return false;
  if (error instanceof Error && (error.message === 'OWNER_CHANGED' || error.name === 'AbortError')) return false;
  return chatRateLimitDeadline(error) !== undefined;
}

type ChatMeRaw = { actor?: { id?: string; kind?: string }; groupAssistantActorId?: unknown; capabilities?: ChatMe['capabilities'] };

export interface ChatAccountIdentity {
  request?: ChatRequest;
  known?: { id: string; at: number; capabilities: ChatMe['capabilities'] };
  readGeneration?: number;
  reading?: Promise<{ id: string; capabilities: ChatMe['capabilities'] }>;
  readingRaw?: Promise<ChatMeRaw>;
  peekHistory?: (human: string) => ChatHistory | undefined;
  groupAssistant?: Map<string, { revision: number; assistant: boolean }>;
  groupAssistantListeners?: Set<() => void>;
  groupAssistantNotifying?: boolean;
}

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
export const CHAT_REACTORS_PAGE_LIMIT = 100;

export interface ChatReactorsOptions {
  members?: readonly ChatMember[];
  selfId?: string;
}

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
  const rowMainChats = new Map<string, Promise<ChatMessage[]>>();
  const pendingReactorMembers = new Map<string, Promise<ChatMember[]>>();
  const reactorMemberGeneration = new Map<string, number>();
  const bumpReactorMembers = (room: string) => {
    reactorMemberGeneration.set(room, (reactorMemberGeneration.get(room) ?? 0) + 1);
  };
  const readReactorMembers = (room: string, signal?: AbortSignal): Promise<ChatMember[]> => {
    if (signal?.aborted) return Promise.resolve([]);
    const key = `${room}:${account.readGeneration ?? 0}:${reactorMemberGeneration.get(room) ?? 0}`;
    let pending = pendingReactorMembers.get(key);
    if (!pending) {
      pending = request<ChatMember[]>(`/conversations/${room}/members`, 'GET', undefined, undefined)
        .then(members => {
          if (!Array.isArray(members)) throw new Error('INVALID_CHAT_MEMBERS');
          return members;
        })
        .finally(() => {
          if (pendingReactorMembers.get(key) === pending) pendingReactorMembers.delete(key);
        });
      void pending.catch(() => undefined);
      pendingReactorMembers.set(key, pending);
    }
    return raceAbort(pending, signal);
  };
  const retryDelays = [30_000, 60_000, 120_000, 240_000, 480_000];
  let historyCache: Promise<ChatHistory> | undefined;
  const cache = () => openHistory ? historyCache ??= identity().then(openHistory).catch(error => { historyCache = undefined; throw error; }) : undefined;
  async function companionProfile(actorId: string): Promise<unknown> {
    const rows = await request<Array<{ key?: unknown; value?: unknown }>>(PROFILE_ONLY, 'GET', undefined, chatId(actorId));
    const row = (Array.isArray(rows) ? rows : []).find(candidate => candidate?.key === 'companion.profile.v1');
    if (row) return row.value;
    try {
      const entry = await request<{ deleted?: unknown; value?: unknown; blob?: unknown } | null>(PROFILE_STORED, 'GET', undefined, chatId(actorId));
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || entry.deleted !== false) return undefined;
      if (entry.blob === true) return PROFILE_IN_BUCKET;
      const wrapped = entry.value as { companionStore?: unknown; value?: unknown } | null;
      return wrapped && typeof wrapped === 'object' && wrapped.companionStore === 1 ? wrapped.value : entry.value;
    } catch (error) {
      if (error && typeof error === 'object' && 'status' in error && error.status === 404) return undefined;
      throw error;
    }
  }
  async function readPlans(room: string, messages: readonly ChatMessage[]): Promise<ChatPlan[] | undefined> {
    const ids = [...new Set(messages.map(messagePlanId).filter((id): id is string => id !== null))];
    try {
      const plans = await request<ChatPlan[]>(`/conversations/${room}/plans${ids.length ? `?ids=${ids.join(',')}` : ''}`);
      if (!Array.isArray(plans)) throw new Error('INVALID_CHAT_RESPONSE');
      return plans;
    } catch (error) {
      if (chatRejection(error, 404, 'NOT_FOUND')) return undefined;
      throw error;
    }
  }
  async function messagePage(room: string, query: string) {
    const stored = await cache();
    return stored ? stored.page<ChatMessage>(room, new URLSearchParams(query)) : request<ChatMessage[]>(`/conversations/${room}/messages?${query}`);
  }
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
  let supportsOwnerTransferLeave = false;
  let supportsDissolveHide = false;
  let supportsListRemoval = false;
  let singleSpeaker = false;
  let independentReplies = false;
  let personalMask = false;
  let supportsPersonalMentionHistory = false;
  let supportsMemberAvatar = false;
  let supportsGroupAvatar = false;
  let supportsNotificationSettings = false;
  let supportsMentionAudiences = false;
  let supportsMemberMentionAll = false;
  let supportsMemberInvites = false;
  let supportsGroupAssistant = false;
  let supportsGroupThreadIndex = false;
  let supportsBotReplyInThread = false;
  let supportsTopicMode = false;
  let supportsMessageDelete = false;
  let supportsCompanionDeleteDisposition = false;
  let supportsSlowmode = false;
  let supportsTopicLock = false;
  let supportsTopicRename = false;
  let supportsJoinControl = false;
  let capabilitiesKnown = !!account.known;
  function adopt(capabilities: ChatMe['capabilities']) {
    supportsDissolve = capabilities?.groupLifecycleVersion === 1;
    supportsOwnerTransferLeave = capabilities?.groupOwnerTransferLeave === 1;
    supportsDissolveHide = capabilities?.groupDissolveHide === 1;
    supportsListRemoval = capabilities?.conversationListStateVersion === 1;
    independentReplies = capabilities?.independentReplies === 1;
    singleSpeaker = capabilities?.groupSingleSpeaker === 1;
    supportsPersonalMentionHistory = capabilities?.personalMentionHistory === 1;
    personalMask = capabilities?.personalMask === 1;
    supportsMemberAvatar = capabilities?.groupMemberAvatar === 1;
    supportsGroupAvatar = capabilities?.groupAvatar === 1;
    supportsNotificationSettings = capabilities?.groupNotificationSettings === 1;
    supportsMentionAudiences = capabilities?.groupMentionAudiences === 1;
    supportsMemberMentionAll = capabilities?.groupMemberMentionAll === 1;
    supportsMemberInvites = capabilities?.groupMemberInvites === 1;
    supportsGroupAssistant = capabilities?.groupAssistant === 1;
    supportsGroupThreadIndex = capabilities?.groupThreadIndex === 1;
    supportsBotReplyInThread = capabilities?.groupBotReplyInThread === 1;
    supportsTopicMode = capabilities?.groupTopicMode === 1;
    supportsMessageDelete = capabilities?.groupMessageDelete === 1;
    supportsCompanionDeleteDisposition = capabilities?.companionDeleteDisposition === 1;
    supportsSlowmode = capabilities?.groupSlowmode === 1;
    supportsTopicLock = capabilities?.groupTopicLock === 1;
    supportsTopicRename = capabilities?.groupTopicRename === 1;
    supportsJoinControl = capabilities?.groupJoinControl === 1;
    capabilitiesKnown = true;
  }
  if (account.known) adopt(account.known.capabilities);
  function readRawMe() {
    const raw = account.readingRaw ??= (account.request ?? request)<ChatMeRaw>('/me')
      .finally(() => { if (account.readingRaw === raw) account.readingRaw = undefined; });
    return raw;
  }
  async function identity(options?: { allowStale?: boolean; signal?: AbortSignal }) {
    if (account.known && (options?.allowStale || (openHistory && Date.now() - account.known.at < 60_000))) {
      adopt(account.known.capabilities);
      return account.known.id;
    }
    const generation = account.readGeneration;
    const reading = account.reading ??= (async () => {
      const me = await readRawMe();
      if (generation !== account.readGeneration) throw new Error('CHAT_READ_INTERRUPTED');
      if (me?.actor?.kind !== 'human' || typeof me.actor.id !== 'string') throw new Error('INVALID_CHAT_IDENTITY');
      const id = chatId(me.actor.id);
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
      const address = parseGroupPublicAddress(link);
      if (address) return invitationPreview({ ...await request<MobileChatInvitePreview>('/public-addresses/preview', 'POST', { address }, undefined, signal),
        expiresAt: null, reusable: true, publicAddress: address });
      return invitationPreview(await request<MobileChatInvitePreview>('/invite-links/preview', 'POST', { token: invitationToken(link) }, undefined, signal));
    },
    async acceptInvite(
      link: string,
      operationId: string,
      signal?: AbortSignal,
      options?: { mode?: 'accept' | 'request'; note?: string },
    ): Promise<{ groupId: string; status?: 'joined' | 'pending'; requestId?: string; expiresAt?: string | null }> {
      const address = parseGroupPublicAddress(link);
      const token = address ? null : invitationToken(link);
      if (!/^[a-zA-Z0-9_.:-]{8,160}$/.test(operationId)) throw new Error('INVALID_OPERATION_ID');
      const mode = options?.mode === 'request' ? 'request' : 'accept';
      const note = normalizeBotGroupJoinNote(options?.note, BOT_GROUP_JOIN_REQUEST_NOTE_MAX_CHARS);
      const result = mode === 'request'
        ? (address
          ? await request<{ groupId: string; status?: 'joined' | 'pending'; requestId?: string; expiresAt?: string | null }>('/public-addresses/request', 'POST', { address, operationId, ...(note ? { note } : {}) }, undefined, signal)
          : await request<{ groupId: string; status?: 'joined' | 'pending'; requestId?: string; expiresAt?: string | null }>('/invite-links/request', 'POST', { token, operationId, ...(note ? { note } : {}) }, undefined, signal))
        : (address
          ? await request<{ groupId: string; status?: 'joined' | 'pending'; requestId?: string; expiresAt?: string | null }>('/public-addresses/join', 'POST', { address, operationId }, undefined, signal)
          : await request<{ groupId: string; status?: 'joined' | 'pending'; requestId?: string; expiresAt?: string | null }>('/invite-links/accept', 'POST', { token, operationId }, undefined, signal));
      const groupId = chatId(result?.groupId);
      if (result?.status !== 'pending') this.invalidateHistory(groupId, true);
      return {
        groupId,
        ...(result?.status ? { status: result.status } : {}),
        ...(typeof result?.requestId === 'string' ? { requestId: result.requestId } : {}),
        ...(result?.expiresAt !== undefined ? { expiresAt: result.expiresAt } : {}),
      };
    },
    async withdrawJoinRequest(roomId: string, operationId: string, signal?: AbortSignal): Promise<void> {
      if (!/^[a-zA-Z0-9_.:-]{8,160}$/.test(operationId)) throw new Error('INVALID_OPERATION_ID');
      await request(`/conversations/${chatId(roomId)}/join-requests/mine`, 'DELETE', { operationId }, undefined, signal);
    },
    invalidateHistory(room: string, metadata = false) {
      if (metadata) {
        bumpReactorMembers(room);
        for (const key of threadFailures.keys()) if (key.startsWith(`${room}:`)) threadFailures.delete(key);
      }
      void cache()?.then(value => value.invalidate(room, metadata)).catch(() => undefined); },
    async acceptRead(room: string, value: unknown, threadRootId?: string | null, receipt = false): Promise<boolean> {
      const stored = await cache();
      const read = receipt && value && typeof value === 'object' && !Array.isArray(value) ? { ...value, threadRootId: threadRootId ?? null } : value;
      const applied = !!stored && await stored.readState(room, read, receipt).catch(() => false);
      if (!applied) stored?.invalidate(room, true);
      return applied;
    },
    async refreshHistory(room: string, metadata = false) {
      if (metadata) bumpReactorMembers(room);
      const value = await cache();
      value?.invalidate(room, metadata);
      await value?.snapshot(room);
    },
    peekSnapshot(roomId: string): (ChatSnapshot & { cacheGeneration: string }) | undefined {
      const human = account.known?.id;
      if (!human) return undefined;
      try { return account.peekHistory?.(human)?.committedSnapshot<ChatSnapshot>(chatId(roomId)); }
      catch { return undefined; }
    },
    async receiveChanges(roomId: string, batch: ChatHistoryBatch, subscribedAfter?: string): Promise<string | undefined> {
      const stored = await cache();
      return stored ? stored.receive(chatId(roomId), batch, subscribedAfter) : undefined;
    },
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
    subscribeGroupAssistant(listener: () => void) {
      const listeners = account.groupAssistantListeners ??= new Set();
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    knownGroupAssistant(roomId: string): boolean | null | undefined {
      const known = account.known;
      if (!known) return undefined;
      if (known.capabilities?.groupAssistant !== 1) return null;
      return account.groupAssistant?.get(`${known.id}\n${roomId}`)?.assistant;
    },
    knownGroupAssistantRevision(roomId: string): number | undefined {
      const known = account.known;
      return known?.capabilities?.groupAssistant === 1 ? account.groupAssistant?.get(`${known.id}\n${roomId}`)?.revision : undefined;
    },
    lifecycleCapabilities: () => ({ supportsPersonalMentionHistory, supportsDissolve, supportsListRemoval, singleSpeaker, supportsMemberAvatar, supportsGroupAvatar, supportsMentionAudiences, supportsMemberMentionAll, supportsMemberInvites, supportsNotificationSettings, supportsGroupAssistant, supportsGroupThreadIndex, supportsBotReplyInThread, supportsTopicMode, supportsMessageDelete, supportsSlowmode, supportsTopicLock, supportsTopicRename, supportsJoinControl, supportsScopedStop: singleSpeaker }),
    async groupSettings(roomId: string) {
      const [snapshot, self] = await Promise.all([
        request<ChatSnapshot>(`/conversations/${chatId(roomId)}/snapshot`), identity(),
      ]);
      if (snapshot.room.id !== roomId || snapshot.room.kind !== 'group' || !Array.isArray(snapshot.members)) throw new Error('INVALID_CHAT_SNAPSHOT');
      return { snapshot, self, manager: chatGroupManager(snapshot, self) };
    },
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
      if (action.type === 'deleteMessage') {
        await identity();
        if (!supportsMessageDelete) throw new Error('CHAT_UNAVAILABLE');
        const result = await request(`/conversations/${chatId(roomId)}/messages/${chatId(action.messageId)}`, 'DELETE', { operationId }, managerId ? chatId(managerId) : undefined);
        (await cache())?.invalidate(roomId, true);
        return result;
      }
      if (action.type === 'lockTopic') {
        await identity();
        if (!supportsTopicLock) throw new Error('CHAT_UNAVAILABLE');
        const result = await request(`/conversations/${chatId(roomId)}/messages/${chatId(action.messageId)}/lock`, 'PATCH', { operationId, locked: action.locked }, managerId ? chatId(managerId) : undefined);
        (await cache())?.invalidate(roomId, true);
        return result;
      }
      if (action.type === 'renameTopic') {
        await identity();
        if (!supportsTopicRename) throw new Error('CHAT_UNAVAILABLE');
        const title = normalizeBotGroupTopicTitle(action.title);
        if (!title) throw new Error('TOPIC_TITLE_REQUIRED');
        const result = await request(`/conversations/${chatId(roomId)}/messages/${chatId(action.messageId)}/title`, 'PATCH', { operationId, title }, managerId ? chatId(managerId) : undefined);
        (await cache())?.invalidate(roomId, true);
        return result;
      }
      if (action.type === 'listJoinRequests') {
        await identity();
        if (!supportsJoinControl) throw new Error('CHAT_UNAVAILABLE');
        const query = new URLSearchParams();
        query.set('status', action.status ?? 'pending');
        if (action.before) query.set('before', action.before);
        if (action.limit !== undefined) query.set('limit', String(action.limit));
        const raw = await request<{ requests?: unknown; hasMore?: unknown; nextBefore?: unknown }>(`/conversations/${chatId(roomId)}/join-requests?${query}`, 'GET', undefined, managerId ? chatId(managerId) : undefined);
        const list = Array.isArray(raw?.requests) ? raw.requests : [];
        const requests: ChatJoinRequestItem[] = list.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object').map((item): ChatJoinRequestItem => ({
          id: String(item.id ?? ''),
          groupId: typeof item.groupId === 'string' && item.groupId ? item.groupId : roomId,
          status: item.status === 'approved' || item.status === 'rejected' || item.status === 'withdrawn' || item.status === 'expired' ? item.status : 'pending',
          actorId: String(item.actorId ?? ''),
          displayName: typeof item.displayName === 'string' ? item.displayName : '',
          ...(typeof item.avatarUrl === 'string' || item.avatarUrl === null ? { avatarUrl: item.avatarUrl } : {}),
          ...(typeof item.orgName === 'string' || item.orgName === null ? { orgName: item.orgName } : {}),
          ...(typeof item.department === 'string' || item.department === null ? { department: item.department } : {}),
          ...(item.external === true ? { external: true } : {}),
          sourceKind: item.sourceKind === 'public_address' ? 'public_address' : 'invite_link',
          ...(typeof item.inviterName === 'string' || item.inviterName === null ? { inviterName: item.inviterName } : {}),
          ...(typeof item.note === 'string' || item.note === null ? { note: item.note } : {}),
          createdAt: typeof item.createdAt === 'string' ? item.createdAt : '',
          ...(typeof item.expiresAt === 'string' || item.expiresAt === null ? { expiresAt: item.expiresAt } : {}),
        })).filter(item => Boolean(item.id && item.actorId));
        return { requests, hasMore: raw?.hasMore === true, nextBefore: typeof raw?.nextBefore === 'string' ? raw.nextBefore : null } satisfies ChatJoinRequestPage;
      }
      if (action.type === 'withdrawJoinRequest') {
        await identity();
        if (!supportsJoinControl) throw new Error('CHAT_UNAVAILABLE');
        return request(`/conversations/${chatId(roomId)}/join-requests/mine`, 'DELETE', { operationId });
      }
      if (action.type === 'decideJoinRequest') {
        await identity();
        if (!supportsJoinControl) throw new Error('CHAT_UNAVAILABLE');
        const reason = normalizeBotGroupJoinNote(action.reason, BOT_GROUP_JOIN_REQUEST_REASON_MAX_CHARS);
        const result = await request(`/conversations/${chatId(roomId)}/join-requests/${chatId(action.requestId)}/decide`, 'POST', {
          operationId,
          decision: action.decision,
          ...(reason ? { reason } : {}),
        }, managerId ? chatId(managerId) : undefined);
        (await cache())?.invalidate(roomId, true);
        return result;
      }
      if (action.type === 'update' && (action.joinScope !== undefined || action.joinVerification !== undefined
        || action.memberInvitePermission !== undefined || action.botInvitePermission !== undefined || action.disablePublicAddress !== undefined)) {
        await identity();
        if (!supportsJoinControl) throw new Error('CHAT_UNAVAILABLE');
      }
      if (action.type === 'update' && action.botReplyInThread !== undefined) {
        await identity();
        if (!supportsBotReplyInThread) throw new Error('CHAT_UNAVAILABLE');
      }
      if (action.type === 'update' && (action.chatMode !== undefined || action.topicPostPermission !== undefined)) {
        await identity();
        if (!supportsTopicMode) throw new Error('CHAT_UNAVAILABLE');
      }
      if (action.type === 'update' && (action.slowmodeSeconds !== undefined || action.topicPostSlowmodeSeconds !== undefined)) {
        await identity();
        if (!supportsSlowmode) throw new Error('CHAT_UNAVAILABLE');
      }
      if (action.type === 'update' && action.assistant !== undefined) {
        await identity();
        if (!supportsGroupAssistant) throw new Error('CHAT_UNAVAILABLE');
      }
      if (action.type === 'update' && action.avatar !== undefined) {
        await identity();
        if (!supportsGroupAvatar) throw new Error('CHAT_UNAVAILABLE');
      }
      const [route, method] = SETTINGS_ROUTES[action.type];
      const { type: _type, ...body } = action;
      return request(`/conversations/${chatId(roomId)}${route}`, method, { operationId, ...body }, managerId ? chatId(managerId) : undefined);
    },
    publicAddressLink(address: string): string {
      if (!inviteShares) throw new Error('CHAT_ENDPOINT_UNAVAILABLE');
      return inviteShares.publicAddress(address);
    },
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
      if (account.reading || account.readingRaw) {
        account.readGeneration = (account.readGeneration ?? 0) + 1;
        account.reading = undefined;
        account.readingRaw = undefined;
      }
      personalList.interruptPendingSync();
    },
    async syncListState(force = false, options?: { allowStaleIdentity?: boolean; signal?: AbortSignal }) {
      await identity({ allowStale: options?.allowStaleIdentity, signal: options?.signal });
      if (supportsListRemoval) await raceAbort(force ? personalList.sync(request) : personalList.ensureSynced(request), options?.signal);
    },
    async resyncListState() { await identity(); if (supportsListRemoval) await personalList.resync(request); },
    async listHiddenGroups() {
      await identity();
      if (!supportsListRemoval) return [];
      return personalList.listHiddenGroups(request);
    },
    async restoreHiddenGroup(roomId: string, revision: number, operationId: string) {
      await identity();
      if (!supportsListRemoval) throw new Error('LIFECYCLE_UNAVAILABLE');
      await personalList.restoreHiddenGroup(request, chatId(roomId), revision, operationId);
    },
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
      const result = await request<{ revision: number; dissolvedAt: string; dissolvedBy: string; listState?: unknown }>(
        `/conversations/${roomId}/dissolve`,
        'POST',
        { operationId, expectedRevision, ...(supportsDissolveHide ? { hideFromList: true } : {}) },
        owner.id,
      );
      if (!Number.isSafeInteger(result?.revision) || result.revision < 1 || !Number.isFinite(Date.parse(result.dissolvedAt))) throw new Error('INVALID_CHAT_RESPONSE');
      chatId(result.dissolvedBy);
      let mergedHidden = false;
      if (result.listState) {
        try {
          personalList.merge(result.listState);
          mergedHidden = personalList.hidden(chatId(roomId));
        } catch {}
      }
      if (!mergedHidden && supportsListRemoval) {
        await personalList.setHidden(request, chatId(roomId), true, `${operationId}:hide`).catch(() => undefined);
      }
    },
    async leave(roomId: string, operationId: string, transferToActorId?: string) {
      const self = await identity();
      const snapshot = await request<ChatSnapshot>(`/conversations/${chatId(roomId)}/snapshot`);
      if (snapshot.room.kind !== 'group') throw new Error('GROUP_REQUIRED');
      if (transferToActorId) {
        const targetId = chatId(transferToActorId);
        const selfMember = snapshot.members.find(m => m.state === 'joined' && m.id === self);
        const owner = snapshot.members.find(m => m.state === 'joined' && m.role === 'owner' && (m.id === self || m.ownerActorId === self));
        const hasOtherOwner = snapshot.members.some(m => m.state === 'joined' && m.role === 'owner' && m.id !== self && m.ownerActorId !== self);
        if (owner && !hasOtherOwner) {
          const recipient = snapshot.members.find(m => m.id === targetId && m.state === 'joined');
          if (!recipient) throw new Error('MEMBER_NOT_FOUND');
          if (recipient.kind !== 'human') throw new Error('HUMAN_OWNER_REQUIRED');
          if (supportsOwnerTransferLeave && selfMember?.role === 'owner') {
            await request(`/conversations/${roomId}/members`, 'POST', {
              operationId,
              actorId: self,
              action: 'leave',
              transferOwnerTo: targetId,
            });
            return;
          }
          await request(`/conversations/${roomId}/transfer`, 'POST', { operationId: `${operationId}:transfer`, actorId: targetId }, owner.id);
        }
        try {
          await request(`/conversations/${roomId}/members`, 'POST', { operationId, actorId: self, action: 'leave' });
        } catch (error) {
          const status = (error as { status?: number } | null)?.status;
          if (typeof status === 'number' && status >= 400 && status < 500) throw error;
          await request(`/conversations/${roomId}/members`, 'POST', { operationId, actorId: self, action: 'leave' });
        }
        return;
      }
      await request(`/conversations/${roomId}/members`, 'POST', { operationId, actorId: self, action: 'leave' });
    },
    async list(options?: { includeHidden?: boolean }): Promise<ChatRoom[]> {
      const includeHidden = options?.includeHidden === true;
      const rooms = new Map<string, ChatRoom>();
      const cursors = new Set<string>();
      let after: string | undefined;
      do {
        const page = await request<ChatRoom[]>(`/conversations?limit=100${after ? `&after=${after}` : ''}`);
        if (!Array.isArray(page)) throw new Error('INVALID_CHAT_LIST');
        for (const room of page) {
          chatId(room.id);
          if (!['direct', 'group', 'channel'].includes(room.kind)) throw new Error('INVALID_CHAT_LIST');
          if (room.state === 'joined' && room.kind === 'group' && (includeHidden || !personalList.hidden(room.id))) rooms.set(room.id, room);
        }
        const next = page.length === 100 ? chatId(page.at(-1)!.id) : undefined;
        if (next) {
          if (cursors.has(next)) throw new Error('INVALID_CHAT_PAGE');
          cursors.add(next);
        }
        after = next;
      } while (after);
      return includeHidden ? [...rooms.values()] : [...rooms.values()].filter(room => !personalList.hidden(room.id));
    },
    async me(options?: { allowStale?: boolean; signal?: AbortSignal }): Promise<string> {
      return identity(options);
    },
    async capabilities(): Promise<ChatCapabilities> {
      const toCapabilities = (human: boolean, caps?: ChatMe['capabilities']): ChatCapabilities => {
        const companionHome = human && caps?.companionHome === true;
        return {
          companionHome,
          ...(companionHome && caps?.companionDeleteDisposition === 1 ? { companionDeleteDisposition: true } : {}),
        };
      };
      if (openHistory && account.known && Date.now() - account.known.at < 60_000) {
        adopt(account.known.capabilities);
        return toCapabilities(true, account.known.capabilities);
      }
      const generation = account.readGeneration;
      const me = await readRawMe();
      const human = me?.actor?.kind === 'human';
      if (human) {
        const capabilities = me.capabilities?.groupAssistant === 1 && !(typeof me.groupAssistantActorId === 'string' && GROUP_ASSISTANT_ID.test(me.groupAssistantActorId))
          ? { ...me.capabilities, groupAssistant: undefined } : me.capabilities;
        adopt(capabilities);
        if (generation === account.readGeneration && typeof me.actor?.id === 'string') {
          try {
            account.known = { id: chatId(me.actor.id), at: Date.now(), capabilities };
            chatGroupAssistantChanged(account);
          } catch {}
        }
      }
      return toCapabilities(human, me?.capabilities);
    },
    async actors(options?: { includeRetiredCompanions?: boolean }): Promise<ChatActor[]> {
      const rows = await request<Array<ChatActor & { disabled?: unknown }>>('/actors');
      if (!Array.isArray(rows)) throw new Error('INVALID_CHAT_ACTORS');
      return rows.flatMap(row => {
        const retired = row.disabled === true && row.kind === 'bot' && row.homeDeviceId === null;
        if (row.disabled === true && !(retired && options?.includeRetiredCompanions)) return [];
        try { chatId(row.id); } catch { return []; }
        if (typeof row.externalId !== 'string' && row.externalId != null) return [];
        return [{ id: row.id, kind: String(row.kind), externalId: row.externalId ?? '', name: typeof row.name === 'string' ? row.name : '',
          avatar: typeof row.avatar === 'string' ? row.avatar : null, homeDeviceId: typeof row.homeDeviceId === 'string' && row.homeDeviceId ? row.homeDeviceId : null,
          ...(retired ? { retired: true as const } : {}) }];
      });
    },
    async cindyCompanionIds(actors: readonly ChatActor[], previous: readonly string[] = [], current = () => true): Promise<string[]> {
      const results: Array<string | null> = new Array(actors.length).fill(null);
      const toProbe: Array<{ index: number; actor: ChatActor }> = [];
      for (let index = 0; index < actors.length; index += 1) {
        const actor = actors[index]!;
        if (actor.kind !== 'bot') continue;
        if (actor.externalId === 'cindy-default') results[index] = actor.externalId;
        else toProbe.push({ index, actor });
      }
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, toProbe.length) }, async () => {
        while (next < toProbe.length && current()) {
          const item = toProbe[next++]!;
          try {
            const value = await companionProfile(item.actor.id);
            if (!current()) break;
            if (value === PROFILE_IN_BUCKET) {
              if (previous.includes(item.actor.externalId)) results[item.index] = item.actor.externalId;
              continue;
            }
            const profile = value as { templateId?: unknown; soul?: unknown } | undefined;
            if (profile?.templateId === 'cindy' || (typeof profile?.soul === 'string' && inferBotTemplatePresetId(profile.soul) === 'cindy')) {
              results[item.index] = item.actor.externalId;
            }
          } catch {
            if (previous.includes(item.actor.externalId)) results[item.index] = item.actor.externalId;
          }
        }
      }));
      return results.filter((id): id is string => id !== null);
    },
    async hasProfileSnapshot(actorId: string): Promise<boolean> {
      const stored = await companionProfile(actorId);
      if (stored === PROFILE_IN_BUCKET) return true;
      const value = stored as Record<string, unknown> | null | undefined;
      return !!value && typeof value === 'object' && !Array.isArray(value)
        && ['name', 'description', 'soul', 'systemPrompt', 'user'].every(field => typeof value[field] === 'string');
    },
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
    async deleteCompanion(actorId: string, disposition: 'purge' | 'keep_project' = 'purge'): Promise<void> {
      const id = chatId(actorId);
      if (!capabilitiesKnown) await identity({ allowStale: true }).catch(() => undefined);
      const key = `companion.deleted.v2:${id}`;
      await request('/preferences', 'POST', {
        operationId: key,
        key,
        expectedRevision: 0,
        value: { actorId: id, disposition },
      }).catch(async error => {
        if (!chatRejection(error, 409, 'REVISION_CONFLICT')) throw error;
        const rows = await request<Array<{ key: string; value?: { actorId?: unknown; disposition?: unknown } }>>(
          `/preferences?key=${encodeURIComponent(key)}`,
        );
        const current = Array.isArray(rows) ? rows.find(row => row.key === key)?.value : undefined;
        if (current?.actorId !== id || current?.disposition !== disposition) throw error;
      });
      const patchBase = { disabled: true, homeDeviceId: null };
      if (!supportsCompanionDeleteDisposition) {
        await request(`/actors/${id}`, 'PATCH', patchBase).catch(error => {
          if (!chatRejection(error, 404, 'ACTOR_NOT_FOUND')) throw error;
        });
        return;
      }
      try {
        await request(`/actors/${id}`, 'PATCH', { ...patchBase, deleteDisposition: disposition });
      } catch (error) {
        if (chatRejection(error, 400, 'INVALID_INPUT')) {
          await request(`/actors/${id}`, 'PATCH', patchBase).catch(fallbackError => {
            if (!chatRejection(fallbackError, 404, 'ACTOR_NOT_FOUND')) throw fallbackError;
          });
          return;
        }
        if (!chatRejection(error, 404, 'ACTOR_NOT_FOUND')) throw error;
      }
    },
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
    async companionClearBoundary(actorId: string): Promise<number | null> {
      const id = chatId(actorId);
      const key = 'companion.session-clear.v1';
      const rows = await request<Array<{ key?: unknown; value?: unknown }>>(
        `/preferences?key=${encodeURIComponent(key)}`,
        'GET',
        undefined,
        id,
      );
      if (!Array.isArray(rows)) return null;
      const row = rows.find(item => item?.key === key);
      const value = row?.value;
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      const clearedAtMs = (value as { clearedAtMs?: unknown }).clearedAtMs;
      return typeof clearedAtMs === 'number' && Number.isSafeInteger(clearedAtMs) && clearedAtMs > 0
        ? clearedAtMs
        : null;
    },
    history,
    async message(roomId: string, messageId: string): Promise<ChatMessage> {
      const room = chatId(roomId), id = chatId(messageId);
      const stored = await cache();
      return stored ? stored.message<ChatMessage>(room, id) : request<ChatMessage>(`/conversations/${room}/messages/${id}`);
    },
    async rowMainChat(roomId: string, snapshot: ChatSnapshot): Promise<ChatMessage[] | undefined> {
      const room = chatId(roomId);
      if (!snapshot.messages.length || botGroupListMessage(snapshot.messages)) { rowMainChats.delete(room); return undefined; }
      let entry = rowMainChats.get(room);
      if (!entry) {
        entry = readBotGroupListMessagePage(query => messagePage(room, query.toString())).catch(() => {
          if (rowMainChats.get(room) === entry) rowMainChats.delete(room);
          return [];
        });
        rowMainChats.set(room, entry);
        if (rowMainChats.size > 64) rowMainChats.delete(rowMainChats.keys().next().value!);
      }
      return entry;
    },
    prefetchRosterActivity(roomId: string) {
      const room = chatId(roomId);
      return Promise.allSettled([
        request<ChatExecution[]>(`/conversations/${room}/executions`),
        request<Array<Partial<ChatPlan> & { id?: string; status: string }>>(`/conversations/${room}/plans`),
      ]);
    },
    async rosterActivity(
      roomId: string,
      snapshot: ChatSnapshot,
      prefetched?: Promise<[PromiseSettledResult<ChatExecution[]>, PromiseSettledResult<Array<Partial<ChatPlan> & { id?: string; status: string }>>]>,
    ): Promise<TeammateActivity | undefined> {
      const room = chatId(roomId);
      const results = await (prefetched ?? Promise.allSettled([
        request<ChatExecution[]>(`/conversations/${room}/executions`),
        request<Array<Partial<ChatPlan> & { id?: string; status: string }>>(`/conversations/${room}/plans`),
      ]));
      if (results.some(result => result.status === 'rejected')) return undefined;
      const executions = results[0].status === 'fulfilled' ? results[0].value : [];
      const plans = results[1].status === 'fulfilled' ? results[1].value : [];
      if (!Array.isArray(executions) || !Array.isArray(plans)) return undefined;
      const last = botGroupListMessage(snapshot.messages);
      const lastMessageAt = last ? Date.parse(last.createdAt) : 0;
      const selfId = account.known?.id ?? '';
      const planById = new Map(plans.flatMap(plan => plan.id ? [[plan.id, plan]] : []));
      const memberById = new Map(snapshot.members.map(member => [member.id, { assistant: member.assistant === true, isOwned: member.ownerActorId === selfId }]));
      const answerable = executions.filter(row => !isBotGroupAssistantWaitPrivate({ requesterId: row.requester_id, status: row.status,
        assistant: snapshot.members.some(member => member.id === row.bot_id && member.assistant === true) }, selfId));
      return teammateChatActivity({
        executions: answerable,
        plans,
        archived: snapshot.room.archived,
        lastMessageAt,
        selfId,
        isRelevantInteraction: row => isRelevantBotGroupInteraction(row, {
          selfId,
          member: row.bot_id ? memberById.get(row.bot_id) : undefined,
          planCreatorId: row.plan_id ? planById.get(row.plan_id)?.creator_id : undefined,
        }),
      });
    },
    async snapshot(roomId: string, metadata = false, knownHead?: string): Promise<ChatSnapshot> {
      const stored = await cache();
      let value: ChatSnapshot;
      if (stored) { stored.invalidate(roomId, metadata); value = await stored.snapshot<ChatSnapshot>(chatId(roomId), knownHead); }
      else value = await request(`/conversations/${chatId(roomId)}/snapshot`);
      noteChatServerMediaAuthorized(roomId);
      return value;
    },
    async members(roomId: string, signal?: AbortSignal): Promise<ChatMember[]> {
      const members = await request<ChatMember[]>(`/conversations/${chatId(roomId)}/members`, 'GET', undefined, undefined, signal);
      if (!Array.isArray(members)) throw new Error('INVALID_CHAT_MEMBERS');
      return members;
    },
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
      const executionsRead = skipMetadata ? undefined : request<ChatExecution[]>(`/conversations/${room}/executions`);
      executionsRead?.catch(() => undefined);
      const threadRootRead = threadRootId
        ? (stored ? stored.message<ChatMessage>(room, chatId(threadRootId))
          : request<ChatMessage>(`/conversations/${room}/messages/${chatId(threadRootId)}`))
        : undefined;
      threadRootRead?.catch(() => undefined);
      let batch = await messagePage(room, `limit=100${threadQuery}`);
      const messages = [...batch];
      let before = batch.length === 100 ? chatCursor(batch.at(-1)!.seq) : null;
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
      if (threadRootRead) {
        try {
          messages.push(await threadRootRead);
        } catch (error) {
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
        const cachedSourceMessages = stored?.cachedMessages?.<ChatMessage>(room) ?? [];
        const sourceMessages = new Map<string, ChatMessage | undefined>([
          ...cachedSourceMessages.map(message => [message.id, message] as const),
          ...snapshot.messages.map(message => [message.id, message] as const),
          ...messages.map(message => [message.id, message] as const),
        ]);
        const live = (Array.isArray(executions) ? executions : [])
          .filter(execution => !execution.plan_id && ['queued', 'running', 'needs_input', 'stopping'].includes(execution.status));
        const liveUnknown = [...new Set(live.map(execution => execution.source_message_id).filter(id => id && !sourceMessages.has(id)))];
        if (liveUnknown.length) {
          try {
            for (const [id, result] of await lookup(room, liveUnknown.map(chatId))) {
              if ('error' in result) {
                if (denied(result.error)) {
                  sourceMessages.set(id, undefined);
                } else {
                  noteMetadataFailure(result.error);
                }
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
    async backfillThreads(roomId: string, snapshot: ChatSnapshot, seedMessages: readonly ChatMessage[], signal?: AbortSignal,
      mentions: readonly ChatMessage[] = [], previous?: ThreadBackfill, previousCoveredCursor?: string): Promise<ThreadBackfill> {
      const room = chatId(roomId);
      const isTopicMode = snapshot.room.chat_mode === 'topic';
      const keepBackfillMessage = (m: ChatMessage) =>
        !!m.threadRootId || (!m.deleted && ((m.replyCount ?? 0) > 0 || (isTopicMode && isStandaloneTopicRoot(m, snapshot.room))));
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
            if (keepBackfillMessage(m)) put(m);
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
        } else if (!m.deleted && ((m.replyCount ?? 0) > 0 || (isTopicMode && isStandaloneTopicRoot(m, snapshot.room)))) {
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
        .filter(id => !byId.has(id) && roots[id] !== null)
        .slice(0, THREAD_HYDRATE_MAX_THREADS);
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
        .filter(id => {
          if (roots[id] === null || byId.get(id)?.deleted === true || retryRoots.has(id)) return false;
          const root = byId.get(id);
          const expected = root
            ? Math.min(root.replyCount ?? 1, THREAD_BACKFILL_PAGE_SIZE)
            : 1;
          return (replyCounts.get(id) ?? 0) < expected;
        })
        .slice(0, THREAD_HYDRATE_MAX_THREADS);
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
      const finalReplyCounts = new Map<string, number>();
      for (const m of byId.values()) {
        if (m.threadRootId && !m.deleted && m.origin !== 'system') {
          finalReplyCounts.set(m.threadRootId, (finalReplyCounts.get(m.threadRootId) ?? 0) + 1);
        }
      }
      const mentionIds = new Set(mentions.map(message => message.id));
      const keepMention = (id: string) => mentionIds.has(id) || mentionRoots.has(id);
      const isRepliedThreadMessage = (m: ChatMessage) =>
        Boolean(m.threadRootId) || (m.replyCount ?? 0) > 0 || (finalReplyCounts.get(m.id) ?? 0) > 0;
      const messages = [...byId.values()]
        .filter(keepBackfillMessage)
        .sort((a, b) => {
          const priority = Number(keepMention(b.id)) - Number(keepMention(a.id));
          if (priority) return priority;
          const threadPriority = Number(isRepliedThreadMessage(b)) - Number(isRepliedThreadMessage(a));
          if (threadPriority) return threadPriority;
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
      await request(`/conversations/${room}/plans/${planId}`, 'POST',
        { operationId, expectedRevision: plan.revision, action, ...edit }, manager?.id === self ? undefined : manager?.id, signal);
    },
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
    async stop(roomId: string, operationId: string, scope?: 'all', current = () => true, threadRootId?: string) {
      if (scope === 'all') throw new Error('ROLE_REQUIRED');
      const room = chatId(roomId);
      const targetThread = threadRootId ? chatId(threadRootId) : undefined;
      const check = () => { if (!current()) throw new Error('OWNER_CHANGED'); };
      const call: ChatRequest = async <T,>(path: string, method?: 'GET' | 'POST' | 'PATCH' | 'DELETE', body?: unknown, actorId?: string) => {
        check();
        const result = await request<T>(path, method, body, actorId);
        check();
        return result;
      };
      check();
      const self = await identity(); check();
      const snapshot = await call<ChatSnapshot>(`/conversations/${room}/snapshot`);

      const plans = targetThread ? [] : await call<ChatPlan[]>(`/conversations/${room}/plans`);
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
      let scopedExecutions = executions;
      let unresolvedScopeError: unknown;
      let unresolvedForeignScopeError: unknown;
      if (targetThread) {
        const candidates = executions.filter(execution => ['queued', 'running', 'needs_input'].includes(execution.status) && !execution.plan_id);
        const sourceMessages = new Map<string, ChatMessage | undefined>();
        const stored = account.peekHistory?.(self) ?? await cache()?.catch(() => undefined);
        check();
        if (stored?.cachedMessages) {
          try {
            for (const message of stored.cachedMessages<ChatMessage>(room)) sourceMessages.set(message.id, message);
          } catch (error) {
            if (error instanceof Error && error.message === 'OWNER_CHANGED') throw error;
          }
        }
        for (const message of snapshot.messages) sourceMessages.set(message.id, message);
        const unknownSources = [...new Set(
          candidates
            .filter(execution => execution.target_thread_root_id === undefined && execution.threadRootId === undefined && execution.source_message_id && !sourceMessages.has(execution.source_message_id))
            .map(execution => execution.source_message_id),
        )];
        if (unknownSources.length) {
          const validatedSources = unknownSources.map(chatId);
          const failedSources = new Map<string, unknown>();
          for (let offset = 0; offset < validatedSources.length; offset += 4) {
            check();
            const lookedUp = await fetchMessages(room, validatedSources.slice(offset, offset + 4));
            check();
            for (const [id, result] of lookedUp) {
              if ('error' in result) {
                if (!denied(result.error)) failedSources.set(id, result.error);
                sourceMessages.set(id, undefined);
                continue;
              }
              sourceMessages.set(id, result.message);
            }
          }
          if (failedSources.size) {
            for (const execution of candidates) {
              if (execution.target_thread_root_id !== undefined || execution.threadRootId !== undefined) continue;
              const error = failedSources.get(execution.source_message_id);
              if (!error) continue;
              const controllable = mayStopWork(snapshot.members, self, execution.bot_id, execution.requester_id);
              const member = snapshot.members.find(candidate => candidate.id === execution.bot_id);
              const unknownOwner = !member || (member.assistant ? !execution.requester_id : !member.ownerActorId);
              if (controllable || unknownOwner) unresolvedScopeError ??= error;
              else unresolvedForeignScopeError ??= error;
            }
          }
        }
        scopedExecutions = candidates.filter(execution => {
          const source = sourceMessages.get(execution.source_message_id);
          return botGroupExecutionThreadScope(
            snapshot.room.chat_mode,
            execution,
            source ?? (execution.threadRootId !== undefined ? execution : undefined),
          ) === targetThread;
        });
      }
      for (const execution of scopedExecutions.filter(execution => ['queued', 'running', 'needs_input'].includes(execution.status) && !(execution.plan_id && stoppedPlans.has(execution.plan_id)))) {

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
      if (unresolvedScopeError) throw unresolvedScopeError;
      if (unknownRequester) throw new Error('STOP_OWNERSHIP_UNKNOWN');
      if (!stopped) {
        if (unresolvedForeignScopeError) throw unresolvedForeignScopeError;
        throw new Error(scopedExecutions.some(execution => ['queued', 'running', 'needs_input'].includes(execution.status))
          || plans.some(plan => ['proposed', 'running', 'waiting'].includes(plan.status)) ? 'ROLE_REQUIRED' : 'NOTHING_TO_STOP');
      }
    },
    async readingPage(roomId: string, page: ChatPage, cursor: string, direction: 'after' | 'before') {
      const room = chatId(roomId);
      const messages = await messagePage(room, `limit=${GROUP_READING_PAGE_SIZE}&${direction}=${chatCursor(cursor)}`);
      const next = messages.length === GROUP_READING_PAGE_SIZE
        ? chatCursor(messages.map(message => chatCursor(message.seq)).reduce((edge, seq) =>
            direction === 'after' ? (BigInt(seq) > BigInt(edge) ? seq : edge) : (BigInt(seq) < BigInt(edge) ? seq : edge)))
        : null;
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
      const query = options?.thumbnail ? '?variant=thumbnail' : '';
      const media = await request<{ name: string; type: string; size: string | number; url: string; variant?: string }>(`/conversations/${chatId(roomId)}/media/${chatId(mediaId)}${query}`, 'GET', undefined, undefined, signal);
      const size = Number(media.size);
      if (!Number.isSafeInteger(size) || size < 0) throw new Error('INVALID_MEDIA_SIZE');
      noteChatServerMediaAuthorized(roomId);
      return { id: mediaId, name: media.name, mimeType: media.type, size, category: media.type.startsWith('image/') ? 'image' : 'file',
        url: chatHttpsUrl(media.url), path: null, ...(options?.thumbnail && media.variant === 'thumbnail' ? { thumbnail: true as const } : {}) };
    },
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
      const singles = new Map<string, Array<{ key: string; put(value: ChatMessage | null): void }>>();
      const single = (key: string, id: string, put: (value: ChatMessage | null) => void) => {
        if (!due(key)) return;
        try { chatId(id); } catch { settle(key, false); return; }
        singles.set(id, [...(singles.get(id) ?? []), { key, put }]);
      };
      for (const sourceId of new Set(page.messages.flatMap(message => readBotGroupThreadShareCard(message)?.messageId ?? []))) {
        if (known.has(sourceId)) { threadSources[sourceId] = known.get(sourceId)!; continue; }
        single(`source:${sourceId}`, sourceId, value => { threadSources[sourceId] = value; });
      }
      const rootIds = new Set([...known.values()].flatMap(message => {
        const sharedRoot = readBotGroupThreadShareCard(message)?.threadRootId;
        return [...(message.threadRootId ? [message.threadRootId] : []), ...(sharedRoot ? [sharedRoot] : [])];
      }));
      for (const rootId of rootIds) {
        if (known.has(rootId)) continue;
        single(`root:${rootId}`, rootId, value => { threadRoots[rootId] = value; });
      }
      if (singles.size) {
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
        return mobileMarkdownPreviewText(botGroupOwnWords(raw));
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
        if (!root || (root.deleted && (options.chatMode !== 'topic' || row.replyCount <= 0))) continue;
        const rootCreatedAt = Date.parse(root.createdAt);
        const rootPlainText = root.deleted ? '' : (root.title?.trim() || plainTextFor(root));
        const rootFallback = !root.deleted && !rootPlainText ? describeBotGroupThreadRootFallback(root) : null;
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
          ...(root.deleted ? [] : row.codeRefUrls ?? []).map(url => ({ content: [{ type: 'text', text: url }] })),
          ...(!root.deleted && root.origin !== 'system' ? [root] : []),
        ]);
        threads.push({
          rootId: root.id,
          rootAuthorName: authorName(root),
          rootAuthorBotId: root.authorId,
          rootText: rootPlainText || rootFallback?.text || '',
          ...(root.deleted ? { rootDeleted: true as const } : {}),
          ...(root.locked ? { locked: true as const } : {}),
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
      const cachedRoom = (await cache())?.committedSnapshot<ChatSnapshot>(room)?.room;
      if (cachedRoom && !isBotGroupThreadShareAllowed(cachedRoom.chat_mode)) throw new Error('THREAD_SHARE_FORBIDDEN');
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
    async reactors(roomId: string, messageId: string, emoji: string, signal?: AbortSignal, options?: ChatReactorsOptions) {
      if (signal?.aborted) return [];
      const room = chatId(roomId);
      const message = chatId(messageId);
      const query = new URLSearchParams({ emoji, limit: String(CHAT_REACTORS_PAGE_LIMIT) });
      const rows = await request<Array<{ actor_id: string }>>(`/conversations/${room}/messages/${message}/reactions?${query}`, 'GET', undefined, undefined, signal);
      if (signal?.aborted || !Array.isArray(rows)) return [];
      const actorIds = new Set<string>();
      for (const row of rows) {
        if (typeof row?.actor_id === 'string' && row.actor_id) actorIds.add(row.actor_id);
      }
      if (!actorIds.size) return [];
      let cachedMembers = options?.members;
      const stored = historyCache ? await historyCache.catch(() => undefined)
        : account.known?.id ? account.peekHistory?.(account.known.id) : undefined;
      if (signal?.aborted) return [];
      if (stored) {
        try {
          if (stored.metadataStale(room)) cachedMembers = undefined;
          else if (cachedMembers || stored.hasFreshMessages(room)) {
            cachedMembers = stored.committedSnapshot<ChatSnapshot>(room)?.members ?? cachedMembers;
          }
        } catch {
          cachedMembers = undefined;
        }
      }
      const covered = cachedMembers ? new Set(cachedMembers.map(member => member.id)) : undefined;
      const reusableMembers = cachedMembers && [...actorIds].every(actorId => covered!.has(actorId)) ? cachedMembers : undefined;
      const [roster, self] = await Promise.all([
        reusableMembers ? Promise.resolve(reusableMembers) : readReactorMembers(room, signal),
        options?.selfId ? Promise.resolve(options.selfId) : identity({ allowStale: true, signal }),
      ]);
      if (signal?.aborted) return [];
      const byId = new Map(roster.map(member => [member.id, member]));
      return [...actorIds].map(actorId => {
        const member = byId.get(actorId);
        return {
          actorId,
          name: member ? memberName(member, roster, self) : null,
          isSelf: actorId === self,
          formerMember: !!member && member.state !== 'joined',
        };
      });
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
      const key = JSON.stringify([roomId, input.clientId, input.text, input.mentions, input.quote?.messageId, input.threadRootId, input.attachments, input.pluginCard]);
      const known = input.quote ? postedQuotes.get(key) : undefined;
      const content: ChatMessage['content'] = known?.content ?? [
        ...(input.text ? [{ type: 'text', text: input.text }] : []),
        ...(input.pluginCard ? [input.pluginCard] : []),
        ...(input.attachments ?? []).map(attachment => ({ type: 'media', mediaId: chatId(attachment.id), caption: attachment.name })),
      ];
      const mentions = new Set(known?.mentions ?? input.mentions.botIds.map(chatId));
      if (input.quote && !known) {
        const [original, members] = await Promise.all([
          request<ChatMessage>(`/conversations/${chatId(roomId)}/messages/${chatId(input.quote.messageId)}`, 'GET', undefined, undefined, durable?.signal),
          durable?.members ? Promise.resolve(durable.members)
            : request<ChatMember[]>(`/conversations/${chatId(roomId)}/members`, 'GET', undefined, undefined, durable?.signal),
        ]);
        if (original.id !== input.quote.messageId || original.deleted || !isBotGroupQuoteSource(original, input.threadRootId) || original.origin === 'system') throw new Error('QUOTE_UNAVAILABLE');
        const shareCard = readBotGroupThreadShareCard(original);
        let source = original;
        if (shareCard && input.threadRootId) throw new Error('QUOTE_UNAVAILABLE');
        if (shareCard) {
          source = await request<ChatMessage>(`/conversations/${chatId(roomId)}/messages/${chatId(shareCard.messageId)}`, 'GET', undefined, undefined, durable?.signal);
          if (source.deleted || source.origin === 'system') throw new Error('QUOTE_UNAVAILABLE');
        }
        const member = members.find(member => member.id === source.authorId);
        const quote = botGroupQuoteFromMessage({ id: original.id, sequence: Number(original.seq), authorKind: source.author.kind === 'human' ? 'user' : 'bot',
          authorName: member ? memberName(member, input.conversationKind === 'direct' ? [] : members) : source.author.name, content: contentText(source), task: taskCardOf(source) ?? undefined,
          attachments: source.content.filter(block => block.type === 'media').map(block => ({ name: attachmentName(block) })) });
        if (!Number.isSafeInteger(quote.sequence)) quote.sequence = null;
        content.unshift(buildBotGroupQuoteCard(quote));
        if (!mentions.size && !input.mentions.all && !input.mentions.allBots && member?.kind === 'bot' && member.state === 'joined') mentions.add(chatId(member.id));
      }
      if (input.quote) {
        postedQuotes.set(key, { content, mentions: [...mentions] });
        if (postedQuotes.size > 128) postedQuotes.delete(postedQuotes.keys().next().value!);
      }
      try {
        if (input.mentions.all && !mentions.size && !supportsMentionAudiences && self) mentions.add(self);
        const normalizedTitle = !input.threadRootId && input.conversationKind !== 'direct' ? normalizeBotGroupTopicTitle(input.title) : null;
        const body: ChatSendBody = { operationId: input.clientId,
          ...(normalizedTitle ? { title: normalizedTitle } : {}),
          ...(supportsPersonalMentionHistory && input.mentions.all && input.mentions.botIds.length ? { namedMentions: input.mentions.botIds.map(chatId) } : {}),
          ...(independentReplies && input.conversationKind !== 'direct' ? { independentReplies: true } : {}),
          ...(supportsMentionAudiences && input.conversationKind !== 'direct' && botGroupMentionAudience(input.mentions) ? { mentionAudience: botGroupMentionAudience(input.mentions) } : {}),
          ...(input.threadRootId && input.quote ? { replyToId: chatId(input.quote.messageId) } : {}),
          content, mentions: [...mentions], ...(input.threadRootId ? { threadRootId: chatId(input.threadRootId) } : {}) };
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
