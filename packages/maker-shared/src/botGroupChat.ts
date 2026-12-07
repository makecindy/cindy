import type { BotGroupProcessRef } from './botGroupProcess.js';
export * from './botGroupProcess.js';
/**
 * Bot group chat wire contract shared by Desktop main, preload and renderer.
 * Product rules: docs/product-rules/bot-group-chat.md.
 */
import type { BotGroupQuoteInput, BotGroupQuoteView } from './botGroupQuote';
import type { BotGroupLiveTaskView, BotGroupTaskCardView } from './botGroupTask';
import { isOwnBotGroupSpeaker, isOwnBotGroupWork } from './teammateStatus.js';

export * from './botGroupQuote';
export * from './botGroupTask';
export { isOwnBotGroupSpeaker };

/** Personal AI replies and private digests are paused in this client release.
 * The server capability still covers mention history and human read receipts. */
export const BOT_GROUP_PERSONAL_REPLIES_ENABLED: boolean = false;

export const BOT_GROUP_MIN_MEMBERS = 2;
export const BOT_GROUP_MAX_MEMBERS = 6;
export const BOT_GROUP_NAME_MAX_CHARS = 40;
export const BOT_GROUP_MESSAGE_MAX_CHARS = 8_000;
export const BOT_GROUP_PAGE_SIZE = 100;
/** 分工 (docs/product-rules/bot-group-chat.md §7). */
export const BOT_GROUP_PLAN_MAX_STEPS = 6;
export const BOT_GROUP_PLAN_TASK_MAX_CHARS = 80;
/** Files listed under one step's hand-off message. */
export const BOT_GROUP_STEP_FILES_MAX = 20;
/** Attachments on one user message (bot-group-chat.md §3.1); each one goes to every member. */
export const BOT_GROUP_ATTACHMENTS_MAX = 20;

/** A Bot whose final reply is exactly this sentinel (after trim) stays silent. */
export const BOT_GROUP_NO_REPLY_SENTINEL = 'NO_REPLY';

export type BotGroupReplyMode = 'all' | 'mentioned';
/** `auto`: a broadcast round's first circle thinks in parallel; `sequential`: always one at a time. */
export type BotGroupSpeakingMode = 'auto' | 'sequential';
export type BotGroupAuthorKind = 'user' | 'bot' | 'system';
/**
 * `round-end` marks a naturally finished round; `notice` carries `noticeCode`;
 * `plan` is the organizer's 安排卡 (see `planId`); `plan-end` closes a finished plan.
 */
export type BotGroupMessageKind = 'message' | 'round-end' | 'notice' | 'plan' | 'plan-end';
export type BotGroupNoticeCode =
  | 'member-joined'
  | 'member-failed'
  | 'member-timeout'
  | 'member-unavailable'
  /** The organizer could not produce a plan for an explicit 安排分工. */
  | 'plan-failed'
  | 'plan-stopped'
  | 'workdir-unavailable';
export type BotGroupMemberStatus = 'active' | 'paused' | 'error' | 'archived' | 'deleting' | 'missing';

/**
 * Non-terminal host notices: these never settle a turn or change execution status.
 * `GROUP_ASSISTANT_UNAVAILABLE` is the server's notice that a request to the group's Cindy found no
 * online computer of its requester (card `cindy.group-assistant`, bot-group-chat.md「群里的 Cindy」);
 * Desktop projects it under this code with the requester's name, it is never posted from a client.
 */
export const BOT_GROUP_CAPABILITY_NOTICE_CODES = [
  'GROUP_AUTHORIZATION_REQUIRED', 'GROUP_AUTHORIZATION_UNAVAILABLE', 'ATTACHMENTS_UNAVAILABLE',
  'ATTACHMENTS_DOWNLOAD_FAILED', 'ATTACHMENTS_LIMIT_REACHED', 'ATTACHMENTS_DOWNLOAD_FAILED_AND_LIMIT_REACHED',
  'GROUP_ASSISTANT_UNAVAILABLE', 'GROUP_ASSISTANT_DEVICE_REQUIRED', 'GROUP_ASSISTANT_DEVICE_OFFLINE',
] as const;
export type BotGroupCapabilityNoticeCode = typeof BOT_GROUP_CAPABILITY_NOTICE_CODES[number];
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

/**
 * The server's notice that a request to the group's Cindy found no online computer of its requester:
 * a message by the group's Cindy carrying one `cindy.group-assistant` card of type
 * `executor_unavailable`. Returns whom it is about, or null for anything else (including a look-alike
 * card from a person).
 */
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

/**
 * The group Cindy's computer notices speak to the member who asked, not the room: other members
 * never see them, and the requester sees an unbound one as a private card above the composer instead.
 */
export function isBotGroupAssistantNoticeHidden(notice: { requesterId: string | null; reason?: 'unbound' | 'offline' }, selfId: string): boolean {
  return notice.requesterId !== selfId || notice.reason === 'unbound';
}

interface BotGroupAssistantWaitInput { assistant: boolean; requesterId?: string | null; status: string }

/**
 * Whether one group-Cindy execution waits only on someone else (their computer choice or confirmation).
 * Nobody else can act on it, so it is not group activity for them: no header status, timeline
 * progress or running state that would linger while the requester is away.
 */
export function isBotGroupAssistantWaitPrivate(execution: BotGroupAssistantWaitInput, selfId: string): boolean {
  return execution.assistant && execution.status === 'needs_input' && execution.requesterId !== selfId;
}

/**
 * The requester's own group-Cindy request held for a computer choice. A member with no computer chosen
 * in this group cannot have had it claimed, so its waiting execution is exactly that hold.
 */
export function isBotGroupAssistantDeviceWait(execution: BotGroupAssistantWaitInput, selfId: string, assistantDeviceId: string | null | undefined): boolean {
  return execution.assistant && execution.status === 'needs_input' && execution.requesterId === selfId && !assistantDeviceId;
}

export interface BotGroupAssistantDeviceWait {
  executionId: string;
  sourceMessageId: string;
  /** The request in one line for the requester's own card; empty when its source is unavailable. */
  requestText: string;
}

export function groupAssistantNoticeCode(reason: 'unbound' | 'offline' | undefined): BotGroupCapabilityNoticeCode {
  if (reason === 'unbound') return 'GROUP_ASSISTANT_DEVICE_REQUIRED';
  return reason === 'offline' ? 'GROUP_ASSISTANT_DEVICE_OFFLINE' : 'GROUP_ASSISTANT_UNAVAILABLE';
}

/**
 * Chat Servers that predate per-member binding send `executor_unavailable` without a `reason`.
 * The room's own binding is then authoritative: with no computer bound, choosing one is the only
 * way forward, so the notice must offer the computer choice instead of claiming none is online.
 * `undefined` means the caller has no room state; keep the server's verdict then.
 */
export function groupAssistantNoticeReason(
  notice: { reason?: 'unbound' | 'offline' },
  assistantDeviceId: string | null | undefined,
): 'unbound' | 'offline' | undefined {
  if (notice.reason) return notice.reason;
  return assistantDeviceId === null ? 'unbound' : undefined;
}

/** Public failure categories only; never transport raw Agent errors into a group. */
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

/** Executor-only redacted failure diagnostic; never uploaded to Chat Server or broadcast to other members. */
export interface BotGroupLocalFailureDiagnostic {
  stage: BotGroupFailureDiagnosticStage;
  errorCode?: string;
  httpStatus?: number;
  summary: string;
  sessionId?: string;
  recordedAt: number;
}

/** Current execution state, separate from persisted/paginated chat messages. */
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
}

/** Decode only public fields from Chat Server; legacy /executions rows also work. */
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
    ...(Number.isFinite(updatedAt) ? { updatedAt } : {}) };
}

/** Persisted local notice marker; migration carries the category as card metadata. */
export const BOT_GROUP_RUNTIME_FAILURE_PREFIX = 'cindy-runtime-error:';
export function botGroupRuntimeFailureDetail(code: BotGroupRuntimeFailureCode): string {
  return `${BOT_GROUP_RUNTIME_FAILURE_PREFIX}${code}`;
}
export function readBotGroupRuntimeFailureDetail(value: unknown): BotGroupRuntimeFailureCode | undefined {
  if (typeof value !== 'string' || !value.startsWith(BOT_GROUP_RUNTIME_FAILURE_PREFIX)) return undefined;
  const code = value.slice(BOT_GROUP_RUNTIME_FAILURE_PREFIX.length);
  return isBotGroupRuntimeFailureCode(code) ? code : undefined;
}

/** Only a server-stamped import of a system notice can supply historical failure metadata. */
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
  // Compatibility with notices imported before the metadata projection existed.
  for (const block of message.content) {
    const code = readBotGroupRuntimeFailureDetail(block.type === 'text' ? block.text : block === card ? block.fallback : undefined);
    if (code) return code;
  }
  return undefined;
}

export interface BotGroupMention {
  /** Broadcast to human members; personal AI replies retain the human's identity. */
  all: boolean;
  /** Independent companion broadcast, subject to the group's owner-controlled setting. */
  allBots?: boolean;
  botIds: string[];
}

export interface BotGroupMemberView {
  /** Present for Chat Server members; botId remains the composer mention key. */
  actorId?: string;
  role?: 'owner' | 'admin' | 'member' | 'guest';
  displayName?: string;
  nickname?: string | null;
  /** Enterprise organization name when visible to this viewer; absent on older servers or personal accounts. */
  orgName?: string | null;
  /** Leaf department name; strictly present only when the viewer belongs to the same organization. */
  department?: string | null;
  /** Full department path joined with " / "; strictly same-organization viewers only. */
  departmentPath?: string | null;
  /** True only for enterprise viewers looking at a human outside their own organization. */
  external?: boolean;
  /** True when the member's organization name should be appended to their default display name. */
  showOrgName?: boolean;
  ownerActorId?: string;
  ownerName?: string;
  isOwned?: boolean;
  /** The computer running this owned companion (its Chat Server actor home); live task cards read there. */
  homeDeviceId?: string | null;
  avatarUrl?: string | null;
  /** Explicit group-only override; null follows the account avatar. */
  groupAvatar?: string | null;
  defaultAvatarUrl?: string | null;
  guestAccess?: 'none' | 'chat' | 'tools';
  accessRevision?: number;
  actorKind?: 'human' | 'bot' | 'integration';
  /**
   * The group's own Cindy (servers with `groupAssistant`): one per group, nobody's companion. It
   * answers on the computer of whoever asks it (bot-group-chat.md「群里的 Cindy」).
   */
  assistant?: boolean;
  isSelf?: boolean;
  botId: string;
  name: string;
  avatar: string;
  avatarColor: string;
  status: BotGroupMemberStatus;
}

/** One Stop targets the same attempt before and after its queued input is claimed. */
export function botGroupStopRunEpoch(execution: { epoch?: number; status: string }): number | undefined {
  const epoch = execution.epoch;
  if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0) return undefined;
  return execution.status === 'queued' ? epoch + 1 : epoch;
}

/** Group roles never confer control of another account's execution. */
export function canStopBotGroupWork(member: Pick<BotGroupMemberView, 'assistant' | 'isOwned'> | undefined, isSelfRequested: boolean): boolean {
  return isOwnBotGroupWork(member, isSelfRequested);
}

/** Also used with older remote hosts: do not trust their legacy canStopAll flag. */
export function canStopBotGroupSpeaker(group: { serverBacked?: boolean; supportsOwnedStop?: boolean; members: BotGroupMemberView[] }, speaker: Pick<BotGroupSpeaker, 'botId' | 'executionId' | 'isSelfRequested' | 'activity'>): boolean {
  if (!group.serverBacked && !speaker.executionId) return true;
  if (group.serverBacked && group.supportsOwnedStop !== true) return false;
  // Planning runs for the requester before any companion execution exists; the organizer may be someone else's.
  if (speaker.activity === 'planning' && !speaker.executionId) return speaker.isSelfRequested === true;
  return canStopBotGroupWork(group.members.find(member => member.botId === speaker.botId), speaker.isSelfRequested === true);
}

/** A plan stop must not indirectly cancel somebody else's companion. Missing steps fail closed. */
export function canStopBotGroupPlan(plan: { creator_id: string; steps?: Array<{ botId: string; status: string }> }, selfId: string,
  canStop: (botId: string, requesterId: string) => boolean): boolean {
  return plan.creator_id === selfId && Array.isArray(plan.steps) && plan.steps.length > 0
    && plan.steps.every(step => ['done', 'skipped'].includes(step.status) || canStop(step.botId, plan.creator_id));
}

export interface BotGroupMessageView {
  /** Owner-only process reads use the existing task permission; this is only a public locator. */
  process?: BotGroupProcessRef;
  /** Server-stamped identity at send time; rebinding never rewrites history. */
  maskAttribution?: { self: ChatMaskIdentity; companion: ChatMaskIdentity; sourceMessageId: string };
  /** Server tombstone; it cannot anchor a runtime failure notice. */
  deleted?: boolean;
  isSelf?: boolean;
  threadRootId?: string | null;
  replyCount?: number;
  /** 引用回复: the earlier main-timeline message this one quotes; not a Thread parent. */
  quote?: BotGroupQuoteView;
  /** An independent task this teammate started from the group (bot-group-chat.md §10). */
  task?: BotGroupTaskCardView;
  /**
   * An ordinary task this teammate opened from the group, as its card last said (revision 2).
   * `openable`: this account owns the teammate, so it may open the task itself; `here`: the task
   * runs on this computer (otherwise it opens through the same-account remote path).
   */
  liveTask?: BotGroupLiveTaskView & { openable?: boolean; here?: boolean };
  reactions?: Array<{ emoji: string; count: number; me: boolean }>;
  id: string;
  sequence: number;
  /** Stable decimal server position; presentation indices can change when history is loaded. */
  serverSequence?: string;
  kind: BotGroupMessageKind;
  authorKind: BotGroupAuthorKind;
  authorBotId: string | null;
  /** Name snapshot taken when the message was written. */
  authorName: string;
  content: string;
  mentions: BotGroupMention;
  noticeCode: BotGroupNoticeCode | null;
  /** Localized cause and remedy for a failed execution; raw diagnostics stay on the executor. */
  runtimeFailureCode?: BotGroupRuntimeFailureCode;
  runtimeFailureReason?: BotGroupRuntimeFailureReason;
  /** Executor-only redacted diagnostic attached on this machine; absent for other members/devices. */
  runtimeFailureDiagnostic?: BotGroupLocalFailureDiagnostic;
  capabilityNoticeCode?: BotGroupCapabilityNoticeCode;
  canChooseAssistantDevice?: true;
  /** The plan this message belongs to: the 安排卡, a step hand-off or the plan's end. */
  planId: string | null;
  /** Step hand-off files, relative to the plan's work directory (POSIX separators). */
  files: string[];
  /** What the user attached to this message (images, files, videos). */
  attachments: BotGroupAttachment[];
  createdAt: number;
  /** Thread roots only: the newest replies, shown in the main chat without opening the thread. */
  threadPreview?: BotGroupThreadPreview;
  /**
   * Thread roots only: replies from others since this reader last opened the Thread, by the
   * server's read state. Omitted when the server keeps no read state (older servers).
   */
  threadUnread?: BotGroupThreadUnread;
  /** A main-chat message that re-posts an existing thread reply by reference. */
  threadShare?: BotGroupThreadShareView;
  /**
   * Your own message in a group whose server reports read receipts: another member (a person, or a teammate whose computer took the execution up) has
   * read it (the double check). Omitted otherwise; never set on other people's messages.
   */
  readByOthers?: boolean;
}

/** Unread replies of one Thread; `mentioned` when one of them names this reader. */
export interface BotGroupThreadUnread {
  count: number;
  mentioned: boolean;
  /** Sequence of the newest unread reply; tells a new reply apart from the same ones counted again. */
  latest?: number;
}

/** One responder in a Thread summary's avatar stack. */
export interface BotGroupThreadResponder {
  id: string;
  authorBotId: string | null;
  authorName: string;
}

/** Latest message in a Thread that explicitly mentioned this reader (persists after read). */
export interface BotGroupThreadMentionSummary {
  messageId: string;
  authorName: string;
  text: string;
  createdAt: number;
}

/**
 * One Thread of the group for the in-chat 话题 list (bot-group-chat.md §10「话题未读与提示」).
 * Root text and author come from the server's copy; empty while that copy is still being read.
 */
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
  rootAuthorName: string;
  rootAuthorBotId: string | null;
  rootText: string;
  /** Content type of a non-text root message (task card, media, share, card) for compact list labels. */
  rootKind?: BotGroupThreadRootKind;
  rootCreatedAt?: number;
  replyCount: number;
  unread: BotGroupThreadUnread;
  /** The reader chose to follow it; absent when the server keeps no read state. */
  following?: boolean;
  /** The reader started this Thread or posted a reply (including personal AI stand-in). */
  participated?: boolean;
  /** Someone mentioned this reader in the root or a reply (persists after reading). */
  mentionedMe?: boolean;
  /** Newest message that mentioned this reader, for direct jump from the @me view. */
  lastMention?: BotGroupThreadMentionSummary | null;
  /** Up to 3 distinct recent responders for the compact avatar stack. */
  responders?: BotGroupThreadResponder[];
  /** GitHub/GitLab PR/MR and Issue references found in this thread, newest-first. */
  refs?: BotGroupThreadCodeRef[];
  /** Authoritative server sequence of the newest reply when loaded from `/threads`. */
  lastReplySeq?: string;
  lastReply: { authorName: string; text: string; createdAt: number } | null;
}

const DECIMAL_SEQ = /^\d+$/;

/**
 * Compact fingerprint of this reader's thread read/follow positions (excluding the main timeline).
 * Changes whenever any thread read cursor or follow flag moves on any device, even if that thread's
 * replies slid outside the latest 100-message snapshot window.
 */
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

/**
 * Compact fingerprint of out-of-window historical message mutations and deleted thread root IDs.
 * Lets server-indexed thread search invalidate on historical edits and evict deleted paginated roots
 * without firing refreshes on live main-chat streaming edits inside the 100-message window.
 */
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

/** Cursor for reply deletions / out-of-window historical edits encoded in `threadMutationSignature`. */
export function botGroupThreadTailMutationCursor(signature: string | undefined): string {
  if (!signature) return '';
  const hashIdx = signature.indexOf('#');
  const head = hashIdx >= 0 ? signature.slice(0, hashIdx) : signature;
  const colonIdx = head.indexOf(':');
  return colonIdx >= 0 ? head.slice(colonIdx + 1) : '';
}

/** Lowercased deleted thread root IDs encoded in `threadMutationSignature`. */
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

/**
 * Merge a freshly fetched head page of server-indexed threads with already-loaded older pages
 * (or an in-flight first "Load more" boundary) so live updates never discard paginated history,
 * drop pushed-down boundary items, or rewind `nextBefore`. If more than one full page became active
 * between refreshes (a gap between `fresh.nextBefore` and previously loaded items), resets pagination
 * to `fresh` instead of keeping an unreachable gap behind the old cursor.
 */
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
    /** Lowercased or raw rootIds newly followed in `mine` scope since the previous page was loaded. */
    newlyFollowedRootIds?: ReadonlySet<string>;
    /** Force pagination reset (e.g. active server search where edits can add/remove matches below head). */
    resetPagination?: boolean;
    /** Read state at the previous and current head reads, for validating retained aggregates. */
    threadReadChange?: { before: string | undefined; after: string | undefined };
    /** Deleted thread root IDs to evict from preserved older pages (and any racing head page). */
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
    ? fresh.threads.filter(item => !deletedLower.has(item.rootId.toLowerCase()))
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
  // If fresh head ends strictly above every previously loaded item (or has no seq/rootId overlap),
  // intervening threads may have become active between refreshes; reset pagination to avoid skipping them.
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
      // A previously loaded head-window thread vanished from `fresh.threads` (e.g. its newest reply was
      // deleted so its activity seq fell below `freshBoundary`). Reset pagination rather than keeping
      // a stale tail/cursor that could hide the demoted thread behind `hasMore: false`.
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

/**
 * Fingerprint of live snapshot thread summaries used to invalidate the server-indexed thread list.
 * Includes reply text and extracted code refs so in-place edits (e.g. changing a PR/Issue URL
 * without changing replyCount or createdAt) still trigger a coalesced head refresh.
 */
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

/** Mention-read suffix (`#id1,id2`) from `threadReadSignature`, or empty string when absent. */
function botGroupMentionReadSignature(signature: string | undefined): string {
  if (!signature) return '';
  const hashIdx = signature.indexOf('#');
  return hashIdx >= 0 ? signature.slice(hashIdx + 1) : '';
}

/** Lowercased thread root IDs currently marked `following: true` in `threadReadSignature`. */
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
  // unread.latest can precede lastReplySeq when the newest reply is the reader's own.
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

  // An in-flight page may contain a stale row whose root is still unknown.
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

/**
 * Overlay fresher live snapshot summaries onto server-indexed thread rows without letting a
 * 100-message window truncate historical unread counts or older code refs. Reconciles retained
 * paginated rows against authoritative read and follow state (`threadReadSignature`) so cross-device
 * reads and unfollows apply immediately without refetching older pages.
 */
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
    const live = liveById.get(item.rootId);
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
    // Live threadSummaries only inspect the newest 100-message snapshot window; never let a
    // window-truncated 0 wipe out a non-zero server unread count unless authoritative read state
    // already covers the thread's newest reply sequence.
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
      if (seen.has(live.rootId) || deletedRootIds.has(live.rootId.toLowerCase())) continue;
      if (filter === 'mine' && !(live.participated || live.mentionedMe || live.following || live.unread.mentioned)) continue;
      merged.unshift(live);
    }
  }
  return merged;
}

/** Spoken summaries and distinct responders have independent limits. */
export const BOT_GROUP_THREAD_PREVIEW_REPLIES = 2;
export const BOT_GROUP_THREAD_PREVIEW_RESPONDERS = 3;

/**
 * Main-chat share of a thread reply. The card stores only the two IDs; clients resolve the
 * author, text and files from the server's copy of the reply, so a card cannot put words
 * in someone else's name. `fallback` keeps older clients readable.
 */
export const BOT_GROUP_THREAD_SHARE_NAMESPACE = 'cindy.thread-share';
const THREAD_SHARE_REVISION = 1;
const THREAD_SHARE_FALLBACK_TEXT_MAX = 280;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One share per person and reply: retries and repeats replay the same server operation. */
export function botGroupThreadShareOperationId(messageId: string): string {
  return `thread-share:${messageId}`;
}

export function buildBotGroupThreadShareCard(input: { messageId: string; threadRootId: string; authorName: string; text: string }) {
  const text = input.text.replace(/\s+/g, ' ').trim();
  let clipped = text;
  if (text.length > THREAD_SHARE_FALLBACK_TEXT_MAX) {
    let end = THREAD_SHARE_FALLBACK_TEXT_MAX;
    // Never split a surrogate pair (emoji and other astral characters are two UTF-16 units).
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
  // A share lives in the main chat; a card copied into a thread is just content.
  if (message.deleted === true || (message.threadRootId !== null && message.threadRootId !== undefined)) return null;
  // Classify the whole message, not a block: hiding mixed content would disagree with Agent history.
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
  /** Plain text; empty when the reply only carries attachments. */
  text: string;
  /** Names only: a preview never downloads the reply's files. */
  attachments: Array<{ name: string; category: BotGroupAttachmentCategory }>;
  createdAt: number;
}

export interface BotGroupThreadPreview {
  /** Chronological, newest last. */
  replies: BotGroupThreadPreviewReply[];
  /** Distinct server authors from the fetched window, oldest last-reply first. Older hosts omit this. */
  responders?: Array<Pick<BotGroupThreadPreviewReply, 'id' | 'authorKind' | 'authorBotId' | 'authorName'>>;
}

/**
 * The reply a main-chat share points at. Everything except the IDs is read from the
 * server's current copy of that reply, never from what the sharer's card claims.
 */
export interface BotGroupThreadShareView {
  messageId: string;
  /** The thread the reply stays in; sharing never moves it. */
  threadRootId: string;
  /**
   * `loading`: the reply is still being read. `unavailable`: deleted, outside this reader's
   * history, or not a reply in `threadRootId`. Neither shows the card's fallback text.
   */
  status: 'available' | 'loading' | 'unavailable';
  authorKind: BotGroupAuthorKind;
  authorBotId: string | null;
  authorName: string;
  /** The sharer wrote the reply themselves (sent to the thread and the main chat). */
  sharedByAuthor: boolean;
  /** Original reply's targets, paired with its content. Older projections omit this. */
  mentions?: BotGroupMention;
  content: string;
  attachments: BotGroupAttachment[];
  createdAt: number | null;
  edited: boolean;
  /** The same thread summary shown under a thread root in the main timeline. */
  replyCount?: number;
  threadPreview?: BotGroupThreadPreview;
  threadUnread?: BotGroupThreadUnread;
  /** Cache version this view was checked at; compare with `BotGroupDetail.threadShareVersion`. */
  version?: number;
}

export type BotGroupAttachmentCategory = 'image' | 'pdf' | 'text' | 'office' | 'file';

/**
 * An attachment as a composer hands it over, in the same serialized shape as a task
 * message attachment. On this computer `path` is the local file (a pasted image has a
 * placeholder) and an image carries its `cindy-media://` `url`; a phone sends its upload
 * reference in `path` (and `url` for an image).
 */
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
  /** The image carries the user's drawn annotations (same meaning as in task messages). */
  annotated?: boolean;
}

/** An attachment kept with a group message. */
export interface BotGroupAttachment {
  id: string;
  name: string;
  category: BotGroupAttachmentCategory;
  mimeType: string;
  size: number;
  /** Images: the `cindy-media://` address; controllers read it through remote media. */
  url: string | null;
  /** The file on this computer; always null in a controller's copy. */
  path: string | null;
  annotated?: boolean;
  /**
   * A server attachment whose bytes are not on this computer yet: `loading` until the
   * download settles, `unavailable` after it failed (a later read retries). `url` and
   * `path` are null and only `id` and `name` are known. Absent once the file is here.
   */
  state?: 'loading' | 'unavailable';
}

/**
 * `proposed` waits for 开始; `running` has a step in progress; `waiting` stopped after a
 * step (done → 继续, failed → 重试); `done`, `stopped`, `dismissed` and `superseded` are final.
 */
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
  /** Owner-scoped control, independent of the group's management role. */
  canStop?: boolean;
  position: number;
  botId: string;
  /** Name snapshot; the Bot may have been renamed or removed since. */
  botName: string;
  task: string;
  status: BotGroupPlanStepStatus;
  /** The step's latest hand-off message (a redo replaces it); absent where the host does not report it. */
  resultMessageId?: string | null;
  /** Current server attempt, absent on older servers and completed turns. */
  executionId?: string;
  executionStatus?: string;
}

export interface BotGroupPlanView {
  id: string;
  /** Direct Chat Server snapshot revision; absent on legacy computer projections. */
  revision?: number;
  status: BotGroupPlanStatus;
  organizerBotId: string;
  organizerName: string;
  steps: BotGroupPlanStepView[];
  /** Step that is running, being redone, or last finished / failed; null before 开始. */
  currentStep: number | null;
  /** Absolute work directory once started; git plans run in their own worktree. */
  workDir: string | null;
  branch: string | null;
  /** Server groups: `talk` queues teammates answering in turn (the first five go on by themselves); `work` divides work into steps. */
  kind?: 'talk' | 'work';
  /** Server groups: the viewer may manage the arrangement (creator, owner or admin). */
  canManage?: boolean;
  /** Stopping additionally requires ownership of all unfinished work. */
  canStop?: boolean;
  /** Server supports marking future talk turns skipped; absent on older hosts. */
  supportsPendingSkip?: boolean;
  /** Server groups: what the viewer sends without naming anyone goes to the step under way (creator, or a human owner/admin). */
  canAdd?: boolean;
  /**
   * Server 分工: this computer starts the next step once one is done, instead of waiting for 继续.
   * A choice of the computer that made it, not shared chat state; absent where unsupported.
   */
  autoContinue?: boolean;
  /** Remote host can change its local handoff setting for this open work plan. Absent on older hosts. */
  canSetAutoContinue?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface BotGroupOpenPlanSummary {
  id: string;
  status: BotGroupPlanStatus;
  currentStep: number | null;
  stepCount: number;
  /** Bot of the current step (running, being redone, or last finished / failed). */
  currentBotName: string | null;
  currentStepStatus: BotGroupPlanStepStatus | null;
  /** Server groups: a queue of teammates answering in turn (`talk`) or a division of work. */
  kind?: 'talk' | 'work';
}

export function isBotGroupPlanOpen(status: BotGroupPlanStatus): boolean {
  return status === 'proposed' || status === 'running' || status === 'waiting';
}

export interface BotGroupLastMessage {
  /** Optional on older hosts. Identifies the previewed message, not a quoted/shared source. */
  messageId?: string;
  /** The previewed message belongs to this topic; absent/null means the main chat. */
  threadRootId?: string | null;
  isSelf?: boolean;
  authorKind: BotGroupAuthorKind;
  authorName: string;
  /** Optional for older hosts; localize system notices in the reader's language. */
  noticeCode?: BotGroupNoticeCode | null;
  preview: string;
  createdAt: number;
  /** The latest message re-posts a thread reply; `preview` is then empty, never the card's text. */
  threadShare?: boolean;
  /** The latest message is a teammate's task card; `preview` is its title, shown as 「[任务] 标题」. */
  task?: boolean;
}

/** `reply`: answering in the chat; `planning`: the organizer is working out a plan; `step`: doing a plan step. */
export type BotGroupSpeakerActivity = 'reply' | 'planning' | 'step';

export interface BotGroupSpeaker {
  botId: string;
  sourceMessageId?: string;
  /** null is the main timeline; absent with a source ID means ownership is unresolved. */
  threadRootId?: string | null;
  /** Server execution identity: match the same work on its owning computer, never a bot's main chat. */
  executionId?: string;
  /** Exact persisted input locator from the execution host; absent on older hosts. */
  inputClientId?: string;
  /** Stable history position (e.g. server enqueue time), independent of elapsed work. */
  timelineAt?: number;
  /** Authenticated projection of requester identity; absence on old hosts grants no control. */
  isSelfRequested?: boolean;
  /** Public requester name for this execution of the group's Cindy. */
  requesterName?: string;
  startedAt?: number;
  stopping?: boolean;
  executionStatus?: 'queued' | 'running' | 'needs_input' | 'stopping';
  /** Hidden group lane or 分工 Session of the speaking Bot, for pending permission/question UI. */
  sessionId: string | null;
  activity: BotGroupSpeakerActivity;
  /**
   * The group's Cindy, for the member who asked: which of their computers runs the turn, in which
   * task (`sessionId`) and with which model. Absent until that computer has reported it.
   */
  executor?: { deviceId: string; sessionId?: string; model?: string; here?: boolean };
}

export interface BotGroupRoundView {
  status: 'idle' | 'running';
  /** Bots currently taking their turn; several while a circle thinks in parallel. */
  speakers: BotGroupSpeaker[];
  /** True when the latest round ended naturally and may be continued. */
  canContinue: boolean;
  /** Server groups: another account's work is also active and remains running when you stop yours. */
  othersActive?: boolean;
  /** This account has work it owns and can stop. Absent on older hosts. */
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
  /** Server supports paginated, server-filtered group thread index (`GET /conversations/:id/threads`). */
  supportsGroupThreadIndex?: boolean;
  /** Execution snapshot already included by server-backed group summaries; absent on older hosts. */
  round?: BotGroupRoundView;
  /** Manager-controlled friend invitations; absent on old servers/hosts. */
  supportsMemberInvites?: boolean;
  allowMemberInvites?: boolean;
  /** Manager-controlled @everyone permission (default false); absent on old servers/hosts. */
  supportsMemberMentionAll?: boolean;
  allowMemberMentionAll?: boolean;
  /** Owner-controlled companion broadcast; absent on old servers/hosts. */
  supportsMentionAudiences?: boolean;
  allowMentionAllBots?: boolean;
  /** Public roster state, optional for older hosts. */
  teammateActivity?: { phase: string };
  /** Explicit direct-message landing; group management remains unavailable. */
  conversationKind?: 'direct' | 'group';
  serverBacked?: boolean;
  /** Authoritative unread window for this account, including followed thread replies. */
  serverUnread?: { count: number; mentioned: boolean };
  /** Explicit server capabilities; absent on old servers/hosts. */
  supportsDissolve?: boolean;
  /** Upgraded host forwards leave explicitly; absent on old compatibility hosts. */
  supportsGroupLeave?: boolean;
  /** Host can let an owner withdraw their own companion without group management privileges. */
  supportsOwnBotRemoval?: boolean;
  supportsListRemoval?: boolean;
  supportsMemberAvatar?: boolean;
  assistantDeviceId?: string | null;
  assistantComputers?: Array<{ id: string; name: string }>;
  /** This computer's own device ID on Chat Server (`me.deviceId`); absent on older hosts and direct phone reads. */
  assistantSelfDeviceId?: string | null;
  /** This member's own group-Cindy requests waiting for a computer; shown only to them. Absent on older hosts. */
  assistantDeviceWaits?: BotGroupAssistantDeviceWait[];
  supportsNotificationSettings?: boolean;
  notificationMode?: ChatGroupNotificationMode;
  /** True when the effective mode is inherited rather than saved. Absent on older hosts. */
  notificationModeInherited?: boolean;
  dissolvedAt?: string | null;
  archived?: boolean;
  migrationPending?: boolean;
  canInvite?: boolean;
  /** The group's live public address (`<shareBaseUrl>/g/<address>`); every member may share it. Absent on older hosts and servers. */
  publicAddress?: string;
  /** Legacy wire field; new hosts always return false and new clients ignore it. */
  canStopAll?: boolean;
  /** Host enforces companion ownership / public Cindy requester isolation, including legacy scopes. */
  supportsOwnedStop?: boolean;
  /** Legacy scope capability, retained for wire compatibility; use supportsOwnedStop for controls. */
  supportsScopedStop?: boolean;
  /**
   * Server groups whose server gives each request one teammate (the lead when nobody is named)
   * and arranges turns itself; no speaking modes (bot-group-chat.md §4).
   */
  singleSpeaker?: boolean;
  /** Ordinary group messages start independent replies, including while a legacy plan is open. */
  independentReplies?: boolean;
  /** A single-speaker group whose computer arranges 「安排分工」 (older computers answered it as a queue). */
  supportsDivision?: boolean;
  selfActorId?: string;
  topic?: string;
  description?: string;
  revision?: number;
  id: string;
  name: string;
  /** Owning enterprise organization name for org-created groups; absent for personal groups or older servers. */
  orgName?: string | null;
  /** True only for enterprise viewers when the group belongs to another org/personal or contains external humans. */
  external?: boolean;
  replyMode: BotGroupReplyMode;
  speakingMode: BotGroupSpeakingMode;
  members: BotGroupMemberView[];
  /** Effective organizer (负责人): the chosen member, else the first available one. */
  organizerBotId: string | null;
  /** 项目文件夹; null means the group's own folder. */
  projectDir: string | null;
  /** `projectDir` was found from the group's repository, not chosen on this computer. */
  projectDirAuto?: boolean;
  /** The server keeps the group's shared project; absent on older servers/hosts. */
  supportsGroupProject?: boolean;
  /** The group's repository may be on GitLab, CNB or another git host, not only GitHub. */
  supportsGroupProjectGit?: boolean;
  /** The group's shared project (a GitHub repository); null when none is set. */
  project?: GroupRepository | null;
  /** The server gives each group its own Cindy (`groupAssistant`); absent on older servers/hosts. */
  supportsGroupAssistant?: boolean;
  /** The group's Cindy is on (group management 「群里的 Cindy」); only with `supportsGroupAssistant`. */
  assistantEnabled?: boolean;
  /**
   * Server groups: 分工 you start here go on to the next step by themselves instead of waiting
   * for 继续 (§7.4). Kept on this computer like the project folder; absent where unsupported.
   */
  autoContinue?: boolean;
  lastMessage: BotGroupLastMessage | null;
  /** Latest visible incoming message (Bot or another human), excluding self and runtime activity. Older hosts omit it. */
  lastReplyAt?: number;
  /**
   * ISO `createdAt` of the newest (up to 99) messages from someone else — Bots and other people,
   * not this account, notices, round/plan endings or system events — oldest first. Derived from
   * the messages the host already read. Older hosts omit it.
   */
  incomingMessageTimes?: string[];
  speakingBotIds: string[];
  /** The organizer while it works out a plan (sidebar 「正在安排」). */
  planningBotId: string | null;
  /** The group's open plan, if any (sidebar preview). */
  openPlan: BotGroupOpenPlanSummary | null;
  createdAt: number;
  updatedAt: number;
}

export interface BotGroupDetail extends BotGroupSummary {
  /** Timeline is readable. Retry incomplete execution or plan information at this deadline. */
  metadataRetryAt?: number;
  /** Durable cache generation. A changed value discards pages from a previous history/permission boundary. */
  historyRevision?: string;
  /** Current authorized versions of already displayed messages, including deletion tombstones. */
  messageUpdates?: BotGroupMessageView[];
  /** Room-wide; bumped when a reset skipped realtime events or the chat runtime was recreated, so every message's reactors count as changed. */
  reactionRevision?: number;
  /** Per message id; bumped by realtime reaction changes, so a same-count change of who reacted is noticed. */
  reactionRevisions?: Record<string, number>;
  /** Oldest first. */
  messages: BotGroupMessageView[];
  /**
   * The server reports who has read a message (bot-group-chat.md「消息已读」): own messages show
   * a single or double check, and the read list can be opened. Not `supportsReadReceipts`, which is
   * about a phone reporting its own reading through this computer.
   */
  supportsMessageReaders?: boolean;
  /** Authorized current failures, independent of message pagination. Local/older hosts omit this. */
  executionFailures?: BotGroupExecutionFailureView[];
  /** Current state of shares the reader listed in `shownShares`, keyed by the share's message ID. */
  threadShareUpdates?: Record<string, BotGroupThreadShareView>;
  /** Raised by every edit, deletion or reset; an older share view may no longer be true. */
  threadShareVersion?: number;
  hasMoreBefore: boolean;
  /** Oldest sequence in the server page when notices were hidden, even if no visible rows remain. */
  forwardCursor?: string | null;
  pageOldestSequence?: number;
  /** Newest sequence in that same page, for detecting gaps on refresh. */
  pageNewestSequence?: number;
  round: BotGroupRoundView;
  /** Plans referenced by the loaded messages, plus the open plan. */
  plans: BotGroupPlanView[];
  /**
   * Threads with replies across the snapshot, read history and retained room cache,
   * unread ones first. Omitted by local groups, older hosts and servers without read state.
   */
  threads?: BotGroupThreadSummary[];
  /**
   * Server-owned main timeline read cursor (`main` read_seq) for this account before this view is
   * marked read. Omitted by local groups, older hosts and servers without read state.
   */
  readSequence?: string;
  /** True while the client is tracing earlier group history or hydrating historical threads. */
  threadsSyncing?: boolean;
  /** True once historical thread discovery and summary hydration are complete and cached for this room. */
  threadsReady?: boolean;
  /** Compact fingerprint of this reader's thread read/follow state across all threads (not bounded to snapshot window). */
  threadReadSignature?: string;
  /** Compact fingerprint of out-of-window historical edits and deleted thread roots for server-indexed thread invalidation. */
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
  /** An explicit 安排分工 while a plan is running or waiting. */
  | 'PLAN_OPEN'
  /** The plan already ended, was replaced, or is in a state that does not allow the action. */
  | 'PLAN_CLOSED'
  | 'TURN_ALREADY_STARTED'
  /** The quoted message was deleted, moved out of reach or never belonged to this timeline. */
  | 'QUOTE_UNAVAILABLE'
  | 'INTERNAL';

export interface BotGroupFailure {
  ok: false;
  errorCode: BotGroupErrorCode;
  message: string;
}

export type BotGroupListResult = { ok: true; groups: BotGroupSummary[] } | (BotGroupFailure & { retryAt?: number });
export type BotGroupGetResult = { ok: true; group: BotGroupDetail } | (BotGroupFailure & { retryAt?: number });
export type BotGroupCreateResult = { ok: true; groupId: string } | BotGroupFailure;
export type BotGroupMutationResult = {
  ok: true;
  /**
   * After choosing this computer's folder (bot-group-chat.md §7.5): the GitHub repository it is a
   * checkout of. `filled`: the group had none and now uses it; otherwise the group's differs.
   */
  folderRepository?: { repo: string; filled: boolean };
} | BotGroupFailure;
export type BotGroupSendResult = { ok: true; messageId: string } | BotGroupFailure;

export interface BotGroupCreateInput {
  name: string;
  botIds: string[];
}

export interface BotGroupUpdateInput {
  allowMemberInvites?: boolean;
  allowMemberMentionAll?: boolean;
  allowMentionAllBots?: boolean;
  groupId: string;
  /** Optional optimistic precondition for server-backed settings. */
  expectedRevision?: number;
  name?: string;
  replyMode?: BotGroupReplyMode;
  speakingMode?: BotGroupSpeakingMode;
  /** null resets to the first available member. */
  organizerBotId?: string | null;
  /** Absolute existing local directory; null uses the group's own folder. */
  projectDir?: string | null;
  /**
   * Server groups: the shared repository as typed — `owner/name` (GitHub) or a link to a GitLab,
   * CNB or other git repository (`parseGroupRepository`); null clears it.
   */
  repository?: string | null;
  /** Server groups: whether 分工 you start go on by themselves (kept on this computer). */
  autoContinue?: boolean;
}

export interface BotGroupSetMembersInput {
  groupId: string;
  /** Complete ordered member list. */
  botIds: string[];
  /** Server-backed additive invite; preserves every existing member. */
  addOnly?: boolean;
}

export interface BotGroupSendInput {
  conversationKind?: 'direct';
  groupId: string;
  text: string;
  mentions: BotGroupMention;
  /** Renderer-generated idempotency key; a repeated id returns the original message. */
  clientId: string;
  /** 「+」→ 安排分工: always ask the organizer for a plan instead of deciding. */
  division?: boolean;
  /** At most `BOT_GROUP_ATTACHMENTS_MAX`; with attachments the text may be empty. */
  attachments?: BotGroupAttachmentInput[];
  /** 引用回复 on a server group; the host reads the message itself. A quote alone is not a message. */
  quote?: BotGroupQuoteInput;
}

export interface BotGroupPlanActionInput {
  groupId: string;
  planId: string;
}

export type BotGroupPlanAction = 'start' | 'dismiss' | 'continue' | 'retry';

export interface BotGroupPlanEditInput extends BotGroupPlanActionInput {
  position: number;
  /** `skip` targets an exact unclaimed execution or a future pending position in a server discussion. */
  action: 'reassign' | 'remove' | 'skip';
  botId?: string;
  executionId?: string;
}

export interface BotGroupGetOptions {
  /** Local display snapshot only; callers separately request current server state. */
  cacheOnly?: boolean;
  conversationKind?: 'direct';
  /** Load messages with a smaller sequence (older page). */
  beforeSequence?: number;
  /** Main timeline page immediately following this exact server sequence. */
  afterSequence?: string;
  limit?: number;
  /** Reconcile execution state for real messages already displayed on older pages. */
  sourceMessageIds?: string[];
  /** Shares already shown from older pages, so edits and deletions reach them without a reload. */
  shownShares?: Array<{ id: string; messageId: string; threadRootId: string; sharerId?: string }>;
  /** Trace earlier group history in the background for the in-group Threads index. */
  includeHistoricalThreads?: boolean;
}

export type BotGroupChange = 'created' | 'updated' | 'deleted' | 'messages' | 'attachments' | 'round' | 'plan' | 'list';

export interface BotGroupChangedPayload {
  groupId: string;
  change: BotGroupChange;
  /** Authenticated message deltas can render before the slower room metadata refresh. */
  messages?: BotGroupMessageView[];
  /** Settled attachment states patched in place without triggering a full room re-read. */
  attachments?: BotGroupAttachment[];
  /** Only apply deltas to an already displayed projection of the same generation. */
  historyRevision?: string;
  /** Personal state, only emitted after an authoritative account-scoped reply/event. */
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

/**
 * Patches settled attachment downloads in place across a message list (including shared
 * thread reply cards). Returns the original array reference when nothing matched or changed.
 */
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

/** True while streamed text could still turn out to be the silence sentinel. */
export function isBotGroupNoReplyPrefix(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length === 0 || BOT_GROUP_NO_REPLY_SENTINEL.startsWith(trimmed);
}

// ---- Controllers (phones) — docs/product-rules/bot-group-chat.md §8 -------------

/**
 * Groups reach controllers through the Remote Resource protocol (collection below), not
 * dedicated channels. The host keeps every rule; controllers only render and invoke actions.
 */
export const BOT_GROUP_REMOTE_COLLECTION_ID = 'bot-groups';
export const BOT_GROUP_REMOTE_RESOURCE_KIND = 'bot-group';
/** Block primitive whose `data` is `BotGroupRemoteChatData`; only sent to controllers declaring it. */
export const BOT_GROUP_CHAT_PRIMITIVE = 'bot-group-chat';
/** Controllers declaring this primitive can render a group timeline without offering Agent execution. */
export const BOT_GROUP_READ_ONLY_PRIMITIVE = 'bot-group-chat-read-only';
export const BOT_GROUP_EXECUTION_PRIMITIVE = 'bot-group-chat-execution';
/** Collection item link to each member (`teammates` resource), in member order. */
export const BOT_GROUP_MEMBER_LINK_REL = 'member';

/**
 * Remote actions. `create` is collection-level ({ name, botIds }); the others target a group:
 * `send` ({ text, mentions, clientId, division? }), `continue`, `stop`, `update`
 * ({ name?, replyMode?, speakingMode?, organizerBotId? } — never a host path),
 * `set-members` ({ botIds }), `dissolve` ({ expectedRevision }), `leave`, `hide`, `remove-member` ({ actorId }, capability-gated), `delete`, `plan-start` / `plan-dismiss` / `plan-continue` /
 * `plan-retry` ({ planId }) and `plan-edit` ({ planId, position, action, botId? }).
 * A refused action fails with the `BotGroupErrorCode` as its message.
 */
export type BotGroupRemoteActionId =
  | 'create'
  | 'read'
  | 'set-assistant'
  | 'notifications'
  | 'assistantDevice'
  /** `{ executionId }`: end the caller's own group-Cindy request still waiting for a computer. */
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
  | 'dissolve'
  | 'leave'
  | 'hide'
  | 'plan-start'
  | 'plan-dismiss'
  | 'plan-continue'
  | 'plan-retry'
  | 'plan-auto-continue'
  | 'plan-edit';

/**
 * The group as a controller sees it. Host paths never leave the computer: `projectDir`
 * and every plan `workDir` are null, and `projectDirName` names the folder.
 */
export interface BotGroupRemoteChatData extends BotGroupDetail {
  projectDirName: string | null;
  /** Explicit false means this computer only serves group data and management; older hosts omit it. */
  supportsGroupExecution?: boolean;
  /** Host forwards a measured main-timeline read to the chat server. Older hosts omit it. */
  supportsReadReceipts?: boolean;
  /**
   * Early local group: the host keeps its read position and accepts `read` with `{ at }`
   * (host time of the newest message shown), so reading on the phone clears the computer's badge.
   */
  supportsLocalReadSync?: boolean;
  supportsPersonalMask?: boolean;
  /**
   * The computer accepts attachments on `send` (absent on older computers, which would
   * drop them). Attachment `path`s are always null here.
   */
  supportsAttachments?: boolean;
  /** Host supports removing one server actor, including a human. */
  supportsMemberRemoval?: boolean;
  /** Revision-checked settings and additive `add-member` ({ botId }) on server groups. */
  supportsSettingsManagement?: boolean;
  /** The host can route set-assistant through desktop group management. */
  supportsAssistantManagement?: boolean;
}

export const BOT_GROUP_CLIENT_ID_PREFIX = 'bot-group:';

export const BOT_GROUP_CLIENT_ID = {
  memberTurn: (groupId: string, turnId: string, botId: string) =>
    `${BOT_GROUP_CLIENT_ID_PREFIX}${groupId}:${turnId}:${botId}`,
  planStep: (groupId: string, planId: string, position: number, turnId: string) =>
    `${BOT_GROUP_CLIENT_ID_PREFIX}${groupId}:plan:${planId}:${position}:${turnId}`,
} as const;

/** The group's own Cindy is called Cindy in every language, with Cindy's own artwork. */
export const BOT_GROUP_ASSISTANT_NAME = 'Cindy';
export const BOT_GROUP_ASSISTANT_AVATAR = 'cindy://avatar/preset/cindy';
/**
 * A request to the group's Cindy, delivered as an ordinary visible message into this computer's
 * group task. Deliberately not a `bot-group:` ID: those mark hidden lane turns and private replies.
 */
export const botGroupAssistantClientId = (executionId: string, epoch: number) => `group-cindy:${executionId}:${epoch}`;
/**
 * The owner's words from a task card's Thread, delivered into the card's task (an ordinary visible
 * task). Not a `bot-group:` ID either: the reply is the task's own and its end notifies as usual.
 */
export const botGroupCardTaskClientId = (executionId: string, epoch: number) => `group-task:${executionId}:${epoch}`;
/** A group execution answered by a turn of an ordinary task (the group's Cindy task or a task card's task). */
export function isBotGroupInTaskClientId(clientId: string | null | undefined): boolean {
  return typeof clientId === 'string' && (clientId.startsWith('group-cindy:') || clientId.startsWith('group-task:'));
}

export function isBotGroupClientId(clientId: string | null | undefined): boolean {
  return typeof clientId === 'string' && clientId.startsWith(BOT_GROUP_CLIENT_ID_PREFIX);
}

/** The server chooses the grant. Different grants never reuse private model context. */
export type ChatLaneGuestPolicy = 'ro' | 'auto' | 'full';
export interface ChatLaneAccess {
  mode: 'owner' | 'chat' | 'tools';
  revision: number;
  maskOwnerId?: string;
  /** Host-local guest permission policy for non-mask tools lanes; isolates distinct tiers into separate histories. */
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

/** Parse the host-local guest policy segment (`:policy:ro|auto|full`) of a non-mask group tools lane. */
export function groupLaneGuestPolicy(routeKey: string | null | undefined): ChatLaneGuestPolicy | null {
  const match = typeof routeKey === 'string'
    ? /^group:[^:]+:access:tools:[1-9][0-9]*:policy:(ro|auto|full)(?::(?:plan|thread|talk):[^:]+|:personal-digest)?$/.exec(routeKey)
    : null;
  return match ? (match[1] as ChatLaneGuestPolicy) : null;
}

/** True when a group lane is explicitly scoped to read-only bound-project access for non-owner group members. */
export function isReadOnlyProjectGroupLane(routeKey: string | null | undefined): boolean {
  return groupLaneGuestPolicy(routeKey) === 'ro';
}

/** Only an explicit member mask or an owner-configured local guest policy can use a tools grant in a group. */
export function groupLaneUsesChatWorkspace(routeKey: string): boolean {
  return isChatOnlyGroupLane(routeKey) || /^group:[^:]+:access:tools:[1-9][0-9]*(?::(?:plan|thread|talk):[^:]+|:personal-digest)?$/.test(routeKey);
}

/**
 * A queue's own lane (bot-group-chat.md §7.0): one hidden Session per queue, grant and teammate,
 * so each turn reads only its card. It talks in the group lane's place, never a project folder.
 */
export function chatGroupTalkRouteKey(groupId: string, access: ChatLaneAccess, planId: string): string {
  return `${chatGroupLaneRouteKey(groupId, access)}:talk:${planId}`;
}

/**
 * A Thread's own lane: one hidden Session per Thread, grant and teammate, so a Thread
 * keeps its own short context apart from the main group and other Threads (bot-group-chat.md §3).
 */
export function chatGroupThreadRouteKey(groupId: string, access: ChatLaneAccess, threadRootId: string): string {
  return `${chatGroupLaneRouteKey(groupId, access)}:thread:${threadRootId}`;
}

/** Group and Thread root of a Thread lane route key, or null for other routes. */
export function parseBotGroupThreadRouteKey(routeKey: string | null | undefined): { groupId: string; threadRootId: string } | null {
  const match = typeof routeKey === 'string' ? /^group:([^:]+):access:(?:owner|tools|chat):[1-9][0-9]*(?::mask:[^:]+|:policy:(?:ro|auto|full))?:thread:([^:]+)$/.exec(routeKey) : null;
  return match ? { groupId: match[1]!, threadRootId: match[2]! } : null;
}

/** The group lane a Thread or queue lane belongs to; both work in the same place as their group lane. */
export function groupLaneOfRouteKey(routeKey: string): string {
  return routeKey.replace(/:(?:(?:thread|talk):[^:]+|personal-digest)$/, '');
}

export function botGroupLaneRouteKey(groupId: string): string {
  return `group:${groupId}`;
}

/** 分工 Session of one Bot for one plan; shares the lane's `role = 'group'`. */
export function botGroupPlanRouteKey(groupId: string, planId: string): string {
  return `${botGroupPlanRouteKeyPrefix(groupId)}${planId}`;
}

export function botGroupPlanRouteKeyPrefix(groupId: string): string {
  return `group:${groupId}:plan:`;
}

/** Group id of any lane or 分工 Session route key (`group:<groupId>…`), or null for other routes. */
export function parseBotGroupIdFromRouteKey(routeKey: string | null | undefined): string | null {
  const match = typeof routeKey === 'string' ? /^group:([^:]+)(?::|$)/.exec(routeKey) : null;
  return match ? match[1]! : null;
}

/** Plan id of a 分工 Session route key, or null for lanes and other routes. */
export function parseBotGroupPlanRouteKey(routeKey: string | null | undefined): { groupId: string; planId: string } | null {
  const match = typeof routeKey === 'string' ? /^group:([^:]+)(?::access:(?:owner|tools|chat):[1-9][0-9]*(?::mask:[^:]+|:policy:(?:ro|auto|full))?)?:plan:([^:]+)$/.exec(routeKey) : null;
  return match ? { groupId: match[1]!, planId: match[2]! } : null;
}


/** Named, credential-free Desktop chat capabilities. Older/local-only hosts omit them. */
export type ChatServerResult<T> = ({ ok: true } & T) | { ok: false; errorCode: string; retryAt?: number };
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
/** One current group message read by ID, without changing any read position. */
export interface ChatMaskOriginal {
  messageId: string; authorName: string; text: string; deleted: boolean;
}
/** One reacting actor. `name` is null when the group has no member record for it. */
export interface ChatReactor { actorId: string; name: string | null; isSelf: boolean; formerMember: boolean }
/** One member on a message's read list; `readAt` is null when the server knows the read but not its time. */
export interface BotGroupMessageReader { actorId: string; name: string | null; readAt: number | null; formerMember: boolean }
/** Who has read one message of a group (bot-group-chat.md「消息已读」). Only the readers are listed, never who has not. */
export interface BotGroupMessageReaders {
  messageId: string;
  /** Members other than the author who can see the message: people and teammates. */
  eligibleCount: number;
  /** How many of them have read it; matches `readers` when the list is given. */
  readCount: number;
  /** False in a very large group: only the two counts are given and `readers` is empty. */
  listed: boolean;
  /** In the order the server gives (who read first); a read without a time comes last. */
  readers: BotGroupMessageReader[];
}
export interface ChatInvitePreview {
  groupId: string; name: string; expiresAt: string | null; joined: boolean;
  /** Who created a personal invitation link; absent for a group's public address. */
  inviterName?: string;
  /** Omitted by old servers, whose links remain dated and single-use. */
  reusable?: boolean;
  /** Set when the link is the group's own public address (`<shareBaseUrl>/g/<address>`) rather than someone's invitation. */
  publicAddress?: string;
}
export type ChatGroupAction =
  | { type: 'read'; messageId: string; conversationKind?: 'direct' }
  | { type: 'assistantDevice'; deviceId: string }
  /** End this account's own group-Cindy request that is still waiting for a computer. */
  | { type: 'cancelAssistantDeviceWait'; executionId: string }
  | { type: 'notifications'; mode: ChatGroupNotificationMode }
  | { type: 'update'; name: string; topic: string; description: string; expectedRevision: number; responseMode?: BotGroupReplyMode; speakingMode?: BotGroupSpeakingMode; allowMentionAllBots?: boolean; allowMemberMentionAll?: boolean; allowMemberInvites?: boolean; assistant?: boolean }
  | { type: 'nickname'; actorId: string; nickname: string | null }
  | { type: 'avatar'; actorId: string; avatar: { type: 'keep' | 'reset' } | { type: 'set'; data: Uint8Array; mimeType: string } }
  | { type: 'member'; actorId: string; action: 'invite' | 'leave' | 'remove' | 'ban' | 'unban' | 'role'; role?: 'admin' | 'member' }
  | { type: 'transfer'; actorId: string }
  | { type: 'botAccess'; actorId: string; access: 'none' | 'chat' | 'tools'; expectedRevision: number }
  | { type: 'dissolve'; expectedRevision: number }
  | { type: 'hide' }
  | { type: 'archive'; archived: boolean; expectedRevision: number }
  | { type: 'retryAttachment'; mediaId: string; name?: string };
export interface ChatServerApi {
  mask?(input: { groupId: string; action?: ChatMaskAction; operationId?: string }): Promise<ChatServerResult<{ state: ChatMaskState }>>;
  mentions?(input: { groupId: string; history?: boolean; before?: string; readIds?: string[]; operationId?: string; originalId?: string }): Promise<ChatServerResult<{ mentions: ChatMaskMention[]; hasMore: boolean; original?: ChatMaskOriginal }>>;
  manage(input: { groupId: string; action: ChatGroupAction }): Promise<ChatServerResult<{ listState?: { conversationId: string; hidden: boolean; revision: number } }>>;
  /** Owned companions across devices. `botId` is the stable external id, not a local-install guarantee. */
  ownedBots(): Promise<ChatServerResult<{ bots: Array<{ actorId: string; botId?: string; name: string; avatar?: string | null; homeDeviceId?: string | null }> }>>;
  refreshProfile(): Promise<ChatServerResult<Record<never, never>>>;
  status(): Promise<{ enabled: boolean; connected: boolean; personalMask?: boolean }>;
  /**
   * `markRead` (latest page only): the reader is looking at the Thread, so its server read state
   * moves to the newest reply read here; `readBefore` is where it stood before this read.
   * `following` (latest page only) is whether the reader follows the Thread; absent when the
   * server keeps no read state.
   */
  thread(input: { groupId: string; rootId: string; before?: number; sourceMessageIds?: string[]; markRead?: boolean }): Promise<ChatServerResult<{
    root: BotGroupMessageView; replies: BotGroupMessageView[]; hasMore: boolean;
    /** Oldest sequence before filtering hidden notices. */
    pageOldestSequence?: number;
    pageNewestSequence?: number;
    /** Same room generation as the main timeline; reset before merging older pages. */
    historyRevision?: string;
    messageUpdates?: BotGroupMessageView[];
    /** Same authoritative state as the main timeline; root and replies use one projection. */
    executionFailures?: BotGroupExecutionFailureView[];
    readBefore?: number;
    following?: boolean;
  }>>;
  /**
   * Paginated, server-filtered group thread list (`capabilities.groupThreadIndex === 1`).
   */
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
  /**
   * Sets whether the reader follows a Thread (bot-group-chat.md §10「关注开关」) and answers what
   * the server saved. Only the reader's own choice ever follows a Thread.
   */
  followThread(input: { groupId: string; rootId: string; following: boolean }): Promise<ChatServerResult<{ following: boolean }>>;
  reply(input: { groupId: string; rootId: string; text: string; clientId: string; mentions: BotGroupMention; attachments?: BotGroupAttachmentInput[] }): Promise<ChatServerResult<{ messageId: string }>>;
  /**
   * Re-post a thread reply to the main chat as the current user. Repeating it for the same
   * reply returns the existing share (`alreadyShared`); it never starts a companion round.
   */
  shareToMain(input: { groupId: string; messageId: string }): Promise<ChatServerResult<{ messageId: string | null; alreadyShared: boolean }>>;
  react(input: { groupId: string; messageId: string; emoji: string; present: boolean }): Promise<ChatServerResult<Record<never, never>>>;
  /**
   * Read-only: who has read a message. Answers `GROUP_TOO_LARGE` when the group has too many
   * members to list. Only servers that report `messageReaders` answer.
   */
  readers(input: { groupId: string; messageId: string }): Promise<ChatServerResult<{ readers: BotGroupMessageReaders }>>;
  /** Read-only: who added one emoji to a message. Names use the group member projection. */
  reactors(input: { groupId: string; messageId: string; emoji: string }): Promise<ChatServerResult<{ reactors: ChatReactor[] }>>;
  /** Returns the group's public address instead of a personal link when the group has one (`publicAddress: true`; it cannot be revoked here). */
  createInvite(input: { groupId: string; clientId: string }): Promise<ChatServerResult<{ link: string; expiresAt: string | null; reusable?: boolean; publicAddress?: boolean }>>;
  revokeInvite(input: { groupId: string; link: string; clientId: string }): Promise<ChatServerResult<{ revoked: true }>>;
  previewInvite(input: { link: string }): Promise<ChatServerResult<ChatInvitePreview>>;
  acceptInvite(input: { link: string; clientId: string }): Promise<ChatServerResult<{ groupId: string }>>;
}

/**
 * A group's shared repository (bot-group-chat.md §7.5): a GitHub repository (`owner/name`, cloned
 * with Cindy's GitHub sign-in) or a repository on any other git host — GitLab, a company's own
 * GitLab, CNB (cnb.cool) — kept as its host and path and cloned with this computer's own git access.
 * The Chat Server stores the same shape (`room.project`, `groupProjectGit` for `git`).
 */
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
  // A host the standard URL parser reads differently (`999.999.999.999`, `1.2.3`) never becomes a clone URL.
  try { if (new URL(`https://${hostname}/`).hostname !== hostname) return null; } catch { return null; }
  const path = trimBoundarySlashes(rawPath).replace(/\.git$/i, '');
  const parts = path.split('/');
  if (parts.length < 2 || parts.some(part => !SEGMENT.test(part) || part === '.' || part === '..')) return null;
  if (GITHUB_HOST.test(hostname)) {
    // A page of the repository (`/tree/main`, `/pull/1`) names the repository by its first two parts.
    const repo = `${parts[0]}/${parts[1]}`;
    return GITHUB_REPO.test(repo) ? { kind: 'github', repo } : null;
  }
  return { kind: 'git', host: port ? `${hostname}:${port}` : hostname, path };
}

/**
 * What someone typed or a git remote points at: `owner/name` (GitHub), an HTTPS link
 * (`https://gitlab.example.com/group/sub/name`), an SSH address (`git@cnb.cool:org/name.git`,
 * `ssh://git@host:2222/group/name`) or `host/group/name`. Null for anything else. An SSH port is the
 * SSH port, not the web one, so it is dropped; an HTTPS port is kept.
 */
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

/** How the repository is shown and named in messages: `owner/name`, or `host/group/name`. */
export function groupRepositoryLabel(repository: GroupRepository): string {
  return repository.kind === 'github' ? repository.repo : `${repository.host}/${repository.path}`;
}

/** Equal for the same repository however it was written (case, port, scheme). */
export function groupRepositoryKey(repository: GroupRepository): string {
  return (repository.kind === 'github' ? `github.com/${repository.repo}` : `${repository.host.replace(/:[0-9]+$/, '')}/${repository.path}`).toLowerCase();
}

/** The HTTPS address a background clone uses. */
export function groupRepositoryCloneUrl(repository: GroupRepository): string {
  return repository.kind === 'github' ? `https://github.com/${repository.repo}.git` : `https://${repository.host}/${repository.path}.git`;
}

/** A stored or received value that is a group repository, else null. */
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
