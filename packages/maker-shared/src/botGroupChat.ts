import type { BotGroupPluginCard } from './botGroupPluginShare.js';
import type { BotGroupProcessRef } from './botGroupProcess.js';
export * from './botGroupProcess.js';
import type { BotGroupQuoteInput, BotGroupQuoteView } from './botGroupQuote';
import type { BotGroupLiveTaskView, BotGroupTaskCardView } from './botGroupTask';
import { isOwnBotGroupSpeaker, isOwnBotGroupWork } from './teammateStatus.js';
import { effectiveBotLanePermissionModeFromPolicy } from './executionPolicy.js';

export * from './botGroupQuote';
export * from './botGroupSelectionQuote.js';
export * from './botGroupTask';
export * from './botGroupMessageEdit';
export * from './botGroupAttachmentLinks.js';
export * from './botGroupPluginShare.js';
export { isOwnBotGroupSpeaker };

export const BOT_GROUP_PERSONAL_REPLIES_ENABLED: boolean = false;

export const BOT_GROUP_MIN_MEMBERS = 1;
export const BOT_GROUP_MAX_MEMBERS = 6;
export const BOT_GROUP_NAME_MAX_CHARS = 40;
export const BOT_GROUP_TOPIC_TITLE_MAX_CHARS = 80;
export const BOT_GROUP_JOIN_REQUEST_NOTE_MAX_CHARS = 200;
export const BOT_GROUP_JOIN_REQUEST_REASON_MAX_CHARS = 120;
export const BOT_GROUP_SLOWMODE_MAX_SECONDS = 86_400;
export const BOT_GROUP_SLOWMODE_PRESET_SECONDS = [0, 10, 30, 60, 300, 900, 3600] as const;
export const BOT_GROUP_CHAT_MODE_CHANGE_NAMESPACE = 'cindy.chat-mode-changed';
export const BOT_GROUP_MESSAGE_MAX_CHARS = 8_000;
export const BOT_GROUP_PAGE_SIZE = 100;
export const BOT_GROUP_PLAN_MAX_STEPS = 6;
export const BOT_GROUP_PLAN_TASK_MAX_CHARS = 80;
export const BOT_GROUP_STEP_FILES_MAX = 20;
export const BOT_GROUP_ATTACHMENTS_MAX = 20;

export const BOT_GROUP_NO_REPLY_SENTINEL = 'NO_REPLY';

export type BotGroupReplyMode = 'all' | 'mentioned';
export type BotGroupSpeakingMode = 'auto' | 'sequential';
export type BotGroupChatMode = 'standard' | 'topic';
export type BotGroupTopicPostPermission = 'all' | 'managers';
export type BotGroupJoinScope = 'any' | 'org_only';
export type BotGroupJoinVerification = 'open' | 'external_approval' | 'approval_required' | 'closed';
export type BotGroupInvitePermission = 'managers_only' | 'org_members' | 'all_members';
export interface BotGroupOrgPolicyLocks {
  joinScope?: 'org_only';
  minExternalVerification?: 'external_approval' | 'approval_required';
  disallowPublicAddress?: boolean;
}
export type ChatJoinRequestDecision = 'approve' | 'reject' | 'reject_and_ban';
export type ChatJoinRequestStatus = 'pending' | 'approved' | 'rejected' | 'withdrawn' | 'expired';
export interface ChatJoinRequestPendingSummary {
  id: string;
  status: 'pending';
  note?: string | null;
  createdAt: string;
  expiresAt: string | null;
}
export interface ChatJoinRequestItem {
  id: string;
  groupId: string;
  status: ChatJoinRequestStatus;
  actorId: string;
  displayName: string;
  avatarUrl?: string | null;
  orgName?: string | null;
  department?: string | null;
  external?: boolean;
  sourceKind: 'invite_link' | 'public_address';
  inviterName?: string | null;
  note?: string | null;
  createdAt: string;
  expiresAt?: string | null;
}
export interface ChatJoinRequestPage {
  requests: ChatJoinRequestItem[];
  hasMore: boolean;
  nextBefore: string | null;
}
export function resolveBotGroupMemberInvitePermission(input: {
  memberInvitePermission?: BotGroupInvitePermission | null;
  allowMemberInvites?: boolean;
}): BotGroupInvitePermission {
  if (input.memberInvitePermission === 'managers_only' || input.memberInvitePermission === 'org_members' || input.memberInvitePermission === 'all_members') {
    return input.memberInvitePermission;
  }
  return input.allowMemberInvites === true ? 'all_members' : 'managers_only';
}
export function resolveBotGroupBotInvitePermission(input: {
  botInvitePermission?: BotGroupInvitePermission | null;
  isOrgGroup?: boolean;
}): BotGroupInvitePermission {
  if (input.botInvitePermission === 'managers_only' || input.botInvitePermission === 'org_members' || input.botInvitePermission === 'all_members') {
    return input.botInvitePermission;
  }
  return input.isOrgGroup ? 'org_members' : 'all_members';
}
export function canMemberUseBotGroupInvitePermission(
  member: { role?: string; external?: boolean } | undefined,
  permission: BotGroupInvitePermission,
): boolean {
  if (!member) return false;
  if (member.role === 'owner' || member.role === 'admin') return true;
  if (permission === 'all_members') return true;
  if (permission === 'org_members') return member.external !== true;
  return false;
}
export function normalizeBotGroupJoinNote(value: unknown, maxChars = BOT_GROUP_JOIN_REQUEST_NOTE_MAX_CHARS): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const chars = Array.from(trimmed);
  return chars.length > maxChars ? chars.slice(0, maxChars).join('') : trimmed;
}
export type BotGroupSlowmodeScope = 'topic_post' | 'message';
export interface BotGroupChatModeChangeEvent {
  chatMode: BotGroupChatMode;
  actorName?: string | null;
}
export type BotGroupMemberRole = 'owner' | 'admin' | 'member' | 'guest';
export type BotGroupAuthorKind = 'user' | 'bot' | 'system';
export type BotGroupMessageKind = 'message' | 'round-end' | 'notice' | 'plan' | 'plan-end';
export type BotGroupNoticeCode =
  | 'member-joined'
  | 'member-failed'
  | 'member-timeout'
  | 'member-unavailable'
  | 'plan-failed'
  | 'plan-stopped'
  | 'workdir-unavailable';
export type BotGroupMemberStatus = 'active' | 'paused' | 'error' | 'archived' | 'deleting' | 'missing';

export const BOT_GROUP_CAPABILITY_NOTICE_CODES = [
  'GROUP_AUTHORIZATION_REQUIRED', 'GROUP_AUTHORIZATION_UNAVAILABLE', 'ATTACHMENTS_UNAVAILABLE',
  'ATTACHMENTS_DOWNLOAD_FAILED', 'ATTACHMENTS_LIMIT_REACHED', 'ATTACHMENTS_DOWNLOAD_FAILED_AND_LIMIT_REACHED',
  'GROUP_ASSISTANT_UNAVAILABLE', 'GROUP_ASSISTANT_DEVICE_REQUIRED', 'GROUP_ASSISTANT_DEVICE_OFFLINE',
  'READ_ONLY_ENGINE_UNSUPPORTED', 'CHAT_ONLY_ENGINE_UNSUPPORTED',
] as const;
export type BotGroupCapabilityNoticeCode = typeof BOT_GROUP_CAPABILITY_NOTICE_CODES[number];
export const BOT_GROUP_PICTURE_AVATAR_KIND = 'image';

export function botGroupPictureUrl(value: unknown): string | null {
  return typeof value === 'string' && value.startsWith('https://') ? value : null;
}

export function botGroupPictureAvatar(name: string, url: string | null | undefined) {
  const picture = botGroupPictureUrl(url);
  return picture ? { kind: BOT_GROUP_PICTURE_AVATAR_KIND, value: picture, fallbackText: Array.from(name.trim())[0] ?? '' } : undefined;
}

export function botGroupPictureFromAvatar(avatar: { kind: string; value: string } | undefined): string | null {
  return avatar?.kind === BOT_GROUP_PICTURE_AVATAR_KIND ? botGroupPictureUrl(avatar.value) : null;
}

export function isBotGroupCapabilityNoticeCode(value: unknown): value is BotGroupCapabilityNoticeCode {
  return BOT_GROUP_CAPABILITY_NOTICE_CODES.some(code => code === value);
}
export function readBotGroupCapabilityNotice(message: {
  deleted?: unknown; author?: { kind?: unknown };
  content: readonly { type?: unknown; namespace?: unknown; schemaRevision?: unknown; data?: unknown }[];
}): BotGroupCapabilityNoticeCode | undefined {
  if (message.deleted === true || message.author?.kind !== 'bot' || message.content.length !== 1) return undefined;
  const card = message.content[0];
  if (card?.type !== 'card' || card.namespace !== 'cindy.capability-notice' || card.schemaRevision !== 1) return undefined;
  const code = card.data && typeof card.data === 'object' ? (card.data as { code?: unknown }).code : undefined;
  return isBotGroupCapabilityNoticeCode(code) ? code : undefined;
}
export function buildBotGroupCapabilityNotice(code: BotGroupCapabilityNoticeCode, fallback: string) {
  return { type: 'card' as const, namespace: 'cindy.capability-notice', schemaRevision: 1, fallback, data: { code } };
}

export function readBotGroupAssistantNotice(message: {
  deleted?: unknown; author?: { kind?: unknown }; origin?: unknown;
  content: readonly { type?: unknown; namespace?: unknown; schemaRevision?: unknown; data?: unknown }[];
}): { type: 'executor_unavailable'; requesterId: string | null; reason?: 'unbound' | 'offline' } | null {
  if (message.deleted === true || message.author?.kind !== 'bot' || (message.origin !== undefined && message.origin !== 'bot')) return null;
  const card = message.content.find(block => block.type === 'card' && block.namespace === 'cindy.group-assistant' && block.schemaRevision === 1);
  const data = card?.data && typeof card.data === 'object' ? card.data as { type?: unknown; reason?: unknown; requesterId?: unknown } : null;
  if (data?.type !== 'executor_unavailable') return null;
  return { type: 'executor_unavailable', ...(data.reason === 'unbound' || data.reason === 'offline' ? { reason: data.reason } : {}), requesterId: typeof data.requesterId === 'string' && data.requesterId ? data.requesterId : null };
}

export function isBotGroupAssistantNoticeHidden(notice: { requesterId: string | null; reason?: 'unbound' | 'offline' }, selfId: string): boolean {
  return notice.requesterId !== selfId || notice.reason === 'unbound';
}

interface BotGroupAssistantWaitInput { assistant: boolean; requesterId?: string | null; status: string }

export function isBotGroupAssistantWaitPrivate(execution: BotGroupAssistantWaitInput, selfId: string): boolean {
  return execution.assistant && execution.status === 'needs_input' && execution.requesterId !== selfId;
}

export function isBotGroupAssistantDeviceWait(execution: BotGroupAssistantWaitInput, selfId: string, assistantDeviceId: string | null | undefined): boolean {
  return execution.assistant && execution.status === 'needs_input' && execution.requesterId === selfId && !assistantDeviceId;
}

export interface BotGroupAssistantDeviceWait {
  executionId: string;
  sourceMessageId: string;
  requestText: string;
}

export function groupAssistantNoticeCode(reason: 'unbound' | 'offline' | undefined): BotGroupCapabilityNoticeCode {
  if (reason === 'unbound') return 'GROUP_ASSISTANT_DEVICE_REQUIRED';
  return reason === 'offline' ? 'GROUP_ASSISTANT_DEVICE_OFFLINE' : 'GROUP_ASSISTANT_UNAVAILABLE';
}

export function groupAssistantNoticeReason(
  notice: { reason?: 'unbound' | 'offline' },
  assistantDeviceId: string | null | undefined,
): 'unbound' | 'offline' | undefined {
  if (notice.reason) return notice.reason;
  return assistantDeviceId === null ? 'unbound' : undefined;
}

export const BOT_GROUP_RUNTIME_FAILURE_CODES = [
  'IMAGE_INPUT_UNSUPPORTED', 'MODEL_UNAVAILABLE', 'AUTH_REQUIRED', 'RATE_LIMITED', 'UPSTREAM_OVERLOADED',
  'QUOTA_EXCEEDED', 'NETWORK_ERROR', 'RUNTIME_TIMEOUT', 'RUNTIME_ERROR',
  'REMOTE_DEVICE_LIMIT', 'REMOTE_TOTAL_LIMIT',
] as const;
export type BotGroupRuntimeFailureCode = typeof BOT_GROUP_RUNTIME_FAILURE_CODES[number];
export function isBotGroupRuntimeFailureCode(value: unknown): value is BotGroupRuntimeFailureCode {
  return typeof value === 'string' && BOT_GROUP_RUNTIME_FAILURE_CODES.some(code => code === value);
}

export type BotGroupRuntimeFailureReason = 'unclaimed_timeout';
export function readBotGroupRuntimeFailureReason(code: unknown, value: unknown): BotGroupRuntimeFailureReason | undefined {
  return code === 'RUNTIME_TIMEOUT' && value === 'unclaimed_timeout' ? value : undefined;
}

export type BotGroupFailureDiagnosticStage = 'dispatch' | 'runtime' | 'runtime-closed' | 'delivery' | 'unknown';

export interface BotGroupLocalFailureDiagnostic {
  stage: BotGroupFailureDiagnosticStage;
  errorCode?: string;
  httpStatus?: number;
  summary: string;
  sessionId?: string;
  recordedAt: number;
}

export interface BotGroupExecutionFailureView {
  executionId: string;
  epoch: number;
  sourceMessageId: string;
  botId: string;
  botName: string;
  code: BotGroupRuntimeFailureCode;
  reason?: BotGroupRuntimeFailureReason;
  localDiagnostic?: BotGroupLocalFailureDiagnostic;
  planId: string | null;
  updatedAt?: number;
  requesterId?: string;
  maskOwnerId?: string;
  planCreatorId?: string;
}

export function readBotGroupExecutionFailure(value: unknown, roomId: string): BotGroupExecutionFailureView | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if ((row.status !== undefined && row.status !== 'failed')
    || (row.conversation_id !== undefined && row.conversation_id !== roomId)
    || typeof row.id !== 'string' || !row.id || typeof row.source_message_id !== 'string' || !row.source_message_id
    || typeof row.bot_id !== 'string' || !row.bot_id
    || typeof row.epoch !== 'number' || !Number.isSafeInteger(row.epoch) || row.epoch < 0) return null;
  const updatedAt = typeof row.updated_at === 'string' ? Date.parse(row.updated_at) : NaN;
  const reason = readBotGroupRuntimeFailureReason(row.failure_code, row.failure_reason);
  return { executionId: row.id, epoch: row.epoch, sourceMessageId: row.source_message_id,
    botId: row.bot_id, botName: '', code: isBotGroupRuntimeFailureCode(row.failure_code) ? row.failure_code : 'RUNTIME_ERROR',
    ...(reason ? { reason } : {}),
    planId: typeof row.plan_id === 'string' ? row.plan_id : null,
    ...(Number.isFinite(updatedAt) ? { updatedAt } : {}),
    ...(typeof row.requester_id === 'string' && row.requester_id ? { requesterId: row.requester_id } : {}),
    ...(typeof row.mask_owner_id === 'string' && row.mask_owner_id ? { maskOwnerId: row.mask_owner_id } : {}) };
}

export const BOT_GROUP_RUNTIME_FAILURE_PREFIX = 'cindy-runtime-error:';
export function botGroupRuntimeFailureDetail(code: BotGroupRuntimeFailureCode): string {
  return `${BOT_GROUP_RUNTIME_FAILURE_PREFIX}${code}`;
}
export function readBotGroupRuntimeFailureDetail(value: unknown): BotGroupRuntimeFailureCode | undefined {
  if (typeof value !== 'string' || !value.startsWith(BOT_GROUP_RUNTIME_FAILURE_PREFIX)) return undefined;
  const code = value.slice(BOT_GROUP_RUNTIME_FAILURE_PREFIX.length);
  return isBotGroupRuntimeFailureCode(code) ? code : undefined;
}

export function readImportedBotGroupRuntimeFailureCode(message: {
  origin?: unknown; deleted?: unknown;
  content: readonly { type?: unknown; namespace?: unknown; schemaRevision?: unknown; data?: unknown; text?: unknown; fallback?: unknown }[];
}): BotGroupRuntimeFailureCode | undefined {
  if (message.origin !== 'import' || message.deleted === true) return undefined;
  const card = message.content.find(block => block.type === 'card' && block.namespace === 'cindy.local-history' && block.schemaRevision === 1);
  if (!card?.data || typeof card.data !== 'object' || Array.isArray(card.data)) return undefined;
  const data = card.data as Record<string, unknown>;
  if (data.kind !== 'notice' || data.authorKind !== 'system') return undefined;
  if (isBotGroupRuntimeFailureCode(data.runtimeFailureCode)) return data.runtimeFailureCode;
  for (const block of message.content) {
    const code = readBotGroupRuntimeFailureDetail(block.type === 'text' ? block.text : block === card ? block.fallback : undefined);
    if (code) return code;
  }
  return undefined;
}

export interface BotGroupMention {
  all: boolean;
  allBots?: boolean;
  botIds: string[];
}

export interface BotGroupMemberView {
  actorId?: string;
  role?: 'owner' | 'admin' | 'member' | 'guest';
  displayName?: string;
  nickname?: string | null;
  orgName?: string | null;
  department?: string | null;
  departmentPath?: string | null;
  external?: boolean;
  showOrgName?: boolean;
  ownerActorId?: string;
  ownerName?: string;
  isOwned?: boolean;
  homeDeviceId?: string | null;
  avatarUrl?: string | null;
  groupAvatar?: string | null;
  defaultAvatarUrl?: string | null;
  guestAccess?: 'none' | 'chat' | 'tools';
  accessRevision?: number;
  actorKind?: 'human' | 'bot' | 'integration';
  assistant?: boolean;
  isSelf?: boolean;
  botId: string;
  name: string;
  avatar: string;
  avatarColor: string;
  status: BotGroupMemberStatus;
}

export function botGroupModelRecoveryTarget(member?: Pick<BotGroupMemberView, 'assistant' | 'actorKind'>): 'assistant' | 'buddy' | 'unknown' {
  if (member?.assistant) return 'assistant';
  return member?.actorKind === 'bot' ? 'buddy' : 'unknown';
}

export function botGroupStopRunEpoch(execution: { epoch?: number; status: string }): number | undefined {
  const epoch = execution.epoch;
  if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0) return undefined;
  return execution.status === 'queued' ? epoch + 1 : epoch;
}

export function canStopBotGroupWork(member: Pick<BotGroupMemberView, 'assistant' | 'isOwned'> | undefined, isSelfRequested: boolean): boolean {
  return isOwnBotGroupWork(member, isSelfRequested);
}

export function canStopBotGroupSpeaker(group: { serverBacked?: boolean; supportsOwnedStop?: boolean; members: BotGroupMemberView[] }, speaker: Pick<BotGroupSpeaker, 'botId' | 'executionId' | 'isSelfRequested' | 'activity'>): boolean {
  if (!group.serverBacked && !speaker.executionId) return true;
  if (group.serverBacked && group.supportsOwnedStop !== true) return false;
  if (speaker.activity === 'planning' && !speaker.executionId) return speaker.isSelfRequested === true;
  return canStopBotGroupWork(group.members.find(member => member.botId === speaker.botId), speaker.isSelfRequested === true);
}

export function canStopBotGroupPlan(plan: { creator_id: string; steps?: Array<{ botId: string; status: string }> }, selfId: string,
  canStop: (botId: string, requesterId: string) => boolean): boolean {
  return plan.creator_id === selfId && Array.isArray(plan.steps) && plan.steps.length > 0
    && plan.steps.every(step => ['done', 'skipped'].includes(step.status) || canStop(step.botId, plan.creator_id));
}

export type BotGroupLiveTaskItem = BotGroupLiveTaskView & { openable?: boolean; here?: boolean };

export interface BotGroupMessageView {
  pluginCard?: BotGroupPluginCard;
  process?: BotGroupProcessRef;
  maskAttribution?: { self: ChatMaskIdentity; companion: ChatMaskIdentity; sourceMessageId: string };
  deleted?: boolean;
  revision?: number;
  edited?: boolean;
  canDelete?: boolean;
  locked?: boolean;
  lockedAt?: number | null;
  lockedBy?: string | null;
  canLock?: boolean;
  canRenameTopic?: boolean;
  entryMode?: BotGroupChatMode;
  chatModeChange?: BotGroupChatModeChangeEvent;
  isSelf?: boolean;
  threadRootId?: string | null;
  title?: string | null;
  replyCount?: number;
  quote?: BotGroupQuoteView;
  task?: BotGroupTaskCardView;
  liveTask?: BotGroupLiveTaskItem;
  liveTasks?: BotGroupLiveTaskItem[];
  reactions?: Array<{ emoji: string; count: number; me: boolean }>;
  id: string;
  sequence: number;
  serverSequence?: string;
  kind: BotGroupMessageKind;
  authorKind: BotGroupAuthorKind;
  authorBotId: string | null;
  authorName: string;
  content: string;
  mentions: BotGroupMention;
  noticeCode: BotGroupNoticeCode | null;
  runtimeFailureCode?: BotGroupRuntimeFailureCode;
  failureSourceMessageId?: string;
  runtimeFailureReason?: BotGroupRuntimeFailureReason;
  runtimeFailureDiagnostic?: BotGroupLocalFailureDiagnostic;
  capabilityNoticeCode?: BotGroupCapabilityNoticeCode;
  canChooseAssistantDevice?: true;
  planId: string | null;
  files: string[];
  attachments: BotGroupAttachment[];
  createdAt: number;
  threadPreview?: BotGroupThreadPreview;
  threadUnread?: BotGroupThreadUnread;
  threadShare?: BotGroupThreadShareView;
  readByOthers?: boolean;
}

export interface BotGroupThreadUnread {
  count: number;
  mentioned: boolean;
  latest?: number;
}

export interface BotGroupThreadResponder {
  id: string;
  authorBotId: string | null;
  authorName: string;
}

export interface BotGroupThreadMentionSummary {
  messageId: string;
  authorName: string;
  text: string;
  createdAt: number;
}

export interface BotGroupThreadCodeRef {
  kind: 'issue' | 'pr';
  provider?: 'github' | 'gitlab';
  host?: string;
  owner: string;
  repo: string;
  number: number;
  url: string;
}

export type BotGroupThreadRootKind = 'task' | 'image' | 'video' | 'audio' | 'file' | 'share' | 'card';

export interface BotGroupThreadSummary {
  rootId: string;
  rootDeleted?: true;
  locked?: boolean;
  rootAuthorName: string;
  rootAuthorBotId: string | null;
  rootText: string;
  rootKind?: BotGroupThreadRootKind;
  rootCreatedAt?: number;
  replyCount: number;
  unread: BotGroupThreadUnread;
  following?: boolean;
  participated?: boolean;
  mentionedMe?: boolean;
  lastMention?: BotGroupThreadMentionSummary | null;
  responders?: BotGroupThreadResponder[];
  refs?: BotGroupThreadCodeRef[];
  lastReplySeq?: string;
  lastReply: { authorName: string; text: string; createdAt: number } | null;
}

const DECIMAL_SEQ = /^\d+$/;

export function botGroupThreadReadSignature(
  reads?: ReadonlyArray<{ thread_key: string; read_seq: string; following?: boolean }>,
  mentionReadIds?: readonly string[],
): string | undefined {
  if (!reads) return undefined;
  const readPart = reads
    .filter(read => read.thread_key !== 'main')
    .map(read => `${read.thread_key}:${read.read_seq}:${read.following ? 1 : 0}`)
    .sort()
    .join('|');
  const mentionPart = mentionReadIds?.length ? [...mentionReadIds].sort().join(',') : '';
  return mentionPart ? `${readPart}#${mentionPart}` : readPart;
}

export function botGroupThreadMutationSignature(
  historicalMutationCursor?: string,
  deletedRootIds?: readonly string[],
  historicalTailCursor?: string,
): string | undefined {
  const cursor = historicalMutationCursor ?? '';
  const tail = historicalTailCursor ?? '';
  const head = tail ? `${cursor}:${tail}` : cursor;
  const deleted = deletedRootIds?.length ? [...new Set(deletedRootIds)].sort().join(',') : '';
  if (!head && !deleted) return undefined;
  return deleted ? `${head}#${deleted}` : head;
}

export function botGroupThreadTailMutationCursor(signature: string | undefined): string {
  if (!signature) return '';
  const hashIdx = signature.indexOf('#');
  const head = hashIdx >= 0 ? signature.slice(0, hashIdx) : signature;
  const colonIdx = head.indexOf(':');
  return colonIdx >= 0 ? head.slice(colonIdx + 1) : '';
}

export function botGroupDeletedThreadRootIds(signature: string | undefined): Set<string> {
  const ids = new Set<string>();
  if (!signature) return ids;
  const hashIdx = signature.indexOf('#');
  if (hashIdx < 0) return ids;
  for (const id of signature.slice(hashIdx + 1).split(',')) {
    if (id) ids.add(id.toLowerCase());
  }
  return ids;
}

export function mergeBotGroupServerThreadHeadPage(
  previous: {
    items: readonly BotGroupThreadSummary[];
    olderItems: readonly BotGroupThreadSummary[];
    hasMore: boolean;
    nextBefore: string | null;
    loadingMore?: boolean;
  },
  fresh: {
    threads: readonly BotGroupThreadSummary[];
    hasMore: boolean;
    nextBefore: string | null;
  },
  options?: {
    newlyFollowedRootIds?: ReadonlySet<string>;
    resetPagination?: boolean;
    threadReadChange?: { before: string | undefined; after: string | undefined };
    deletedRootIds?: ReadonlySet<string>;
  },
): {
  items: BotGroupThreadSummary[];
  olderItems: BotGroupThreadSummary[];
  hasMore: boolean;
  nextBefore: string | null;
  paginationReset: boolean;
} {
  const deletedLower = options?.deletedRootIds?.size
    ? new Set([...options.deletedRootIds].map(id => id.toLowerCase()))
    : null;
  const freshThreads = deletedLower
    ? fresh.threads.filter(item => item.rootDeleted || !deletedLower.has(item.rootId.toLowerCase()))
    : fresh.threads;
  if (options?.resetPagination || !fresh.hasMore || (previous.olderItems.length === 0 && !previous.loadingMore)) {
    return {
      items: [...freshThreads],
      olderItems: [],
      hasMore: fresh.hasMore,
      nextBefore: fresh.nextBefore,
      paginationReset: options?.resetPagination === true || !fresh.hasMore,
    };
  }
  const freshIds = new Set(freshThreads.map(item => item.rootId));
  if (options?.newlyFollowedRootIds?.size) {
    const freshIdsLower = new Set(freshThreads.map(item => item.rootId.toLowerCase()));
    const prevIdsLower = new Set(previous.items.map(item => item.rootId.toLowerCase()));
    for (const id of options.newlyFollowedRootIds) {
      const normalized = id.toLowerCase();
      if (!freshIdsLower.has(normalized) && !prevIdsLower.has(normalized)) {
        return {
          items: [...freshThreads],
          olderItems: [],
          hasMore: fresh.hasMore,
          nextBefore: fresh.nextBefore,
          paginationReset: true,
        };
      }
    }
  }
  const olderIds = new Set(previous.olderItems.map(item => item.rootId));
  const freshBoundary = fresh.nextBefore && DECIMAL_SEQ.test(fresh.nextBefore) ? BigInt(fresh.nextBefore) : null;
  let prevMaxSeq: bigint | null = null;
  for (const item of previous.items) {
    if (deletedLower?.has(item.rootId.toLowerCase())) continue;
    if (item.lastReplySeq && DECIMAL_SEQ.test(item.lastReplySeq)) {
      const seq = BigInt(item.lastReplySeq);
      if (prevMaxSeq === null || seq > prevMaxSeq) prevMaxSeq = seq;
    }
  }
  const hasGap = freshBoundary !== null && prevMaxSeq !== null
    ? freshBoundary > prevMaxSeq
    : previous.items.length > 0 && !previous.items.some(item => freshIds.has(item.rootId));
  if (hasGap) {
    return {
      items: [...freshThreads],
      olderItems: [],
      hasMore: fresh.hasMore,
      nextBefore: fresh.nextBefore,
      paginationReset: true,
    };
  }
  const preservedTail: BotGroupThreadSummary[] = [];
  const seenTail = new Set<string>();
  for (const item of previous.items) {
    if (freshIds.has(item.rootId) || seenTail.has(item.rootId) || deletedLower?.has(item.rootId.toLowerCase())) continue;
    const isBelowFreshHead = freshBoundary !== null && item.lastReplySeq && DECIMAL_SEQ.test(item.lastReplySeq)
      ? BigInt(item.lastReplySeq) < freshBoundary
      : olderIds.has(item.rootId);
    if (!isBelowFreshHead) {
      return {
        items: [...freshThreads],
        olderItems: [],
        hasMore: fresh.hasMore,
        nextBefore: fresh.nextBefore,
        paginationReset: true,
      };
    }
    seenTail.add(item.rootId);
    preservedTail.push(item);
  }
  const readChange = options?.threadReadChange;
  if (readChange && retainedThreadReadsNeedRefresh(readChange.before, readChange.after, preservedTail, previous.loadingMore)) {
    return {
      items: [...freshThreads],
      olderItems: [],
      hasMore: fresh.hasMore,
      nextBefore: fresh.nextBefore,
      paginationReset: true,
    };
  }
  const preserveCursor = preservedTail.length > 0 || previous.loadingMore === true;
  return {
    items: [...freshThreads, ...preservedTail],
    olderItems: preservedTail,
    hasMore: preserveCursor ? previous.hasMore : fresh.hasMore,
    nextBefore: preserveCursor ? previous.nextBefore : fresh.nextBefore,
    paginationReset: false,
  };
}

function threadCodeRefKey(ref: BotGroupThreadCodeRef): string {
  return `${ref.kind}:${ref.provider ?? 'github'}:${ref.host ?? ''}:${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}#${ref.number}`;
}

function mergeThreadCodeRefs(
  liveRefs: readonly BotGroupThreadCodeRef[] | undefined,
  serverRefs: readonly BotGroupThreadCodeRef[] | undefined,
): BotGroupThreadCodeRef[] | undefined {
  if (!liveRefs?.length) return serverRefs ? [...serverRefs] : undefined;
  if (!serverRefs?.length) return [...liveRefs];
  const seen = new Set<string>();
  const merged: BotGroupThreadCodeRef[] = [];
  for (const ref of [...liveRefs, ...serverRefs]) {
    const key = threadCodeRefKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(ref);
  }
  return merged;
}

export function botGroupLiveThreadsSignature(threads: readonly BotGroupThreadSummary[]): string {
  return threads.map(item => [
    item.rootId,
    item.rootText,
    item.rootKind ?? '',
    item.replyCount,
    item.unread.count,
    item.unread.mentioned ? 1 : 0,
    item.following ? 1 : 0,
    item.participated ? 1 : 0,
    item.mentionedMe ? 1 : 0,
    item.lastMention?.messageId ?? '',
    item.lastReply?.createdAt ?? 0,
    item.lastReply?.text ?? '',
    item.refs?.length ? item.refs.map(ref => `${threadCodeRefKey(ref)}:${ref.url}`).join(',') : '',
  ].join('\u001f')).join('\u001e');
}

interface ParsedThreadReadState {
  readSeq: bigint;
  following: boolean;
}

function parseThreadReadSignature(signature: string | undefined): Map<string, ParsedThreadReadState> | null {
  if (!signature) return null;
  const hashIdx = signature.indexOf('#');
  const readPart = hashIdx >= 0 ? signature.slice(0, hashIdx) : signature;
  const byRoot = new Map<string, ParsedThreadReadState>();
  if (readPart) {
    for (const entry of readPart.split('|')) {
      const firstColon = entry.indexOf(':');
      const lastColon = entry.lastIndexOf(':');
      if (firstColon <= 0 || lastColon <= firstColon + 1) continue;
      const rootKey = entry.slice(0, firstColon).toLowerCase();
      const seqStr = entry.slice(firstColon + 1, lastColon);
      const followStr = entry.slice(lastColon + 1);
      if (!DECIMAL_SEQ.test(seqStr) || (followStr !== '0' && followStr !== '1')) continue;
      const seq = BigInt(seqStr);
      const following = followStr === '1';
      const prev = byRoot.get(rootKey);
      if (!prev) byRoot.set(rootKey, { readSeq: seq, following });
      else byRoot.set(rootKey, { readSeq: seq > prev.readSeq ? seq : prev.readSeq, following: prev.following || following });
    }
  }
  return byRoot.size > 0 ? byRoot : null;
}

function botGroupMentionReadSignature(signature: string | undefined): string {
  if (!signature) return '';
  const hashIdx = signature.indexOf('#');
  return hashIdx >= 0 ? signature.slice(hashIdx + 1) : '';
}

export function botGroupThreadMentionReads(signature: string | undefined, threads: readonly BotGroupThreadSummary[]) {
  const ids = botGroupMentionReadSignature(signature);
  if (!ids) return undefined;
  const read = new Set(ids.split(','));
  const unread = new Map<string, BotGroupThreadMentionSummary>();
  for (const thread of threads) {
    const mention = thread.lastMention;
    if (thread.unread.mentioned && thread.unread.count > 0 && mention && !read.has(mention.messageId)) {
      unread.set(thread.rootId, mention);
    }
  }
  return { read, unread };
}

export function botGroupFollowedRootIds(signature: string | undefined): Set<string> {
  const parsed = parseThreadReadSignature(signature);
  const followed = new Set<string>();
  if (!parsed) return followed;
  for (const [rootKey, state] of parsed) {
    if (state.following) followed.add(rootKey);
  }
  return followed;
}

function reconcileUnreadWithReads(
  item: BotGroupThreadSummary,
  read: ParsedThreadReadState | undefined,
): BotGroupThreadUnread {
  if (item.unread.count === 0 && !item.unread.mentioned) return item.unread;
  if (read && threadReadCoversUnread(item, read.readSeq)) {
    return { count: 0, mentioned: false };
  }
  return item.unread;
}

function threadReadCoversUnread(item: BotGroupThreadSummary, readSeq: bigint): boolean {
  if (item.unread.latest !== undefined && Number.isSafeInteger(item.unread.latest) && item.unread.latest > 0) {
    return readSeq >= BigInt(item.unread.latest);
  }
  return Boolean(item.lastReplySeq && DECIMAL_SEQ.test(item.lastReplySeq) && readSeq >= BigInt(item.lastReplySeq));
}

function retainedThreadReadsNeedRefresh(
  before: string | undefined,
  after: string | undefined,
  rows: readonly BotGroupThreadSummary[],
  loadingMore: boolean | undefined,
): boolean {
  if (before === after) return false;
  if (botGroupMentionReadSignature(before) !== botGroupMentionReadSignature(after)
    && (loadingMore || rows.some(item => item.unread.mentioned))) return true;
  const next = parseThreadReadSignature(after);
  if (!next) return false;
  const previous = parseThreadReadSignature(before);
  const advanced = (rootId: string, readSeq: bigint) => readSeq > (previous?.get(rootId)?.readSeq ?? 0n);

  if (loadingMore) {
    for (const [rootId, read] of next) {
      if (advanced(rootId, read.readSeq)) return true;
    }
  }
  return rows.some(item => {
    if (item.unread.count === 0 && !item.unread.mentioned) return false;
    const rootId = item.rootId.toLowerCase();
    const read = next.get(rootId);
    return Boolean(read && advanced(rootId, read.readSeq) && !threadReadCoversUnread(item, read.readSeq));
  });
}

export function mergeBotGroupLiveThreadOverlay(
  serverItems: readonly BotGroupThreadSummary[],
  liveThreads: readonly BotGroupThreadSummary[],
  filter: 'mine' | 'all',
  includeLiveOnly: boolean,
  threadReadSignature?: string,
  followOverrides?: ReadonlyMap<string, boolean>,
  threadMutationSignature?: string,
): BotGroupThreadSummary[] {
  const parsedReads = parseThreadReadSignature(threadReadSignature);
  const deletedRootIds = botGroupDeletedThreadRootIds(threadMutationSignature);
  const liveById = new Map(liveThreads.map(item => [item.rootId, item]));
  const seen = new Set<string>();
  const merged: BotGroupThreadSummary[] = [];
  for (const item of serverItems) {
    const live = liveById.get(item.rootId);
    const tombstone = live?.rootDeleted ? live : item.rootDeleted ? item : undefined;
    if (tombstone) {
      seen.add(item.rootId);
      merged.push(tombstone);
      continue;
    }
    if (deletedRootIds.has(item.rootId.toLowerCase())) continue;
    seen.add(item.rootId);
    const read = parsedReads?.get(item.rootId.toLowerCase());
    const reconciledUnread = reconcileUnreadWithReads(item, read);
    const localFollow = followOverrides?.get(item.rootId);
    const reconciledFollowing = localFollow !== undefined
      ? localFollow
      : item.following !== undefined && read !== undefined
        ? read.following
        : item.following;
    if (!live) {
      if (reconciledUnread === item.unread && reconciledFollowing === item.following) {
        merged.push(item);
        continue;
      }
      merged.push({
        ...item,
        unread: reconciledUnread,
        ...(reconciledFollowing !== undefined ? { following: reconciledFollowing } : {}),
      });
      continue;
    }
    const liveNewer = (live.lastReply?.createdAt ?? 0) > (item.lastReply?.createdAt ?? 0);
    const unreadCount = Math.max(reconciledUnread.count, live.unread.count);
    const unreadMentioned = reconciledUnread.mentioned || live.unread.mentioned;
    const unreadLatest = Math.max(reconciledUnread.latest ?? 0, live.unread.latest ?? 0) || undefined;
    const mergedRefs = liveNewer && live.refs?.length ? mergeThreadCodeRefs(live.refs, item.refs) : undefined;
    const mergedLastMention = live.lastMention && (!item.lastMention || live.lastMention.createdAt >= item.lastMention.createdAt)
      ? live.lastMention
      : item.lastMention;
    const effectiveFollowing = localFollow !== undefined
      ? localFollow
      : live.following !== undefined
        ? live.following
        : reconciledFollowing;
    merged.push({
      ...item,
      ...(live.rootText ? { rootText: live.rootText } : {}),
      ...(live.rootKind ? { rootKind: live.rootKind } : {}),
      ...(live.locked !== undefined ? { locked: live.locked } : {}),
      unread: { count: unreadCount, mentioned: unreadMentioned, ...(unreadLatest ? { latest: unreadLatest } : {}) },
      ...(effectiveFollowing !== undefined ? { following: effectiveFollowing } : {}),
      replyCount: Math.max(item.replyCount, live.replyCount),
      ...(liveNewer && live.lastReply ? { lastReply: live.lastReply } : {}),
      ...(mergedLastMention !== undefined ? { lastMention: mergedLastMention } : {}),
      ...(mergedRefs ? { refs: mergedRefs } : {}),
      ...(live.participated ? { participated: true } : {}),
      ...(live.mentionedMe ? { mentionedMe: true } : {}),
    });
  }
  if (includeLiveOnly) {
    for (const live of liveThreads) {
      if (seen.has(live.rootId) || (!live.rootDeleted && deletedRootIds.has(live.rootId.toLowerCase()))) continue;
      if (filter === 'mine' && !(live.participated || live.mentionedMe || live.following || live.unread.mentioned)) continue;
      merged.unshift(live);
    }
  }
  return merged;
}

export const BOT_GROUP_THREAD_PREVIEW_REPLIES = 2;
export const BOT_GROUP_THREAD_PREVIEW_RESPONDERS = 3;

export const BOT_GROUP_THREAD_SHARE_NAMESPACE = 'cindy.thread-share';
const THREAD_SHARE_REVISION = 1;
const THREAD_SHARE_FALLBACK_TEXT_MAX = 280;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function botGroupThreadShareOperationId(messageId: string): string {
  return `thread-share:${messageId}`;
}

export function buildBotGroupThreadShareCard(input: { messageId: string; threadRootId: string; authorName: string; text: string }) {
  const text = input.text.replace(/\s+/g, ' ').trim();
  let clipped = text;
  if (text.length > THREAD_SHARE_FALLBACK_TEXT_MAX) {
    let end = THREAD_SHARE_FALLBACK_TEXT_MAX;
    const high = text.charCodeAt(end - 1);
    if (high >= 0xd800 && high <= 0xdbff) end -= 1;
    clipped = `${text.slice(0, end)}…`;
  }
  const author = input.authorName.trim() || '…';
  return {
    type: 'card' as const, namespace: BOT_GROUP_THREAD_SHARE_NAMESPACE, schemaRevision: THREAD_SHARE_REVISION,
    fallback: clipped ? `↪ ${author}: ${clipped}` : `↪ ${author}`,
    data: { messageId: input.messageId, threadRootId: input.threadRootId },
  };
}

export function readBotGroupThreadShareCard(message: {
  deleted?: unknown; threadRootId?: unknown;
  content: readonly { type?: unknown; namespace?: unknown; schemaRevision?: unknown; data?: unknown }[];
}): { messageId: string; threadRootId: string } | null {
  if (message.deleted === true || (message.threadRootId !== null && message.threadRootId !== undefined)) return null;
  if (message.content.length !== 1) return null;
  const card = message.content[0];
  if (card?.type !== 'card' || card.namespace !== BOT_GROUP_THREAD_SHARE_NAMESPACE
    || card.schemaRevision !== THREAD_SHARE_REVISION) return null;
  if (!card?.data || typeof card.data !== 'object' || Array.isArray(card.data)) return null;
  const { messageId, threadRootId } = card.data as Record<string, unknown>;
  if (typeof messageId !== 'string' || typeof threadRootId !== 'string' || !UUID.test(messageId) || !UUID.test(threadRootId)
    || messageId === threadRootId) return null;
  return { messageId, threadRootId };
}

export interface BotGroupThreadPreviewReply {
  id: string;
  authorKind: BotGroupAuthorKind;
  authorBotId: string | null;
  authorName: string;
  isSelf?: boolean;
  text: string;
  attachments: Array<{ name: string; category: BotGroupAttachmentCategory }>;
  createdAt: number;
}

export interface BotGroupThreadPreview {
  replies: BotGroupThreadPreviewReply[];
  responders?: Array<Pick<BotGroupThreadPreviewReply, 'id' | 'authorKind' | 'authorBotId' | 'authorName'>>;
}

export interface BotGroupThreadShareView {
  messageId: string;
  threadRootId: string;
  status: 'available' | 'loading' | 'unavailable';
  authorKind: BotGroupAuthorKind;
  authorBotId: string | null;
  authorName: string;
  sharedByAuthor: boolean;
  pluginCard?: BotGroupPluginCard;
  mentions?: BotGroupMention;
  content: string;
  attachments: BotGroupAttachment[];
  createdAt: number | null;
  edited: boolean;
  replyCount?: number;
  threadPreview?: BotGroupThreadPreview;
  threadUnread?: BotGroupThreadUnread;
  version?: number;
}

export type BotGroupAttachmentCategory = 'image' | 'pdf' | 'text' | 'office' | 'file';

export interface BotGroupAttachmentInput {
  id: string;
  name: string;
  path: string;
  ext?: string;
  size?: number;
  category: BotGroupAttachmentCategory;
  mimeType: string;
  url?: string;
  originalName?: string;
  annotated?: boolean;
}

export interface BotGroupAttachment {
  id: string;
  name: string;
  category: BotGroupAttachmentCategory;
  mimeType: string;
  size: number;
  url: string | null;
  path: string | null;
  annotated?: boolean;
  state?: 'loading' | 'unavailable';
}

export type BotGroupPlanStatus =
  | 'proposed'
  | 'running'
  | 'waiting'
  | 'done'
  | 'stopped'
  | 'dismissed'
  | 'superseded';
export type BotGroupPlanStepStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

export interface BotGroupPlanStepView {
  canStop?: boolean;
  position: number;
  botId: string;
  botName: string;
  task: string;
  status: BotGroupPlanStepStatus;
  resultMessageId?: string | null;
  executionId?: string;
  executionStatus?: string;
}

export interface BotGroupPlanView {
  id: string;
  revision?: number;
  status: BotGroupPlanStatus;
  organizerBotId: string;
  organizerName: string;
  steps: BotGroupPlanStepView[];
  currentStep: number | null;
  workDir: string | null;
  branch: string | null;
  kind?: 'talk' | 'work';
  canManage?: boolean;
  canStop?: boolean;
  supportsPendingSkip?: boolean;
  canAdd?: boolean;
  autoContinue?: boolean;
  canSetAutoContinue?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface BotGroupOpenPlanSummary {
  id: string;
  status: BotGroupPlanStatus;
  currentStep: number | null;
  stepCount: number;
  currentBotName: string | null;
  currentStepStatus: BotGroupPlanStepStatus | null;
  kind?: 'talk' | 'work';
}

export function isBotGroupPlanOpen(status: BotGroupPlanStatus): boolean {
  return status === 'proposed' || status === 'running' || status === 'waiting';
}

export interface BotGroupLastMessage {
  messageId?: string;
  threadRootId?: string | null;
  isSelf?: boolean;
  authorKind: BotGroupAuthorKind;
  authorName: string;
  noticeCode?: BotGroupNoticeCode | null;
  preview: string;
  createdAt: number;
  threadShare?: boolean;
  task?: boolean;
}

export type BotGroupSpeakerActivity = 'reply' | 'planning' | 'step';

export interface BotGroupSpeaker {
  botId: string;
  sourceMessageId?: string;
  threadRootId?: string | null;
  executionId?: string;
  inputClientId?: string;
  timelineAt?: number;
  isSelfRequested?: boolean;
  requesterName?: string;
  startedAt?: number;
  stopping?: boolean;
  executionStatus?: 'queued' | 'running' | 'needs_input' | 'stopping';
  sessionId: string | null;
  activity: BotGroupSpeakerActivity;
  executor?: { deviceId: string; sessionId?: string; model?: string; here?: boolean };
}

export interface BotGroupRoundView {
  status: 'idle' | 'running';
  speakers: BotGroupSpeaker[];
  canContinue: boolean;
  othersActive?: boolean;
  canStop?: boolean;
}

export type ChatGroupNotificationMode = 'all' | 'mentions' | 'none';

export function chatGroupNotificationMode(
  room: { default_notification_scope?: 'all' | 'mentions' },
  read?: { muted?: boolean; notification_scope?: 'all' | 'mentions' | null },
): ChatGroupNotificationMode {
  return read?.muted ? 'none' : read?.notification_scope ?? room.default_notification_scope ?? 'all';
}

export function chatGroupNotificationPreference(
  room: Parameters<typeof chatGroupNotificationMode>[0],
  read: Parameters<typeof chatGroupNotificationMode>[1],
): { notificationMode: ChatGroupNotificationMode; notificationModeInherited: boolean } {
  return {
    notificationMode: chatGroupNotificationMode(room, read),
    notificationModeInherited: !read?.muted && read?.notification_scope == null,
  };
}

export interface BotGroupSummary {
  supportsPersonalMentionHistory?: boolean;
  supportsGroupThreadIndex?: boolean;
  round?: BotGroupRoundView;
  supportsMemberInvites?: boolean;
  allowMemberInvites?: boolean;
  botReplyInThread?: boolean;
  supportsMemberMentionAll?: boolean;
  allowMemberMentionAll?: boolean;
  supportsMentionAudiences?: boolean;
  allowMentionAllBots?: boolean;
  supportsBotReplyInThread?: boolean;
  supportsTopicMode?: boolean;
  supportsMessageDelete?: boolean;
  supportsSlowmode?: boolean;
  supportsTopicLock?: boolean;
  supportsTopicRename?: boolean;
  supportsJoinControl?: boolean;
  joinScope?: BotGroupJoinScope;
  joinVerification?: BotGroupJoinVerification;
  memberInvitePermission?: BotGroupInvitePermission;
  botInvitePermission?: BotGroupInvitePermission;
  canInviteBots?: boolean;
  pendingJoinRequestCount?: number;
  orgPolicyLocks?: BotGroupOrgPolicyLocks;
  chatMode?: BotGroupChatMode;
  topicPostPermission?: BotGroupTopicPostPermission;
  chatModeChangedSeq?: string | null;
  slowmodeSeconds?: number;
  topicPostSlowmodeSeconds?: number;
  teammateActivity?: { phase: string };
  conversationKind?: 'direct' | 'group';
  serverBacked?: boolean;
  serverUnread?: { count: number; mentioned: boolean };
  supportsDissolve?: boolean;
  supportsGroupLeave?: boolean;
  supportsOwnBotRemoval?: boolean;
  supportsListRemoval?: boolean;
  supportsMemberAvatar?: boolean;
  supportsGroupAvatar?: boolean;
  avatarUrl?: string | null;
  assistantDeviceId?: string | null;
  assistantComputers?: Array<{ id: string; name: string }>;
  assistantSelfDeviceId?: string | null;
  assistantDeviceWaits?: BotGroupAssistantDeviceWait[];
  assistantSessionIds?: string[];
  supportsNotificationSettings?: boolean;
  notificationMode?: ChatGroupNotificationMode;
  notificationModeInherited?: boolean;
  dissolvedAt?: string | null;
  archived?: boolean;
  migrationPending?: boolean;
  canInvite?: boolean;
  publicAddress?: string;
  canStopAll?: boolean;
  supportsOwnedStop?: boolean;
  supportsScopedStop?: boolean;
  singleSpeaker?: boolean;
  independentReplies?: boolean;
  supportsDivision?: boolean;
  selfActorId?: string;
  topic?: string;
  description?: string;
  revision?: number;
  id: string;
  name: string;
  orgName?: string | null;
  external?: boolean;
  replyMode: BotGroupReplyMode;
  speakingMode: BotGroupSpeakingMode;
  members: BotGroupMemberView[];
  organizerBotId: string | null;
  projectDir: string | null;
  projectDirAuto?: boolean;
  supportsGroupProject?: boolean;
  supportsGroupProjectGit?: boolean;
  project?: GroupRepository | null;
  supportsGroupAssistant?: boolean;
  assistantEnabled?: boolean;
  autoContinue?: boolean;
  lastMessage: BotGroupLastMessage | null;
  lastReplyAt?: number;
  incomingMessageTimes?: string[];
  speakingBotIds: string[];
  planningBotId: string | null;
  openPlan: BotGroupOpenPlanSummary | null;
  createdAt: number;
  updatedAt: number;
}

export interface BotGroupDetail extends BotGroupSummary {
  metadataRetryAt?: number;
  historyRevision?: string;
  messageUpdates?: BotGroupMessageView[];
  reactionRevision?: number;
  reactionRevisions?: Record<string, number>;
  messages: BotGroupMessageView[];
  supportsMessageReaders?: boolean;
  executionFailures?: BotGroupExecutionFailureView[];
  latestFailureAt?: number;
  threadShareUpdates?: Record<string, BotGroupThreadShareView>;
  threadShareVersion?: number;
  hasMoreBefore: boolean;
  forwardCursor?: string | null;
  pageOldestSequence?: number;
  pageNewestSequence?: number;
  round: BotGroupRoundView;
  plans: BotGroupPlanView[];
  threads?: BotGroupThreadSummary[];
  readSequence?: string;
  threadsSyncing?: boolean;
  threadsReady?: boolean;
  threadReadSignature?: string;
  threadMutationSignature?: string;
}

export type BotGroupErrorCode =
  | 'PROJECT_NOT_REGISTERED'
  | 'INVALID_ATTACHMENT'
  | 'ATTACHMENT_UNAVAILABLE'
  | 'ATTACHMENT_TOO_LARGE'
  | 'MEDIA_UPLOAD_FAILED'
  | 'AUTH_REQUIRED'
  | 'CHAT_UNAVAILABLE'
  | 'IMPORT_PENDING'
  | 'REQUEST_TIMEOUT'
  | 'PERMISSION_DENIED'
  | 'SERVICE_ERROR'
  | 'GROUP_ARCHIVED'
  | 'GROUP_DISSOLVED'
  | 'LIFECYCLE_UNAVAILABLE'
  | 'LAST_OWNER'
  | 'INVALID_PARAMS'
  | 'REVISION_CONFLICT'
  | 'STOP_OWNERSHIP_UNKNOWN'
  | 'NOTHING_TO_STOP'
  | 'NOT_FOUND'
  | 'MEMBER_LIMIT'
  | 'MEMBER_UNAVAILABLE'
  | 'MENTION_UNAVAILABLE'
  | 'ALL_BOTS_MENTION_DISABLED'
  | 'ALL_HUMANS_MENTION_FORBIDDEN'
  | 'HOST_NOT_READY'
  | 'PLAN_OPEN'
  | 'PLAN_CLOSED'
  | 'TURN_ALREADY_STARTED'
  | 'QUOTE_UNAVAILABLE'
  | 'TOPIC_POST_FORBIDDEN'
  | 'THREAD_SHARE_FORBIDDEN'
  | 'TOPIC_ROOT_DELETED'
  | 'MESSAGE_DELETE_FORBIDDEN'
  | 'SLOWMODE_LIMITED'
  | 'TOPIC_LOCKED'
  | 'TOPIC_LOCK_FORBIDDEN'
  | 'TOPIC_RENAME_FORBIDDEN'
  | 'TOPIC_TITLE_REQUIRED'
  | 'INTERNAL';

export interface BotGroupFailure {
  ok: false;
  errorCode: BotGroupErrorCode;
  message: string;
  retryAfterMs?: number;
  retryAt?: number;
  slowmodeScope?: BotGroupSlowmodeScope;
}

export type BotGroupListResult = { ok: true; groups: BotGroupSummary[] } | (BotGroupFailure & { retryAt?: number });
export type BotGroupGetResult = { ok: true; group: BotGroupDetail } | (BotGroupFailure & { retryAt?: number });
export type BotGroupCreateResult = { ok: true; groupId: string } | BotGroupFailure;
export type BotGroupMutationResult = {
  ok: true;
  folderRepository?: { repo: string; filled: boolean };
} | BotGroupFailure;
export type BotGroupSendResult = { ok: true; messageId: string } | BotGroupFailure;

export interface BotGroupCreateInput {
  name: string;
  botIds: string[];
}

export interface BotGroupUpdateInput {
  allowMemberInvites?: boolean;
  botReplyInThread?: boolean;
  allowMemberMentionAll?: boolean;
  allowMentionAllBots?: boolean;
  chatMode?: BotGroupChatMode;
  topicPostPermission?: BotGroupTopicPostPermission;
  slowmodeSeconds?: number;
  topicPostSlowmodeSeconds?: number;
  groupId: string;
  expectedRevision?: number;
  name?: string;
  replyMode?: BotGroupReplyMode;
  speakingMode?: BotGroupSpeakingMode;
  organizerBotId?: string | null;
  projectDir?: string | null;
  repository?: string | null;
  autoContinue?: boolean;
}

export interface BotGroupSetMembersInput {
  groupId: string;
  botIds: string[];
  addOnly?: boolean;
}

export interface BotGroupSendInput {
  pluginCard?: BotGroupPluginCard;
  conversationKind?: 'direct';
  groupId: string;
  text: string;
  title?: string | null;
  mentions: BotGroupMention;
  clientId: string;
  division?: boolean;
  attachments?: BotGroupAttachmentInput[];
  quote?: BotGroupQuoteInput;
}

export interface BotGroupPlanActionInput {
  groupId: string;
  planId: string;
}

export type BotGroupPlanAction = 'start' | 'dismiss' | 'continue' | 'retry';

export interface BotGroupPlanEditInput extends BotGroupPlanActionInput {
  position: number;
  action: 'reassign' | 'remove' | 'skip';
  botId?: string;
  executionId?: string;
}

export interface BotGroupGetOptions {
  cacheOnly?: boolean;
  conversationKind?: 'direct';
  beforeSequence?: number;
  afterSequence?: string;
  limit?: number;
  sourceMessageIds?: string[];
  shownShares?: Array<{ id: string; messageId: string; threadRootId: string; sharerId?: string }>;
  includeHistoricalThreads?: boolean;
}

export type BotGroupChange = 'created' | 'updated' | 'deleted' | 'messages' | 'attachments' | 'round' | 'plan' | 'list';

export interface BotGroupChangedPayload {
  groupId: string;
  change: BotGroupChange;
  messages?: BotGroupMessageView[];
  attachments?: BotGroupAttachment[];
  historyRevision?: string;
  listState?: { hidden: boolean; revision: number };
}

function patchAttachmentList(
  attachments: readonly BotGroupAttachment[],
  updates: ReadonlyMap<string, BotGroupAttachment>,
): BotGroupAttachment[] | null {
  let changed = false;
  const next = attachments.map((item) => {
    const update = updates.get(item.id);
    if (!update) return item;
    const merged: BotGroupAttachment = {
      ...update,
      name: update.name || item.name,
    };
    if (
      item.category === merged.category
      && item.name === merged.name
      && item.mimeType === merged.mimeType
      && item.size === merged.size
      && item.url === merged.url
      && item.path === merged.path
      && item.state === merged.state
    ) {
      return item;
    }
    changed = true;
    return merged;
  });
  return changed ? next : null;
}

export function patchBotGroupMessageAttachments(
  messages: readonly BotGroupMessageView[],
  updates: ReadonlyMap<string, BotGroupAttachment>,
): BotGroupMessageView[] {
  if (updates.size === 0 || messages.length === 0) return messages as BotGroupMessageView[];
  let anyChanged = false;
  const next = messages.map((message) => {
    const patchedAttachments = message.attachments.length > 0
      ? patchAttachmentList(message.attachments, updates)
      : null;
    const patchedShareAttachments = message.threadShare && message.threadShare.attachments.length > 0
      ? patchAttachmentList(message.threadShare.attachments, updates)
      : null;
    if (!patchedAttachments && !patchedShareAttachments) return message;
    anyChanged = true;
    return {
      ...message,
      ...(patchedAttachments ? { attachments: patchedAttachments } : {}),
      ...(patchedShareAttachments && message.threadShare
        ? { threadShare: { ...message.threadShare, attachments: patchedShareAttachments } }
        : {}),
    };
  });
  return anyChanged ? next : (messages as BotGroupMessageView[]);
}

export function isBotGroupNoReplyText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length === 0 || trimmed === BOT_GROUP_NO_REPLY_SENTINEL;
}

export function isBotGroupNoReplyPrefix(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length === 0 || BOT_GROUP_NO_REPLY_SENTINEL.startsWith(trimmed);
}

export const BOT_GROUP_REMOTE_COLLECTION_ID = 'bot-groups';
export const BOT_GROUP_REMOTE_RESOURCE_KIND = 'bot-group';
export const BOT_GROUP_CHAT_PRIMITIVE = 'bot-group-chat';
export const BOT_GROUP_READ_ONLY_PRIMITIVE = 'bot-group-chat-read-only';
export const BOT_GROUP_EXECUTION_PRIMITIVE = 'bot-group-chat-execution';
export const BOT_GROUP_MEMBER_LINK_REL = 'member';
export const BOT_GROUP_ASSISTANT_SESSION_LINK_REL = 'assistant-session';

export type BotGroupRemoteActionId =
  | 'create'
  | 'read'
  | 'set-assistant'
  | 'notifications'
  | 'assistantDevice'
  | 'cancelAssistantDeviceWait'
  | 'mask'
  | 'mask-mentions'
  | 'readers'
  | 'send'
  | 'continue'
  | 'stop'
  | 'update'
  | 'set-members'
  | 'add-member'
  | 'remove-member'
  | 'delete'
  | 'deleteMessage'
  | 'lockTopic'
  | 'renameTopic'
  | 'list-join-requests'
  | 'decide-join-request'
  | 'withdraw-join-request'
  | 'dissolve'
  | 'leave'
  | 'hide'
  | 'plan-start'
  | 'plan-dismiss'
  | 'plan-continue'
  | 'plan-retry'
  | 'plan-auto-continue'
  | 'plan-edit';

export interface BotGroupRemoteChatData extends BotGroupDetail {
  projectDirName: string | null;
  supportsGroupExecution?: boolean;
  supportsReadReceipts?: boolean;
  supportsLocalReadSync?: boolean;
  supportsPersonalMask?: boolean;
  supportsAttachments?: boolean;
  supportsPluginCards?: boolean;
  supportsMemberRemoval?: boolean;
  supportsSettingsManagement?: boolean;
  supportsAssistantManagement?: boolean;
  supportsTopicLockManagement?: boolean;
  supportsTopicRenameManagement?: boolean;
}

export const BOT_GROUP_CLIENT_ID_PREFIX = 'bot-group:';

export const BOT_GROUP_CLIENT_ID = {
  memberTurn: (groupId: string, turnId: string, botId: string) =>
    `${BOT_GROUP_CLIENT_ID_PREFIX}${groupId}:${turnId}:${botId}`,
  planStep: (groupId: string, planId: string, position: number, turnId: string) =>
    `${BOT_GROUP_CLIENT_ID_PREFIX}${groupId}:plan:${planId}:${position}:${turnId}`,
} as const;

export const BOT_GROUP_ASSISTANT_NAME = 'Cindy';
export const BOT_GROUP_ASSISTANT_AVATAR = 'cindy://avatar/preset/cindy';
export const botGroupAssistantClientId = (executionId: string, epoch: number) => `group-cindy:${executionId}:${epoch}`;
export const botGroupCardTaskClientId = (executionId: string, epoch: number) => `group-task:${executionId}:${epoch}`;
export function isBotGroupInTaskClientId(clientId: string | null | undefined): boolean {
  return typeof clientId === 'string' && (clientId.startsWith('group-cindy:') || clientId.startsWith('group-task:'));
}

export function isBotGroupClientId(clientId: string | null | undefined): boolean {
  return typeof clientId === 'string' && clientId.startsWith(BOT_GROUP_CLIENT_ID_PREFIX);
}

export type ChatLaneGuestPolicy = 'ro' | 'auto' | 'full';
export interface ChatLaneAccess {
  mode: 'owner' | 'chat' | 'tools';
  revision: number;
  maskOwnerId?: string;
  guestPolicy?: ChatLaneGuestPolicy;
}
export function chatGroupLaneRouteKey(groupId: string, access: ChatLaneAccess): string {
  const mask = access.maskOwnerId ? `:mask:${access.maskOwnerId}` : '';
  const policy = !access.maskOwnerId && access.mode === 'tools' && access.guestPolicy
    ? `:policy:${access.guestPolicy}`
    : '';
  return `group:${groupId}:access:${access.mode}:${access.revision}${mask}${policy}`;
}
export function isChatOnlyGroupLane(routeKey: string | null | undefined): boolean {
  return /^group:[^:]+:access:chat:[1-9][0-9]*(?::mask:[^:]+)?(?::plan:[^:]+|:thread:[^:]+|:talk:[^:]+|:personal-digest)?$/.test(routeKey ?? '');
}

export function groupLaneGuestPolicy(routeKey: string | null | undefined): ChatLaneGuestPolicy | null {
  const match = typeof routeKey === 'string'
    ? /^group:[^:]+:access:tools:[1-9][0-9]*:policy:(ro|auto|full)(?::(?:plan|thread|talk):[^:]+|:personal-digest)?$/.exec(routeKey)
    : null;
  return match ? (match[1] as ChatLaneGuestPolicy) : null;
}

export function createBotLanePermissionPolicy(
  evaluateEffectiveMode: typeof effectiveBotLanePermissionModeFromPolicy = effectiveBotLanePermissionModeFromPolicy,
) {
  function effectiveBotLanePermissionMode<T extends string | undefined>(
    baseMode: T,
    role: string,
    routeKey: string | null | undefined,
  ): T | 'ask' | 'auto' {
    return evaluateEffectiveMode(baseMode, role, routeKey);
  }

  return { groupLaneGuestPolicy, effectiveBotLanePermissionMode };
}

export const { effectiveBotLanePermissionMode } = createBotLanePermissionPolicy();

export function isReadOnlyProjectGroupLane(routeKey: string | null | undefined): boolean {
  return groupLaneGuestPolicy(routeKey) === 'ro';
}

export function groupLaneUsesChatWorkspace(routeKey: string): boolean {
  return isChatOnlyGroupLane(routeKey) || /^group:[^:]+:access:tools:[1-9][0-9]*(?::(?:plan|thread|talk):[^:]+|:personal-digest)?$/.test(routeKey);
}

export function chatGroupTalkRouteKey(groupId: string, access: ChatLaneAccess, planId: string): string {
  return `${chatGroupLaneRouteKey(groupId, access)}:talk:${planId}`;
}

export function chatGroupThreadRouteKey(groupId: string, access: ChatLaneAccess, threadRootId: string): string {
  return `${chatGroupLaneRouteKey(groupId, access)}:thread:${threadRootId}`;
}

export function parseBotGroupThreadRouteKey(routeKey: string | null | undefined): { groupId: string; threadRootId: string } | null {
  const match = typeof routeKey === 'string' ? /^group:([^:]+):access:(?:owner|tools|chat):[1-9][0-9]*(?::mask:[^:]+|:policy:(?:ro|auto|full))?:thread:([^:]+)$/.exec(routeKey) : null;
  return match ? { groupId: match[1]!, threadRootId: match[2]! } : null;
}

export function groupLaneOfRouteKey(routeKey: string): string {
  return routeKey.replace(/:(?:(?:thread|talk):[^:]+|personal-digest)$/, '');
}

export function botGroupLaneRouteKey(groupId: string): string {
  return `group:${groupId}`;
}

export function botGroupPlanRouteKey(groupId: string, planId: string): string {
  return `${botGroupPlanRouteKeyPrefix(groupId)}${planId}`;
}

export function botGroupPlanRouteKeyPrefix(groupId: string): string {
  return `group:${groupId}:plan:`;
}

export function botGroupAllLanesRouteKeyPrefix(groupId: string): string {
  return `group:${groupId}:`;
}

export function parseBotGroupIdFromRouteKey(routeKey: string | null | undefined): string | null {
  const match = typeof routeKey === 'string' ? /^group:([^:]+)(?::|$)/.exec(routeKey) : null;
  return match ? match[1]! : null;
}

export function parseBotGroupPlanRouteKey(routeKey: string | null | undefined): { groupId: string; planId: string } | null {
  const match = typeof routeKey === 'string' ? /^group:([^:]+)(?::access:(?:owner|tools|chat):[1-9][0-9]*(?::mask:[^:]+|:policy:(?:ro|auto|full))?)?:plan:([^:]+)$/.exec(routeKey) : null;
  return match ? { groupId: match[1]!, planId: match[2]! } : null;
}


export type ChatServerResult<T> = ({ ok: true } & T) | { ok: false; errorCode: string; retryAt?: number; retryAfterMs?: number; slowmodeScope?: BotGroupSlowmodeScope };
export interface ChatMaskIdentity { id: string; name: string; avatarUrl: string | null }
export interface ChatMaskSettings {
  access?: 'chat' | 'tools';
  companionId: string | null; enabled: boolean; trigger: 'scheduled' | 'manual' | 'always';
  start: string; end: string; timeZone: string; resumeMinutes: number; collectTodos: boolean; digest: 'daily' | 'manual';
}
export interface ChatMaskState {
  homeDeviceId?: string | null;
  defaultCompanionId?: string | null;
  toolAccessSupported?: boolean;
  settings: ChatMaskSettings; revision: number; status: 'unbound' | 'off' | 'offline' | 'paused' | 'waiting' | 'enabled';
  manualRunning: boolean; self: ChatMaskIdentity; companions: ChatMaskIdentity[];
  digestStatus?: 'idle' | 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'empty';
}
export type ChatMaskAction = { type: 'save'; expectedRevision: number; settings: ChatMaskSettings }
  | { type: 'participate' | 'resume' | 'stop' | 'digest' };
export interface ChatMaskMention {
  messageId: string; sequence: string; threadRootId?: string; authorName: string; text: string;
  reply?: { companion: ChatMaskIdentity; text: string };
}
export interface ChatMaskOriginal {
  messageId: string; authorName: string; text: string; deleted: boolean;
}
export interface ChatReactor { actorId: string; name: string | null; isSelf: boolean; formerMember: boolean }
export interface BotGroupMessageReader { actorId: string; name: string | null; readAt: number | null; formerMember: boolean }
export interface BotGroupMessageRelevantReaders {
  readers: BotGroupMessageReader[];
  unread: BotGroupMessageReader[];
  truncated?: boolean;
}
export interface BotGroupMessageReaders {
  messageId: string;
  eligibleCount: number;
  readCount: number;
  listed: boolean;
  readers: BotGroupMessageReader[];
  relevant?: BotGroupMessageRelevantReaders;
}
export interface ChatInvitePreview {
  groupId: string; name: string; expiresAt: string | null; joined: boolean;
  inviterName?: string;
  reusable?: boolean;
  publicAddress?: string;
  joinScope?: BotGroupJoinScope;
  joinVerification?: BotGroupJoinVerification;
  requiresApproval?: boolean;
  orgName?: string | null;
  externalNotice?: boolean;
  pendingRequest?: ChatJoinRequestPendingSummary | null;
}
export type ChatGroupAction =
  | { type: 'read'; messageId: string; readSeq?: string; conversationKind?: 'direct'; failureReadAt?: number }
  | { type: 'assistantDevice'; deviceId: string }
  | { type: 'cancelAssistantDeviceWait'; executionId: string }
  | { type: 'notifications'; mode: ChatGroupNotificationMode }
  | { type: 'update'; name: string; topic: string; description: string; expectedRevision: number; responseMode?: BotGroupReplyMode; speakingMode?: BotGroupSpeakingMode; allowMentionAllBots?: boolean; allowMemberMentionAll?: boolean; allowMemberInvites?: boolean; botReplyInThread?: boolean; assistant?: boolean; chatMode?: BotGroupChatMode; topicPostPermission?: BotGroupTopicPostPermission; slowmodeSeconds?: number; topicPostSlowmodeSeconds?: number; joinScope?: BotGroupJoinScope; joinVerification?: BotGroupJoinVerification; memberInvitePermission?: BotGroupInvitePermission; botInvitePermission?: BotGroupInvitePermission; disablePublicAddress?: boolean }
  | { type: 'deleteMessage'; messageId: string }
  | { type: 'lockTopic'; messageId: string; locked: boolean }
  | { type: 'renameTopic'; messageId: string; title: string }
  | { type: 'listJoinRequests'; status?: 'pending'; before?: string; limit?: number }
  | { type: 'withdrawJoinRequest' }
  | { type: 'decideJoinRequest'; requestId: string; decision: ChatJoinRequestDecision; reason?: string }
  | { type: 'nickname'; actorId: string; nickname: string | null }
  | { type: 'avatar'; actorId: string; avatar: { type: 'keep' | 'reset' } | { type: 'set'; data: Uint8Array; mimeType: string } }
  | { type: 'groupAvatar'; avatar: { type: 'reset' } | { type: 'set'; data: Uint8Array; mimeType: string } }
  | { type: 'member'; actorId: string; action: 'invite' | 'leave' | 'remove' | 'ban' | 'unban' | 'role'; role?: 'admin' | 'member'; transferToActorId?: string }
  | { type: 'transfer'; actorId: string }
  | { type: 'botAccess'; actorId: string; access: 'none' | 'chat' | 'tools'; expectedRevision: number }
  | { type: 'dissolve'; expectedRevision: number }
  | { type: 'hide' }
  | { type: 'archive'; archived: boolean; expectedRevision: number }
  | { type: 'retryAttachment'; mediaId: string; name?: string };
export interface ChatServerApi {
  hiddenGroups?(action: import('./chatConversationList.js').HiddenChatGroupsAction): Promise<ChatServerResult<{ groups: import('./chatConversationList.js').HiddenChatGroup[] }>>;
  mask?(input: { groupId: string; action?: ChatMaskAction; operationId?: string }): Promise<ChatServerResult<{ state: ChatMaskState }>>;
  mentions?(input: { groupId: string; history?: boolean; before?: string; readIds?: string[]; operationId?: string; originalId?: string }): Promise<ChatServerResult<{ mentions: ChatMaskMention[]; hasMore: boolean; original?: ChatMaskOriginal }>>;
  manage(input: { groupId: string; action: ChatGroupAction }): Promise<ChatServerResult<{
    listState?: { conversationId: string; hidden: boolean; revision: number };
    joinRequests?: ChatJoinRequestPage;
    decidedBy?: string | null;
    finalStatus?: string;
  }>>;
  ownedBots(): Promise<ChatServerResult<{ bots: Array<{ actorId: string; botId?: string; name: string; avatar?: string | null; homeDeviceId?: string | null }> }>>;
  refreshProfile(): Promise<ChatServerResult<Record<never, never>>>;
  status(): Promise<{ enabled: boolean; connected: boolean; personalMask?: boolean }>;
  thread(input: { groupId: string; rootId: string; before?: number; sourceMessageIds?: string[]; markRead?: boolean; cacheOnly?: boolean }): Promise<ChatServerResult<{
    root: BotGroupMessageView; replies: BotGroupMessageView[]; hasMore: boolean;
    pageOldestSequence?: number;
    pageNewestSequence?: number;
    historyRevision?: string;
    messageUpdates?: BotGroupMessageView[];
    executionFailures?: BotGroupExecutionFailureView[];
    readBefore?: number;
    following?: boolean;
  }>>;
  cachedThread?(input: { groupId: string; rootId: string; before?: number; sourceMessageIds?: string[] }): ReturnType<ChatServerApi['thread']>;
  listThreads?(input: {
    groupId: string;
    scope?: 'mine' | 'all';
    before?: string;
    limit?: number;
    query?: string;
  }): Promise<ChatServerResult<{
    threads: BotGroupThreadSummary[];
    hasMore: boolean;
    nextBefore: string | null;
  }>>;
  followThread(input: { groupId: string; rootId: string; following: boolean }): Promise<ChatServerResult<{ following: boolean }>>;
  reply(input: { groupId: string; rootId: string; pluginCard?: BotGroupPluginCard; quote?: BotGroupQuoteInput; text: string; clientId: string; mentions: BotGroupMention; attachments?: BotGroupAttachmentInput[]; skipRootAuthorInference?: boolean }): Promise<ChatServerResult<{ messageId: string }>>;
  editMessage?(input: {
    groupId: string;
    messageId: string;
    text: string;
    expectedRevision: number;
    clientId: string;
    rerunIfActive?: boolean;
  }): Promise<
    | { ok: true; revision: number; unchanged?: boolean; rerun?: 'restarted' | 'stop_timeout' | 'blocked_by_plan' | 'failed' | 'skipped' }
    | {
        ok: false;
        errorCode: string;
        latestRevision?: number;
        latestText?: string;
        latestDeleted?: boolean;
      }
  >;
  shareToMain(input: { groupId: string; messageId: string }): Promise<ChatServerResult<{ messageId: string | null; alreadyShared: boolean }>>;
  react(input: { groupId: string; messageId: string; emoji: string; present: boolean }): Promise<ChatServerResult<Record<never, never>>>;
  readers(input: { groupId: string; messageId: string }): Promise<ChatServerResult<{ readers: BotGroupMessageReaders }>>;
  reactors(input: { groupId: string; messageId: string; emoji: string }): Promise<ChatServerResult<{ reactors: ChatReactor[] }>>;
  reactorsPage(input: Parameters<ChatServerApi['reactors']>[0]): ReturnType<ChatServerApi['reactors']>;
  createInvite(input: { groupId: string; clientId: string }): Promise<ChatServerResult<{ link: string; expiresAt: string | null; reusable?: boolean; publicAddress?: boolean }>>;
  revokeInvite(input: { groupId: string; link: string; clientId: string }): Promise<ChatServerResult<{ revoked: true }>>;
  previewInvite(input: { link: string }): Promise<ChatServerResult<ChatInvitePreview>>;
  acceptInvite(input: { link: string; clientId: string; mode?: 'accept' | 'request'; note?: string }): Promise<ChatServerResult<{
    groupId: string;
    status?: 'joined' | 'pending';
    requestId?: string;
    expiresAt?: string | null;
  }>>;
}

export type GroupRepository =
  | { kind: 'github'; repo: string }
  | { kind: 'git'; host: string; path: string };

const GITHUB_REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const SEGMENT = /^[A-Za-z0-9_.-]+$/;
const HOST_LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const HOST = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})+$`);
const GITHUB_HOST = /^(?:www\.)?github\.com$/i;

function trimBoundarySlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 47) start += 1;
  while (end > start && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(start, end);
}

function fromHostAndPath(host: string, port: string | undefined, rawPath: string): GroupRepository | null {
  const hostname = host.toLowerCase();
  if (!HOST.test(hostname) || (port !== undefined && !(/^[0-9]{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535))) return null;
  try { if (new URL(`https://${hostname}/`).hostname !== hostname) return null; } catch { return null; }
  const path = trimBoundarySlashes(rawPath).replace(/\.git$/i, '');
  const parts = path.split('/');
  if (parts.length < 2 || parts.some(part => !SEGMENT.test(part) || part === '.' || part === '..')) return null;
  if (GITHUB_HOST.test(hostname)) {
    const repo = `${parts[0]}/${parts[1]}`;
    return GITHUB_REPO.test(repo) ? { kind: 'github', repo } : null;
  }
  return { kind: 'git', host: port ? `${hostname}:${port}` : hostname, path };
}

export function parseGroupRepository(input: string): GroupRepository | null {
  const trimmed = input.trim();
  const cut = trimmed.search(/[?#]/);
  const text = cut >= 0 && !/[\r\n]/.test(trimmed.slice(cut)) ? trimmed.slice(0, cut) : trimmed;
  if (!text || /\s/.test(text)) return null;
  if (GITHUB_REPO.test(text)) return { kind: 'github', repo: text };
  let match = /^https?:\/\/(?:[^@/]+@)?([^/:]+)(?::([0-9]+))?\/(.+)$/i.exec(text);
  if (match) {
    const rawPath = match[3]!;
    const dashIndex = rawPath.indexOf('/-/');
    return fromHostAndPath(match[1]!, match[2], dashIndex >= 0 ? rawPath.slice(0, dashIndex) : rawPath);
  }
  match = /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::[0-9]+)?\/(.+)$/i.exec(text);
  if (match) return fromHostAndPath(match[1]!, undefined, match[2]!);
  match = /^[^@/\s]+@([^:/]+):(?!\/)(.+)$/.exec(text);
  if (match) return fromHostAndPath(match[1]!, undefined, match[2]!);
  match = /^([^/:]+)(?::([0-9]+))?\/(.+)$/.exec(text);
  if (match && match[1]!.length >= 3 && match[1]!.slice(1, -1).includes('.')) {
    return fromHostAndPath(match[1]!, match[2], match[3]!);
  }
  return null;
}

export function groupRepositoryLabel(repository: GroupRepository): string {
  return repository.kind === 'github' ? repository.repo : `${repository.host}/${repository.path}`;
}

export function groupRepositoryKey(repository: GroupRepository): string {
  return (repository.kind === 'github' ? `github.com/${repository.repo}` : `${repository.host.replace(/:[0-9]+$/, '')}/${repository.path}`).toLowerCase();
}

export function groupRepositoryCloneUrl(repository: GroupRepository): string {
  return repository.kind === 'github' ? `https://github.com/${repository.repo}.git` : `https://${repository.host}/${repository.path}.git`;
}

export function readGroupRepository(value: unknown): GroupRepository | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (record.kind === 'github' && typeof record.repo === 'string' && GITHUB_REPO.test(record.repo)) return { kind: 'github', repo: record.repo };
  if (record.kind === 'git' && typeof record.host === 'string' && typeof record.path === 'string') {
    const parsed = parseGroupRepository(`https://${record.host}/${record.path}`);
    return parsed?.kind === 'git' ? parsed : null;
  }
  return null;
}

export function limitBotGroupTopicTitleEdit(value: string, previous = '', unchangedSuffix?: string): string {
  const text = value.replace(/[\uD800-\uDFFF]/gu, '');
  const limit = BOT_GROUP_TOPIC_TITLE_MAX_CHARS;
  if (text.length <= limit) return text;
  const head = Array.from(text.slice(0, limit * 2));
  if (head.length <= limit && text.length <= limit * 2) return text;

  let suffix = unchangedSuffix;
  if (suffix === undefined || !previous.endsWith(suffix) || !text.endsWith(suffix) || /^[\uDC00-\uDFFF]/.test(suffix)) {
    const before = Array.from(previous);
    const tail = Array.from(text.slice(-limit * 2));
    let start = 0;
    while (start < before.length && before[start] === head[start]) start++;
    let kept = 0;
    while (kept < before.length - start && before.at(-kept - 1) === tail.at(-kept - 1)) kept++;
    suffix = before.slice(before.length - kept).join('');
  }
  const remaining = limit - Array.from(suffix).length;
  return remaining < 0 ? head.slice(0, limit).join('') : head.slice(0, remaining).join('') + suffix;
}

export function normalizeBotGroupTopicTitle(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return null;
  const chars = Array.from(collapsed);
  return chars.length > BOT_GROUP_TOPIC_TITLE_MAX_CHARS
    ? chars.slice(0, BOT_GROUP_TOPIC_TITLE_MAX_CHARS).join('').trimEnd()
    : collapsed;
}

export function resolveBotGroupEffectiveThreadRootId(input: {
  chatMode?: BotGroupChatMode | null;
  sourceMessageId: string;
  sourceThreadRootId?: string | null;
  targetThreadRootId?: string | null;
}): string | null {
  if (input.targetThreadRootId !== undefined) return input.targetThreadRootId;
  if (input.chatMode === 'topic') return input.sourceThreadRootId ?? input.sourceMessageId;
  return input.sourceThreadRootId ?? null;
}

export function botGroupExecutionThreadScope(
  chatMode: BotGroupChatMode | undefined,
  execution: { source_message_id: string; plan_id?: string | null; target_thread_root_id?: string | null },
  source?: { threadRootId?: string | null } | null,
): string | null | undefined {
  if (execution.plan_id) return null;
  if (!source && execution.target_thread_root_id === undefined) return undefined;
  return resolveBotGroupEffectiveThreadRootId({
    chatMode, sourceMessageId: execution.source_message_id, sourceThreadRootId: source?.threadRootId,
    targetThreadRootId: execution.target_thread_root_id,
  });
}

export function canPostNewBotGroupTopic(input: {
  chatMode?: BotGroupChatMode | null;
  topicPostPermission?: BotGroupTopicPostPermission | null;
  viewerRole?: BotGroupMemberRole | null;
}): boolean {
  if (input.chatMode !== 'topic' || input.topicPostPermission !== 'managers') return true;
  return input.viewerRole === 'owner' || input.viewerRole === 'admin';
}

export function isBotGroupThreadShareAllowed(chatMode?: BotGroupChatMode | null): boolean {
  return chatMode !== 'topic';
}

export function canDeleteBotGroupMessage(input: {
  supportsMessageDelete?: boolean;
  viewerActorId?: string | null;
  viewerRole?: BotGroupMemberRole | null;
  messageAuthorId?: string | null;
  messageAuthorRole?: BotGroupMemberRole | null;
  messageAuthorKind?: 'human' | 'bot' | 'integration' | 'system' | null;
  messageOrigin?: string | null;
  deleted?: boolean;
}): boolean {
  if (!input.supportsMessageDelete || input.deleted || input.messageOrigin === 'system' || input.messageAuthorKind === 'system') {
    return false;
  }
  if (input.viewerActorId && input.viewerActorId === input.messageAuthorId) return true;
  if (input.viewerRole === 'owner') return true;
  if (input.viewerRole === 'admin') {
    if (input.messageAuthorKind === 'bot' || input.messageAuthorKind === 'integration') return true;
    return input.messageAuthorRole !== 'owner' && input.messageAuthorRole !== 'admin';
  }
  return false;
}

export function botGroupMessageHeadline(message: { title?: string | null; content: string }): string {
  return normalizeBotGroupTopicTitle(message.title) ?? message.content;
}

export function normalizeBotGroupSlowmodeSeconds(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(BOT_GROUP_SLOWMODE_MAX_SECONDS, Math.floor(raw));
}

export function isBotGroupSlowmodeExempt(
  role?: BotGroupMemberRole | null,
  actorKind?: 'human' | 'bot' | 'integration' | null,
): boolean {
  if (actorKind === 'bot' || actorKind === 'integration') return true;
  return role === 'owner' || role === 'admin';
}

export function resolveBotGroupSlowmodeScope(input: {
  chatMode?: BotGroupChatMode | null;
  threadRootId?: string | null;
}): BotGroupSlowmodeScope {
  return input.chatMode === 'topic' && !input.threadRootId ? 'topic_post' : 'message';
}

export function activeBotGroupSlowmodeSeconds(input: {
  supportsSlowmode?: boolean;
  chatMode?: BotGroupChatMode | null;
  threadRootId?: string | null;
  slowmodeSeconds?: number | null;
  topicPostSlowmodeSeconds?: number | null;
  viewerRole?: BotGroupMemberRole | null;
  viewerActorKind?: 'human' | 'bot' | 'integration' | null;
}): number {
  if (!input.supportsSlowmode || isBotGroupSlowmodeExempt(input.viewerRole, input.viewerActorKind)) return 0;
  const scope = resolveBotGroupSlowmodeScope({ chatMode: input.chatMode, threadRootId: input.threadRootId });
  return scope === 'topic_post'
    ? normalizeBotGroupSlowmodeSeconds(input.topicPostSlowmodeSeconds)
    : normalizeBotGroupSlowmodeSeconds(input.slowmodeSeconds);
}

export interface BotGroupSlowmodeBucket {
  lastSentAt?: number;
  serverRetryAt?: number;
  limitReceivedAt?: number;
  shorterLimits?: ReadonlyArray<{ retryAt: number; receivedAt: number }>;
}

export function withBotGroupSlowmodeLimit(
  bucket: BotGroupSlowmodeBucket,
  retryAt: number,
  receivedAt: number,
): BotGroupSlowmodeBucket {
  if (retryAt <= receivedAt) return bucket;
  if (bucket.serverRetryAt === undefined || retryAt >= bucket.serverRetryAt) {
    return { lastSentAt: bucket.lastSentAt, serverRetryAt: retryAt, limitReceivedAt: receivedAt };
  }
  const shorterLimits = (bucket.shorterLimits ?? []).filter(limit => limit.retryAt > retryAt);
  shorterLimits.push({ retryAt, receivedAt });
  return { ...bucket, shorterLimits };
}

export function reconcileBotGroupSlowmodeInterval(
  bucket: BotGroupSlowmodeBucket,
  intervalSeconds: number,
): BotGroupSlowmodeBucket {
  if (bucket.serverRetryAt === undefined) return bucket;
  const interval = normalizeBotGroupSlowmodeSeconds(intervalSeconds);
  if (!interval) return { lastSentAt: bucket.lastSentAt };
  if (bucket.limitReceivedAt === undefined) return bucket;
  const duration = interval * 1_000;
  const cap = bucket.limitReceivedAt + duration;
  if (cap >= bucket.serverRetryAt) return bucket;
  let next: BotGroupSlowmodeBucket = { lastSentAt: bucket.lastSentAt, serverRetryAt: cap, limitReceivedAt: bucket.limitReceivedAt };
  for (const { retryAt, receivedAt } of bucket.shorterLimits ?? []) {
    next = withBotGroupSlowmodeLimit(next, Math.min(retryAt, receivedAt + duration), receivedAt);
  }
  return next;
}

export function computeBotGroupSlowmodeCooldownMs(input: {
  intervalSeconds: number;
  lastSentAt?: number | null;
  serverRetryAt?: number | null;
  now?: number;
}): number {
  const interval = normalizeBotGroupSlowmodeSeconds(input.intervalSeconds);
  if (interval <= 0) return 0;
  const now = input.now ?? Date.now();
  const localUntil = typeof input.lastSentAt === 'number' && Number.isFinite(input.lastSentAt)
    ? input.lastSentAt + interval * 1_000
    : 0;
  const serverUntil = typeof input.serverRetryAt === 'number' && Number.isFinite(input.serverRetryAt)
    ? input.serverRetryAt
    : 0;
  const until = Math.max(localUntil, serverUntil);
  return until > now ? until - now : 0;
}

export function canLockBotGroupTopic(input: {
  supportsTopicLock?: boolean;
  chatMode?: BotGroupChatMode | null;
  viewerRole?: BotGroupMemberRole | null;
  threadRootId?: string | null;
  messageAuthorKind?: 'human' | 'bot' | 'integration' | 'system' | null;
  messageOrigin?: string | null;
  deleted?: boolean;
  locked?: boolean;
}): boolean {
  if (
    !input.supportsTopicLock
    || input.deleted
    || input.threadRootId
    || input.messageOrigin === 'system'
    || input.messageAuthorKind === 'system'
  ) {
    return false;
  }
  if (input.viewerRole !== 'owner' && input.viewerRole !== 'admin') return false;
  return input.chatMode === 'topic' || input.locked === true;
}

export function canRenameBotGroupTopic(input: {
  supportsTopicRename?: boolean;
  chatMode?: BotGroupChatMode | null;
  viewerActorId?: string | null;
  viewerRole?: BotGroupMemberRole | null;
  threadRootId?: string | null;
  messageAuthorId?: string | null;
  messageAuthorKind?: 'human' | 'bot' | 'integration' | 'system' | null;
  messageOrigin?: string | null;
  deleted?: boolean;
  title?: string | null;
  entryMode?: BotGroupChatMode | null;
  isSpecialCard?: boolean;
}): boolean {
  if (
    !input.supportsTopicRename
    || input.deleted
    || input.threadRootId
    || input.isSpecialCard
    || input.messageOrigin === 'system'
    || input.messageAuthorKind === 'system'
  ) {
    return false;
  }
  const eligible = input.chatMode === 'topic'
    || Boolean(normalizeBotGroupTopicTitle(input.title))
    || input.entryMode === 'topic';
  if (!eligible) return false;
  if (input.viewerRole === 'owner' || input.viewerRole === 'admin') return true;
  return Boolean(input.viewerActorId && input.viewerActorId === input.messageAuthorId);
}

export function readBotGroupChatModeChangeEvent(message: {
  deleted?: unknown;
  origin?: unknown;
  content: readonly { type?: unknown; namespace?: unknown; schemaRevision?: unknown; data?: unknown }[];
}): BotGroupChatModeChangeEvent | null {
  if (message.deleted === true) return null;
  const card = message.content.find(
    block => block.type === 'card'
      && block.namespace === BOT_GROUP_CHAT_MODE_CHANGE_NAMESPACE
      && block.schemaRevision === 1,
  );
  if (!card?.data || typeof card.data !== 'object' || Array.isArray(card.data)) return null;
  const data = card.data as Record<string, unknown>;
  if (data.chatMode !== 'standard' && data.chatMode !== 'topic') return null;
  const actorName = typeof data.actorName === 'string' && data.actorName.trim() ? data.actorName.trim() : null;
  return { chatMode: data.chatMode, ...(actorName ? { actorName } : {}) };
}

export function buildBotGroupChatModeChangeCard(
  chatMode: BotGroupChatMode,
  fallback: string,
  actorName?: string | null,
) {
  return {
    type: 'card' as const,
    namespace: BOT_GROUP_CHAT_MODE_CHANGE_NAMESPACE,
    schemaRevision: 1,
    fallback,
    data: { chatMode, ...(actorName?.trim() ? { actorName: actorName.trim() } : {}) },
  };
}

export function resolveBotGroupTimelineEntryModes(
  messages: readonly Pick<BotGroupMessageView, 'id' | 'threadRootId' | 'serverSequence' | 'entryMode' | 'chatModeChange'>[],
  options: { roomChatMode?: BotGroupChatMode | null; chatModeChangedSeq?: string | null },
): ReadonlyMap<string, BotGroupChatMode> {
  const result = new Map<string, BotGroupChatMode>();
  const roomMode: BotGroupChatMode = options.roomChatMode === 'topic' ? 'topic' : 'standard';
  const firstEvent = messages.find(message => !message.threadRootId && message.chatModeChange);
  const changedSeq = options.chatModeChangedSeq && DECIMAL_SEQ.test(options.chatModeChangedSeq)
    ? BigInt(options.chatModeChangedSeq)
    : null;
  let runningMode: BotGroupChatMode | null = firstEvent?.chatModeChange
    ? (firstEvent.chatModeChange.chatMode === 'topic' ? 'standard' : 'topic')
    : null;

  for (const message of messages) {
    if (message.threadRootId) continue;
    if (message.chatModeChange) {
      runningMode = message.chatModeChange.chatMode;
      result.set(message.id, runningMode);
      continue;
    }
    if (message.entryMode === 'standard' || message.entryMode === 'topic') {
      result.set(message.id, message.entryMode);
      continue;
    }
    if (runningMode !== null) {
      result.set(message.id, runningMode);
      continue;
    }
    if (changedSeq !== null && message.serverSequence && DECIMAL_SEQ.test(message.serverSequence)) {
      const seq = BigInt(message.serverSequence);
      result.set(message.id, seq >= changedSeq ? roomMode : 'standard');
      continue;
    }
    result.set(message.id, roomMode);
  }
  return result;
}
