import type { BotGroupGetOptions } from '@cindy/maker-shared/botGroupChat';
import {
  attachmentPlaceholder, bodyBlocks, bodyText, chatAttachmentName, chatGroupCapabilities, chatGroupPublicAddress, chatId as id, chatMediaNames, createChatGroupProjection, displayText,
  createChatGroupManagement, groupActionInput, groupCreateInput, groupMembersInput, groupUpdateInput,
  isGroupRoom, projectThreadShare, readChatActors, readChatMe, groupAssistantId, createChatIdentityCache,
  readChatMessages, readChatRooms, readChatSnapshot, type Actor, type Member, type Message, type Room, type Snapshot,
} from './chatServerGroupCore.js';
import { hostname } from 'node:os';
import { createChatWorkPolling, createWorkRequestGate, WorkRequestDeferred } from './chatWorkPolling.js';
import { BOT_GROUP_PERSONAL_REPLIES_ENABLED, botGroupStopRunEpoch, botGroupThreadMutationSignature, botGroupThreadReadSignature, canStopBotGroupPlan, patchBotGroupMessageAttachments } from '@cindy/maker-shared/botGroupChat';
import { extractPlainText } from './agentHandoff.js';
import { teammateChatActivity } from '@cindy/maker-shared/teammate-status';
import type { ChatUploadAttachment } from './chatServerMedia.js';
import { createConversationListState } from '@cindy/maker-shared/chatConversationList';
import { createChatOptimisticReadStore, type ChatOptimisticReadSendResult } from '@cindy/maker-shared/optimistic-read-state';
/** Production chat transport. The server owns messages and execution leases;
 * local group rows only supply Agent lane metadata and the upgrade source. */
import { app, net, nativeImage } from 'electron';
import { validateAvatarUpload } from '../profileEdit.js';
import { uploadPublicAsset } from '../ossPublicUpload.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { signalBotProfilesChanged, subscribeBotProfilesChanged } from './botProfilesChangedSignal.js';
import { t } from '../i18n.desktop.js';
import { readFile as readMedia } from '../cindy-media/blobStore.desktop.js';
import { getAccessToken, refresh } from '../authManager.js';
import { retryAfterDeadline } from '@cindy/auth-client';
import { parseChatInvitationShareId, parseChatInvitationToken, parseGroupPublicAddress } from '@cindy/device-link';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { existsSync, readFileSync, promises as fsp } from 'node:fs';
import { MIRROR_ATTACHMENT_MAX_BYTES } from '../companion-cloud/mirror.js';
import { isTransientGetTransportReset, performChatHttpRequest } from './chatServerTransport.js';
import { migrateLocalGroups, type ChatContentBlock } from './chatServerMigration.js';
import { CHAT_AUTH_RETRY_MS, CHAT_REFRESHABLE_ERROR_CODES, ChatResponseError, LOCAL_FILE_REFUSALS, chatErrorDiagnostic, chatGroupFailure, chatRequestCaller, chatRetryDeadline, chatRouteNonIds, detailsDiagnostic, missingGroupCode, rateLimitDeadline, retryableResponse } from './chatServerErrors.js';
import { chatInviteShareBase, createChatInviteShare, notifyChatInviteRevoked, resolveChatInviteShare } from './chatInviteShares.js';
import { createChatMedia } from './chatServerMedia.js';
import { chatServerWorkspaces } from './chatServerWorkspaces.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { onProjectCatalogChanged } from '../projectCatalogEvents.js';
import { createGroupProjectFolders } from './groupProjectFolder.js';
import { markdownPreviewText } from '../../shared/markdownPreviewText.js';
import { botGroupMentionAudience } from '@cindy/maker-shared/botGroupMentions';
import { chatMigrationReceipts } from './chatMigrationReceipts.js';
import { chatLocalHistory } from './chatLocalHistory.js';
import {
  createChatThreadIndexCache,
  THREAD_INDEX_CACHE_MAX_DELETED_ROOTS,
  THREAD_INDEX_CACHE_MAX_ENTRIES,
  THREAD_INDEX_CACHE_VERSION,
  type CachedRoomThreadIndex,
  type CachedThreadIndexEntry,
} from './chatThreadIndexCache.js';
import { createChatGroupQuote } from './chatGroupQuote.js';
import { projectChatServerPlan } from './chatGroupPlanView.js';
import { CHAT_SEND_RATE_LIMIT_FALLBACK_MS, createChatGroupSend } from './chatGroupSend.js';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { notificationPreview } from '../notificationPreview.js';
import { createChatMessageNotifications, selectChatAttentionMessage } from './chatMessageNotifications.js';
import WebSocket from 'ws';
import { z } from 'zod';
import { and, asc, eq, gt } from 'drizzle-orm';
import { getDbClient } from '../localDb/client/current.js';
import { botGroups, botProfiles, botGroupMessages, botGroupPlans, botGroupPlanSteps, botSessionLinks } from '../localDb/schema.js';
import { UI_ACTION_TRIGGER_PREFIX } from '../../shared/interruptedTurn.js';
import { untrustedJsonBlock } from '../../shared/untrustedPrompt.js';
import {
  BOT_GROUP_ATTACHMENTS_MAX, BOT_GROUP_CLIENT_ID, type BotGroupMention, type BotGroupExecutionFailureView,
  buildBotGroupThreadShareCard, botGroupThreadShareOperationId, readBotGroupThreadShareCard,
  type BotGroupThreadSummary, type BotGroupThreadUnread,
  type BotGroupDetail, type BotGroupMessageReaders, type BotGroupSpeaker, type BotGroupPlanView, type BotGroupFailure, type BotGroupMessageView, type BotGroupAttachment, type ChatServerApi,
  readBotGroupQuote,
  botGroupMessageSummaryText, readBotGroupCapabilityNotice, readBotGroupAssistantNotice,
  isBotGroupAssistantWaitPrivate, isBotGroupAssistantDeviceWait, type BotGroupAssistantDeviceWait,
} from '../../shared/botGroupChat.js';
import type { BotGroupChatService, BotGroupChatServiceDeps, BotGroupPreparedAttachments, BotGroupStepSettledEvent } from './botGroupChatService.js';
import { chatGroupManagementActor, chatGroupInvitationActor, botGroupListMessage, extractBotGroupThreadCodeRefsFromMessages, describeBotGroupThreadRootFallback } from '@cindy/maker-shared/botGroupPresentation';
import { createThreadProjection, isShareableThreadReply, threadPreviewAttachments, threadPreviewText } from './chatServerThreads.js';
import { companionSnapshot, registerCompanionHomes } from '../companion-cloud/homes.js';
import { publishCompanionActorProfile, readCompanionActorProfile } from '../companion-cloud/actorProfile.js';
import { startCompanionCloud, type CompanionCloudRuntime } from '../companion-cloud/runtime.js';
import { settleBounded, settledValues } from './chatTaskAttachments.js';
import { createChatHistory, type ChatHistory } from '@cindy/maker-shared/chat-history';
import { createOthersReadOverlay, isReadByOthers, parseReadReceiptFrame, projectMessageReaders } from '@cindy/maker-shared/chat-read-receipts';
import { readAllRoomMessages } from '../companion-cloud/room.js';
import type { ChatMaskState, ChatMaskSettings, ChatMaskMention } from '../../shared/botGroupChat.js';
import { groupRepositoryKey, groupRepositoryLabel, parseGroupRepository, readGroupRepository, type GroupRepository } from '../../shared/botGroupChat.js';
import { createChatExecutionCore, type Execution, type ServerPlan } from './chatExecutionCore.js';
import { isPermanentMediaDownloadFailure } from './chatServerMediaCore.js';
import { desktopChatExecutionPorts } from './chatExecution.desktop.js';
import { createChatServerAgentTools, type GroupMessageWriteGuard } from './chatServerAgentTools.js';
import { discussionSource } from './chatExecutionPlans.js';
import { ordinaryExecution } from './chatExecutionRequests.js';

export { ChatResponseError } from './chatServerErrors.js';

class SnapshotReadDeferred extends WorkRequestDeferred {}

interface MetadataRead<T> {
  key?: string;
  result?: Promise<T[]>;
  retryAt?: number;
}

interface DetailMetadata {
  revision: string;
  // The persistent history store validates its own pages. Legacy readers may resume
  // this one page only after a fresh authorized snapshot with the same cursor.
  page?: { query: string; messages: Message[] };
  executions: MetadataRead<Execution>;
  failures: MetadataRead<BotGroupExecutionFailureView>;
  plans: MetadataRead<ServerPlan>;
}

// Keep successful sibling reads only while recovering a partially delivered page.
async function readDetailMetadata<T>(slot: MetadataRead<T> | undefined, key: string, read: () => Promise<T[]>): Promise<T[]> {
  if (!slot) return read();
  if (slot.retryAt && Date.now() < slot.retryAt) return [];
  if (slot.key === key && slot.result) return slot.result;
  slot.key = key;
  slot.retryAt = undefined;
  const pending = read().catch(error => {
    const deadline = rateLimitDeadline(error, SNAPSHOT_RATE_LIMIT_FALLBACK_MS);
    if (slot.result === pending) {
      slot.result = undefined;
      slot.retryAt = deadline;
    }
    if (!deadline) throw error;
    return [];
  });
  slot.result = pending;
  return pending;
}
/** Fixed words of Chat routes kept in failure logs; every other segment is logged as `:id`. */
const CHAT_ROUTE_WORDS = ['conversations','media','complete','messages','plans','members','snapshot','import','actors','me','executions','conversation-list-state','preferences','changes','mentions','read','dissolve','list-state','availability','claim'];
const HISTORY_UPGRADE_RETRY_DELAYS_MS = [60_000, 120_000, 240_000, 300_000, 300_000];
function historyUpgradeRetryAt(error: unknown, failures: number): number {
  const delay = HISTORY_UPGRADE_RETRY_DELAYS_MS[Math.min(failures, HISTORY_UPGRADE_RETRY_DELAYS_MS.length) - 1]!;
  if (failures > HISTORY_UPGRADE_RETRY_DELAYS_MS.length && (
    error instanceof ChatResponseError ? !retryableResponse(error) : error instanceof Error && LOCAL_FILE_REFUSALS.has(error.message)
  )) return Infinity;
  return Math.max(Date.now() + delay, chatRetryDeadline(error));
}
function isTerminalHistoryUpgradeError(error: unknown): error is ChatResponseError {
  return error instanceof ChatResponseError && (
    (error.status === 404 && error.message === 'CONVERSATION_NOT_FOUND')
    || (error.status === 409 && ['CONVERSATION_ARCHIVED', 'CONVERSATION_DISSOLVED'].includes(error.message))
  );
}
const SNAPSHOT_RATE_LIMIT_FALLBACK_MS = 15_000;
/** A read list is served from memory this long; a receipt for the group ends it sooner. */
/** How long the positions of a snapshot are trusted while my messages in it are unread; a lost receipt is healed by reading it again. */
const OTHERS_READ_RECHECK_MS = 30_000;
const MESSAGE_READERS_TTL_MS = 60_000;
const MESSAGE_READERS_CACHE_LIMIT = 200;
const ATTACHMENT_REFRESH_COALESCE_MS = 200;
/** Threads listed in a group's 话题 list. */
const THREAD_LIST_LIMIT = 100;
const THREAD_RELEVANT_LIMIT = 200;
const THREAD_BACKFILL_PAGE_SIZE = 100;
const THREAD_BACKFILL_MAX_PAGES = 10;
const THREAD_HYDRATE_MAX_THREADS = 40;
const THREAD_BACKFILL_MAX_ROOMS = 6;
const THREAD_BACKFILL_MAX_MESSAGES_PER_ROOM = 400;
const THREAD_BACKFILL_RETRY_COOLDOWN_MS = 60_000;
/**
 * One push per change: notices for the same group inside this window (a local write and its
 * WebSocket echo, an execution and its message, several change batches) leave one broadcast at
 * the window's end, so the renderer re-reads once, after the burst. Bounded: never postponed further.
 */
const CHANGE_COALESCE_MS = 150;
/** A realtime notice of newly queued work claims it this soon instead of on the next 2s tick. */
const PROFILE_REFRESH_MS = 300_000;
/** A room snapshot reused for a send while its realtime subscription reports no change since. */
const SNAPSHOT_REUSE_MS = 30_000;
/** A sidebar summary reused while the room's change head is unchanged; names can change elsewhere. */
const SUMMARY_REUSE_MS = 60_000;
/** Sidebar summaries read at once. */
const SUMMARY_CONCURRENCY = 8;
/** Messages per group with their own reaction version; past this the group re-versions as a whole, like a reset. */
export const REACTION_REVISION_MESSAGE_LIMIT = 500;
// Room reaction versions come from one process-wide sequence, so they never repeat across chat runtimes.
let reactionRevisionSequence = 0;
/** Compatibility only: never restore a host-generated welcome left in an old input snapshot.
 * Match both the host client ID and the exact old envelope; ordinary user text is not a marker.
 */
export function isRetiredGroupWelcomeInput(item: { clientId: string; retrySourceClientId?: string; persistedContent: string }): boolean {
  const groupInput = item.clientId.startsWith('bot-group:') || item.retrySourceClientId?.startsWith('bot-group:');
  return Boolean(groupInput) && extractPlainText(item.persistedContent).startsWith(
    `${UI_ACTION_TRIGGER_PREFIX}You are participating as yourself in a Cindy group chat. The host has validated a server-issued event confirming that a real human joined this group.`);
}
/** Realtime change types that can never end or revoke an execution lease. */
const CHATTER_CHANGES = new Set(['message.created', 'message.updated', 'reaction.changed', 'pin.changed', 'read.changed']);
const attachmentName = (block: Message['content'][number]) => chatAttachmentName(block, () => t('bots.groupChat.files.untitled'));
const mediaNames = (message: Message) => chatMediaNames(message, attachmentName);
/** One server message holds this much text. */
const CHAT_MESSAGE_TEXT_MAX = 8000;
/** Splits long text into message-sized pieces, preferring a line break near the limit; '' → []. */
export function splitChatMessageText(text: string, max = CHAT_MESSAGE_TEXT_MAX): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const cut = rest.lastIndexOf('\n', max);
    let at = cut > max / 2 ? cut : max;
    // Never split a surrogate pair (emoji and other astral characters are two UTF-16 units).
    const high = rest.charCodeAt(at - 1);
    if (high >= 0xd800 && high <= 0xdbff) at -= 1;
    pieces.push(rest.slice(0, at));
    rest = rest.slice(at).replace(/^\n/, '');
  }
  if (rest) pieces.push(rest);
  return pieces;
}
export function withChatServer(local: BotGroupChatService, deps: BotGroupChatServiceDeps): BotGroupChatService {
  const endpoint = () => {
    // Explicit isolated testing remains possible; an installed app never reads it.
    const file = path.join(app.getPath('userData'), 'chat-server-dev.json');
    if (!app.isPackaged && process.env.XDT_ISOLATED === '1' && existsSync(file)) {
      return z.object({ baseUrl: z.literal('http://127.0.0.1:3018'), auth: z.literal('cindy') }).strict()
        .parse(JSON.parse(readFileSync(file, 'utf8'))).baseUrl;
    }
    return getClientEndpoint('chatApiBaseUrl');
  };
  let baseUrl = endpoint();
  let activeScope = deps.captureOwnerScope?.();
  let active = createChatServer(local, deps, { baseUrl });
  const service = () => {
    if (baseUrl !== endpoint() || (activeScope && deps.isOwnerScopeCurrent && !deps.isOwnerScopeCurrent(activeScope))) {
      active.dispose();
      baseUrl = endpoint();
      activeScope = deps.captureOwnerScope?.();
      active = createChatServer(local, deps, { baseUrl });
    }
    return active;
  };
  return {
    get chatServer() { return service().chatServer; },
    get agentTools() { return service().agentTools; },
    listGroups: (...args) => service().listGroups(...args),
    getGroup: (...args) => service().getGroup(...args),
    createGroup: (...args) => service().createGroup(...args),
    sendMessage: (...args) => service().sendMessage(...args),
    updateGroup: (...args) => service().updateGroup(...args),
    setMembers: (...args) => service().setMembers(...args),
    deleteGroup: (...args) => service().deleteGroup(...args),
    continueRound: (...args) => service().continueRound(...args),
    stopRound: (...args) => service().stopRound(...args),
    startPlan: (...args) => service().startPlan(...args),
    dismissPlan: (...args) => service().dismissPlan(...args),
    continuePlan: (...args) => service().continuePlan(...args),
    retryPlan: (...args) => service().retryPlan(...args),
    editPlanStep: (...args) => service().editPlanStep(...args),
    settleLaneTurn: (...args) => service().settleLaneTurn(...args),
    refreshPendingInteraction: local.refreshPendingInteraction,
    dispose: () => { active.dispose(); local.dispose(); },
  };
}

function createChatServer(local: BotGroupChatService, deps: BotGroupChatServiceDeps, config: { baseUrl: string }): BotGroupChatService {
  const scope = deps.captureOwnerScope?.();
  let disposed = false;
  // Demotion persisted for this owner applies before the server has answered.
  if (deps.companionCloud?.shadows) deps.companionCloud.homes.setPersistedShadows(deps.companionCloud.shadows.read());
  // What is on disk: a failed write is retried on the next publish, not taken as saved.
  let savedShadows = JSON.stringify(deps.companionCloud?.homes.persistedShadows() ?? []);
  let connected = false;
  const current = () => !disposed && (!scope || !deps.isOwnerScopeCurrent || deps.isOwnerScopeCurrent(scope));
  // A denial or reset discovered by any caller also invalidates previews in other windows.
  const displayHistory = chatLocalHistory(config.baseUrl, current, groupId => deps.onChanged?.({ groupId, change: 'messages' }, scope));
  const threadIndexCache = createChatThreadIndexCache(config.baseUrl, () => selfId, current);
  const executorId = `desktop:${randomUUID()}`;
  const workError = (error: unknown) => error instanceof ChatResponseError ? { status: error.status, retryAt: error.retryAt } : {};
  const workGate = createWorkRequestGate(workError);
  // Passive reads and history uploads share a cooldown, without blocking work claims or replies.
  const backgroundGate = createWorkRequestGate(workError);
  // An account/endpoint can ask the same snapshot through several independent callers.
  const pendingSnapshots = new Map<string, Promise<unknown>>();
  let snapshotRetryAt = 0;
  let threadListRetryAt = 0;
  const incompleteDetails = new Map<string, DetailMetadata>();
  /**
   * Newest main-chat page per room, read only when the snapshot (newest 100 messages, topic replies
   * included) holds nothing said to the group, so a busy topic cannot empty the row. Any later
   * main-chat message lands in the snapshot itself, so an entry is dropped as soon as the snapshot
   * has one again; a full group read refreshes it for free (bot-group-chat.md「群里显示什么」第 2 条).
   */
  const rowMainChat = new Map<string, { historyGeneration?: string; page: Promise<Message[]> }>();
  const mainChatForRow = (roomId: string, s: Snapshot, historyGeneration: string | undefined, read: () => Promise<Message[]>): Promise<Message[]> => {
    if (!s.messages.length || botGroupListMessage(s.messages)) { rowMainChat.delete(roomId); return Promise.resolve([]); }
    let entry = rowMainChat.get(roomId);
    if (!entry || entry.historyGeneration !== historyGeneration) {
      const page = read().catch(() => {
        if (rowMainChat.get(roomId)?.page === page) rowMainChat.delete(roomId);
        return [] as Message[];
      });
      entry = { historyGeneration, page };
      rowMainChat.set(roomId, entry);
      if (rowMainChat.size > 64) rowMainChat.delete(rowMainChat.keys().next().value!);
    }
    return entry.page;
  };
  const createWaits = new Set<() => void>();
  let actors: Actor[] = [];
  let selfId = '';
  const histories = new Map<string, ChatHistory>();
  const transcriptViews = new Map<string, { generation: string; cursor: string; messages: Awaited<ReturnType<typeof readAllRoomMessages>> }>();
  function history(reader = selfId): ChatHistory | undefined {
    if (!selfId || !deps.chatHistoryStore) return undefined;
    let value = histories.get(reader);
    if (!value) {
      value = createChatHistory({ api: route => api(route, 'GET', undefined, reader === selfId ? undefined : reader),
        store: deps.chatHistoryStore(config.baseUrl, selfId, reader, current), current, newGeneration: randomUUID, readerId: reader });
      if (connected) value.reconnect();
      histories.set(reader, value);
    }
    return value;
  }
  let supportsDissolve = false;
  let supportsMessageReaders = false;
  /** The server keeps where the group's Cindy runs a turn (`capabilities.executionExecutor`). */
  let supportsExecutor = false;
  let supportsListRemoval = false;
  /** Receipts that arrived after the snapshot in use; see `createOthersReadOverlay`. */
  const othersRead = createOthersReadOverlay();
  /** Account-scoped monotonic optimistic read cursors + reconnect replay for main & threads. */
  const optimisticReads = createChatOptimisticReadStore({
    current: () => scope,
    isCurrent: owner => owner === scope && current(),
  });
  function withOptimisticReads<T extends Snapshot>(roomId: string, s: T): T {
    const reads = optimisticReads.overlayReads(roomId, s.reads);
    return reads === s.reads ? s : { ...s, reads };
  }
  function cachedRoomSnapshot(roomId: string): Snapshot | undefined {
    const committed = history()?.committedSnapshot<Snapshot>(roomId);
    if (committed) return withOptimisticReads(roomId, committed);
    const known = snapshots.get(roomId)?.value;
    return known ? withOptimisticReads(roomId, known) : undefined;
  }
  function cachedMainMessageSeq(roomId: string, messageId: string): string | undefined {
    if (!displayHistory.canDisplay(roomId)) return undefined;
    const saved = displayHistory.read(roomId);
    const found = saved?.messages.find(message => message.id === messageId && !message.threadRootId);
    return found?.serverSequence && /^\d{1,30}$/.test(found.serverSequence) ? found.serverSequence : undefined;
  }
  function classifyOptimisticReadError(roomId: string, error: unknown): ChatOptimisticReadSendResult {
    if (error instanceof ChatResponseError) {
      if ([403, 404, 410].includes(error.status)) {
        optimisticReads.forgetRoom(roomId);
        return { status: 'drop' };
      }
      if ([400, 422, 501].includes(error.status)) return { status: 'drop' };
      if (error.status === 429) {
        const deadline = rateLimitDeadline(error, 5_000);
        return { status: 'retry', retryAfterMs: deadline ? Math.max(1_000, deadline - Date.now()) : 5_000 };
      }
    }
    return { status: 'retry' };
  }
  function flushOptimisticReads(roomId?: string, ignoreBackoff = false): Promise<void> {
    if (!current()) return Promise.resolve();
    const droppedRooms = new Set<string>();
    return optimisticReads.flush(async item => {
      if (!current()) return { status: 'retry' };
      try {
        const body = {
          operationId: item.operationId,
          readSeq: item.readSeq,
          ...(item.threadRootId ? { threadRootId: item.threadRootId } : {}),
        };
        const value = await api<{ readSeq?: string }>(`/conversations/${item.roomId}/read`, 'POST', body);
        if (!current()) return { status: 'retry' };
        const cache = history();
        const applied = await cache?.readState(
          item.roomId,
          value && typeof value === 'object' ? { ...value, threadRootId: item.threadRootId } : value,
          true,
        );
        if (!applied) cache?.invalidate(item.roomId, true);
        return { status: 'ok', confirmedSeq: typeof value?.readSeq === 'string' ? value.readSeq : item.readSeq };
      } catch (error) {
        deps.log?.warn('Chat optimistic read deferred for reconnect replay', {
          groupId: item.roomId,
          threadRootId: item.threadRootId,
          ...chatErrorDiagnostic(error),
        });
        const decision = classifyOptimisticReadError(item.roomId, error);
        if (decision.status === 'drop') droppedRooms.add(item.roomId);
        return decision;
      }
    }, { roomId, ignoreBackoff }).finally(() => {
      if (!current() || droppedRooms.size === 0) return;
      for (const droppedRoomId of droppedRooms) {
        const cached = cachedRoomSnapshot(droppedRoomId);
        if (cached) publishGroupAttention(cached);
        changed(droppedRoomId, true);
      }
    });
  }
  const messageReaders = new Map<string, { at: number; value: BotGroupMessageReaders }>();
  // Bumped whenever lists are dropped, so a read that began before a receipt never caches its older answer.
  let messageReadersEpoch = 0;
  const forgetMessageReaders = (roomId: string) => { messageReadersEpoch++; for (const key of messageReaders.keys()) if (key.startsWith(`${roomId}:`)) messageReaders.delete(key); };
  let supportsMemberAvatar = false;
  let boundAssistantDevice = false;
  let supportsNotificationSettings = false;
  let supportsMentionAudiences = false;
  let supportsMemberMentionAll = false;
  let supportsMemberInvites = false;
  let supportsPublicAddress = false;
  let supportsMessageSearch = false;
  const personalList = createConversationListState();
  const attentionGroups = new Set<string>();
  const ATTENTION_CONCURRENCY = 2;
  const attentionQueue = new Set<string>();
  const attentionInFlight = new Set<string>();
  const pendingChangeAttention = new Set<string>();
  const autoContinueRooms = new Set<string>();
  const clearGroupAttention = (roomId: string) => {
    attentionGroups.delete(roomId);
    deps.onChatGroupAttention?.(roomId, null, current);
  };
  function drainGroupAttention(): void {
    if (!deps.onChatGroupAttention || !current()) { attentionQueue.clear(); return; }
    while (attentionInFlight.size < ATTENTION_CONCURRENCY && attentionQueue.size > 0) {
      let next: string | undefined;
      for (const candidate of attentionQueue) {
        if (!attentionInFlight.has(candidate)) { next = candidate; break; }
      }
      if (!next) break;
      attentionQueue.delete(next);
      if (!rooms.has(next) || personalList.hidden(next)) continue;
      attentionInFlight.add(next);
      void refreshGroupAttention(next).finally(() => {
        attentionInFlight.delete(next);
        if (current()) drainGroupAttention();
      });
    }
  }
  function scheduleGroupAttention(roomId: string): void {
    if (!roomId || !deps.onChatGroupAttention || !current() || !rooms.has(roomId) || personalList.hidden(roomId)) return;
    attentionQueue.add(roomId);
    drainGroupAttention();
  }
  function trackAutoContinueRoom(roomId: string, active: boolean): void {
    if (!current()) return;
    if (active) {
      autoContinueRooms.add(roomId);
      return;
    }
    autoContinueRooms.delete(roomId);
    if (personalList.hidden(roomId)) unsubscribeRoom(roomId);
  }
  function isKnownInactiveRoom(roomId: string): boolean {
    if (inactiveSummaries.has(roomId)) return true;
    const committed = history()?.committedSnapshot<Snapshot>(roomId);
    if (committed && isInactiveRoom(committed.room)) return true;
    const cached = summaries.get(roomId)?.value;
    return Boolean(cached && (cached.archived || cached.dissolvedAt));
  }
  function needsHiddenAutoContinue(roomId: string): boolean {
    if (autoContinueRooms.has(roomId)) return true;
    if (!selfId) return false;
    try {
      const workspace = workspaces().read(roomId);
      return workspace?.autoContinue === true && (workspace.startedHere?.length ?? 0) > 0;
    } catch {
      return false;
    }
  }
  const syncPersonalList = async (force = false, request = api) => {
    if (supportsListRemoval) await (force ? personalList.sync(request) : personalList.ensureSynced(request));
  };
  personalList.subscribe(row => {
    if (!current()) return;
    if (row.hidden) {
      // Removing a room from this account's sidebar hides UI/attention, but must not halt an
      // active locally-started auto-continue plan whose current step is running on another device.
      const keepForAutoContinue = rooms.has(row.conversationId)
        && !isKnownInactiveRoom(row.conversationId)
        && needsHiddenAutoContinue(row.conversationId);
      if (keepForAutoContinue) {
        attentionQueue.delete(row.conversationId);
        pendingChangeAttention.delete(row.conversationId);
        autoContinuePlans(row.conversationId);
      } else {
        unsubscribeRoom(row.conversationId);
      }
      inactiveSummaries.delete(row.conversationId);
      clearRoomAttachmentTimers(row.conversationId);
      incompleteDetails.delete(row.conversationId);
      rowMainChat.delete(row.conversationId);
      displayHistory.forget(row.conversationId);
      forgetRoomThreadIndex(row.conversationId);
      groupSend.forgetRoom(row.conversationId);
      clearGroupAttention(row.conversationId);
    }
    deps.onChanged?.({ groupId: row.conversationId, change: 'list', listState: row }, scope);
    for (const [source, target] of upgradedGroups) if (target === row.conversationId)
      deps.onChanged?.({ groupId: source, change: 'list', listState: row }, scope);
  });
  // Cloud companions (cloud-companions.md): inert unless the server announces homes.
  let selfDeviceId: string | null = null;
  let companionHome = false;
  /** The server keeps companion values too large for preferences (`capabilities.companionStore`). */
  let companionStore = false;
  let directRoomClaims = false;
  let workAvailability = false;
  let workNotifications = false;
  // A cursor belongs to this runtime/account; reconnect must not replay every
  // historical actor invalidation and repeatedly refresh /me and /actors.
  let actorCursor = '0';
  let companion: CompanionCloudRuntime | undefined;
  let companionSelf: string | null = null;
  let actorsStale = false;
  // Companions the server reported disabled are not polled from the cached registry again until
  // /actors is re-read; a failing re-registration would otherwise repeat the probe every 2s.
  const disabledUntilRead = new Set<string>();
  let localProfilesRevision = 0, localProfilesRead = 0;
  const unsubscribeProfiles = subscribeBotProfilesChanged(() => {
    actorsStale = true;
    localProfilesRevision++;
    workPolling.reset();
  });
  // Who reacted can change while counts stay the same. A realtime reaction change versions only its
  // message; a reset that skipped events versions the whole room (and makes per-message versions moot).
  // Both ride on the group, so every loaded page and the Thread see them on refresh. A recreated runtime
  // (same owner, badges still mounted) may have missed changes while switching, so its rooms start above
  // every version handed out before.
  const runtimeReactionRevision = ++reactionRevisionSequence;
  const reactionRevisions = new Map<string, { room: number; messages: Record<string, number> }>();
  const resetReactions = (roomId: string) => reactionRevisions.set(roomId, { room: ++reactionRevisionSequence, messages: {} });
  // A long-open group stays bounded: once too many messages carry their own version, the group re-versions instead.
  const bumpMessageReactions = (roomId: string, messageId: string) => {
    const revisions = reactionRevisions.get(roomId) ?? { room: runtimeReactionRevision, messages: {} };
    if (!(messageId in revisions.messages) && Object.keys(revisions.messages).length >= REACTION_REVISION_MESSAGE_LIMIT) return resetReactions(roomId);
    revisions.messages[messageId] = (revisions.messages[messageId] ?? 0) + 1;
    reactionRevisions.set(roomId, revisions);
  };
  let profiles: Array<typeof botProfiles.$inferSelect> = [];
  const workspaces = () => chatServerWorkspaces(config.baseUrl, selfId, current);
  let groupDiscussionParity = false;
  let supportsMaskHistory = false;
  let supportsPersonalMentionHistory = false;
  let supportsGroupThreadIndex = false;
  let personalMask = false;
  let personalMaskTools = false;
  /** One teammate per request; several take turns on an arrangement (server capability groupSingleSpeaker). */
  let singleSpeaker = false;
  let independentReplies = false;
  /** The server keeps a group's shared GitHub project (capability groupProject). */
  let supportsGroupProject = false;
  /** The group's repository may be on another git host (GitLab, CNB, ...), not only GitHub. */
  let supportsGroupProjectGit = false;
  /** A reply's @ wakes the teammates it names (capability groupTeammateMentions). */
  let supportsTeammateMentions = false;
  /**
   * Every group has its own Cindy (capability groupAssistant): one server-wide actor that this
   * computer runs only for requests its own account made (bot-group-chat.md「群里的 Cindy」).
   */
  let assistantActorId: string | null = null;
  const groupProjection = createChatGroupProjection({
    selfId: () => selfId, selfDeviceId: () => selfDeviceId, assistantActorId: () => assistantActorId,
    canChooseAssistantComputer: () => boundAssistantDevice,
    botId: actor => localBot(actor)?.id,
    localBot, actorHome: actor => actors.find(candidate => candidate.id === actor)?.homeDeviceId,
    attachmentName,
    attachment: (room, mediaId, name) => ensureAttachmentDownload(room, mediaId, name),
  });
  const { isAssistant, isCompanion, memberName, publicMemberName, shownMessages, shownSnapshot, messageView, messageViews } = groupProjection;
  const groupCapabilities = () => ({
    supportsListRemoval, supportsDissolve, supportsMemberAvatar, supportsMessageReaders, supportsNotificationSettings,
    supportsMemberInvites, supportsMemberMentionAll, supportsMentionAudiences, independentReplies, supportsPersonalMentionHistory,
    groupAssistant: assistantActorId !== null, supportsPublicAddress, supportsGroupThreadIndex,
  });
  /** Where a group's work happens on this computer (`groupProjectFolder.ts`, bot-group-chat.md §7.5). */
  const projectFolders = createGroupProjectFolders({
    chosen: roomId => {
      const settings = workspaces().read(roomId);
      const dir = settings?.projectDir;
      return dir && dir !== settings.fallbackDir && !deps.isLegacyGroupFolder?.(roomId, dir) ? dir : null;
    },
    get executorProject() { return deps.executorProject; },
    get findRegistered() { return deps.findProjectDirsForRepo; },
    get validate() { return deps.validateProjectDir; },
  });
  const unsubscribeProjects = onProjectCatalogChanged(projectFolders.invalidate);
  // Per-companion name / avatar publish failures of the last pass: one broken avatar never blocks the rest.
  let profileFailures = new Map<string, unknown>();
  let profileRefreshedAt = 0;
  /**
   * Followed room scopes, each with the newest cursor this process has read or acked. It only
   * chooses where a reconnect resumes; every reconnect also re-reads each followed room.
   */
  const rooms = new Map<string, string>();
  // Room kind is immutable. This account-local fact never authorizes a write.
  const verifiedGroups = new Set<string>();
  const isInactiveRoom = (room: Pick<Room, 'archived' | 'dissolved_at'>) => Boolean(room.archived || room.dissolved_at);
  /** In-memory summary fallback for archived/dissolved rooms opened on demand (e.g. without SQLite history). */
  const inactiveSummaries = new Map<string, BotGroupDetail>();
  function rememberInactiveSummary(roomId: string, value: BotGroupDetail) {
    inactiveSummaries.delete(roomId);
    inactiveSummaries.set(roomId, {
      ...value,
      serverUnread: undefined,
      canInvite: false,
      speakingBotIds: [],
      planningBotId: null,
      openPlan: null,
      messages: [],
      hasMoreBefore: false,
      plans: [],
      round: { status: 'idle', speakers: [], canContinue: false },
    });
    if (inactiveSummaries.size > 200) inactiveSummaries.delete(inactiveSummaries.keys().next().value!);
  }
  function unsubscribeRoom(roomId: string): boolean {
    attentionQueue.delete(roomId);
    pendingChangeAttention.delete(roomId);
    const wasFollowed = rooms.delete(roomId);
    if (wasFollowed && connected && socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'unsubscribe', scope: `conversation:${roomId}` }));
    }
    return wasFollowed;
  }
  /** Stop polling and re-subscribing rooms that can no longer receive live messages or work. */
  function stopFollowingInactiveRoom(roomId: string, dissolved = false) {
    const existing = summaries.get(roomId)?.value;
    if (existing) rememberInactiveSummary(roomId, existing);
    autoContinueRooms.delete(roomId);
    const wasFollowed = unsubscribeRoom(roomId);
    clearGroupAttention(roomId);
    if (dissolved) retirePlanning(roomId);
    if (wasFollowed) history()?.invalidate(roomId, true);
  }
  /** Keep a room's newer cursor: a late snapshot or event must not rewind where it resumes. */
  const advanceRoom = (roomId: string, cursor: string) => {
    const known = rooms.get(roomId);
    if (known === undefined || /^\d+$/.test(cursor) && /^\d+$/.test(known) && BigInt(cursor) > BigInt(known)) rooms.set(roomId, cursor);
  };
  let socket: WebSocket | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let reconnectDelay = 500;
  const groupIdentity = createChatIdentityCache<void>();
  let authRefresh: { promise: Promise<boolean>; background: boolean } | undefined;
  let authRefreshRetryAt = 0;
  const upgradedGroups = new Map<string, string>();
  /**
   * Per room, bumped by every local or realtime change notice. A reused snapshot or sidebar
   * summary is only valid for the generation it was read in.
   */
  const generations = new Map<string, number>();
  const generation = (roomId: string) => generations.get(roomId) ?? 0;
  let snapshotConnection = 0;
  const snapshots = new Map<string, { value: Snapshot; generation: number; at: number }>();
  const summaries = new Map<string, { key: string; value: BotGroupDetail; at: number }>();
  const invalidate = (roomId: string) => {
    generations.set(roomId, generation(roomId) + 1);
    snapshots.delete(roomId);
    summaries.delete(roomId);
  };
  // Local writes always notify: HTTP can finish before the server handles subscribe,
  // even on an open socket. Nearby realtime echoes join the same bounded window.
  const pendingChanges = new Map<string, ReturnType<typeof setTimeout>>();
  // The first snapshot of each connection is a quiet baseline; use server sequences, not device clocks.
  const notificationBaselines = new Map<string, bigint>();
  const chatNotifications = deps.onChatMessageNotification ? createChatMessageNotifications<Message>({
    current, selfId: () => selfId,
    message: (groupId, messageId) => api<Message>(`/conversations/${groupId}/messages/${messageId}`),
    snapshot: async groupId => {
      const version = generation(groupId);
      const connection = snapshotConnection;
      const snapshot = await api<Snapshot>(`/conversations/${groupId}/snapshot`);
      if (personalList.hidden(groupId)) throw new Error('CHAT_HIDDEN');
      if (current() && generation(groupId) === version && snapshotConnection === connection) publishGroupAttention(snapshot);
      return snapshot;
    },
    // Replayed group history restores unread above, but is not a new popup. Direct chats keep their existing delivery policy.
    shouldAlert: (message, snapshot, groupId) => snapshot.room.kind === 'direct'
      || (BigInt(message.seq) > (notificationBaselines.get(groupId) ?? BigInt(message.seq))
        // Another member's computer notice is theirs alone; it never alerts this account.
        && (readBotGroupAssistantNotice(message)?.requesterId ?? selfId) === selfId),
    revision: groupId => `${snapshotConnection}:${generation(groupId)}:${personalList.hidden(groupId)}`,
    present: async (groupId, message) => {
      const snapshot = await recentSnapshot(groupId);
      const member = snapshot.members.find(member => member.id === message.authorId);
      const view = messageView(message, snapshot.members, snapshot.room.kind === 'direct' ? [] : snapshot.members);
      const words = (key: string) => t(`settings.notifications.chat.${key}`);
      const name = notificationPreview(view.authorName) || words('sender');
      const senderName = message.author.kind === 'bot' ? `${name} (${words('teammate')})` : name;
      const attachments = await Promise.all(bodyBlocks(message).filter(block => block.type === 'media').map(async block => {
        if (block.caption?.trim()) return notificationPreview(block.caption);
        const file = block.mediaId ? await api<{ name: string; type: string }>(`/conversations/${groupId}/media/${block.mediaId}`).catch(() => null) : null;
        const kind = file?.type.startsWith('image/') ? 'image' : file?.type.startsWith('audio/') ? 'audio' : file?.type.startsWith('video/') ? 'video' : 'file';
        return kind === 'file' && file?.name ? `${words(kind)}: ${notificationPreview(file.name)}` : words(kind);
      }));
      const readContext = async (messageId: string) => snapshot.messages.find(item => item.id === messageId)
        ?? await api<Message>(`/conversations/${groupId}/messages/${messageId}`).catch(() => undefined);
      const root = message.threadRootId ? await readContext(message.threadRootId) : undefined;
      const quote = view.quote ? await readContext(view.quote.messageId) : undefined;
      const reason = message.mentions?.includes(selfId) ? words('mention')
        : quote && !quote.deleted && quote.authorId === selfId ? words('reply') : message.threadRootId ? words('threadReply') : '';
      const preview = notificationPreview([botGroupMessageSummaryText(view), ...attachments].filter(Boolean).join(' '), 240, words('image')) || words('message');
      return { senderName, avatar: member?.avatar ?? localBot(message.authorId)?.avatar ?? '',
        conversationKind: snapshot.room.kind === 'direct' ? 'direct' as const : 'group' as const,
        ...(message.threadRootId ? { threadName: root && !root.deleted ? notificationPreview(displayText(root), 48) || words('thread') : words('thread') } : {}),
        preview: [reason,preview].filter(Boolean).join(': ') };
    },
    notify: deps.onChatMessageNotification,
  }) : undefined;
  const changed = (roomId: string, synchronized = false, refreshAttention = true) => {
    if (!current()) return;
    invalidate(roomId);
    if (!synchronized) history()?.invalidate(roomId);
    if (roomId && refreshAttention) pendingChangeAttention.add(roomId);
    if (pendingChanges.has(roomId)) return;
    pendingChanges.set(roomId, setTimeout(() => {
      pendingChanges.delete(roomId);
      const shouldRefreshAttention = roomId ? pendingChangeAttention.delete(roomId) : false;
      if (!current()) return;
      if (shouldRefreshAttention) scheduleGroupAttention(roomId);
      deps.onChanged?.({ groupId: roomId, change: 'messages' }, scope);
      // A restored route may still contain the local ID until the user navigates.
      for (const [sourceId, targetId] of upgradedGroups)
        if (targetId === roomId) deps.onChanged?.({ groupId: sourceId, change: 'messages' }, scope);
    }, CHANGE_COALESCE_MS));
  };
  const membershipChanged = (roomId: string) => {
    // A personal membership edit may leave the conversation cursor unchanged.
    history()?.invalidate(roomId, true);
    changed(roomId, true);
  };
  // A receipt that reads one of my loaded messages is the only one worth a re-read: the rest of a
  // detail read (executions, plans) is not needed for it, and each message changes at most once.
  const pendingReceiptRefresh = new Map<string, ReturnType<typeof setTimeout>>();
  function refreshReadReceipts(roomId: string) {
    if (!current() || pendingReceiptRefresh.has(roomId)) return;
    pendingReceiptRefresh.set(roomId, setTimeout(() => {
      pendingReceiptRefresh.delete(roomId);
      if (!current()) return;
      deps.onChanged?.({ groupId: roomId, change: 'messages' }, scope);
      for (const [sourceId, targetId] of upgradedGroups)
        if (targetId === roomId) deps.onChanged?.({ groupId: sourceId, change: 'messages' }, scope);
    }, CHANGE_COALESCE_MS));
  }
  /** Live transport used for snapshot reuse; sending subscribe is not a server acknowledgement. */
  const hasLiveSubscription = (roomId: string) => connected && socket?.readyState === WebSocket.OPEN && rooms.has(roomId);
  // TLS for production; explicit loopback is only enabled by the isolated fixture.
  // Redirects are never followed and every retry remains in the captured account.
  function refreshRejectedToken(token: string, background = false): Promise<boolean> {
    if (!current()) return Promise.resolve(false);
    // One refresh owns one admission barrier. Every waiter observes its release
    // before replay, including late 401s after the token rotated but before refresh settled.
    if (authRefresh) { authRefresh.background ||= background; return authRefresh.promise; }
    // A concurrent request may already have replaced this request's token.
    if (getAccessToken() !== token) return Promise.resolve(Boolean(getAccessToken()));
    if (Date.now() < authRefreshRetryAt) {
      if (background) workGate.observe(new ChatResponseError('INVALID_TOKEN', 401));
      return Promise.resolve(false);
    }
    // Even a successful refresh cannot repair a persistent upstream 401.
    authRefreshRetryAt = Date.now() + CHAT_AUTH_RETRY_MS;
    const release = workGate.hold();
    const attempt = { background, promise: Promise.resolve().then(() => refresh()) };
    const failed = () => { if (attempt.background) workGate.observe(new ChatResponseError('INVALID_TOKEN', 401)); };
    attempt.promise = attempt.promise.then(ok => { if (!ok) failed(); return ok; }, error => { failed(); throw error; })
      .finally(() => { if (authRefresh === attempt) authRefresh = undefined; release(); });
    authRefresh = attempt;
    return attempt.promise;
  }
  function api<T>(route: string, method = 'GET', data?: unknown, actorId?: string, retried = false, successStatus?: number, gate?: typeof workGate): Promise<T> {
    const roomId = method === 'GET' ? /^\/conversations\/([^/]+)\/snapshot$/.exec(route)?.[1] : undefined;
    if (!roomId) return request(route, method, data, actorId, retried, successStatus, gate);
    if (!current()) return Promise.reject(new Error('OWNER_CHANGED'));
    try { gate?.check(); } catch (error) { return Promise.reject(error); }
    if (Date.now() < snapshotRetryAt) return Promise.reject(new SnapshotReadDeferred(snapshotRetryAt));
    // An earlier reader, connection or invalidated view cannot supply a fresh snapshot.
    const key = JSON.stringify([route, actorId, successStatus, snapshotConnection, generation(roomId)]);
    // Before the initial subscription, two snapshots can straddle a new server event.
    // Each caller must be able to adopt the first response that reaches this client.
    const subscribed = rooms.has(roomId);
    const pending = subscribed ? pendingSnapshots.get(key) : undefined;
    if (pending) return pending as Promise<T>;
    const read = request<T>(route, method, data, actorId, retried, successStatus, gate).catch(error => {
      if (error instanceof ChatResponseError && error.status === 429) {
        const now = Date.now();
        snapshotRetryAt = Math.max(snapshotRetryAt, now + 1_000, error.retryAt ?? now + SNAPSHOT_RATE_LIMIT_FALLBACK_MS);
      }
      throw error;
    }).finally(() => { if (subscribed) pendingSnapshots.delete(key); });
    if (subscribed) pendingSnapshots.set(key, read);
    return read;
  }
  async function request<T>(route: string, method: string, data?: unknown, actorId?: string, retried = false, successStatus?: number, gate?: typeof workGate, transportRetried = false, guard?: GroupMessageWriteGuard): Promise<T> {
    if (!current()) throw new Error('OWNER_CHANGED');
    if (guard?.prepare) {
      await guard.prepare();
      if (!current()) throw new Error('OWNER_CHANGED');
    }
    gate?.check();
    guard?.check?.();
    if (!config.baseUrl) return Promise.reject(new Error('CHAT_ENDPOINT_UNAVAILABLE'));
    const url = new URL(`${config.baseUrl}/v1${route}`);
    if (url.protocol !== 'https:' && (app.isPackaged || url.origin !== 'http://127.0.0.1:3018')) return Promise.reject(new Error('INVALID_CHAT_ENDPOINT'));
    const token = getAccessToken();
    if (!token) return Promise.reject(new Error('AUTH_REQUIRED'));
    const started = Date.now();
    // Read only when the server refuses the request as malformed (see the failure log below).
    const callSite = new Error();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Chat-Desktop': '1',
      ...(actorId ? { 'X-Chat-Actor': actorId } : {}),
    };
    const body = data === undefined ? undefined : JSON.stringify(data);
    return performChatHttpRequest({ url, method, headers, body }).then(async res => {
      if (!current()) throw new Error('OWNER_CHANGED');
      const status = res.status;
      const deadline = (status === 429 || status === 503) ? retryAfterDeadline({ headers: res.headers }) : undefined;
      const retryAt = status === 429 ? deadline : undefined;
      // Only consumers that compare absolute deadlines opt in to 503 cooldowns.
      const serviceRetryAt = status === 503 ? deadline : undefined;
      let value;
      try { value = JSON.parse(res.body.toString('utf8')); }
      catch {
        // Older servers may return a non-JSON 404 for an unknown route.
        if (successStatus && status >= 400) throw new ChatResponseError('REQUEST_FAILED', status, retryAt, undefined, serviceRetryAt);
        if (successStatus) throw new Error('CHAT_RESPONSE_INVALID');
        throw new ChatResponseError('INVALID_CHAT_RESPONSE', status >= 400 ? status : 502, retryAt, undefined, serviceRetryAt);
      }
      const code = typeof value?.error?.code === 'string' ? value.error.code : 'REQUEST_FAILED';
      if (status === 401 && !retried && CHAT_REFRESHABLE_ERROR_CODES.has(code)) {
        if (await refreshRejectedToken(token, !!gate) && current()) {
          return request<T>(route, method, data, actorId, true, successStatus, gate, transportRetried, guard);
        }
      }
      if (status >= 400) throw new ChatResponseError(code, status, retryAt, value?.error?.details, serviceRetryAt);
      if (successStatus && status !== successStatus) throw new Error('CHAT_RESPONSE_INVALID');
      return value as T;
    }).catch(error => {
      // Idempotent GETs recover transparently from one idle/mid-flight socket or HTTP/2 stream reset.
      if (method === 'GET' && !transportRetried && current() && isTransientGetTransportReset(error)) {
        return request<T>(route, method, data, actorId, retried, successStatus, gate, true, guard);
      }
      gate?.observe(error);
      // Any account-wide HTTP 429 must immediately pause background refreshes (listGroups,
      // WS ready syncPersonalList, refreshGroupAttention, and companion mirror) so foreground
      // user actions keep the remaining quota.
      if (error instanceof ChatResponseError && error.status === 429) backgroundGate.observe(error);
      if (error instanceof WorkRequestDeferred) throw error;
      const routeTemplate = route.split('?')[0].split('/').map(part =>
        CHAT_ROUTE_WORDS.includes(part) || !part ? part : ':id').join('/');
      const operation = data && typeof data === 'object' && 'operationId' in data ? data.operationId : null;
      const details = error instanceof ChatResponseError ? detailsDiagnostic(error.details) : undefined;
      // A malformed request repeats until its caller changes; name the caller and the non-ID slot
      // so the template alone (`/conversations/:id/messages/:id`) is not all there is to go on.
      const malformed = error instanceof ChatResponseError && error.status === 400;
      const nonIds = malformed ? chatRouteNonIds(route) : [];
      const caller = malformed ? chatRequestCaller(callSite.stack) : undefined;
      deps.log?.warn('Chat request failed', { route: routeTemplate, method, durationMs: Date.now() - started,
        ...(typeof operation === 'string' ? { trace: createHash('sha256').update(operation).digest('hex').slice(0, 16) } : {}), ...chatErrorDiagnostic(error),
        ...(details === undefined ? {} : { details }), ...(caller ? { caller } : {}), ...(nonIds.length ? { nonIds } : {}) });
      throw error;
    });
  }
  const media = createChatMedia(api, current, config.baseUrl, deps.log, { allowLoopback: !app.isPackaged && process.env.XDT_ISOLATED === '1' && config.baseUrl === 'http://127.0.0.1:3018' });
  const threads = createThreadProjection<Message>({
    threadPage: (roomId, rootId, limit, before) => history()?.page<Message>(roomId,
      new URLSearchParams({ threadRootId: rootId, limit: String(limit), ...(before ? { before } : {}) }))
      ?? api<Message[]>(`/conversations/${roomId}/messages?threadRootId=${rootId}&limit=${limit}${before ? `&before=${before}` : ''}`),
    // Read 话题 summary replies directly so 6 threads hydrate concurrently without serializing
    // behind ChatHistory's per-room SQLite write lock or persisting unrelated thread pages.
    summaryThreadPage: (roomId, rootId, limit) => api<Message[]>(`/conversations/${roomId}/messages?threadRootId=${rootId}&limit=${limit}`),
    // The same visibility rule as every other single-message read.
    message: async (roomId, messageId) => await readMessage(roomId, messageId) ?? null,
    filled: roomId => changed(roomId),
  });
  const mentionThreadMessages = new Map<string, Map<string, Message>>();
  const backfilledThreadMessages = new Map<string, Map<string, Message>>();
  const threadBackfillState = new Map<string, { status: 'running' | 'done' | 'failed'; retryAt?: number; coveredCursor?: string }>();
  const threadIndexRevisions = new Map<string, string>();
  const forgetRoomThreadIndex = (roomId: string) => {
    threads.forgetRoom(roomId);
    threadIndexCache.forget(roomId);
    threadIndexRevisions.delete(roomId);
    backfilledThreadMessages.delete(roomId);
    mentionThreadMessages.delete(roomId);
    threadBackfillState.delete(roomId);
  };
  const coveredThreadSeq = (roomId: string, cachedIndex: CachedRoomThreadIndex | null): bigint => {
    const cached = cachedIndex?.backfillComplete ? BigInt(cachedIndex.cursor) : 0n;
    const done = threadBackfillState.get(roomId);
    const mem = done?.status === 'done' && done.coveredCursor ? BigInt(done.coveredCursor) : 0n;
    return mem > cached ? mem : cached;
  };
  function threadBackfillPlan(coveredSeq: bigint, rawSnapshotMessages: readonly Message[], rawPageMessages: readonly Message[]) {
    const minOf = (list: readonly Message[]) => list.reduce<bigint | null>((min, m) => {
      const seq = BigInt(m.seq); return min === null || seq < min ? seq : min;
    }, null);
    if (coveredSeq > 0n) {
      if (rawSnapshotMessages.length < THREAD_BACKFILL_PAGE_SIZE) return { needed: false, stopAtSeq: coveredSeq, initialMinSeq: null as bigint | null };
      const snapshotMinSeq = minOf(rawSnapshotMessages.filter(m => !m.threadRootId)) ?? minOf(rawSnapshotMessages);
      if (snapshotMinSeq === null || snapshotMinSeq <= 1n || snapshotMinSeq <= coveredSeq) {
        return { needed: false, stopAtSeq: coveredSeq, initialMinSeq: snapshotMinSeq };
      }
      return { needed: true, stopAtSeq: coveredSeq, initialMinSeq: snapshotMinSeq };
    }
    if (rawPageMessages.length < THREAD_BACKFILL_PAGE_SIZE && rawSnapshotMessages.length < THREAD_BACKFILL_PAGE_SIZE) {
      return { needed: false, stopAtSeq: 0n, initialMinSeq: null as bigint | null };
    }
    const initialMinSeq = minOf([...rawPageMessages, ...rawSnapshotMessages].filter(m => !m.threadRootId)) ?? minOf(rawSnapshotMessages);
    if (initialMinSeq === null || initialMinSeq <= 1n) return { needed: false, stopAtSeq: 0n, initialMinSeq };
    return { needed: true, stopAtSeq: 0n, initialMinSeq };
  }
  function rememberThreadMessages(store: Map<string, Map<string, Message>>, roomId: string, messages: readonly Message[]): number {
    let added = 0;
    let bucket = store.get(roomId);
    for (const m of messages) {
      const relevant = !!m.threadRootId || (!m.deleted && (m.replyCount ?? 0) > 0);
      if (!relevant) continue;
      if (!bucket) { bucket = new Map<string, Message>(); store.set(roomId, bucket); }
      const existing = bucket.get(m.id);
      if (!existing || (m.revision ?? 0) > (existing.revision ?? 0)) {
        bucket.delete(m.id);
        bucket.set(m.id, m);
        added += 1;
      }
    }
    if (bucket) {
      store.delete(roomId);
      store.set(roomId, bucket);
      while (bucket.size > THREAD_BACKFILL_MAX_MESSAGES_PER_ROOM) {
        const oldestMsg = bucket.keys().next().value;
        if (oldestMsg === undefined) break;
        bucket.delete(oldestMsg);
      }
      while (store.size > THREAD_BACKFILL_MAX_ROOMS) {
        const oldestRoom = store.keys().next().value;
        if (oldestRoom === undefined) break;
        store.delete(oldestRoom);
        if (store === backfilledThreadMessages) threadBackfillState.delete(oldestRoom);
      }
    }
    return added;
  }
  function startThreadHistoryBackfill(
    roomId: string, s: Snapshot, rawSnapshotMessages: readonly Message[], rawPageMessages: readonly Message[], cachedIndex: CachedRoomThreadIndex | null,
  ) {
    const covered = coveredThreadSeq(roomId, cachedIndex);
    const plan = threadBackfillPlan(covered, rawSnapshotMessages, rawPageMessages);
    const existingState = threadBackfillState.get(roomId);
    const snapshotCursor = /^\d{1,30}$/.test(s.cursor) ? BigInt(s.cursor) : 0n;
    if (!plan.needed || plan.initialMinSeq === null) {
      if (existingState?.status !== 'running') {
        const nextCovered = snapshotCursor > covered ? snapshotCursor : covered;
        threadBackfillState.set(roomId, { status: 'done', ...(nextCovered > 0n ? { coveredCursor: String(nextCovered) } : {}) });
      }
      return;
    }
    if (existingState?.status === 'running') return;
    if (existingState?.status === 'failed' && Date.now() < (existingState.retryAt ?? 0)) return;
    const scannedTo = snapshotCursor > plan.initialMinSeq ? snapshotCursor : plan.initialMinSeq;
    threadBackfillState.set(roomId, { status: 'running' });
    void (async () => {
      try {
        // Call the server directly rather than ChatHistory.page so background thread discovery
        // never persists unrelated main-chat chatter to local disk or blocks room mutations.
        // Emit at most one early progress notice plus completion so scans don't cascade getBotGroup calls.
        let minSeq: bigint = plan.initialMinSeq!;
        let notifiedProgress = false;
        for (let step = 0; step < THREAD_BACKFILL_MAX_PAGES && minSeq > 1n && minSeq > plan.stopAtSeq; step += 1) {
          if (!current()) return;
          const batch = await api<Message[]>(`/conversations/${roomId}/messages?${new URLSearchParams({ limit: String(THREAD_BACKFILL_PAGE_SIZE), before: String(minSeq) })}`);
          if (!current() || !batch.length) break;
          const added = rememberThreadMessages(backfilledThreadMessages, roomId, batch);
          const nextMin = batch.reduce((min, m) => { const seq = BigInt(m.seq); return seq < min ? seq : min; }, minSeq);
          const advanced = nextMin < minSeq;
          const doneAfterPage = batch.length < THREAD_BACKFILL_PAGE_SIZE || !advanced || nextMin <= 1n || nextMin <= plan.stopAtSeq || step === THREAD_BACKFILL_MAX_PAGES - 1;
          if (added > 0 && !notifiedProgress && !doneAfterPage) { notifiedProgress = true; changed(roomId); }
          minSeq = nextMin;
          if (batch.length < THREAD_BACKFILL_PAGE_SIZE || !advanced) break;
        }
        threadBackfillState.set(roomId, { status: 'done', coveredCursor: String(scannedTo) });
        if (current()) changed(roomId);
      } catch (error) {
        const serverRetryAt = error instanceof ChatResponseError && typeof error.retryAt === 'number' && Number.isFinite(error.retryAt) ? error.retryAt : 0;
        threadBackfillState.set(roomId, { status: 'failed', retryAt: Math.max(serverRetryAt, Date.now() + THREAD_BACKFILL_RETRY_COOLDOWN_MS) });
        deps.log?.warn('Thread history backfill failed', chatErrorDiagnostic(error));
        if (current()) changed(roomId);
      }
    })();
  }
  let upgrade: Promise<Map<string, string>> | undefined;
  let upgradeRetryAt = 0;
  const upgradeErrors = new Map<string, string>();
  // Keep refusal and retry state within this account/endpoint controller.
  // Recreating the controller gives restored groups and recovered networks a fresh attempt.
  type UpgradeRetry = { failures: number; at: number; archived: boolean };
  let upgradeRetries = new Map<string, UpgradeRetry>();
  let upgradePassFailures = 0;
  const runUpgrade = async (mode: 'background' | 'foreground'): Promise<Map<string, string>> => {
    upgradeRetryAt = Infinity;
    await register(mode);
    const db = getDbClient().drizzle;
    const groups = await localSources();
    const nextRetries = new Map<string, UpgradeRetry>();
    const startedAt = Date.now();
    const due = groups.filter(group => {
      const retry = upgradeRetries.get(group.id);
      if (!retry || retry.at <= startedAt) return true;
      nextRetries.set(group.id, retry);
      return false;
    });
    await migrateLocalGroups({ api, current, selfId,
      onRoom: (source, room) => { upgradedGroups.set(source, room); upgradeErrors.delete(source); changed(room); },
      afterMessages: async (source, room) => {
        const [group] = await db.select().from(botGroups).where(eq(botGroups.id, source)).limit(1);
        if (group && !workspaces().read(room)) workspaces().save(room, { projectDir: group.projectDir && !deps.isLegacyGroupFolder?.(source, group.projectDir) ? group.projectDir : null, plans: {} });
        if (group?.organizerBotId) {
          const s = await snapshot(room);
          const organizerId = actors.find(a => a.externalId === group.organizerBotId)?.id;
          if (organizerId && !s.room.organizer_id) await api(`/conversations/${room}`, 'PATCH', { operationId: randomUUID(), expectedRevision: s.room.revision, organizerId }, managementActor(s));
        }
        const plans = await db.select().from(botGroupPlans).where(eq(botGroupPlans.groupId, source));
        for (const plan of plans) {
          const steps = await db.select().from(botGroupPlanSteps).where(eq(botGroupPlanSteps.planId, plan.id)).orderBy(asc(botGroupPlanSteps.position));
          const imported = await api<{ messageId: string }>(`/conversations/${room}/import/plan-source?sourceId=${source}&planId=${plan.id}`);
          const actorId = (bot: string) => { const a = actors.find(a => a.externalId === bot); if (!a) throw new Error('MEMBER_UNAVAILABLE'); return a.id; };
          const result = await api<ServerPlan>(`/conversations/${room}/plans`, 'POST', { operationId: `import-plan:${source}:${plan.id}`, sourceId: plan.id,
            sourceMessageId: imported.messageId, organizerId: actorId(plan.organizerBotId), request: plan.requestText,
            status: plan.status, currentStep: plan.currentStep,
            steps: steps.map(step => ({ botId: actorId(step.botId), task: step.task, status: step.status })) });
          const settings = workspaces().read(room) ?? { projectDir: null, plans: {} };
          if (plan.workDir && !settings.plans[result.id]) {
            settings.plans[result.id] = { workDir: plan.workDir, branch: plan.branch, ownerSessionId: null };
            workspaces().save(room, settings);
          }
        }
        upgradeErrors.delete(source); changed(room);
      },
      onError: (source, error) => {
        const terminal = isTerminalHistoryUpgradeError(error);
        const failures = (upgradeRetries.get(source)?.failures ?? 0) + 1;
        const at = terminal ? Infinity : historyUpgradeRetryAt(error, failures);
        nextRetries.set(source, { failures, at, archived: terminal && error.message === 'CONVERSATION_ARCHIVED' });
        const retrying = Number.isFinite(at);
        if (retrying) upgradeErrors.set(source, error instanceof Error ? error.message : 'IMPORT_FAILED');
        else upgradeErrors.delete(source);
        deps.log?.warn(retrying ? 'Group history upgrade will retry' : 'Group history upgrade stopped',
          { groupId: source, ...chatErrorDiagnostic(error) });
        changed(upgradedGroups.get(source) ?? source);
      },
      receipts: chatMigrationReceipts(config.baseUrl, selfId, current),
      groups: async () => due,
      messages: async (groupId, after) => {
        const rows = await db.select().from(botGroupMessages).where(and(eq(botGroupMessages.groupId, groupId), gt(botGroupMessages.sequence, after)))
          .orderBy(asc(botGroupMessages.sequence)).limit(100);
        return rows.map(row => ({ ...row, mentions: JSON.parse(row.mentionsJson), files: JSON.parse(row.filesJson),
          attachments: JSON.parse(row.attachmentsJson), noticeCode: row.noticeCode as BotGroupMessageView['noticeCode'] }));
      },
      plan: async (groupId, planId) => {
        const [plan] = await db.select().from(botGroupPlans).where(and(eq(botGroupPlans.groupId, groupId), eq(botGroupPlans.id, planId))).limit(1);
        if (!plan) return null;
        const steps = await db.select().from(botGroupPlanSteps).where(eq(botGroupPlanSteps.planId, planId)).orderBy(asc(botGroupPlanSteps.position));
        return { id: plan.id, status: plan.status, organizerBotId: plan.organizerBotId, organizerName: plan.organizerName,
          currentStep: plan.currentStep, branch: plan.branch, workDir: null, createdAt: plan.createdAt, updatedAt: plan.updatedAt,
          steps: steps.map(({ position, botId, botName, task, status }) => ({ position, botId, botName, task, status })) };
      },
      bot: async (externalId, name) => {
        let actor = actors.find(a => a.kind === 'bot' && a.externalId === externalId);
        if (!actor) {
          actor = await api<Actor>('/actors', 'POST', { operationId: randomUUID(), kind: 'bot', externalId, name: name || '伙伴' });
          actors.push(actor);
        }
        return actor.id;
      },
      attachments: (room, source, files, author) => media.upload(room, source, files, author),
    });
    upgradeRetries = nextRetries;
    upgradePassFailures = 0;
    for (const { at } of upgradeRetries.values()) upgradeRetryAt = Math.min(upgradeRetryAt, at);
    return upgradedGroups;
  };
  function ensureUpgrade(mode: 'background' | 'foreground'): Promise<Map<string, string>> {
    const pending: Promise<Map<string, string>> = upgrade ??= runUpgrade(mode).catch(error => {
      if (upgrade === pending) {
        // No migration ran when registration was locally deferred. Do not cache
        // that rejection as a failed import for a later foreground caller.
        if (error instanceof WorkRequestDeferred) { upgrade = undefined; upgradeRetryAt = Date.now() + 2000; }
        else upgradeRetryAt = historyUpgradeRetryAt(error, ++upgradePassFailures);
      }
      throw error;
    });
    return mode === 'background' ? pending : pending.catch(error => {
      if (error instanceof WorkRequestDeferred) return ensureUpgrade('foreground');
      throw error;
    });
  }
  const beginUpgrade = () => {
    if (Date.now() >= upgradeRetryAt) {
      upgradeRetryAt = Infinity;
      upgrade = undefined;
      void ensureUpgrade('background').catch(() => undefined);
    }
  };
  function resumeUnarchivedUpgrade(roomId: string) {
    // Wait for the current pass to publish its retry map before changing it.
    void (upgrade ?? Promise.resolve()).catch(() => undefined).then(() => {
      if (!current()) return;
      for (const [source, retry] of upgradeRetries) {
        if (retry.archived && (upgradedGroups.get(source) ?? source) === roomId) {
          upgradeRetries.delete(source);
          upgradeRetryAt = Math.min(upgradeRetryAt, Date.now());
        }
      }
    });
  }
  async function localSources() {
    const db = getDbClient().drizzle;
    const result = await local.listGroups();
    if (!result.ok) throw new Error('LOCAL_HISTORY_UNAVAILABLE');
    const links = await db.select({ routeKey: botSessionLinks.routeKey }).from(botSessionLinks).where(eq(botSessionLinks.role, 'group'));
    // Server Agent lane metadata created by the old test adapter is not local history.
    const mirrors = new Set(links.flatMap(link => /^group:([^:]+):access:/.exec(link.routeKey ?? '')?.[1] ?? []));
    return result.groups.filter(group => !mirrors.has(group.id) && !workspaces().read(group.id));
  }
  /**
   * Final group → room answers of this account/endpoint: a server room stays a server room and an
   * upgraded history keeps its room. A pending upgrade is never cached, so it is asked again.
   */
  const resolvedGroups = new Map<string, string>();
  const resolveGroup = async (groupId: string) => {
    const known = resolvedGroups.get(groupId);
    if (known) { void ensureRegistered(); return known; }
    await ensureRegistered();
    if (upgradedGroups.has(groupId)) return upgradedGroups.get(groupId)!;
    // A server room has no local row; only an existing local history may still need its upgrade.
    const [localRow] = await getDbClient().drizzle.select({ id: botGroups.id }).from(botGroups).where(eq(botGroups.id, groupId)).limit(1);
    if (localRow && (await localSources()).some(group => group.id === groupId)) {
      await ensureUpgrade('foreground');
      if (!upgradedGroups.has(groupId)) {
        // A room also carries a local row for its lane metadata, and that row starts to look like
        // an unimported history once those lanes are gone. An id that answers with a room is the
        // room; only a history the server has never seen is still pending. Remember it through
        // resolvedGroups only: upgradedGroups also fans each room change out to its source id.
        const existing = await groupSnapshot(groupId).catch(error => {
          if (error instanceof ChatResponseError && [403, 404].includes(error.status)) return null;
          throw error;
        });
        if (!existing) throw new Error('IMPORT_PENDING');
      }
    }
    const room = upgradedGroups.get(groupId) ?? groupId;
    if (current()) resolvedGroups.set(groupId, room);
    return room;
  };
  /** Publish one companion's name and avatar to its actor (home copy only). */
  async function publishActorProfile(profile: typeof profiles[number], found: Actor, request: typeof workApi) {
    // Only the confirmed home installation publishes (same predicate as claiming work).
    if (companionHome && (found.homeDeviceId !== selfDeviceId || !!companion?.isShadowed(profile.id)
      || !companion?.installConfirmed(profile.id))) return;
    const saved = companionHome ? await readCompanionActorProfile(profile.id) : { profile, keepCloudAvatar: false };
    if (saved.profile.status !== 'active') return;
    const assertCurrent = () => { if (!current()) throw new Error('OWNER_CHANGED'); };
    await publishCompanionActorProfile({
      actor: found, ...saved, assertCurrent, api: request, readAvatar: readMedia,
      async uploadAvatar(media) {
        const uploaded = await uploadPublicAsset({ fetchImpl: net.fetch, getBaseUrl: () => getClientEndpoint('ossApiBaseUrl'), getToken: getAccessToken },
          { scene: 'avatar', contentType: media.mimeType, body: media.buffer });
        if (!uploaded.ok) throw new Error('AVATAR_UPLOAD_FAILED');
        return uploaded.publicUrl;
      },
    });
  }
  /**
   * Read and send paths use the registration they already have and refresh it in the background
   * (one-minute actor refresh, five-minute profile refresh and the auth backoff); only the
   * first registration of this account is awaited. Management paths that map local companions to
   * actors still await foreground registration.
   */
  function ensureRegistered(): Promise<void> {
    if (!selfId) return register('foreground');
    void register('background').catch(() => undefined);
    return Promise.resolve();
  }
  /** Changes to names, avatars or local companions alter every projection, including reused summaries. */
  let registryKey = '';
  async function register(mode: 'background' | 'foreground', foregroundApi = api): Promise<void> {
    const refreshActors = groupIdentity.pending();
    if (refreshActors) return mode === 'background' ? refreshActors : refreshActors.catch(error => {
      // A user action may share a passive refresh, but an unsent background
      // request is not a failed user request. Continue in the action's channel.
      if (error instanceof WorkRequestDeferred) return register('foreground', foregroundApi);
      throw error;
    });
    if (selfId && groupIdentity.fresh() && !actorsStale) return;
    if (mode === 'background') {
      workGate.check();
      if (Date.now() < registrationRetryAt) throw new ChatResponseError('REGISTRATION_RETRY', 503, registrationRetryAt);
    }
    const request = mode === 'foreground' ? foregroundApi : workApi;
    return groupIdentity.refresh(() => (async () => {
      actorsStale = false;
      const profileRevision = localProfilesRevision;
      profiles = await getDbClient().drizzle.select().from(botProfiles).where(undefined);
      localProfilesRead = profileRevision;
      const me = await readChatMe(request);
      selfId = me.actor.id;
      const groupCaps = chatGroupCapabilities(me);
      supportsMessageReaders = groupCaps.supportsMessageReaders;
      supportsExecutor = (me.capabilities as { executionExecutor?: number } | undefined)?.executionExecutor === 1;
      supportsPersonalMentionHistory = groupCaps.supportsPersonalMentionHistory;
      supportsGroupThreadIndex = groupCaps.supportsGroupThreadIndex === true;
      personalMaskTools = (me.capabilities as { personalMaskTools?: number } | undefined)?.personalMaskTools === 1;
      supportsMaskHistory = (me.capabilities as { personalMask?: number } | undefined)?.personalMask === 1;
      personalMask = BOT_GROUP_PERSONAL_REPLIES_ENABLED && supportsMaskHistory;
      supportsDissolve = groupCaps.supportsDissolve;
      supportsListRemoval = groupCaps.supportsListRemoval;
      supportsMemberAvatar = groupCaps.supportsMemberAvatar;
      boundAssistantDevice = me.capabilities?.groupAssistantDevice === 1;
      supportsNotificationSettings = groupCaps.supportsNotificationSettings;
      supportsMentionAudiences = groupCaps.supportsMentionAudiences;
      supportsMemberMentionAll = groupCaps.supportsMemberMentionAll;
      supportsMemberInvites = groupCaps.supportsMemberInvites;
      supportsPublicAddress = groupCaps.supportsPublicAddress;
      supportsMessageSearch = (me.capabilities as { messageSearch?: number } | undefined)?.messageSearch === 1;
      groupDiscussionParity = me.capabilities?.groupDiscussionParity === 1;
      independentReplies = groupCaps.independentReplies;
      singleSpeaker = me.capabilities?.groupSingleSpeaker === 1;
      supportsGroupProject = (me.capabilities as { groupProject?: number } | undefined)?.groupProject === 1;
      supportsGroupProjectGit = supportsGroupProject && (me.capabilities as { groupProjectGit?: number } | undefined)?.groupProjectGit === 1;
      supportsTeammateMentions = (me.capabilities as { groupTeammateMentions?: number } | undefined)?.groupTeammateMentions === 1;
      assistantActorId = groupAssistantId(me);
      // The read-only probe covers ordinary and member-joined queues only. AI reply work and
      // digests are found by the idle mask claim, so a server offering them keeps idle claims.
      const probing = me.capabilities?.workAvailabilityVersion === 1 && !personalMask;
      if (probing !== workAvailability) { workAvailability = probing; workPolling.reset(); }
      workNotifications = me.capabilities?.workNotificationsVersion === 1;
      if (!workNotifications) workPolling.shortenIdle();
      selfDeviceId = typeof me.deviceId === 'string' && me.deviceId ? me.deviceId : null;
      companionHome = !!deps.companionCloud && me.capabilities?.companionHome === true && !!selfDeviceId;
      companionStore = (me.capabilities as { companionStore?: number } | undefined)?.companionStore === 1;
      // Work in a 1:1 room is only claimed by a copy that hands it to the companion's main task;
      // a server without the capability never sees the field (its strict contract would reject it).
      directRoomClaims = companionHome && me.capabilities?.directRoomClaim === true;
      // Refresh from the issuing auth server, never overwrite with a stale device cache.
      if (Date.now() - profileRefreshedAt > PROFILE_REFRESH_MS) {
        await request('/profile/refresh', 'POST').then(() => { profileRefreshedAt = Date.now(); }).catch(() => undefined);
      }
      // A report arriving while this read is in flight may postdate it and stays excluded.
      const reread = [...disabledUntilRead];
      actors = await readChatActors(request);
      for (const actorId of reread) disabledUntilRead.delete(actorId);
      for (const profile of profiles.filter(p => p.status === 'active')) {
        if (actors.some(a => a.kind === 'bot' && a.externalId === profile.id)) continue;
        actors.push(await request<Actor>('/actors', 'POST', { operationId: randomUUID(), kind: 'bot', externalId: profile.id, name: profile.displayName }));
      }
      // Homes first: only the home's own copy may publish the companion's name and avatar.
      await syncCompanionHomes(request);
      const failures = new Map<string, unknown>();
      for (const profile of profiles.filter(p => p.status === 'active')) {
        const found = actors.find(a => a.kind === 'bot' && a.externalId === profile.id);
        if (!found) continue;
        try { await publishActorProfile(profile, found, request); } catch (error) {
          if (!current()) throw error;
          failures.set(profile.id, error);
          deps.log?.warn('Companion name / avatar not published', { actorId: found.id, ...chatErrorDiagnostic(error) });
        }
      }
      profileFailures = failures;
      registrationFailures = 0; registrationRetryAt = 0;
      const key = JSON.stringify([selfId, assistantActorId, actors.map(a => [a.id, a.kind, a.externalId, a.name, a.avatar ?? null]),
        profiles.map(p => [p.id, p.status, p.displayName, p.avatar, p.avatarColor])]);
      if (key !== registryKey) {
        const replaced = registryKey !== '';
        registryKey = key; summaries.clear(); inactiveSummaries.clear(); snapshots.clear(); verifiedGroups.clear();
        // A list or room read may have finished on the old registry while this ran (a background
        // refresh, or actor.changed racing its own list notice): tell them to read again.
        if (replaced) { changed(''); for (const roomId of rooms.keys()) changed(roomId); }
      }
    })().catch(error => {
      // A forced refresh consumes the stale flag before I/O. On failure, keep it
      // pending so a recent successful pass cannot defer recovery for a minute.
      actorsStale = true;
      if (!(error instanceof WorkRequestDeferred)) {
        registrationFailures++;
        registrationRetryAt = Math.max(workGate.until, Date.now() + Math.min(60_000, 2_000 * 2 ** Math.min(registrationFailures - 1, 5)));
      }
      throw error;
    }), current);
  }
  /** Claim empty homes for this computer and publish where every companion runs. */
  async function syncCompanionHomes(request: typeof workApi) {
    const host = deps.companionCloud;
    if (!host || !current()) return;
    if (!companionHome || !selfDeviceId) {
      companion?.dispose(); companion = undefined;
      host.homes.update(companionSnapshot({ enabled: false, selfDeviceId, humanActorId: selfId || null, actors: [] }));
      return;
    }
    const self = selfDeviceId;
    if (companion && companionSelf !== self) { companion.dispose(); companion = undefined; }
    companionSelf = self;
    companion ??= startCompanionCloud({ api, backgroundMirror: { api: backgroundApi, check: backgroundGate.check }, backgroundIdentity: { api: workApi, isDeferred: error => error instanceof WorkRequestDeferred },
      host, endpoint: config.baseUrl, humanActorId: selfId, selfDeviceId: self, current, log: deps.log,
      transcript: deps.chatHistoryStore ? async (roomId, actorId, refresh) => {
        // Keep message-time ordering for imported history, but reuse covered pages after delta sync.
        const cache = history()!;
        const key = `${actorId}:${roomId}`;
        if (refresh) cache.invalidate(roomId);
        for (let attempt = 0; attempt < 3; attempt++) {
          const snapshot = await cache.snapshot(roomId);
          const previous = transcriptViews.get(key);
          // Even older pages pass ensure() for expiry, reconnect and authorization.
          // Unchanged room revisions can reuse the sorted transcript without rescanning 500 pages.
          if (previous?.generation === snapshot.cacheGeneration && previous.cursor === snapshot.cursor) return previous.messages;
          const messages = await readAllRoomMessages(async <T>(route: string): Promise<T> => {
            const query = new URL(`https://chat.invalid${route}`).searchParams;
            return await cache.page(roomId, query) as T;
          }, roomId, actorId);
          if (cache.generation(roomId) === snapshot.cacheGeneration) {
            transcriptViews.set(key, { generation: snapshot.cacheGeneration, cursor: snapshot.cursor, messages });
            return messages;
          }
        }
        throw new Error('CHAT_HISTORY_CHANGED');
      } : undefined,
      bots: () => actors.filter(a => a.kind === 'bot' && !a.disabled && a.homeDeviceId === self && localBot(a.id)?.status === 'active'
        && !companion?.isShadowed(a.externalId)).map(a => ({ botId: a.externalId, actorId: a.id, name: a.name })),
      paused: botId => profiles.find(p => p.id === botId)?.status === 'paused',
      actors: () => actors, refresh: () => refreshHomes('background'), refreshForeground: () => refreshHomes('foreground'),
      publish: publishHomes, syncProfile: syncActorProfiles,
      // A copy that stops or starts being hidden changes who can follow tasks (the built-in follow-up routine).
      onShadowChanged: signalBotProfilesChanged,
      // The owner's attachments go with the conversation; other devices download them from the room.
      media: { upload: async (room, source, files, author) => {
        // The conversation mirror is not a file backup: large files stay a name in the room.
        for (const file of files) if (file.path && (await fsp.stat(file.path)).size > MIRROR_ATTACHMENT_MAX_BYTES) throw new Error('ATTACHMENT_TOO_LARGE');
        return media.upload(room, source, files, author);
      }, download: (room, mediaId) => media.download(room, mediaId) },
      store: { enabled: () => companionStore, transfer: media.companionTransfer } });
    const runtime = companion;
    await registerCompanionHomes({ api: request, selfDeviceId: self, actors, log: deps.log,
      botIds: profiles.filter(p => p.status === 'active').map(p => p.id), isDemoted: botId => runtime.state.isDemoted(botId) });
    if (!current()) return;
    await runtime.reconcile(profiles.map(p => ({ id: p.id, status: p.status })));
    publishHomes();
  }
  function publishHomes() {
    const host = deps.companionCloud;
    if (!host || !current() || !companionHome || !companion) return;
    const shadows = companion.shadowIds();
    // Persist demotion so it holds before the next /me, offline, and with the feature off.
    const key = JSON.stringify(shadows);
    if (key !== savedShadows) {
      try { host.shadows?.write(shadows); savedShadows = key; } catch (error) { deps.log?.warn('Companion shadow list not saved', chatErrorDiagnostic(error)); }
    }
    if (key !== JSON.stringify(host.homes.persistedShadows())) host.homes.setPersistedShadows(shadows);
    host.homes.update(companionSnapshot({ enabled: true, selfDeviceId, humanActorId: selfId, actors, demotedBotIds: shadows,
      profileFailure: companion.profileFailure, needsModelSetup: companion.needsModelSetup }));
  }
  /** Publish name and avatar now (before handing `botId` over); unlike refreshHomes, its failure surfaces. */
  async function syncActorProfiles(botId: string) {
    actorsStale = true;
    // A pass already in flight may have read the profiles before the latest edit.
    await groupIdentity.pending()?.catch(() => undefined);
    await register('foreground');
    const failure = profileFailures.get(botId);
    if (failure) throw failure;
  }
  /** Another device moved a companion: re-read actors now instead of after the throttle. */
  async function refreshHomes(mode: 'background' | 'foreground') {
    actorsStale = true;
    // A refresh already in flight may have read the previous actor list.
    await groupIdentity.pending()?.catch(() => undefined);
    if (!actorsStale || !current()) return;
    await register(mode).then(() => triggerClaim(undefined, 'reconnect')).catch(error => deps.log?.warn('Companion home refresh failed', chatErrorDiagnostic(error)));
  }
  /**
   * Follow a room from a cursor whose state has already been read. A snapshot cursor skips
   * replaying the room's whole change log, one full re-read per hundred old changes.
   */
  function subscribe(roomId: string, cursor = '0') {
    const fresh = !rooms.has(roomId); advanceRoom(roomId, cursor);
    if (fresh && connected && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'subscribe', scope: `conversation:${roomId}`, after: cursor }));
    // A step that ended while nothing followed the room sends no event from this cursor on.
    if (fresh) autoContinuePlans(roomId);
  }
  function connect() {
    if (!current()) return;
    const url = new URL(`${config.baseUrl}/v1/ws`);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url); socket = ws;
    ws.on('open', () => {
      if (!current() || socket !== ws) { ws.close(); return; }
      ws.send(JSON.stringify({ type: 'auth', token: getAccessToken() }));
    });
    let frames = Promise.resolve();
    let listRetry: ReturnType<typeof setTimeout> | undefined;
    interface RoomReset { timer?: ReturnType<typeof setTimeout> }
    const resetRetries = new Map<string, RoomReset>();
    function resetRoom(roomId: string, reset: RoomReset) {
      const ownsReset = () => resetRetries.get(roomId) === reset;
      const active = () => current() && socket === ws && ws.readyState === WebSocket.OPEN && rooms.has(roomId);
      if (!ownsReset()) return;
      if (!active()) { resetRetries.delete(roomId); return; }
      void api<Snapshot>(`/conversations/${roomId}/snapshot`).then(value => {
        if (!ownsReset()) return;
        resetRetries.delete(roomId);
        if (!active()) return;
        if (isInactiveRoom(value.room)) {
          stopFollowingInactiveRoom(roomId, Boolean(value.room.dissolved_at));
          threads.reset();
          forgetRoomThreadIndex(roomId);
          resetReactions(roomId);
          changed(roomId);
          return;
        }
        advanceRoom(roomId, value.cursor);
        // Edits and deletions before the new cursor will never be pushed, and history_from may have narrowed.
        threads.reset();
        forgetRoomThreadIndex(roomId);
        resetReactions(roomId);
        if (personalList.hidden(roomId)) autoContinuePlans(roomId);
        else changed(roomId);
        ws.send(JSON.stringify({ type: 'subscribe', scope: `conversation:${roomId}`, after: value.cursor }));
      }).catch(error => {
        if (!ownsReset()) return;
        if (!active()) { resetRetries.delete(roomId); return; }
        if (!(error instanceof SnapshotReadDeferred) && workError(error).status !== 429) { ws.close(); return; }
        const delay = Math.min(2_147_483_647, Math.max(1, snapshotRetryAt - Date.now()));
        reset.timer = setTimeout(() => resetRoom(roomId, reset), delay);
        reset.timer.unref?.();
      });
    }
    const syncReadyList = () => {
      clearTimeout(listRetry);
      if (!current() || socket !== ws || ws.readyState !== WebSocket.OPEN) return;
      void syncPersonalList(true, backgroundApi).then(() => {
        if (!current() || socket !== ws || ws.readyState !== WebSocket.OPEN) return;
        const subscribed = [...rooms.keys()];
        for (const roomId of subscribed) {
          if (!personalList.hidden(roomId)) changed(roomId, false, false);
          autoContinuePlans(roomId);
        }
        changed('');
        for (const roomId of subscribed) scheduleGroupAttention(roomId);
      }).catch(error => {
        if (!current() || socket !== ws || ws.readyState !== WebSocket.OPEN) return;
        if (workError(error).status !== 429 && !(error instanceof WorkRequestDeferred)) { ws.close(); return; }
        backgroundGate.observe(error); // An in-flight foreground list read may have been shared.
        listRetry = setTimeout(syncReadyList, Math.max(1, backgroundGate.until - Date.now()));
        listRetry.unref?.();
      });
    };
    ws.on('message', raw => { frames = frames.then(async () => {
      if (!current() || socket !== ws) return;
      try {
        const event = JSON.parse(String(raw));
        if (event.type === 'ready') {
          notificationBaselines.clear();
          // Receipts sent while disconnected are gone: lists and layered positions start over from the server.
          messageReaders.clear(); messageReadersEpoch++; othersRead.clear();
          triggerClaim(undefined, 'reconnect');
          for (const cache of histories.values()) cache.reconnect();
          reconnectDelay = 500; connected = true;
          threads.reset();
          // Replay and list sync may lag behind ready. Fence all snapshot reads,
          // including rooms whose first read has not reached subscribe yet.
          snapshotConnection += 1;
          snapshots.clear();
          for (const roomId of rooms.keys()) invalidate(roomId);
          ws.send(JSON.stringify({ type: 'subscribe', scope: `actor:${selfId}`, after: actorCursor }));
          for (const [roomId, cursor] of rooms) ws.send(JSON.stringify({ type: 'subscribe', scope: `conversation:${roomId}`, after: cursor }));
          // A throttled HTTP list read does not invalidate the authenticated socket.
          syncReadyList();
          void flushOptimisticReads(undefined, true);
        } else if (event.type === 'changes') {
          // Durable UI projections commit before ACK. Serial frames preserve the cursor order.
          if (event.scope.startsWith('conversation:')) {
            const roomId = event.scope.slice(13);
            await history()?.receive(roomId, event, rooms.get(roomId));
            if (!current() || socket !== ws) return;
            const roomChanges = (event.changes ?? []) as Array<{ type?: string; data?: { dissolvedAt?: unknown; archived?: unknown } }>;
            let roomDissolved = false;
            let roomArchived: boolean | undefined;
            for (const change of roomChanges) {
              if (change.type !== 'conversation.updated') continue;
              if (change.data?.dissolvedAt) roomDissolved = true;
              if (typeof change.data?.archived === 'boolean') roomArchived = change.data.archived;
            }
            if (roomDissolved || roomArchived === true) stopFollowingInactiveRoom(roomId, roomDissolved);
            else if (roomArchived === false) inactiveSummaries.delete(roomId);
            if (rooms.has(roomId)) advanceRoom(roomId, event.cursor);
            const hiddenRoom = personalList.hidden(roomId);
            if (!hiddenRoom) {
              for (const change of event.changes ?? []) {
                if (change.type === 'message.created' && typeof change.entityId === 'string' && id.safeParse(change.entityId).success)
                  chatNotifications?.enqueue(roomId, change.entityId);
                if (change.type === 'message.updated' || change.type === 'message.deleted') {
                  threads.invalidate(roomId, change.entityId);
                  if (typeof change.entityId === 'string') {
                    const entityId = change.entityId;
                    const data = (change as { data?: { threadRootId?: string | null; message?: { threadRootId?: string | null } } }).data;
                    const targetRootId = (typeof data?.threadRootId === 'string' && data.threadRootId)
                      || (typeof data?.message?.threadRootId === 'string' && data.message.threadRootId)
                      || (backfilledThreadMessages.get(roomId)?.get(entityId) ?? mentionThreadMessages.get(roomId)?.get(entityId)
                        ?? history()?.cachedMessages<Message>(roomId).find(m => m.id === entityId))?.threadRootId
                      || null;
                    backfilledThreadMessages.get(roomId)?.delete(entityId);
                    mentionThreadMessages.get(roomId)?.delete(entityId);
                    const cachedIndex = threadIndexCache.peek(roomId);
                    if (cachedIndex && (entityId in cachedIndex.entries || (targetRootId && targetRootId in cachedIndex.entries))) {
                      const nextEntries = { ...cachedIndex.entries };
                      if (entityId in nextEntries) {
                        if (change.type === 'message.deleted') delete nextEntries[entityId];
                        else nextEntries[entityId] = { ...nextEntries[entityId]!, dirty: true, rootResolved: false };
                      } else if (targetRootId) {
                        nextEntries[targetRootId] = { ...nextEntries[targetRootId]!, dirty: true };
                      }
                      threadIndexCache.save(roomId, { ...cachedIndex, entries: nextEntries });
                    }
                  }
                }
                if (change.type === 'reaction.changed' && typeof change.entityId === 'string') bumpMessageReactions(roomId, change.entityId);
              }
              const createdIds = new Set((event.changes ?? []).flatMap((change: { type?: string; entityId?: string }) =>
                change.type === 'message.created' && change.entityId ? [change.entityId] : []));
              const committed = history()?.committedSnapshot<Snapshot>(roomId);
              if (committed) void publishMessages(roomId, committed.messages.filter(message => createdIds.has(message.id)))
                .catch(error => deps.log?.warn('Chat message presentation failed', chatErrorDiagnostic(error)));
              changed(roomId, true);
            }
            const changes: unknown[] = Array.isArray(event.changes) ? event.changes : [];
            for (const change of changes) {
              const value = change as { type?: unknown; data?: { status?: unknown; botId?: unknown } } | null;
              if (value?.type === 'execution.changed' && value.data?.status === 'queued' && typeof value.data?.botId === 'string')
                noteUnresolvedWork(value.data.botId, roomId);
            }
            const types = changes.map(change => (change as { type?: unknown } | null)?.type);
            // Lease renewals append no change; ordinary chatter cannot revoke a lease, so it does
            // not renew one either. Any other or unknown change re-checks the room's running work.
            if (!types.length || types.some(type => typeof type !== 'string' || !CHATTER_CHANGES.has(type))) {
              executionCore.checkRoomLeases(roomId);
              // A step ends with an execution change, wherever its companion ran.
              if (rooms.has(roomId)) autoContinuePlans(roomId);
            }
            if (changes.some(queuedForThisDevice)) {
              for (const change of changes) {
                const value = change as { entityId?: unknown; data?: { botId?: unknown } };
                if (!queuedForThisDevice(change) || typeof value.entityId !== 'string' || typeof value.data?.botId !== 'string') continue;
                // The group's Cindy adds no hint from the room stream (it carries other members' requests too),
                // but its own execution waiting out an empty claim is asked again at once, without restarting the ladder.
                if (value.data.botId === assistantActorId) {
                  executionCore.noteQueuedExecution(value.data.botId, value.entityId, roomId);
                  continue;
                }
                // Only companions this installation claims for: other notices would never be read.
                const botActor = actors.find(a => a.id === value.data!.botId);
                if (!botActor || !claimable(botActor)) continue;
                executionCore.noteQueuedExecution(value.data.botId, value.entityId, roomId);
              }
              const targets = changes.filter(queuedForThisDevice).map(change => (change as { data?: { botId?: string } }).data?.botId);
              triggerClaim(targets.every((value): value is string => typeof value === 'string') ? targets : undefined);
            }
          }
          else {
            const readChanges = new Map<string, unknown[]>();
            const roomUpdates = new Map<string, { dissolved: boolean; archived?: boolean }>();
            for (const change of event.changes ?? []) {
              if (change.type === 'work.available' && Array.isArray(change.data?.work)) {
                const targets: string[] = [];
                for (const hint of change.data.work) {
                  if (!id.safeParse(hint?.botId).success || !id.safeParse(hint?.conversationId).success) continue;
                  noteUnresolvedWork(hint.botId, hint.conversationId);
                  // The group's Cindy has no actor of ours. This stream carries only this account's own
                  // requests, so its room is noted as a companion's is: while Cindy is busy in another
                  // conversation only noted rooms are read (#10454). Noted only while it is polled here.
                  if (hint.botId === assistantActorId) {
                    if (boundAssistantDevice && selfId) executionCore.noteRoomWork(hint.botId, hint.conversationId);
                    targets.push(hint.botId); continue;
                  }
                  const bot = actors.find(actor => actor.id === hint.botId);
                  if (!bot || !claimable(bot)) continue;
                  executionCore.noteRoomWork(bot.id, hint.conversationId);
                  targets.push(bot.id);
                }
                if (targets.length) triggerClaim(targets);
              }
              if (change.type === 'mask.changed' && typeof change.entityId === 'string') {
                changed(change.entityId);
                executionCore.checkRoomLeases(change.entityId, 'any');
              }
              if (change.type === 'conversation.list.changed') personalList.merge(change.data);
              // Only the account's own preferences reach this actor scope; consumers read the key themselves.
              if (change.type === 'preference.changed' && typeof change.entityId === 'string') deps.onAccountPreferenceChanged?.(change.entityId);
              if (change.type === 'conversation.updated' && typeof change.entityId === 'string') {
                const state = roomUpdates.get(change.entityId) ?? { dissolved: false };
                if (change.data?.dissolvedAt) state.dissolved = true;
                if (typeof change.data?.archived === 'boolean') state.archived = change.data.archived;
                roomUpdates.set(change.entityId, state);
              }
              if (change.type === 'membership.changed') membershipChanged(change.entityId);
              else if (change.type === 'conversation.updated') changed(change.entityId);
              // A Thread read on another device clears its unread here too.
              if (change.type === 'read.changed' && typeof change.entityId === 'string') {
                const reads = readChanges.get(change.entityId) ?? [];
                reads.push(change.data); readChanges.set(change.entityId, reads);
              }
            }
            for (const [roomId, state] of roomUpdates) {
              if (state.dissolved || state.archived === true) stopFollowingInactiveRoom(roomId, state.dissolved);
              else if (state.archived === false) inactiveSummaries.delete(roomId);
            }
            for (const [roomId, reads] of readChanges) {
              const cache = history();
              if (!await cache?.readState(roomId, reads)) cache?.invalidate(roomId, true);
              changed(roomId, true);
            }
            if ((event.changes ?? []).some((change: { type?: unknown }) => change?.type === 'actor.changed')) void refreshHomes('background');
            changed('');
            actorCursor = event.cursor;
          }
          ws.send(JSON.stringify({ type: 'ack', scope: event.scope, cursor: event.cursor }));
        } else if (event.type === 'ephemeral' && event.scope === `actor:${selfId}`) {
          // Someone read my messages: the server sends this to the author only. Lossy and not part of the
          // change log, so no ack, lease check or snapshot read; a snapshot or the read list is authoritative
          // and this only moves the positions shown meanwhile.
          const receipt = supportsMessageReaders ? parseReadReceiptFrame(event, selfId) : null;
          if (receipt && rooms.has(receipt.conversationId)) {
            forgetMessageReaders(receipt.conversationId);
            if (othersRead.advance(receipt.conversationId, receipt.advances)) refreshReadReceipts(receipt.conversationId);
          }
        } else if (event.type === 'scope_error' && event.scope === `actor:${selfId}`) {
          if (event.error?.code === 'CURSOR_AHEAD') {
            actorCursor = '0'; workPolling.reset();
            ws.send(JSON.stringify({ type: 'subscribe', scope: event.scope, after: actorCursor }));
            return;
          }
          const head = event.error?.details?.head;
          if (event.error?.code !== 'RESET_REQUIRED' || typeof head !== 'string' || !/^\d+$/.test(head)) { ws.close(); return; }
          void (async () => {
            if (supportsListRemoval) await personalList.resync(api);
            for (const cache of histories.values()) cache.reconnect();
            // The skipped notices may include actor.changed (a home move): re-read actors and
            // homes before claiming from the new head. A deferred refresh stays pending for the tick.
            await refreshHomes('background');
            if (!current() || socket !== ws || ws.readyState !== WebSocket.OPEN) return;
            for (const roomId of rooms.keys()) changed(roomId);
            changed('');
            actorCursor = head;
            triggerClaim(undefined, 'reconnect');
            ws.send(JSON.stringify({ type: 'subscribe', scope: event.scope, after: head }));
          })().catch(() => ws.close());
        } else if (event.type === 'scope_error' && event.scope.startsWith('conversation:')) {
          const roomId = event.scope.slice(13);
          if (event.error?.code === 'RESET_REQUIRED' && resetRetries.has(roomId)) return;
          displayHistory.forget(roomId);
          await history()?.clear(roomId);
          if (event.error?.code === 'RESET_REQUIRED') {
            if (!rooms.has(roomId)) return;
            const reset = {};
            resetRetries.set(roomId, reset);
            resetRoom(roomId, reset);
          } else {
            clearTimeout(resetRetries.get(roomId)?.timer);
            resetRetries.delete(roomId);
            rooms.delete(roomId);
            othersRead.forget(roomId); forgetMessageReaders(roomId); optimisticReads.forgetRoom(roomId);
            clearGroupAttention(roomId);
            clearRoomAttachmentTimers(roomId);
            displayHistory.forget(roomId); forgetRoomThreadIndex(roomId); groupSend.forgetRoom(roomId);
            // Access may come back with a narrower history; re-read every reference.
            threads.reset();
            changed(roomId);
          }
        }
      } catch { ws.close(); }
    }).catch(() => ws.close()); });
    ws.on('error', () => ws.close());
    ws.on('close', () => {
      clearTimeout(listRetry);
      for (const reset of resetRetries.values()) clearTimeout(reset.timer);
      resetRetries.clear();
      if (!current() || socket !== ws) return;
      const wasConnected = connected;
      connected = false;
      // Already-scheduled connected waits must obey the disconnected fallback too.
      workPolling.shortenIdle();
      // A failed handshake introduced no new synchronization gap. Rechecking the
      // same HTTP cache on every failed attempt would repeatedly download snapshots.
      if (wasConnected) for (const cache of histories.values()) cache.reconnect();
      reconnect = setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 15000);
    });
  }
  async function readSnapshot(roomId: string) {
    id.parse(roomId); await ensureRegistered();
    const read = generation(roomId);
    const connection = snapshotConnection;
    const value = await readChatSnapshot(api, roomId);
    optimisticReads.reconcileReads(roomId, value.reads);
    if (value.room.dissolved_at) retirePlanning(roomId);
    // A prior connection or room change makes this answer ineligible for reuse.
    if (current() && snapshotConnection === connection && generation(roomId) === read) {
      snapshots.set(roomId, { value, generation: read, at: Date.now() });
      publishGroupAttention(value);
    }
    return value;
  }

  function publishGroupAttention(s: Snapshot): void {
    if (!current() || (!deps.onChatGroupAttention && !deps.onChatMessageNotification) || !isGroupRoom(s.room)) return;
    if (!notificationBaselines.has(s.room.id)) notificationBaselines.set(s.room.id,
      s.messages.reduce((max, message) => BigInt(message.seq) > max ? BigInt(message.seq) : max, 0n));
    if (!deps.onChatGroupAttention) return;
    s = shownSnapshot(withOptimisticReads(s.room.id, s));
    const unavailable = personalList.hidden(s.room.id) || isInactiveRoom(s.room) || s.members.some(m => m.id === selfId && m.state !== 'joined');
    const selected = unavailable ? null : selectChatAttentionMessage(s, selfId);
    if (!selected) { clearGroupAttention(s.room.id); return; }
    const view = messageView(selected, s.members, s.members);
    const preview = notificationPreview(botGroupMessageSummaryText(view) || mediaNames(selected), 240)
      || t('settings.notifications.chat.message');
    const context = selected.threadRootId ? `${t('settings.notifications.chat.thread')} · ` : '';
    attentionGroups.add(s.room.id);
    deps.onChatGroupAttention(s.room.id, {
      groupId: s.room.id, name: s.room.name, messageId: selected.id,
      ...(selected.threadRootId ? { threadRootId: selected.threadRootId } : {}),
      mentioned: selected.mentions?.includes(selfId) === true && !s.mentionReadIds?.includes(selected.id),
      preview: `${context}${notificationPreview(view.authorName)}: ${preview}`,
      lastMessageAt: Date.parse(selected.createdAt),
      members: s.members.filter(m => m.state === 'joined').slice(0, 5).map(m => ({
        name: memberName(m, s.members), avatar: m.groupAvatar ?? m.avatar ?? m.defaultAvatarUrl ?? localBot(m.id)?.avatar ?? '',
        avatarColor: localBot(m.id)?.avatarColor ?? '',
      })),
    }, current);
  }

  async function refreshGroupAttention(roomId: string): Promise<void> {
    const version = generation(roomId);
    const connection = snapshotConnection;
    try {
      backgroundGate.check();
      const value = await (history()?.snapshot<Snapshot>(roomId) ?? recentSnapshot(roomId));
      optimisticReads.reconcileReads(roomId, value.reads);
      if (current() && generation(roomId) === version && snapshotConnection === connection) {
        if (isInactiveRoom(value.room)) stopFollowingInactiveRoom(roomId, Boolean(value.room.dissolved_at));
        else publishGroupAttention(value);
      }
    } catch (error) {
      if (error instanceof WorkRequestDeferred) return;
      backgroundGate.observe(error);
      if (current() && generation(roomId) === version && snapshotConnection === connection
        && error instanceof ChatResponseError && [403, 404].includes(error.status)) clearGroupAttention(roomId);
    }
  }
  async function snapshot(roomId: string) {
    const value = await readSnapshot(roomId);
    subscribe(roomId, value.cursor);
    return value;
  }
  /**
   * The last snapshot when the room's subscription is live and has reported nothing since,
   * else a fresh read. The server still validates every write against its current state.
   */
  function recentSnapshot(roomId: string, groupOnly = false) {
    id.parse(roomId);
    const known = snapshots.get(roomId);
    if (known && hasLiveSubscription(roomId) && known.generation === generation(roomId) && Date.now() - known.at < SNAPSHOT_REUSE_MS) {
      if (groupOnly && !isGroupRoom(known.value.room)) return Promise.reject(new Error('NOT_A_GROUP'));
      void ensureRegistered();
      return Promise.resolve(known.value);
    }
    return groupOnly ? groupSnapshot(roomId) : readSnapshot(roomId);
  }
  /** A room read through a bot-group entry point; any other kind answers as a missing group and is never subscribed. */
  async function groupSnapshot(roomId: string) {
    const value = await readSnapshot(roomId);
    if (!isGroupRoom(value.room)) throw new Error('NOT_A_GROUP');
    verifiedGroups.add(roomId);
    if (!isInactiveRoom(value.room)) subscribe(roomId, value.cursor);
    else stopFollowingInactiveRoom(roomId, Boolean(value.room.dissolved_at));
    return value;
  }
  /** Notification landing opts into a direct room; ordinary group callers remain strict. */
  async function directSnapshot(roomId: string) {
    const value = await readSnapshot(roomId);
    if (value.room.kind !== 'direct') throw new Error('NOT_A_GROUP');
    subscribe(roomId, value.cursor);
    return value;
  }
  /** Every groupId entry resolves through here: a room that is not a group answers as missing before any other read or write. */
  async function groupRoom(groupId: string) {
    const room = await resolveGroup(groupId);
    if (!verifiedGroups.has(room)) await groupSnapshot(room);
    return room;
  }
  function managementActor(s: Snapshot) {
    return chatGroupManagementActor(s.members, selfId);
  }
  function invitationActor(s: Snapshot) {
    return chatGroupInvitationActor(s.members, selfId,
      supportsMemberInvites && s.room.kind === 'group' && s.room.allow_member_invites === true);
  }
  function localBot(actorId: string) {
    const actor = actors.find(a => a.id === actorId && a.kind === 'bot');
    return profiles.find(p => p.id === actor?.externalId);
  }
  const groupManagement = createChatGroupManagement({
    request: (...args) => api(...args), snapshot: groupSnapshot, recentSnapshot, cachedSnapshot: cachedRoomSnapshot, cachedMainMessageSeq, writeReadState,
    selfId: () => selfId, selfDeviceId: () => selfDeviceId, assistantActorId: () => assistantActorId,
    actors: () => actors, localStatus: actor => localBot(actor.id)?.status, capabilities: groupCapabilities,
  });
  /** This reader's read position per Thread, or null when the server keeps no read state. */
  function threadReads(s: Snapshot): Map<string, bigint> | null {
    const overlaid = withOptimisticReads(s.room.id, s);
    return overlaid.reads ? new Map(overlaid.reads.map(read => [read.thread_key, BigInt(read.read_seq)])) : null;
  }
  /**
   * Replies from others in one Thread after this reader's read position, among the snapshot's
   * newest window (bot-group-chat.md §10「话题未读与提示」). A Thread never opened counts from the start.
   */
  function threadUnread(rootId: string, messages: Message[], reads: Map<string, bigint>, mentionReadIds: string[] = []): BotGroupThreadUnread {
    const read = reads.get(rootId) ?? 0n;
    let count = 0;
    let mentioned = false;
    let latest = 0;
    for (const m of messages) {
      if (m.threadRootId !== rootId || m.deleted || m.origin === 'system' || m.authorId === selfId || BigInt(m.seq) <= read) continue;
      count += 1;
      latest = Math.max(latest, Number(m.seq));
      if (m.mentions?.includes(selfId) && !mentionReadIds.includes(m.id)) mentioned = true;
    }
    return count ? { count, mentioned, latest } : { count, mentioned };
  }
  function dedupTake<T>(items: readonly T[], keyOf: (item: T) => string, limit: number): T[] {
    const seen = new Set<string>(), out: T[] = [];
    for (const item of items) {
      const k = keyOf(item);
      if (!k || seen.has(k)) continue;
      seen.add(k); out.push(item);
      if (out.length >= limit) break;
    }
    return out;
  }
  /** The group's Threads with replies across the snapshot, read history and retained room cache, unread first, newest reply next. */
  function threadSummaries(
    roomId: string, s: Snapshot, page: Message[], rawSnapshotMessages: readonly Message[], rawPageMessages: readonly Message[],
    reads: Map<string, bigint>, hydrateHistorical = false, cachedIndex: CachedRoomThreadIndex | null = null, persistable = false,
    historyRevision?: string,
  ): { summaries: BotGroupThreadSummary[]; ready: boolean } {
    const cachedEntries = cachedIndex?.entries ?? {};
    const deletedRoots = new Set<string>(cachedIndex?.deletedRootIds ?? []);
    const knownById = new Map<string, Message>();
    for (const m of [
      ...(history()?.cachedMessages<Message>(roomId) ?? []),
      ...(backfilledThreadMessages.get(roomId)?.values() ?? []),
      ...(mentionThreadMessages.get(roomId)?.values() ?? []),
      ...page,
      ...s.messages,
    ]) {
      const existing = knownById.get(m.id);
      if (!existing || (m.revision ?? 0) >= (existing.revision ?? 0)) knownById.set(m.id, m);
    }
    const known = shownMessages([...knownById.values()], s.members, s.room.assistant_device_id ?? null);
    const rootIds = new Set<string>(Object.keys(cachedEntries));
    const priorityRootIds = new Set<string>();
    const mentionRootIds = new Set<string>();
    const followed = new Set<string>();
    const readSeqByRoot = new Map<string, bigint>();
    const repliesByRoot = new Map<string, Map<string, Message>>();
    const deletedReplyTimes = new Map<string, Set<number>>();
    const addReply = (m: Message) => {
      if (!m.threadRootId || m.deleted || m.origin === 'system') return;
      const map = repliesByRoot.get(m.threadRootId) ?? new Map<string, Message>();
      repliesByRoot.set(m.threadRootId, map);
      const existing = map.get(m.id);
      if (!existing || (m.revision ?? 0) >= (existing.revision ?? 0)) map.set(m.id, m);
    };
    for (const m of known) {
      if (m.threadRootId) {
        if (m.deleted) {
          const ts = Date.parse(m.createdAt);
          if (Number.isFinite(ts)) {
            let set = deletedReplyTimes.get(m.threadRootId);
            if (!set) { set = new Set<number>(); deletedReplyTimes.set(m.threadRootId, set); }
            set.add(ts);
          }
        } else { rootIds.add(m.threadRootId); addReply(m); }
      } else if (!m.deleted && (m.replyCount ?? 0) > 0) rootIds.add(m.id);
    }
    for (const m of mentionThreadMessages.get(roomId)?.values() ?? []) {
      if (m.threadRootId) { priorityRootIds.add(m.threadRootId); mentionRootIds.add(m.threadRootId); }
    }
    for (const read of s.reads ?? []) {
      if (read.thread_key === 'main') continue;
      if (read.following) followed.add(read.thread_key);
      if (/^\d{1,30}$/.test(read.read_seq)) {
        const seq = BigInt(read.read_seq);
        const prev = readSeqByRoot.get(read.thread_key);
        if (prev === undefined || seq > prev) readSeqByRoot.set(read.thread_key, seq);
      }
      if (deletedRoots.has(read.thread_key) && !knownById.has(read.thread_key)) continue;
      if (hydrateHistorical || knownById.has(read.thread_key) || !!cachedEntries[read.thread_key]) {
        rootIds.add(read.thread_key); priorityRootIds.add(read.thread_key);
      }
    }
    const latestSeqForRoot = (rootId: string): bigint => {
      let max = knownById.has(rootId) ? BigInt(knownById.get(rootId)!.seq) : 0n;
      const cachedSeq = cachedEntries[rootId]?.latestSeq;
      if (cachedSeq && BigInt(cachedSeq) > max) max = BigInt(cachedSeq);
      const readSeq = readSeqByRoot.get(rootId);
      if (readSeq !== undefined && readSeq > max) max = readSeq;
      for (const reply of repliesByRoot.get(rootId)?.values() ?? []) if (BigInt(reply.seq) > max) max = BigInt(reply.seq);
      return max;
    };
    const orderedRootIds = [...rootIds].sort((a, b) => {
      const mentionDiff = Number(mentionRootIds.has(b)) - Number(mentionRootIds.has(a));
      if (mentionDiff !== 0) return mentionDiff;
      const followDiff = Number(followed.has(b)) - Number(followed.has(a));
      if (followDiff !== 0) return followDiff;
      const prioDiff = Number(priorityRootIds.has(b)) - Number(priorityRootIds.has(a));
      if (prioDiff !== 0) return prioDiff;
      const seqDiff = latestSeqForRoot(b) - latestSeqForRoot(a);
      return seqDiff > 0n ? 1 : seqDiff < 0n ? -1 : 0;
    });
    // Cap legacy hydration to a stable top-N window of surviving roots well within the 120-summary
    // cache retention limit so hydrated entries cannot evict each other, while ensuring known or
    // newly-resolved deleted root tombstones cannot exhaust the window ahead of surviving threads.
    const isKnownDeletedRoot = (id: string) => deletedRoots.has(id) || knownById.get(id)?.deleted === true;
    const liveOrderedRootIds = orderedRootIds.filter(id => !isKnownDeletedRoot(id));
    const needsRemoteRoot = (id: string) =>
      !knownById.has(id) && !deletedRoots.has(id) && (!cachedEntries[id]?.rootResolved || !!cachedEntries[id]?.dirty);
    const remoteRootIds = (hydrateHistorical
      ? liveOrderedRootIds.slice(0, THREAD_HYDRATE_MAX_THREADS)
      : liveOrderedRootIds
    ).filter(needsRemoteRoot);
    const rootLookupIds = [
      ...orderedRootIds.filter(id => knownById.has(id)),
      ...remoteRootIds,
    ];
    const roots = threads.sources(
      roomId,
      rootLookupIds,
      known,
      hydrateHistorical ? { notifyOnFail: true, progressiveFlush: true } : undefined,
    );
    const resolveRoot = (rootId: string) => roots.has(rootId) ? roots.get(rootId) : knownById.get(rootId);
    for (const rootId of rootIds) {
      const resolved = resolveRoot(rootId);
      if (resolved === null || resolved?.deleted) deletedRoots.add(rootId);
      else if (resolved && !resolved.deleted) deletedRoots.delete(rootId);
    }
    const minSnapshotSeq = rawSnapshotMessages.reduce<bigint | null>((min, m) => { const seq = BigInt(m.seq); return min === null || seq < min ? seq : min; }, null);
    const shortSnapshot = rawSnapshotMessages.length < THREAD_BACKFILL_PAGE_SIZE;
    const freshlyHydratedRoots = new Set<string>();
    const needsSummaryHydration = (rootId: string): boolean => {
      if (shortSnapshot || deletedRoots.has(rootId)) return false;
      const root = resolveRoot(rootId);
      if (root === null || root?.deleted) return false;
      const liveReplies = repliesByRoot.get(rootId);
      const liveCount = liveReplies?.size ?? 0;
      const cached = cachedEntries[rootId];
      // Single-message GET /messages/:id does not populate replyCount (often 0), so reads/mentions still hydrate once.
      if (root && (root.replyCount ?? 0) === 0 && liveCount === 0 && !priorityRootIds.has(rootId) && !cached) return false;
      if (cached?.dirty) return true;
      if (cached && cached.summary.replyCount > 0 && !cached.summary.lastReply) return true;
      const target = Math.min(Math.max(root?.replyCount ?? 0, cached?.summary.replyCount ?? 0), THREAD_BACKFILL_PAGE_SIZE);
      if (target > 0 && liveCount >= target) return false;
      if (cached?.summary.lastReply && deletedReplyTimes.get(rootId)?.has(cached.summary.lastReply.createdAt)) return true;
      if (cached && cached.hydratedReplyCount > 0) {
        const cachedSeq = BigInt(cached.latestSeq);
        if (minSnapshotSeq !== null && minSnapshotSeq <= cachedSeq) return false;
        let unseenNewCount = 0;
        for (const reply of liveReplies?.values() ?? []) if (BigInt(reply.seq) > cachedSeq) unseenNewCount += 1;
        if (cached.hydratedReplyCount + unseenNewCount >= Math.max(target, 1)) return false;
      }
      return true;
    };
    const summaryCandidates = orderedRootIds
      .filter(id => {
        if (deletedRoots.has(id)) return false;
        const r = resolveRoot(id);
        return r !== null && !r?.deleted;
      })
      .slice(0, THREAD_HYDRATE_MAX_THREADS)
      .filter(needsSummaryHydration);
    if (hydrateHistorical && summaryCandidates.length) {
      const entries = summaryCandidates.map(rootId => {
        const expected = Math.max(resolveRoot(rootId)?.replyCount ?? 0, cachedEntries[rootId]?.summary.replyCount ?? 0);
        return { rootId, expectedReplyCount: expected > 0 ? expected : undefined, knownReplies: [...(repliesByRoot.get(rootId)?.values() ?? [])] };
      });
      for (const [rootId, list] of threads.summaryReplies(roomId, entries, shortSnapshot)) {
        freshlyHydratedRoots.add(rootId);
        for (const reply of list) addReply(reply);
        if (list.length) rememberThreadMessages(backfilledThreadMessages, roomId, list);
        const root = roots.get(rootId);
        if (root && !root.deleted && ((root.replyCount ?? 0) > 0 || list.length > 0)) {
          rememberThreadMessages(backfilledThreadMessages, roomId, [(root.replyCount ?? 0) >= list.length ? root : { ...root, replyCount: list.length }]);
        }
      }
    }
    const isSelfActivity = (m: Message) => !m.deleted && m.origin !== 'system' && (m.authorId === selfId || m.maskAttribution?.self.id === selfId);
    const compareSeqDesc = (a: Message, b: Message) => { const d = BigInt(b.seq) - BigInt(a.seq); return d > 0n ? 1 : d < 0n ? -1 : 0; };
    const summaries: BotGroupThreadSummary[] = [];
    const nextEntryCandidates: Array<{ entry: CachedThreadIndexEntry; summary: BotGroupThreadSummary }> = [];
    const pendingInRoom = threads.hasPending(roomId);
    for (const rootId of rootIds) {
      if (deletedRoots.has(rootId)) continue;
      const resolvedRoot = resolveRoot(rootId);
      if (resolvedRoot === null || resolvedRoot?.deleted) continue;
      const root = resolvedRoot ?? undefined;
      const cached = cachedEntries[rootId];
      const replies = [...(repliesByRoot.get(rootId)?.values() ?? [])].sort(compareSeqDesc);
      if (root && (root.replyCount ?? 0) === 0 && replies.length === 0) continue;
      const unread = threadUnread(rootId, s.messages, reads, s.mentionReadIds);
      const canMerge = !!cached && !cached.dirty && !freshlyHydratedRoots.has(rootId);
      const rootView = root ? messageView(root, s.members) : null;
      const rootPlainText = root ? threadPreviewText(root) : '';
      const rootFallback = root && !rootPlainText ? describeBotGroupThreadRootFallback(root) : null;
      const rootResolved = !!root || (!!cached?.rootResolved && !cached.dirty);
      const rootAuthorBotId = rootView ? rootView.authorBotId : (cached?.summary.rootAuthorBotId ?? null);
      const liveRootMember = !rootView && rootAuthorBotId ? s.members.find(m => (localBot(m.id)?.id ?? m.id) === rootAuthorBotId) : undefined;
      const rootAuthorName = rootView?.authorName ?? (liveRootMember ? memberName(liveRootMember, s.members) : cached?.summary.rootAuthorName ?? '');
      const rootCreatedAt = root ? Date.parse(root.createdAt) : cached?.summary.rootCreatedAt;
      const rootKind = root ? rootFallback?.kind : cached?.summary.rootKind;
      const last = replies[0], lastView = last ? messageView(last, s.members) : null;
      const liveLastReply = last && lastView ? { authorName: lastView.authorName, text: threadPreviewText(last) || mediaNames(last), createdAt: lastView.createdAt } : null;
      const cachedLastReplyStale = !!cached?.summary.lastReply && !!deletedReplyTimes.get(rootId)?.has(cached.summary.lastReply.createdAt);
      const lastReply = canMerge && cached.summary.lastReply && !cachedLastReplyStale && (!liveLastReply || cached.summary.lastReply.createdAt > liveLastReply.createdAt) ? cached.summary.lastReply : liveLastReply;
      const participated = (root ? isSelfActivity(root) : false) || replies.some(isSelfActivity) || (canMerge && cached.summary.participated === true);
      const mentions = [...(root && root.origin !== 'system' ? [root] : []), ...replies]
        .filter(m => m.authorId !== selfId && m.mentions?.includes(selfId) && m.mentionAudience !== 'humans' && m.mentionAudience !== 'everyone')
        .sort(compareSeqDesc);
      const m0 = mentions[0], m0View = m0 ? messageView(m0, s.members) : null;
      const liveMention = m0 && m0View ? { messageId: m0.id, authorName: m0View.authorName, text: threadPreviewText(m0) || mediaNames(m0), createdAt: m0View.createdAt } : null;
      const cachedMentionStale = !!cached?.summary.lastMention && knownById.has(cached.summary.lastMention.messageId);
      const lastMention = canMerge && cached.summary.lastMention && !cachedMentionStale && (!liveMention || cached.summary.lastMention.createdAt > liveMention.createdAt) ? cached.summary.lastMention : liveMention;
      const liveResponders = dedupTake(replies, r => r.authorId, 3).map(r => { const v = messageView(r, s.members); return { id: r.id, authorBotId: v.authorBotId, authorName: v.authorName }; });
      const responders = canMerge && cached.summary.responders?.length
        ? dedupTake([...liveResponders, ...[...cached.summary.responders].reverse()], r => r.authorBotId ?? r.authorName, 3).reverse()
        : [...liveResponders].reverse();
      const liveRefs = extractBotGroupThreadCodeRefsFromMessages([...replies, ...(root && root.origin !== 'system' ? [root] : [])]);
      const refs = canMerge && cached.summary.refs?.length
        ? dedupTake([...liveRefs, ...cached.summary.refs], r => `${r.provider}:${r.host ?? ''}:${r.owner}/${r.repo}:${r.kind}#${r.number}`, 8)
        : liveRefs;
      const cachedSeq = cached ? BigInt(cached.latestSeq) : 0n;
      const unseenCount = canMerge ? replies.filter(r => BigInt(r.seq) > cachedSeq).length : 0;
      const replyCount = Math.max(root?.replyCount ?? 0, replies.length, canMerge && !cachedLastReplyStale ? cached.summary.replyCount + unseenCount : 0);
      const hydratedReplyCount = (freshlyHydratedRoots.has(rootId) || shortSnapshot || (root && replies.length >= Math.min(root.replyCount ?? 0, THREAD_BACKFILL_PAGE_SIZE)))
        ? Math.max(root?.replyCount ?? 0, replies.length)
        : canMerge
          ? (minSnapshotSeq !== null && minSnapshotSeq <= cachedSeq ? Math.max(cached.hydratedReplyCount + unseenCount, root?.replyCount ?? 0, replies.length) : cached.hydratedReplyCount + unseenCount)
          : replies.length;
      const summary: BotGroupThreadSummary = {
        rootId, rootAuthorName, rootAuthorBotId,
        rootText: root ? (rootPlainText || rootFallback?.text || '') : (cached?.summary.rootText ?? ''),
        ...(rootKind ? { rootKind } : {}),
        ...(rootCreatedAt !== undefined && Number.isFinite(rootCreatedAt) ? { rootCreatedAt } : {}),
        replyCount, unread, following: followed.has(rootId),
        ...(participated ? { participated: true } : {}),
        ...(mentions.length > 0 || (canMerge && cached.summary.mentionedMe && !cachedMentionStale) ? { mentionedMe: true } : {}),
        ...(lastMention ? { lastMention } : {}),
        ...(responders.length ? { responders } : {}),
        ...(refs.length ? { refs } : {}),
        lastReply,
      };
      if (rootResolved || unread.count > 0 || !hydrateHistorical || !pendingInRoom) summaries.push(summary);
      nextEntryCandidates.push({
        summary,
        entry: {
          summary: { ...summary, unread: { count: 0, mentioned: false } },
          hydratedReplyCount, rootResolved, latestSeq: String(latestSeqForRoot(rootId)),
          ...(cached?.dirty && !freshlyHydratedRoots.has(rootId) && !(shortSnapshot && rootResolved) ? { dirty: true } : {}),
        },
      });
    }
    const isRelevant = (t: BotGroupThreadSummary) => !!(t.participated || t.mentionedMe || t.following || t.unread.mentioned);
    const sortSummaries = (a: BotGroupThreadSummary, b: BotGroupThreadSummary) =>
      Number(b.unread.count > 0) - Number(a.unread.count > 0)
      || (b.lastReply?.createdAt ?? b.rootCreatedAt ?? 0) - (a.lastReply?.createdAt ?? a.rootCreatedAt ?? 0);
    summaries.sort(sortSummaries);
    const backfillStatus = threadBackfillState.get(roomId)?.status;
    const covered = coveredThreadSeq(roomId, cachedIndex);
    const plan = threadBackfillPlan(covered, rawSnapshotMessages, rawPageMessages);
    const backfillComplete = !plan.needed;
    const persistedDeletedRoots = deletedRoots.size > 0
      ? [...deletedRoots].slice(-THREAD_INDEX_CACHE_MAX_DELETED_ROOTS)
      : undefined;
    if (persistable && /^\d{1,30}$/.test(s.cursor) && (backfillComplete || nextEntryCandidates.length > 0 || !!persistedDeletedRoots)) {
      nextEntryCandidates.sort((a, b) => sortSummaries(a.summary, b.summary));
      const kept = nextEntryCandidates.length <= THREAD_INDEX_CACHE_MAX_ENTRIES
        ? nextEntryCandidates
        : [...nextEntryCandidates.filter(c => isRelevant(c.summary)).slice(0, THREAD_RELEVANT_LIMIT), ...nextEntryCandidates.filter(c => !isRelevant(c.summary))].slice(0, THREAD_INDEX_CACHE_MAX_ENTRIES);
      const entries: Record<string, CachedThreadIndexEntry> = {};
      for (const item of kept) entries[item.summary.rootId] = item.entry;
      // Never advance the covered cursor across an unscanned gap; preserve the last verified boundary.
      const persistedCursor = backfillComplete
        ? (covered > BigInt(s.cursor) ? String(covered) : s.cursor)
        : (covered > 0n ? String(covered) : '0');
      threadIndexCache.save(roomId, {
        version: THREAD_INDEX_CACHE_VERSION, roomId,
        ...(historyRevision ? { historyRevision } : {}),
        cursor: persistedCursor,
        backfillComplete: backfillComplete || covered > 0n,
        ...(persistedDeletedRoots ? { deletedRootIds: persistedDeletedRoots } : {}),
        entries,
      });
    }
    const anyMissingRoot = remoteRootIds.some(id => !roots.has(id));
    const anyMissingReplies = !shortSnapshot && summaryCandidates.some(id => !freshlyHydratedRoots.has(id));
    const topReads = (s.reads ?? [])
      .filter(read => read.thread_key !== 'main' && !deletedRoots.has(read.thread_key))
      .sort((a, b) => {
        const followDiff = Number(b.following === true) - Number(a.following === true);
        if (followDiff !== 0) return followDiff;
        const seqA = readSeqByRoot.get(a.thread_key) ?? 0n;
        const seqB = readSeqByRoot.get(b.thread_key) ?? 0n;
        return seqB > seqA ? 1 : seqB < seqA ? -1 : 0;
      })
      .slice(0, THREAD_INDEX_CACHE_MAX_ENTRIES);
    const hasUntrackedReadThread = !hydrateHistorical
      && topReads.some(read => !knownById.has(read.thread_key) && !cachedEntries[read.thread_key]);
    const ready = backfillComplete && !hasUntrackedReadThread && !anyMissingRoot && !anyMissingReplies && !pendingInRoom && backfillStatus !== 'running';
    if (summaries.length <= THREAD_LIST_LIMIT) return { summaries, ready };
    const relevant = summaries.filter(isRelevant).slice(0, THREAD_RELEVANT_LIMIT);
    const relevantIds = new Set(relevant.map(t => t.rootId));
    const remainingBudget = Math.max(0, THREAD_LIST_LIMIT - relevant.length);
    const others = remainingBudget > 0 ? summaries.filter(t => !relevantIds.has(t.rootId)).slice(0, remainingBudget) : [];
    return { summaries: [...relevant, ...others].sort(sortSummaries), ready };
  }
  const quoteSnapshot = createChatGroupQuote(api, groupProjection);
  // Attachments are independent of the text projection. A failed object store
  // request never rejects a room/Thread; subsequent reads retry after a bounded backoff.
  // Until the bytes are here the view keeps a named placeholder in its place, so
  // a slow or failed download is shown as such instead of disappearing.
  const ATTACHMENT_RETRY_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000] as const;
  const MAX_ATTACHMENT_CLEANUP_RETRIES = 2;
  const attachmentRetryDelayMs = (error: unknown, failures: number): number => {
    const status = (error as { status?: unknown } | null)?.status;
    if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429) return 30_000;
    return ATTACHMENT_RETRY_BACKOFF_MS[Math.min(Math.max(0, failures - 1), ATTACHMENT_RETRY_BACKOFF_MS.length - 1)]!;
  };
  const downloads = new Map<string, { value?: BotGroupAttachment; retryAt: number; generation: number; failures: number; cleanupRetries: number; imageCacheCleared?: boolean; permanent?: boolean }>();
  // A page's attachments settle close together; coalesce them into one incremental
  // `attachments` push instead of re-reading the whole room and sidebar list per file.
  const attachmentRefreshes = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingAttachmentUpdates = new Map<string, Map<string, BotGroupAttachment>>();
  const attachmentCleanupRetries = new Map<string, ReturnType<typeof setTimeout>>();
  function clearRoomAttachmentTimers(roomId: string) {
    const refresh = attachmentRefreshes.get(roomId);
    if (refresh) {
      clearTimeout(refresh);
      attachmentRefreshes.delete(roomId);
    }
    pendingAttachmentUpdates.delete(roomId);
    const prefix = `${roomId}:`;
    for (const [key, timer] of attachmentCleanupRetries) {
      if (key.startsWith(prefix)) {
        clearTimeout(timer);
        attachmentCleanupRetries.delete(key);
        downloads.delete(key);
      }
    }
  }
  function scheduleCleanupRetry(roomId: string, mediaId: string, fallbackName: string, entry: { retryAt: number; generation: number; failures: number; cleanupRetries: number }) {
    const key = `${roomId}:${mediaId}`;
    const existing = attachmentCleanupRetries.get(key);
    if (existing) clearTimeout(existing);
    entry.cleanupRetries += 1;
    entry.retryAt = Infinity;
    entry.failures = 0;
    const timer = setTimeout(() => {
      attachmentCleanupRetries.delete(key);
      if (!current() || downloads.get(key) !== entry) return;
      entry.retryAt = 0;
      ensureAttachmentDownload(roomId, mediaId, fallbackName);
    }, ATTACHMENT_REFRESH_COALESCE_MS);
    timer.unref?.();
    attachmentCleanupRetries.set(key, timer);
  }
  function patchDisplayHistoryAttachments(roomId: string, updates: ReadonlyMap<string, BotGroupAttachment>) {
    if (updates.size === 0) return;
    const cachedGroup = displayHistory.read(roomId);
    if (!cachedGroup) return;
    const patchedMessages = patchBotGroupMessageAttachments(cachedGroup.messages, updates);
    if (patchedMessages !== cachedGroup.messages) {
      displayHistory.save(roomId, { ...cachedGroup, messages: patchedMessages });
    }
  }
  function emitAttachments(roomId: string, updates: ReadonlyMap<string, BotGroupAttachment>) {
    if (!current() || personalList.hidden(roomId)) return;
    patchDisplayHistoryAttachments(roomId, updates);
    const attachments = updates.size > 0 ? [...updates.values()] : undefined;
    deps.onChanged?.({ groupId: roomId, change: 'attachments', ...(attachments ? { attachments } : {}) }, scope);
    for (const [source, target] of upgradedGroups) {
      if (target === roomId) deps.onChanged?.({ groupId: source, change: 'attachments', ...(attachments ? { attachments } : {}) }, scope);
    }
  }
  function attachmentsChanged(roomId: string, settled?: BotGroupAttachment) {
    if (!current()) return;
    if (settled) {
      let bucket = pendingAttachmentUpdates.get(roomId);
      if (!bucket) {
        bucket = new Map();
        pendingAttachmentUpdates.set(roomId, bucket);
      }
      bucket.set(settled.id, settled);
    }
    if (attachmentRefreshes.has(roomId)) return;
    attachmentRefreshes.set(roomId, setTimeout(() => {
      attachmentRefreshes.delete(roomId);
      const updates = pendingAttachmentUpdates.get(roomId) ?? new Map<string, BotGroupAttachment>();
      pendingAttachmentUpdates.delete(roomId);
      emitAttachments(roomId, updates);
    }, ATTACHMENT_REFRESH_COALESCE_MS));
  }
  function ensureAttachmentDownload(roomId: string, mediaId: string, fallbackName: string, forceRetry = false): BotGroupAttachment {
    const key = `${roomId}:${mediaId}`;
    let cached = downloads.get(key);
    const priorCleanupRetries = forceRetry || cached?.value?.category === 'image' ? 0 : (cached?.cleanupRetries ?? 0);
    // Image cleanup does not own ordinary files, including still-pending transfers.
    if (cached && cached.generation !== media.cacheGeneration
      && (cached.value?.category === 'image' || (cached.imageCacheCleared && cached.cleanupRetries < MAX_ATTACHMENT_CLEANUP_RETRIES))
      && !attachmentCleanupRetries.has(key)) cached = undefined;
    if (forceRetry && cached && !cached.value && (cached.retryAt !== Infinity || attachmentCleanupRetries.has(key))) {
      cached = undefined;
    }
    if (!cached || (!cached.value && !cached.permanent && Date.now() >= cached.retryAt)) {
      const pendingRetry = attachmentCleanupRetries.get(key);
      if (pendingRetry) {
        clearTimeout(pendingRetry);
        attachmentCleanupRetries.delete(key);
      }
      const priorFailures = forceRetry ? 0 : (cached?.failures ?? 0);
      cached = { retryAt: Infinity, generation: media.cacheGeneration, failures: priorFailures, cleanupRetries: priorCleanupRetries };
      downloads.set(key, cached);
      const entry = cached;
      void media.download(roomId, mediaId, forceRetry ? { forceRetry: true } : undefined).then(value => {
        if (!current() || downloads.get(key) !== entry) return;
        if (value.category === 'image' && entry.generation !== media.cacheGeneration) {
          if (entry.cleanupRetries < MAX_ATTACHMENT_CLEANUP_RETRIES) {
            scheduleCleanupRetry(roomId, mediaId, fallbackName, entry);
            attachmentsChanged(roomId, attachmentPlaceholder(mediaId, fallbackName, 'loading'));
          } else {
            entry.failures += 1;
            entry.retryAt = Date.now() + attachmentRetryDelayMs(new Error('REMOTE_MEDIA_CACHE_CLEARED'), entry.failures);
            attachmentsChanged(roomId, attachmentPlaceholder(mediaId, fallbackName, 'unavailable'));
          }
        } else {
          entry.value = value;
          entry.failures = 0;
          entry.cleanupRetries = 0;
          attachmentsChanged(roomId, value);
        }
      }).catch(error => {
        if (!current() || downloads.get(key) !== entry) return;
        entry.imageCacheCleared = error instanceof Error && error.message === 'REMOTE_MEDIA_CACHE_CLEARED';
        if (entry.imageCacheCleared && entry.generation !== media.cacheGeneration && entry.cleanupRetries < MAX_ATTACHMENT_CLEANUP_RETRIES) {
          scheduleCleanupRetry(roomId, mediaId, fallbackName, entry);
          attachmentsChanged(roomId, attachmentPlaceholder(mediaId, fallbackName, 'loading'));
          return;
        }
        entry.failures += 1;
        if (isPermanentMediaDownloadFailure(error)) {
          entry.permanent = true;
          entry.retryAt = 0;
        } else {
          entry.permanent = false;
          entry.retryAt = Date.now() + attachmentRetryDelayMs(error, entry.failures);
        }
        attachmentsChanged(roomId, attachmentPlaceholder(mediaId, fallbackName, 'unavailable'));
      });
    }
    return cached.value ?? attachmentPlaceholder(mediaId, fallbackName, cached.retryAt === Infinity ? 'loading' : 'unavailable');
  }
  function prefetchMessageMedia(roomId: string, messages: readonly Message[]) {
    for (const message of messages) {
      if (message.deleted) continue;
      for (const block of message.content) {
        if (block.type !== 'media' || !block.mediaId) continue;
        const parsed = id.safeParse(block.mediaId);
        if (!parsed.success) continue;
        ensureAttachmentDownload(roomId, parsed.data, attachmentName(block));
      }
    }
  }
  /**
   * Takes the read positions of a snapshot as soon as it is in hand. A receipt that comes while the rest of a read is still
   * awaited then lands on this snapshot's layer, not on the previous snapshot's, which the read would otherwise replace.
   */
  function fenceReceipts(s: Snapshot) {
    if (supportsMessageReaders && isGroupRoom(s.room)) othersRead.positions(s.room.id, s.othersRead);
  }
  /** Where other members have read up to for this snapshot, or null when the server reports none. */
  function readPositions(roomId: string, s: Snapshot, extra: Message[] = []) {
    if (!supportsMessageReaders || !isGroupRoom(s.room)) return null;
    return othersRead.positions(roomId, s.othersRead, [...s.messages, ...extra]
      .filter(m => m.authorId === selfId && !m.deleted && m.origin !== 'system' && m.origin !== 'import'));
  }
  /** Own messages show a single or double check; others' messages and notices never do. */
  function markReadByOthers(views: BotGroupMessageView[], positions: ReturnType<typeof readPositions>) {
    if (!positions) return;
    for (const view of views) if (view.isSelf && view.kind !== 'notice' && !view.deleted && view.serverSequence)
      view.readByOthers = isReadByOthers(view.serverSequence, view.threadRootId, positions);
  }
  /**
   * Attach thread previews (roots) and resolved shares (main-chat references) to the views
   * of `page`. `snapshot` is the newest window across all threads. A share whose reply is
   * still being read is marked `loading`: the card's own fallback text is never shown here.
   */
  async function decorateThreads(roomId: string, views: BotGroupMessageView[], page: Message[], snapshot: Message[], members: Member[], withPreviews: boolean,
    shownShares: Array<{ id: string; messageId: string; threadRootId: string; sharerId?: string }> = [], snapshotComplete?: boolean) {
    // Taken before reading, so a change while this read is in progress marks it stale.
    const version = threads.version(roomId);
    const previews = withPreviews ? threads.previews(roomId, page, snapshot, snapshotComplete) : new Map<string, { replies: Message[]; responders: Message[] }>();
    const sources = threads.sources(roomId, [...page.flatMap(m => readBotGroupThreadShareCard(m)?.messageId ?? []),
      ...shownShares.map(share => share.messageId)], [...snapshot, ...page]);
    const shareable = [...sources.values()].filter((m): m is Message => !!m && isShareableThreadReply(m));
    const sourceViews = new Map((await messageViews(roomId, shareable, members)).map(view => [view.id, view]));
    const shareView = (card: { messageId: string; threadRootId: string }, sharerId?: string) =>
      projectThreadShare(card, sources, sourceViews, sharerId, version);
    const byId = new Map(page.map(m => [m.id, m]));
    for (const view of views) {
      const message = byId.get(view.id);
      if (!message) continue;
      const preview = previews.get(message.id);
      const replies = preview?.replies.flatMap(reply => {
        const replyView = messageView(reply, members);
        return replyView.kind === 'message' ? [{ id: reply.id, authorKind: replyView.authorKind, authorBotId: replyView.authorBotId,
          authorName: replyView.authorName, isSelf: replyView.isSelf, text: threadPreviewText(reply),
          attachments: threadPreviewAttachments(reply, attachmentName), createdAt: replyView.createdAt }] : [];
      });
      if (replies?.length) view.threadPreview = { replies, responders: preview!.responders.flatMap(reply => {
        const author = messageView(reply, members);
        return author.kind === 'message' ? [{ id: reply.id, authorKind: author.authorKind,
          authorBotId: author.authorBotId, authorName: author.authorName }] : [];
      }) };
      const card = readBotGroupThreadShareCard(message);
      if (card) view.threadShare = shareView(card, message.authorId);
    }
    // Shares on pages loaded earlier. The sharer ID only picks the label; content is the server's.
    return { version, updates: Object.fromEntries(shownShares.filter(share => !byId.has(share.id)).map(({ id: shareId, sharerId, ...card }) =>
      [shareId, shareView(card, sharerId && (actors.find(actor => actor.externalId === sharerId)?.id ?? sharerId))])) };
  }
  /** A server message is already authorized; unrelated room reads must not delay its first paint. */
  async function publishMessages(roomId: string, rows: Message[], known: Message[] = []) {
    const cache = history();
    const snapshot = cache?.committedSnapshot<Snapshot>(roomId);
    if (!snapshot || !isGroupRoom(snapshot.room)) return;
    const latest = new Map(snapshot.messages.map(message => [message.id, message]));
    const messages = rows.filter(message => !message.threadRootId).map(message => {
      const committed = latest.get(message.id);
      return committed && (committed.revision ?? 0) > (message.revision ?? 0) ? committed : message;
    });
    if (!messages.length) return;
    const threadVersion = threads.version(roomId);
    const assistantDeviceId = snapshot.room.assistant_device_id ?? null;
    const views = await messageViews(roomId, shownMessages(messages, snapshot.members, assistantDeviceId), snapshot.members, snapshot.members, assistantDeviceId);
    // The check belongs to the message as it is pushed, not to a later full read of the room.
    markReadByOthers(views, readPositions(roomId, snapshot, messages));
    await decorateThreads(roomId, views, messages, [...known, ...snapshot.messages], snapshot.members, false);
    if (!current() || cache?.generation(roomId) !== snapshot.cacheGeneration || threads.version(roomId) !== threadVersion) return;
    deps.onChanged?.({ groupId: roomId, change: 'messages', messages: views, historyRevision: snapshot.cacheGeneration }, scope);
  }
  async function writeReadState<T = unknown>(roomId: string, data: Record<string, unknown>): Promise<T> {
    const ordinaryRead = data.following === undefined && data.muted === undefined && data.markedUnread === undefined
      && data.notificationMode === undefined && typeof data.readSeq === 'string' && /^\d{1,30}$/.test(data.readSeq);
    if (ordinaryRead) {
      const threadRootId = typeof data.threadRootId === 'string' && data.threadRootId ? data.threadRootId : null;
      const readSeq = data.readSeq as string;
      const advanced = optimisticReads.advance(roomId, threadRootId, readSeq);
      const cached = cachedRoomSnapshot(roomId);
      if (cached) publishGroupAttention(cached);
      if (advanced) changed(roomId, true);
      // Dispatch immediately in the background without blocking UI; transient failures replay on reconnect.
      void flushOptimisticReads(roomId);
      return { readSeq } as T;
    }
    const value = await api<T>(`/conversations/${roomId}/read`, 'POST', data);
    const cache = history();
    cache?.invalidate(roomId, true);
    changed(roomId, true);
    return value;
  }
  /**
   * The reader is looking at this Thread's latest page: move its server read position to the
   * newest reply read. Only a forward move is written, so the refresh it causes writes nothing.
   * A server without read state, or a failed write, leaves unread as it was. Returns the position
   * before this read, or undefined without read state.
   */
  async function markThreadRead(roomId: string, root: Message, newestFirst: Message[], snapshot?: Snapshot): Promise<number | undefined> {
    const reads = threadReads(snapshot ?? await recentSnapshot(roomId));
    if (!reads) return undefined;
    const before = reads.get(root.id) ?? 0n;
    const newest = newestFirst.reduce((max, m) => BigInt(m.seq) > max ? BigInt(m.seq) : max, BigInt(root.seq));
    if (newest > before) {
      try {
        await writeReadState(roomId, { operationId: randomUUID(), threadRootId: root.id, readSeq: String(newest) });
      } catch (error) {
        deps.log?.warn('Chat thread read not recorded', { groupId: roomId, ...chatErrorDiagnostic(error) });
      }
    }
    return Number(before);
  }
  /**
   * Whether the reader follows this Thread, after first setting it when `next` is given; undefined
   * when the server keeps no read state. Following is only ever the reader's choice: it is what
   * makes later replies notify them (bot-group-chat.md §10「话题未读与提示」).
   */
  async function threadFollowing(roomId: string, rootId: string, next?: boolean): Promise<boolean | undefined> {
    const s = await recentSnapshot(roomId);
    if (!s.reads) return undefined;
    const read = s.reads.find(entry => entry.thread_key === rootId);
    if (next === undefined) return read?.following === true;
    // The read position the server keeps never moves back, so restating it changes nothing else.
    const written = await writeReadState<{ following: boolean }>(roomId, {
      operationId: randomUUID(), threadRootId: rootId, readSeq: read?.read_seq ?? '0', following: next });
    return written.following;
  }
  /** Use the raw page boundary even when the entire page is hidden. */
  function hiddenNoticePageBoundary(page: readonly Message[], visibleCount: number) {
    if (page.length === visibleCount) return {};
    const sequences = page.map(message => Number(message.seq));
    return { pageOldestSequence: Math.min(...sequences), pageNewestSequence: Math.max(...sequences) };
  }
  async function threadDetail(input: Parameters<ChatServerApi['thread']>[0], attempt = 0): Promise<{
    root: BotGroupMessageView; replies: BotGroupMessageView[]; hasMore: boolean; pageOldestSequence?: number; pageNewestSequence?: number; historyRevision?: string;
    messageUpdates?: BotGroupMessageView[]; executionFailures: BotGroupExecutionFailureView[]; readBefore?: number; following?: boolean;
  }> {
    const i = z.object({ groupId: id, rootId: id, before: z.number().int().positive().optional(), sourceMessageIds: z.array(id).optional(),
      markRead: z.boolean().optional() }).parse(input);
    i.groupId = await resolveGroup(i.groupId);
    await ensureRegistered();
    const cache = history();
    try {
      const s = cache ? await cache.snapshot<Snapshot>(i.groupId) : await groupSnapshot(i.groupId);
      if (cache) optimisticReads.reconcileReads(i.groupId, s.reads);
      fenceReceipts(s);
      if (!isGroupRoom(s.room)) throw new Error('NOT_A_GROUP');
      verifiedGroups.add(i.groupId);
      const revision = cache ? (s as Snapshot & { cacheGeneration: string }).cacheGeneration : undefined;
      const inactive = isInactiveRoom(s.room);
      if (!inactive) subscribe(i.groupId, s.cursor);
      else stopFollowingInactiveRoom(i.groupId, Boolean(s.room.dissolved_at));
      const query = new URLSearchParams({ threadRootId: i.rootId, limit: '50' });
      if (i.before) query.set('before', String(i.before));
      // Root and replies use the same room cursor and durable, account-scoped message map.
      const membersRead = cache ? Promise.resolve(s.members) : api<Member[]>(`/conversations/${i.groupId}/members`);
      const rootRead = cache?.message<Message>(i.groupId, i.rootId) ?? api<Message>(`/conversations/${i.groupId}/messages/${i.rootId}`);
      const pageRead = cache?.page<Message>(i.groupId, query) ?? api<Message[]>(`/conversations/${i.groupId}/messages?${query}`);
      for (const read of [rootRead, pageRead]) read.catch(() => undefined);
      const members = await membersRead;
      const root = await rootRead;
      const page = await pageRead;
      const executionFailures = inactive ? [] : await failureSnapshot(i.groupId, members, [...(i.sourceMessageIds ?? []), root.id, ...page.map(m => m.id)]);
      const projection = await cache?.projection<Message>(i.groupId, i.sourceMessageIds ?? []);
      const rootViews = await messageViews(i.groupId, [root], members, members, s.room.assistant_device_id ?? null);
      await decorateThreads(i.groupId, rootViews, [root], page, members, false);
      const replies = await messageViews(i.groupId, shownMessages([...page].reverse(), members, s.room.assistant_device_id ?? null), members, members, s.room.assistant_device_id ?? null);
      const messageUpdates = projection ? await messageViews(i.groupId, shownMessages(projection.messages.filter(m => m.threadRootId === i.rootId), members, s.room.assistant_device_id ?? null), members, members, s.room.assistant_device_id ?? null) : undefined;
      const positions = readPositions(i.groupId, s, [root, ...page, ...(projection?.messages ?? [])]);
      for (const views of [rootViews, replies, messageUpdates ?? []]) markReadByOthers(views, positions);
      const retry = () => {
        if (attempt >= 2) throw new Error('CHAT_HISTORY_CHANGED');
        return threadDetail(input, attempt + 1);
      };
      if (revision && cache?.generation(i.groupId) !== revision) return retry();
      // Reuse the already validated personal reads; writing read state still goes to the server.
      const following = i.before ? undefined : cache
        ? s.reads ? s.reads.find(read => read.thread_key === root.id)?.following === true : undefined
        : await threadFollowing(i.groupId, root.id);
      const readBefore = i.markRead && !i.before ? await markThreadRead(i.groupId, root, page, cache ? s : undefined) : undefined;
      if (revision && cache?.generation(i.groupId) !== revision) return retry();
      return { root: rootViews[0]!, executionFailures, replies, hasMore: page.length === 50,
        ...hiddenNoticePageBoundary(page, replies.length),
        ...(revision ? { historyRevision: revision, messageUpdates } : {}),
        ...(readBefore !== undefined ? { readBefore } : {}), ...(following !== undefined ? { following } : {}) };
    } catch (error) {
      if (error instanceof ChatResponseError && [403, 404].includes(error.status) && error.message !== 'MESSAGE_NOT_FOUND') {
        // Execution metadata is read outside the history transaction, but its denial
        // also revokes the warm projection. A missing root only invalidates that topic,
        // not this room's membership or other cached messages. Preserve the original error.
        await cache?.clear(i.groupId).catch(() => undefined);
        optimisticReads.forgetRoom(i.groupId);
        displayHistory.forget(i.groupId);
        forgetRoomThreadIndex(i.groupId);
        threads.reset();
      }
      throw error;
    }
  }
  /** The sidebar's committed window is already scoped to this reader. Opening it needs no server reads. */
  function firstGroupPage(roomId: string, saved: BotGroupDetail | null): BotGroupDetail | null {
    const live = histories.get(selfId)?.committedSnapshot<Snapshot>(roomId);
    if (!live || !isGroupRoom(live.room)) return saved;
    if ((live.room.state && live.room.state !== 'joined')
      || live.members.some(member => member.id === selfId && member.state !== 'joined')) return null;
    const snapshot = shownSnapshot(withOptimisticReads(roomId, live));
    const previous = saved?.historyRevision === live.cacheGeneration ? saved : null;
    const deviceId = snapshot.room.assistant_device_id ?? null;
    const projected = messageViews(roomId, snapshot.messages, snapshot.members, snapshot.members, deviceId,
      (room, mediaId, name) => {
        const entry = downloads.get(`${room}:${mediaId}`);
        return (entry?.generation === media.cacheGeneration && entry.value) || attachmentPlaceholder(mediaId, name, 'loading');
      });
    const messages = projected.filter(view => !view.threadRootId);
    markReadByOthers(messages, readPositions(roomId, snapshot));
    const sources = new Map(snapshot.messages.map(message => [message.id, message]));
    const shareable = new Map(projected.filter(view => isShareableThreadReply(sources.get(view.id)!)).map(view => [view.id, view]));
    for (const view of messages) {
      const source = sources.get(view.id)!;
      const card = readBotGroupThreadShareCard(source);
      if (card) view.threadShare = projectThreadShare(card, sources, shareable, source.authorId, threads.version(roomId));
    }
    messages.sort((a, b) => a.sequence - b.sequence);
    return {
      projectDir: null, speakingBotIds: [], planningBotId: null, openPlan: null, plans: [],
      round: { status: 'idle', speakers: [], canContinue: false }, ...previous,
      ...groupProjection.summary(snapshot, false, groupCapabilities()),
      ...(supportsGroupThreadIndex ? { supportsGroupThreadIndex: true } : {}),
      ...groupProjection.readPosition(snapshot),
      historyRevision: live.cacheGeneration, messages, hasMoreBefore: live.messages.length >= 100,
      pageOldestSequence: undefined, pageNewestSequence: undefined,
      ...hiddenNoticePageBoundary(live.messages, messages.length),
    };
  }
  async function detail(roomId: string, options?: unknown, summaryOnly = false, attempt = 0): Promise<BotGroupDetail> {
    id.parse(roomId);
    const attentionGeneration = generation(roomId);
    const attentionConnection = snapshotConnection;
    const o = z.object({ conversationKind: z.literal('direct').optional(), beforeSequence: z.number().int().positive().optional(), afterSequence: z.string().regex(/^\d+$/).optional(), limit: z.number().int().min(1).max(100).optional(),
      sourceMessageIds: z.array(id).optional(),
      shownShares: z.array(z.object({ id, messageId: id, threadRootId: id, sharerId: z.string().min(1).max(200).optional() })).optional(),
      includeHistoricalThreads: z.boolean().optional() }).parse(options ?? {});
    const query = new URLSearchParams({ limit: String(o.limit ?? 100) });
    if (o.beforeSequence) query.set('before', String(o.beforeSequence));
    if (o.afterSequence !== undefined) query.set('after', o.afterSequence);
    // Independent reads share a round trip. Each is awaited in the former serial order, so the
    // first failure in snapshot → messages → executions → failures → plans is still the one
    // reported (a left room stays 「not found」), whichever request fails first in time.
    // A followed room reports every later change, so its snapshot may run alongside. A new
    // room first takes the snapshot cursor it will follow from, before the rest is read.
    const direct = o.conversationKind === 'direct';
    // A lost receipt is made up for by the snapshot's read positions, but the history cache reuses its snapshot until metadata
    // changes: while my messages are still unread in an old one, read it again (at most once per interval).
    if (!direct && othersRead.stale(roomId, OTHERS_READ_RECHECK_MS)) history()?.invalidate(roomId, true);
    let cacheGeneration: string | undefined;
    const snapshotRead = deps.chatHistoryStore ? (async () => {
      await ensureRegistered();
      const value = await history()!.snapshot<Snapshot>(roomId);
      optimisticReads.reconcileReads(roomId, value.reads);
      cacheGeneration = value.cacheGeneration;
      if (direct ? value.room.kind !== 'direct' : !isGroupRoom(value.room)) throw new Error('NOT_A_GROUP');
      if (!direct) verifiedGroups.add(roomId);
      fenceReceipts(value);
      if (!isInactiveRoom(value.room)) subscribe(roomId, value.cursor);
      else stopFollowingInactiveRoom(roomId, Boolean(value.room.dissolved_at));
      return value;
    })() : direct ? directSnapshot(roomId) : groupSnapshot(roomId);
    // A known snapshot cooldown should not launch sibling reads for a refresh that cannot finish.
    const initialSnapshot = (!rooms.has(roomId) || Date.now() < snapshotRetryAt) ? await snapshotRead : undefined;
    const knownInactive = Boolean(initialSnapshot && isInactiveRoom(initialSnapshot.room));
    const latestPage = !o.beforeSequence && o.afterSequence === undefined;
    const threadIndexRead = direct || summaryOnly || !latestPage ? Promise.resolve(null) : threadIndexCache.load(roomId);
    const previous = !direct && !summaryOnly ? incompleteDetails.get(roomId) : undefined;
    const readMessages = () => history()?.page<Message>(roomId, query) ?? readChatMessages(api, roomId, query);
    const messagesRead = summaryOnly || previous?.page ? undefined : readMessages();
    const request = summaryOnly ? backgroundApi : api;
    const readExecutions = () => request<Execution[]>(`/conversations/${roomId}/executions`);
    const executionsRead = direct || previous || knownInactive ? undefined : readExecutions();
    for (const read of [messagesRead, executionsRead]) read?.catch(() => undefined);
    const rawSnapshot = initialSnapshot ?? await snapshotRead;
    const s = shownSnapshot(rawSnapshot);
    if (optimisticReads.hasPending(roomId)) void flushOptimisticReads(roomId);
    const inactive = isInactiveRoom(s.room);
    if (!direct && s.room.archived === false && !s.room.dissolved_at
      && generation(roomId) === attentionGeneration && snapshotConnection === attentionConnection) {
      resumeUnarchivedUpgrade(roomId);
    }
    // The snapshot this read adopts (not a side read such as the readers list), so a receipt that arrives while the rest is awaited lands on its layer.
    fenceReceipts(s);
    const revision = JSON.stringify([attentionConnection, attentionGeneration, s.cursor, cacheGeneration]);
    const savedPage = previous?.revision === revision && previous.page?.query === query.toString() ? previous.page : undefined;
    // The server's page, for its cursor and length; `page` is what this account sees of it.
    const fullPage = summaryOnly ? rawSnapshot.messages : savedPage?.messages ?? await (messagesRead ?? readMessages());
    const page = shownMessages(fullPage, s.members, s.room.assistant_device_id ?? null);
    // Start downloading authorized page media immediately instead of waiting for executions/plans/failures.
    if (!summaryOnly) prefetchMessageMedia(roomId, page);
    const ownerMembers = direct ? [] : s.members;
    const metadata: DetailMetadata | undefined = direct || summaryOnly ? undefined
      : previous?.revision === revision ? previous
      : { revision, executions: { retryAt: previous?.executions.retryAt }, failures: { retryAt: previous?.failures.retryAt }, plans: { retryAt: previous?.plans.retryAt } };
    if (metadata && inactive) {
      // Inactive rooms skip live execution/failure reads; drop any stale retryAt carried from before
      // archive/dissolve so detail views do not spin on an expired metadataRetryAt deadline.
      metadata.executions = {};
      metadata.failures = {};
    }
    const executionsPromise = direct || inactive ? Promise.resolve([] as Execution[]) : readDetailMetadata(metadata?.executions, roomId, () => executionsRead ?? readExecutions());
    executionsPromise.catch(() => undefined);
    const sourceIds = [...new Set([...(o.sourceMessageIds ?? []), ...page.map(m => m.id)])];
    // Modern servers read execution failures independently of /executions; start in parallel with /executions
    // and await in the former order so error precedence (executions → failures → plans) stays unchanged.
    const executionFailuresRead = summaryOnly || direct || inactive ? Promise.resolve(undefined)
      : readDetailMetadata(metadata?.failures, sourceIds.join(','),
        () => failureSnapshot(roomId, s.members, sourceIds, () => executionsPromise, () => { if (metadata?.executions.retryAt) metadata.failures.key = undefined; }));
    executionFailuresRead.catch(() => undefined);
    const executions = await executionsPromise;
    // A failed execution may outlive its plan card's message window. Read that
    // plan in the same request so its terminal state can retire the alert.
    const ids = [...new Set([
      ...page.flatMap(m => m.content.flatMap(b => b.namespace === 'cindy.plan' && typeof b.data?.planId === 'string' ? [id.parse(b.data.planId)] : [])),
      ...executions.flatMap(e => e.status === 'failed' && e.plan_id ? [id.parse(e.plan_id)] : []),
    ])];
    const planRoute = `/conversations/${roomId}/plans${ids.length ? `?ids=${ids.join(',')}` : ''}`;
    if (metadata && inactive && ids.length === 0) metadata.plans = {};
    const plansRead = direct || (inactive && ids.length === 0) ? Promise.resolve([] as ServerPlan[]) : readDetailMetadata(metadata?.plans, planRoute, () => request<ServerPlan[]>(planRoute));
    plansRead.catch(() => undefined);
    const executionFailures = await executionFailuresRead;
    const serverPlans = await plansRead;
    const metadataRetryAt = Math.max(metadata?.executions.retryAt ?? 0, metadata?.failures.retryAt ?? 0, metadata?.plans.retryAt ?? 0);
    if (metadata && current() && generation(roomId) === attentionGeneration && snapshotConnection === attentionConnection) {
      if (metadataRetryAt) {
        if (!deps.chatHistoryStore && s.cursor) metadata.page = { query: query.toString(), messages: fullPage };
        incompleteDetails.set(roomId, metadata);
        if (incompleteDetails.size > 32) incompleteDetails.delete(incompleteDetails.keys().next().value!);
      } else if (incompleteDetails.get(roomId) === previous) incompleteDetails.delete(roomId);
    }
    const workspace = workspaces().read(roomId);
    const folder = direct ? { dir: null, auto: false } : await projectFolders.shown(s.room);
    const plans = serverPlans.map(plan => planView(plan, s.members, workspace, Boolean(s.room.archived || s.room.dissolved_at)));
    const open = plans.find(p => ['proposed', 'running', 'waiting'].includes(p.status));
    // Keep execution identity across computers and concurrent threads. Only the executing
    // computer resolves a lane; authenticated peers retrieve it through the group resource.
    const speakers: BotGroupSpeaker[] = [];
    const speakerRequesterName = (botId: string, requesterId: string | undefined) => {
      const bot = s.members.find(member => member.id === botId);
      const requester = s.members.find(member => member.id === requesterId);
      return bot && isAssistant(bot) && requester ? { requesterName: memberName(requester, ownerMembers) } : {};
    };
    const sourceMessages = new Map<string, Message | undefined>([...s.messages, ...page].map(message => [message.id, message]));
    // A group-Cindy request waiting only on one member is not group activity (bot-group-chat.md 第 9 节):
    // other members see nothing of it, and its requester gets a card to choose a computer.
    const waitInput = (e: Execution) => ({ assistant: isAssistant(s.members.find(m => m.id === e.bot_id) ?? { id: e.bot_id, kind: 'bot' }),
      requesterId: e.requester_id, status: e.status });
    // A turn some computer already took (here, or reported by another) is not waiting for one.
    const deviceWait = (e: Execution) => !direct && boundAssistantDevice && !executionCore.runLocation(e.id) && !e.executor?.deviceId
      && isBotGroupAssistantDeviceWait(waitInput(e), selfId, s.room.assistant_device_id);
    const groupWork = executions.filter(e => !isBotGroupAssistantWaitPrivate(waitInput(e), selfId) && !deviceWait(e));
    const assistantDeviceWaits: BotGroupAssistantDeviceWait[] = [];
    for (const e of executions.filter(e => ['queued', 'running', 'needs_input', 'stopping'].includes(e.status))) {
      if (isBotGroupAssistantWaitPrivate(waitInput(e), selfId)) continue;
      if (!e.plan_id && !summaryOnly && !sourceMessages.has(e.source_message_id)) {
        const source = await (history()?.message<Message>(roomId, e.source_message_id) ?? readMessage(roomId, e.source_message_id)).catch(error => {
          if (error instanceof ChatResponseError && [403, 404, 410].includes(error.status)) return undefined;
          throw error;
        });
        sourceMessages.set(e.source_message_id, source);
      }
      const source = e.plan_id ? undefined : sourceMessages.get(e.source_message_id);
      if (deviceWait(e)) {
        assistantDeviceWaits.push({ executionId: e.id, sourceMessageId: e.source_message_id,
          requestText: source ? notificationPreview(botGroupMessageSummaryText(messageView(source, s.members, ownerMembers)), 120) : '' });
        continue;
      }
      const run = executionCore.runLocation(e.id);
      // Enqueue time anchors history across computers and queue transitions; only the
      // local start is an elapsed-work clock.
      const timelineAt = e.created_at ? Date.parse(e.created_at) : NaN;
      const startedAt = run?.started;
      const speaker: BotGroupSpeaker = { botId: localBot(e.bot_id)?.id ?? e.bot_id, sessionId: run?.sessionId || null,
        ...(run?.accepted ? { inputClientId: run.clientId } : {}),
        executionId: e.id, sourceMessageId: e.source_message_id, isSelfRequested: e.requester_id === selfId,
        ...speakerRequesterName(e.bot_id, e.requester_id),
        ...(e.plan_id || source ? { threadRootId: e.plan_id ? null : source!.threadRootId ?? null } : {}),
        ...(Number.isFinite(timelineAt) ? { timelineAt } : {}),
        ...(Number.isFinite(startedAt) ? { startedAt } : {}), stopping: e.status === 'stopping',
        executionStatus: e.status as BotGroupSpeaker['executionStatus'],
        activity: e.plan_id ? 'step' : 'reply' };
      // Where the group's Cindy runs it: this computer, or another of the requester's as it reported.
      const executor = run?.executor ?? (e.executor?.deviceId ? e.executor : undefined);
      if (executor?.deviceId) speaker.executor = { deviceId: executor.deviceId, here: executor.deviceId === selfDeviceId,
        ...(executor.sessionId ? { sessionId: executor.sessionId } : {}), ...(executor.model ? { model: executor.model } : {}) };
      speakers.push(speaker);
    }
    // The organizer is visibly 「正在看」 while this device decides whether to arrange (§7.2),
    // as the local service showed it. It works on the auxiliary model, not in a lane session.
    const deciding = planning.get(roomId);
    if (deciding) speakers.push({ botId: deciding.botId, sessionId: null, activity: 'planning', isSelfRequested: true, sourceMessageId: deciding.sourceMessageId, threadRootId: null, timelineAt: deciding.timelineAt, ...speakerRequesterName(deciding.botId, selfId) });
    // Sidebar refresh must not download every attachment in every group's history.
    const messages = summaryOnly ? [] : await messageViews(roomId, page, s.members, ownerMembers, s.room.assistant_device_id ?? null);
    const projection = !summaryOnly ? await history()?.projection<Message>(roomId, o.sourceMessageIds ?? []) : undefined;
    const messageUpdates = projection ? await messageViews(roomId, shownMessages(projection.messages, s.members, s.room.assistant_device_id ?? null), s.members, ownerMembers, s.room.assistant_device_id ?? null) : undefined;
    // The messages on screen, not only the snapshot's newest 100, so a receipt for an older one still refreshes it.
    const positions = readPositions(roomId, s, [...page, ...(projection?.messages ?? [])]);
    for (const views of [messages, messageUpdates ?? []]) markReadByOthers(views, positions);
    const shares = summaryOnly || direct ? undefined : await decorateThreads(roomId, [...messages, ...(messageUpdates ?? [])],
      [...page, ...(projection?.messages ?? [])], s.messages, s.members, true, o.shownShares, rawSnapshot.messages.length < THREAD_BACKFILL_PAGE_SIZE);
    const loadedThreadIndex = await threadIndexRead;
    // The newest main-chat page: the one just read for the timeline, else one small background read
    // only when the snapshot's window holds nothing said to the group.
    let mainChat: readonly Message[] = [];
    if (!direct && !summaryOnly && !o.beforeSequence) {
      mainChat = fullPage;
    } else if (!direct) {
      const rowQuery = new URLSearchParams({ limit: '20' });
      mainChat = await mainChatForRow(roomId, s, cacheGeneration, () => history()?.page<Message>(roomId, rowQuery) ?? readChatMessages(backgroundApi, roomId, rowQuery));
    }
    if (cacheGeneration && history()?.generation(roomId) !== cacheGeneration) {
      if (attempt >= 2) throw new Error('CHAT_HISTORY_CHANGED');
      return detail(roomId, options, summaryOnly, attempt + 1);
    }
    if (!direct && !summaryOnly && !o.beforeSequence && rowMainChat.has(roomId)) {
      rowMainChat.set(roomId, { historyGeneration: cacheGeneration, page: Promise.resolve(fullPage) });
    }
    const threadShareUpdates = shares?.updates;
    if (current() && generation(roomId) === attentionGeneration && snapshotConnection === attentionConnection) publishGroupAttention(s);
    const readSnapshot = withOptimisticReads(roomId, s);
    const reads = threadReads(readSnapshot);
    if (reads) for (const view of [...messages, ...(messageUpdates ?? [])]) if (!view.threadRootId && (view.replyCount ?? 0) > 0) view.threadUnread = threadUnread(view.id, s.messages, reads, s.mentionReadIds);
    // Bind cached thread index to ChatHistory's visibility generation so HTTP RESET_REQUIRED
    // or offline removal+rejoin always invalidates old threads and forces fresh authorization.
    const prevThreadRevision = threadIndexRevisions.get(roomId);
    const historyRevisionChanged = !!cacheGeneration && !!prevThreadRevision && prevThreadRevision !== cacheGeneration;
    const cachedRevisionMismatch = !!loadedThreadIndex && (loadedThreadIndex.historyRevision ?? undefined) !== cacheGeneration;
    if (historyRevisionChanged || cachedRevisionMismatch) forgetRoomThreadIndex(roomId);
    if (cacheGeneration) threadIndexRevisions.set(roomId, cacheGeneration);
    const cachedThreadIndex = historyRevisionChanged || cachedRevisionMismatch ? null : loadedThreadIndex;
    const hydrateHistorical = !direct && !summaryOnly && !supportsGroupThreadIndex && o.includeHistoricalThreads === true;
    if (hydrateHistorical && latestPage) startThreadHistoryBackfill(roomId, s, rawSnapshot.messages, fullPage, cachedThreadIndex);
    const threadResult = reads && !direct
      ? threadSummaries(roomId, s, page, rawSnapshot.messages, fullPage, reads, hydrateHistorical, cachedThreadIndex, !summaryOnly && latestPage, cacheGeneration)
      : undefined;
    const threadList = threadResult?.summaries;
    const threadsSyncing = hydrateHistorical && (threadBackfillState.get(roomId)?.status === 'running' || threads.hasPending(roomId));
    const threadsReady = !!threadResult?.ready && !threadsSyncing && latestPage;
    messages.sort((a, b) => a.sequence - b.sequence);
    const projected = groupProjection.summary(readSnapshot, direct, groupCapabilities(), mainChat);
    // The snapshot's list is server-authoritative, but a server that has the group's Cindy may still
    // omit it (mixed replicas / staged rollout). That group still needs a computer: start from the
    // server's list, or from this one, so the choice never becomes a dead end.
    let selfName: string | undefined;
    const localDeviceName = () => selfName ??= deps.deviceName?.().trim() || hostname();
    const listed = s.assistantComputers ?? ((assistantActorId || s.members.some(isAssistant)) ? [] : undefined);
    const assistantComputers = listed?.map(device =>
      device.id === selfDeviceId && device.name === device.id ? { ...device, name: localDeviceName() } : device);
    if (assistantComputers && selfDeviceId && !assistantComputers.some(device => device.id === selfDeviceId))
      assistantComputers.unshift({ id: selfDeviceId, name: localDeviceName() });
    return { ...(!direct && boundAssistantDevice && assistantComputers?.length ? { assistantComputers, assistantDeviceId: s.room.assistant_device_id ?? null, ...(selfDeviceId ? { assistantSelfDeviceId: selfDeviceId } : {}) } : {}), ...projected, reactionRevision: reactionRevisions.get(roomId)?.room ?? runtimeReactionRevision, reactionRevisions: { ...reactionRevisions.get(roomId)?.messages }, migrationPending: [...upgradeErrors.keys()].some(source => upgradedGroups.get(source) === roomId), canStopAll: false, supportsOwnedStop: true, ...(!direct && singleSpeaker ? { singleSpeaker: true, ...(!independentReplies ? { supportsDivision: true } : {}) } : {}), // Another member's private wait is not this account's to answer; its own still asks for attention.
      teammateActivity: teammateChatActivity({ executions: executions.filter(e => !isBotGroupAssistantWaitPrivate(waitInput(e), selfId)), plans: serverPlans, planning: !!deciding,
        archived: s.room.archived, lastMessageAt: projected.lastMessage?.createdAt ?? 0 }),
      projectDir: folder.dir, ...(folder.dir && folder.auto ? { projectDirAuto: true } : {}),
      ...(!direct && supportsGroupThreadIndex ? { supportsGroupThreadIndex: true } : {}),
      ...(!direct && supportsGroupProject ? { supportsGroupProject: true, project: readGroupRepository(s.room.project), ...(supportsGroupProjectGit ? { supportsGroupProjectGit: true } : {}) } : {}),
      // Only servers that tell a 分工 from a queue (kind) can hand one on by itself.
      ...(singleSpeaker ? { autoContinue: workspace?.autoContinue === true } : {}), speakingBotIds: speakers.map(s => s.botId), planningBotId: planning.get(roomId)?.botId ?? null, openPlan: open ? { id: open.id, status: open.status, currentStep: open.currentStep, stepCount: open.steps.length, currentBotName: open.steps[open.currentStep ?? 0]?.botName ?? null, currentStepStatus: open.steps[open.currentStep ?? 0]?.status ?? null, ...(open.kind ? { kind: open.kind } : {}) } : null,
      ...(metadataRetryAt ? { metadataRetryAt } : {}),
      messages, ...(!summaryOnly ? hiddenNoticePageBoundary(fullPage, page.length) : {}), ...(projection ? { historyRevision: projection.generation, messageUpdates } : {}), executionFailures, ...(threadShareUpdates && Object.keys(threadShareUpdates).length ? { threadShareUpdates } : {}),
      ...(shares ? { threadShareVersion: shares.version } : {}), ...(threadList ? { threads: threadList } : {}), ...(threadsSyncing ? { threadsSyncing: true } : {}), ...(threadsReady ? { threadsReady: true } : {}),
      ...(!direct && readSnapshot.reads ? { threadReadSignature: botGroupThreadReadSignature(readSnapshot.reads, readSnapshot.mentionReadIds) } : {}),
      ...(!direct ? (() => { const sig = botGroupThreadMutationSignature(s.historicalMutationCursor, s.deletedRootIds, s.historicalTailCursor); return sig ? { threadMutationSignature: sig } : {}; })() : {}),
      ...(!summaryOnly ? groupProjection.readPosition(readSnapshot) : {}), ...(o.afterSequence !== undefined ? { forwardCursor: fullPage.length === (o.limit ?? 100) ? fullPage.at(-1)!.seq : null } : {}),
      hasMoreBefore: fullPage.length === (o.limit ?? 100), plans,
      ...(assistantDeviceWaits.length ? { assistantDeviceWaits } : {}),
      round: { canStop: !!deciding || serverPlans.some(p => canStopBotGroupPlan(p, selfId, (bot, requester) => mayStopWork(s.members, bot, requester)) && ['proposed', 'running', 'waiting'].includes(p.status)) || groupWork.some(e => ['queued', 'running', 'needs_input'].includes(e.status)
          && mayStopWork(s.members, e.bot_id, e.requester_id)),
        status: deciding || groupWork.some(e => ['queued', 'running', 'needs_input', 'stopping'].includes(e.status)) ? 'running' : 'idle', speakers,
        othersActive: groupWork.some(e => ['queued', 'running', 'needs_input'].includes(e.status) && !mayStopWork(s.members, e.bot_id, e.requester_id)), canContinue: !metadataRetryAt && !open && !planning.has(roomId) && (executions.some(e => !e.plan_id && ordinaryExecution(e)) || s.messages.some(discussionSource)) && !executions.some(e => ['queued','running','stopping'].includes(e.status)) } };
  }
  function planView(plan: ServerPlan, members: Member[], workspace: ReturnType<ReturnType<typeof chatServerWorkspaces>['read']>, readOnly = false): BotGroupPlanView {
    return projectChatServerPlan({ selfId, localBot, mayStopWork, startedHere }, plan, members, workspace, readOnly);
  }
  const groupSend = createChatGroupSend({
    endpoint: config.baseUrl, current, self: () => selfId, api, changed, localBot, isCompanion, memberName, publicMemberName,
    resolveGroup, directSnapshot, groupSnapshot: roomId => recentSnapshot(roomId, true),
    async resumeSend(roomId) {
      await ensureRegistered(); await syncPersonalList();
      if (personalList.hidden(roomId)) throw new Error('CONVERSATION_NOT_FOUND');
    },
    snapshotNeedsConfirmation: roomId => !rooms.has(roomId) || Date.now() < snapshotRetryAt,
    quoteSnapshot, markStartedHere: (...args) => markStartedHere(...args), media, runtime: deps,
    caps: () => ({ groupDiscussionParity, independentReplies, singleSpeaker, supportsMemberMentionAll,
      supportsMentionAudiences, supportsPersonalMentionHistory }),
    safe: (fn, failure) => safe(fn, failure),
    deferredAt: error => error instanceof SnapshotReadDeferred ? error.retryAt : undefined,
  });
  const { sendMessage, namesNobody, withReplyRecipient, resolveMentions, namedBroadcastMentions, retirePlanning, replacePlanIntent, planning, hasPlanning } = groupSend;
  const executionPorts = desktopChatExecutionPorts(deps, config.baseUrl, () => selfId, current);
  const executionCore = createChatExecutionCore({
    ...executionPorts,
    current, runtime: deps,
    request: (...args) => api(...args), workRequest: (...args) => workApi(...args),
    get selfId() { return selfId; },
    get selfDeviceId() { return selfDeviceId; },
    get actors() { return actors; },
    executorId,
    get assistantActorId() { return assistantActorId; },
    get boundAssistantDevice() { return boundAssistantDevice; },
    get supportsExecutor() { return supportsExecutor; },
    get supportsTeammateMentions() { return supportsTeammateMentions; },
    disableTeammateMentions: () => { supportsTeammateMentions = false; },
    get singleSpeaker() { return singleSpeaker; },
    get companionHome() { return companionHome; },
    get directRoomClaims() { return directRoomClaims; },
    get personalMask() { return personalMask; },
    get personalMaskTools() { return personalMaskTools; },
    get companion() { return companion; },
    get deliverToCanonical() { return deps.companionCloud?.deliverToCanonical; },
    get onStepSettled() {
      return deps.onStepSettled && ((event: BotGroupStepSettledEvent) => deps.onStepSettled?.(event, scope));
    },
    localBot, readSnapshot, snapshot, recentSnapshot, groupRoom, subscribe, changed, quoteSnapshot,
    wakeWork: botId => workPolling.wake([botId]),
    trackAutoContinueRoom,
    hasPlanning,
    replacePlanIntent, projection: groupProjection, workspaces, projectFolders, media,
  });
  const { actPlan, autoContinuePlans, claimable, failureSnapshot, markStartedHere, mayStopWork, readMessage, startedHere } = executionCore;

  let polling = false;
  let registrationRetryAt = 0;
  let registrationFailures = 0;
  function workApi<T>(route: string, method = 'GET', data?: unknown, actorId?: string): Promise<T> {
    return api<T>(route, method, data, actorId, false, undefined, workGate);
  }
  function backgroundApi<T>(route: string, method = 'GET', data?: unknown, actorId?: string): Promise<T> {
    return api<T>(route, method, data, actorId, false, undefined, backgroundGate);
  }
  const ownedActiveBot = (actorId: string) => actors.some(a => a.id === actorId && a.kind === 'bot' && !a.disabled && localBot(a.id)?.status === 'active');
  /** A realtime change announcing work this device may claim: newly queued, for one of its companions or unspecified. */
  function queuedForThisDevice(change: unknown) {
    const value = change as { type?: unknown; data?: { status?: unknown; botId?: unknown } } | null;
    return value?.type === 'execution.changed' && value.data?.status === 'queued'
      && (typeof value.data.botId !== 'string' || ownedActiveBot(value.data.botId) || value.data.botId === assistantActorId);
  }
  /**
   * Work the server announced for a companion this installation cannot resolve to a local profile.
   * Nothing claims it, so the room simply stays quiet: no refusal, no retry and no failure notice
   * (issue #9909). A paused, remote or shadowed companion is deliberately not claimed here and
   * stays silent; only an actor no local profile answers for is a fault. Install confirmation
   * cannot gate this line: it is derived from the very local profiles that are missing here, so
   * demanding it would hide the identity loss this diagnostic exists for.
   */
  const unresolvedWorkNoted = new Set<string>();
  function noteUnresolvedWork(actorId: string, roomId: string) {
    if (unresolvedWorkNoted.has(actorId)) return;
    const actor = actors.find(candidate => candidate.id === actorId);
    if (!actor || actor.kind !== 'bot' || actor.disabled || localBot(actorId)) return;
    if (actor.homeDeviceId && actor.homeDeviceId !== selfDeviceId) return;
    if (companionHome && companion?.isShadowed(actor.externalId)) return;
    unresolvedWorkNoted.add(actorId);
    if (unresolvedWorkNoted.size > 200) unresolvedWorkNoted.delete(unresolvedWorkNoted.values().next().value!);
    deps.log?.warn('Group work queued for a companion this installation cannot resolve', { actorId, groupId: roomId });
  }
  const availabilityResponse = z.object({ items: z.array(z.object({ botId: id, pending: z.boolean(), enabled: z.boolean() })).max(128) });
  const workPolling = createChatWorkPolling<Execution>({
    current, gate: workGate, errorInfo: workError,
    actors: () => [
      ...(localProfilesRead === localProfilesRevision ? actors.filter(actor => claimable(actor) && !disabledUntilRead.has(actor.id)).map(actor => actor.id) : []),
      // The group's Cindy: the server hands this computer only its own account's requests to it, and
      // naming it in the availability probe is how this computer says it can take them.
      ...(boundAssistantDevice && assistantActorId && selfId ? [assistantActorId] : []),
    ].map(executionCore.workStatus),
    canProbe: () => workAvailability,
    longIdle: () => workNotifications && connected,
    probe: async ids => {
      try {
        const reportedDeviceName = deps.deviceName?.().trim() || hostname();
        const response = availabilityResponse.safeParse(await workApi('/executions/availability', 'POST', { botIds: ids, ...(boundAssistantDevice && reportedDeviceName ? { deviceName: reportedDeviceName.slice(0, 160) } : {}) }));
        if (!response.success || response.data.items.length !== ids.length
          || new Set(response.data.items.map(item => item.botId)).size !== ids.length
          || response.data.items.some(item => !ids.includes(item.botId))) throw new ChatResponseError('INVALID_WORK_AVAILABILITY', 502);
        return response.data.items;
      } catch (error) {
        if (error instanceof ChatResponseError && error.status === 404) {
          workAvailability = false; workPolling.reset();
        }
        throw error;
      }
    },
    claim: executionCore.claim,
    scan: actorId => executionCore.scan(actorId, () => current() && Date.now() >= workGate.until),
    accept: executionCore.acceptClaim,
    empty: executionCore.clearWorkHints,
    disabled: actorId => { actorsStale = true; disabledUntilRead.add(actorId); },
    failed: (error, phase) => {
      if (error instanceof ChatResponseError && [403, 404].includes(error.status)) actorsStale = true;
      deps.log?.warn('Chat work polling failed', { phase, ...chatErrorDiagnostic(error) });
    },
  });
  function triggerClaim(botIds?: string[], reason?: string) {
    if (reason === 'reconnect') workPolling.reset();
    else workPolling.wake(botIds);
  }
  const timer = setInterval(() => {
    if (!current()) return;
    // Metadata refresh, discovery, and actor actions have separate lifetimes.
    // A long room scan or an unavailable /me cannot hold another actor's reply.
    workPolling.tick();
    executionCore.retrySettlements();
    if (polling || Date.now() < Math.max(registrationRetryAt, workGate.until)) return;
    polling = true;
    void register('background').then(() => {
      beginUpgrade();
      if (!socket) connect();
      workPolling.tick();
    }).catch(() => undefined).finally(() => { polling = false; });
  }, 2000);
  const heartbeat = setInterval(executionCore.heartbeat, 15000);
  timer.unref(); heartbeat.unref();
  const safe = <T>(fn: () => Promise<T>, failure = chatGroupFailure): Promise<T | BotGroupFailure> => fn().catch(error => {
    if (!(error instanceof WorkRequestDeferred)) deps.log?.warn('Chat group action failed', chatErrorDiagnostic(error));
    return failure(error instanceof z.ZodError ? new Error('INVALID_PARAMS') : error);
  });
  async function mentionIds(roomId: string, mentions: BotGroupMention, rootId: string) {
    const [members, root] = await Promise.all([
      api<Member[]>(`/conversations/${roomId}/members`), namesNobody(mentions) ? readMessage(roomId, rootId) : undefined,
    ]);
    const target = root && !root.deleted && root.threadRootId === null && root.origin !== 'system'
      && root.author.kind === 'bot' ? root.authorId : undefined;
    return resolveMentions(members, withReplyRecipient(members, mentions, target));
  }
  const result = async <T>(fn: () => Promise<T>) => {
    try { return { ok: true as const, ...await fn() }; }
    catch (error) {
      const retryAt = error instanceof WorkRequestDeferred ? error.retryAt
        : rateLimitDeadline(error, SNAPSHOT_RATE_LIMIT_FALLBACK_MS);
      return {
        ok: false as const,
        errorCode: error instanceof z.ZodError ? 'INVALID_INPUT'
          : retryAt !== undefined ? 'RATE_LIMITED'
            : error instanceof Error ? missingGroupCode(error.message) : 'REQUEST_FAILED',
        ...(retryAt !== undefined ? { retryAt } : {}),
      };
    }
  };
  // Share references resolve only through this edition's configured Share Server.
  const inviteToken = async (link: string) => {
    const shareId = parseChatInvitationShareId(link);
    return z.string().regex(/^[A-Za-z0-9_-]{43}$/).parse(shareId ? await resolveChatInviteShare(shareId) : parseChatInvitationToken(link) ?? '');
  };

  // Null is the server's non-expiring contract; omitted/invalid dates are never
  // treated as permanent links. Older servers keep their dated, single-use links.
  const inviteExpiry = z.string().refine(value => Number.isFinite(Date.parse(value))).nullable();
  const inviteFields = { expiresAt: inviteExpiry, reusable: z.boolean().optional() };
  const validInvite = (value: { expiresAt: string | null; reusable?: boolean }) => value.expiresAt !== null || value.reusable === true;
  const invitePreview = z.object({ groupId: id, name: z.string(), inviterName: z.string(), ...inviteFields, joined: z.boolean() }).refine(validInvite);
  function inviteResponse<T>(schema: z.ZodType<T>, value: unknown): T {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new Error('CHAT_RESPONSE_INVALID');
    return parsed.data;
  }
  const operationId = z.string().min(8).max(160).regex(/^[a-zA-Z0-9_.:-]+$/);
  // Keep the exact body once a Thread POST may have committed, including when the
  // controller loses our successful answer. A retry must not re-read mutable local files.
  interface ThreadPost {
    body: { operationId: string; threadRootId: string; content: ChatContentBlock[]; mentions: string[]; mentionAudience?: Message['mentionAudience'] };
    prepared?: BotGroupPreparedAttachments;
  }
  const postedThreads = new Map<string, ThreadPost>();
  const commitThreadPost = (post: ThreadPost) => { post.prepared?.commit(); post.prepared = undefined; };
  const chatServer: ChatServerApi = {
    mask: input => result(async () => {
      await register('foreground');
      if (!supportsMaskHistory || (input.action && !personalMask)) throw new Error('UNSUPPORTED_OPERATION');
      const groupId = id.parse(input.groupId);
      const route = `/conversations/${groupId}/mask`;
      let state: ChatMaskState;
      if (!input.action) state = await api<ChatMaskState>(route);
      else {
        const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
        const settings: z.ZodType<ChatMaskSettings> = z.object({ access:z.enum(['chat','tools']).optional(), companionId:id.nullable(), enabled:z.boolean(),
          trigger:z.enum(['scheduled','manual','always']),start:time,end:time,timeZone:z.string().min(1).max(100),
          resumeMinutes:z.number().int().min(1).max(1440),collectTodos:z.boolean(),digest:z.enum(['daily','manual']) }).strict();
        const action = z.union([z.object({type:z.literal('save'),expectedRevision:z.number().int().nonnegative(),settings}).strict(),
          z.object({type:z.enum(['participate','resume','stop','digest'])}).strict()]).parse(input.action);
        state = await api<ChatMaskState>(route,'POST',{...action,operationId:operationId.parse(input.operationId)});
        if (action.type === 'participate') executionCore.checkRoomLeases(groupId, 'own');
        changed(groupId);
      }
      if (personalMask && state.status === 'enabled' && state.settings.companionId) {
        const selected = actors.find(a=>a.id === state.settings.companionId);
        if (selected && (!selected.homeDeviceId || selected.homeDeviceId === selfDeviceId)) {
          if (!claimable(selected)) state = {...state,status:'offline'};
        } else if (selected?.homeDeviceId && deps.companionCloud?.listDevices) {
          const devices = await deps.companionCloud.listDevices();
          if (!devices.some(d=>d.deviceId === selected.homeDeviceId && d.online)) state = {...state,status:'offline'};
        }
      }
      return {state};
    }),
    mentions: input => result(async () => {
      await register('foreground');
      if (!supportsMaskHistory) throw new Error('UNSUPPORTED_OPERATION');
      if (input.history && !supportsPersonalMentionHistory) throw new Error('UNSUPPORTED_OPERATION');
      const scope = supportsPersonalMentionHistory ? `&scope=${input.history ? 'personal-history' : 'personal-unread'}` : '';
      const groupId=id.parse(input.groupId), before=input.before === undefined ? undefined : z.string().regex(/^[0-9]{1,19}$/).parse(input.before);
      if (input.originalId !== undefined) {
        if (!supportsPersonalMentionHistory) throw new Error('UNSUPPORTED_OPERATION');
        const originalId = id.parse(input.originalId);
        const message = await api<Message>(`/conversations/${groupId}/messages/${originalId}`);
        return { mentions: [], hasMore: false, original: {
          messageId: message.id, authorName: message.author.name, text: message.deleted ? '' : bodyText(message), deleted: message.deleted,
        } };
      }
      if (input.readIds) await api(`/conversations/${groupId}/mentions/read`,'POST',{
        operationId:operationId.parse(input.operationId),messageIds:z.array(id).min(1).max(100).parse(input.readIds)});
      if (input.readIds) changed(groupId);
      const page=await api<{messages:Array<Message & {reply?:{content:Message['content'];maskAttribution:NonNullable<Message['maskAttribution']>} | null}>;hasMore:boolean}>(`/conversations/${groupId}/mentions?limit=100${scope}${before ? `&before=${before}` : ''}`);
      const threadMentions = page.messages.filter(m => !!m.threadRootId);
      if (threadMentions.length && rememberThreadMessages(mentionThreadMessages, groupId, threadMentions) > 0) changed(groupId);
      const mentions:ChatMaskMention[]=page.messages.map(m=>({messageId:m.id,sequence:m.seq,threadRootId:m.threadRootId ?? undefined,
        authorName:m.author.name,text:bodyText(m),...(m.reply ? {reply:{companion:m.reply.maskAttribution.companion,
          text:m.reply.content.map(block=>block.text ?? block.fallback ?? block.caption ?? '').join('\n')}} : {})}));
      return {mentions,hasMore:page.hasMore};
    }),
    ownedBots: () => result(async () => {
      await register('foreground');
      return { bots: groupManagement.ownedBots() };
    }),
    refreshProfile: () => result(async () => {
      await api('/profile/refresh', 'POST'); profileRefreshedAt = Date.now();
      for (const roomId of rooms.keys()) changed(roomId);
      changed(''); return {};
    }),
    manage: input => result(async () => {
      const requested = id.parse(input.groupId);
      const action = groupActionInput.parse(input.action);
      if (action.type === 'read' && action.conversationKind !== 'direct' && !cachedRoomSnapshot(requested)) {
        const offlineSeq = cachedMainMessageSeq(requested, action.messageId);
        const saved = offlineSeq ? displayHistory.read(requested) : null;
        if (offlineSeq && saved?.serverBacked && saved.readSequence !== undefined && /^\d{1,30}$/.test(saved.readSequence)) {
          const roomId = resolvedGroups.get(requested) ?? requested;
          if (!personalList.hidden(roomId)) {
            const currentSeq = optimisticReads.effectiveReadSeq(roomId, null, saved.readSequence);
            if (BigInt(offlineSeq) > BigInt(currentSeq)) {
              await writeReadState(roomId, { operationId: `read-main:${roomId}:${offlineSeq}`, readSeq: offlineSeq });
            }
            return {};
          }
        }
      }
      const cachedForRead = action.type === 'read' ? cachedRoomSnapshot(requested) : undefined;
      const target = action.type === 'read' && action.conversationKind === 'direct'
        ? (cachedForRead?.room.kind === 'direct' ? requested : (await directSnapshot(requested)).room.id)
        : action.type === 'read' && cachedForRead && isGroupRoom(cachedForRead.room)
          ? (resolvedGroups.get(requested) ?? requested)
          : await resolveGroup(requested);
      if (action.type === 'retryAttachment') {
        if (personalList.hidden(target)) throw new Error('CONVERSATION_NOT_FOUND');
        const next = ensureAttachmentDownload(target, action.mediaId, action.name ?? '', true);
        emitAttachments(target, new Map([[next.id, next]]));
        return {};
      }
      if (action.type === 'assistantDevice') {
        // The server validates the binding and the account's device; a stale /me capability must
        // not turn the one action that unblocks the request into a client-side refusal.
        await api(`/conversations/${target}/assistant-device`, 'POST', { operationId: randomUUID(), deviceId: action.deviceId });
        membershipChanged(target);
        return {};
      }
      if (action.type === 'cancelAssistantDeviceWait') {
        if (!boundAssistantDevice) throw new Error('CHAT_UNAVAILABLE');
        const [snapshot, executions] = await Promise.all([recentSnapshot(target), api<Execution[]>(`/conversations/${target}/executions`)]);
        const e = executions.find(candidate => candidate.id === action.executionId);
        // Only this account's own group-Cindy request that has not started; a settled one needs nothing.
        if (!e || !['queued', 'needs_input'].includes(e.status)) return {};
        const bot = snapshot.members.find(m => m.id === e.bot_id) ?? { id: e.bot_id, kind: 'bot' };
        if (!isAssistant(bot) || e.requester_id !== selfId) throw new Error('ROLE_REQUIRED');
        const epoch = botGroupStopRunEpoch(e);
        await api(`/conversations/${target}/executions/${e.id}/control${epoch === undefined ? '' : `?runEpoch=${epoch}`}`, 'POST',
          { operationId: randomUUID(), action: 'stop' });
        changed(target);
        return {};
      }
      if (action.type === 'avatar') {
        if (!supportsMemberAvatar) throw new Error('CHAT_UNAVAILABLE');
        const snapshot = await groupSnapshot(target);
        const member = snapshot.members.find(m => m.id === action.actorId && m.state === 'joined');
        if (!member || (member.id !== selfId && member.ownerActorId !== selfId)) throw new Error('ACTOR_NOT_OWNED');
        if (action.avatar.type === 'keep') return {};
        let avatar: string | null = null;
        if (action.avatar.type === 'set') {
          validateAvatarUpload(action.avatar, ({ buffer }) => {
            const image = nativeImage.createFromBuffer(Buffer.from(buffer));
            return image.isEmpty() ? null : image.getSize();
          });
          if (!current()) throw new Error('OWNER_CHANGED');
          const uploaded = await uploadPublicAsset({ fetchImpl: (input, init) => net.fetch(input, init),
            getBaseUrl: () => getClientEndpoint('ossApiBaseUrl'), getToken: () => current() ? getAccessToken() : null },
          { scene: 'avatar', contentType: action.avatar.mimeType, body: action.avatar.data });
          if (!current()) throw new Error('OWNER_CHANGED');
          if (!uploaded.ok) throw new Error('PROFILE_AVATAR_UPLOAD_FAILED');
          avatar = uploaded.publicUrl;
        }
        await api(`/conversations/${target}/nickname`, 'POST', { operationId: randomUUID(), actorId: action.actorId, avatar });
        changed(target); return {};
      }
      if (action.type === 'hide') {
        if (!supportsListRemoval) throw new Error('LIFECYCLE_UNAVAILABLE');
        // Deliberately no snapshot read: historical members can remove after leaving.
        await personalList.setHidden(api, target, true, randomUUID());
        optimisticReads.forgetRoom(target);
        changed(target); return { listState: personalList.get(target) };
      }
      await groupManagement.manage(target, action);
      // Read receipts and notifications already published via writeReadState, or did not advance.
      if (action.type === 'read' || action.type === 'notifications') return {};
      if (action.type === 'dissolve') {
        // Server settles executions and plans. Fence local planning and stop following without another write.
        optimisticReads.forgetRoom(target);
        stopFollowingInactiveRoom(target, true);
        executionCore.checkRoomLeases(target);
      }
      if (action.type === 'archive') {
        if (action.archived) stopFollowingInactiveRoom(target, false);
        else {
          inactiveSummaries.delete(target);
          resumeUnarchivedUpgrade(target);
        }
      }
      changed(target); return {};
    }),
    status: async () => ({ enabled: true, connected: current() && connected, ...(current() && personalMask ? { personalMask: true } : {}) }),
    thread: input => result(() => threadDetail(input)),
    listThreads: input => result(async () => {
      const i = z.object({
        groupId: id,
        scope: z.enum(['mine', 'all']).optional(),
        before: z.string().regex(/^\d{1,30}$/).optional(),
        limit: z.number().int().min(1).max(50).optional(),
        query: z.string().trim().max(200).optional(),
      }).strict().parse(input);
      const room = await groupRoom(i.groupId);
      if (!supportsGroupThreadIndex) throw new Error('UNSUPPORTED_OPERATION');
      if (Date.now() < threadListRetryAt) throw new SnapshotReadDeferred(threadListRetryAt);
      const params = new URLSearchParams({
        limit: String(i.limit ?? 20),
        scope: i.scope ?? 'all',
        ...(i.before ? { before: i.before } : {}),
        ...(i.query ? { q: i.query } : {}),
      });
      type ServerThreadRow = {
        replyCount: number;
        lastReplySeq: string;
        lastReplyAt: string;
        following?: boolean;
        participated?: boolean;
        mentionedMe?: boolean;
        unread?: { count: number; mentioned: boolean; latestSeq?: string | null };
        root: Message | null;
        latestReply: Message | null;
        lastMention?: Message | null;
        recentResponders?: Array<{ id: string; authorId: string; authorName: string }>;
        codeRefUrls?: string[];
      };
      const knownMembers = history()?.committedSnapshot<Snapshot>(room)?.members;
      let page: { threads: ServerThreadRow[]; hasMore: boolean; nextBefore: string | null };
      let members: Member[];
      try {
        [page, members] = await Promise.all([
          api<{ threads: ServerThreadRow[]; hasMore: boolean; nextBefore: string | null }>(`/conversations/${room}/threads?${params}`),
          knownMembers ? Promise.resolve(knownMembers) : api<Member[]>(`/conversations/${room}/members`),
        ]);
      } catch (error) {
        const deadline = rateLimitDeadline(error, SNAPSHOT_RATE_LIMIT_FALLBACK_MS);
        if (deadline !== undefined) {
          threadListRetryAt = Math.max(threadListRetryAt, deadline);
          throw new SnapshotReadDeferred(threadListRetryAt);
        }
        throw error;
      }
      const projected: BotGroupThreadSummary[] = [];
      for (const row of page.threads ?? []) {
        const root = row.root;
        if (!root || root.deleted) continue;
        const rootView = messageView(root, members);
        const rootPlainText = threadPreviewText(root);
        const rootFallback = !rootPlainText ? describeBotGroupThreadRootFallback(root) : null;
        const rootCreatedAt = Date.parse(root.createdAt);
        const latestReply = row.latestReply;
        const latestView = latestReply ? messageView(latestReply, members) : null;
        const lastReply = latestReply && latestView
          ? { authorName: latestView.authorName, text: threadPreviewText(latestReply) || mediaNames(latestReply), createdAt: latestView.createdAt }
          : null;
        const mention = row.lastMention;
        const mentionView = mention ? messageView(mention, members) : null;
        const lastMention = mention && mentionView
          ? { messageId: mention.id, authorName: mentionView.authorName, text: threadPreviewText(mention) || mediaNames(mention), createdAt: mentionView.createdAt }
          : null;
        const unreadCount = Math.max(0, Number(row.unread?.count ?? 0));
        const unreadLatest = unreadCount > 0 && row.unread?.latestSeq ? Number(row.unread.latestSeq) : undefined;
        const unread: BotGroupThreadUnread = {
          count: unreadCount,
          mentioned: row.unread?.mentioned === true,
          ...(unreadLatest !== undefined && Number.isFinite(unreadLatest) ? { latest: unreadLatest } : {}),
        };
        const responders = row.recentResponders?.length
          ? row.recentResponders.map(r => {
              const member = members.find(m => m.id === r.authorId);
              const resolvedBotId = localBot(r.authorId)?.id ?? r.authorId;
              return {
                id: r.id,
                authorBotId: resolvedBotId,
                authorName: member ? memberName(member, members) : r.authorName,
              };
            })
          : latestReply && latestView
            ? [{ id: latestReply.id, authorBotId: latestView.authorBotId, authorName: latestView.authorName }]
            : [];
        const refs = extractBotGroupThreadCodeRefsFromMessages([
          ...(latestReply ? [latestReply] : []),
          ...(row.codeRefUrls ?? []).map(url => ({ content: [{ type: 'text', text: url }] })),
          ...(root.origin !== 'system' ? [root] : []),
        ]);
        projected.push({
          rootId: root.id,
          rootAuthorName: rootView.authorName,
          rootAuthorBotId: rootView.authorBotId,
          rootText: rootPlainText || rootFallback?.text || '',
          ...(rootFallback?.kind ? { rootKind: rootFallback.kind } : {}),
          ...(Number.isFinite(rootCreatedAt) ? { rootCreatedAt } : {}),
          replyCount: Math.max(0, Number(row.replyCount ?? 0)),
          unread,
          following: row.following === true,
          ...(row.participated ? { participated: true } : {}),
          ...(row.mentionedMe ? { mentionedMe: true } : {}),
          ...(lastMention ? { lastMention } : {}),
          ...(responders.length ? { responders } : {}),
          ...(refs.length ? { refs } : {}),
          ...(row.lastReplySeq ? { lastReplySeq: String(row.lastReplySeq) } : {}),
          lastReply,
        });
      }
      return {
        threads: projected,
        hasMore: page.hasMore === true,
        nextBefore: typeof page.nextBefore === 'string' && page.nextBefore.length > 0 ? page.nextBefore : null,
      };
    }),
    followThread: input => result(async () => {
      const i = z.object({ groupId: id, rootId: id, following: z.boolean() }).strict().parse(input);
      const room = await groupRoom(i.groupId);
      const following = await threadFollowing(room, i.rootId, i.following);
      // The switch only shows when the server keeps read state.
      if (following === undefined) throw new Error('CHAT_UNAVAILABLE');
      return { following };
    }),
    shareToMain: input => result(async () => {
      const i = z.object({ groupId: id, messageId: id }).strict().parse(input);
      const room = await groupRoom(i.groupId);
      // Reuse only the same bounded, verified message cache used for display.
      // A socket's ready frame precedes catch-up; reconnect clears freshness so
      // that window (and expired/missing sources) still gets an authorized read.
      const known = history()?.committedSnapshot<Snapshot>(room);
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
        const posted = await api<{ id: string }>(`/conversations/${room}/messages`, 'POST', {
          operationId: botGroupThreadShareOperationId(source.id), content: [card],
          // Addressed to the sharer alone: the server never widens a directed message, so
          // re-posting starts no companion round and the quoted @names stay inert.
          mentions: [selfId],
        });
        // WS normally wins; this narrow authorized read also gives HTTP-only
        // connections a fast delta, without waiting for execution/read metadata.
        const generation = history()?.generation(room);
        void readMessage(room, posted.id).then(message => {
          if (message && generation && history()?.generation(room) === generation) return publishMessages(room, [message], [source]);
        }).catch(() => undefined);
        changed(room); return { messageId: posted.id, alreadyShared: false };
      } catch (error) {
        // The same person shared this reply before and its text has changed since.
        if (error instanceof ChatResponseError && error.message === 'OPERATION_CONFLICT') { changed(room); return { messageId: null, alreadyShared: true }; }
        throw error;
      }
    }),
    reply: input => result(async () => {
      const i = z.object({ groupId: id, rootId: id, text: z.string().trim().max(8000), clientId: operationId,
        mentions: z.object({ all: z.boolean(), allBots: z.boolean().optional(), botIds: z.array(z.string()).max(100) }),
        attachments: z.array(z.unknown()).max(BOT_GROUP_ATTACHMENTS_MAX).optional(),
      }).refine(value => value.text.length > 0 || !!value.attachments?.length).parse(input);
      i.groupId = await groupRoom(i.groupId);
      // Include the caller's intent: editing a failed send must not reuse old recipients.
      const key = JSON.stringify(i);
      let post = postedThreads.get(key);
      if (!post && i.mentions.all && supportsMemberMentionAll) {
        const snap = await recentSnapshot(i.groupId);
        const selfMember = snap.members.find(m => m.id === selfId);
        if (!snap.room.allow_member_mention_all && !['owner', 'admin'].includes(selfMember?.role ?? '')) throw new Error('ALL_HUMANS_MENTION_FORBIDDEN');
      }
      if (!post && i.mentions.allBots
        && (!supportsMentionAudiences || !(await recentSnapshot(i.groupId)).room.allow_mention_all_bots)) throw new Error('ALL_BOTS_MENTION_DISABLED');
      const recipients = post?.body.mentions ?? await mentionIds(i.groupId, i.mentions, i.rootId);
      const prepared = !post && i.attachments?.length
        ? await deps.prepareAttachments?.({ groupId: i.groupId, attachments: i.attachments }) : undefined;
      if (!post && i.attachments?.length && (!prepared || !prepared.ok)) {
        throw new Error(prepared && !prepared.ok && prepared.errorCode !== 'INVALID_PARAMS' ? prepared.errorCode : 'INVALID_ATTACHMENT');
      }
      let posted: { id: string };
      try {
        if (!post) {
          const uploaded = prepared?.ok ? await media.upload(i.groupId, i.clientId, prepared.attachments, selfId) : [];
          post = { body: { operationId: i.clientId, threadRootId: i.rootId,
            ...(independentReplies ? { independentReplies: true } : {}),
            content: [...(i.text ? [{ type: 'text', text: i.text }] : []), ...uploaded], mentions: recipients,
            ...namedBroadcastMentions(i.mentions, recipients),
            ...(supportsMentionAudiences && botGroupMentionAudience(i.mentions) ? { mentionAudience: botGroupMentionAudience(i.mentions) } : {}) },
            prepared: prepared?.ok ? prepared : undefined };
          postedThreads.set(key, post);
          if (postedThreads.size > 128) {
            const oldest = postedThreads.keys().next().value!;
            // An evicted POST may exist: preserve its group-owned media rather than undoing it.
            commitThreadPost(postedThreads.get(oldest)!);
            postedThreads.delete(oldest);
          }
        }
        posted = await api<{ id: string }>(`/conversations/${i.groupId}/messages`, 'POST', post.body);
      } catch (error) {
        // Before POST, or after a definite refusal, this batch belongs to no message.
        // An uncertain POST keeps its body and media ownership until retry settles it.
        if (!post || (error instanceof ChatResponseError && error.status >= 400 && error.status < 500 && error.status !== 408)) {
          const rejected = post ? post.prepared : prepared?.ok ? prepared : undefined;
          await rejected?.discard();
          if (post) post.prepared = undefined;
          postedThreads.delete(key);
        }
        throw error;
      }
      commitThreadPost(post);
      changed(i.groupId); return { messageId: posted.id };
    }),
    react: input => result(async () => {
      const i = z.object({ groupId: id, messageId: id, emoji: z.string().min(1).max(128), present: z.boolean() }).parse(input);
      i.groupId = await groupRoom(i.groupId);
      await api(`/conversations/${i.groupId}/messages/${i.messageId}/reactions`, 'POST', { operationId: randomUUID(), emoji: i.emoji, present: i.present });
      changed(i.groupId); return {};
    }),
    reactors: input => result(async () => {
      const i = z.object({ groupId: id, messageId: id, emoji: z.string().min(1).max(128) }).strict().parse(input);
      // Keep this read-only entry free of actor registration and subscriptions while applying the same room allowlist.
      const s = await api<Snapshot>(`/conversations/${i.groupId}/snapshot`);
      if (!isGroupRoom(s.room)) throw new Error('NOT_A_GROUP');
      // Read-only: reuse the registered actor, or read it without the actor/profile sync in register().
      const self = selfId || (await api<{ actor: { id: string } }>('/me')).actor.id;
      // Every member state is listed, so actors who have since left keep their group name.
      const members = await api<Member[]>(`/conversations/${i.groupId}/members`);
      const page = z.array(z.object({ actor_id: id }).passthrough());
      // One entry per actor ID, never merged by display name.
      const actorIds = new Set<string>();
      // Former members stay listed, so a reaction can outgrow the room cap: read until a short page.
      for (let after = ''; ;) {
        const query = new URLSearchParams({ emoji: i.emoji, limit: '100', ...(after ? { after } : {}) });
        const rows = page.parse(await api(`/conversations/${i.groupId}/messages/${i.messageId}/reactions?${query}`));
        const known = actorIds.size;
        for (const row of rows) actorIds.add(row.actor_id);
        if (rows.length < 100) break;
        // A full page must advance the cursor; otherwise fail rather than loop or truncate silently.
        if (actorIds.size === known) throw new Error('CHAT_RESPONSE_INVALID');
        after = rows[rows.length - 1].actor_id;
      }
      return { reactors: [...actorIds].map(actorId => {
        const member = members.find(m => m.id === actorId);
        return { actorId, name: member ? memberName(member, members) : null, isSelf: actorId === self, formerMember: !!member && member.state !== 'joined' };
      }) };
    }),
    readers: input => result(async () => {
      const i = z.object({ groupId: id, messageId: id }).strict().parse(input);
      if (!supportsMessageReaders) throw new Error('CHAT_UNAVAILABLE');
      const room = await resolveGroup(i.groupId);
      const key = `${room}:${i.messageId}`;
      const known = messageReaders.get(key);
      if (known && Date.now() - known.at < MESSAGE_READERS_TTL_MS) return { readers: known.value };
      await recentSnapshot(room, true);
      const epoch = messageReadersEpoch;
      const reply = inviteResponse(z.object({
        messageId: id, eligibleCount: z.number().int().min(0),
        readCount: z.number().int().min(0).optional(), listed: z.boolean().optional(),
        readers: z.array(z.object({ actorId: id, readAt: z.string().nullable() })),
      }), await api(`/conversations/${room}/messages/${i.messageId}/readers`));
      // Former members stay on the list under their group name; a teammate is a reader like anyone once its computer took the execution up.
      const members = await api<Member[]>(`/conversations/${room}/members`);
      const nameOf = (actorId: string) => { const member = members.find(m => m.id === actorId); return member ? memberName(member, members) : null; };
      const value = projectMessageReaders(reply, members, nameOf);
      if (epoch === messageReadersEpoch) messageReaders.set(key, { at: Date.now(), value });
      // Bounded: drop the oldest lists first.
      while (messageReaders.size > MESSAGE_READERS_CACHE_LIMIT) messageReaders.delete(messageReaders.keys().next().value!);
      return { readers: value };
    }),
    createInvite: input => result(async () => {
      const i = z.object({ groupId: id, clientId: operationId }).parse(input);
      const snapshot = await groupSnapshot(i.groupId);
      // A group with a public address is always shared by it, under this edition's share site.
      const address = chatGroupPublicAddress(snapshot.room, supportsPublicAddress);
      if (address) return { link: `${chatInviteShareBase()}/g/${address}`, expiresAt: null, reusable: true, publicAddress: true };
      const actor = invitationActor(snapshot);
      if (!actor) throw new Error('ROLE_REQUIRED');
      chatInviteShareBase();
      const invite = inviteResponse(z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/), ...inviteFields }).refine(validInvite),
        await api(`/conversations/${i.groupId}/invite-links`, 'POST', { operationId: i.clientId }, actor, false, 200),
      );
      const link = await createChatInviteShare(i.groupId, invite.token, actor);
      return { link, expiresAt: invite.expiresAt, ...(invite.reusable !== undefined ? { reusable: invite.reusable } : {}) };
    }),
    revokeInvite: input => result(async () => {
      const i = z.object({ groupId: id, link: z.string(), clientId: z.string().uuid() }).strict().parse(input);
      // A public address is managed by Cindy, not revoked from a member's dialog.
      if (parseGroupPublicAddress(i.link)) throw new Error('INVALID_INPUT');
      const token = await inviteToken(i.link);
      const actor = invitationActor(await groupSnapshot(i.groupId));
      if (!actor) throw new Error('ROLE_REQUIRED');
      try {
        const revoked = inviteResponse(z.object({ revoked: z.literal(true) }), await api(`/conversations/${i.groupId}/invite-links/revoke`, 'POST', { token, operationId: i.clientId }, actor, false, 200));
        const shareId = parseChatInvitationShareId(i.link);
        if (shareId) await notifyChatInviteRevoked(shareId);
        return revoked;
      } catch (error) {
        if (error instanceof ChatResponseError && error.status === 404 && ['REQUEST_FAILED', 'NOT_FOUND'].includes(error.message)) throw new Error('INVITE_REVOKE_UNSUPPORTED');
        throw error;
      }
    }),
    previewInvite: input => result(async () => {
      const address = parseGroupPublicAddress(input.link);
      if (!address) return inviteResponse(invitePreview, await api('/invite-links/preview', 'POST', { token: await inviteToken(input.link) }, undefined, false, 200));
      const preview = inviteResponse(z.object({ groupId: id, name: z.string(), joined: z.boolean() }),
        await api('/public-addresses/preview', 'POST', { address }, undefined, false, 200));
      return { ...preview, expiresAt: null, reusable: true, publicAddress: address };
    }),
    acceptInvite: input => result(async () => {
      const address = parseGroupPublicAddress(input.link);
      const room = address
        ? await api<{ groupId: string }>('/public-addresses/join', 'POST', { address, operationId: operationId.parse(input.clientId) })
        : await api<{ groupId: string }>('/invite-links/accept', 'POST', { token: await inviteToken(input.link), operationId: operationId.parse(input.clientId) });
      rooms.delete(room.groupId); subscribe(room.groupId); changed(room.groupId); return room;
    }),
  };
  /**
   * Archived and dissolved rooms are hidden from the default sidebar and only surfaced by search
   * (or opened on demand via getGroup). Project them directly from GET /conversations plus any
   * already-in-memory snapshot/summary so sidebar refreshes never issue /changes, /snapshot,
   * /executions or /plans requests for historical rooms.
   */
  function inactiveRoomSummary(room: Room): BotGroupDetail {
    const committed = history()?.committedSnapshot<Snapshot>(room.id);
    if (committed) {
      const projected = groupProjection.summary({ ...committed, room }, false, groupCapabilities());
      return {
        ...projected,
        ...(supportsGroupThreadIndex ? { supportsGroupThreadIndex: true } : {}),
        serverUnread: undefined,
        canInvite: false,
        dissolvedAt: room.dissolved_at ?? null,
        archived: room.archived || Boolean(room.dissolved_at),
        projectDir: null,
        speakingBotIds: [],
        planningBotId: null,
        openPlan: null,
        teammateActivity: teammateChatActivity({ executions: [], plans: [], archived: true, lastMessageAt: projected.lastMessage?.createdAt ?? 0 }),
        messages: [],
        hasMoreBefore: false,
        plans: [],
        round: { status: 'idle', speakers: [], canContinue: false },
      };
    }
    // Stay purely in-memory on the listGroups() hot path (never synchronously parse full
    // displayHistory files per room); cold-start member search relies on botGroupStore's
    // lightweight persisted chatDisplayCache projection instead.
    const previous = summaries.get(room.id)?.value ?? inactiveSummaries.get(room.id);
    if (previous) {
      return {
        ...previous,
        name: room.name,
        topic: room.topic ?? previous.topic,
        description: room.description ?? previous.description,
        revision: room.revision,
        dissolvedAt: room.dissolved_at ?? null,
        archived: room.archived || Boolean(room.dissolved_at),
        updatedAt: Date.parse(room.updated_at ?? room.created_at),
        serverUnread: undefined,
        canInvite: false,
        speakingBotIds: [],
        planningBotId: null,
        openPlan: null,
        teammateActivity: teammateChatActivity({ executions: [], plans: [], archived: true, lastMessageAt: previous.lastMessage?.createdAt ?? 0 }),
        messages: [],
        plans: [],
        round: { status: 'idle', speakers: [], canContinue: false },
      };
    }
    return {
      conversationKind: 'group',
      serverBacked: true,
      supportsPersonalMentionHistory,
      supportsGroupLeave: true,
      supportsDissolve,
      supportsListRemoval,
      supportsMemberAvatar,
      ...(supportsMessageReaders ? { supportsMessageReaders: true } : {}),
      supportsNotificationSettings,
      supportsMemberInvites,
      allowMemberInvites: room.allow_member_invites === true,
      supportsMemberMentionAll,
      allowMemberMentionAll: room.allow_member_mention_all === true,
      supportsMentionAudiences,
      allowMentionAllBots: room.allow_mention_all_bots === true,
      dissolvedAt: room.dissolved_at ?? null,
      archived: room.archived || Boolean(room.dissolved_at),
      selfActorId: selfId,
      topic: room.topic ?? '',
      description: room.description ?? '',
      revision: room.revision,
      canInvite: false,
      ...(independentReplies ? { independentReplies: true } : {}),
      id: room.id,
      name: room.name,
      ...(room.org_name ? { orgName: room.org_name } : {}),
      ...(room.external === true ? { external: true } : {}),
      replyMode: room.response_mode,
      speakingMode: room.speaking_mode,
      members: [],
      organizerBotId: null,
      ...(assistantActorId !== null ? { supportsGroupAssistant: true, assistantEnabled: room.assistant !== false } : {}),
      lastMessage: null,
      lastReplyAt: 0,
      createdAt: Date.parse(room.created_at),
      updatedAt: Date.parse(room.updated_at ?? room.created_at),
      projectDir: null,
      speakingBotIds: [],
      planningBotId: null,
      openPlan: null,
      teammateActivity: teammateChatActivity({ executions: [], plans: [], archived: true, lastMessageAt: 0 }),
      messages: [],
      hasMoreBefore: false,
      plans: [],
      round: { status: 'idle', speakers: [], canContinue: false },
    };
  }
  /**
   * A sidebar summary. The room list carries each room's change head, which every message,
   * execution, plan and membership change advances; a room whose head, revision and local state
   * (planning, running turns, upgrade notices: its change generation) are unchanged is not
   * re-read, so a push re-reads only the rooms that changed. Old servers without a head re-read.
   */
  async function summary(room: Room & { head?: unknown }): Promise<BotGroupDetail> {
    if (isInactiveRoom(room)) {
      stopFollowingInactiveRoom(room.id, Boolean(room.dissolved_at));
      return inactiveRoomSummary(room);
    }
    const head = typeof room.head === 'string' && /^\d+$/.test(room.head) ? room.head : null;
    const key = head === null ? null : JSON.stringify([head, room.revision, room.updated_at, room.external === true, room.org_name ?? null, generation(room.id), registryKey]);
    const known = summaries.get(room.id);
    if (key !== null && known?.key === key && Date.now() - known.at < SUMMARY_REUSE_MS) return known.value;
    backgroundGate.check();
    const value = await detail(room.id, undefined, true).catch(error => {
      // Summary snapshots share the history cache with foreground reads.
      backgroundGate.observe(error);
      throw error;
    });
    if (key !== null && current() && JSON.stringify([head, room.revision, room.updated_at, room.external === true, room.org_name ?? null, generation(room.id), registryKey]) === key)
      summaries.set(room.id, { key, value, at: Date.now() });
    return value;
  }
  const agentTools = createChatServerAgentTools({
    async ensureReady() {
      await ensureRegistered();
      await syncPersonalList();
    },
    selfId: () => selfId,
    supportsMessageSearch: () => supportsMessageSearch,
    supportsListRemoval: () => supportsListRemoval,
    supportsPublicAddress: () => supportsPublicAddress,
    caps: () => ({
      independentReplies,
      supportsMemberMentionAll,
      supportsMentionAudiences,
      supportsPersonalMentionHistory,
    }),
    api: (...args) => api(...args),
    postMessage: (roomId, body, actorId, guard) =>
      request(`/conversations/${roomId}/messages`, 'POST', body, actorId, false, undefined, undefined, false, guard),
    changed,
    isHiddenRoom: roomId => personalList.hidden(roomId),
    resolveGroup,
    recentSnapshot: roomId => recentSnapshot(roomId, false),
    quoteSnapshot,
    readMessage,
    projection: {
      memberName,
      shownMessages,
      isAssistant,
      attachmentName,
    },
    localBot,
    assistantActorId: () => assistantActorId,
    canPostAsBot: actorId => {
      const botActor = actors.find(a => a.id === actorId);
      return !!botActor && claimable(botActor);
    },
    // The on-disk binding store is keyed by the Chat Server actor, not just the local account.
    async ensureAssistantSessionsReady() {
      if (!selfId) await ensureRegistered();
    },
    assistantSessions: () => executionPorts.assistantSessionStore().read(),
    taskCards: () => executionPorts.taskCardStore().read(),
  });
  // A lost controller ACK must not consume the phone upload or submit the same message twice.
  const pendingSends = new Map<string, ReturnType<BotGroupChatService['sendMessage']>>();
  const sendReceipts = new Map<string, Awaited<ReturnType<BotGroupChatService['sendMessage']>>>();
  return {
    chatServer,
    agentTools,
    refreshPendingInteraction: local.refreshPendingInteraction,
    listGroups: () => safe(async () => {
      backgroundGate.check();
      if (!selfId) await register('foreground', backgroundApi);
      else await ensureRegistered();
      await syncPersonalList(false, backgroundApi); beginUpgrade();
      if (optimisticReads.hasPending()) void flushOptimisticReads();
      const groups: BotGroupDetail[] = [];
      const joinedIds = new Set<string>();
      let after: string | undefined;
      do {
        const page = await readChatRooms(backgroundApi, after);
        // Only group rooms belong in the group list.
        const joined = page.filter(r => r.state === 'joined' && isGroupRoom(r) && !personalList.hidden(r.id));
        const active: typeof joined = [];
        const inactive: typeof joined = [];
        for (const room of joined) {
          if (isInactiveRoom(room)) {
            stopFollowingInactiveRoom(room.id, Boolean(room.dissolved_at));
            inactive.push(room);
          } else {
            joinedIds.add(room.id);
            active.push(room);
          }
        }
        if (active.length) groups.push(...settledValues(await settleBounded(active, SUMMARY_CONCURRENCY, room => summary(room))));
        groups.push(...inactive.map(inactiveRoomSummary));
        after = page.length === 100 ? page.at(-1)!.id : undefined;
      } while (after);
      if (current()) for (const roomId of attentionGroups) if (!joinedIds.has(roomId)) clearGroupAttention(roomId);
      return { ok: true as const, groups: groups.filter(group => !personalList.hidden(group.id)) };
    }, error => {
      const retryAt = error instanceof WorkRequestDeferred ? error.retryAt
        : error instanceof SnapshotReadDeferred ? error.retryAt
        : rateLimitDeadline(error, SNAPSHOT_RATE_LIMIT_FALLBACK_MS);
      return { ...chatGroupFailure(error), ...(retryAt ? { retryAt } : {}) };
    }),
    getGroup: (roomId, options) => safe(async () => {
      if ((options as { cacheOnly?: boolean } | undefined)?.cacheOnly === true) {
        const target = id.parse(roomId);
        if (personalList.hidden(target) || !displayHistory.canDisplay(target)) throw new Error('CONVERSATION_NOT_FOUND');
        const saved = displayHistory.read(target);
        const group = (options as BotGroupGetOptions).conversationKind === 'direct' ? saved : firstGroupPage(target, saved);
        if (!group) throw new Error('CONVERSATION_NOT_FOUND');
        return { ok: true as const, group };
      }
      let target = id.parse(roomId);
      try {
        target = await resolveGroup(target); await syncPersonalList();
        if (personalList.hidden(target)) throw new Error('CONVERSATION_NOT_FOUND');
        const group = await detail(target, options);
        if (personalList.hidden(target)) throw new Error('CONVERSATION_NOT_FOUND');
        if (group.archived || group.dissolvedAt) rememberInactiveSummary(target, group);
        else inactiveSummaries.delete(target);
        if (!group.metadataRetryAt && !(options as BotGroupGetOptions | undefined)?.beforeSequence && (options as BotGroupGetOptions | undefined)?.afterSequence === undefined) displayHistory.save(target, group);
        return { ok: true as const, group };
      }
      catch (error) {
        const failure = chatGroupFailure(error);
        if (['NOT_FOUND', 'PERMISSION_DENIED'].includes(failure.errorCode)) {
          clearRoomAttachmentTimers(id.parse(roomId));
          clearRoomAttachmentTimers(target);
          incompleteDetails.delete(target);
          displayHistory.forget(id.parse(roomId)); displayHistory.forget(target); forgetRoomThreadIndex(id.parse(roomId)); forgetRoomThreadIndex(target); groupSend.forgetRoom(target);
        }
        throw error;
      }
    }, error => {
      const retryAt = error instanceof SnapshotReadDeferred ? error.retryAt : rateLimitDeadline(error, SNAPSHOT_RATE_LIMIT_FALLBACK_MS);
      return { ...chatGroupFailure(error), ...(retryAt ? { retryAt } : {}) };
    }),
    createGroup: input => safe(async () => {
      const i = groupCreateInput.parse(input); await register('foreground'); beginUpgrade();
      const create = groupManagement.prepareCreate(i);
      const room = await create().catch(async error => {
        const deadline = rateLimitDeadline(error, CHAT_SEND_RATE_LIMIT_FALLBACK_MS);
        // The dialog owns one pending submission. Bound its automatic wait and never replay
        // an ambiguous timeout, or send a request under a different signed-in account.
        if (!deadline || deadline - Date.now() > 120_000 || !current()) throw error;
        await new Promise<void>(resolve => {
          const finish = () => { clearTimeout(timer); createWaits.delete(finish); resolve(); };
          const timer = setTimeout(finish, Math.max(0, deadline - Date.now()));
          createWaits.add(finish);
        });
        if (!current()) throw new Error('OWNER_CHANGED');
        return create();
      });
      subscribe(room.id); changed(room.id); return { ok: true as const, groupId: room.id };
    }),
    sendMessage: (input, origin) => {
      if (!current()) return Promise.resolve(chatGroupFailure(new Error('OWNER_CHANGED')));
      // clientId identifies one immutable send; annotation burn-in can regenerate
      // attachment names/URLs while the controller is retrying its lost receipt.
      const identity = z.object({ conversationKind: z.literal('direct').optional(), groupId: id, clientId: z.string().min(1).max(200), text: z.string(),
        mentions: z.object({ all: z.boolean(), allBots: z.boolean().optional(), botIds: z.array(z.string()) }), division: z.boolean().optional(),
        quote: z.object({ messageId: z.string() }).optional() }).safeParse(input);
      if (!identity.success) return sendMessage(input, origin);
      const key = createHash('sha256').update(JSON.stringify([identity.data, origin?.controllerDeviceId ?? null])).digest('hex');
      const receipt = sendReceipts.get(key);
      if (receipt) return Promise.resolve(receipt);
      const pending = pendingSends.get(key);
      if (pending) return pending;
      const attempt = sendMessage(input, origin).then(result => {
        if (result.ok && current()) {
          sendReceipts.set(key, result);
          if (sendReceipts.size > 128) sendReceipts.delete(sendReceipts.keys().next().value!);
        }
        return result;
      }).finally(() => pendingSends.delete(key));
      pendingSends.set(key, attempt);
      return attempt;
    },
    updateGroup: input => safe(async () => {
      const i = groupUpdateInput.parse(input);
      i.groupId = await resolveGroup(i.groupId);
      // Local only, so saved before any server read: a handoff deciding meanwhile must already see it.
      if (i.autoContinue !== undefined) workspaces().save(i.groupId, { projectDir: null, plans: {}, ...workspaces().read(i.groupId), autoContinue: i.autoContinue });
      if (i.organizerBotId) await register('foreground');
      const s = await groupSnapshot(i.groupId);
      let projectDir = i.projectDir;
      if (projectDir) {
        const checked = await deps.validateProjectDir?.(projectDir);
        if (!checked?.ok) {
          if (checked?.errorCode === 'PROJECT_NOT_REGISTERED')
            return { ok: false as const, errorCode: 'PROJECT_NOT_REGISTERED' as const, message: checked.message };
          throw new Error('INVALID_DIRECTORY');
        }
        projectDir = checked.dir;
      }
      const updateSettings = groupManagement.prepareUpdate(i);
      if (i.repository !== undefined && !supportsGroupProject) throw new Error('CHAT_UNAVAILABLE');
      const project = i.repository === undefined ? undefined : i.repository ? parseGroupRepository(i.repository) : null;
      if (project === null && i.repository) throw new Error('INVALID_REPOSITORY');
      // Only GitHub on servers that keep no other host: said plainly rather than refused as malformed.
      if (project?.kind === 'git' && !supportsGroupProjectGit) throw new Error('REPOSITORY_HOST_UNSUPPORTED');
      await updateSettings(s, project);
      if (projectDir !== undefined) workspaces().save(i.groupId, { ...workspaces().read(i.groupId) ?? { plans: {} }, projectDir });
      // A folder chosen here that is a GitHub checkout names the group's repository when it has none
      // (owners and admins only: it is shared with the whole group). A different one is only pointed
      // out. The folder is saved either way; filling in is best effort.
      let folderRepository: { repo: string; filled: boolean } | undefined;
      if (projectDir && project === undefined && supportsGroupProject) {
        const repos = (await deps.repositoriesOfFolder?.(projectDir).catch(() => []) ?? [])
          .filter(repo => repo.kind === 'github' || supportsGroupProjectGit);
        const current = readGroupRepository(s.room.project);
        const manager = managementActor(s);
        if (repos[0] && !current && manager) {
          const filled = await api(`/conversations/${i.groupId}`, 'PATCH', { operationId: randomUUID(), expectedRevision: s.room.revision,
            project: repos[0] }, manager).then(() => true, error => {
            deps.log?.warn('Group repository was not filled in from the chosen folder', { groupId: i.groupId, ...chatErrorDiagnostic(error) });
            return false;
          });
          if (filled) folderRepository = { repo: groupRepositoryLabel(repos[0]), filled: true };
        } else if (repos[0] && current && !repos.some(repo => groupRepositoryKey(repo) === groupRepositoryKey(current))) {
          folderRepository = { repo: groupRepositoryLabel(repos[0]), filled: false };
        }
      }
      changed(i.groupId);
      // Turned on while a step waits for 继续: go on now rather than at the next change.
      if (i.autoContinue) autoContinuePlans(i.groupId);
      return { ok: true as const, ...(folderRepository ? { folderRepository } : {}) };
    }),
    stopRound: (roomId, scopeInput) => safe(() => executionCore.stopRound(roomId, scopeInput)),
    settleLaneTurn: terminal => executionCore.settleLaneTurn(terminal, input => local.settleLaneTurn(input)),
    setMembers: input => safe(async () => {
      const i = groupMembersInput.parse(input);
      const room = await resolveGroup(i.groupId); await register('foreground'); const s = await groupSnapshot(room);
      await groupManagement.setMembers(room, s, i);
      changed(room); return { ok: true as const };
    }),
    deleteGroup: groupId => safe(async () => {
      const room = await resolveGroup(id.parse(groupId)); const s = await groupSnapshot(room);
      await groupManagement.delete(room, s);
      resolvedGroups.delete(id.parse(groupId));
      displayHistory.forget(room); displayHistory.forget(id.parse(groupId)); forgetRoomThreadIndex(room); forgetRoomThreadIndex(id.parse(groupId)); groupSend.forgetRoom(room);
      changed(room); return { ok: true as const };
    }),
    continueRound: groupId => safe(() => executionCore.continueRound(groupId)),
    startPlan: input => safe(() => actPlan(input, 'start')), dismissPlan: input => safe(() => actPlan(input, 'dismiss')),
    continuePlan: input => safe(() => actPlan(input, 'continue')), retryPlan: input => safe(() => actPlan(input, 'retry')),
    editPlanStep: input => safe(() => actPlan(input, 'reassign')),
    dispose: () => {
      chatNotifications?.dispose();
      for (const post of postedThreads.values()) commitThreadPost(post);
      postedThreads.clear();
      for (const roomId of attentionGroups) clearGroupAttention(roomId);
      unsubscribeProfiles();
      unsubscribeProjects();
      disposed = true;
      for (const finish of createWaits) finish();
      incompleteDetails.clear();
      inactiveSummaries.clear();
      attentionQueue.clear();
      attentionInFlight.clear();
      pendingChangeAttention.clear();
      autoContinueRooms.clear();
      threads.dispose(); threadIndexCache.dispose(); threadIndexRevisions.clear(); mentionThreadMessages.clear(); backfilledThreadMessages.clear(); threadBackfillState.clear();
      clearInterval(timer); clearInterval(heartbeat); clearTimeout(reconnect); workPolling.dispose(); socket?.close();
      companion?.dispose(); companion = undefined; deps.companionCloud?.homes.reset();
      for (const refresh of attachmentRefreshes.values()) clearTimeout(refresh);
      attachmentRefreshes.clear();
      pendingAttachmentUpdates.clear();
      for (const retry of attachmentCleanupRetries.values()) clearTimeout(retry);
      attachmentCleanupRetries.clear();
      for (const pending of pendingChanges.values()) clearTimeout(pending);
      pendingChanges.clear();
      for (const pending of pendingReceiptRefresh.values()) clearTimeout(pending);
      pendingReceiptRefresh.clear(); othersRead.clear(); messageReaders.clear(); optimisticReads.reset();
      executionCore.dispose();
      groupSend.dispose();
    },
  };
}
