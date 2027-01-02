import { AsyncLocalStorage } from 'node:async_hooks';
import { scheduleUnrefDeadline } from '../utils/scheduleDeadline.js';
import { createSingleFlightMap } from './botGroupRemoteResourceCore.js';
import type { RoomAuthority } from './chatRoomOperationsCore.js';
import { createCloudGroupRooms } from './cloudGroupRoomsCore.js';
import { createGroupThreadWrites } from './groupThreadWritesCore.js';
import { createInvitePreview, createMessageReaders, createReactorReads, createThreadFailureCache, createThreadList, inviteFields, inviteResponse, readThreadOutsideHistory, threadInput, threadReadAdvance, validInvite } from './chatServerReadsCore.js';
import { createChatMessageEdits } from './chatMessageEditCore.js';
import { hiddenChatGroupsAction, runHiddenChatGroups } from './hiddenChatGroupsCore.js';
import { assistantKeyRoomId, createGroupAssistantSessionIdsLookup } from './groupAssistantSessionIdsCore.js';
import { importGroupPlans } from './chatGroupImportPlans.js';
import type { BotGroupGetOptions } from '@cindy/maker-shared/botGroupChat';
import {
  applyActorChangedEvent, attachmentPlaceholder, bodyBlocks, bodyText, chatAttachmentName, chatGroupAvatarUrl, chatGroupCapabilities, chatGroupPublicAddress, chatId as id, chatOperationId as operationId, chatMediaNames, createChatGroupProjection, displayText,
  createChatGroupManagement, groupActionInput, hasGroupThreadReplyHydrationHint,
  isGroupRoom, isStandaloneGroupTopicRoot, projectThreadShare, readChatActors, readChatMe, groupAssistantId, createChatIdentityCache,
  readChatMessages, readChatRooms, readChatSnapshot, resolveGroupThreadSummaryLocked, type Actor, type Member, type Message, type Room, type Snapshot,
} from './chatServerGroupCore.js';
import { hostname } from 'node:os';
import { chatWorkBackoffMs, createChatWorkPolling, createWorkRequestGate, WorkRequestDeferred } from './chatWorkPolling.js';
import { BOT_GROUP_JOIN_REQUEST_NOTE_MAX_CHARS, BOT_GROUP_PERSONAL_REPLIES_ENABLED, botGroupStopRunEpoch, botGroupExecutionThreadScope, botGroupThreadMutationSignature, botGroupThreadReadSignature, canStopBotGroupPlan, normalizeBotGroupJoinNote, normalizeBotGroupSlowmodeSeconds, patchBotGroupMessageAttachments, resolveBotGroupMemberInvitePermission, type ChatJoinRequestPage } from '@cindy/maker-shared/botGroupChat';
import { extractPlainText } from './agentHandoff.js';
import { isRelevantBotGroupInteraction, isUnreadGroupMentionForSelf, teammateChatActivity } from '@cindy/maker-shared/teammate-status';
import type { ChatUploadAttachment } from './chatServerMedia.js';
import { createConversationListState } from '@cindy/maker-shared/chatConversationList';
import { createChatOptimisticReadStore, type ChatOptimisticReadSendResult } from '@cindy/maker-shared/optimistic-read-state';
import { app, net, nativeImage } from 'electron';
import { validateAvatarUpload } from '../profileEdit.js';
import { uploadPublicAsset } from '../ossPublicUpload.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { onQuit } from '../lifecycle.js';
import { signalBotProfilesChanged, subscribeBotProfilesChanged } from './botProfilesChangedSignal.js';
import { t } from '../i18n.desktop.js';
import { parseBlobUrl, readFile as readMedia, resolveSafe as resolveMediaSafe } from '../cindy-media/blobStore.desktop.js';
import { prepareChatReplyFiles } from './chatServerReplyFiles.js';
import { prepareChatReplyImages } from './chatServerReplyImages.js';
import { getAccessToken, refresh } from '../authManager.js';
import { retryAfterDeadline } from '@cindy/auth-client';
import { createGroupListReads } from './chatGroupListReads.js';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { parseChatInvitationShareId, parseGroupPublicAddress } from '@cindy/device-link';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { promises as fsp } from 'node:fs';
import { MIRROR_ATTACHMENT_MAX_BYTES } from '../companion-cloud/mirror.js';
import { currentCompanionRequestGuard, withoutCompanionRequestGuard, type CompanionApi } from '../companion-cloud/types.js';
import { isTransientGetTransportReset, performChatHttpRequest } from './chatServerTransport.js';
import { ChatOfflineError, isRetryableProbeTransportError } from './chatTransportRecovery.js';
import { migrateLocalGroups, type ChatContentBlock } from './chatServerMigration.js';
import { CHAT_AUTH_RETRY_MS, CHAT_REFRESHABLE_ERROR_CODES, ChatResponseError, LOCAL_FILE_REFUSALS, chatErrorDiagnostic, chatGroupFailure, chatRequestCaller, chatRetryDeadline, chatRouteNonIds, detailsDiagnostic, isSlowmodeLimitedError, missingGroupCode, rateLimitDeadline, retryableResponse } from './chatServerErrors.js';
import { chatInviteShareBase, createChatInviteShare, notifyChatInviteRevoked, resolveChatInviteShare } from './chatInviteShares.js';
import { createChatMedia } from './chatServerMedia.js';
import { chatServerAutoContinueRooms, chatServerWorkspaces } from './chatServerWorkspaces.js';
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
import { createChatGroupSend } from './chatGroupSend.js';
import { getDesktopChatServerEndpoint } from './chatServerEndpoint.desktop.js';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { notificationPreview } from '../notificationPreview.js';
import { createChatMessageNotifications, selectChatAttentionMessage } from './chatMessageNotifications.js';
import WebSocket from 'ws';
import { createChatReconnectBackoff } from '@cindy/maker-shared/chat-reconnect';
import { CHAT_SOCKET_HANDSHAKE_TIMEOUT_MS, watchChatSocketLiveness, type ChatSocketLiveness } from './chatSocketLiveness.js';
import { createChatRoomSubscriptions, NON_LIVE_ROOM_POLL_MS } from './chatRoomSubscriptionsCore.js';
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
  type BotGroupDetail, type BotGroupSpeaker, type BotGroupPlanView, type BotGroupFailure, type BotGroupMessageView, type BotGroupAttachment, type ChatServerApi,
  isBotGroupPluginCard, readBotGroupQuote,
  botGroupMessageSummaryText, botGroupOwnWords, readBotGroupCapabilityNotice, readBotGroupAssistantNotice,
  isBotGroupAssistantWaitPrivate, isBotGroupAssistantDeviceWait, type BotGroupAssistantDeviceWait,
} from '../../shared/botGroupChat.js';
import type { BotGroupChatService, BotGroupChatServiceDeps, BotGroupStepSettledEvent } from './botGroupChatService.js';
import { chatGroupManagementActor, chatGroupInvitationActor, botGroupListMessage, readBotGroupListMessagePage, extractBotGroupThreadCodeRefsFromMessages, describeBotGroupThreadRootFallback } from '@cindy/maker-shared/botGroupPresentation';
import { createThreadProjection, isShareableThreadReply, threadPreviewAttachments, threadPreviewText } from './chatServerThreads.js';
import { companionSnapshot, registerCompanionHomes } from '../companion-cloud/homes.js';
import { publishCompanionActorProfile, readCompanionActorProfile } from '../companion-cloud/actorProfile.js';
import { readCompanionDeletionMarker, startCompanionCloud, type CompanionCloudRuntime, type CompanionRuntimeActor } from '../companion-cloud/runtime.js';
import type { CompanionCloudSyncSetting } from '../../shared/companionCloudSync.js';
import { settleBounded, settledValues } from './chatTaskAttachments.js';
import { createChatHistory, type ChatHistory } from '@cindy/maker-shared/chat-history';
import { createOthersReadOverlay, isReadByOthers, parseReadReceiptFrame } from '@cindy/maker-shared/chat-read-receipts';
import { readTranscriptPage } from '../companion-cloud/room.js';
import type { ChatMaskState, ChatMaskSettings, ChatMaskMention } from '../../shared/botGroupChat.js';
import { readGroupRepository } from '../../shared/botGroupChat.js';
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
const CHAT_ROUTE_WORDS = ['conversations','media','complete','messages','plans','members','snapshot','import','actors','me','executions','conversation-list-state','preferences','changes','mentions','read','dissolve','list-state','availability','claim','join-requests','decide','mine','invite-links','public-addresses','preview','accept','join','request','revoke'];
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
const ATTACHMENT_REFRESH_COALESCE_MS = 200;
const THREAD_LIST_LIMIT = 100;
const THREAD_RELEVANT_LIMIT = 200;
const THREAD_BACKFILL_PAGE_SIZE = 100;
const THREAD_BACKFILL_MAX_PAGES = 10;
const THREAD_HYDRATE_MAX_THREADS = 40;
const THREAD_BACKFILL_MAX_ROOMS = 6;
const THREAD_BACKFILL_MAX_MESSAGES_PER_ROOM = 400;
const THREAD_BACKFILL_RETRY_COOLDOWN_MS = 60_000;
const THREAD_OPEN_QUEUE_WAIT_MS = 500;
const CHANGE_COALESCE_MS = 150;
const PROFILE_REFRESH_MS = 300_000;
const SNAPSHOT_REUSE_MS = 30_000;
const SUMMARY_REUSE_MS = 60_000;
const GROUP_LIST_CACHE_TTL_MS = 15_000;
const GROUP_LIST_CACHE_SWR_MS = 60_000;
const SUMMARY_CONCURRENCY = 8;
const DETACHED_ROOM_WRITE_CONCURRENCY = 4;
const LIST_CLEANUP_WARN_INTERVAL_MS = 60_000;
function listedCleanupErrorCode(error: unknown): string | undefined {
  if (error instanceof SyntaxError) return 'INVALID_JSON';
  const { code } = chatErrorDiagnostic(error);
  if ((error as { name?: unknown } | null)?.name === 'AbortError'
    || ['ABORT_ERR', 'OWNER_CHANGED', 'ROOM_ACCESS_REVOKED', 'ENOENT'].includes(code)) return;
  return ['EACCES', 'EPERM', 'EIO', 'EROFS', 'ENOSPC', 'EMFILE', 'ENFILE'].includes(code) ? code : 'UNKNOWN';
}
const isListTransportFailure = (error: unknown) => error instanceof ChatOfflineError || isRetryableProbeTransportError(error);
export const REACTION_REVISION_MESSAGE_LIMIT = 500;
let reactionRevisionSequence = 0;
export function isRetiredGroupWelcomeInput(item: { clientId: string; retrySourceClientId?: string; persistedContent: string }): boolean {
  const groupInput = item.clientId.startsWith('bot-group:') || item.retrySourceClientId?.startsWith('bot-group:');
  return Boolean(groupInput) && extractPlainText(item.persistedContent).startsWith(
    `${UI_ACTION_TRIGGER_PREFIX}You are participating as yourself in a Cindy group chat. The host has validated a server-issued event confirming that a real human joined this group.`);
}
const CHATTER_CHANGES = new Set(['message.created', 'message.system.created', 'message.updated', 'reaction.changed', 'pin.changed', 'read.changed']);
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
type ChatRequestAuthority = Pick<RoomAuthority, 'assertReadable' | 'assertWritable'>;
type RoomOperation = {
  authority: ChatRequestAuthority;
  room?: string;
  revision: number;
  checkMembership?: () => void;
  pendingSelfLeaveRoom?: string;
  selfLeaveRoom?: string;
};
let membershipRevision = 0;
const roomOperation = new AsyncLocalStorage<RoomOperation | undefined>();

export async function withChatRoomAuthority<T>(authority: ChatRequestAuthority, room: string | undefined, execute: () => Promise<T>): Promise<T> {
  authority.assertReadable(room);
  const operation: RoomOperation = { authority, room, revision: membershipRevision };
  return roomOperation.run(operation, async () => {
    try { return await execute(); } finally { authority.assertReadable(room); operation.checkMembership?.(); }
  });
}

const chatServerShutdowns = new Set<() => void>();
onQuit('chat-display-history', () => {
  for (const shutdown of chatServerShutdowns) shutdown();
});

export function withChatServer(local: BotGroupChatService, deps: BotGroupChatServiceDeps): BotGroupChatService {
  const create = (url: string) => roomOperation.exit(() => createChatServer(local, deps, {
    baseUrl: url, isEndpointCurrent: () => getDesktopChatServerEndpoint() === url,
  }));
  let baseUrl = getDesktopChatServerEndpoint();
  let activeScope = deps.captureOwnerScope?.();
  let active = create(baseUrl);
  let disposed = false;
  const service = () => {
    if (disposed) return active;
    const nextUrl = getDesktopChatServerEndpoint();
    if (baseUrl !== nextUrl || (activeScope && deps.isOwnerScopeCurrent && !deps.isOwnerScopeCurrent(activeScope))) {
      active.dispose();
      baseUrl = nextUrl;
      activeScope = deps.captureOwnerScope?.();
      active = create(baseUrl);
    }
    return active;
  };
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    chatServerShutdowns.delete(shutdown);
    active.dispose();
    local.dispose();
  }
  function shutdown(): void {
    try { active.flushDisplayHistory(); } finally { dispose(); }
  }
  chatServerShutdowns.add(shutdown);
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
    hasTaskReturnAuthorization: taskId => service().hasTaskReturnAuthorization?.(taskId) ?? false,
    taskReturnTarget: (taskId, openerTaskId) => service().taskReturnTarget?.(taskId, openerTaskId) ?? null,
    refreshPendingInteraction: local.refreshPendingInteraction,
    dispose,
  };
}

function createChatServer(
  local: BotGroupChatService,
  deps: BotGroupChatServiceDeps,
  config: { baseUrl: string; isEndpointCurrent: () => boolean },
): BotGroupChatService & { flushDisplayHistory(): void } {
  const scope = deps.captureOwnerScope?.();
  let disposed = false;
  if (deps.companionCloud?.shadows) deps.companionCloud.homes.setPersistedShadows(deps.companionCloud.shadows.read());
  let savedShadows = JSON.stringify(deps.companionCloud?.homes.persistedShadows() ?? []);
  let connected = false;
  const revokedAt = new Map<string, number>();
  const kickedAt = new Map<string, number>();
  function checkRoomAccess(write: boolean, room?: string) {
    const operation = roomOperation.getStore();
    if (!operation) return;
    const isRevoked = (target?: string) => Boolean(
      target
      && (revokedAt.get(target) ?? 0) > operation.revision
      && !(operation.selfLeaveRoom === target && (kickedAt.get(target) ?? 0) <= operation.revision),
    );
    operation.checkMembership ??= () => {
      if (isRevoked(operation.room) || isRevoked(operation.selfLeaveRoom)) throw new Error('ROOM_ACCESS_REVOKED');
    };
    operation.checkMembership();
    if (isRevoked(room)) throw new Error('ROOM_ACCESS_REVOKED');
    operation.authority.assertReadable(operation.room);
    if (room && room !== operation.room) operation.authority.assertReadable(room);
    if (write) operation.authority.assertWritable(room ?? operation.room);
  }

  function canWriteRoom(room?: string): boolean {
    try { checkRoomAccess(true, room); return true; } catch { return false; }
  }

  const ownerCurrent = () => !disposed && (!scope || !deps.isOwnerScopeCurrent || deps.isOwnerScopeCurrent(scope));
  const current = () => {
    if (!ownerCurrent()) return false;
    try { checkRoomAccess(false); return true; } catch { return false; }
  };
  const cacheCurrent = () => {
    if (!current()) return false;
    return canWriteRoom();
  };
  const displayHistory = chatLocalHistory(config.baseUrl, cacheCurrent, groupId => deps.onChanged?.({ groupId, change: 'messages' }, scope));
  function saveDisplayHistory(roomId: string, group: BotGroupDetail): void {
    const operation = roomOperation.getStore();
    const revokedRevision = revokedAt.get(roomId);
    displayHistory.save(roomId, group, () => ownerCurrent() && config.isEndpointCurrent()
      && revokedAt.get(roomId) === revokedRevision
      && (!operation || roomOperation.run(operation, () => canWriteRoom(roomId))));
  }
  const threadIndexCache = createChatThreadIndexCache(config.baseUrl, () => selfId, cacheCurrent);
  const executorId = `desktop:${randomUUID()}`;
  const workError = (error: unknown) => error instanceof ChatResponseError ? { status: error.status, retryAt: error.retryAt } : {};
  const workGate = createWorkRequestGate(workError);
  const backgroundGate = createWorkRequestGate(workError);
  const pendingSnapshots = new Map<string, Promise<unknown>>();
  let snapshotRetryAt = 0;
  const incompleteDetails = new Map<string, DetailMetadata>();
  const summaryMetadataCache = new Map<string, { revision: string; executions: RoomExecution[]; plans: ServerPlan[] }>();
  const rowMainChat = new Map<string, { historyGeneration?: string; page: Promise<Message[]> }>();
  const mainChatForRow = (roomId: string, s: Snapshot, historyGeneration: string | undefined, read: () => Promise<Message[]>): Promise<Message[]> => {
    const writable = canWriteRoom(roomId);
    if (!s.messages.length || botGroupListMessage(s.messages)) {
      if (writable) rowMainChat.delete(roomId);
      return Promise.resolve([]);
    }
    if (!writable) return read().catch(() => [] as Message[]);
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
  let actors: Actor[] = [];
  let selfId = '';
  const DESKTOP_IDLE_ROOM_MESSAGES = 4_000;
  const DESKTOP_CHAT_HISTORY_MAX_PAGES = 20;
  const CHAT_CACHE_PRUNE_INITIAL_DELAY_MS = 60_000;
  const CHAT_CACHE_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
  const CHAT_CACHE_PRUNE_RETRY_BACKOFF_MS = 5 * 60 * 1000;
  const histories = new Map<string, ChatHistory>();
  let chatCachePruneTimer: ReturnType<typeof setTimeout> | undefined;
  let chatCachePruneInFlight = false;
  let lastChatCachePruneAt = 0;
  let chatCachePruneRetryAfter = 0;
  function observeCaughtUpRoomChanges(route: string, batch: unknown): void {
    if (!current()) return;
    const url = new URL(route, 'http://local');
    const scopeParam = url.searchParams.get('scope');
    if (!scopeParam?.startsWith('conversation:')) return;
    const roomId = scopeParam.slice(13);
    if (!canWriteRoom(roomId)) return;
    const afterParam = url.searchParams.get('after');
    const record = batch as { cursor?: unknown; changes?: unknown } | null;
    if (afterParam && /^\d+$/.test(afterParam) && typeof record?.cursor === 'string' && /^\d+$/.test(record.cursor)
      && BigInt(record.cursor) <= BigInt(afterParam)) {
      return;
    }
    if (!Array.isArray(record?.changes) || !record.changes.length) return;
    const hiddenRoom = personalList.hidden(roomId);
    for (const raw of record.changes) {
      const change = raw as {
        type?: unknown;
        entityId?: unknown;
        data?: {
          threadRootId?: string | null;
          revision?: unknown;
          message?: { threadRootId?: string | null; revision?: unknown; content?: Message['content'] };
        };
      } | null;
      if (!change || typeof change.type !== 'string') continue;
      if (change.type === 'execution.changed' || change.type === 'plan.changed') threadFailures.forget(roomId);
      if (hiddenRoom) continue;
      if (change.type === 'reaction.changed' && typeof change.entityId === 'string') bumpMessageReactions(roomId, change.entityId);
      if ((change.type === 'message.updated' || change.type === 'message.deleted') && typeof change.entityId === 'string') {
        const entityId = change.entityId;
        edits.observeMessageChange(roomId, entityId, change.type === 'message.deleted', change.data);
        const targetRootId = (typeof change.data?.threadRootId === 'string' && change.data.threadRootId)
          || (typeof change.data?.message?.threadRootId === 'string' && change.data.message.threadRootId)
          || (backfilledThreadMessages.get(roomId)?.get(entityId) ?? mentionThreadMessages.get(roomId)?.get(entityId)
            ?? history()?.cachedMessages<Message>(roomId).find(m => m.id === entityId))?.threadRootId
          || null;
        invalidateMessageCache(roomId, entityId, targetRootId, change.type === 'message.deleted');
      }
    }
  }
  function history(reader = selfId): ChatHistory | undefined {
    if (!selfId || !deps.chatHistoryStore) return undefined;
    let value = histories.get(reader);
    if (!value) {
      value = createChatHistory({
        api: async <T>(route: string): Promise<T> => {
          const result = await api<T>(route, 'GET', undefined, reader === selfId ? undefined : reader);
          if (reader === selfId && route.startsWith('/changes?scope=conversation:')) {
            observeCaughtUpRoomChanges(route, result);
          }
          return result;
        },
        store: deps.chatHistoryStore(config.baseUrl, selfId, reader, cacheCurrent),
        current,
        newGeneration: randomUUID,
        readerId: reader,
        coalesceWrites: true,
        maxIdleMessages: DESKTOP_IDLE_ROOM_MESSAGES,
        maxPages: DESKTOP_CHAT_HISTORY_MAX_PAGES,
      });
      if (connected) value.reconnect();
      histories.set(reader, value);
    }
    return value;
  }
  function scheduleChatCachePrune(): void {
    if (!deps.pruneChatHistoryCache || !selfId || !cacheCurrent() || chatCachePruneTimer || chatCachePruneInFlight) return;
    const now = Date.now();
    if (now < chatCachePruneRetryAfter) return;
    if (lastChatCachePruneAt > 0 && now - lastChatCachePruneAt < CHAT_CACHE_PRUNE_INTERVAL_MS) return;
    chatCachePruneTimer = setTimeout(() => roomOperation.exit(() => {
      chatCachePruneTimer = undefined;
      if (!deps.pruneChatHistoryCache || !selfId || !cacheCurrent() || chatCachePruneInFlight) return;
      chatCachePruneInFlight = true;
      const activeReaderIds = [
        selfId,
        ...(assistantActorId ? [assistantActorId] : []),
        ...actors.filter(a => a.kind === 'bot' && !a.disabled).map(a => a.id),
        ...histories.keys(),
      ];
      const protectedRooms: Array<{ readerActorId: string; roomId: string }> = [];
      for (const [reader, cached] of histories) {
        for (const roomId of cached.cachedRooms()) {
          protectedRooms.push({ readerActorId: reader, roomId });
        }
      }
      for (const roomId of rooms.keys()) {
        protectedRooms.push({ readerActorId: selfId, roomId });
      }
      void deps.pruneChatHistoryCache({
        endpoint: config.baseUrl,
        humanActorId: selfId,
        activeReaderIds,
        protectedRooms,
        current: cacheCurrent,
      }).then(
        outcome => {
          if (outcome.completed && current()) lastChatCachePruneAt = Date.now();
        },
        error => {
          chatCachePruneRetryAfter = Date.now() + CHAT_CACHE_PRUNE_RETRY_BACKOFF_MS;
          deps.log?.warn('Chat cache prune postponed', chatErrorDiagnostic(error));
        },
      ).finally(() => {
        chatCachePruneInFlight = false;
      });
    }), CHAT_CACHE_PRUNE_INITIAL_DELAY_MS);
    chatCachePruneTimer.unref?.();
  }
  function writableHistory(roomId: string, reader = selfId): ChatHistory | undefined {
    return canWriteRoom(roomId) ? history(reader) : undefined;
  }
  let supportsDissolve = false;
  let supportsOwnerTransferLeave = false;
  let supportsDissolveHide = false;
  let supportsMessageReaders = false;
  let supportsExecutor = false;
  let supportsListRemoval = false;
  const othersRead = createOthersReadOverlay();
  const optimisticReads = createChatOptimisticReadStore({
    current: () => scope,
    isCurrent: owner => owner === scope && ownerCurrent(),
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
  const readAuthorities = new Map<string, { operation: RoomOperation; room: string; thread: string | null; seq: string }>();
  function flushOptimisticReads(roomId?: string): Promise<void> {
    if (!current()) return Promise.resolve();
    const droppedRooms = new Set<string>();
    return optimisticReads.flush(item => {
      const key = JSON.stringify([item.roomId, item.threadRootId]);
      const entry = readAuthorities.get(key);
      return roomOperation.run(entry?.operation, async (): Promise<ChatOptimisticReadSendResult> => {
        try { checkRoomAccess(true, item.roomId); } catch { droppedRooms.add(item.roomId); return { status: 'drop' }; }
        return send(item);
      }).then(result => {
        if (result.status !== 'retry' && readAuthorities.get(key) === entry) readAuthorities.delete(key);
        return result;
      });
    }, { roomId }).finally(() => {
      if (!ownerCurrent() || droppedRooms.size === 0) return;
      roomOperation.run(undefined, () => {
        for (const droppedRoomId of droppedRooms) {
          const cached = cachedRoomSnapshot(droppedRoomId);
          if (cached) publishGroupAttention(cached);
          changed(droppedRoomId, true);
        }
      });
    });

    async function send(item: Parameters<Parameters<typeof optimisticReads.flush>[0]>[0]): Promise<ChatOptimisticReadSendResult> {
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
        checkRoomAccess(true, item.roomId);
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
        const decision = canWriteRoom(item.roomId) ? classifyOptimisticReadError(item.roomId, error) : { status: 'drop' as const };
        if (decision.status === 'drop') droppedRooms.add(item.roomId);
        return decision;
      }
    }
  }
  const messageReaders = createMessageReaders({
    supported: () => supportsMessageReaders, room: groupId => resolveGroup(groupId), refresh: room => recentSnapshot(room, true),
    api: route => api(route), memberName: (member, members) => memberName(member, members),
    checkAccess: room => checkRoomAccess(false, room), canCache: room => canWriteRoom(room),
  });
  const forgetMessageReaders = (roomId: string) => messageReaders.forget(roomId);
  const threadFailures = createThreadFailureCache();
  const threadRevocations = new Map<string, { clearing?: Promise<void> }>();
  let nextThreadQueueLogAt = 0;
  let supportsMemberAvatar = false;
  let supportsGroupAvatar = false;
  let boundAssistantDevice = false;
  let supportsNotificationSettings = false;
  let supportsMentionAudiences = false;
  let supportsMemberMentionAll = false;
  let supportsMemberInvites = false;
  let supportsBotReplyInThread = false;
  let supportsTopicMode = false;
  let supportsMessageDelete = false;
  let supportsSlowmode = false;
  let supportsTopicLock = false;
  let supportsTopicRename = false;
  let supportsJoinControl = false;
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
      roomSubscriptions.reconcile();
      return;
    }
    autoContinueRooms.delete(roomId);
    if (personalList.hidden(roomId)) unsubscribeRoom(roomId);
    else roomSubscriptions.reconcile();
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
      const workspace = workspaces().read(roomId, { repair: canWriteRoom(roomId) });
      return workspace?.autoContinue === true && (workspace.startedHere?.length ?? 0) > 0;
    } catch {
      return false;
    }
  }
  const syncPersonalList = async (force = false, request = api) => {
    if (supportsListRemoval) await (force ? personalList.sync(request) : personalList.ensureSynced(request));
  };
  personalList.subscribe(row => {
    if (!current() || !canWriteRoom(row.conversationId)) return;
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
      summaryMetadataCache.delete(row.conversationId);
      rowMainChat.delete(row.conversationId);
      displayHistory.forget(row.conversationId);
      forgetRoomThreadIndex(row.conversationId);
      groupSend.forgetRoom(row.conversationId);
      clearGroupAttention(row.conversationId);
    }
    assistantOwnershipRevision++;
    deps.onChanged?.({ groupId: row.conversationId, change: 'list', listState: row }, scope);
    for (const [source, target] of upgradedGroups) if (target === row.conversationId)
      deps.onChanged?.({ groupId: source, change: 'list', listState: row }, scope);
  });
  let selfDeviceId: string | null = null;
  let companionHome = false;
  let companionStore = false;
  let companionDeleteDisposition = false;
  let supportsLiveBlackCat = false;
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
    supportsMessageDelete: () => supportsMessageDelete,
    supportsTopicLock: () => supportsTopicLock,
    supportsTopicRename: () => supportsTopicRename,
    roomChatMode: roomId => (history()?.committedSnapshot<Snapshot>(roomId) ?? snapshots.get(roomId)?.value)?.room.chat_mode,
    botId: actor => localBot(actor)?.id,
    localBot, actorHome: actor => actors.find(candidate => candidate.id === actor)?.homeDeviceId,
    attachmentName,
    attachment: (room, mediaId, name) => ensureAttachmentDownload(room, mediaId, name),
  });
  const { isAssistant, isCompanion, memberName, publicMemberName, shownMessages, shownSnapshot, messageView, messageViews } = groupProjection;
  const activeOwnerMembers = (room: Room, members: Member[]) => room.assistant === false ? members.filter(m => !isAssistant(m)) : members;
  const groupCapabilities = () => ({
    supportsListRemoval, supportsDissolve, supportsOwnerTransferLeave, supportsDissolveHide,
    supportsMemberAvatar, supportsGroupAvatar, supportsMessageReaders, supportsNotificationSettings,
    supportsMemberInvites, supportsMemberMentionAll, supportsMentionAudiences, independentReplies, supportsPersonalMentionHistory,
    groupAssistant: assistantActorId !== null, supportsPublicAddress, supportsGroupThreadIndex,
    supportsBotReplyInThread, supportsTopicMode, supportsMessageDelete, supportsSlowmode, supportsTopicLock, supportsTopicRename, supportsJoinControl,
  });
  const projectFolders = createGroupProjectFolders({
    chosen: roomId => {
      const settings = workspaces().read(roomId, { repair: canWriteRoom(roomId) });
      const dir = settings?.projectDir;
      return dir && dir !== settings.fallbackDir && !deps.isLegacyGroupFolder?.(roomId, dir) ? dir : null;
    },
    get executorProject() { return deps.executorProject; },
    get findRegistered() { return deps.findProjectDirsForRepo; },
    get findRegisteredMany() { return deps.findProjectDirsForRepos; },
    get validate() { return deps.validateProjectDir; },
  });
  const unsubscribeProjects = onProjectCatalogChanged(projectFolders.invalidate);
  let profileFailures = new Map<string, unknown>();
  let profileRefreshedAt = 0;
  const rooms = new Map<string, string>();
  let isRoomRunningTask = (roomId: string) => autoContinueRooms.has(roomId);
  let lastNonLivePollAt = 0;
  let nonLivePollInFlight = false;
  const canPollRoom = (roomId: string) => rooms.has(roomId) && (!personalList.hidden(roomId) || needsHiddenAutoContinue(roomId));
  const roomSubscriptions = createChatRoomSubscriptions({
    isCurrent: current,
    isSocketOpen: () => connected && socket?.readyState === WebSocket.OPEN,
    sendFrame: frame => {
      if (connected && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
    },
    allRooms: () => rooms,
    isHidden: roomId => personalList.hidden(roomId) && !needsHiddenAutoContinue(roomId),
    isRunning: roomId => isRoomRunningTask(roomId),
    onRoomDemoted: roomId => {
      snapshots.delete(roomId);
      history()?.invalidate(roomId);
    },
    logWarn: (message, details) => deps.log?.warn(message, details),
  });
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
    roomSubscriptions.forgetRoom(roomId);
    return wasFollowed;
  }
  const pendingRoomLists = new Map<number, Set<string>>();
  let cleanupRevision = 0;
  const detachedCleanups = new Map<string, { actor: string; reason: 'left' | 'dissolved'; revision: number }>();
  const nextListedCleanupWarning = new Map<string, number>();
  const cleanupWrites = Array.from({ length: DETACHED_ROOM_WRITE_CONCURRENCY }, () => Promise.resolve());
  function runCleanupWrite(valid: () => boolean, write: () => Promise<void> | undefined): Promise<void> {
    const previous = cleanupWrites.shift()!;
    const done = previous.then(() => valid() ? write() : undefined).catch(() => undefined);
    cleanupWrites.push(done);
    return done;
  }
  async function cleanupDetachedRoom(
    roomId: string,
    reason: 'left' | 'dissolved',
    { listed = false, revision = ++cleanupRevision }: { listed?: boolean; revision?: number } = {},
  ) {
    if (!current() || !id.safeParse(roomId).success || !canWriteRoom(roomId)) return;
    const existing = detachedCleanups.get(roomId);
    if (existing?.actor === selfId && existing.revision > revision) return;
    invalidateOlderRoomLists(roomId, revision);
    if (listed && existing?.actor === selfId && existing.reason === reason) {
      existing.revision = revision;
      return;
    }
    const ticket = { actor: selfId, reason, revision };
    detachedCleanups.set(roomId, ticket);
    const currentCleanup = () => detachedCleanups.get(roomId) === ticket;
    const canCleanup = () => currentCleanup() && current() && canWriteRoom(roomId) && selfId === ticket.actor && !rooms.has(roomId);
    try {
      stopFollowingInactiveRoom(roomId, true);
      await clearDetachedRoom(roomId, reason, canCleanup);
    } catch (error) {
      if (!listed) throw error;
      if (!currentCleanup() || !current() || selfId !== ticket.actor || !canWriteRoom(roomId)) return;
      const code = listedCleanupErrorCode(error);
      const now = Date.now();
      if (!code || now < (nextListedCleanupWarning.get(code) ?? 0)) return;
      nextListedCleanupWarning.set(code, now + LIST_CLEANUP_WARN_INTERVAL_MS);
      deps.log?.warn('Chat group cleanup failed', { phase: 'list', code });
    } finally {
      if (currentCleanup()) detachedCleanups.delete(roomId);
    }
  }
  let reconcileInFlight: Promise<void> | null = null;
  function invalidateOlderRoomLists(roomId: string, revision: number) {
    for (const [listRevision, touched] of pendingRoomLists) {
      if (listRevision < revision) touched.add(roomId);
    }
  }
  function noteRoomTouched(roomId: string, revision = ++cleanupRevision) {
    if (!current() || !canWriteRoom(roomId)) return;
    const ticket = detachedCleanups.get(roomId);
    if (ticket && ticket.revision < revision) detachedCleanups.delete(roomId);
    invalidateOlderRoomLists(roomId, revision);
  }
  function stopFollowingInactiveRoom(roomId: string, dissolved = false) {
    checkRoomAccess(false, roomId);
    if (!canWriteRoom(roomId)) return;
    const existing = summaries.get(roomId)?.value;
    if (existing) rememberInactiveSummary(roomId, existing);
    autoContinueRooms.delete(roomId);
    const wasFollowed = unsubscribeRoom(roomId);
    clearGroupAttention(roomId);
    if (dissolved) retirePlanning(roomId);
    if (wasFollowed) history()?.invalidate(roomId, true);
  }
  async function clearDetachedRoom(roomId: string, reason: 'left' | 'dissolved', canCleanup: () => boolean) {
    if (!canCleanup()) return;
    if (reason === 'left') inactiveSummaries.delete(roomId);
    invalidate(roomId);
    incompleteDetails.delete(roomId);
    othersRead.forget(roomId);
    forgetMessageReaders(roomId);
    threadFailures.forget(roomId);
    optimisticReads.forgetRoom(roomId);
    clearRoomAttachmentTimers(roomId);
    forgetRoomThreadIndex(roomId);
    groupSend.forgetRoom(roomId);
    displayHistory.forget(roomId);
    for (const [sourceId, targetId] of resolvedGroups) {
      if (sourceId === roomId || targetId === roomId) resolvedGroups.delete(sourceId);
    }
    await executionCore.abortRoomRuns(roomId).catch(() => undefined);
    if (!canCleanup()) return;
    await runCleanupWrite(canCleanup, () => history()?.clear(roomId, canCleanup));
    if (!canCleanup()) return;
    if (selfId) {
      try { workspaces().remove?.(roomId); } catch {}
      try {
        const autoRooms = chatServerAutoContinueRooms(config.baseUrl, selfId, current);
        const stored = autoRooms.read({ repair: canWriteRoom(roomId) });
        const kept = stored.filter(candidate => candidate !== roomId);
        if (kept.length !== stored.length) autoRooms.save(kept);
      } catch {}
      try {
        const assistantSessions = executionPorts.assistantSessionStore().remove?.(roomId) ?? [];
        if (assistantSessions.length) await deps.closeLanes?.(assistantSessions).catch(() => undefined);
      } catch {}
      if (!canCleanup()) return;
      try { executionPorts.taskCardStore().removeRoom?.(roomId); } catch {}
    }
    if (canCleanup()) await runCleanupWrite(canCleanup, () => deps.archiveGroupLanes?.(roomId, canCleanup));
  }
  async function collectLocalCloudRoomIds(): Promise<Set<string>> {
    const candidates = new Set<string>();
    const add = (roomId: string) => { if (id.safeParse(roomId).success) candidates.add(roomId); };
    for (const roomId of rooms.keys()) add(roomId);
    for (const roomId of executionCore.activeRooms()) add(roomId);
    for (const roomId of attentionGroups) add(roomId);
    for (const roomId of autoContinueRooms) add(roomId);
    for (const roomId of displayHistory.listRooms?.() ?? []) add(roomId);
    if (selfId && current()) {
      try { for (const roomId of workspaces().listRooms?.() ?? []) add(roomId); } catch {}
      try { for (const key of Object.keys(executionPorts.assistantSessionStore().read())) add(assistantKeyRoomId(key)); } catch {}
    }
    for (const roomId of await deps.listActiveCloudGroupLaneRoomIds?.().catch(() => []) ?? []) add(roomId);
    return candidates;
  }
  async function withRoomListCandidates<T>(
    read: (candidates: Set<string>, untouched: (roomId: string) => boolean, joined: (roomId: string) => void, revision: number) => Promise<T>,
  ): Promise<T> {
    const touched = new Set<string>();
    const revision = ++cleanupRevision;
    const actor = selfId;
    const joined = (roomId: string) => {
      if (selfId === actor) noteRoomTouched(roomId, revision);
    };
    pendingRoomLists.set(revision, touched);
    try {
      return await read(await collectLocalCloudRoomIds(), roomId => selfId === actor && !touched.has(roomId), joined, revision);
    } finally {
      pendingRoomLists.delete(revision);
    }
  }
  function reconcileRoomsOnSync(requestFn: typeof api = backgroundApi): Promise<void> {
    if (reconcileInFlight || !current() || !selfId) return reconcileInFlight ?? Promise.resolve();
    reconcileInFlight = withRoomListCandidates(async (candidates, untouched, noteJoined, revision) => {
      if (!candidates.size || !current()) return;
      const activeJoined = new Set<string>();
      const dissolvedRooms = new Set<string>();
      const includeHidden = supportsListRemoval;
      const cursors = new Set<string>();
      let after: string | undefined;
      do {
        const page = await readChatRooms(requestFn, after, includeHidden);
        if (!current()) return;
        const next = page.length === 100 ? page.at(-1)?.id : undefined;
        if (next) {
          if (cursors.has(next)) return;
          cursors.add(next);
        }
        for (const room of page) {
          if (room.dissolved_at) {
            dissolvedRooms.add(room.id);
          } else if (room.state === 'joined') {
            activeJoined.add(room.id);
            noteJoined(room.id);
          }
        }
        after = next;
      } while (after);
      if (!current()) return;
      const toCleanup: Array<{ roomId: string; reason: 'left' | 'dissolved' }> = [];
      for (const roomId of candidates) {
        if (!untouched(roomId) || activeJoined.has(roomId)) continue;
        if (dissolvedRooms.has(roomId)) {
          toCleanup.push({ roomId, reason: 'dissolved' });
        } else if (includeHidden || !personalList.hidden(roomId)) {
          toCleanup.push({ roomId, reason: 'left' });
        }
      }
      for (const entry of toCleanup) {
        if (!current()) return;
        if (!untouched(entry.roomId)) continue;
        await cleanupDetachedRoom(entry.roomId, entry.reason, { revision });
        if (untouched(entry.roomId)) changed(entry.roomId, true, false);
      }
    }).catch(() => undefined).finally(() => {
      reconcileInFlight = null;
    });
    return reconcileInFlight;
  }
  const advanceRoom = (roomId: string, cursor: string) => {
    const known = rooms.get(roomId);
    if (known === undefined || /^\d+$/.test(cursor) && /^\d+$/.test(known) && BigInt(cursor) > BigInt(known)) rooms.set(roomId, cursor);
  };
  let socket: WebSocket | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  const reconnectBackoff = createChatReconnectBackoff({ baseMs: 500, maxMs: 15_000 });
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
  const pendingReactorMembers = createSingleFlightMap<string, Member[]>();
  const pendingSummaries = createSingleFlightMap<string, BotGroupDetail>();
  let assistantOwnershipRevision = 0;
  const groupListReads = createGroupListReads<Awaited<ReturnType<BotGroupChatService['listGroups']>>>(
    () => assistantOwnershipRevision,
    { ttlMs: GROUP_LIST_CACHE_TTL_MS, swrMs: GROUP_LIST_CACHE_SWR_MS },
  );
  const invalidate = (roomId: string) => {
    assistantOwnershipRevision++;
    generations.set(roomId, generation(roomId) + 1);
    snapshots.delete(roomId);
    summaries.delete(roomId);
    if (roomId) {
      summaryMetadataCache.delete(roomId);
      pendingSummaries.delete(roomId);
    } else {
      summaryMetadataCache.clear();
      pendingSummaries.clear();
      groupListReads.clear();
    }
  };
  const pendingChanges = new Map<string, ReturnType<typeof setTimeout>>();
  const notificationBaselines = new Map<string, bigint>();
  const chatNotifications = deps.onChatMessageNotification ? createChatMessageNotifications<Message, Snapshot>({
    current, selfId: () => selfId,
    message: (groupId, messageId) => api<Message>(`/conversations/${groupId}/messages/${messageId}`),
    cachedSnapshot: groupId => {
      const roomCache = history();
      if (!roomCache || personalList.hidden(groupId) || roomCache.metadataStale(groupId)) return undefined;
      const cached = roomCache.committedSnapshot<Snapshot>(groupId);
      return cached?.room.kind === 'direct' || notificationBaselines.has(groupId) ? cached : undefined;
    },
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
    present: async (groupId, message, snapshot) => {
      const member = snapshot.members.find(member => member.id === message.authorId);
      const view = messageView(message, snapshot.members, snapshot.room.kind === 'direct' ? [] : activeOwnerMembers(snapshot.room, snapshot.members));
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
        ...(message.threadRootId ? { threadName: root && !root.deleted ? notificationPreview(botGroupOwnWords(displayText(root)), 48) || words('thread') : words('thread') } : {}),
        preview: [reason,preview].filter(Boolean).join(': ') };
    },
    notify: deps.onChatMessageNotification,
  }) : undefined;
  const changed = (roomId: string, synchronized = false, refreshAttention = true) => {
    if (!current()) return;
    checkRoomAccess(true, roomId);
    invalidate(roomId);
    if (!synchronized) history()?.invalidate(roomId);
    if (roomId && refreshAttention) pendingChangeAttention.add(roomId);
    if (pendingChanges.has(roomId)) return;
    pendingChanges.set(roomId, roomOperation.exit(() => setTimeout(() => {
      pendingChanges.delete(roomId);
      const shouldRefreshAttention = roomId ? pendingChangeAttention.delete(roomId) : false;
      if (!current()) return;
      if (!cacheCurrent()) return;
      if (shouldRefreshAttention) scheduleGroupAttention(roomId);
      deps.onChanged?.({ groupId: roomId, change: 'messages' }, scope);
      for (const [sourceId, targetId] of upgradedGroups)
        if (targetId === roomId) deps.onChanged?.({ groupId: sourceId, change: 'messages' }, scope);
    }, CHANGE_COALESCE_MS)));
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
  const hasLiveSubscription = (roomId: string) => roomSubscriptions.isLive(roomId);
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
    const attempt = { background, promise: Promise.resolve().then(() => {
      checkRoomAccess(false);
      if (!current()) throw new Error('OWNER_CHANGED');
      return refresh();
    }) };
    const failed = () => { if (attempt.background) workGate.observe(new ChatResponseError('INVALID_TOKEN', 401)); };
    attempt.promise = attempt.promise.then(ok => { if (!ok) failed(); return ok; }, error => { failed(); throw error; })
      .finally(() => { if (authRefresh === attempt) authRefresh = undefined; release(); });
    authRefresh = attempt;
    return attempt.promise;
  }
  function api<T>(route: string, method = 'GET', data?: unknown, actorId?: string, retried = false, successStatus?: number, gate?: typeof workGate, guard?: GroupMessageWriteGuard): Promise<T> {
    const roomId = method === 'GET' ? /^\/conversations\/([^/]+)\/snapshot$/.exec(route)?.[1] : undefined;
    if (!roomId) return request(route, method, data, actorId, retried, successStatus, gate, false, guard);
    if (!current()) return Promise.reject(new Error('OWNER_CHANGED'));
    try { gate?.check(); } catch (error) { return Promise.reject(error); }
    if (Date.now() < snapshotRetryAt) return Promise.reject(new SnapshotReadDeferred(snapshotRetryAt));
    const key = JSON.stringify([route, actorId, successStatus, snapshotConnection, generation(roomId)]);
    const subscribed = rooms.has(roomId) && !roomOperation.getStore();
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
  async function request<T>(route: string, method: string, data?: unknown, actorId?: string, retried = false, successStatus?: number, gate?: typeof workGate, transportRetried = false, guard?: GroupMessageWriteGuard, replay?: { onErrorHandled?: () => void; callSite?: Error }): Promise<T> {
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
    const callSite = replay?.callSite ?? new Error();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Chat-Desktop': '1',
      'X-Chat-Join-Control': '1',
      ...(actorId ? { 'X-Chat-Actor': actorId } : {}),
    };
    const room = /^\/conversations\/([^/?]+)/.exec(route)?.[1];
    const write = method !== 'GET';
    checkRoomAccess(write, room);
    if (write && room && method === 'POST' && route === `/conversations/${room}/members`
      && data && typeof data === 'object'
      && (data as { action?: unknown; actorId?: unknown }).action === 'leave'
      && (data as { actorId?: unknown }).actorId === selfId) {
      const operation = roomOperation.getStore();
      if (operation && operation.pendingSelfLeaveRoom === room) operation.selfLeaveRoom = room;
    }
    const body = data === undefined ? undefined : JSON.stringify(data);
    let replayedAfterRefresh = false;
    let replayedErrorHandled = false;
    return performChatHttpRequest({ url, method, headers, body }).then(async res => {
      if (!current() && !guard?.acceptResponse?.()) throw new Error('OWNER_CHANGED');
      checkRoomAccess(false, room);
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
        checkRoomAccess(write, room);
        if (await refreshRejectedToken(token, !!gate) && current()) {
          replayedAfterRefresh = true;
          return request<T>(route, method, data, actorId, true, successStatus, gate, transportRetried, guard, {
            onErrorHandled: () => {
              replayedErrorHandled = true;
            },
            callSite,
          });
        }
      }
      if (status >= 400) throw new ChatResponseError(code, status, retryAt, value?.error?.details, serviceRetryAt);
      if (successStatus && status !== successStatus) throw new Error('CHAT_RESPONSE_INVALID');
      return value as T;
    }).catch(error => {
      if (replayedErrorHandled) {
        replay?.onErrorHandled?.();
        throw error;
      }
      if (!replayedAfterRefresh && method === 'GET' && !transportRetried && current() && isTransientGetTransportReset(error)) {
        return request<T>(route, method, data, actorId, retried, successStatus, gate, true, guard, {
          onErrorHandled: replay?.onErrorHandled,
          callSite,
        });
      }
      replay?.onErrorHandled?.();
      if (!isSlowmodeLimitedError(error)) gate?.observe(error);
      if (error instanceof ChatResponseError && error.status === 429 && !isSlowmodeLimitedError(error)) backgroundGate.observe(error);
      if (error instanceof WorkRequestDeferred || error instanceof ChatOfflineError) throw error;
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
    threadPage: (roomId, rootId, limit, before) => writableHistory(roomId)?.page<Message>(roomId,
      new URLSearchParams({ threadRootId: rootId, limit: String(limit), ...(before ? { before } : {}) }))
      ?? api<Message[]>(`/conversations/${roomId}/messages?threadRootId=${rootId}&limit=${limit}${before ? `&before=${before}` : ''}`),
    summaryThreadPage: (roomId, rootId, limit) => api<Message[]>(`/conversations/${roomId}/messages?threadRootId=${rootId}&limit=${limit}`),
    message: async (roomId, messageId) => await readMessage(roomId, messageId) ?? null,
    filled: roomId => { if (canWriteRoom(roomId)) changed(roomId); },
  });
  const mentionThreadMessages = new Map<string, Map<string, Message>>();
  const backfilledThreadMessages = new Map<string, Map<string, Message>>();
  const threadBackfillState = new Map<string, { status: 'running' | 'done' | 'failed'; retryAt?: number; coveredCursor?: string }>();
  const threadIndexRevisions = new Map<string, string>();
  const invalidateMessageCache = (room: string, messageId: string, threadRootId: string | null, deleted: boolean) => {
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
  const edits = createChatMessageEdits({
    current, self: () => selfId, resolveRoomId: id => resolveGroup(id), validateRoom: validateGroupRoom,
    api, changed, history, ensureRegistered,
    checkRoomLeases: room => executionCore.checkRoomLeases(room),
    hasSourcePlanning: (room, sourceId) => groupSend.planning.get(room)?.sourceMessageId === sourceId,
    retirePlanning: (room, sourceId) => groupSend.retirePlanning(room, sourceId),
    needsHistoryRefresh: room => !hasLiveSubscription(room),
    invalidateMessage: invalidateMessageCache,
  });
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
        await importGroupPlans(source, room, { db, workspaces, isLegacyGroupFolder: deps.isLegacyGroupFolder,
          actors: () => actors, snapshot, api, managementActor });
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
  const beginUpgrade = () => roomOperation.exit(() => {
    if (Date.now() >= upgradeRetryAt) {
      upgradeRetryAt = Infinity;
      upgrade = undefined;
      void ensureUpgrade('background').catch(() => undefined);
    }
  });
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
    return result.groups.filter(group => !mirrors.has(group.id) && !workspaces().read(group.id, { repair: canWriteRoom(group.id) }));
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
  const companionApi = (gate?: typeof workGate): CompanionApi => (route, method = 'GET', data, actorId) => {
    const check = currentCompanionRequestGuard();
    return withoutCompanionRequestGuard(() => api(route, method, data, actorId, false, undefined, gate, check ? { check } : undefined));
  };
  async function publishActorProfile(profile: typeof profiles[number], found: Actor, request: CompanionApi) {
    const canPublish = () => !found.disabled && !disabledUntilRead.has(found.id) && (!companionHome
      || (found.homeDeviceId === selfDeviceId && !companion?.isShadowed(profile.id) && companion?.installConfirmed(profile.id, found.id)));
    if (keptLocal(profile.id) || !canPublish()) return;
    const profileRevision = companionHome ? localProfilesRevision : localProfilesRead;
    const saved = companionHome ? await readCompanionActorProfile(profile.id) : { profile, keepCloudAvatar: false };
    if (saved.profile.status !== 'active') return;
    const assertCurrent = () => {
      if (!current()) throw new Error('OWNER_CHANGED');
      if (keptLocal(profile.id)) throw new Error('TEAMMATE_KEPT_LOCAL');
      if (!canPublish()) throw new Error('NOT_HOME');
      if (profileRevision !== localProfilesRevision) throw new Error('COMPANION_STILL_CHANGING');
    };
    await publishCompanionActorProfile({
      actor: found, ...saved, supportsLiveBlackCat, assertCurrent, api: request, readAvatar: readMedia,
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
    void roomOperation.exit(() => register('background')).catch(() => undefined);
    return Promise.resolve();
  }
  let registryKey = '';
  async function register(mode: 'background' | 'foreground', foregroundGate?: typeof workGate): Promise<void> {
    const refreshActors = groupIdentity.pending();
    if (refreshActors) return mode === 'background' ? refreshActors : refreshActors.catch(error => {
      if (error instanceof WorkRequestDeferred) return register('foreground', foregroundGate);
      throw error;
    });
    if (selfId && groupIdentity.fresh() && !actorsStale) return;
    if (mode === 'background') {
      workGate.check();
      if (Date.now() < registrationRetryAt) throw new ChatResponseError('REGISTRATION_RETRY', 503, registrationRetryAt);
    }
    const request = companionApi(mode === 'foreground' ? foregroundGate : workGate);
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
      supportsOwnerTransferLeave = groupCaps.supportsOwnerTransferLeave === true;
      supportsDissolveHide = groupCaps.supportsDissolveHide === true;
      supportsListRemoval = groupCaps.supportsListRemoval;
      supportsMemberAvatar = groupCaps.supportsMemberAvatar;
      supportsGroupAvatar = groupCaps.supportsGroupAvatar === true;
      boundAssistantDevice = me.capabilities?.groupAssistantDevice === 1;
      supportsNotificationSettings = groupCaps.supportsNotificationSettings;
      supportsMentionAudiences = groupCaps.supportsMentionAudiences;
      supportsMemberMentionAll = groupCaps.supportsMemberMentionAll;
      supportsMemberInvites = groupCaps.supportsMemberInvites;
      supportsBotReplyInThread = groupCaps.supportsBotReplyInThread === true;
      supportsTopicMode = groupCaps.supportsTopicMode === true;
      supportsMessageDelete = groupCaps.supportsMessageDelete === true;
      supportsSlowmode = groupCaps.supportsSlowmode === true;
      supportsTopicLock = groupCaps.supportsTopicLock === true;
      supportsTopicRename = groupCaps.supportsTopicRename === true;
      supportsJoinControl = groupCaps.supportsJoinControl === true;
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
      companionDeleteDisposition = companionHome && (me.capabilities as { companionDeleteDisposition?: number } | undefined)?.companionDeleteDisposition === 1;
      supportsLiveBlackCat = me.capabilities?.companionLiveBlackCatAvatar === 1;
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
      scheduleChatCachePrune();
      const key = JSON.stringify([selfId, assistantActorId, actors.map(a => [a.id, a.kind, a.externalId, a.name, a.avatar ?? null]),
        profiles.map(p => [p.id, p.status, p.displayName, p.avatar, p.avatarColor])]);
      if (key !== registryKey) {
        const replaced = registryKey !== '';
        registryKey = key; summaries.clear(); summaryMetadataCache.clear(); inactiveSummaries.clear(); snapshots.clear(); verifiedGroups.clear(); pendingSummaries.clear(); groupListReads.clear();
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
  const retiredCleanups = new Map<string, Promise<void>>();
  const retiredRetryAt = new Map<string, number>();
  const RETIRED_CLEANUP_RETRY_MS = 60_000;
  function handleRetiredCopy(actor: CompanionRuntimeActor): void {
    if (roomOperation.getStore()) return roomOperation.exit(() => handleRetiredCopy(actor));
    const remove = deps.companionCloud?.removeRetiredCompanion;
    if (!remove || !ownerCurrent() || retiredCleanups.has(actor.id) || Date.now() < (retiredRetryAt.get(actor.id) ?? 0)) return;
    const assertRetired = () => {
      if (!ownerCurrent()) throw new Error('OWNER_CHANGED');
      const matching = actors.filter(candidate => candidate.kind === 'bot' && candidate.externalId === actor.externalId);
      const verified = matching[0];
      if (matching.length !== 1 || verified?.id !== actor.id || !verified.disabled || verified.homeDeviceId !== null) {
        throw new Error('COMPANION_RETIREMENT_CHANGED');
      }
    };
    const task = (async () => {
      assertRetired();
      const marker = await readCompanionDeletionMarker(workApi, actor.id, actor.deleteDisposition);
      if (!marker) {
        retiredRetryAt.set(actor.id, Date.now() + RETIRED_CLEANUP_RETRY_MS);
        return;
      }
      assertRetired();
      await remove(actor.externalId, marker.disposition, assertRetired);
      retiredRetryAt.delete(actor.id);
      if (ownerCurrent()) {
        profiles = profiles.filter(profile => profile.id !== actor.externalId);
        publishHomes();
      }
    })().catch(error => {
      if (ownerCurrent()) {
        retiredRetryAt.set(actor.id, Date.now() + RETIRED_CLEANUP_RETRY_MS);
        deps.log?.warn('Retired companion local cleanup will retry', {
          actorId: actor.id,
          code: error instanceof Error ? error.message.slice(0, 80) : 'UNKNOWN',
        });
      }
    }).finally(() => {
      retiredCleanups.delete(actor.id);
    });
    retiredCleanups.set(actor.id, task);
  }
  async function syncCompanionHomes(request: typeof workApi): Promise<void> {
    if (roomOperation.getStore()) return roomOperation.exit(() => syncCompanionHomes(request));
    const host = deps.companionCloud;
    if (!host || !ownerCurrent()) return;
    if (!companionHome || !selfDeviceId) {
      companion?.dispose(); companion = undefined;
      host.homes.update(companionSnapshot({ enabled: false, selfDeviceId, humanActorId: selfId || null, actors: [] }));
      return;
    }
    const self = selfDeviceId;
    if (companion && companionSelf !== self) { companion.dispose(); companion = undefined; }
    companionSelf = self;
    companion ??= startCompanionCloud({ api: companionApi(), backgroundMirror: { api: companionApi(backgroundGate), check: backgroundGate.check }, backgroundIdentity: { api: companionApi(workGate), isDeferred: error => error instanceof WorkRequestDeferred },
      host, endpoint: config.baseUrl, humanActorId: selfId, selfDeviceId: self, current: ownerCurrent, log: deps.log,
      transcriptPage: deps.chatHistoryStore ? async (roomId, actorId, before, refresh) => {
        const cache = history()!;
        if (refresh) cache.invalidate(roomId);
        return readTranscriptPage(async <T>(route: string): Promise<T> => {
          const query = new URL(`https://chat.invalid${route}`).searchParams;
          return await cache.page(roomId, query) as T;
        }, roomId, actorId, before);
      } : undefined,
      invalidateTranscript: deps.chatHistoryStore ? (roomId) => { history()?.invalidate(roomId); } : undefined,
      bots: () => actors.filter(a => a.kind === 'bot' && !a.disabled && a.homeDeviceId === self && localBot(a.id)?.status === 'active'
        && !companion?.isShadowed(a.externalId) && !keptLocal(a.externalId)).map(a => ({ botId: a.externalId, actorId: a.id, name: a.name })),
      cloudSync: { read: botId => cloudSync.get(botId) ?? { off: false },
        set: (botId, setting) => { cloudSync = new Map(cloudSync).set(botId, setting); },
        offIds: () => [...cloudSync].flatMap(([botId, setting]) => setting.off ? [botId] : []) },
      paused: botId => profiles.find(p => p.id === botId)?.status === 'paused',
      actors: () => actors, refresh: () => refreshHomes('background'), refreshForeground: () => refreshHomes('foreground'),
      publish: publishHomes, syncProfile: syncActorProfiles,
      ...(host.removeRetiredCompanion ? { onRetiredCopy: handleRetiredCopy } : {}),
      drainActorRegistration: async () => { await groupIdentity.pending()?.catch(() => undefined); },
      onShadowChanged: signalBotProfilesChanged,
      media: { upload: async (room, source, files, author, assertCurrent) => {
        for (const file of files) if (file.path && (await fsp.stat(file.path)).size > MIRROR_ATTACHMENT_MAX_BYTES) throw new Error('ATTACHMENT_TOO_LARGE');
        return media.upload(room, source, files, author, assertCurrent);
      }, download: (room, mediaId) => media.download(room, mediaId) },
      deleteDisposition: () => companionDeleteDisposition,
      store: { enabled: () => companionStore, transfer: media.companionTransfer } });
    const runtime = companion;
    await registerCompanionHomes({ api: request, selfDeviceId: self, actors, log: deps.log,
      botIds: profiles.filter(p => p.status === 'active').map(p => p.id), isDemoted: botId => keptLocal(botId) || runtime.state.isDemoted(botId) });
    if (!ownerCurrent()) return;
    await runtime.reconcile(profiles.map(p => ({ id: p.id, status: p.status })));
    publishHomes();
  }
  function publishHomes() {
    const host = deps.companionCloud;
    if (!host || !ownerCurrent() || !companionHome || !companion) return;
    const shadows = companion.shadowIds();
    const key = JSON.stringify(shadows);
    if (key !== savedShadows) {
      try { host.shadows?.write(shadows); savedShadows = key; } catch (error) { deps.log?.warn('Companion shadow list not saved', chatErrorDiagnostic(error)); }
    }
    if (key !== JSON.stringify(host.homes.persistedShadows())) host.homes.setPersistedShadows(shadows);
    host.homes.update(companionSnapshot({ enabled: true, selfDeviceId, humanActorId: selfId, actors, demotedBotIds: shadows,
      profileFailure: companion.profileFailure, needsModelSetup: companion.needsModelSetup,
      localPrunedBefore: companion.localPrunedBefore, localOnly: companion.localOnly() }));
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
  function subscribe(roomId: string, cursor = '0', options?: { opened?: boolean }) {
    checkRoomAccess(false, roomId);
    if (!canWriteRoom(roomId)) return;
    noteRoomTouched(roomId);
    const fresh = !rooms.has(roomId); advanceRoom(roomId, cursor);
    if (options?.opened) roomSubscriptions.noteRoom(roomId, { opened: true });
    roomSubscriptions.reconcile();
    if (fresh) autoContinuePlans(roomId);
  }
  function connect(): void {
    if (roomOperation.getStore()) return roomOperation.exit(connect);
    if (!current()) return;
    const url = new URL(`${config.baseUrl}/v1/ws`);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url, { handshakeTimeout: CHAT_SOCKET_HANDSHAKE_TIMEOUT_MS }); socket = ws;
    let liveness: ChatSocketLiveness | undefined;
    ws.on('open', () => roomOperation.exit(() => {
      if (!current() || socket !== ws) { ws.close(); return; }
      liveness = watchChatSocketLiveness(ws, { onDead: reason => deps.log?.warn('Chat realtime socket stopped responding; reconnecting', { reason }) });
      socketLiveness = liveness;
      ws.send(JSON.stringify({ type: 'auth', token: getAccessToken() }));
    }));
    let frames = Promise.resolve();
    let listRetry: (() => void) | undefined;
    let readyAt: number | undefined;
    let listSynced = false;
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
        deliverNonLiveSnapshotMessages(roomId, value, { syncBaselineOnly: !notificationBaselines.has(roomId) });
        advanceRoom(roomId, value.cursor);
        roomSubscriptions.noteSnapshot(roomId, value);
        threads.reset();
        forgetRoomThreadIndex(roomId);
        resetReactions(roomId);
        if (personalList.hidden(roomId)) autoContinuePlans(roomId);
        else changed(roomId);
        roomSubscriptions.completeReset(roomId);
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
      listRetry?.();
      listRetry = undefined;
      if (!current() || socket !== ws || ws.readyState !== WebSocket.OPEN) return;
      void syncPersonalList(true, backgroundApi).then(async () => {
        if (!current() || socket !== ws || ws.readyState !== WebSocket.OPEN) return;
        await reconcileRoomsOnSync(backgroundApi);
        if (!current() || socket !== ws || ws.readyState !== WebSocket.OPEN) return;
        const subscribed = [...rooms.keys()];
        for (const roomId of subscribed) {
          if (!personalList.hidden(roomId)) changed(roomId, false, false);
          autoContinuePlans(roomId);
        }
        changed('');
        for (const roomId of subscribed) scheduleGroupAttention(roomId);
        listSynced = true;
      }).catch(error => {
        if (!current() || socket !== ws || ws.readyState !== WebSocket.OPEN) return;
        if (workError(error).status !== 429 && !(error instanceof WorkRequestDeferred)) { ws.close(); return; }
        backgroundGate.observe(error);
        listRetry = scheduleUnrefDeadline(syncReadyList, backgroundGate.until);
      });
    };
    ws.on('message', raw => roomOperation.exit(() => { frames = frames.then(async () => {
      if (!current() || socket !== ws) return;
      try {
        const event = JSON.parse(String(raw));
        if (event.type === 'ready') {
          liveness?.ready(event.heartbeatSeconds);
          notificationBaselines.clear();
          messageReaders.reset(); threadFailures.reset(); othersRead.clear();
          workPolling.reset(!connected);
          for (const cache of histories.values()) cache.reconnect();
          readyAt ??= Date.now(); connected = true;
          threads.reset();
          snapshotConnection += 1;
          snapshots.clear();
          for (const roomId of rooms.keys()) {
            invalidate(roomId);
            resetReactions(roomId);
          }
          ws.send(JSON.stringify({ type: 'subscribe', scope: `actor:${selfId}`, after: actorCursor }));
          deps.onAccountChangesResumed?.(false);
          lastNonLivePollAt = Date.now();
          roomSubscriptions.onSocketReady();
          syncReadyList();
          void flushOptimisticReads();
          deps.onGroupConnectionReady?.(current);
        } else if (event.type === 'changes') {
          if (event.scope.startsWith('conversation:')) {
            const roomId = event.scope.slice(13);
            roomSubscriptions.onRoomChanges(roomId);
            await history()?.receive(roomId, event, rooms.get(roomId));
            if (!current() || socket !== ws) return;
            const roomChanges = (event.changes ?? []) as Array<{ type?: string; data?: { dissolvedAt?: unknown; archived?: unknown; message?: { seq?: unknown } } }>;
            let roomDissolved = false;
            let roomArchived: boolean | undefined;
            for (const change of roomChanges) {
              if (typeof change.data?.message?.seq === 'string') roomSubscriptions.advanceDeliveredMessageSeq(roomId, change.data.message.seq);
              if (change.type !== 'conversation.updated') continue;
              if (change.data?.dissolvedAt) roomDissolved = true;
              if (typeof change.data?.archived === 'boolean') roomArchived = change.data.archived;
            }
            if (roomDissolved || roomArchived === true) stopFollowingInactiveRoom(roomId, roomDissolved);
            else if (roomArchived === false) inactiveSummaries.delete(roomId);
            if (rooms.has(roomId)) advanceRoom(roomId, event.cursor);
            const createdMessages = ((event.changes ?? []) as Array<{ type?: unknown; data?: { message?: Partial<Message> } }>)
              .filter(change => change?.type === 'message.created')
              .map(change => {
                const message = change.data?.message;
                if (!message || !Array.isArray(message.content)) return null;
                return { threadRootId: message.threadRootId ?? null, quotedMessageId: readBotGroupQuote(message.content)?.messageId ?? null };
              });
            if (createdMessages.length) deps.onGroupMessagesCreated?.(roomId, createdMessages, current);
            const hiddenRoom = personalList.hidden(roomId);
            if (!hiddenRoom) {
              for (const change of event.changes ?? []) {
                if (change.type === 'message.created' && typeof change.entityId === 'string' && id.safeParse(change.entityId).success)
                  chatNotifications?.enqueue(roomId, change.entityId);
                if (change.type === 'message.updated' || change.type === 'message.deleted') {
                  threads.invalidate(roomId, change.entityId);
                  if (typeof change.entityId === 'string') {
                    const entityId = change.entityId;
                    const data = (change as { data?: { threadRootId?: string | null; revision?: unknown; message?: { threadRootId?: string | null; revision?: unknown; content?: Message['content'] } } }).data;
                    edits.observeMessageChange(roomId, entityId, change.type === 'message.deleted', data);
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
                    executionCore.checkRoomLeases(roomId);
                  }
                }
                if (change.type === 'reaction.changed' && typeof change.entityId === 'string') bumpMessageReactions(roomId, change.entityId);
              }
              const createdIds = new Set((event.changes ?? []).flatMap((change: { type?: string; entityId?: string }) =>
                (change.type === 'message.created' || change.type === 'message.system.created') && change.entityId ? [change.entityId] : []));
              const committed = history()?.committedSnapshot<Snapshot>(roomId);
              if (committed) {
                roomSubscriptions.seedDeliveredMessageSeq(roomId, committed, true);
                roomSubscriptions.noteSnapshot(roomId, committed);
                void publishMessages(roomId, committed.messages.filter(message => createdIds.has(message.id)))
                  .catch(error => deps.log?.warn('Chat message presentation failed', chatErrorDiagnostic(error)));
              }
              changed(roomId, true);
            }
            const changes: unknown[] = Array.isArray(event.changes) ? event.changes : [];
            for (const change of changes) {
              const value = change as { type?: unknown; data?: { status?: unknown; botId?: unknown } } | null;
              if (value?.type === 'execution.changed' || value?.type === 'plan.changed') threadFailures.forget(roomId);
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
            const ownDepartures = new Map<string, boolean>();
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
              if (change.type === 'inbox.changed') deps.onPeerInboxChanged?.();
              if (change.type === 'conversation.updated' && typeof change.entityId === 'string') {
                const state = roomUpdates.get(change.entityId) ?? { dissolved: false };
                if (change.data?.dissolvedAt) state.dissolved = true;
                if (typeof change.data?.archived === 'boolean') state.archived = change.data.archived;
                roomUpdates.set(change.entityId, state);
              }
              if (change.type === 'membership.changed') {
                const changeActorId = (change.data as { actorId?: unknown } | undefined)?.actorId;
                const changeState = (change.data as { state?: unknown; action?: unknown } | undefined)?.state
                  ?? (change.data as { action?: unknown } | undefined)?.action;
                if (typeof change.entityId === 'string' && changeActorId === selfId) {
                  if (['left', 'removed', 'banned'].includes(String(changeState ?? ''))) {
                    const next = ++membershipRevision;
                    revokedAt.set(change.entityId, next);
                    if (changeState !== 'left') kickedAt.set(change.entityId, next);
                    void cleanupDetachedRoom(change.entityId, 'left');
                  } else if (changeState === 'joined' || changeState === 'join') noteRoomTouched(change.entityId);
                } else if (typeof change.entityId === 'string' && changeActorId === undefined && event.scope === `actor:${selfId}`) {
                  if (['left', 'removed', 'banned'].includes(String(changeState ?? ''))) ownDepartures.set(change.entityId, true);
                  else if (changeState === 'joined') ownDepartures.set(change.entityId, false);
                }
                membershipChanged(change.entityId);
              }
              else if (change.type === 'conversation.updated') changed(change.entityId);
              if (change.type === 'read.changed' && typeof change.entityId === 'string') {
                const reads = readChanges.get(change.entityId) ?? [];
                reads.push(change.data); readChanges.set(change.entityId, reads);
              }
            }
            for (const [roomId, departed] of ownDepartures) if (!departed) noteRoomTouched(roomId);
            if ([...ownDepartures].some(([roomId, departed]) => departed && personalList.hidden(roomId))) {
              void (reconcileInFlight ?? Promise.resolve()).then(() => reconcileRoomsOnSync());
            }
            for (const [roomId, state] of roomUpdates) {
              if (state.dissolved) void cleanupDetachedRoom(roomId, 'dissolved');
              else if (state.archived === true) {
                stopFollowingInactiveRoom(roomId, false);
                void executionCore.abortRoomRuns(roomId).catch(() => undefined);
              }
              else if (state.archived === false) inactiveSummaries.delete(roomId);
            }
            for (const [roomId, reads] of readChanges) {
              const cache = history();
              if (!await cache?.readState(roomId, reads)) cache?.invalidate(roomId, true);
              changed(roomId, true);
            }
            const actorChanges = (event.changes ?? []).filter((change: { type?: unknown }) => change?.type === 'actor.changed');
            if (actorChanges.length) {
              for (const change of actorChanges) applyActorChangedEvent(actors, change);
              void refreshHomes('background');
            }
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
            await reconcileRoomsOnSync(api);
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
          await history()?.clear(roomId);
          if (event.error?.code === 'RESET_REQUIRED') {
            if (!rooms.has(roomId)) return;
            roomSubscriptions.markResetting(roomId);
            const reset = {};
            resetRetries.set(roomId, reset);
            resetRoom(roomId, reset);
          } else {
            clearTimeout(resetRetries.get(roomId)?.timer);
            resetRetries.delete(roomId);
            await cleanupDetachedRoom(roomId, 'left');
            threads.reset();
            changed(roomId);
          }
        } else if (event.type === 'error') {
          const outcome = roomSubscriptions.onServerError(event, readyAt !== undefined);
          if (outcome.closeSocket) ws.close();
        }
      } catch { ws.close(); }
    }).catch(() => ws.close()); }));
    ws.on('error', () => roomOperation.exit(() => ws.close()));
    ws.on('close', (code?: number) => roomOperation.exit(() => {
      liveness?.dispose();
      if (socketLiveness === liveness) socketLiveness = undefined;
      listRetry?.();
      listRetry = undefined;
      for (const reset of resetRetries.values()) clearTimeout(reset.timer);
      resetRetries.clear();
      if (!current() || socket !== ws) return;
      roomSubscriptions.onSocketClose();
      const wasConnected = connected;
      connected = false;
      workPolling.shortenIdle();
      if (wasConnected) for (const cache of histories.values()) cache.reconnect();
      reconnect = setTimeout(() => { reconnect = undefined; connect(); }, reconnectBackoff.nextDelay({ closeCode: code, healthySince: listSynced ? readyAt : undefined }));
    }));
  }
  function connectivityChanged(): void {
    if (roomOperation.getStore()) return roomOperation.exit(connectivityChanged);
    if (!current()) return;
    if (reconnect) {
      clearTimeout(reconnect);
      reconnect = undefined;
      reconnectBackoff.reset();
      connect();
      return;
    }
    socketLiveness?.probe();
  }
  function deliverNonLiveSnapshotMessages(
    roomId: string,
    value: Snapshot,
    options?: { syncBaselineOnly?: boolean; extraMessages?: readonly Message[]; fromPolledSync?: boolean },
  ): void {
    if (!current() || !canWriteRoom(roomId) || isInactiveRoom(value.room)) return;
    const snapshotMessages = Array.isArray(value.messages) ? value.messages : [];
    if (!connected || !rooms.has(roomId) || options?.syncBaselineOnly || hasLiveSubscription(roomId)) {
      roomSubscriptions.seedDeliveredMessageSeq(roomId, value, Boolean(options?.syncBaselineOnly || hasLiveSubscription(roomId)));
      return;
    }
    const prevCursor = rooms.get(roomId);
    if (prevCursor !== undefined && /^\d+$/.test(prevCursor) && /^\d+$/.test(value.cursor) && BigInt(value.cursor) > BigInt(prevCursor)) {
      threads.forgetRoom(roomId);
      if (!history() && !options?.fromPolledSync && !personalList.hidden(roomId)) resetReactions(roomId);
    }
    if (personalList.hidden(roomId)) return;
    const prevDelivered = roomSubscriptions.deliveredMessageSeq(roomId);
    if (prevDelivered === undefined) {
      roomSubscriptions.seedDeliveredMessageSeq(roomId, value);
      return;
    }
    if (!notificationBaselines.has(roomId)) {
      notificationBaselines.set(roomId, prevDelivered);
    }
    const mergedById = new Map<string, Message>();
    const addCandidate = (message: Message) => {
      const existing = mergedById.get(message.id);
      if (!existing || (message.revision ?? 0) >= (existing.revision ?? 0)) mergedById.set(message.id, message);
    };
    for (const message of history()?.cachedMessages<Message>(roomId) ?? []) addCandidate(message);
    for (const message of options?.extraMessages ?? []) addCandidate(message);
    for (const message of snapshotMessages) addCandidate(message);
    const allCandidates = [...mergedById.values()];
    const newMessages = allCandidates
      .filter(message => !message.deleted && /^\d+$/.test(message.seq) && BigInt(message.seq) > prevDelivered)
      .sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : BigInt(a.seq) > BigInt(b.seq) ? 1 : 0));
    roomSubscriptions.seedDeliveredMessageSeq(roomId, { room: value.room, messages: allCandidates }, true);
    const createdMessages = newMessages
      .filter(message => message.origin !== 'system')
      .map(message => ({
        threadRootId: message.threadRootId ?? null,
        quotedMessageId: readBotGroupQuote(message.content)?.messageId ?? null,
      }));
    if (createdMessages.length) deps.onGroupMessagesCreated?.(roomId, createdMessages, current);
    for (const message of newMessages) {
      if (message.origin !== 'system' && id.safeParse(message.id).success) {
        chatNotifications?.enqueue(roomId, message.id);
      }
    }
  }
  function needsNonLiveDrain(roomId: string, value: Snapshot, options?: { syncBaselineOnly?: boolean }): boolean {
    if (!current() || !canWriteRoom(roomId) || isInactiveRoom(value.room)) return false;
    if (!connected || !rooms.has(roomId) || options?.syncBaselineOnly || hasLiveSubscription(roomId) || personalList.hidden(roomId)) return false;
    const prevDelivered = roomSubscriptions.deliveredMessageSeq(roomId);
    const snapshotMessages = Array.isArray(value.messages) ? value.messages : [];
    if (prevDelivered === undefined || snapshotMessages.length < 100) return false;
    let minSnapshotSeq: bigint | undefined;
    for (const message of snapshotMessages) {
      if (!/^\d+$/.test(message.seq)) continue;
      const seq = BigInt(message.seq);
      if (minSnapshotSeq === undefined || seq < minSnapshotSeq) minSnapshotSeq = seq;
    }
    return minSnapshotSeq !== undefined && minSnapshotSeq > prevDelivered + 1n;
  }
  async function drainMissedNonLiveMessages(
    roomId: string,
    prevDelivered: bigint | undefined,
    snapshotMessages: readonly Message[],
    requestApi: typeof backgroundApi = backgroundApi,
  ): Promise<Message[]> {
    if (prevDelivered === undefined || snapshotMessages.length < 100) return [];
    let minSnapshotSeq: bigint | undefined;
    for (const message of snapshotMessages) {
      if (!/^\d+$/.test(message.seq)) continue;
      const seq = BigInt(message.seq);
      if (minSnapshotSeq === undefined || seq < minSnapshotSeq) minSnapshotSeq = seq;
    }
    if (minSnapshotSeq === undefined || minSnapshotSeq <= prevDelivered + 1n) return [];
    const collected: Message[] = [];
    let after = String(prevDelivered);
    for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
      if (!current() || !connected) break;
      const rows = await readChatMessages(requestApi, roomId, new URLSearchParams({ after, limit: '100' }));
      if (!rows.length) break;
      let highest = BigInt(after);
      for (const row of rows) {
        if (/^\d+$/.test(row.seq)) {
          const seq = BigInt(row.seq);
          if (seq > highest) highest = seq;
          if (seq < minSnapshotSeq) collected.push(row);
        }
      }
      if (rows.length < 100 || highest >= minSnapshotSeq || highest <= BigInt(after)) break;
      after = String(highest);
    }
    return collected;
  }
  async function readSnapshot(roomId: string, options?: { syncBaselineOnly?: boolean }) {
    id.parse(roomId); await ensureRegistered();
    const read = generation(roomId);
    const connection = snapshotConnection;
    const value = await readChatSnapshot(api, roomId);
    checkRoomAccess(false, roomId);
    if (canWriteRoom(roomId)) {
      optimisticReads.reconcileReads(roomId, value.reads);
      if (needsNonLiveDrain(roomId, value, options)) {
        const extraMessages = await drainMissedNonLiveMessages(
          roomId,
          roomSubscriptions.deliveredMessageSeq(roomId),
          Array.isArray(value.messages) ? value.messages : [],
          api,
        ).catch(() => null);
        if (extraMessages !== null && current() && canWriteRoom(roomId) && snapshotConnection === connection && generation(roomId) === read) {
          deliverNonLiveSnapshotMessages(roomId, value, { ...options, extraMessages });
        }
      } else {
        deliverNonLiveSnapshotMessages(roomId, value, options);
      }
      roomSubscriptions.noteSnapshot(roomId, value);
      if (value.room.dissolved_at) retirePlanning(roomId);
      if (current() && snapshotConnection === connection && generation(roomId) === read) {
        snapshots.set(roomId, { value, generation: read, at: Date.now() });
        publishGroupAttention(value);
      }
    }
    return value;
  }

  function publishGroupAttention(s: Snapshot): void {
    if (!current() || !canWriteRoom(s.room.id) || (!deps.onChatGroupAttention && !deps.onChatMessageNotification) || !isGroupRoom(s.room)) return;
    if (!notificationBaselines.has(s.room.id)) notificationBaselines.set(s.room.id,
      s.messages.reduce((max, message) => BigInt(message.seq) > max ? BigInt(message.seq) : max, 0n));
    if (!deps.onChatGroupAttention) return;
    s = shownSnapshot(withOptimisticReads(s.room.id, s));
    const unavailable = personalList.hidden(s.room.id) || isInactiveRoom(s.room) || s.members.some(m => m.id === selfId && m.state !== 'joined');
    const selected = unavailable ? null : selectChatAttentionMessage(s, selfId);
    if (!selected) { clearGroupAttention(s.room.id); return; }
    const ownerMembers = activeOwnerMembers(s.room, s.members);
    const view = messageView(selected, s.members, ownerMembers);
    const preview = notificationPreview(botGroupMessageSummaryText(view) || mediaNames(selected), 240)
      || t('settings.notifications.chat.message');
    const context = selected.threadRootId ? `${t('settings.notifications.chat.thread')} · ` : '';
    attentionGroups.add(s.room.id);
    deps.onChatGroupAttention(s.room.id, {
      groupId: s.room.id, name: s.room.name, messageId: selected.id,
      ...(selected.threadRootId ? { threadRootId: selected.threadRootId } : {}),
      mentioned: isUnreadGroupMentionForSelf(selected, selfId, s.mentionReadIds),
      preview: `${context}${notificationPreview(view.authorName)}: ${preview}`,
      lastMessageAt: Date.parse(selected.createdAt),
      members: s.members.filter(m => m.state === 'joined').slice(0, 5).map(m => ({
        name: memberName(m, ownerMembers), avatar: m.groupAvatar ?? m.avatar ?? m.defaultAvatarUrl ?? localBot(m.id)?.avatar ?? '',
        avatarColor: localBot(m.id)?.avatarColor ?? '',
      })),
    }, current);
  }

  async function refreshGroupAttention(roomId: string): Promise<void> {
    const version = generation(roomId);
    const connection = snapshotConnection;
    const baselinePending = !notificationBaselines.has(roomId);
    try {
      backgroundGate.check();
      const roomCache = history();
      const value = roomCache
        ? await roomCache.metadataSnapshot<Snapshot>(roomId)
        : (reusableSnapshot(roomId) ?? await readSnapshot(roomId, { syncBaselineOnly: baselinePending }));
      optimisticReads.reconcileReads(roomId, value.reads);
      if (roomCache) {
        if (needsNonLiveDrain(roomId, value, { syncBaselineOnly: baselinePending })) {
          const extraMessages = await drainMissedNonLiveMessages(
            roomId,
            roomSubscriptions.deliveredMessageSeq(roomId),
            Array.isArray(value.messages) ? value.messages : [],
            backgroundApi,
          );
          if (current() && generation(roomId) === version && snapshotConnection === connection) {
            deliverNonLiveSnapshotMessages(roomId, value, { syncBaselineOnly: baselinePending, extraMessages });
          }
        } else {
          deliverNonLiveSnapshotMessages(roomId, value, { syncBaselineOnly: baselinePending });
        }
      }
      roomSubscriptions.noteSnapshot(roomId, value);
      if (current() && generation(roomId) === version && snapshotConnection === connection) {
        if (isInactiveRoom(value.room)) stopFollowingInactiveRoom(roomId, Boolean(value.room.dissolved_at));
        else {
          if (rooms.has(roomId)) advanceRoom(roomId, value.cursor);
          publishGroupAttention(value);
        }
      }
    } catch (error) {
      if (error instanceof WorkRequestDeferred) return;
      backgroundGate.observe(error);
      if (current() && generation(roomId) === version && snapshotConnection === connection
        && error instanceof ChatResponseError && [403, 404].includes(error.status)) clearGroupAttention(roomId);
    }
  }
  async function syncPolledRoom(roomId: string, observedListMeta: string): Promise<void> {
    const version = generation(roomId);
    const connection = snapshotConnection;
    try {
      backgroundGate.check();
      const roomCache = history();
      const prevCacheGeneration = roomCache?.generation(roomId);
      let value: Snapshot;
      if (roomCache) {
        roomCache.invalidate(roomId);
        value = await roomCache.snapshot<Snapshot>(roomId);
      } else {
        value = await readChatSnapshot(backgroundApi, roomId);
      }
      if (!current() || !connected || snapshotConnection !== connection || generation(roomId) !== version) return;
      if (!canPollRoom(roomId) || hasLiveSubscription(roomId)) return;
      const hiddenRoom = personalList.hidden(roomId);
      if (isInactiveRoom(value.room)) {
        stopFollowingInactiveRoom(roomId, Boolean(value.room.dissolved_at));
        if (!hiddenRoom) changed(roomId, true, false);
        return;
      }
      optimisticReads.reconcileReads(roomId, value.reads);
      const extraMessages = hiddenRoom
        ? []
        : await drainMissedNonLiveMessages(
          roomId,
          roomSubscriptions.deliveredMessageSeq(roomId),
          Array.isArray(value.messages) ? value.messages : [],
        );
      if (!current() || !connected || snapshotConnection !== connection || generation(roomId) !== version) return;
      if (!canPollRoom(roomId) || hasLiveSubscription(roomId)) return;
      const hiddenAfterDrain = personalList.hidden(roomId);
      const bootstrapped = !roomCache || prevCacheGeneration !== roomCache.generation(roomId);
      if (hiddenAfterDrain) {
        roomSubscriptions.seedDeliveredMessageSeq(roomId, value, true);
      } else {
        deliverNonLiveSnapshotMessages(roomId, value, {
          fromPolledSync: true,
          ...(extraMessages.length ? { extraMessages } : {}),
        });
      }
      roomSubscriptions.noteSnapshot(roomId, value);
      roomSubscriptions.commitSyncedListMeta(roomId, observedListMeta);
      advanceRoom(roomId, value.cursor);
      snapshots.set(roomId, { value, generation: version, at: Date.now() });
      if (!hiddenAfterDrain) {
        publishGroupAttention(value);
        if (bootstrapped) {
          resetReactions(roomId);
          forgetRoomThreadIndex(roomId);
          threadFailures.forget(roomId);
        } else {
          threads.forgetRoom(roomId);
        }
        changed(roomId, Boolean(roomCache), false);
      } else if (bootstrapped) {
        threadFailures.forget(roomId);
      }
      executionCore.checkRoomLeases(roomId);
      if (rooms.has(roomId)) autoContinuePlans(roomId);
      roomSubscriptions.reconcile();
    } catch (error) {
      if (!(error instanceof WorkRequestDeferred)) backgroundGate.observe(error);
    }
  }
  async function pollNonLiveRooms(candidates: readonly string[]): Promise<void> {
    if (!current() || !connected || !selfId || Date.now() < snapshotRetryAt) return;
    try {
      backgroundGate.check();
      const includeHidden = supportsListRemoval && candidates.some(roomId => personalList.hidden(roomId));
      const changedRooms = await roomSubscriptions.collectChangedNonLiveRooms(
        candidates,
        after => readChatRooms(backgroundApi, after, includeHidden),
        (roomId, dissolved) => {
          stopFollowingInactiveRoom(roomId, dissolved);
          if (!personalList.hidden(roomId)) changed(roomId, true, false);
        },
      );
      if (!changedRooms.length || !current() || !connected) return;
      await settleBounded(changedRooms, ATTENTION_CONCURRENCY, async ({ roomId, listMeta }) => {
        if (!current() || !connected || !canPollRoom(roomId) || hasLiveSubscription(roomId)) return;
        await syncPolledRoom(roomId, listMeta);
      });
    } catch (error) {
      if (!(error instanceof WorkRequestDeferred)) backgroundGate.observe(error);
    }
  }
  async function snapshot(roomId: string) {
    const value = await readSnapshot(roomId);
    subscribe(roomId, value.cursor);
    return value;
  }
  function reusableSnapshot(roomId: string) {
    const known = snapshots.get(roomId);
    if (known && hasLiveSubscription(roomId) && known.generation === generation(roomId) && Date.now() - known.at < SNAPSHOT_REUSE_MS) {
      return known.value;
    }
  }
  function recentSnapshot(roomId: string, groupOnly = false) {
    id.parse(roomId);
    const known = reusableSnapshot(roomId);
    if (known) {
      if (groupOnly && !isGroupRoom(known.room)) return Promise.reject(new Error('NOT_A_GROUP'));
      void ensureRegistered();
      return Promise.resolve(known);
    }
    return groupOnly ? groupSnapshot(roomId) : readSnapshot(roomId);
  }
  async function groupSnapshot(roomId: string, opened = false) {
    const value = await readSnapshot(roomId);
    if (!isGroupRoom(value.room)) throw new Error('NOT_A_GROUP');
    if (canWriteRoom(roomId)) verifiedGroups.add(roomId);
    if (!isInactiveRoom(value.room)) subscribe(roomId, value.cursor, opened ? { opened: true } : undefined);
    else stopFollowingInactiveRoom(roomId, Boolean(value.room.dissolved_at));
    return value;
  }
  async function directSnapshot(roomId: string) {
    const value = await readSnapshot(roomId);
    if (value.room.kind !== 'direct') throw new Error('NOT_A_GROUP');
    subscribe(roomId, value.cursor, { opened: true });
    return value;
  }
  async function validateGroupRoom(room: string) {
    if (!verifiedGroups.has(room)) await groupSnapshot(room);
  }
  async function groupRoom(groupId: string) {
    const room = await resolveGroup(groupId);
    await validateGroupRoom(room);
    return room;
  }
  function managementActor(s: Snapshot) {
    checkRoomAccess(false, s.room.id);
    return chatGroupManagementActor(s.members, selfId);
  }
  function invitationActor(s: Snapshot) {
    checkRoomAccess(false, s.room.id);
    return chatGroupInvitationActor(s.members, selfId,
      supportsJoinControl && s.room.kind === 'group'
        ? resolveBotGroupMemberInvitePermission({
          memberInvitePermission: s.room.member_invite_permission,
          allowMemberInvites: s.room.allow_member_invites,
        })
        : (supportsMemberInvites && s.room.kind === 'group' && s.room.allow_member_invites === true));
  }
  function localBot(actorId: string) {
    const actor = actors.find(a => a.id === actorId && a.kind === 'bot');
    return profiles.find(p => p.id === actor?.externalId);
  }
  const requestGroupCreation = <T>(body: unknown): Promise<T> => {
    const lifetime = deps.ownerLifetime?.();
    return api<T>('/conversations', 'POST', body, undefined, false, undefined, undefined, {
      acceptResponse: () => lifetime !== undefined && deps.ownerLifetime?.() === lifetime && config.isEndpointCurrent(),
    });
  };
  const uploadAvatarImage = async (image: { type: 'set'; data: Uint8Array; mimeType: string }, check?: () => void, signal?: AbortSignal) => {
    validateAvatarUpload(image, ({ buffer }) => {
      const decoded = nativeImage.createFromBuffer(Buffer.from(buffer));
      return decoded.isEmpty() ? null : decoded.getSize();
    });
    if (!current()) throw new Error('OWNER_CHANGED');
    check?.();
    const uploaded = await uploadPublicAsset({ fetchImpl: (input, init) => {
      check?.();
      return net.fetch(input, signal ? { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal } : init);
    },
      getBaseUrl: () => getClientEndpoint('ossApiBaseUrl'), getToken: () => current() ? getAccessToken() : null },
    { scene: 'avatar', contentType: image.mimeType, body: image.data });
    if (!current()) throw new Error('OWNER_CHANGED');
    if (!uploaded.ok) throw new Error('PROFILE_AVATAR_UPLOAD_FAILED');
    return uploaded.publicUrl;
  };
  const groupManagement = createChatGroupManagement({
    request: (route, method, body, ...rest) => route === '/conversations' && method === 'POST'
      ? requestGroupCreation(body) : api(route, method, body, ...rest), snapshot: groupSnapshot, recentSnapshot, cachedSnapshot: cachedRoomSnapshot, cachedMainMessageSeq, writeReadState,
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
      if (isUnreadGroupMentionForSelf(m, selfId, mentionReadIds)) mentioned = true;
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
    const isTopicMode = s.room.chat_mode === 'topic';
    const isStandaloneTopicRoot = isStandaloneGroupTopicRoot;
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
      } else if (!m.deleted && ((m.replyCount ?? 0) > 0 || (isTopicMode && isStandaloneTopicRoot(m)))) rootIds.add(m.id);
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
      const hasReplyHint = hasGroupThreadReplyHydrationHint({
        rootId,
        rootSeq: root?.seq,
        followedRootIds: followed,
        mentionRootIds,
        readSeqByRoot,
        priorityRootIds,
      });
      if (root && (root.replyCount ?? 0) === 0 && liveCount === 0 && !hasReplyHint && (!cached || (!cached.dirty && cached.summary.replyCount === 0))) return false;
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
      if (root && (root.replyCount ?? 0) === 0 && replies.length === 0 && !(isTopicMode && isStandaloneTopicRoot(root))) continue;
      if (!root && cached && cached.summary.replyCount === 0 && replies.length === 0 && !isTopicMode) continue;
      const unread = threadUnread(rootId, s.messages, reads, s.mentionReadIds);
      const canMerge = !!cached && !cached.dirty && !freshlyHydratedRoots.has(rootId);
      const ownerMembers = activeOwnerMembers(s.room, s.members);
      const rootView = root ? messageView(root, s.members, ownerMembers) : null;
      const rootPlainText = root ? (root.title?.trim() || threadPreviewText(root)) : '';
      const rootFallback = root && !rootPlainText ? describeBotGroupThreadRootFallback(root) : null;
      const rootResolved = !!root || (!!cached?.rootResolved && !cached.dirty);
      const rootAuthorBotId = rootView ? rootView.authorBotId : (cached?.summary.rootAuthorBotId ?? null);
      const liveRootMember = !rootView && rootAuthorBotId ? s.members.find(m => (localBot(m.id)?.id ?? m.id) === rootAuthorBotId) : undefined;
      const rootAuthorName = rootView?.authorName ?? (liveRootMember ? memberName(liveRootMember, ownerMembers) : cached?.summary.rootAuthorName ?? '');
      const rootCreatedAt = root ? Date.parse(root.createdAt) : cached?.summary.rootCreatedAt;
      const rootKind = root ? rootFallback?.kind : cached?.summary.rootKind;
      const last = replies[0], lastView = last ? messageView(last, s.members, ownerMembers) : null;
      const liveLastReply = last && lastView ? { authorName: lastView.authorName, text: threadPreviewText(last) || mediaNames(last), createdAt: lastView.createdAt } : null;
      const cachedLastReplyStale = !!cached?.summary.lastReply && !!deletedReplyTimes.get(rootId)?.has(cached.summary.lastReply.createdAt);
      const lastReply = canMerge && cached.summary.lastReply && !cachedLastReplyStale && (!liveLastReply || cached.summary.lastReply.createdAt > liveLastReply.createdAt) ? cached.summary.lastReply : liveLastReply;
      const participated = (root ? isSelfActivity(root) : false) || replies.some(isSelfActivity) || (canMerge && cached.summary.participated === true);
      const mentions = [...(root && root.origin !== 'system' ? [root] : []), ...replies]
        .filter(m => m.authorId !== selfId && m.mentions?.includes(selfId) && m.mentionAudience !== 'humans' && m.mentionAudience !== 'everyone')
        .sort(compareSeqDesc);
      const unreadMention = unread.mentioned && s.mentionReadIds?.length
        ? mentions.find(m => m.threadRootId === rootId && BigInt(m.seq) > (reads.get(rootId) ?? 0n) && !s.mentionReadIds?.includes(m.id))
        : undefined;
      const m0 = unreadMention ?? mentions[0], m0View = m0 ? messageView(m0, s.members, ownerMembers) : null;
      const liveMention = m0 && m0View ? { messageId: m0.id, authorName: m0View.authorName, text: threadPreviewText(m0) || mediaNames(m0), createdAt: m0View.createdAt } : null;
      const cachedMentionStale = !!cached?.summary.lastMention && (knownById.has(cached.summary.lastMention.messageId)
        || (unread.mentioned && s.mentionReadIds?.includes(cached.summary.lastMention.messageId)));
      const lastMention = canMerge && cached.summary.lastMention && !cachedMentionStale && (!liveMention || cached.summary.lastMention.createdAt > liveMention.createdAt) ? cached.summary.lastMention : liveMention;
      const liveResponders = dedupTake(replies, r => r.authorId, 3).map(r => { const v = messageView(r, s.members, ownerMembers); return { id: r.id, authorBotId: v.authorBotId, authorName: v.authorName }; });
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
      const summaryLocked = resolveGroupThreadSummaryLocked(root, cached?.summary.locked);
      const summary: BotGroupThreadSummary = {
        rootId, rootAuthorName, rootAuthorBotId,
        ...(summaryLocked !== undefined ? { locked: summaryLocked } : {}),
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
  const downloads = new Map<string, { value?: BotGroupAttachment; retryAt: number; generation: number; failures: number; cleanupRetries: number; imageCacheCleared?: boolean; permanent?: boolean; isCurrent?: () => boolean }>();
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
  function scheduleCleanupRetry(roomId: string, mediaId: string, fallbackName: string, entry: { retryAt: number; generation: number; failures: number; cleanupRetries: number; isCurrent?: () => boolean }) {
    const key = `${roomId}:${mediaId}`;
    const existing = attachmentCleanupRetries.get(key);
    if (existing) clearTimeout(existing);
    entry.cleanupRetries += 1;
    entry.retryAt = Infinity;
    entry.failures = 0;
    const timer = setTimeout(() => {
      attachmentCleanupRetries.delete(key);
      if (downloads.get(key) !== entry) return;
      if (!current()) {
        downloads.delete(key);
        return;
      }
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
      saveDisplayHistory(roomId, { ...cachedGroup, messages: patchedMessages });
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
    attachmentRefreshes.set(roomId, roomOperation.exit(() => setTimeout(() => {
      attachmentRefreshes.delete(roomId);
      const updates = pendingAttachmentUpdates.get(roomId) ?? new Map<string, BotGroupAttachment>();
      pendingAttachmentUpdates.delete(roomId);
      emitAttachments(roomId, updates);
    }, ATTACHMENT_REFRESH_COALESCE_MS)));
  }
  function ensureAttachmentDownload(roomId: string, mediaId: string, fallbackName: string, forceRetry = false, retriedStaleContext = false): BotGroupAttachment {
    const key = `${roomId}:${mediaId}`;
    let cached = downloads.get(key);
    if (cached && !cached.value && cached.retryAt === Infinity && cached.isCurrent && !cached.isCurrent()) {
      const pendingRetry = attachmentCleanupRetries.get(key);
      if (pendingRetry) {
        clearTimeout(pendingRetry);
        attachmentCleanupRetries.delete(key);
      }
      downloads.delete(key);
      cached = undefined;
    }
    const priorCleanupRetries = forceRetry || cached?.value?.category === 'image' ? 0 : (cached?.cleanupRetries ?? 0);
    if (cached && cached.generation !== media.cacheGeneration
      && (cached.value?.category === 'image' || (cached.imageCacheCleared && cached.cleanupRetries < MAX_ATTACHMENT_CLEANUP_RETRIES))
      && !attachmentCleanupRetries.has(key)) cached = undefined;
    if (forceRetry && cached && !cached.value && (cached.retryAt !== Infinity || attachmentCleanupRetries.has(key))) {
      cached = undefined;
    }
    if (!cached || (!cached.value && !cached.permanent && Date.now() >= cached.retryAt)) {
      if (!current()) return attachmentPlaceholder(mediaId, fallbackName, 'loading');
      const pendingRetry = attachmentCleanupRetries.get(key);
      if (pendingRetry) {
        clearTimeout(pendingRetry);
        attachmentCleanupRetries.delete(key);
      }
      const priorFailures = forceRetry ? 0 : (cached?.failures ?? 0);
      const operation = roomOperation.getStore();
      const isCurrent = operation ? () => roomOperation.run(operation, current) : ownerCurrent;
      cached = { retryAt: Infinity, generation: media.cacheGeneration, failures: priorFailures, cleanupRetries: priorCleanupRetries, isCurrent };
      downloads.set(key, cached);
      const entry = cached;
      void media.download(roomId, mediaId, forceRetry ? { forceRetry: true } : undefined).then(value => {
        if (downloads.get(key) !== entry) return;
        if (!current()) {
          downloads.delete(key);
          return;
        }
        if (value.category === 'image' && entry.generation !== media.cacheGeneration) {
          if (entry.cleanupRetries < MAX_ATTACHMENT_CLEANUP_RETRIES) {
            scheduleCleanupRetry(roomId, mediaId, fallbackName, entry);
            attachmentsChanged(roomId, attachmentPlaceholder(mediaId, fallbackName, 'loading'));
          } else {
            entry.isCurrent = undefined;
            entry.failures += 1;
            entry.retryAt = Date.now() + attachmentRetryDelayMs(new Error('REMOTE_MEDIA_CACHE_CLEARED'), entry.failures);
            attachmentsChanged(roomId, attachmentPlaceholder(mediaId, fallbackName, 'unavailable'));
          }
        } else {
          entry.isCurrent = undefined;
          entry.value = value;
          entry.failures = 0;
          entry.cleanupRetries = 0;
          attachmentsChanged(roomId, value);
        }
      }).catch(error => {
        if (downloads.get(key) !== entry) return;
        if (!current()) {
          downloads.delete(key);
          return;
        }
        if (!retriedStaleContext && error instanceof Error && error.message === 'OWNER_CHANGED') {
          downloads.delete(key);
          ensureAttachmentDownload(roomId, mediaId, fallbackName, forceRetry, true);
          return;
        }
        entry.imageCacheCleared = error instanceof Error && error.message === 'REMOTE_MEDIA_CACHE_CLEARED';
        if (entry.imageCacheCleared && entry.generation !== media.cacheGeneration && entry.cleanupRetries < MAX_ATTACHMENT_CLEANUP_RETRIES) {
          scheduleCleanupRetry(roomId, mediaId, fallbackName, entry);
          attachmentsChanged(roomId, attachmentPlaceholder(mediaId, fallbackName, 'loading'));
          return;
        }
        entry.isCurrent = undefined;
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
    shownShares: Array<{ id: string; messageId: string; threadRootId: string; sharerId?: string }> = [], snapshotComplete?: boolean,
    ownerMembers: readonly Member[] = members) {
    const version = threads.version(roomId);
    const previews = withPreviews ? threads.previews(roomId, page, snapshot, snapshotComplete) : new Map<string, { replies: Message[]; responders: Message[] }>();
    const sources = threads.sources(roomId, [...page.flatMap(m => readBotGroupThreadShareCard(m)?.messageId ?? []),
      ...shownShares.map(share => share.messageId)], [...snapshot, ...page]);
    const shareable = [...sources.values()].filter((m): m is Message => !!m && isShareableThreadReply(m));
    const sourceViews = new Map((await messageViews(roomId, shareable, members, ownerMembers)).map(view => [view.id, view]));
    const shareView = (card: { messageId: string; threadRootId: string }, sharerId?: string) =>
      projectThreadShare(card, sources, sourceViews, sharerId, version);
    const byId = new Map(page.map(m => [m.id, m]));
    for (const view of views) {
      const message = byId.get(view.id);
      if (!message) continue;
      const preview = previews.get(message.id);
      const replies = preview?.replies.flatMap(reply => {
        const replyView = messageView(reply, members, ownerMembers);
        return replyView.kind === 'message' ? [{ id: reply.id, authorKind: replyView.authorKind, authorBotId: replyView.authorBotId,
          authorName: replyView.authorName, isSelf: replyView.isSelf, text: threadPreviewText(reply),
          attachments: threadPreviewAttachments(reply, attachmentName), createdAt: replyView.createdAt }] : [];
      });
      if (replies?.length) view.threadPreview = { replies, responders: preview!.responders.flatMap(reply => {
        const author = messageView(reply, members, ownerMembers);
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
    const ownerMembers = activeOwnerMembers(snapshot.room, snapshot.members);
    const views = await messageViews(roomId, shownMessages(messages, snapshot.members, assistantDeviceId), snapshot.members, ownerMembers, assistantDeviceId);
    markReadByOthers(views, readPositions(roomId, snapshot, messages));
    await decorateThreads(roomId, views, messages, [...known, ...snapshot.messages], snapshot.members, false, [], undefined, ownerMembers);
    if (!current() || cache?.generation(roomId) !== snapshot.cacheGeneration || threads.version(roomId) !== threadVersion) return;
    deps.onChanged?.({ groupId: roomId, change: 'messages', messages: views, historyRevision: snapshot.cacheGeneration }, scope);
  }
  async function writeReadState<T = unknown>(roomId: string, data: Record<string, unknown>): Promise<T> {
    const ordinaryRead = data.following === undefined && data.muted === undefined && data.markedUnread === undefined
      && data.notificationMode === undefined && typeof data.readSeq === 'string' && /^\d{1,30}$/.test(data.readSeq);
    if (ordinaryRead) {
      const threadRootId = typeof data.threadRootId === 'string' && data.threadRootId ? data.threadRootId : null;
      const readSeq = data.readSeq as string;
      checkRoomAccess(true, roomId);
      const advanced = optimisticReads.advance(roomId, threadRootId, readSeq);
      if (advanced) {
        const key = JSON.stringify([roomId, threadRootId]);
        const operation = roomOperation.getStore();
        if (operation) {
          if (readAuthorities.size >= 512) {
            for (const [id, saved] of readAuthorities) {
              if (optimisticReads.effectiveReadSeq(saved.room, saved.thread) !== saved.seq) readAuthorities.delete(id);
            }
          }
          readAuthorities.set(key, { operation, room: roomId, thread: threadRootId, seq: readSeq });
        } else readAuthorities.delete(key);
      }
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
    const { before, newest, advanced } = threadReadAdvance(reads, root, newestFirst);
    if (advanced) {
      try {
        await writeReadState(roomId, { operationId: randomUUID(), threadRootId: root.id, readSeq: String(newest) });
      } catch (error) {
        deps.log?.warn('Chat thread read not recorded', { groupId: roomId, ...chatErrorDiagnostic(error) });
      }
    }
    return Number(before);
  }
  async function threadFollowing(roomId: string, rootId: string): Promise<boolean | undefined> {
    const s = await recentSnapshot(roomId);
    if (!s.reads) return undefined;
    const read = s.reads.find(entry => entry.thread_key === rootId);
    return read?.following === true;
  }
  function hiddenNoticePageBoundary(page: readonly Message[], visibleCount: number) {
    if (page.length === visibleCount) return {};
    const sequences = page.map(message => Number(message.seq));
    return { pageOldestSequence: Math.min(...sequences), pageNewestSequence: Math.max(...sequences) };
  }
  const syncAttachment = (room: string, mediaId: string, name: string) => {
    const entry = downloads.get(`${room}:${mediaId}`);
    return (entry?.generation === media.cacheGeneration && entry.value) || attachmentPlaceholder(mediaId, name, 'loading');
  };
  async function threadDetail(input: Parameters<ChatServerApi['thread']>[0], attempt = 0): Promise<{
    root: BotGroupMessageView; replies: BotGroupMessageView[]; hasMore: boolean; pageOldestSequence?: number; pageNewestSequence?: number; historyRevision?: string;
    messageUpdates?: BotGroupMessageView[]; executionFailures: BotGroupExecutionFailureView[]; readBefore?: number; following?: boolean;
  }> {
    const i = threadInput.parse(input);
    const query = new URLSearchParams({ threadRootId: i.rootId, limit: '50' });
    if (i.before) query.set('before', String(i.before));
    if (i.cacheOnly) {
      const roomId = resolvedGroups.get(i.groupId) ?? upgradedGroups.get(i.groupId) ?? i.groupId;
      if (threadRevocations.get(roomId)?.clearing) throw new Error('NOT_FOUND');
      const loaded = histories.get(selfId)?.cachedThread<Snapshot, Message>(roomId, i.rootId, query);
      if (!loaded || !isGroupRoom(loaded.snapshot.room) || (loaded.snapshot.room.state && loaded.snapshot.room.state !== 'joined')
        || loaded.snapshot.members.some(member => member.id === selfId && member.state !== 'joined')) throw new Error('NOT_FOUND');
      const s = withOptimisticReads(roomId, loaded.snapshot);
      const deviceId = s.room.assistant_device_id ?? null;
      const ownerMembers = activeOwnerMembers(s.room, s.members);
      const rootViews = messageViews(roomId, [loaded.root], s.members, ownerMembers, deviceId, syncAttachment);
      if (!rootViews[0]) throw new Error('NOT_FOUND');
      const replies = messageViews(roomId, shownMessages([...loaded.page].reverse(), s.members, deviceId), s.members, ownerMembers, deviceId, syncAttachment);
      const positions = readPositions(roomId, s, [loaded.root, ...loaded.page]);
      for (const views of [rootViews, replies]) markReadByOthers(views, positions);
      const failureSourceIds = [...(i.sourceMessageIds ?? []), loaded.root.id, ...loaded.page.map(m => m.id)];
      const executionFailures = isInactiveRoom(s.room) ? [] : threadFailures.peek(roomId, s.cacheGeneration, failureSourceIds) ?? [];
      const following = i.before ? undefined : s.reads ? s.reads.find(read => read.thread_key === loaded.root.id)?.following === true : undefined;
      return { root: rootViews[0], executionFailures, replies, hasMore: loaded.page.length === 50,
        ...hiddenNoticePageBoundary(loaded.page, replies.length),
        historyRevision: s.cacheGeneration, ...(following !== undefined ? { following } : {}) };
    }
    i.groupId = await resolveGroup(i.groupId);
    const membershipAtOpen = revokedAt.get(i.groupId);
    const revocationAtOpen = threadRevocations.get(i.groupId);
    const assertThreadReadable = () => {
      if (!ownerCurrent()) throw new Error('OWNER_CHANGED');
      if (revokedAt.get(i.groupId) !== membershipAtOpen || threadRevocations.get(i.groupId) !== revocationAtOpen
        || revocationAtOpen?.clearing) throw new Error('NOT_MEMBER');
      checkRoomAccess(false, i.groupId);
    };
    await ensureRegistered();
    const cache = writableHistory(i.groupId);
    if (cache && !i.before && othersRead.stale(i.groupId, OTHERS_READ_RECHECK_MS)) cache.invalidate(i.groupId, true);
    let bypassQueue = false;
    try {
      let s: Snapshot;
      let revision: string | undefined;
      let members: Member[];
      let root: Message;
      let page: Message[];
      let projection: { generation: string; messages: Message[] } | undefined;
      const prepareRoom = (snapshot: Snapshot) => {
        assertThreadReadable();
        if (cache && canWriteRoom(i.groupId)) optimisticReads.reconcileReads(i.groupId, snapshot.reads);
        fenceReceipts(snapshot);
        if (!isGroupRoom(snapshot.room)) throw new Error('NOT_A_GROUP');
        if (canWriteRoom(i.groupId)) verifiedGroups.add(i.groupId);
        deliverNonLiveSnapshotMessages(i.groupId, snapshot);
        roomSubscriptions.noteSnapshot(i.groupId, snapshot);
        if (!isInactiveRoom(snapshot.room)) subscribe(i.groupId, snapshot.cursor, { opened: true });
        else stopFollowingInactiveRoom(i.groupId, Boolean(snapshot.room.dissolved_at));
      };
      if (cache && !i.before && !i.sourceMessageIds?.length) {
        bypassQueue = !(await cache.waitForIdle(i.groupId, THREAD_OPEN_QUEUE_WAIT_MS));
      }
      assertThreadReadable();
      if (cache && bypassQueue) {
        if (Date.now() >= nextThreadQueueLogAt) {
          nextThreadQueueLogAt = Date.now() + 30_000;
          deps.log?.info?.('Chat thread read bypassed busy history queue', { waitMs: THREAD_OPEN_QUEUE_WAIT_MS });
        }
        revision = cache.generation(i.groupId);
        const loaded = await readThreadOutsideHistory(api, i.groupId, i.rootId, query, selfId);
        s = loaded.snapshot;
        prepareRoom(s);
        members = s.members;
        root = loaded.root;
        page = loaded.page;
      } else if (cache) {
        const loaded = await cache.thread<Snapshot, Message>(i.groupId, i.rootId, query, i.sourceMessageIds ?? [], prepareRoom);
        s = loaded.snapshot;
        revision = loaded.snapshot.cacheGeneration;
        members = s.members;
        root = loaded.root;
        page = loaded.page;
        projection = loaded.projection;
      } else {
        s = await groupSnapshot(i.groupId);
        prepareRoom(s);
        const membersRead = api<Member[]>(`/conversations/${i.groupId}/members`);
        const rootRead = api<Message>(`/conversations/${i.groupId}/messages/${i.rootId}`);
        const pageRead = api<Message[]>(`/conversations/${i.groupId}/messages?${query}`);
        for (const read of [rootRead, pageRead]) read.catch(() => undefined);
        members = await membersRead;
        root = await rootRead;
        page = await pageRead;
      }
      const inactive = isInactiveRoom(s.room);
      const pageIds = new Set(page.map(m => m.id));
      const failureSourceIds = [...(i.sourceMessageIds ?? []), root.id, ...page.map(m => m.id)];
      const ownerMembers = activeOwnerMembers(s.room, members);
      const executionFailuresRead = inactive ? Promise.resolve([] as BotGroupExecutionFailureView[]) : threadFailures.read(
        i.groupId, revision, failureSourceIds, missingIds => failureSnapshot(i.groupId, members, [...missingIds], undefined, undefined, true, member => memberName(member, ownerMembers)),
      );
      executionFailuresRead.catch(() => undefined);
      const rootViews = await messageViews(i.groupId, [root], members, ownerMembers, s.room.assistant_device_id ?? null);
      await decorateThreads(i.groupId, rootViews, [root], page, members, false, [], undefined, ownerMembers);
      const replies = await messageViews(i.groupId, shownMessages([...page].reverse(), members, s.room.assistant_device_id ?? null), members, ownerMembers, s.room.assistant_device_id ?? null);
      const olderProjection = projection ? projection.messages.filter(m => m.threadRootId === i.rootId && !pageIds.has(m.id)) : undefined;
      const messageUpdates = olderProjection ? (olderProjection.length ? await messageViews(i.groupId, shownMessages(olderProjection, members, s.room.assistant_device_id ?? null), members, ownerMembers, s.room.assistant_device_id ?? null) : []) : undefined;
      const executionFailures = await executionFailuresRead;
      const positions = readPositions(i.groupId, s, [root, ...page, ...(olderProjection ?? [])]);
      for (const views of [rootViews, replies, messageUpdates ?? []]) markReadByOthers(views, positions);
      const retry = () => {
        if (attempt >= 2) throw new Error('CHAT_HISTORY_CHANGED');
        return threadDetail(input, attempt + 1);
      };
      assertThreadReadable();
      if (cache && cache.generation(i.groupId) !== revision) return retry();
      const following = i.before ? undefined : cache
        ? s.reads ? s.reads.find(read => read.thread_key === root.id)?.following === true : undefined
        : await threadFollowing(i.groupId, root.id);
      const readBefore = i.markRead && !i.before ? await markThreadRead(i.groupId, root, page, cache ? s : undefined) : undefined;
      assertThreadReadable();
      if (cache && cache.generation(i.groupId) !== revision) return retry();
      if (bypassQueue) cache?.invalidate(i.groupId);
      return { root: rootViews[0]!, executionFailures, replies, hasMore: page.length === 50,
        ...hiddenNoticePageBoundary(page, replies.length),
        ...(revision ? { historyRevision: revision, messageUpdates } : {}),
        ...(readBefore !== undefined ? { readBefore } : {}), ...(following !== undefined ? { following } : {}) };
    } catch (error) {
      if (error instanceof ChatResponseError && [403, 404].includes(error.status) && error.message !== 'MESSAGE_NOT_FOUND' && canWriteRoom(i.groupId)) {
        let revocation = threadRevocations.get(i.groupId);
        if (!revocation?.clearing) {
          revocation = {};
          const recorded = revocation;
          threadRevocations.set(i.groupId, recorded);
          if (cache) recorded.clearing = cache.clear(i.groupId).catch(() => undefined).finally(() => { recorded.clearing = undefined; });
        }
        if (!bypassQueue) await revocation.clearing;
        threadFailures.forget(i.groupId);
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
    const ownerMembers = activeOwnerMembers(snapshot.room, snapshot.members);
    const projected = messageViews(roomId, snapshot.messages, snapshot.members, ownerMembers, deviceId, syncAttachment);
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
    readAssistantSessionIds: (id: string) => string[] = assistantSessionIdsForRoom, listHead?: string): Promise<BotGroupDetail> {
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
    const useHistory = Boolean(deps.chatHistoryStore && canWriteRoom(roomId));
    const detailHistory = () => (useHistory ? writableHistory(roomId) : undefined);
    if (!direct && !summaryOnly && othersRead.stale(roomId, OTHERS_READ_RECHECK_MS)) detailHistory()?.invalidate(roomId, true);
    let cacheGeneration: string | undefined;
    const snapshotRead = useHistory ? (async () => {
      await ensureRegistered();
      const roomCache = detailHistory();
      if (!roomCache) return direct ? directSnapshot(roomId) : groupSnapshot(roomId, !summaryOnly);
      const value = summaryOnly
        ? await roomCache.metadataSnapshot<Snapshot>(roomId, listHead)
        : await roomCache.snapshot<Snapshot>(roomId);
      if (canWriteRoom(roomId)) optimisticReads.reconcileReads(roomId, value.reads);
      cacheGeneration = value.cacheGeneration;
      if (direct ? value.room.kind !== 'direct' : !isGroupRoom(value.room)) throw new Error('NOT_A_GROUP');
      if (!direct && canWriteRoom(roomId)) verifiedGroups.add(roomId);
      fenceReceipts(value);
      deliverNonLiveSnapshotMessages(roomId, value);
      roomSubscriptions.noteSnapshot(roomId, value);
      if (!isInactiveRoom(value.room)) subscribe(roomId, value.cursor, !summaryOnly ? { opened: true } : undefined);
      else stopFollowingInactiveRoom(roomId, Boolean(value.room.dissolved_at));
      return value;
    })() : direct ? directSnapshot(roomId) : groupSnapshot(roomId, !summaryOnly);
    const initialSnapshot = (!rooms.has(roomId) || Date.now() < snapshotRetryAt) ? await snapshotRead : undefined;
    const knownInactive = Boolean(initialSnapshot && isInactiveRoom(initialSnapshot.room));
    const latestPage = !o.beforeSequence && o.afterSequence === undefined;
    const loadThreadIndex = !direct && !summaryOnly && latestPage && canWriteRoom(roomId);
    const threadIndexRead = loadThreadIndex ? threadIndexCache.load(roomId) : Promise.resolve(null);
    const previous = !direct && !summaryOnly ? incompleteDetails.get(roomId) : undefined;
    const readMessages = () => detailHistory()?.page<Message>(roomId, query) ?? readChatMessages(api, roomId, query);
    const messagesRead = summaryOnly || previous?.page ? undefined : readMessages();
    const request = summaryOnly ? backgroundApi : api;
    const readExecutions = () => request<RoomExecution[]>(`/conversations/${roomId}/executions`);
    const executionsRead = direct || summaryOnly || previous || knownInactive ? undefined : readExecutions();
    for (const read of [messagesRead, executionsRead]) read?.catch(() => undefined);
    const rawSnapshot = initialSnapshot ?? await snapshotRead;
    const s = shownSnapshot(rawSnapshot);
    if (optimisticReads.hasPending(roomId)) void flushOptimisticReads(roomId);
    const inactive = isInactiveRoom(s.room);
    if (!direct && s.room.archived === false && !s.room.dissolved_at && detailIsCurrent() && canWriteRoom(roomId)) {
      resumeUnarchivedUpgrade(roomId);
    }
    fenceReceipts(s);
    const revision = JSON.stringify([attentionConnection, attentionGeneration, s.cursor, cacheGeneration]);
    const savedPage = previous?.revision === revision && previous.page?.query === query.toString() ? previous.page : undefined;
    const fullPage = summaryOnly ? rawSnapshot.messages : savedPage?.messages ?? await (messagesRead ?? readMessages());
    const page = shownMessages(fullPage, s.members, s.room.assistant_device_id ?? null);
    if (!summaryOnly) prefetchMessageMedia(roomId, page);
    const ownerMembers = direct ? [] : activeOwnerMembers(s.room, s.members);
    const cachedSummaryMetadata = summaryOnly && !direct && !inactive ? summaryMetadataCache.get(roomId) : undefined;
    const reuseSummaryMetadata = cachedSummaryMetadata?.revision === revision ? cachedSummaryMetadata : undefined;
    const metadata: DetailMetadata | undefined = direct || (summaryOnly && reuseSummaryMetadata) ? undefined
      : previous?.revision === revision ? previous
      : { revision, executions: { retryAt: previous?.executions.retryAt }, failures: { retryAt: previous?.failures.retryAt }, plans: { retryAt: previous?.plans.retryAt } };
    if (metadata && inactive) {
      metadata.executions = {};
      metadata.failures = {};
    }
    const executionsPromise = direct || inactive
      ? Promise.resolve([] as RoomExecution[])
      : summaryOnly
        ? reuseSummaryMetadata
          ? Promise.resolve(reuseSummaryMetadata.executions)
          : readDetailMetadata(metadata?.executions, roomId, () => request<RoomExecution[]>(`/conversations/${roomId}/executions`))
        : readDetailMetadata(metadata?.executions, roomId, () => executionsRead ?? readExecutions());
    executionsPromise.catch(() => undefined);
    const sourceIds = [...new Set([...(o.sourceMessageIds ?? []), ...page.map(m => m.id)])];
    const executionFailuresRead = summaryOnly || direct || inactive ? Promise.resolve(undefined)
      : readDetailMetadata(metadata?.failures, sourceIds.join(','),
        () => failureSnapshot(roomId, s.members, sourceIds, () => executionsPromise, () => { if (metadata?.executions.retryAt) metadata.failures.key = undefined; }, true, member => memberName(member, ownerMembers)));
    executionFailuresRead.catch(() => undefined);
    const executions = await executionsPromise;
    const ids = [...new Set([
      ...page.flatMap(m => m.content.flatMap(b => b.namespace === 'cindy.plan' && typeof b.data?.planId === 'string' ? [id.parse(b.data.planId)] : [])),
      ...executions.flatMap(e => e.status === 'failed' && e.plan_id ? [id.parse(e.plan_id)] : []),
    ])];
    const planRoute = `/conversations/${roomId}/plans${ids.length ? `?ids=${ids.join(',')}` : ''}`;
    if (metadata && inactive && ids.length === 0) metadata.plans = {};
    const plansRead = direct || (inactive && ids.length === 0)
      ? Promise.resolve([] as ServerPlan[])
      : summaryOnly
        ? reuseSummaryMetadata
          ? Promise.resolve(reuseSummaryMetadata.plans)
          : readDetailMetadata(metadata?.plans, planRoute, () => request<ServerPlan[]>(planRoute))
        : readDetailMetadata(metadata?.plans, planRoute, () => request<ServerPlan[]>(planRoute));
    plansRead.catch(() => undefined);
    const executionFailures = await executionFailuresRead;
    const serverPlans = await plansRead;
    const metadataRetryAt = Math.max(metadata?.executions.retryAt ?? 0, metadata?.failures.retryAt ?? 0, metadata?.plans.retryAt ?? 0);
    if (metadata && detailIsCurrent() && canWriteRoom(roomId)) {
      if (metadataRetryAt) {
        if (!summaryOnly && !deps.chatHistoryStore && s.cursor) metadata.page = { query: query.toString(), messages: fullPage };
        incompleteDetails.set(roomId, metadata);
        if (incompleteDetails.size > 32) incompleteDetails.delete(incompleteDetails.keys().next().value!);
      } else {
        if (incompleteDetails.get(roomId) === previous) incompleteDetails.delete(roomId);
        if (summaryOnly && !inactive) {
          summaryMetadataCache.set(roomId, { revision, executions, plans: serverPlans });
          if (summaryMetadataCache.size > 64) summaryMetadataCache.delete(summaryMetadataCache.keys().next().value!);
        }
      }
    }
    const workspace = workspaces().read(roomId, { repair: canWriteRoom(roomId) });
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
        const source = await (detailHistory()?.message<Message>(roomId, e.source_message_id) ?? readMessage(roomId, e.source_message_id)).catch(error => {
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
      const threadRootId = botGroupExecutionThreadScope(s.room.chat_mode, e, source);
      const speaker: BotGroupSpeaker = { botId: localBot(e.bot_id)?.id ?? e.bot_id, sessionId: run?.sessionId || null,
        ...(run?.accepted ? { inputClientId: run.clientId } : {}),
        executionId: e.id, sourceMessageId: e.source_message_id, isSelfRequested: e.requester_id === selfId,
        ...speakerRequesterName(e.bot_id, e.requester_id),
        ...(threadRootId !== undefined ? { threadRootId } : {}),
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
    const pageIds = new Set(page.map(m => m.id));
    const olderSourceIds = (o.sourceMessageIds ?? []).filter(sourceId => !pageIds.has(sourceId));
    const projection = !summaryOnly && olderSourceIds.length ? await detailHistory()?.projection<Message>(roomId, olderSourceIds) : undefined;
    const messageUpdates = projection ? await messageViews(roomId, shownMessages(projection.messages, s.members, s.room.assistant_device_id ?? null), s.members, ownerMembers, s.room.assistant_device_id ?? null) : undefined;
    const positions = readPositions(roomId, s, [...page, ...(projection?.messages ?? [])]);
    for (const views of [messages, messageUpdates ?? []]) markReadByOthers(views, positions);
    const shares = summaryOnly || direct ? undefined : await decorateThreads(roomId, [...messages, ...(messageUpdates ?? [])],
      [...page, ...(projection?.messages ?? [])], s.messages, s.members, true, o.shownShares, rawSnapshot.messages.length < THREAD_BACKFILL_PAGE_SIZE, ownerMembers);
    const loadedThreadIndex = await threadIndexRead;
    let mainChat: readonly Message[] = [];
    const latestMainPage = !summaryOnly && latestPage;
    const hasPreviewInPage = !direct && latestMainPage && !!botGroupListMessage(page);
    if (!direct && latestMainPage && (hasPreviewInPage || fullPage.length < (o.limit ?? 100))) {
      mainChat = fullPage;
    } else if (!direct) {
      const row = await mainChatForRow(roomId, s, cacheGeneration, () => readBotGroupListMessagePage(
        query => detailHistory()?.page<Message>(roomId, query) ?? readChatMessages(backgroundApi, roomId, query),
      ));
      mainChat = latestMainPage ? [...fullPage, ...row] : row;
    }
    if (cacheGeneration && history()?.generation(roomId) !== cacheGeneration) {
      if (attempt >= 2) throw new Error('CHAT_HISTORY_CHANGED');
      return detail(roomId, options, summaryOnly, attempt + 1, readAssistantSessionIds, listHead);
    }
    if (hasPreviewInPage && rowMainChat.has(roomId) && canWriteRoom(roomId)) {
      rowMainChat.set(roomId, { historyGeneration: cacheGeneration, page: Promise.resolve(fullPage) });
    }
    const threadShareUpdates = shares?.updates;
    if (detailIsCurrent()) publishGroupAttention(s);
    const readSnapshot = withOptimisticReads(roomId, s);
    const reads = threadReads(s);
    if (reads) for (const view of [...messages, ...(messageUpdates ?? [])]) if (!view.threadRootId && (view.replyCount ?? 0) > 0) view.threadUnread = threadUnread(view.id, s.messages, reads, s.mentionReadIds);
    const threadWritable = loadThreadIndex && canWriteRoom(roomId) && (!deps.chatHistoryStore || !!cacheGeneration);
    const prevThreadRevision = threadIndexRevisions.get(roomId);
    const historyRevisionChanged = !!cacheGeneration && !!prevThreadRevision && prevThreadRevision !== cacheGeneration;
    const cachedRevisionMismatch = !!loadedThreadIndex && (loadedThreadIndex.historyRevision ?? undefined) !== cacheGeneration;
    if (threadWritable && (historyRevisionChanged || cachedRevisionMismatch)) {
      forgetRoomThreadIndex(roomId);
    }
    if (cacheGeneration && threadWritable) threadIndexRevisions.set(roomId, cacheGeneration);
    const cachedThreadIndex = historyRevisionChanged || cachedRevisionMismatch ? null : loadedThreadIndex;
    const hydrateHistorical = !direct && !summaryOnly && !supportsGroupThreadIndex && o.includeHistoricalThreads === true;
    if (hydrateHistorical && latestPage && threadWritable) startThreadHistoryBackfill(roomId, s, rawSnapshot.messages, fullPage, cachedThreadIndex);
    const threadResult = reads && !direct
      ? threadSummaries(roomId, s, page, rawSnapshot.messages, fullPage, reads, hydrateHistorical, cachedThreadIndex, !summaryOnly && latestPage && threadWritable, cacheGeneration)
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
    const planById = new Map(serverPlans.map(plan => [plan.id, plan]));
    const memberById = new Map(s.members.map(member => [member.id, { assistant: isAssistant(member), isOwned: member.ownerActorId === selfId }]));
    const teammateActivity = teammateChatActivity({
      executions: executions.filter(e => !isBotGroupAssistantWaitPrivate(waitInput(e), selfId)),
      plans: serverPlans,
      planning: !!deciding,
      archived: s.room.archived,
      lastMessageAt: projected.lastMessage?.createdAt ?? 0,
      selfId,
      isRelevantInteraction: row => isRelevantBotGroupInteraction(row, {
        selfId,
        member: row.bot_id ? memberById.get(row.bot_id) : undefined,
        planCreatorId: row.plan_id ? planById.get(row.plan_id)?.creator_id : undefined,
      }),
    });
    const enrichedExecutionFailures = executionFailures?.map(failure => {
      const planCreatorId = failure.planId ? planById.get(failure.planId)?.creator_id : undefined;
      return planCreatorId ? { ...failure, planCreatorId } : failure;
    });
    const detailHistoryRevision = projection?.generation ?? (!summaryOnly ? cacheGeneration : undefined);
    const assistantIds = !direct ? readAssistantSessionIds(roomId) : [];
    return { ...(!direct && boundAssistantDevice && assistantComputers?.length ? { assistantComputers, assistantDeviceId: s.room.assistant_device_id ?? null, ...(selfDeviceId ? { assistantSelfDeviceId: selfDeviceId } : {}) } : {}), ...projected, ...(assistantIds.length ? { assistantSessionIds: assistantIds } : {}), reactionRevision: reactionRevisions.get(roomId)?.room ?? runtimeReactionRevision, reactionRevisions: { ...reactionRevisions.get(roomId)?.messages }, migrationPending: [...upgradeErrors.keys()].some(source => upgradedGroups.get(source) === roomId), canStopAll: false, supportsOwnedStop: true, ...(!direct && singleSpeaker ? { singleSpeaker: true, ...(!independentReplies ? { supportsDivision: true } : {}) } : {}),
      teammateActivity,
      projectDir: folder.dir, ...(folder.dir && folder.auto ? { projectDirAuto: true } : {}),
      ...(!direct && supportsGroupThreadIndex ? { supportsGroupThreadIndex: true } : {}),
      ...(!direct && supportsGroupProject ? { supportsGroupProject: true, project: readGroupRepository(s.room.project), ...(supportsGroupProjectGit ? { supportsGroupProjectGit: true } : {}) } : {}),
      ...(singleSpeaker ? { autoContinue: workspace?.autoContinue === true } : {}), speakingBotIds: speakers.map(s => s.botId), planningBotId: planning.get(roomId)?.botId ?? null, openPlan: open ? { id: open.id, status: open.status, currentStep: open.currentStep, stepCount: open.steps.length, currentBotName: open.steps[open.currentStep ?? 0]?.botName ?? null, currentStepStatus: open.steps[open.currentStep ?? 0]?.status ?? null, ...(open.kind ? { kind: open.kind } : {}) } : null,
      ...(metadataRetryAt ? { metadataRetryAt } : {}),
      messages, ...(!summaryOnly ? hiddenNoticePageBoundary(fullPage, page.length) : {}), ...(detailHistoryRevision ? { historyRevision: detailHistoryRevision, messageUpdates: messageUpdates ?? [] } : {}), executionFailures: enrichedExecutionFailures, ...(threadShareUpdates && Object.keys(threadShareUpdates).length ? { threadShareUpdates } : {}),
      ...(shares ? { threadShareVersion: shares.version } : {}), ...(threadList ? { threads: threadList } : {}), ...(threadsSyncing ? { threadsSyncing: true } : {}), ...(threadsReady ? { threadsReady: true } : {}),
      ...(!direct && readSnapshot.reads ? { threadReadSignature: botGroupThreadReadSignature(readSnapshot.reads, readSnapshot.mentionReadIds) } : {}),
      ...(!direct ? (() => { const sig = botGroupThreadMutationSignature(s.historicalMutationCursor, s.deletedRootIds, s.historicalTailCursor); return sig ? { threadMutationSignature: sig } : {}; })() : {}),
      ...(!summaryOnly ? groupProjection.readPosition(readSnapshot) : {}), ...(o.afterSequence !== undefined ? { forwardCursor: fullPage.length === (o.limit ?? 100)
        ? fullPage.map(message => String(message.seq)).filter(seq => /^\d+$/.test(seq))
          .reduce<string | null>((newest, seq) => newest === null || BigInt(seq) > BigInt(newest) ? seq : newest, null)
        : null } : {}),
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
    preloadJournalRooms: true,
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
  const executionPorts = desktopChatExecutionPorts(deps, config.baseUrl, () => selfId, cacheCurrent);
  function createAssistantSessionIdsLookup(getRevision?: () => number): (roomId: string) => string[] {
    if (!current()) return () => [];
    let cardsLoaded = false;
    let cachedCards: ReturnType<typeof executionPorts.taskCardStore> | undefined;
    const taskCards = () => {
      if (!cardsLoaded) {
        cardsLoaded = true;
        cachedCards = executionPorts.taskCardStore();
      }
      return cachedCards;
    };
    const lookup = createGroupAssistantSessionIdsLookup({
      assistantActorId,
      selfDeviceId,
      isLocalBot: (botId) => Boolean(localBot(botId)),
      readAssistantSessions: () => executionPorts.assistantSessionStore().read(),
      readTaskCards: () => taskCards()?.read() ?? {},
      readPendingCards: () => taskCards()?.readPendingCards() ?? {},
      readPrivateOpeners: () => taskCards()?.readPrivateOpeners() ?? {},
      getRevision,
    });
    return (roomId: string) => (current() ? lookup(roomId) : []);
  }
  function assistantSessionIdsForRoom(roomId: string): string[] {
    return createAssistantSessionIdsLookup()(roomId);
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
    hasPlanning,
    replacePlanIntent, projection: groupProjection, workspaces, projectFolders, media,
  });
  const { actPlan, autoContinuePlans, claimable, failureSnapshot, markStartedHere, mayStopWork, readMessage, startedHere } = executionCore;
  isRoomRunningTask = roomId => autoContinueRooms.has(roomId) || planning.has(roomId) || executionCore.activeRooms().has(roomId);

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
    ].map(id => ({ ...executionCore.workStatus(id), probeWhileBusy: id === assistantActorId })),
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
    unnoticed: actorId => {
      const cache = history();
      for (const roomId of rooms.keys()) {
        const s = cache?.committedSnapshot<Snapshot>(roomId);
        if (!s || cache?.metadataStale(roomId) || (!!selfDeviceId && s.room.assistant_device_id === selfDeviceId))
          executionCore.noteRoomWork(actorId, roomId);
      }
    },
    accept: execution => {
      executionCore.acceptClaim(execution);
      roomSubscriptions.reconcile();
    },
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
    if (connected && selfId && !nonLivePollInFlight && Date.now() - lastNonLivePollAt >= NON_LIVE_ROOM_POLL_MS) {
      const candidates = roomSubscriptions.nonLivePollingCandidates();
      if (candidates.length) {
        lastNonLivePollAt = Date.now();
        nonLivePollInFlight = true;
        void pollNonLiveRooms(candidates).finally(() => { nonLivePollInFlight = false; });
      }
    }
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
  async function resolveReply(roomId: string, mentions: BotGroupMention, rootId: string, room: Room | undefined, quoteId?: string, skipRootAuthorInference?: boolean) {
    if (quoteId) {
      const roster = api<Member[]>(`/conversations/${roomId}/members`);
      const [members, quote] = await Promise.all([roster, quoteSnapshot(roomId, quoteId, roster, false, rootId)]);
      return { quote, recipients: resolveMentions(members, withReplyRecipient(members, mentions, quote.recipientActorId)) };
    }
    const inferRootAuthor = !skipRootAuthorInference && namesNobody(mentions);
    if (inferRootAuthor && room?.chat_mode === 'topic') return { recipients: [] };
    const [members, root] = await Promise.all([
      api<Member[]>(`/conversations/${roomId}/members`), inferRootAuthor ? readMessage(roomId, rootId) : undefined,
    ]);
    const target = root && !root.deleted && root.threadRootId === null && root.origin !== 'system'
      && root.author.kind === 'bot' ? root.authorId : undefined;
    if (target && !room && (await recentSnapshot(roomId, true)).room.chat_mode === 'topic') return { recipients: [] };
    return { recipients: resolveMentions(members, withReplyRecipient(members, mentions, target)) };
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
  function presentLocalStartFailures<T extends { executionFailures?: BotGroupExecutionFailureView[] }>(roomId: unknown, detail: T, resolvedRoomId?: string): T {
    if (typeof roomId !== 'string' || roomOperation.getStore()?.room !== roomId || !detail.executionFailures?.length) return detail;
    const target = resolvedRoomId ?? resolvedGroups.get(roomId) ?? upgradedGroups.get(roomId) ?? roomId;
    return { ...detail, executionFailures: executionCore.presentLocalStartFailures(target, detail.executionFailures) };
  }
  const invites = createInvitePreview({
    resolveShare: shareId => resolveChatInviteShare(shareId, () => checkRoomAccess(false)),
    post: (route, body) => api(route, 'POST', body, undefined, false, 200),
  });
  const inviteToken = (link: string) => invites.token(link, () => {});
  const threadList = createThreadList({
    room: groupId => groupRoom(groupId), supported: () => supportsGroupThreadIndex,
    knownMembers: room => history()?.committedSnapshot<Snapshot>(room)?.members, api: route => api(route),
    deferred: at => new SnapshotReadDeferred(at), messageView: (message, members) => messageView(message, members),
    memberName: (member, members) => memberName(member, members), localBotId: actorId => localBot(actorId)?.id, mediaNames,
  });
  const reactorReads = createReactorReads({
    api: route => api(route), selfId: () => selfId, memberName: (member, members) => memberName(member, members), isGroupRoom: room => isGroupRoom(room as Room),
  });
  const cloudRooms = createCloudGroupRooms({
    register, beginUpgrade, keptLocal, groupManagement, current, changed, resolveGroup, groupSnapshot,
    subscribe: roomId => { if (current()) subscribe(roomId, '0', { opened: true }); },
    workspaces, managementActor, api, autoContinuePlans,
    supportsGroupProject: () => supportsGroupProject, supportsGroupProjectGit: () => supportsGroupProjectGit,
    get validateProjectDir() { return deps.validateProjectDir; },
    get repositoriesOfFolder() { return deps.repositoriesOfFolder; }, log: deps.log,
    forget(room, alias) {
      resolvedGroups.delete(alias);
      displayHistory.forget(room); displayHistory.forget(alias);
      forgetRoomThreadIndex(room); forgetRoomThreadIndex(alias);
      groupSend.forgetRoom(room);
    },
  });
  const threadWrites = createGroupThreadWrites({
    self: () => selfId, groupRoom, resolveGroup, recentSnapshot,
    replySnapshot: room => verifiedGroups.has(room) ? reusableSnapshot(room) : groupSnapshot(room),
    cachedSnapshot: room => snapshots.get(room)?.value, history, readMessage, publishMessages, api, writeReadState,
    publicMemberName, attachmentName, changed, resolveReply, namedBroadcastMentions,
    caps: () => ({ supportsMemberMentionAll, supportsMentionAudiences, independentReplies }),
    get prepareAttachments() { return deps.prepareAttachments; },
    upload: (...args) => media.upload(...args),
  });
  const chatServer: ChatServerApi = {
    hiddenGroups: input => result(async () => {
      const action = hiddenChatGroupsAction.parse(input);
      await ensureRegistered();
      return runHiddenChatGroups(action, personalList, api, supportsListRemoval, changed);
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
      if (input.readIds) {
        await api(`/conversations/${groupId}/mentions/read`,'POST',{
          operationId:operationId.parse(input.operationId),messageIds:z.array(id).min(1).max(100).parse(input.readIds)});
        history()?.invalidate(groupId, true);
        changed(groupId);
      }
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
          edits.cancelMessage(target, e.source_message_id);
        }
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
      const selfLeave = action.type === 'member' && action.action === 'leave' && Boolean(selfId) && action.actorId === selfId;
      const operation = selfLeave ? roomOperation.getStore() : undefined;
      if (operation) operation.pendingSelfLeaveRoom = target;
      const managed = await groupManagement.manage(target, action);
      if (action.type === 'read' || action.type === 'notifications') return {};
      if (action.type === 'listJoinRequests') {
        const listed = managed as { joinRequests?: ChatJoinRequestPage } | undefined;
        return listed?.joinRequests ? { joinRequests: listed.joinRequests } : {};
      }
      if (action.type === 'withdrawJoinRequest') return {};
      if (action.type === 'decideJoinRequest') {
        const decided = managed as { decidedBy?: string | null; finalStatus?: string } | undefined;
        changed(target);
        return {
          ...(decided?.decidedBy !== undefined ? { decidedBy: decided.decidedBy } : {}),
          ...(decided?.finalStatus !== undefined ? { finalStatus: decided.finalStatus } : {}),
        };
      }
      if (action.type === 'dissolve') {
        let mergedHidden = false;
        if (managed && typeof managed === 'object' && 'listState' in managed && (managed as { listState?: unknown }).listState) {
          try {
            personalList.merge((managed as { listState?: unknown }).listState);
            mergedHidden = personalList.hidden(target);
          } catch {}
        }
        if (!mergedHidden && supportsListRemoval) {
          await personalList.setHidden(api, target, true, randomUUID()).catch(() => undefined);
        }
        await cleanupDetachedRoom(target, 'dissolved');
        changed(target);
        return supportsListRemoval || mergedHidden ? { listState: personalList.get(target) } : {};
      }
      if (action.type === 'member' && action.action === 'leave' && action.actorId === selfId) {
        await cleanupDetachedRoom(target, 'left');
        changed(target);
        return {};
      }
      if (action.type === 'archive') {
        if (action.archived) {
          stopFollowingInactiveRoom(target, false);
          executionCore.checkRoomLeases(target);
        } else {
          inactiveSummaries.delete(target);
          resumeUnarchivedUpgrade(target);
        }
      }
      if (action.type === 'renameTopic') {
        invalidateMessageCache(target, action.messageId, null, false);
      }
      changed(target); return {};
    }),
    status: async () => ({ enabled: true, connected: current() && connected, ...(current() && personalMask ? { personalMask: true } : {}) }),
    thread: input => result(async () => {
      const thread = await threadDetail(input);
      return presentLocalStartFailures(input.groupId, thread);
    }),
    listThreads: input => result(() => threadList(input)),
    followThread: input => result(() => threadWrites.followThread(input)),
    editMessage: edits.editMessage,
    shareToMain: input => result(() => threadWrites.shareToMain(input)),
    reply: input => result(() => threadWrites.reply(input)),
    react: input => result(async () => {
      const i = z.object({ groupId: id, messageId: id, emoji: z.string().min(1).max(128), present: z.boolean() }).parse(input);
      i.groupId = await groupRoom(i.groupId);
      await api(`/conversations/${i.groupId}/messages/${i.messageId}/reactions`, 'POST', { operationId: randomUUID(), emoji: i.emoji, present: i.present });
      changed(i.groupId); return {};
    }),
    reactors: input => result(() => reactorReads.collect(input)),
    reactorsPage: input => result(() => reactorReads.collectPage(input, {
      check(room) {
        if (!ownerCurrent()) throw new Error('OWNER_CHANGED');
        checkRoomAccess(false, room);
      },
      snapshot(room) {
        const recent = reusableSnapshot(room);
        if (recent) return recent;
        if (!hasLiveSubscription(room)) return undefined;
        const cached = history();
        return cached && !cached.metadataStale(room) ? cached.committedSnapshot<Snapshot>(room) : undefined;
      },
      readMembers: room => pendingReactorMembers.run(JSON.stringify([room, selfId, snapshotConnection, generation(room)]),
        () => api(`/conversations/${room}/members`)),
    })),
    readers: input => result(() => messageReaders.read(input)),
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
      const link = await createChatInviteShare(i.groupId, invite.token, actor, () => checkRoomAccess(true, i.groupId));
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
        if (shareId) await notifyChatInviteRevoked(shareId, () => checkRoomAccess(true, i.groupId));
        return revoked;
      } catch (error) {
        if (error instanceof ChatResponseError && error.status === 404 && ['REQUEST_FAILED', 'NOT_FOUND'].includes(error.message)) throw new Error('INVITE_REVOKE_UNSUPPORTED');
        throw error;
      }
    }),
    previewInvite: input => result(() => invites.previewLink(input.link, () => {})),
    acceptInvite: input => result(async () => {
      const address = parseGroupPublicAddress(input.link);
      const opId = operationId.parse(input.clientId);
      const mode = input.mode === 'request' ? 'request' : 'accept';
      const note = normalizeBotGroupJoinNote(input.note, BOT_GROUP_JOIN_REQUEST_NOTE_MAX_CHARS);
      const room = mode === 'request'
        ? (address
          ? await api<{ groupId: string; status?: 'joined' | 'pending'; requestId?: string; expiresAt?: string | null }>('/public-addresses/request', 'POST', { address, operationId: opId, ...(note ? { note } : {}) })
          : await api<{ groupId: string; status?: 'joined' | 'pending'; requestId?: string; expiresAt?: string | null }>('/invite-links/request', 'POST', { token: await inviteToken(input.link), operationId: opId, ...(note ? { note } : {}) }))
        : (address
          ? await api<{ groupId: string; status?: 'joined' | 'pending'; requestId?: string; expiresAt?: string | null }>('/public-addresses/join', 'POST', { address, operationId: opId })
          : await api<{ groupId: string; status?: 'joined' | 'pending'; requestId?: string; expiresAt?: string | null }>('/invite-links/accept', 'POST', { token: await inviteToken(input.link), operationId: opId }));
      if (room.status !== 'pending') {
        unsubscribeRoom(room.groupId); subscribe(room.groupId, '0', { opened: true }); changed(room.groupId);
      }
      return room;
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
      ...(supportsBotReplyInThread ? { supportsBotReplyInThread: true, botReplyInThread: room.bot_reply_in_thread === true } : {}),
      ...(supportsTopicMode ? {
        supportsTopicMode: true,
        chatMode: room.chat_mode ?? 'standard',
        topicPostPermission: room.topic_post_permission ?? 'all',
        ...(room.chat_mode_changed_seq ? { chatModeChangedSeq: room.chat_mode_changed_seq } : {}),
      } : {}),
      ...(supportsMessageDelete ? { supportsMessageDelete: true } : {}),
      ...(supportsSlowmode ? {
        supportsSlowmode: true,
        slowmodeSeconds: normalizeBotGroupSlowmodeSeconds(room.slowmode_seconds),
        topicPostSlowmodeSeconds: normalizeBotGroupSlowmodeSeconds(room.topic_post_slowmode_seconds),
      } : {}),
      ...(supportsTopicLock ? { supportsTopicLock: true } : {}),
      ...(supportsTopicRename ? { supportsTopicRename: true } : {}),
      ...(supportsJoinControl ? { supportsJoinControl: true, canInviteBots: false } : {}),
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
  async function summary(
    room: Room & { head?: unknown },
    readAssistantSessionIds: (roomId: string) => string[] = assistantSessionIdsForRoom,
  ): Promise<BotGroupDetail> {
    if (isInactiveRoom(room)) {
      stopFollowingInactiveRoom(room.id, Boolean(room.dissolved_at));
      return inactiveRoomSummary(room);
    }
    const head = typeof room.head === 'string' && /^\d+$/.test(room.head) ? room.head : null;
    const key = head === null ? null : JSON.stringify([head, room.revision, room.updated_at, room.external === true, room.org_name ?? null, generation(room.id), registryKey]);
    const known = summaries.get(room.id);
    if (key !== null && known?.key === key && Date.now() - known.at < SUMMARY_REUSE_MS
      && !(known.value.metadataRetryAt && Date.now() >= known.value.metadataRetryAt)) return known.value;
    const loadSummary = async (): Promise<BotGroupDetail> => {
      backgroundGate.check();
      const value = await detail(room.id, undefined, true, 0, readAssistantSessionIds, head ?? undefined).catch(error => {
        backgroundGate.observe(error);
        throw error;
      });
      if (key !== null && current() && canWriteRoom(room.id) && JSON.stringify([head, room.revision, room.updated_at, room.external === true, room.org_name ?? null, generation(room.id), registryKey]) === key)
        summaries.set(room.id, { key, value, at: Date.now() });
      return value;
    };
    return key === null ? loadSummary() : pendingSummaries.run(`${room.id}:${canWriteRoom(room.id)}:${key}`, loadSummary);
  }
  const agentTools = createChatServerAgentTools({
    groupAvatar: {
      upload: uploadAvatarImage,
      patch: (route, method, body, actor, guard) =>
        request(route, method, body, actor, false, undefined, undefined, false, guard),
    },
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
    postReaction: (roomId, messageId, body, actorId, guard) =>
      request(`/conversations/${roomId}/messages/${messageId}/reactions`, 'POST', body, actorId, false, undefined, undefined, false, guard),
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
    uploadMedia: (...args) => media.upload(...args),
    attachments: {
      blobStore: {
        parseBlobUrl: url => parseBlobUrl(url),
        readFile: url => readMedia(url),
        resolveSafe: url => resolveMediaSafe(url),
      },
      prepareReplyFiles: (...args) => prepareChatReplyFiles(...args),
      prepareReplyImages: (...args) => prepareChatReplyImages(...args),
      translate: key => t(key),
    },
  });
  type SendAttempt = ReturnType<BotGroupChatService['sendMessage']>;
  const pendingSends = new Map<string, { card: string | undefined; result: SendAttempt }>();
  const sendReceipts = new Map<string, { card: string | undefined; result: Awaited<SendAttempt> }>();
  return {
    chatServer,
    agentTools,
    refreshPendingInteraction: local.refreshPendingInteraction,
    listGroups: () => groupListReads.run(`${canWriteRoom()}:${optimisticReads.getVersion()}`, () => safe(async () => {
      backgroundGate.check();
      if (!selfId) await register('foreground', backgroundGate);
      else await ensureRegistered();
      await syncPersonalList(false, backgroundApi); if (canWriteRoom()) beginUpgrade();
      if (optimisticReads.hasPending()) void flushOptimisticReads();
      return withRoomListCandidates(async (candidates, untouched, noteJoined, revision) => {
        const groups: BotGroupDetail[] = [];
        const joinedIds = new Set<string>();
        const allJoinedRoomIds = new Set<string>();
        const dissolvedRoomIds = new Set<string>();
        const readAssistantSessionIds = createAssistantSessionIdsLookup(() => assistantOwnershipRevision);
        const cursors = new Set<string>();
        let after: string | undefined;
        do {
          const page = await readChatRooms(backgroundApi, after);
          const next = page.length === 100 ? page.at(-1)!.id : undefined;
          if (next) {
            if (cursors.has(next)) throw new Error('INVALID_CHAT_RESPONSE');
            cursors.add(next);
          }
          for (const room of page) {
            if (room.dissolved_at) dissolvedRoomIds.add(room.id);
            else if (room.state === 'joined') {
              allJoinedRoomIds.add(room.id);
              noteJoined(room.id);
            }
          }
          const joined = page.filter(r => r.state === 'joined' && isGroupRoom(r) && !personalList.hidden(r.id));
          const active: typeof joined = [];
          const inactive: typeof joined = [];
          for (const room of joined) {
            if (isInactiveRoom(room)) {
              if (room.dissolved_at) candidates.add(room.id);
              else if (untouched(room.id)) stopFollowingInactiveRoom(room.id, false);
              inactive.push(room);
            } else {
              joinedIds.add(room.id);
              if (canWriteRoom(room.id)) roomSubscriptions.noteListRoom(room);
              active.push(room);
            }
          }
          if (active.length) {
            let transportFailure: unknown;
            const results = await settleBounded(active, SUMMARY_CONCURRENCY, async room => {
              if (transportFailure) throw transportFailure;
              try { return await summary(room, readAssistantSessionIds); }
              catch (error) {
                if (isListTransportFailure(error)) transportFailure = error;
                throw error;
              }
            });
            groups.push(...settledValues(results));
          }
          groups.push(...inactive.map(inactiveRoomSummary));
          after = next;
        } while (after);
        if (current()) {
          for (const roomId of attentionGroups) {
            if (candidates.has(roomId) && untouched(roomId) && !joinedIds.has(roomId) && canWriteRoom(roomId)) clearGroupAttention(roomId);
          }
          for (const roomId of candidates) {
            if (allJoinedRoomIds.has(roomId) || !untouched(roomId)) continue;
            if (dissolvedRoomIds.has(roomId)) {
              void cleanupDetachedRoom(roomId, 'dissolved', { listed: true, revision });
            } else if (!personalList.hidden(roomId)) {
              void cleanupDetachedRoom(roomId, 'left', { listed: true, revision });
            }
          }
        }
        return { ok: true as const, groups: groups.filter(group => !personalList.hidden(group.id)) };
      });
    }, error => {
      const retryAt = error instanceof WorkRequestDeferred ? error.retryAt
        : isListTransportFailure(error) ? Date.now() + chatWorkBackoffMs(1)
        : rateLimitDeadline(error, SNAPSHOT_RATE_LIMIT_FALLBACK_MS);
      return { ...chatGroupFailure(error), ...(retryAt ? { retryAt } : {}) };
    }), { allowCache: Boolean(getDeviceLinkInvokeContext()) }),
    getGroup: (roomId, options) => safe(async () => {
      if ((options as { cacheOnly?: boolean } | undefined)?.cacheOnly === true) {
        const target = id.parse(roomId);
        if (personalList.hidden(target) || !displayHistory.canDisplay(target)) throw new Error('CONVERSATION_NOT_FOUND');
        const saved = displayHistory.read(target);
        const group = (options as BotGroupGetOptions).conversationKind === 'direct' ? saved : firstGroupPage(target, saved);
        if (!group) throw new Error('CONVERSATION_NOT_FOUND');
        return { ok: true as const, group: presentLocalStartFailures(roomId, group) };
      }
      let target = id.parse(roomId);
      try {
        target = await resolveGroup(target); await syncPersonalList();
        if (personalList.hidden(target)) throw new Error('CONVERSATION_NOT_FOUND');
        const group = await detail(target, options);
        if (personalList.hidden(target)) throw new Error('CONVERSATION_NOT_FOUND');
        if (canWriteRoom(target)) {
          if (group.archived || group.dissolvedAt) rememberInactiveSummary(target, group);
          else inactiveSummaries.delete(target);
          if (!group.metadataRetryAt && !(options as BotGroupGetOptions | undefined)?.beforeSequence && (options as BotGroupGetOptions | undefined)?.afterSequence === undefined) saveDisplayHistory(target, group);
        }
        return { ok: true as const, group: presentLocalStartFailures(roomId, group, target) };
      }
      catch (error) {
        const failure = chatGroupFailure(error);
        if (['NOT_FOUND', 'PERMISSION_DENIED'].includes(failure.errorCode) && canWriteRoom(target)) {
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
    createGroup: input => safe(() => cloudRooms.createGroup(input)),
    sendMessage: (input, origin) => {
      if (!current()) return Promise.resolve(chatGroupFailure(new Error('OWNER_CHANGED')));
      const identity = z.object({ conversationKind: z.literal('direct').optional(), groupId: id, clientId: z.string().min(1).max(200), text: z.string(),
        mentions: z.object({ all: z.boolean(), allBots: z.boolean().optional(), botIds: z.array(z.string()) }), division: z.boolean().optional(),
        quote: z.object({ messageId: z.string() }).optional(), pluginCard: z.custom(isBotGroupPluginCard).optional() }).safeParse(input);
      if (!identity.success) return sendMessage(input, origin);
      const { pluginCard, ...message } = identity.data;
      const key = createHash('sha256').update(JSON.stringify([message, origin?.controllerDeviceId ?? null])).digest('hex');
      const card = pluginCard ? createHash('sha256').update(JSON.stringify(pluginCard)).digest('hex') : undefined;
      const previous = sendReceipts.get(key) ?? pendingSends.get(key);
      if (previous) return Promise.resolve(previous.card === card ? previous.result : chatGroupFailure(new Error('INVALID_INPUT')));
      const attempt = sendMessage(input, origin).then(result => {
        if (result.ok && current()) {
          sendReceipts.set(key, { card, result });
          if (sendReceipts.size > 128) sendReceipts.delete(sendReceipts.keys().next().value!);
        }
        return result;
      }).finally(() => pendingSends.delete(key));
      pendingSends.set(key, { card, result: attempt });
      return attempt;
    },
    updateGroup: input => safe(() => cloudRooms.updateGroup(input)),
    stopRound: (roomId, scopeInput) => safe(async () => {
      await edits.beforeStop(roomId, scopeInput);
      return executionCore.stopRound(roomId, scopeInput);
    }),
    settleLaneTurn: terminal => {
      threadFailures.reset();
      return executionCore.settleLaneTurn(terminal, input => local.settleLaneTurn(input));
    },
    captureTaskReturn: (taskId, openerTaskId, botId) => captureGroupTaskReturn({
      current, selfId: () => selfId, target: executionCore.taskReturnTarget,
      canPostAsBot: (actorId, localId) => {
        const bot = localBot(actorId);
        const actor = actors.find(a => a.id === actorId);
        return bot?.id === localId && bot.status === 'active' && !!actor && claimable(actor);
      },
      members: roomId => api<Member[]>(`/conversations/${roomId}/members`),
    }, taskId, openerTaskId, botId),
    hasTaskReturnAuthorization: taskId => executionCore.hasTaskReturnAuthorization(taskId),
    taskReturnTarget: (taskId, openerTaskId) => executionCore.taskReturnTarget(taskId, openerTaskId),
    setMembers: input => safe(() => cloudRooms.setMembers(input)),
    deleteGroup: groupId => safe(() => cloudRooms.deleteGroup(groupId)),
    continueRound: groupId => safe(() => executionCore.continueRound(groupId)),
    startPlan: input => safe(() => actPlan(input, 'start')), dismissPlan: input => safe(() => actPlan(input, 'dismiss')),
    continuePlan: input => safe(() => actPlan(input, 'continue')), retryPlan: input => safe(() => actPlan(input, 'retry')),
    editPlanStep: input => safe(() => actPlan(input, 'reassign')),
    flushDisplayHistory: displayHistory.flush,
    dispose: () => {
      displayHistory.dispose();
      chatNotifications?.dispose();
      threadWrites.dispose();
      for (const roomId of attentionGroups) clearGroupAttention(roomId);
      unsubscribeProfiles();
      unsubscribeProjects();
      disposed = true;
      cloudRooms.dispose();
      incompleteDetails.clear();
      summaryMetadataCache.clear();
      inactiveSummaries.clear();
      attentionQueue.clear();
      attentionInFlight.clear();
      pendingChangeAttention.clear();
      autoContinueRooms.clear();
      threads.dispose(); threadIndexCache.dispose(); threadIndexRevisions.clear(); mentionThreadMessages.clear(); backfilledThreadMessages.clear(); threadBackfillState.clear(); edits.dispose();
      if (chatCachePruneTimer) clearTimeout(chatCachePruneTimer);
      chatCachePruneTimer = undefined;
      clearInterval(timer); clearInterval(heartbeat); clearTimeout(reconnect); histories.clear(); stopConnectivityWatch?.(); socketLiveness?.dispose(); roomSubscriptions.dispose(); workPolling.dispose(); socket?.close();
      companion?.dispose(); companion = undefined; deps.companionCloud?.homes.reset();
      for (const refresh of attachmentRefreshes.values()) clearTimeout(refresh);
      attachmentRefreshes.clear();
      pendingAttachmentUpdates.clear();
      for (const retry of attachmentCleanupRetries.values()) clearTimeout(retry);
      attachmentCleanupRetries.clear();
      for (const pending of pendingChanges.values()) clearTimeout(pending);
      pendingChanges.clear();
      for (const pending of pendingReceiptRefresh.values()) clearTimeout(pending);
      pendingReceiptRefresh.clear(); othersRead.clear(); messageReaders.clear(); threadFailures.clear(); optimisticReads.reset(); readAuthorities.clear();
      pendingSummaries.clear();
      groupListReads.dispose();
      executionCore.dispose();
      groupSend.dispose();
    },
  };
}
