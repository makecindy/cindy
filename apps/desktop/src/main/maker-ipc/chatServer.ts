import type { BotGroupGetOptions } from '@cindy/maker-shared/botGroupChat';
import {
  attachmentPlaceholder, bodyBlocks, bodyText, chatAttachmentName, chatGroupAvatarUrl, chatGroupCapabilities, chatGroupPublicAddress, chatId as id, chatMediaNames, createChatGroupProjection, displayText,
  createChatGroupManagement, groupActionInput, groupCreateInput, groupMembersInput, groupUpdateInput,
  isGroupRoom, projectThreadShare, readChatActors, readChatMe, groupAssistantId, createChatIdentityCache,
  readChatMessages, readChatRooms, readChatSnapshot, type Actor, type Member, type Message, type Room, type Snapshot,
} from './chatServerGroupCore.js';
import { hostname } from 'node:os';
import { createChatWorkPolling, createWorkRequestGate, WorkRequestDeferred } from './chatWorkPolling.js';
import { BOT_GROUP_EDIT_TEXT_MAX_CHARS, BOT_GROUP_PERSONAL_REPLIES_ENABLED, botGroupStopRunEpoch, botGroupThreadMutationSignature, botGroupThreadReadSignature, buildEditedBotGroupContent, canStopBotGroupPlan, patchBotGroupMessageAttachments } from '@cindy/maker-shared/botGroupChat';
import { extractPlainText } from './agentHandoff.js';
import { groupFailureReadKey, isRelevantBotGroupFailure, selectActiveOwnGroupFailures, teammateChatActivity } from '@cindy/maker-shared/teammate-status';
import type { ChatUploadAttachment } from './chatServerMedia.js';
import { createConversationListState } from '@cindy/maker-shared/chatConversationList';
import { createChatOptimisticReadStore, type ChatOptimisticReadSendResult } from '@cindy/maker-shared/optimistic-read-state';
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
import { CHAT_SOCKET_HANDSHAKE_TIMEOUT_MS, chatReconnectDelayMs, watchChatSocketLiveness, type ChatSocketLiveness } from './chatSocketLiveness.js';
import { z } from 'zod';
import { and, asc, eq, gt } from 'drizzle-orm';
import { getDbClient } from '../localDb/client/current.js';
import { botGroups, botProfiles, botGroupMessages, botGroupPlans, botGroupPlanSteps, botSessionLinks } from '../localDb/schema.js';
import { UI_ACTION_TRIGGER_PREFIX } from '../../shared/interruptedTurn.js';
import { untrustedJsonBlock } from '../../shared/untrustedPrompt.js';
import {
  BOT_GROUP_ATTACHMENTS_MAX, BOT_GROUP_CLIENT_ID, type BotGroupMention, type BotGroupExecutionFailureView, type BotGroupFailureAlert,
  readBotGroupExecutionFailure,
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
import type { CompanionCloudSyncSetting } from '../../shared/companionCloudSync.js';
import { settleBounded, settledValues } from './chatTaskAttachments.js';
import { createChatHistory, type ChatHistory } from '@cindy/maker-shared/chat-history';
import { createOthersReadOverlay, isReadByOthers, parseReadReceiptFrame, projectMessageReaders } from '@cindy/maker-shared/chat-read-receipts';
import { readAllRoomMessages } from '../companion-cloud/room.js';
import type { ChatMaskState, ChatMaskSettings, ChatMaskMention } from '../../shared/botGroupChat.js';
import { groupRepositoryKey, groupRepositoryLabel, parseGroupRepository, readGroupRepository, type GroupRepository } from '../../shared/botGroupChat.js';
import { createChatExecutionCore, type Execution, type RoomExecution, type ServerPlan } from './chatExecutionCore.js';
import { captureGroupTaskReturn } from './groupTaskReturn.js';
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
  page?: { query: string; messages: Message[] };
  executions: MetadataRead<RoomExecution>;
  failures: MetadataRead<BotGroupExecutionFailureView>;
  plans: MetadataRead<ServerPlan>;
}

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
const OTHERS_READ_RECHECK_MS = 30_000;
const MESSAGE_READERS_TTL_MS = 60_000;
const MESSAGE_READERS_CACHE_LIMIT = 200;
const ATTACHMENT_REFRESH_COALESCE_MS = 200;
const THREAD_LIST_LIMIT = 100;
const THREAD_RELEVANT_LIMIT = 200;
const THREAD_BACKFILL_PAGE_SIZE = 100;
const THREAD_BACKFILL_MAX_PAGES = 10;
const THREAD_HYDRATE_MAX_THREADS = 40;
const THREAD_BACKFILL_MAX_ROOMS = 6;
const THREAD_BACKFILL_MAX_MESSAGES_PER_ROOM = 400;
const THREAD_BACKFILL_RETRY_COOLDOWN_MS = 60_000;
const CHANGE_COALESCE_MS = 150;
const PROFILE_REFRESH_MS = 300_000;
const SNAPSHOT_REUSE_MS = 30_000;
const SUMMARY_REUSE_MS = 60_000;
const SUMMARY_CONCURRENCY = 8;
export const REACTION_REVISION_MESSAGE_LIMIT = 500;
let reactionRevisionSequence = 0;
export function isRetiredGroupWelcomeInput(item: { clientId: string; retrySourceClientId?: string; persistedContent: string }): boolean {
  const groupInput = item.clientId.startsWith('bot-group:') || item.retrySourceClientId?.startsWith('bot-group:');
  return Boolean(groupInput) && extractPlainText(item.persistedContent).startsWith(
    `${UI_ACTION_TRIGGER_PREFIX}You are participating as yourself in a Cindy group chat. The host has validated a server-issued event confirming that a real human joined this group.`);
}
const CHATTER_CHANGES = new Set(['message.created', 'message.updated', 'reaction.changed', 'pin.changed', 'read.changed']);
const attachmentName = (block: Message['content'][number]) => chatAttachmentName(block, () => t('bots.groupChat.files.untitled'));
const mediaNames = (message: Message) => chatMediaNames(message, attachmentName);
const CHAT_MESSAGE_TEXT_MAX = 8000;
export function splitChatMessageText(text: string, max = CHAT_MESSAGE_TEXT_MAX): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const cut = rest.lastIndexOf('\n', max);
    let at = cut > max / 2 ? cut : max;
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
    captureTaskReturn: (...args) => service().captureTaskReturn?.(...args) ?? null,
    refreshPendingInteraction: local.refreshPendingInteraction,
    dispose: () => { active.dispose(); local.dispose(); },
  };
}

function createChatServer(local: BotGroupChatService, deps: BotGroupChatServiceDeps, config: { baseUrl: string }): BotGroupChatService {
  const scope = deps.captureOwnerScope?.();
  let disposed = false;
  if (deps.companionCloud?.shadows) deps.companionCloud.homes.setPersistedShadows(deps.companionCloud.shadows.read());
  let savedShadows = JSON.stringify(deps.companionCloud?.homes.persistedShadows() ?? []);
  let connected = false;
  const current = () => !disposed && (!scope || !deps.isOwnerScopeCurrent || deps.isOwnerScopeCurrent(scope));
  const displayHistory = chatLocalHistory(config.baseUrl, current, groupId => deps.onChanged?.({ groupId, change: 'messages' }, scope));
  const threadIndexCache = createChatThreadIndexCache(config.baseUrl, () => selfId, current);
  const executorId = `desktop:${randomUUID()}`;
  const workError = (error: unknown) => error instanceof ChatResponseError ? { status: error.status, retryAt: error.retryAt } : {};
  const workGate = createWorkRequestGate(workError);
  const backgroundGate = createWorkRequestGate(workError);
  const pendingSnapshots = new Map<string, Promise<unknown>>();
  let snapshotRetryAt = 0;
  let threadListRetryAt = 0;
  const incompleteDetails = new Map<string, DetailMetadata>();
  const rowMainChat = new Map<string, { historyGeneration?: string; page: Promise<Message[]> }>();
  const failureSourceCache = new Map<string, { message: Message | undefined; missing?: true; retryAfter?: number; historyGeneration?: string }>();
  const failureSourceCacheLimit = 256;
  const largeFailureScans = new Map<string, { signature: string; missing: Uint8Array }>();
  const clearRoomFailureSources = (roomId: string) => {
    largeFailureScans.delete(roomId);
    const prefix = `${roomId}\0`;
    for (const key of failureSourceCache.keys()) if (key.startsWith(prefix)) failureSourceCache.delete(key);
  };
  const cacheFailureSource = (key: string, entry: { message: Message | undefined; missing?: true; retryAfter?: number; historyGeneration?: string }) => {
    failureSourceCache.delete(key);
    failureSourceCache.set(key, entry);
    if (failureSourceCache.size > failureSourceCacheLimit) failureSourceCache.delete(failureSourceCache.keys().next().value!);
  };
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
  let supportsExecutor = false;
  let supportsListRemoval = false;
  const othersRead = createOthersReadOverlay();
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
  function flushOptimisticReads(roomId?: string): Promise<void> {
    if (!current()) return Promise.resolve();
    const droppedRooms = new Set<string>();
    return optimisticReads.flush(async item => {
      if (!current()) return { status: 'retry' };
      const sendActor = selfId;
      try {
        const body = {
          operationId: item.operationId,
          readSeq: item.readSeq,
          ...(item.threadRootId ? { threadRootId: item.threadRootId } : {}),
        };
        const value = await api<{ readSeq?: string }>(`/conversations/${item.roomId}/read`, 'POST', body);
        if (!current() || (sendActor && sendActor !== selfId)) return { status: 'retry' };
        const cache = history();
        const receipt = value && typeof value === 'object'
          ? { ...value, threadRootId: item.threadRootId ?? null } as Record<string, unknown>
          : null;
        if (!item.threadRootId && receipt && typeof receipt.readSeq === 'string' && /^\d+$/.test(receipt.readSeq)
          && BigInt(receipt.readSeq) > BigInt(item.readSeq)) {
          receipt.readSeq = item.readSeq;
        }
        const confirmedSeq = receipt && typeof receipt.readSeq === 'string' && /^\d+$/.test(receipt.readSeq)
          ? receipt.readSeq
          : item.readSeq;
        const applied = await cache?.readState(item.roomId, receipt ?? value, true);
        if (!applied) cache?.invalidate(item.roomId, true);
        return { status: 'ok', confirmedSeq };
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
    }, { roomId }).finally(() => {
      if (!current() || droppedRooms.size === 0) return;
      for (const droppedRoomId of droppedRooms) {
        const cached = cachedRoomSnapshot(droppedRoomId);
        if (cached) publishGroupAttention(cached);
        changed(droppedRoomId, true);
      }
    });
  }
  const messageReaders = new Map<string, { at: number; value: BotGroupMessageReaders }>();
  let messageReadersEpoch = 0;
  const forgetMessageReaders = (roomId: string) => { messageReadersEpoch++; for (const key of messageReaders.keys()) if (key.startsWith(`${roomId}:`)) messageReaders.delete(key); };
  let supportsMemberAvatar = false;
  let supportsGroupAvatar = false;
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
      clearRoomFailureSources(row.conversationId);
      displayHistory.forget(row.conversationId);
      forgetRoomThreadIndex(row.conversationId);
      groupSend.forgetRoom(row.conversationId);
      clearGroupAttention(row.conversationId);
    }
    deps.onChanged?.({ groupId: row.conversationId, change: 'list', listState: row }, scope);
    for (const [source, target] of upgradedGroups) if (target === row.conversationId)
      deps.onChanged?.({ groupId: source, change: 'list', listState: row }, scope);
  });
  let selfDeviceId: string | null = null;
  let companionHome = false;
  let companionStore = false;
  let directRoomClaims = false;
  let workAvailability = false;
  let workNotifications = false;
  let actorCursor = '0';
  let companion: CompanionCloudRuntime | undefined;
  let companionSelf: string | null = null;
  let cloudSync = new Map<string, CompanionCloudSyncSetting>();
  const keptLocal = (botId: string) => companion?.isLocalOnly(botId) ?? cloudSync.get(botId)?.off === true;
  let actorsStale = false;
  const disabledUntilRead = new Set<string>();
  let localProfilesRevision = 0, localProfilesRead = 0;
  let failureAcknowledgementRevision = 0;
  const unsubscribeReadState = deps.onGroupFailureAcknowledged?.(groupIds => {
    if (!current()) return;
    failureAcknowledgementRevision++;
    for (const groupId of groupIds) changed(groupId, true, false);
  });
  const unsubscribeProfiles = subscribeBotProfilesChanged(() => {
    actorsStale = true;
    localProfilesRevision++;
    workPolling.reset();
  });
  const runtimeReactionRevision = ++reactionRevisionSequence;
  const reactionRevisions = new Map<string, { room: number; messages: Record<string, number> }>();
  const resetReactions = (roomId: string) => reactionRevisions.set(roomId, { room: ++reactionRevisionSequence, messages: {} });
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
  let singleSpeaker = false;
  let independentReplies = false;
  let supportsGroupProject = false;
  let supportsGroupProjectGit = false;
  let supportsTeammateMentions = false;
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
    supportsListRemoval, supportsDissolve, supportsMemberAvatar, supportsGroupAvatar, supportsMessageReaders, supportsNotificationSettings,
    supportsMemberInvites, supportsMemberMentionAll, supportsMentionAudiences, independentReplies, supportsPersonalMentionHistory,
    groupAssistant: assistantActorId !== null, supportsPublicAddress, supportsGroupThreadIndex,
  });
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
  let profileFailures = new Map<string, unknown>();
  let profileRefreshedAt = 0;
  const rooms = new Map<string, string>();
  const verifiedGroups = new Set<string>();
  const isInactiveRoom = (room: Pick<Room, 'archived' | 'dissolved_at'>) => Boolean(room.archived || room.dissolved_at);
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
  function stopFollowingInactiveRoom(roomId: string, dissolved = false) {
    const existing = summaries.get(roomId)?.value;
    if (existing) rememberInactiveSummary(roomId, existing);
    autoContinueRooms.delete(roomId);
    const wasFollowed = unsubscribeRoom(roomId);
    clearGroupAttention(roomId);
    if (dissolved) retirePlanning(roomId);
    if (wasFollowed) history()?.invalidate(roomId, true);
  }
  const advanceRoom = (roomId: string, cursor: string) => {
    const known = rooms.get(roomId);
    if (known === undefined || /^\d+$/.test(cursor) && /^\d+$/.test(known) && BigInt(cursor) > BigInt(known)) rooms.set(roomId, cursor);
  };
  let socket: WebSocket | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let reconnectDelay = 500;
  let socketLiveness: ChatSocketLiveness | undefined;
  const groupIdentity = createChatIdentityCache<void>();
  let authRefresh: { promise: Promise<boolean>; background: boolean } | undefined;
  let authRefreshRetryAt = 0;
  const upgradedGroups = new Map<string, string>();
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
  const pendingChanges = new Map<string, ReturnType<typeof setTimeout>>();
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
    shouldAlert: (message, snapshot, groupId) => snapshot.room.kind === 'direct'
      || (BigInt(message.seq) > (notificationBaselines.get(groupId) ?? BigInt(message.seq))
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
      for (const [sourceId, targetId] of upgradedGroups)
        if (targetId === roomId) deps.onChanged?.({ groupId: sourceId, change: 'messages' }, scope);
    }, CHANGE_COALESCE_MS));
  };
  const membershipChanged = (roomId: string) => {
    history()?.invalidate(roomId, true);
    changed(roomId, true);
  };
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
  const hasLiveSubscription = (roomId: string) => connected && socket?.readyState === WebSocket.OPEN && rooms.has(roomId);
  function refreshRejectedToken(token: string, background = false): Promise<boolean> {
    if (!current()) return Promise.resolve(false);
    if (authRefresh) { authRefresh.background ||= background; return authRefresh.promise; }
    if (getAccessToken() !== token) return Promise.resolve(Boolean(getAccessToken()));
    if (Date.now() < authRefreshRetryAt) {
      if (background) workGate.observe(new ChatResponseError('INVALID_TOKEN', 401));
      return Promise.resolve(false);
    }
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
    const key = JSON.stringify([route, actorId, successStatus, snapshotConnection, generation(roomId)]);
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
      const serviceRetryAt = status === 503 ? deadline : undefined;
      let value;
      try { value = JSON.parse(res.body.toString('utf8')); }
      catch {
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
      if (method === 'GET' && !transportRetried && current() && isTransientGetTransportReset(error)) {
        return request<T>(route, method, data, actorId, retried, successStatus, gate, true, guard);
      }
      gate?.observe(error);
      if (error instanceof ChatResponseError && error.status === 429) backgroundGate.observe(error);
      if (error instanceof WorkRequestDeferred || (error instanceof Error && error.message === 'EDIT_RERUN_SUPERSEDED')) throw error;
      const routeTemplate = route.split('?')[0].split('/').map(part =>
        CHAT_ROUTE_WORDS.includes(part) || !part ? part : ':id').join('/');
      const operation = data && typeof data === 'object' && 'operationId' in data ? data.operationId : null;
      const details = error instanceof ChatResponseError ? detailsDiagnostic(error.details) : undefined;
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
    summaryThreadPage: (roomId, rootId, limit) => api<Message[]>(`/conversations/${roomId}/messages?threadRootId=${rootId}&limit=${limit}`),
    message: async (roomId, messageId) => await readMessage(roomId, messageId) ?? null,
    filled: roomId => changed(roomId),
  });
  const mentionThreadMessages = new Map<string, Map<string, Message>>();
  const backfilledThreadMessages = new Map<string, Map<string, Message>>();
  const threadBackfillState = new Map<string, { status: 'running' | 'done' | 'failed'; retryAt?: number; coveredCursor?: string }>();
  const threadIndexRevisions = new Map<string, string>();
  const pendingEditReruns = new Map<string, {
    room: string;
    messageId: string;
    clientId: string;
    targetRevision: number;
    continueOpId: string;
    phase: 'patching' | 'waiting_stop' | 'continuing';
    patchInFlight?: boolean;
    inFlightPatch?: Promise<void>;
    expectedText?: string;
    knownExecutionIds: Set<string>;
    createdAt: number;
  }>();
  const inFlightEditContinues = new Map<Promise<void>, { room: string; messageId: string; revision: number }>();
  const editContinuesFor = (room: string, messageId?: string, throughRevision = Infinity) =>
    Array.from(inFlightEditContinues)
      .filter(([, source]) => source.room === room && (messageId === undefined || source.messageId === messageId)
        && source.revision <= throughRevision)
      .map(([done]) => done);
  const inFlightEditPatches = new Map<string, Map<Promise<void>, string>>();
  type ManualContinueSource = { messageId: string; revision?: number };
  const inFlightManualContinues = new Map<string, Set<Promise<ManualContinueSource | undefined>>>();
  const handledEditRerunRevisions = new Map<string, number>();
  const markEditRerunHandled = (key: string, revision: number) => {
    if (revision > (handledEditRerunRevisions.get(key) ?? 0)) handledEditRerunRevisions.set(key, revision);
  };
  const latestObservedEditRevisions = new Map<string, number>();
  const roomEditStopGenerations = new Map<string, number>();
  const messageEditStopGenerations = new Map<string, number>();
  const pendingEditStops = new Map<string, {
    revision: number;
    appliesToSource: Promise<boolean>;
    preContinueExecutionIds?: ReadonlySet<string>;
    executionIds?: Set<string>;
    createdAt: number;
  }>();
  const messageEditKey = (roomId: string, messageId: string) => `${roomId}:${messageId}`;
  const retirePendingEditReruns = (
    roomId: string,
    messageId: string,
    minRevision = Number.POSITIVE_INFINITY,
    winningKey?: string,
    observedContent?: Message['content'],
  ) => {
    for (const [key, entry] of pendingEditReruns) {
      if (entry.room !== roomId || entry.messageId !== messageId) continue;
      if (entry.targetRevision < minRevision || (winningKey !== undefined && entry.targetRevision === minRevision && key !== winningKey)) {
        pendingEditReruns.delete(key);
        continue;
      }
      if (
        observedContent
        && entry.targetRevision === minRevision
        && entry.phase === 'patching'
        && entry.patchInFlight !== true
        && entry.expectedText !== undefined
      ) {
        const check = buildEditedBotGroupContent(observedContent, entry.expectedText);
        if (!check.ok || !check.unchanged) pendingEditReruns.delete(key);
      }
    }
  };
  const cancelRoomPendingEditReruns = (roomId: string) => {
    roomEditStopGenerations.set(roomId, (roomEditStopGenerations.get(roomId) ?? 0) + 1);
    for (const [key, entry] of pendingEditReruns) {
      if (entry.room === roomId) pendingEditReruns.delete(key);
    }
  };
  const cancelMessagePendingEditReruns = (roomId: string, messageId: string) => {
    const key = messageEditKey(roomId, messageId);
    messageEditStopGenerations.set(key, (messageEditStopGenerations.get(key) ?? 0) + 1);
    retirePendingEditReruns(roomId, messageId);
  };
  const observeEditRevision = (
    roomId: string,
    messageId: string,
    revision: unknown,
    winningKey?: string,
    observedContent?: Message['content'],
  ) => {
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision <= 0) return;
    const key = messageEditKey(roomId, messageId);
    const prev = latestObservedEditRevisions.get(key) ?? 0;
    if (revision > prev) latestObservedEditRevisions.set(key, revision);
    retirePendingEditReruns(roomId, messageId, revision, winningKey, observedContent);
  };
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
    const mirrors = new Set(links.flatMap(link => /^group:([^:]+):access:/.exec(link.routeKey ?? '')?.[1] ?? []));
    return result.groups.filter(group => !mirrors.has(group.id) && !workspaces().read(group.id));
  }
  const resolvedGroups = new Map<string, string>();
  const resolveGroup = async (groupId: string) => {
    const known = resolvedGroups.get(groupId);
    if (known) { void ensureRegistered(); return known; }
    await ensureRegistered();
    if (upgradedGroups.has(groupId)) return upgradedGroups.get(groupId)!;
    const [localRow] = await getDbClient().drizzle.select({ id: botGroups.id }).from(botGroups).where(eq(botGroups.id, groupId)).limit(1);
    if (localRow && (await localSources()).some(group => group.id === groupId)) {
      await ensureUpgrade('foreground');
      if (!upgradedGroups.has(groupId)) {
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
  async function publishActorProfile(profile: typeof profiles[number], found: Actor, request: typeof workApi) {
    if (keptLocal(profile.id)) return;
    if (companionHome && (found.homeDeviceId !== selfDeviceId || !!companion?.isShadowed(profile.id)
      || !companion?.installConfirmed(profile.id))) return;
    const saved = companionHome ? await readCompanionActorProfile(profile.id) : { profile, keepCloudAvatar: false };
    if (saved.profile.status !== 'active') return;
    const assertCurrent = () => {
      if (!current()) throw new Error('OWNER_CHANGED');
      if (keptLocal(profile.id)) throw new Error('TEAMMATE_KEPT_LOCAL');
    };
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
  function ensureRegistered(): Promise<void> {
    if (!selfId) return register('foreground');
    void register('background').catch(() => undefined);
    return Promise.resolve();
  }
  let registryKey = '';
  async function register(mode: 'background' | 'foreground', foregroundApi = api): Promise<void> {
    const refreshActors = groupIdentity.pending();
    if (refreshActors) return mode === 'background' ? refreshActors : refreshActors.catch(error => {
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
      const previousSync = cloudSync;
      const loadedSync = await deps.companionCloud?.readCloudSync?.() ?? new Map();
      if (cloudSync === previousSync) cloudSync = loadedSync;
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
      supportsGroupAvatar = groupCaps.supportsGroupAvatar === true;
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
      const probing = me.capabilities?.workAvailabilityVersion === 1 && !personalMask;
      if (probing !== workAvailability) { workAvailability = probing; workPolling.reset(); }
      workNotifications = me.capabilities?.workNotificationsVersion === 1;
      if (!workNotifications) workPolling.shortenIdle();
      selfDeviceId = typeof me.deviceId === 'string' && me.deviceId ? me.deviceId : null;
      companionHome = !!deps.companionCloud && me.capabilities?.companionHome === true && !!selfDeviceId;
      companionStore = (me.capabilities as { companionStore?: number } | undefined)?.companionStore === 1;
      directRoomClaims = companionHome && me.capabilities?.directRoomClaim === true;
      if (Date.now() - profileRefreshedAt > PROFILE_REFRESH_MS) {
        await request('/profile/refresh', 'POST').then(() => { profileRefreshedAt = Date.now(); }).catch(() => undefined);
      }
      const reread = [...disabledUntilRead];
      actors = await readChatActors(request);
      for (const actorId of reread) disabledUntilRead.delete(actorId);
      for (const profile of profiles) {
        if (profile.status !== 'active' || keptLocal(profile.id)) continue;
        if (actors.some(a => a.kind === 'bot' && a.externalId === profile.id)) continue;
        actors.push(await request<Actor>('/actors', 'POST', { operationId: randomUUID(), kind: 'bot', externalId: profile.id, name: profile.displayName }));
      }
      await syncCompanionHomes(request);
      const failures = new Map<string, unknown>();
      for (const profile of profiles) {
        if (profile.status !== 'active' || keptLocal(profile.id)) continue;
        const found = actors.find(a => a.kind === 'bot' && a.externalId === profile.id);
        if (!found) continue;
        try { await publishActorProfile(profile, found, request); } catch (error) {
          if (!current()) throw error;
          if (keptLocal(profile.id)) continue;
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
        if (replaced) { changed(''); for (const roomId of rooms.keys()) changed(roomId); }
      }
    })().catch(error => {
      actorsStale = true;
      if (!(error instanceof WorkRequestDeferred)) {
        registrationFailures++;
        registrationRetryAt = Math.max(workGate.until, Date.now() + Math.min(60_000, 2_000 * 2 ** Math.min(registrationFailures - 1, 5)));
      }
      throw error;
    }), current);
  }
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
        const cache = history()!;
        const key = `${actorId}:${roomId}`;
        if (refresh) cache.invalidate(roomId);
        for (let attempt = 0; attempt < 3; attempt++) {
          const snapshot = await cache.snapshot(roomId);
          const previous = transcriptViews.get(key);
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
        && !companion?.isShadowed(a.externalId) && !keptLocal(a.externalId)).map(a => ({ botId: a.externalId, actorId: a.id, name: a.name })),
      cloudSync: { read: botId => cloudSync.get(botId) ?? { off: false },
        set: (botId, setting) => { cloudSync = new Map(cloudSync).set(botId, setting); },
        offIds: () => [...cloudSync].flatMap(([botId, setting]) => setting.off ? [botId] : []) },
      paused: botId => profiles.find(p => p.id === botId)?.status === 'paused',
      actors: () => actors, refresh: () => refreshHomes('background'), refreshForeground: () => refreshHomes('foreground'),
      publish: publishHomes, syncProfile: syncActorProfiles,
      drainActorRegistration: async () => { await groupIdentity.pending()?.catch(() => undefined); },
      onShadowChanged: signalBotProfilesChanged,
      media: { upload: async (room, source, files, author) => {
        for (const file of files) if (file.path && (await fsp.stat(file.path)).size > MIRROR_ATTACHMENT_MAX_BYTES) throw new Error('ATTACHMENT_TOO_LARGE');
        return media.upload(room, source, files, author);
      }, download: (room, mediaId) => media.download(room, mediaId) },
      store: { enabled: () => companionStore, transfer: media.companionTransfer } });
    const runtime = companion;
    await registerCompanionHomes({ api: request, selfDeviceId: self, actors, log: deps.log,
      botIds: profiles.filter(p => p.status === 'active').map(p => p.id), isDemoted: botId => keptLocal(botId) || runtime.state.isDemoted(botId) });
    if (!current()) return;
    await runtime.reconcile(profiles.map(p => ({ id: p.id, status: p.status })));
    publishHomes();
  }
  function publishHomes() {
    const host = deps.companionCloud;
    if (!host || !current() || !companionHome || !companion) return;
    const shadows = companion.shadowIds();
    const key = JSON.stringify(shadows);
    if (key !== savedShadows) {
      try { host.shadows?.write(shadows); savedShadows = key; } catch (error) { deps.log?.warn('Companion shadow list not saved', chatErrorDiagnostic(error)); }
    }
    if (key !== JSON.stringify(host.homes.persistedShadows())) host.homes.setPersistedShadows(shadows);
    host.homes.update(companionSnapshot({ enabled: true, selfDeviceId, humanActorId: selfId, actors, demotedBotIds: shadows,
      profileFailure: companion.profileFailure, needsModelSetup: companion.needsModelSetup, localOnly: companion.localOnly() }));
  }
  async function syncActorProfiles(botId: string) {
    actorsStale = true;
    await groupIdentity.pending()?.catch(() => undefined);
    await register('foreground');
    const failure = profileFailures.get(botId);
    if (failure) throw failure;
  }
  async function refreshHomes(mode: 'background' | 'foreground') {
    actorsStale = true;
    await groupIdentity.pending()?.catch(() => undefined);
    if (!actorsStale || !current()) return;
    await register(mode).then(() => triggerClaim(undefined, 'reconnect')).catch(error => deps.log?.warn('Companion home refresh failed', chatErrorDiagnostic(error)));
  }
  function subscribe(roomId: string, cursor = '0') {
    const fresh = !rooms.has(roomId); advanceRoom(roomId, cursor);
    if (fresh && connected && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'subscribe', scope: `conversation:${roomId}`, after: cursor }));
    if (fresh) autoContinuePlans(roomId);
  }
  function connect() {
    if (!current()) return;
    const url = new URL(`${config.baseUrl}/v1/ws`);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url, { handshakeTimeout: CHAT_SOCKET_HANDSHAKE_TIMEOUT_MS }); socket = ws;
    let liveness: ChatSocketLiveness | undefined;
    ws.on('open', () => {
      if (!current() || socket !== ws) { ws.close(); return; }
      liveness = watchChatSocketLiveness(ws, { onDead: reason => deps.log?.warn('Chat realtime socket stopped responding; reconnecting', { reason }) });
      socketLiveness = liveness;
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
          clearRoomFailureSources(roomId);
          resetReactions(roomId);
          changed(roomId);
          return;
        }
        advanceRoom(roomId, value.cursor);
        threads.reset();
        forgetRoomThreadIndex(roomId);
        clearRoomFailureSources(roomId);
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
        backgroundGate.observe(error);
        listRetry = setTimeout(syncReadyList, Math.max(1, backgroundGate.until - Date.now()));
        listRetry.unref?.();
      });
    };
    ws.on('message', raw => { frames = frames.then(async () => {
      if (!current() || socket !== ws) return;
      try {
        const event = JSON.parse(String(raw));
        if (event.type === 'ready') {
          liveness?.ready(event.heartbeatSeconds);
          notificationBaselines.clear();
          messageReaders.clear(); messageReadersEpoch++; othersRead.clear();
          triggerClaim(undefined, 'reconnect');
          for (const cache of histories.values()) cache.reconnect();
          reconnectDelay = 500; connected = true;
          threads.reset();
          snapshotConnection += 1;
          snapshots.clear();
          for (const roomId of rooms.keys()) invalidate(roomId);
          ws.send(JSON.stringify({ type: 'subscribe', scope: `actor:${selfId}`, after: actorCursor }));
          deps.onAccountChangesResumed?.(false);
          for (const [roomId, cursor] of rooms) ws.send(JSON.stringify({ type: 'subscribe', scope: `conversation:${roomId}`, after: cursor }));
          syncReadyList();
          void flushOptimisticReads();
        } else if (event.type === 'changes') {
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
                    failureSourceCache.delete(`${roomId}\0${entityId}`);
                    largeFailureScans.delete(roomId);
                    const data = (change as { data?: { threadRootId?: string | null; revision?: unknown; message?: { threadRootId?: string | null; revision?: unknown; content?: Message['content'] } } }).data;
                    if (change.type === 'message.deleted') retirePendingEditReruns(roomId, entityId);
                    else observeEditRevision(
                      roomId,
                      entityId,
                      data?.revision ?? data?.message?.revision,
                      undefined,
                      Array.isArray(data?.message?.content) ? data.message.content : undefined,
                    );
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
                    retirePlanning(roomId, entityId);
                    executionCore.checkRoomLeases(roomId);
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
            if (!types.length || types.some(type => typeof type !== 'string' || !CHATTER_CHANGES.has(type))) {
              executionCore.checkRoomLeases(roomId);
              if (rooms.has(roomId)) autoContinuePlans(roomId);
            }
            if (changes.some(queuedForThisDevice)) {
              for (const change of changes) {
                const value = change as { entityId?: unknown; data?: { botId?: unknown } };
                if (!queuedForThisDevice(change) || typeof value.entityId !== 'string' || typeof value.data?.botId !== 'string') continue;
                if (value.data.botId === assistantActorId) {
                  executionCore.noteQueuedExecution(value.data.botId, value.entityId, roomId);
                  continue;
                }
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
              if (change.type === 'preference.changed' && typeof change.entityId === 'string') deps.onAccountPreferenceChanged?.(change.entityId);
              if (change.type === 'conversation.updated' && typeof change.entityId === 'string') {
                const state = roomUpdates.get(change.entityId) ?? { dissolved: false };
                if (change.data?.dissolvedAt) state.dissolved = true;
                if (typeof change.data?.archived === 'boolean') state.archived = change.data.archived;
                roomUpdates.set(change.entityId, state);
              }
              if (change.type === 'membership.changed') membershipChanged(change.entityId);
              else if (change.type === 'conversation.updated') changed(change.entityId);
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
          const receipt = supportsMessageReaders ? parseReadReceiptFrame(event, selfId) : null;
          if (receipt && rooms.has(receipt.conversationId)) {
            forgetMessageReaders(receipt.conversationId);
            if (othersRead.advance(receipt.conversationId, receipt.advances)) refreshReadReceipts(receipt.conversationId);
          }
        } else if (event.type === 'scope_error' && event.scope === `actor:${selfId}`) {
          if (event.error?.code === 'CURSOR_AHEAD') {
            actorCursor = '0'; workPolling.reset();
            ws.send(JSON.stringify({ type: 'subscribe', scope: event.scope, after: actorCursor }));
            deps.onAccountChangesResumed?.(true);
            return;
          }
          const head = event.error?.details?.head;
          if (event.error?.code !== 'RESET_REQUIRED' || typeof head !== 'string' || !/^\d+$/.test(head)) { ws.close(); return; }
          void (async () => {
            if (supportsListRemoval) await personalList.resync(api);
            for (const cache of histories.values()) cache.reconnect();
            await refreshHomes('background');
            if (!current() || socket !== ws || ws.readyState !== WebSocket.OPEN) return;
            for (const roomId of rooms.keys()) changed(roomId);
            changed('');
            actorCursor = head;
            triggerClaim(undefined, 'reconnect');
            ws.send(JSON.stringify({ type: 'subscribe', scope: event.scope, after: head }));
            deps.onAccountChangesResumed?.(true);
          })().catch(() => ws.close());
        } else if (event.type === 'scope_error' && event.scope.startsWith('conversation:')) {
          const roomId = event.scope.slice(13);
          if (event.error?.code === 'RESET_REQUIRED' && resetRetries.has(roomId)) return;
          invalidate(roomId);
          displayHistory.forget(roomId);
          clearRoomFailureSources(roomId);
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
            threads.reset();
            changed(roomId);
          }
        }
      } catch { ws.close(); }
    }).catch(() => ws.close()); });
    ws.on('error', () => ws.close());
    ws.on('close', () => {
      liveness?.dispose();
      if (socketLiveness === liveness) socketLiveness = undefined;
      clearTimeout(listRetry);
      for (const reset of resetRetries.values()) clearTimeout(reset.timer);
      resetRetries.clear();
      if (!current() || socket !== ws) return;
      const wasConnected = connected;
      connected = false;
      workPolling.shortenIdle();
      if (wasConnected) for (const cache of histories.values()) cache.reconnect();
      reconnect = setTimeout(() => { reconnect = undefined; connect(); }, chatReconnectDelayMs(reconnectDelay));
      reconnectDelay = Math.min(reconnectDelay * 2, 15000);
    });
  }
  function connectivityChanged() {
    if (!current()) return;
    if (reconnect) {
      clearTimeout(reconnect);
      reconnect = undefined;
      reconnectDelay = 500;
      connect();
      return;
    }
    socketLiveness?.probe();
  }
  async function readSnapshot(roomId: string) {
    id.parse(roomId); await ensureRegistered();
    const read = generation(roomId);
    const connection = snapshotConnection;
    const value = await readChatSnapshot(api, roomId);
    optimisticReads.reconcileReads(roomId, value.reads);
    if (value.room.dissolved_at) retirePlanning(roomId);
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
  async function groupSnapshot(roomId: string) {
    const value = await readSnapshot(roomId);
    if (!isGroupRoom(value.room)) throw new Error('NOT_A_GROUP');
    verifiedGroups.add(roomId);
    if (!isInactiveRoom(value.room)) subscribe(roomId, value.cursor);
    else stopFollowingInactiveRoom(roomId, Boolean(value.room.dissolved_at));
    return value;
  }
  async function directSnapshot(roomId: string) {
    const value = await readSnapshot(roomId);
    if (value.room.kind !== 'direct') throw new Error('NOT_A_GROUP');
    subscribe(roomId, value.cursor);
    return value;
  }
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
  function threadReads(s: Snapshot): Map<string, bigint> | null {
    const overlaid = withOptimisticReads(s.room.id, s);
    return overlaid.reads ? new Map(overlaid.reads.map(read => [read.thread_key, BigInt(read.read_seq)])) : null;
  }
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
  const ATTACHMENT_RETRY_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000] as const;
  const MAX_ATTACHMENT_CLEANUP_RETRIES = 2;
  const attachmentRetryDelayMs = (error: unknown, failures: number): number => {
    const status = (error as { status?: unknown } | null)?.status;
    if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429) return 30_000;
    return ATTACHMENT_RETRY_BACKOFF_MS[Math.min(Math.max(0, failures - 1), ATTACHMENT_RETRY_BACKOFF_MS.length - 1)]!;
  };
  const downloads = new Map<string, { value?: BotGroupAttachment; retryAt: number; generation: number; failures: number; cleanupRetries: number; imageCacheCleared?: boolean; permanent?: boolean }>();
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
  function fenceReceipts(s: Snapshot) {
    if (supportsMessageReaders && isGroupRoom(s.room)) othersRead.positions(s.room.id, s.othersRead);
  }
  function readPositions(roomId: string, s: Snapshot, extra: Message[] = []) {
    if (!supportsMessageReaders || !isGroupRoom(s.room)) return null;
    return othersRead.positions(roomId, s.othersRead, [...s.messages, ...extra]
      .filter(m => m.authorId === selfId && !m.deleted && m.origin !== 'system' && m.origin !== 'import'));
  }
  function markReadByOthers(views: BotGroupMessageView[], positions: ReturnType<typeof readPositions>) {
    if (!positions) return;
    for (const view of views) if (view.isSelf && view.kind !== 'notice' && !view.deleted && view.serverSequence)
      view.readByOthers = isReadByOthers(view.serverSequence, view.threadRootId, positions);
  }
  async function decorateThreads(roomId: string, views: BotGroupMessageView[], page: Message[], snapshot: Message[], members: Member[], withPreviews: boolean,
    shownShares: Array<{ id: string; messageId: string; threadRootId: string; sharerId?: string }> = [], snapshotComplete?: boolean) {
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
    return { version, updates: Object.fromEntries(shownShares.filter(share => !byId.has(share.id)).map(({ id: shareId, sharerId, ...card }) =>
      [shareId, shareView(card, sharerId && (actors.find(actor => actor.externalId === sharerId)?.id ?? sharerId))])) };
  }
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
      void flushOptimisticReads(roomId);
      return { readSeq } as T;
    }
    const value = await api<T>(`/conversations/${roomId}/read`, 'POST', data);
    const cache = history();
    cache?.invalidate(roomId, true);
    changed(roomId, true);
    return value;
  }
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
  async function threadFollowing(roomId: string, rootId: string, next?: boolean): Promise<boolean | undefined> {
    const s = await recentSnapshot(roomId);
    if (!s.reads) return undefined;
    const read = s.reads.find(entry => entry.thread_key === rootId);
    if (next === undefined) return read?.following === true;
    const written = await writeReadState<{ following: boolean }>(roomId, {
      operationId: randomUUID(), threadRootId: rootId, readSeq: read?.read_seq ?? '0', following: next });
    return written.following;
  }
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
        await cache?.clear(i.groupId).catch(() => undefined);
        optimisticReads.forgetRoom(i.groupId);
        displayHistory.forget(i.groupId);
        forgetRoomThreadIndex(i.groupId);
        threads.reset();
      }
      throw error;
    }
  }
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
  async function detail(roomId: string, options?: unknown, summaryOnly = false, attempt = 0,
    readFailureAcknowledgements = deps.readGroupFailureAcknowledgements): Promise<BotGroupDetail> {
    id.parse(roomId);
    const attentionGeneration = generation(roomId);
    const attentionConnection = snapshotConnection;
    const actorAtStart = selfId;
    const detailIsCurrent = () => current() && (!actorAtStart || actorAtStart === selfId)
      && generation(roomId) === attentionGeneration && snapshotConnection === attentionConnection;
    const o = z.object({ conversationKind: z.literal('direct').optional(), beforeSequence: z.number().int().positive().optional(), afterSequence: z.string().regex(/^\d+$/).optional(), limit: z.number().int().min(1).max(100).optional(),
      sourceMessageIds: z.array(id).optional(),
      shownShares: z.array(z.object({ id, messageId: id, threadRootId: id, sharerId: z.string().min(1).max(200).optional() })).optional(),
      includeHistoricalThreads: z.boolean().optional() }).parse(options ?? {});
    const query = new URLSearchParams({ limit: String(o.limit ?? 100) });
    if (o.beforeSequence) query.set('before', String(o.beforeSequence));
    if (o.afterSequence !== undefined) query.set('after', o.afterSequence);
    const direct = o.conversationKind === 'direct';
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
    const initialSnapshot = (!rooms.has(roomId) || Date.now() < snapshotRetryAt) ? await snapshotRead : undefined;
    const knownInactive = Boolean(initialSnapshot && isInactiveRoom(initialSnapshot.room));
    const latestPage = !o.beforeSequence && o.afterSequence === undefined;
    const threadIndexRead = direct || summaryOnly || !latestPage ? Promise.resolve(null) : threadIndexCache.load(roomId);
    const previous = !direct && !summaryOnly ? incompleteDetails.get(roomId) : undefined;
    const readMessages = () => history()?.page<Message>(roomId, query) ?? readChatMessages(api, roomId, query);
    const messagesRead = summaryOnly || previous?.page ? undefined : readMessages();
    const request = summaryOnly ? backgroundApi : api;
    const readExecutions = () => request<RoomExecution[]>(`/conversations/${roomId}/executions`);
    const executionsRead = direct || previous || knownInactive ? undefined : readExecutions();
    for (const read of [messagesRead, executionsRead]) read?.catch(() => undefined);
    const rawSnapshot = initialSnapshot ?? await snapshotRead;
    const s = shownSnapshot(rawSnapshot);
    if (optimisticReads.hasPending(roomId)) void flushOptimisticReads(roomId);
    const inactive = isInactiveRoom(s.room);
    if (!direct && s.room.archived === false && !s.room.dissolved_at && detailIsCurrent()) {
      resumeUnarchivedUpgrade(roomId);
    }
    fenceReceipts(s);
    const revision = JSON.stringify([attentionConnection, attentionGeneration, s.cursor, cacheGeneration]);
    const savedPage = previous?.revision === revision && previous.page?.query === query.toString() ? previous.page : undefined;
    const fullPage = summaryOnly ? rawSnapshot.messages : savedPage?.messages ?? await (messagesRead ?? readMessages());
    const page = shownMessages(fullPage, s.members, s.room.assistant_device_id ?? null);
    if (!summaryOnly) prefetchMessageMedia(roomId, page);
    const ownerMembers = direct ? [] : s.members;
    const metadata: DetailMetadata | undefined = direct || summaryOnly ? undefined
      : previous?.revision === revision ? previous
      : { revision, executions: { retryAt: previous?.executions.retryAt }, failures: { retryAt: previous?.failures.retryAt }, plans: { retryAt: previous?.plans.retryAt } };
    if (metadata && inactive) {
      metadata.executions = {};
      metadata.failures = {};
    }
    const executionsPromise = direct || inactive ? Promise.resolve([] as RoomExecution[]) : readDetailMetadata(metadata?.executions, roomId, () => executionsRead ?? readExecutions());
    executionsPromise.catch(() => undefined);
    const sourceIds = [...new Set([...(o.sourceMessageIds ?? []), ...page.map(m => m.id)])];
    const executionFailuresRead = summaryOnly || direct || inactive ? Promise.resolve(undefined)
      : readDetailMetadata(metadata?.failures, sourceIds.join(','),
        () => failureSnapshot(roomId, s.members, sourceIds, () => executionsPromise, () => { if (metadata?.executions.retryAt) metadata.failures.key = undefined; }));
    executionFailuresRead.catch(() => undefined);
    const executions = await executionsPromise;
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
    if (metadata && detailIsCurrent()) {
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
    const speakers: BotGroupSpeaker[] = [];
    const speakerRequesterName = (botId: string, requesterId: string | undefined) => {
      const bot = s.members.find(member => member.id === botId);
      const requester = s.members.find(member => member.id === requesterId);
      return bot && isAssistant(bot) && requester ? { requesterName: memberName(requester, ownerMembers) } : {};
    };
    const sourceMessages = new Map<string, Message | undefined>([...s.messages, ...page].map(message => [message.id, message]));
    const waitInput = (e: RoomExecution) => ({ assistant: isAssistant(s.members.find(m => m.id === e.bot_id) ?? { id: e.bot_id, kind: 'bot' }),
      requesterId: e.requester_id, status: e.status });
    const deviceWait = (e: RoomExecution) => !direct && boundAssistantDevice && !executionCore.runLocation(e.id) && !e.executor?.deviceId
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
      const executor = run?.executor ?? (e.executor?.deviceId ? e.executor : undefined);
      if (executor?.deviceId) speaker.executor = { deviceId: executor.deviceId, here: executor.deviceId === selfDeviceId,
        ...(executor.sessionId ? { sessionId: executor.sessionId } : {}), ...(executor.model ? { model: executor.model } : {}) };
      speakers.push(speaker);
    }
    const deciding = planning.get(roomId);
    if (deciding) speakers.push({ botId: deciding.botId, sessionId: null, activity: 'planning', isSelfRequested: true, sourceMessageId: deciding.sourceMessageId, threadRootId: null, timelineAt: deciding.timelineAt, ...speakerRequesterName(deciding.botId, selfId) });
    const messages = summaryOnly ? [] : await messageViews(roomId, page, s.members, ownerMembers, s.room.assistant_device_id ?? null);
    const projection = !summaryOnly ? await history()?.projection<Message>(roomId, o.sourceMessageIds ?? []) : undefined;
    const messageUpdates = projection ? await messageViews(roomId, shownMessages(projection.messages, s.members, s.room.assistant_device_id ?? null), s.members, ownerMembers, s.room.assistant_device_id ?? null) : undefined;
    const positions = readPositions(roomId, s, [...page, ...(projection?.messages ?? [])]);
    for (const views of [messages, messageUpdates ?? []]) markReadByOthers(views, positions);
    const shares = summaryOnly || direct ? undefined : await decorateThreads(roomId, [...messages, ...(messageUpdates ?? [])],
      [...page, ...(projection?.messages ?? [])], s.messages, s.members, true, o.shownShares, rawSnapshot.messages.length < THREAD_BACKFILL_PAGE_SIZE);
    const loadedThreadIndex = await threadIndexRead;
    let mainChat: readonly Message[] = [];
    if (!direct && !summaryOnly && !o.beforeSequence) {
      mainChat = fullPage;
    } else if (!direct) {
      const rowQuery = new URLSearchParams({ limit: '20' });
      mainChat = await mainChatForRow(roomId, s, cacheGeneration, () => history()?.page<Message>(roomId, rowQuery) ?? readChatMessages(backgroundApi, roomId, rowQuery));
    }
    if (cacheGeneration && history()?.generation(roomId) !== cacheGeneration) {
      if (attempt >= 2) throw new Error('CHAT_HISTORY_CHANGED');
      return detail(roomId, options, summaryOnly, attempt + 1, readFailureAcknowledgements);
    }
    if (!direct && !summaryOnly && !o.beforeSequence && rowMainChat.has(roomId)) {
      rowMainChat.set(roomId, { historyGeneration: cacheGeneration, page: Promise.resolve(fullPage) });
    }
    const threadShareUpdates = shares?.updates;
    if (detailIsCurrent()) publishGroupAttention(s);
    const readSnapshot = withOptimisticReads(roomId, s);
    const reads = threadReads(s);
    if (reads) for (const view of [...messages, ...(messageUpdates ?? [])]) if (!view.threadRootId && (view.replyCount ?? 0) > 0) view.threadUnread = threadUnread(view.id, s.messages, reads, s.mentionReadIds);
    const prevThreadRevision = threadIndexRevisions.get(roomId);
    const historyRevisionChanged = !!cacheGeneration && !!prevThreadRevision && prevThreadRevision !== cacheGeneration;
    const cachedRevisionMismatch = !!loadedThreadIndex && (loadedThreadIndex.historyRevision ?? undefined) !== cacheGeneration;
    if (historyRevisionChanged || cachedRevisionMismatch) {
      forgetRoomThreadIndex(roomId);
      if (historyRevisionChanged) clearRoomFailureSources(roomId);
    }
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
    let selfName: string | undefined;
    const localDeviceName = () => selfName ??= deps.deviceName?.().trim() || hostname();
    const listed = s.assistantComputers ?? ((assistantActorId || s.members.some(isAssistant)) ? [] : undefined);
    const assistantComputers = listed?.map(device =>
      device.id === selfDeviceId && device.name === device.id ? { ...device, name: localDeviceName() } : device);
    if (assistantComputers && selfDeviceId && !assistantComputers.some(device => device.id === selfDeviceId))
      assistantComputers.unshift({ id: selfDeviceId, name: localDeviceName() });
    const memberById = new Map(s.members.map(member => [member.id, member]));
    const planById = new Map(serverPlans.map(plan => [plan.id, plan]));
    const acknowledgedFailures = executions.some(row => row.status === 'failed') ? readFailureAcknowledgements?.() : undefined;
    const isAcknowledgedFailure = (row: { id?: string; epoch?: number }) => row.id !== undefined && row.epoch !== undefined
      && (acknowledgedFailures?.[groupFailureReadKey(roomId, row.id, row.epoch)] ?? 0) > 0;
    const relevantFailure = (row: Partial<Pick<RoomExecution, 'bot_id' | 'requester_id' | 'mask_owner_id' | 'plan_id'>>) => {
      const member = row.bot_id ? memberById.get(row.bot_id) : undefined;
      return isRelevantBotGroupFailure(row, {
        selfId,
        member: member ? { assistant: isAssistant(member), isOwned: member.ownerActorId === selfId } : undefined,
        planCreatorId: row.plan_id ? planById.get(row.plan_id)?.creator_id : undefined,
      });
    };
    for (const updated of [...mainChat, ...(projection?.messages ?? [])]) sourceMessages.set(updated.id, updated);
    const ownFailedExecutions = direct ? [] : selectActiveOwnGroupFailures({
      executions: executions.filter(e => !isBotGroupAssistantWaitPrivate(waitInput(e), selfId)),
      plans: serverPlans,
      archived: s.room.archived,
      isRelevantFailure: relevantFailure,
    }).filter(({ execution }) => !isAcknowledgedFailure(execution));
    const missingFailureSources = new Set<string>();
    const deferredFailureSources = new Set<string>();
    let sourceLookupInvalidated = false;
    let failureSourceRetryAt = 0;
    const recordFailureSourceRetryAt = (retryAt: number) => {
      if (retryAt > 0 && (!failureSourceRetryAt || retryAt < failureSourceRetryAt)) failureSourceRetryAt = retryAt;
    };
    if (ownFailedExecutions.length) {
      const now = Date.now();
      const missingSources: string[] = [];
      const sourceIds = [...new Set(ownFailedExecutions.flatMap(({ execution }) =>
        !execution.plan_id && execution.source_message_id ? [execution.source_message_id] : []))];
      let scan = largeFailureScans.get(roomId);
      if (sourceIds.length > failureSourceCacheLimit) {
        const signature = createHash('sha256').update(sourceIds.join('\0')).digest('hex');
        if (scan?.signature !== signature) {
          scan = { signature, missing: new Uint8Array(sourceIds.length) };
          largeFailureScans.set(roomId, scan);
          if (largeFailureScans.size > 32) largeFailureScans.delete(largeFailureScans.keys().next().value!);
        }
      } else if (scan) {
        largeFailureScans.delete(roomId);
        scan = undefined;
      }
      let visibleSources = 0;
      for (const [index, sourceId] of sourceIds.entries()) {
        const cacheKey = `${roomId}\0${sourceId}`;
        if (sourceMessages.has(sourceId)) {
          const fresh = sourceMessages.get(sourceId);
          if (scan && fresh) scan.missing[index] = Number(fresh.deleted === true);
          if (fresh && !fresh.deleted) visibleSources++;
          if (fresh && failureSourceCache.has(cacheKey)) cacheFailureSource(cacheKey, { message: fresh, historyGeneration: cacheGeneration });
          continue;
        }
        if (scan?.missing[index]) { missingFailureSources.add(sourceId); continue; }
        const cached = failureSourceCache.get(cacheKey);
        const sameGeneration = !cached?.message || cached.historyGeneration === cacheGeneration;
        if (cached && sameGeneration && (!cached.retryAfter || now < cached.retryAfter)) {
          if (cached.retryAfter && now < cached.retryAfter) {
            recordFailureSourceRetryAt(cached.retryAfter);
            deferredFailureSources.add(sourceId);
          }
          if (cached.missing) missingFailureSources.add(sourceId);
          if (scan && (cached.missing || cached.message?.deleted)) scan.missing[index] = 1;
          if (cached.message && !cached.message.deleted) visibleSources++;
          sourceMessages.set(sourceId, cached.message);
          continue;
        }
        if (!summaryOnly && visibleSources < 20 && missingSources.length < 10) missingSources.push(sourceId);
      }
      await settleBounded(missingSources, 4, async sourceId => {
        const cacheKey = `${roomId}\0${sourceId}`;
        const localHistory = history();
        if (localHistory) {
          const fromHistory = await localHistory.message<Message>(roomId, sourceId).catch(() => undefined);
          if (!detailIsCurrent()) { sourceLookupInvalidated = true; return; }
          if (fromHistory) {
            cacheFailureSource(cacheKey, { message: fromHistory, historyGeneration: cacheGeneration });
            sourceMessages.set(sourceId, fromHistory);
            return;
          }
        }
        try {
          const fetched = await api<Message>(`/conversations/${id.parse(roomId)}/messages/${id.parse(sourceId)}`);
          if (!detailIsCurrent()) { sourceLookupInvalidated = true; return; }
          if (fetched?.id !== sourceId || !Array.isArray(fetched.content)) throw new Error('INVALID_CHAT_RESPONSE');
          cacheFailureSource(cacheKey, { message: fetched, historyGeneration: cacheGeneration });
          sourceMessages.set(sourceId, fetched);
        } catch (error) {
          if (!detailIsCurrent()) { sourceLookupInvalidated = true; return; }
          if (error instanceof ChatResponseError && [403, 404, 410].includes(error.status)) {
            cacheFailureSource(cacheKey, { message: undefined, missing: true });
            missingFailureSources.add(sourceId);
          } else {
            const retryAfter = error instanceof ChatResponseError && error.retryAt ? error.retryAt : Date.now() + 60_000;
            cacheFailureSource(cacheKey, { message: undefined, retryAfter });
            recordFailureSourceRetryAt(retryAfter);
            deferredFailureSources.add(sourceId);
          }
          sourceMessages.set(sourceId, undefined);
        }
      });
      if (sourceLookupInvalidated) {
        if (attempt >= 2 || !current()) throw new Error('CHAT_HISTORY_CHANGED');
        return detail(roomId, options, summaryOnly, attempt + 1, readFailureAcknowledgements);
      }
      if (scan && detailIsCurrent()) {
        for (const sourceId of missingSources) {
          if (missingFailureSources.has(sourceId) || sourceMessages.get(sourceId)?.deleted) scan.missing[sourceIds.indexOf(sourceId)] = 1;
        }
      }
      if (missingSources.length && detailIsCurrent()) changed(roomId, true, false);
    }
    const resolvedFailureSources = [...sourceMessages.values()].filter((m): m is Message => !!m);
    const failureSourceIds = summaryOnly ? [] : executions.flatMap(row => row.status === 'failed' && !row.plan_id && row.source_message_id && relevantFailure(row)
      && !missingFailureSources.has(row.source_message_id) && !deferredFailureSources.has(row.source_message_id)
      ? [row.source_message_id] : []);
    const failureSources = threads.sources(roomId, failureSourceIds, [...s.messages, ...mainChat, ...page, ...resolvedFailureSources], { cacheOnly: true });
    const activeGroupFailures = new Set(ownFailedExecutions.map(({ execution }) => execution));
    const teammateActivity = teammateChatActivity({
      executions: executions.filter(e => !isBotGroupAssistantWaitPrivate(waitInput(e), selfId)
        && (e.status !== 'failed' || e.plan_id || ((direct || activeGroupFailures.has(e)) && !missingFailureSources.has(e.source_message_id)
          && sourceMessages.get(e.source_message_id)?.deleted !== true && failureSources.get(e.source_message_id)?.deleted !== true))),
      plans: serverPlans,
      planning: !!deciding,
      archived: s.room.archived,
      lastMessageAt: projected.lastMessage?.createdAt ?? 0,
      isAcknowledgedFailure,
      isRelevantFailure: relevantFailure,
    });
    const failureAlerts: BotGroupFailureAlert[] = [];
    if (!direct && ownFailedExecutions.length) {
      const seenKeys = new Set<string>();
      for (const { execution, updatedAt } of ownFailedExecutions) {
        const parsed = readBotGroupExecutionFailure(execution, roomId);
        if (!parsed) continue;
        const alertKey = `${parsed.executionId}:${parsed.epoch}`;
        if (seenKeys.has(alertKey)) continue;
        if (!parsed.planId && (missingFailureSources.has(parsed.sourceMessageId) || deferredFailureSources.has(parsed.sourceMessageId))) continue;
        const source = sourceMessages.get(parsed.sourceMessageId);
        if (source?.deleted) continue;
        if (!summaryOnly && !parsed.planId && !source) continue;
        seenKeys.add(alertKey);
        const member = s.members.find(value => value.id === parsed.botId);
        const resolvedThreadRootId = parsed.planId ? null : source ? (source.threadRootId ?? null) : undefined;
        failureAlerts.push({
          key: alertKey,
          executionId: parsed.executionId,
          epoch: parsed.epoch,
          sourceMessageId: parsed.sourceMessageId,
          ...(resolvedThreadRootId !== undefined ? { threadRootId: resolvedThreadRootId } : {}),
          botId: localBot(parsed.botId)?.id ?? parsed.botId,
          botName: member ? memberName(member, ownerMembers) : actors.find(actor => actor.id === parsed.botId)?.name ?? '',
          code: parsed.code,
          ...(parsed.reason ? { reason: parsed.reason } : {}),
          planId: parsed.planId,
          updatedAt,
        });
        if (failureAlerts.length === 20) break;
      }
    }
    const enrichedExecutionFailures = executionFailures?.map(failure => {
      const planCreatorId = failure.planId ? planById.get(failure.planId)?.creator_id : undefined;
      return planCreatorId ? { ...failure, planCreatorId } : failure;
    });
    const effectiveMetadataRetryAt = failureSourceRetryAt
      ? (metadataRetryAt ? Math.min(metadataRetryAt, failureSourceRetryAt) : failureSourceRetryAt)
      : metadataRetryAt;
    const assistantIds = !direct ? assistantSessionIdsForRoom(roomId) : [];
    return { ...(!direct && boundAssistantDevice && assistantComputers?.length ? { assistantComputers, assistantDeviceId: s.room.assistant_device_id ?? null, ...(selfDeviceId ? { assistantSelfDeviceId: selfDeviceId } : {}) } : {}), ...projected, ...(assistantIds.length ? { assistantSessionIds: assistantIds } : {}), reactionRevision: reactionRevisions.get(roomId)?.room ?? runtimeReactionRevision, reactionRevisions: { ...reactionRevisions.get(roomId)?.messages }, migrationPending: [...upgradeErrors.keys()].some(source => upgradedGroups.get(source) === roomId), canStopAll: false, supportsOwnedStop: true, ...(!direct && singleSpeaker ? { singleSpeaker: true, ...(!independentReplies ? { supportsDivision: true } : {}) } : {}),
      teammateActivity, ...(!direct ? { failureAlerts } : {}),
      projectDir: folder.dir, ...(folder.dir && folder.auto ? { projectDirAuto: true } : {}),
      ...(!direct && supportsGroupThreadIndex ? { supportsGroupThreadIndex: true } : {}),
      ...(!direct && supportsGroupProject ? { supportsGroupProject: true, project: readGroupRepository(s.room.project), ...(supportsGroupProjectGit ? { supportsGroupProjectGit: true } : {}) } : {}),
      ...(singleSpeaker ? { autoContinue: workspace?.autoContinue === true } : {}), speakingBotIds: speakers.map(s => s.botId), planningBotId: planning.get(roomId)?.botId ?? null, openPlan: open ? { id: open.id, status: open.status, currentStep: open.currentStep, stepCount: open.steps.length, currentBotName: open.steps[open.currentStep ?? 0]?.botName ?? null, currentStepStatus: open.steps[open.currentStep ?? 0]?.status ?? null, ...(open.kind ? { kind: open.kind } : {}) } : null,
      ...(effectiveMetadataRetryAt ? { metadataRetryAt: effectiveMetadataRetryAt } : {}),
      messages, ...(!summaryOnly ? hiddenNoticePageBoundary(fullPage, page.length) : {}), ...(projection ? { historyRevision: projection.generation, messageUpdates } : {}), executionFailures: enrichedExecutionFailures, ...(threadShareUpdates && Object.keys(threadShareUpdates).length ? { threadShareUpdates } : {}),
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
    pendingMessageEdits: (room, sourceId) => Array.from(inFlightEditPatches.get(room) ?? [])
      .filter(([, messageId]) => messageId === sourceId).map(([done]) => done),
    caps: () => ({ groupDiscussionParity, independentReplies, singleSpeaker, supportsMemberMentionAll,
      supportsMentionAudiences, supportsPersonalMentionHistory }),
    safe: (fn, failure) => safe(fn, failure),
    deferredAt: error => error instanceof SnapshotReadDeferred ? error.retryAt : undefined,
  });
  const { sendMessage, namesNobody, withReplyRecipient, resolveMentions, namedBroadcastMentions, retirePlanning, replacePlanIntent, planning, hasPlanning } = groupSend;
  const executionPorts = desktopChatExecutionPorts(deps, config.baseUrl, () => selfId, current);
  function assistantSessionIdsForRoom(roomId: string): string[] {
    if (!current()) return [];
    const ids = new Set<string>();
    const threadPrefix = `${roomId}:thread:`;
    try {
      const assistants = executionPorts.assistantSessionStore().read();
      for (const [key, record] of Object.entries(assistants)) {
        if ((key === roomId || key.startsWith(threadPrefix)) && record.sessionId) {
          ids.add(record.sessionId);
        }
      }
    } catch {
    }
    try {
      const cards = executionPorts.taskCardStore().read();
      for (const card of Object.values(cards)) {
        if (card.roomId !== roomId || !card.taskId) continue;
        const isAssistantCard =
          (assistantActorId !== null && card.botId === assistantActorId)
          || (!localBot(card.botId) && Boolean(card.openerTaskId && ids.has(card.openerTaskId)));
        if (!isAssistantCard) continue;
        const qualified = card.deviceId && card.deviceId !== selfDeviceId
          ? `${card.deviceId}::${card.taskId}`
          : card.taskId;
        ids.add(qualified);
      }
    } catch {
    }
    return [...ids].sort().slice(0, 200);
  }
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
    onManualContinue: (roomId, sourceMessageId, revision) => {
      if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision <= 0) return;
      markEditRerunHandled(messageEditKey(roomId, sourceMessageId), revision);
      for (const [pendingKey, entry] of pendingEditReruns) {
        if (
          entry.room === roomId
          && entry.messageId === sourceMessageId
          && entry.patchInFlight !== true
          && entry.targetRevision <= revision
        ) {
          pendingEditReruns.delete(pendingKey);
        }
      }
    },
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
  function queuedForThisDevice(change: unknown) {
    const value = change as { type?: unknown; data?: { status?: unknown; botId?: unknown } } | null;
    return value?.type === 'execution.changed' && value.data?.status === 'queued'
      && (typeof value.data.botId !== 'string' || ownedActiveBot(value.data.botId) || value.data.botId === assistantActorId);
  }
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
  const stopConnectivityWatch = deps.watchConnectivity?.(connectivityChanged);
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
  const inviteToken = async (link: string) => {
    const shareId = parseChatInvitationShareId(link);
    return z.string().regex(/^[A-Za-z0-9_-]{43}$/).parse(shareId ? await resolveChatInviteShare(shareId) : parseChatInvitationToken(link) ?? '');
  };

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
  interface ThreadPost {
    body: { operationId: string; threadRootId: string; content: ChatContentBlock[]; mentions: string[]; mentionAudience?: Message['mentionAudience'] };
    prepared?: BotGroupPreparedAttachments;
  }
  const postedThreads = new Map<string, ThreadPost>();
  const commitThreadPost = (post: ThreadPost) => { post.prepared?.commit(); post.prepared = undefined; };
  const chatServer: ChatServerApi = {
    hiddenGroups: input => result(async () => {
      const action = z.discriminatedUnion('type', [
        z.object({ type: z.literal('list') }).strict(),
        z.object({ type: z.literal('restore'), id, revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict(),
      ]).parse(input);
      await ensureRegistered();
      if (!supportsListRemoval) throw new Error('LIFECYCLE_UNAVAILABLE');
      if (action.type === 'list') return { groups: await personalList.listHiddenGroups(api) };
      await personalList.restoreHiddenGroup(api, action.id, action.revision, randomUUID());
      changed(action.id);
      return { groups: [] };
    }),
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
        await api(`/conversations/${target}/assistant-device`, 'POST', { operationId: randomUUID(), deviceId: action.deviceId });
        membershipChanged(target);
        return {};
      }
      if (action.type === 'cancelAssistantDeviceWait') {
        if (!boundAssistantDevice) throw new Error('CHAT_UNAVAILABLE');
        const [snapshot, executions] = await Promise.all([recentSnapshot(target), api<RoomExecution[]>(`/conversations/${target}/executions`)]);
        const e = executions.find(candidate => candidate.id === action.executionId);
        if (!e || !['queued', 'needs_input'].includes(e.status)) return {};
        const bot = snapshot.members.find(m => m.id === e.bot_id) ?? { id: e.bot_id, kind: 'bot' };
        if (!isAssistant(bot) || e.requester_id !== selfId) throw new Error('ROLE_REQUIRED');
        const epoch = botGroupStopRunEpoch(e);
        if (typeof e.source_message_id === 'string' && e.source_message_id) {
          cancelMessagePendingEditReruns(target, e.source_message_id);
        }
        await api(`/conversations/${target}/executions/${e.id}/control${epoch === undefined ? '' : `?runEpoch=${epoch}`}`, 'POST',
          { operationId: randomUUID(), action: 'stop' });
        changed(target);
        return {};
      }
      const uploadAvatarImage = async (image: { type: 'set'; data: Uint8Array; mimeType: string }) => {
        validateAvatarUpload(image, ({ buffer }) => {
          const decoded = nativeImage.createFromBuffer(Buffer.from(buffer));
          return decoded.isEmpty() ? null : decoded.getSize();
        });
        if (!current()) throw new Error('OWNER_CHANGED');
        const uploaded = await uploadPublicAsset({ fetchImpl: (input, init) => net.fetch(input, init),
          getBaseUrl: () => getClientEndpoint('ossApiBaseUrl'), getToken: () => current() ? getAccessToken() : null },
        { scene: 'avatar', contentType: image.mimeType, body: image.data });
        if (!current()) throw new Error('OWNER_CHANGED');
        if (!uploaded.ok) throw new Error('PROFILE_AVATAR_UPLOAD_FAILED');
        return uploaded.publicUrl;
      };
      if (action.type === 'avatar') {
        if (!supportsMemberAvatar) throw new Error('CHAT_UNAVAILABLE');
        const snapshot = await groupSnapshot(target);
        const member = snapshot.members.find(m => m.id === action.actorId && m.state === 'joined');
        if (!member || (member.id !== selfId && member.ownerActorId !== selfId)) throw new Error('ACTOR_NOT_OWNED');
        if (action.avatar.type === 'keep') return {};
        let avatar: string | null = null;
        if (action.avatar.type === 'set') {
          avatar = await uploadAvatarImage(action.avatar);
        }
        await api(`/conversations/${target}/nickname`, 'POST', { operationId: randomUUID(), actorId: action.actorId, avatar });
        changed(target); return {};
      }
      if (action.type === 'groupAvatar') {
        if (!supportsGroupAvatar) throw new Error('CHAT_UNAVAILABLE');
        await groupManagement.setGroupAvatar(target, action.avatar.type === 'set' ? await uploadAvatarImage(action.avatar) : null);
        changed(target); return {};
      }
      if (action.type === 'hide') {
        if (!supportsListRemoval) throw new Error('LIFECYCLE_UNAVAILABLE');
        await personalList.setHidden(api, target, true, randomUUID());
        optimisticReads.forgetRoom(target);
        changed(target); return { listState: personalList.get(target) };
      }
      await groupManagement.manage(target, action);
      if (action.type === 'read' || action.type === 'notifications') return {};
      if (action.type === 'dissolve') {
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
      if (following === undefined) throw new Error('CHAT_UNAVAILABLE');
      return { following };
    }),
    editMessage: async input => {
      try {
        const i = z.object({
          groupId: id,
          messageId: id,
          text: z.string().max(BOT_GROUP_EDIT_TEXT_MAX_CHARS),
          expectedRevision: z.number().int().positive(),
          clientId: operationId,
          rerunIfActive: z.boolean().optional(),
        }).strict().parse(input);
        const room = await groupRoom(i.groupId);
        const rerunKey = `${room}:${i.messageId}:${i.clientId}`;
        const msgKey = messageEditKey(room, i.messageId);
        const stopRerunsThrough = (revision: number) => {
          markEditRerunHandled(msgKey, revision);
          retirePendingEditReruns(room, i.messageId, revision + 1);
        };
        const matchesExecution = (e: Execution) => e.source_message_id === i.messageId && !e.plan_id;
        const inFlightContinuations = (revision: number): Promise<boolean>[] => {
          const pending = Array.from(inFlightManualContinues.get(room) ?? [], done => done.then(source =>
            source?.messageId === i.messageId && (source.revision === undefined || source.revision === revision)));
          const planner = groupSend.planningContinueFor(room, i.messageId);
          if (planner) pending.push(planner.then(() => true, () => true));
          for (const done of editContinuesFor(room, i.messageId, revision)) pending.push(done.then(() => true));
          return pending;
        };
        const pendingRerunBaseline = (revision: number) => {
          for (const entry of pendingEditReruns.values()) {
            if (entry.room === room && entry.messageId === i.messageId && entry.targetRevision === revision
              && entry.expectedText?.trim() === i.text.trim()) {
              return entry.knownExecutionIds;
            }
          }
        };
        const baselineAtStopRequest = i.rerunIfActive === false ? pendingRerunBaseline(i.expectedRevision + 1) : undefined;
        const atStopRequest = i.rerunIfActive === false ? inFlightContinuations(i.expectedRevision + 1) : [];
        const stopGenAtCheck = {
          room: roomEditStopGenerations.get(room) ?? 0,
          message: messageEditStopGenerations.get(msgKey) ?? 0,
        };
        const stoppedSinceCheck = () => (roomEditStopGenerations.get(room) ?? 0) !== stopGenAtCheck.room
          || (messageEditStopGenerations.get(msgKey) ?? 0) !== stopGenAtCheck.message;
        if (!selfId) await ensureRegistered();
        const invalidateMessage = (messageId: string, threadRootId: string | null | undefined, deleted: boolean) => {
          failureSourceCache.delete(`${room}\0${messageId}`);
          largeFailureScans.delete(room);
          threads.invalidate(room, messageId);
          backfilledThreadMessages.get(room)?.delete(messageId);
          mentionThreadMessages.get(room)?.delete(messageId);
          const cachedIndex = threadIndexCache.peek(room);
          if (cachedIndex && (messageId in cachedIndex.entries || (threadRootId && threadRootId in cachedIndex.entries))) {
            const nextEntries = { ...cachedIndex.entries };
            if (messageId in nextEntries) {
              if (deleted) delete nextEntries[messageId];
              else nextEntries[messageId] = { ...nextEntries[messageId]!, dirty: true, rootResolved: false };
            } else if (threadRootId) {
              nextEntries[threadRootId] = { ...nextEntries[threadRootId]!, dirty: true };
            }
            threadIndexCache.save(room, { ...cachedIndex, entries: nextEntries });
          }
        };
        const now = Date.now();
        for (const [key, entry] of pendingEditReruns) {
          if (now - entry.createdAt > 5 * 60_000) pendingEditReruns.delete(key);
        }
        for (const [key, stop] of pendingEditStops) {
          if (now - stop.createdAt > 5 * 60_000) pendingEditStops.delete(key);
        }
        const runPendingEditRerun = async (
          continueOpId: string,
          targetRev: number,
          needsExecutionCheck = true,
        ) => {
          const isRerunSuperseded = () => {
            if (stoppedSinceCheck()) return true;
            if ((latestObservedEditRevisions.get(msgKey) ?? 0) > targetRev) return true;
            if ((handledEditRerunRevisions.get(msgKey) ?? 0) >= targetRev) return true;
            const entry = pendingEditReruns.get(rerunKey);
            if (!entry || entry.continueOpId !== continueOpId || entry.targetRevision !== targetRev) return true;
            const cached = history()?.cachedMessages<Message>(room).find(m => m.id === i.messageId);
            if (cached && (cached.deleted || (typeof cached.revision === 'number' && cached.revision > targetRev))) {
              return true;
            }
            return false;
          };
          const editRerunSuperseded = new Error('EDIT_RERUN_SUPERSEDED');
          const deadline = Date.now() + 12_000;
          const delays = [150, 250, 400, 500];
          let attempt = 0;
          let rerun: 'restarted' | 'stop_timeout' | 'blocked_by_plan' | 'failed' | 'skipped' = 'stop_timeout';
          while (current()) {
            while (current()) {
              const waits = [
                ...Array.from(pendingEditReruns.values())
                  .filter(entry =>
                    entry.room === room
                    && entry.messageId === i.messageId
                    && entry.targetRevision > targetRev
                    && entry.inFlightPatch
                  )
                  .map(entry => entry.inFlightPatch!),
                ...(inFlightManualContinues.get(room) ? Array.from(inFlightManualContinues.get(room)!) : []),
              ];
              if (waits.length === 0) break;
              await Promise.all(waits);
            }
            if (isRerunSuperseded()) {
              rerun = 'skipped';
              break;
            }
            if (attempt > 0 && Date.now() >= deadline) break;
            const activeEntry = pendingEditReruns.get(rerunKey)!;
            let continueDone: ReturnType<typeof Promise.withResolvers<void>> | undefined;
            let waitMs = 0;
            let done = false;
            try {
              if (needsExecutionCheck) {
                const executions = await api<Execution[]>(`/conversations/${room}/executions`);
                if (executions.some(e => matchesExecution(e) && !activeEntry.knownExecutionIds.has(e.id))) {
                  rerun = 'skipped';
                  break;
                }
                needsExecutionCheck = false;
                continue;
              }
              continueDone = Promise.withResolvers<void>();
              inFlightEditContinues.set(continueDone.promise, { room, messageId: i.messageId, revision: targetRev });
              activeEntry.phase = 'continuing';
              await request(
                `/conversations/${room}/messages/${i.messageId}/continue`,
                'POST',
                { operationId: continueOpId },
                undefined,
                false,
                undefined,
                undefined,
                false,
                {
                  check: () => {
                    if (isRerunSuperseded()) throw editRerunSuperseded;
                  },
                },
              );
              if (pendingEditReruns.get(rerunKey)?.continueOpId === continueOpId) pendingEditReruns.delete(rerunKey);
              rerun = 'restarted';
              changed(room);
              done = true;
            } catch (continueError) {
              if (continueError === editRerunSuperseded) {
                if (pendingEditReruns.get(rerunKey)?.continueOpId === continueOpId) pendingEditReruns.delete(rerunKey);
                rerun = 'skipped';
                done = true;
              } else if (continueError instanceof ChatResponseError && continueError.message === 'PLAN_OPEN') {
                if (pendingEditReruns.get(rerunKey)?.continueOpId === continueOpId) pendingEditReruns.delete(rerunKey);
                rerun = 'blocked_by_plan';
                done = true;
              } else {
                const waitingStop = continueError instanceof ChatResponseError && continueError.message === 'DISCUSSION_ACTIVE';
                const transient = !(continueError instanceof ChatResponseError) || retryableResponse(continueError);
                if (continueDone && (waitingStop || transient) && pendingEditReruns.get(rerunKey) === activeEntry) {
                  activeEntry.phase = 'waiting_stop';
                }
                if (!waitingStop && !transient) {
                  if (pendingEditReruns.get(rerunKey)?.continueOpId === continueOpId) pendingEditReruns.delete(rerunKey);
                  rerun = 'failed';
                  done = true;
                } else {
                  const currentTime = Date.now();
                  const remaining = deadline - currentTime;
                  const serverRetryAt = chatRetryDeadline(continueError);
                  if (remaining <= 0 || serverRetryAt > deadline) {
                    if (pendingEditReruns.get(rerunKey)?.continueOpId === continueOpId) pendingEditReruns.delete(rerunKey);
                    rerun = 'stop_timeout';
                    done = true;
                  } else {
                    if (waitingStop) executionCore.checkRoomLeases(room);
                    const serverWaitMs = serverRetryAt > currentTime ? serverRetryAt - currentTime : 0;
                    waitMs = Math.max(Math.min(delays[Math.min(attempt, delays.length - 1)]!, remaining), serverWaitMs);
                    attempt += 1;
                  }
                }
              }
            } finally {
              if (continueDone) {
                inFlightEditContinues.delete(continueDone.promise);
                continueDone.resolve();
              }
            }
            if (done) break;
            needsExecutionCheck = true;
            await new Promise(resolve => setTimeout(resolve, waitMs));
          }
          if (!current() && rerun !== 'restarted') rerun = 'skipped';
          return rerun;
        };
        const mergeEditCache = async (
          seq: string,
          content: Message['content'],
          revision: number,
          deleted = false,
        ) => {
          const cached = history()?.cachedMessages<Message>(room).find(m => m.id === i.messageId);
          if (!deleted && cached && (cached.deleted || (typeof cached.revision === 'number' && cached.revision >= revision))) {
            return;
          }
          const patch: Pick<Message, 'id' | 'seq' | 'content' | 'revision'> & { deleted?: boolean } = {
            id: i.messageId,
            seq,
            content,
            revision,
            ...(deleted ? { deleted: true } : {}),
          };
          await history()?.mergeMessage(room, patch).catch(() => undefined);
        };
        const source = await api<Message>(`/conversations/${room}/messages/${i.messageId}`);
        const sourceRevision = typeof source.revision === 'number' && Number.isSafeInteger(source.revision) && source.revision > 0
          ? source.revision : 1;
        if (source.deleted) {
          retirePendingEditReruns(room, i.messageId);
          await mergeEditCache(source.seq, source.content, sourceRevision, true);
          invalidateMessage(i.messageId, source.threadRootId, true);
          changed(room);
          return { ok: false, errorCode: 'MESSAGE_DELETED', latestDeleted: true };
        }
        if (source.origin === 'system') return { ok: false, errorCode: 'SYSTEM_MESSAGE_READ_ONLY' };
        if (source.authorId !== selfId) return { ok: false, errorCode: 'AUTHOR_REQUIRED' };
        const currentRevision = sourceRevision;
        observeEditRevision(room, i.messageId, currentRevision, undefined, source.content);
        const built = buildEditedBotGroupContent(source.content, i.text);
        if (currentRevision !== i.expectedRevision) {
          await mergeEditCache(source.seq, source.content, currentRevision, false);
          invalidateMessage(i.messageId, source.threadRootId, false);
          changed(room);
          if (currentRevision > i.expectedRevision && built.ok && built.unchanged) {
            if (i.rerunIfActive === false) {
              if (currentRevision === i.expectedRevision + 1 && latestObservedEditRevisions.get(msgKey) === currentRevision) {
                const continuations = atStopRequest.concat(inFlightContinuations(currentRevision));
                const preContinueExecutionIds = baselineAtStopRequest ?? pendingRerunBaseline(currentRevision);
                if ((continuations.length || preContinueExecutionIds) && !pendingEditStops.has(rerunKey)) {
                  pendingEditStops.set(rerunKey, { revision: currentRevision, createdAt: now, preContinueExecutionIds,
                    appliesToSource: Promise.all(continuations).then(matches => preContinueExecutionIds !== undefined || matches.some(Boolean)),
                  });
                }
                retirePlanning(room, i.messageId);
                stopRerunsThrough(currentRevision);
                const stop = pendingEditStops.get(rerunKey);
                if (stop?.revision === currentRevision && await stop.appliesToSource) {
                  const executions = await api<Execution[]>(`/conversations/${room}/executions`);
                  const active = executions.filter(e => matchesExecution(e) && !stop.preContinueExecutionIds?.has(e.id)
                    && ['queued', 'running', 'needs_input'].includes(e.status));
                  stop.executionIds ??= new Set(active.map(e => e.id));
                  for (const e of active) {
                    if (!stop.executionIds.has(e.id) || latestObservedEditRevisions.get(msgKey) !== currentRevision) continue;
                    const epoch = botGroupStopRunEpoch(e);
                    const query = epoch === undefined ? '' : `?runEpoch=${epoch}`;
                    await api(`/conversations/${room}/executions/${e.id}/control${query}`, 'POST', {
                      operationId: randomUUID(), action: 'stop',
                    });
                    stop.executionIds.delete(e.id);
                  }
                  executionCore.checkRoomLeases(room);
                  changed(room);
                }
                if (pendingEditStops.get(rerunKey) === stop) pendingEditStops.delete(rerunKey);
              }
              return { ok: true, revision: currentRevision, unchanged: true };
            }
            const pending = pendingEditReruns.get(rerunKey);
            if (pending?.targetRevision === currentRevision) {
              retirePlanning(room, i.messageId);
              while (current() && !stoppedSinceCheck() && pendingEditReruns.get(rerunKey) === pending) {
                const inFlight = inFlightContinuations(currentRevision);
                if (inFlight.length) {
                  await Promise.all(inFlight);
                  continue;
                }
                const executions = await api<Execution[]>(`/conversations/${room}/executions`);
                if (inFlightContinuations(currentRevision).length) continue;
                if (!current() || stoppedSinceCheck() || pendingEditReruns.get(rerunKey) !== pending
                  || (handledEditRerunRevisions.get(msgKey) ?? 0) >= currentRevision
                  || executions.some(e => matchesExecution(e) && !pending.knownExecutionIds.has(e.id))) break;
                pending.phase = 'waiting_stop';
                executionCore.checkRoomLeases(room);
                const rerun = await runPendingEditRerun(pending.continueOpId, currentRevision, false);
                if (pendingEditReruns.get(rerunKey) === pending) pendingEditReruns.delete(rerunKey);
                return { ok: true, revision: currentRevision, unchanged: true, rerun };
              }
              if (pendingEditReruns.get(rerunKey) === pending) pendingEditReruns.delete(rerunKey);
            }
            return { ok: true, revision: currentRevision, unchanged: true };
          }
          return {
            ok: false,
            errorCode: 'REVISION_CONFLICT',
            latestRevision: currentRevision,
            latestText: displayText(source),
          };
        }
        if (!built.ok) return { ok: false, errorCode: built.errorCode };
        if (built.unchanged) return { ok: true, revision: currentRevision, unchanged: true };
        let shouldRerun = false;
        let knownExecutionIds = new Set<string>();
        while (current()) {
          const inFlight = inFlightContinuations(currentRevision);
          if (inFlight.length) {
            await Promise.all(inFlight);
            continue;
          }
          if (i.rerunIfActive === false || stoppedSinceCheck()) break;
          const executions = (await api<Execution[]>(`/conversations/${room}/executions`)).filter(matchesExecution);
          if (inFlightContinuations(currentRevision).length) continue;
          if (stoppedSinceCheck()) break;
          knownExecutionIds = new Set(executions.map(e => e.id));
          shouldRerun = planning.get(room)?.sourceMessageId === i.messageId
            || executions.some(e => ['queued', 'running'].includes(e.status));
          for (const [key, entry] of pendingEditReruns) {
            if (entry.room !== room || entry.messageId !== i.messageId || entry.targetRevision !== currentRevision
              || entry.phase === 'continuing') continue;
            if ((handledEditRerunRevisions.get(msgKey) ?? 0) < currentRevision
              && !executions.some(e => !entry.knownExecutionIds.has(e.id))) {
              shouldRerun = true;
            } else {
              pendingEditReruns.delete(key);
            }
          }
          break;
        }
        if (!current()) throw new Error('OWNER_CHANGED');
        const targetRevision = currentRevision + 1;
        const existingPending = pendingEditReruns.get(rerunKey);
        const continueOpId = shouldRerun
          ? (existingPending && existingPending.targetRevision === targetRevision
              ? existingPending.continueOpId
              : randomUUID())
          : undefined;
        let releasePatch: (() => void) | undefined;
        const patchDone = new Promise<void>(resolve => { releasePatch = resolve; });
        const roomPatches = inFlightEditPatches.get(room) ?? new Map<Promise<void>, string>();
        roomPatches.set(patchDone, i.messageId);
        inFlightEditPatches.set(room, roomPatches);
        if (i.rerunIfActive === false) stopRerunsThrough(currentRevision);
        if (continueOpId) {
          pendingEditReruns.set(rerunKey, {
            room,
            messageId: i.messageId,
            clientId: i.clientId,
            targetRevision,
            continueOpId,
            phase: 'patching',
            patchInFlight: true,
            inFlightPatch: patchDone,
            expectedText: i.text,
            knownExecutionIds,
            createdAt: Date.now(),
          });
        } else {
          pendingEditReruns.delete(rerunKey);
        }
        const settlePatchFlight = () => {
          const activePatches = inFlightEditPatches.get(room);
          activePatches?.delete(patchDone);
          if (activePatches && activePatches.size === 0) inFlightEditPatches.delete(room);
          const entry = pendingEditReruns.get(rerunKey);
          if (entry && entry.inFlightPatch === patchDone) {
            entry.patchInFlight = false;
            entry.inFlightPatch = undefined;
          }
          releasePatch?.();
          releasePatch = undefined;
        };
        try {
          const patched = z.object({ id, revision: z.number().int().positive() }).parse(
            await api(`/conversations/${room}/messages/${i.messageId}`, 'PATCH', {
              operationId: i.clientId,
              expectedRevision: i.expectedRevision,
              content: built.content,
            }),
          );
          const alreadySuperseded = (latestObservedEditRevisions.get(msgKey) ?? 0) > patched.revision;
          observeEditRevision(room, i.messageId, patched.revision, continueOpId ? rerunKey : '');
          if (i.rerunIfActive === false) markEditRerunHandled(msgKey, patched.revision);
          retirePlanning(room, i.messageId);
          settlePatchFlight();
          if (!alreadySuperseded) {
            await mergeEditCache(source.seq, built.content, patched.revision, false);
          }
          if (!connected || !rooms.has(room)) history()?.invalidate(room);
          invalidateMessage(i.messageId, source.threadRootId, false);
          executionCore.checkRoomLeases(room);
          changed(room);
          if (!continueOpId) return { ok: true, revision: patched.revision };
          if (alreadySuperseded || stoppedSinceCheck()) {
            if (pendingEditReruns.get(rerunKey)?.continueOpId === continueOpId) pendingEditReruns.delete(rerunKey);
            return { ok: true, revision: patched.revision, rerun: 'skipped' };
          }
          while (current() && inFlightManualContinues.get(room)?.size) {
            await Promise.all(Array.from(inFlightManualContinues.get(room)!));
          }
          if ((handledEditRerunRevisions.get(msgKey) ?? 0) >= patched.revision) {
            if (pendingEditReruns.get(rerunKey)?.continueOpId === continueOpId) pendingEditReruns.delete(rerunKey);
            return { ok: true, revision: patched.revision, rerun: 'skipped' };
          }
          const pendingEntry = pendingEditReruns.get(rerunKey);
          if (pendingEntry && pendingEntry.continueOpId === continueOpId) {
            pendingEntry.targetRevision = patched.revision;
            pendingEntry.phase = 'waiting_stop';
          }
          const rerun = await runPendingEditRerun(continueOpId, patched.revision);
          if (pendingEditReruns.get(rerunKey)?.continueOpId === continueOpId) pendingEditReruns.delete(rerunKey);
          return { ok: true, revision: patched.revision, rerun };
        } catch (error) {
          if (error instanceof ChatResponseError && error.message === 'REVISION_CONFLICT') {
            pendingEditReruns.delete(rerunKey);
            settlePatchFlight();
            const fresh = await api<Message>(`/conversations/${room}/messages/${i.messageId}`).catch(() => undefined);
            if (fresh) {
              const freshRevision = typeof fresh.revision === 'number' && Number.isSafeInteger(fresh.revision) && fresh.revision > 0 ? fresh.revision : 1;
              if (fresh.deleted) retirePendingEditReruns(room, i.messageId);
              else observeEditRevision(room, i.messageId, freshRevision, undefined, fresh.content);
              await mergeEditCache(fresh.seq, fresh.content, freshRevision, fresh.deleted);
              invalidateMessage(i.messageId, fresh.threadRootId, fresh.deleted);
              changed(room);
              if (fresh.deleted) return { ok: false, errorCode: 'MESSAGE_DELETED', latestDeleted: true };
              return {
                ok: false,
                errorCode: 'REVISION_CONFLICT',
                latestRevision: freshRevision,
                latestText: displayText(fresh),
              };
            }
            history()?.invalidate(room);
            changed(room);
            return { ok: false, errorCode: 'REVISION_CONFLICT' };
          }
          if (error instanceof ChatResponseError && error.message === 'MESSAGE_DELETED') {
            retirePendingEditReruns(room, i.messageId);
            settlePatchFlight();
            invalidateMessage(i.messageId, source.threadRootId, true);
            history()?.invalidate(room);
            changed(room);
            return { ok: false, errorCode: 'MESSAGE_DELETED', latestDeleted: true };
          }
          if (error instanceof ChatResponseError && !retryableResponse(error)) {
            pendingEditReruns.delete(rerunKey);
          }
          settlePatchFlight();
          throw error;
        }
      } catch (error) {
        return {
          ok: false,
          errorCode: error instanceof z.ZodError
            ? 'INVALID_INPUT'
            : error instanceof Error ? missingGroupCode(error.message) : 'REQUEST_FAILED',
        };
      }
    },
    shareToMain: input => result(async () => {
      const i = z.object({ groupId: id, messageId: id }).strict().parse(input);
      const room = await groupRoom(i.groupId);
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
          mentions: [selfId],
        });
        const generation = history()?.generation(room);
        void readMessage(room, posted.id).then(message => {
          if (message && generation && history()?.generation(room) === generation) return publishMessages(room, [message], [source]);
        }).catch(() => undefined);
        changed(room); return { messageId: posted.id, alreadyShared: false };
      } catch (error) {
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
            commitThreadPost(postedThreads.get(oldest)!);
            postedThreads.delete(oldest);
          }
        }
        posted = await api<{ id: string }>(`/conversations/${i.groupId}/messages`, 'POST', post.body);
      } catch (error) {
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
      const s = await api<Snapshot>(`/conversations/${i.groupId}/snapshot`);
      if (!isGroupRoom(s.room)) throw new Error('NOT_A_GROUP');
      const self = selfId || (await api<{ actor: { id: string } }>('/me')).actor.id;
      const members = await api<Member[]>(`/conversations/${i.groupId}/members`);
      const page = z.array(z.object({ actor_id: id }).passthrough());
      const actorIds = new Set<string>();
      for (let after = ''; ;) {
        const query = new URLSearchParams({ emoji: i.emoji, limit: '100', ...(after ? { after } : {}) });
        const rows = page.parse(await api(`/conversations/${i.groupId}/messages/${i.messageId}/reactions?${query}`));
        const known = actorIds.size;
        for (const row of rows) actorIds.add(row.actor_id);
        if (rows.length < 100) break;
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
      const members = await api<Member[]>(`/conversations/${room}/members`);
      const nameOf = (actorId: string) => { const member = members.find(m => m.id === actorId); return member ? memberName(member, members) : null; };
      const value = projectMessageReaders(reply, members, nameOf);
      if (epoch === messageReadersEpoch) messageReaders.set(key, { at: Date.now(), value });
      while (messageReaders.size > MESSAGE_READERS_CACHE_LIMIT) messageReaders.delete(messageReaders.keys().next().value!);
      return { readers: value };
    }),
    createInvite: input => result(async () => {
      const i = z.object({ groupId: id, clientId: operationId }).parse(input);
      const snapshot = await groupSnapshot(i.groupId);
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
    const previous = summaries.get(room.id)?.value ?? inactiveSummaries.get(room.id);
    const avatarUrl = chatGroupAvatarUrl(room, supportsGroupAvatar);
    if (previous) {
      return {
        ...previous,
        name: room.name,
        avatarUrl,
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
      ...(supportsGroupAvatar ? { supportsGroupAvatar: true } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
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
  async function summary(room: Room & { head?: unknown }, readFailureAcknowledgements: () => Readonly<Record<string, number>>): Promise<BotGroupDetail> {
    if (isInactiveRoom(room)) {
      stopFollowingInactiveRoom(room.id, Boolean(room.dissolved_at));
      return inactiveRoomSummary(room);
    }
    const head = typeof room.head === 'string' && /^\d+$/.test(room.head) ? room.head : null;
    const key = head === null ? null : JSON.stringify([head, room.revision, room.updated_at, room.external === true, room.org_name ?? null, generation(room.id), registryKey]);
    const known = summaries.get(room.id);
    if (key !== null && known?.key === key && Date.now() - known.at < SUMMARY_REUSE_MS
      && !(known.value.metadataRetryAt && Date.now() >= known.value.metadataRetryAt)) return known.value;
    backgroundGate.check();
    const value = await detail(room.id, undefined, true, 0, readFailureAcknowledgements).catch(error => {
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
    async ensureAssistantSessionsReady() {
      if (!selfId) await ensureRegistered();
    },
    assistantSessions: () => executionPorts.assistantSessionStore().read(),
    taskCards: () => executionPorts.taskCardStore().read(),
  });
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
      let acknowledgements: { revision: number; positions: Readonly<Record<string, number>> } | undefined;
      const readFailureAcknowledgements = () => {
        if (acknowledgements?.revision !== failureAcknowledgementRevision) acknowledgements = {
          revision: failureAcknowledgementRevision, positions: deps.readGroupFailureAcknowledgements?.() ?? {},
        };
        return acknowledgements.positions;
      };
      let after: string | undefined;
      do {
        const page = await readChatRooms(backgroundApi, after);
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
        if (active.length) groups.push(...settledValues(await settleBounded(active, SUMMARY_CONCURRENCY, room => summary(room, readFailureAcknowledgements))));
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
          clearRoomFailureSources(id.parse(roomId));
          clearRoomFailureSources(target);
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
      if (i.botIds.some(keptLocal)) throw new Error('TEAMMATE_KEPT_LOCAL');
      const create = groupManagement.prepareCreate(i);
      const room = await create().catch(async error => {
        const deadline = rateLimitDeadline(error, CHAT_SEND_RATE_LIMIT_FALLBACK_MS);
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
      if (project?.kind === 'git' && !supportsGroupProjectGit) throw new Error('REPOSITORY_HOST_UNSUPPORTED');
      await updateSettings(s, project);
      if (projectDir !== undefined) workspaces().save(i.groupId, { ...workspaces().read(i.groupId) ?? { plans: {} }, projectDir });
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
      if (i.autoContinue) autoContinuePlans(i.groupId);
      return { ok: true as const, ...(folderRepository ? { folderRepository } : {}) };
    }),
    stopRound: (roomId, scopeInput) => safe(async () => {
      if (scopeInput !== 'all') {
        const parsed = id.safeParse(roomId);
        if (parsed.success) {
          const resolvedRoom = await groupRoom(parsed.data).catch(() => undefined);
          if (resolvedRoom) {
            const inFlight = editContinuesFor(resolvedRoom);
            cancelRoomPendingEditReruns(resolvedRoom);
            if (inFlight.length > 0) await Promise.all(inFlight);
          }
        }
      }
      return executionCore.stopRound(roomId, scopeInput);
    }),
    settleLaneTurn: terminal => executionCore.settleLaneTurn(terminal, input => local.settleLaneTurn(input)),
    captureTaskReturn: (taskId, openerTaskId, botId) => captureGroupTaskReturn({
      current, selfId: () => selfId, target: executionCore.taskReturnTarget,
      canPostAsBot: (actorId, localId) => {
        const bot = localBot(actorId);
        const actor = actors.find(a => a.id === actorId);
        return bot?.id === localId && bot.status === 'active' && !!actor && claimable(actor);
      },
      members: roomId => api<Member[]>(`/conversations/${roomId}/members`),
    }, taskId, openerTaskId, botId),
    setMembers: input => safe(async () => {
      const parsed = groupMembersInput.parse(input);
      const i = { ...parsed, botIds: parsed.botIds.filter(botId => !keptLocal(botId)) };
      const room = await resolveGroup(i.groupId); await register('foreground'); const s = await groupSnapshot(room);
      await groupManagement.setMembers(room, s, i);
      changed(room); return { ok: true as const };
    }),
    deleteGroup: groupId => safe(async () => {
      const room = await resolveGroup(id.parse(groupId)); const s = await groupSnapshot(room);
      await groupManagement.delete(room, s);
      resolvedGroups.delete(id.parse(groupId));
      clearRoomFailureSources(room); clearRoomFailureSources(id.parse(groupId));
      displayHistory.forget(room); displayHistory.forget(id.parse(groupId)); forgetRoomThreadIndex(room); forgetRoomThreadIndex(id.parse(groupId)); groupSend.forgetRoom(room);
      changed(room); return { ok: true as const };
    }),
    continueRound: groupId => safe(async () => {
      const parsed = id.safeParse(groupId);
      const resolvedRoom = parsed.success ? await groupRoom(parsed.data).catch(() => undefined) : undefined;
      if (!resolvedRoom) return executionCore.continueRound(groupId);
      const stopGenAtStart = roomEditStopGenerations.get(resolvedRoom) ?? 0;
      let manualSource: ManualContinueSource | undefined;
      const done = Promise.withResolvers<ManualContinueSource | undefined>();
      const roomSet = inFlightManualContinues.get(resolvedRoom) ?? new Set<Promise<ManualContinueSource | undefined>>();
      roomSet.add(done.promise);
      inFlightManualContinues.set(resolvedRoom, roomSet);
      try {
        while (current()) {
          const waits = [
            ...Array.from(inFlightEditPatches.get(resolvedRoom)?.keys() ?? []),
            ...editContinuesFor(resolvedRoom),
          ];
          if (waits.length === 0) break;
          await Promise.all(waits);
        }
        if ((roomEditStopGenerations.get(resolvedRoom) ?? 0) !== stopGenAtStart) return { ok: true as const };
        return await executionCore.continueRound(groupId, (messageId, revision) => { manualSource = { messageId, revision }; });
      } finally {
        roomSet.delete(done.promise);
        if (roomSet.size === 0) inFlightManualContinues.delete(resolvedRoom);
        done.resolve(manualSource);
      }
    }),
    startPlan: input => safe(() => actPlan(input, 'start')), dismissPlan: input => safe(() => actPlan(input, 'dismiss')),
    continuePlan: input => safe(() => actPlan(input, 'continue')), retryPlan: input => safe(() => actPlan(input, 'retry')),
    editPlanStep: input => safe(() => actPlan(input, 'reassign')),
    dispose: () => {
      chatNotifications?.dispose();
      for (const post of postedThreads.values()) commitThreadPost(post);
      postedThreads.clear();
      for (const roomId of attentionGroups) clearGroupAttention(roomId);
      unsubscribeReadState?.();
      unsubscribeProfiles();
      unsubscribeProjects();
      disposed = true;
      for (const finish of createWaits) finish();
      incompleteDetails.clear();
      failureSourceCache.clear();
      largeFailureScans.clear();
      inactiveSummaries.clear();
      attentionQueue.clear();
      attentionInFlight.clear();
      pendingChangeAttention.clear();
      autoContinueRooms.clear();
      threads.dispose(); threadIndexCache.dispose(); threadIndexRevisions.clear(); mentionThreadMessages.clear(); backfilledThreadMessages.clear(); threadBackfillState.clear(); pendingEditReruns.clear(); pendingEditStops.clear(); inFlightEditContinues.clear(); inFlightEditPatches.clear(); inFlightManualContinues.clear(); handledEditRerunRevisions.clear(); latestObservedEditRevisions.clear(); roomEditStopGenerations.clear(); messageEditStopGenerations.clear();
      clearInterval(timer); clearInterval(heartbeat); clearTimeout(reconnect); stopConnectivityWatch?.(); socketLiveness?.dispose(); workPolling.dispose(); socket?.close();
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
