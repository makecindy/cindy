import { hiddenChatGroupsAction, runHiddenChatGroups } from '../../../desktop/src/main/maker-ipc/hiddenChatGroupsCore.js';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createGroupThreadWrites } from '../../../desktop/src/main/maker-ipc/groupThreadWritesCore.js';
import { createTaskImageDelivery } from '../../../desktop/src/main/cindy-media/taskImageDeliveryCore.js';
import { prepareChatReplyFiles } from '../../../desktop/src/main/maker-ipc/chatServerReplyFiles.js';
import { createChatReplyImagePreparer } from '../../../desktop/src/main/maker-ipc/chatServerReplyImagesCore.js';
import { hostBlobStore, hostMediaIngest, hostMediaJournal } from '../media-store.js';
import { createHostCompanionMedia } from './companion-media.js';
import { hostOutbound } from '../outbound.mjs';
import { parseGroupRepository } from '../../../desktop/src/shared/botGroupChat.js';
import { randomUUID } from 'node:crypto';
import { inArray } from 'drizzle-orm';
import { ZodError } from 'zod';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.js';
import { getDbClient, getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createLogger, type Logger } from '../../../desktop/src/main/logger.js';
import { botProfiles } from '../../../desktop/src/main/localDb/schema.js';
import { isBotVisibleRemotely } from '../../../desktop/src/main/localDb/ipc/botRemoteVisibility.js';
import { createBotGroupRemoteResourceProvider, type BotGroupRemoteService } from '../../../desktop/src/main/maker-ipc/botGroupRemoteResourceCore.js';
import {
  attachmentPlaceholder, chatAttachmentName, chatGroupCapabilities, chatId, createChatGroupManagement, createChatGroupProjection, createChatIdentityCache,
  groupActionInput, groupAssistantId, groupCreateInput, groupMembersInput, groupUpdateInput, isGroupRoom, projectThreadShare,
  readChatActors, readChatMe, readChatMessages, readChatRooms, readChatSnapshot, type Actor, type ChatMe, type ChatRequest, type Message, type Room, type Snapshot,
} from '../../../desktop/src/main/maker-ipc/chatServerGroupCore.js';
import { isShareableThreadReply } from '../../../desktop/src/main/maker-ipc/chatServerThreads.js';
import { createChatGroupQuote } from '../../../desktop/src/main/maker-ipc/chatGroupQuote.js';
import { chatMigrationReceipts } from '../../../desktop/src/main/maker-ipc/chatMigrationReceipts.js';
import { createChatServerAgentTools, type GroupAvatarPorts, type GroupMessageWriteGuard } from '../../../desktop/src/main/maker-ipc/chatServerAgentTools.js';
import { CHAT_AUTH_RETRY_MS, ChatResponseError, chatErrorDiagnostic, chatGroupFailure, missingGroupCode, rateLimitDeadline, retryableResponse } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { chatWorkBackoffMs } from '../../../desktop/src/main/maker-ipc/chatWorkPolling.js';
import type { BotGroupLaneTerminal } from '../../../desktop/src/main/maker-ipc/botGroupChatService.js';
import type { BotGroupOutboxSendAuthority } from '../../../desktop/src/main/maker-ipc/botGroupOutboxCore.js';
import { readChatGroupSendReceipt } from '../../../desktop/src/main/maker-ipc/chatGroupSend.js';
import type { RoomExecution } from '../../../desktop/src/main/maker-ipc/chatExecutionCore.js';
import { RequestNotSentError } from '../../../desktop/src/main/serverApiClient.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import {
  BOT_GROUP_PERSONAL_REPLIES_ENABLED, botGroupStopRunEpoch, botGroupThreadMutationSignature, botGroupThreadReadSignature,
  readBotGroupThreadShareCard, type BotGroupDetail, type BotGroupThreadUnread,
} from '@cindy/maker-shared/botGroupChat';
import { botGroupListMessage, readBotGroupListMessagePage } from '@cindy/maker-shared/botGroupPresentation';
import { createConversationListState, InvalidConversationListReceipt } from '@cindy/maker-shared/chatConversationList';
import { createChatHistory, type ChatHistory, type ChatHistoryBatch, type ChatHistoryState, type ChatHistoryStore } from '@cindy/maker-shared/chat-history';
import { isUnreadGroupMentionForSelf, teammateChatActivity } from '@cindy/maker-shared/teammate-status';
import { settleBounded, settledValues } from '../../../desktop/src/main/maker-ipc/chatTaskAttachments.js';
import type WebSocket from 'ws';
import { createHostGroupChanges, type ChatChange } from './group-changes.js';
import { createHostReactionRevisions } from './groupReactionRevisionsCore.js';
import { createHostReadReceipts } from './groupReadReceiptsCore.js';
import { createHostThreadDecorations, type HostShownShare } from './groupThreadDecorationsCore.js';
import { createHostThreadIndex } from './groupThreadIndexCore.js';
import { createChatThreadIndexCache } from '../../../desktop/src/main/maker-ipc/chatThreadIndexCache.js';
import { createHostGroupExecutionEntry, supportsHostGroupExecution, type HostGroupExecutionBindings, type HostGroupExecutionScope } from './group-execution-entry.js';

const LIST_TTL_MS = 15_000;
const READ_CONFLICT_WARN_INTERVAL_MS = 60_000;
const MAX_LIST_PAGES = 10;
const MAX_GROUPS = 200;
const MAX_MESSAGES = 100;
const SUMMARY_CONCURRENCY = 8;

interface GroupRead<T> {
  current(): boolean;
  freshUntil: number;
  promise: Promise<T>;
}

export interface GroupDetailPage {
  beforeSequence?: number;
  afterSequence?: string;
  limit?: number;
  conversationKind?: 'direct';
  sourceMessageIds?: readonly string[];
  shownShares?: readonly HostShownShare[];
  includeHistoricalThreads?: boolean;
}

export interface GroupDetailRead {
  group: BotGroupDetail;
  joined: boolean;
}

export type HostGroupHistoryStore = (endpoint: string, self: string, reader: string, current: () => boolean) => ChatHistoryStore;

interface DetailOptions extends GroupDetailPage {
  observe?: (joined: boolean) => void;
  history?: ChatHistory;
  canCommit?: () => boolean;
  shareVersions?: boolean;
}

export interface GroupDetailWriter {
  store: HostGroupHistoryStore;
  canCommit(): boolean;
}

function threadUnread(rootId: string, messages: readonly Message[], reads: ReadonlyMap<string, bigint>, selfId: string,
  mentionReadIds: readonly string[] = []): BotGroupThreadUnread {
  const read = reads.get(rootId) ?? 0n;
  let count = 0;
  let mentioned = false;
  let latest = 0;
  for (const message of messages) {
    if (message.threadRootId !== rootId || message.deleted || message.origin === 'system' || message.authorId === selfId
      || !/^\d+$/.test(message.seq) || BigInt(message.seq) <= read) continue;
    count += 1;
    latest = Math.max(latest, Number(message.seq));
    if (isUnreadGroupMentionForSelf(message, selfId, mentionReadIds)) mentioned = true;
  }
  return count ? { count, mentioned, latest } : { count, mentioned };
}

const inactiveRoom = (room: Room) => room.archived || Boolean(room.dissolved_at);
const departedSnapshot = (snapshot: Snapshot, self: string) => (snapshot.room.state !== undefined && snapshot.room.state !== 'joined')
  || snapshot.members.some(member => member.id === self && member.state !== 'joined');

const sessionIdentity = (token: string | null | undefined): { issuer: string; subject: string } | null => {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { iss?: unknown; sub?: unknown };
    if (typeof claims.iss !== 'string' || typeof claims.sub !== 'string' || !claims.sub) return null;
    const issuer = new URL(claims.iss);
    if (issuer.protocol !== 'https:' || issuer.username || issuer.password || issuer.search || issuer.hash) return null;
    return { issuer: claims.iss, subject: claims.sub };
  } catch { return null; }
};

function desktopGroupSummary(
  projection: ReturnType<typeof createChatGroupProjection>,
  capabilities: ReturnType<typeof chatGroupCapabilities>,
  snapshot: Snapshot,
  mainChat: readonly Message[],
  assistantSessionIds?: readonly string[],
) {
  const summary = projection.summary(snapshot, false, capabilities, mainChat);
  return {
    ...summary,
    ...(assistantSessionIds?.length ? { assistantSessionIds: [...assistantSessionIds] } : {}),
    ...(inactiveRoom(snapshot.room) ? {
      archived: true, canInvite: false, serverUnread: undefined,
      teammateActivity: teammateChatActivity({
        executions: [], plans: [], archived: true, lastMessageAt: summary.lastMessage?.createdAt ?? 0,
      }),
    } : {}),
    projectDir: null,
    speakingBotIds: [] as string[],
    planningBotId: null,
    openPlan: null,
  };
}

type DesktopGroupSummary = ReturnType<typeof desktopGroupSummary>;
type DesktopGroupRead = { summary: DesktopGroupSummary; cursor: string | null };
type DesktopGroupList = { self: string; rooms: DesktopGroupRead[] };

export interface HostGroupEntryPorts {
  request<T>(route: string, signal: AbortSignal, method?: string, body?: unknown, actorId?: string,
    beforeHop?: () => void, readOnly?: boolean, prepareHop?: () => Promise<void> | void,
    beforeDispatch?: () => void, singleDispatch?: boolean): Promise<T>;
  uploadGroupAvatar?: GroupAvatarPorts['upload'];
  mediaFetch?: (input: string | Request | URL, init?: RequestInit) => Promise<Response>;
  captureAccess(peer: string, write: boolean): () => void;
  hasViewer?(groupId?: string): boolean;
  hasDesktopViewer?(): boolean;
  profileHoldGeneration(): number;
  profileHeld(): boolean;
  untitledAttachment?(): string;
  changed?(groupId: string): void;
  endpoint?(): string | null | undefined;
  token?(): string | null;
  openSocket?(url: URL): Promise<WebSocket>;
  subscribeAuth?(listener: () => void): () => void;
  log?: Pick<Logger, 'warn'>;
  execution?: {
    deviceId(): string | null;
    companionCanClaim?(botId: string): boolean;
    bind(scope: HostGroupExecutionScope): HostGroupExecutionBindings;
    log(error: ReturnType<typeof chatErrorDiagnostic>): void;
  };
  now?(): number;
}

export function createHostGroupEntry(ports: HostGroupEntryPorts) {
  const now = ports.now ?? Date.now;
  const log = ports.log ?? createLogger('host-group');
  let nextReadConflictWarningAt = 0;
  let disposed = false;
  let authGeneration = 0;
  let execution: (ReturnType<typeof createHostGroupExecutionEntry> & {
    bindings: HostGroupExecutionBindings;
  }) | undefined;
  let activeIdentity: Identity | undefined;
  let starting: Promise<void> | undefined;
  let ownershipDirty = false;
  let executionScope: (() => boolean) | undefined;
  let executionGeneration = 0;
  let unavailableUntil = 0;
  let startupFailures = 0;
  let startupRetry: ReturnType<typeof setTimeout> | undefined;
  const seenUnmatchedActiveBots = new Set<string>();
  const writeAuthority = new AsyncLocalStorage<Pick<BotGroupOutboxSendAuthority, 'assertCurrent'>
    & Partial<Omit<BotGroupOutboxSendAuthority, 'assertCurrent'>> & {
      singleDispatch?: boolean;
      preserveWriteError?: boolean;
      native?: { uncertain: boolean; committed: boolean; assertReceipt(): void; canFinalize(): boolean };
    }>();
  const identityCache = createChatIdentityCache<Awaited<ReturnType<typeof readIdentity>>>(now);
  let listRead: GroupRead<BotGroupDetail[]> | undefined;
  let desktopListRead: GroupRead<DesktopGroupList> | undefined;
  let desktopRosterRead: GroupRead<Awaited<ReturnType<typeof readDesktopRoster>>> | undefined;
  let desktopInactiveRooms: Set<string> | undefined;
  let desktopRateLimit: { current(): boolean; retryAt: number } | undefined;
  let roomsRead: GroupRead<Room[]> | undefined;
  const summaryReads = new Map<string, GroupRead<BotGroupDetail>>();
  const desktopSummaryReads = new Map<string, GroupRead<DesktopGroupRead>>();
  let assistantOwnershipRevision = 0;
  const clearGroupReads = (id = '') => {
    assistantOwnershipRevision++;
    listRead = undefined;
    desktopListRead = undefined;
    if (id) {
      summaryReads.delete(id);
      desktopSummaryReads.delete(id);
      if (desktopInactiveRooms?.has(id)) desktopRosterRead = undefined;
    } else {
      roomsRead = undefined;
      desktopRosterRead = undefined;
      summaryReads.clear();
      desktopSummaryReads.clear();
    }
  };
  function assertController() {
    const authority = writeAuthority.getStore();
    if (authority?.native) authority.assertCurrent();
  }
  function canPublish() {
    return writeAuthority.getStore()?.native?.canFinalize() ?? true;
  }
  const emitChanged = (id: string) => {
    if (!canPublish()) return;
    clearGroupReads(id);
    ports.changed?.(id);
  };
  const readSyncPayload = (s: Snapshot | undefined, room: string) => {
    if (!s || s.room.id !== room) return undefined;
    const main = s.reads?.find(entry => entry.thread_key === 'main');
    if (!main || !/^\d{1,30}$/.test(main.read_seq) || BigInt(main.read_seq) <= 0n) return undefined;
    const markedUnread = (main as { marked_unread?: unknown }).marked_unread;
    return {
      body: { readSeq: main.read_seq } as Record<string, unknown>,
      reply: {
        readSeq: main.read_seq,
        ...(typeof main.following === 'boolean' ? { following: main.following } : {}),
        ...(typeof main.muted === 'boolean' ? { muted: main.muted } : {}),
        ...(typeof markedUnread === 'boolean' ? { markedUnread } : {}),
        ...(main.notification_scope === 'all' || main.notification_scope === 'mentions' || main.notification_scope === null
          ? { notificationScope: main.notification_scope }
          : {}),
      },
    };
  };
  const noteReadState = async (
    id: string,
    body: Record<string, unknown>,
    reply: unknown,
    shouldPublish?: () => boolean,
    options?: { emitOnlyIfChanged?: boolean; reader?: Identity | { self: string; me: ChatMe; actors: readonly Actor[] } },
  ): Promise<void> => {
    if (shouldPublish?.() === false || !canPublish()) return;
    const reader = options?.reader;
    const self = reader?.self ?? roomHistory?.self;
    let active = self ? followedHistory(self) : undefined;
    if (!active && !ports.profileHeld() && historyStore) {
      const person = roomHistory?.sameOwner() && roomHistory.self === self ? roomHistory.person
        : reader && ('projection' in reader ? reader : groupIdentity(reader.me, reader.actors, false));
      if (person && openRoomHistory(person, historyStore)) active = followedHistory(person.self);
    }
    const isCurrent = () => !!active && active.current() && !ports.profileHeld() && active.key === historyKey(active.self);
    if (options?.emitOnlyIfChanged && !active) return;
    let updatedMain = false;
    if (active) {
      const ordinary = body.following === undefined && body.muted === undefined
        && body.markedUnread === undefined && body.notificationMode === undefined
        && typeof body.readSeq === 'string' && /^\d{1,30}$/.test(body.readSeq);
      if (ordinary) {
        const threadRootId = typeof body.threadRootId === 'string' && body.threadRootId ? body.threadRootId : null;
        const requested = body.readSeq as string;
        const row = reply && typeof reply === 'object' ? reply as Record<string, unknown> : undefined;
        const replied = typeof row?.readSeq === 'string' && /^\d{1,30}$/.test(row.readSeq)
          ? row.readSeq
          : requested;
        const readSeq = !threadRootId && BigInt(replied) > BigInt(requested) ? requested : replied;
        const key = threadRootId ?? 'main';
        const committed = active.value.committedSnapshot<Snapshot>(id);
        const existing = committed?.reads?.find(item => item.thread_key === key);
        if (options?.emitOnlyIfChanged && existing && /^\d{1,30}$/.test(existing.read_seq)
          && BigInt(existing.read_seq) >= BigInt(readSeq)) {
          return;
        }
        const validNotificationScope = row?.notificationScope === 'all'
          || row?.notificationScope === 'mentions'
          || row?.notificationScope === null;
        const hasPreferences = typeof row?.following === 'boolean' && typeof row?.muted === 'boolean'
          && (threadRootId !== null || validNotificationScope);
        const history = active.value;
        const allowed = () => isCurrent() && canPublish() && shouldPublish?.() !== false;
        const result = await historyWriter.run(allowed, () => history.readState(id, {
          threadRootId,
          readSeq,
          following: typeof row?.following === 'boolean' ? row.following : false,
          muted: typeof row?.muted === 'boolean' ? row.muted : false,
          ...(typeof row?.markedUnread === 'boolean' ? { markedUnread: row.markedUnread } : {}),
          ...(validNotificationScope ? { notificationScope: row.notificationScope } : {}),
        }, true, true)).catch(error => {
          const { code } = chatErrorDiagnostic(error);
          if (code !== 'CHAT_CACHE_CONFLICT' || !allowed()) return false;
          const time = now();
          if (time >= nextReadConflictWarningAt) {
            nextReadConflictWarningAt = time + READ_CONFLICT_WARN_INTERVAL_MS;
            log.warn('Host group read cache write failed', { code });
          }
          return false;
        });
        const advanced = result === 'advanced' || result === 'inserted';
        updatedMain = advanced && !threadRootId;
        if (options?.emitOnlyIfChanged && !advanced) return;
        if ((result === false || (result === 'inserted' && !hasPreferences)) && isCurrent()) active.value.invalidate(id, true);
      } else {
        active.value.invalidate(id, true);
      }
    }
    if (shouldPublish?.() === false) return;
    if (active && !isCurrent()) return;
    if (updatedMain && canPublish()) refreshReadPage?.(id, isCurrent);
    emitChanged(id);
  };
  let roomHistory: { key: string; self: string; person: Identity; current: () => boolean; sameOwner: () => boolean; value: ChatHistory } | undefined;
  const departures = new Set<(room: string) => void>();
  const historyKey = (self: string) =>
    JSON.stringify([activeOwnerScopeKey(), ports.endpoint?.() ?? null, self, authGeneration, ports.profileHoldGeneration()]);
  const receipts = createHostReadReceipts(historyKey);
  const reactions = createHostReactionRevisions(historyKey);
  const followedHistory = (actor: string) => {
    const active = roomHistory;
    return active && active.self === actor && active.current() && !ports.profileHeld() && active.key === historyKey(actor) ? active : undefined;
  };
  const historyWriter = new AsyncLocalStorage<() => boolean>();
  let historyStore: HostGroupHistoryStore | undefined;
  let refreshReadPage: ((id: string, current: () => boolean) => void) | undefined;
  function loseRoom(actor: string, room: string, departed: boolean) {
    receipts.forget(room);
    const active = followedHistory(actor);
    threadIndex.forget(actor, room, !!active);
    threadDecorations.forget(room);
    reactions.reset(room);
    if (active) void active.value.clear(room).catch(() => undefined);
    if (departed) for (const listener of departures) listener(room);
    return !!active;
  }
  async function forgetDeparted(self: string, room: string) {
    if (loseRoom(self, room, true)) return;
    const endpoint = ports.endpoint?.();
    if (!endpoint || ports.profileHeld()) return;
    threadIndex.discard(self, room);
    if (!historyStore) return;
    const saved = historyStore(endpoint, self, self, captureScope());
    await saved.read(room).then(() => saved.write(room, null)).catch(() => undefined);
  }
  const openSocket = ports.openSocket;
  const changes = ports.endpoint && ports.token && openSocket ? createHostGroupChanges({
    endpoint: ports.endpoint, token: ports.token, openSocket: url => historyWriter.exit(() => openSocket(url)),
    hasViewer: ports.hasViewer, hasDesktopViewer: ports.hasDesktopViewer,
    current: () => !disposed && !isAppSessionBoundaryPending(), changed: emitChanged,
    identityDenied: () => { stopExecution(); identityCache.invalidate(); emitChanged(''); },
    history: {
      receive(actor, room, batch, after) {
        threadIndex.invalidate(actor, room, batch.changes, () => followedHistory(actor)?.value.cachedMessages<Message>(room) ?? []);
        threadDecorations.invalidate(room, batch.changes);
        reactions.receive(actor, room, batch.changes);
        void followedHistory(actor)?.value.receive(room, batch as ChatHistoryBatch, after).catch(() => undefined);
      },
      lost: loseRoom,
      reads(actor, room, value) {
        const active = followedHistory(actor);
        if (!active) return;
        const current = () => followedHistory(actor) === active;
        void active.value.readState(room, value).then(applied => {
          if (!current()) return;
          if (!applied) active.value.invalidate(room, true);
          else if ((value as { threadRootId?: unknown }).threadRootId === null) refreshReadPage?.(room, current);
        }, () => undefined);
      },
      reconnected(actor) {
        threadIndex.reconnected();
        threadDecorations.reconnected();
        reactions.restart();
        followedHistory(actor)?.value.reconnect();
      },
      receipt: (actor, frame, watched) => ports.profileHeld() ? null : receipts.receive(actor, frame, watched),
    },
  }) : null;
  const nativeGrant = new AsyncLocalStorage<{
    channel: string;
    requestId: string;
    onDispatch(route: string, method: string, body: unknown): () => void;
    verify(snapshot: Snapshot): void;
  }>();
  const captureConnectionLifetime = () => changes?.captureConnectionLifetime() ?? null;
  let latestIdentity: Identity | undefined;
  let personalList = createConversationListState();
  let personalListSyncedAt = -Infinity;
  const invalidate = (refreshViews = false) => {
    authGeneration++;
    roomHistory = undefined;
    receipts.clear();
    threadIndex.clear();
    threadDecorations.clear();
    reactions.restart();
    seenUnmatchedActiveBots.clear();
    identityCache.invalidate();
    latestIdentity = undefined;
    personalList = createConversationListState();
    personalListSyncedAt = -Infinity;
    clearGroupReads();
    changes?.ownerChanged(refreshViews);
    desktopInactiveRooms = undefined;
  };
  const offInvalidated = onAppSessionInvalidated(() => { stopExecution(); invalidate(); });
  const offAuth = ports.subscribeAuth?.(() => {
    if (execution?.current()) {
      identityCache.invalidate();
      clearGroupReads();
      changes?.tokenChanged();
    } else {
      stopExecution();
      invalidate(true);
    }
    unavailableUntil = 0;
    refreshExecution();
  });
  const captureScope = (checkHold = true) => {
    const owner = activeOwnerScopeKey();
    const db = getCurrentDbClientSnapshot();
    const generation = ports.profileHoldGeneration();
    const auth = authGeneration;
    const endpoint = ports.endpoint?.();
    return () => endpoint === ports.endpoint?.() && !disposed && !isAppSessionBoundaryPending() && owner === activeOwnerScopeKey()
      && db === getCurrentDbClientSnapshot() && (!checkHold || generation === ports.profileHoldGeneration()) && auth === authGeneration;
  };
  const request = async <T>(route: string, method = 'GET', body?: unknown, actorId?: string, readOnly = false, preparingReply = false): Promise<T> => {
    const current = captureScope();
    const authority = writeAuthority.getStore();
    if (method !== 'GET' && !authority) throwIpcError('PERMISSION_DENIED', 'Group write requires controller authorization');
    const assertCurrent = () => {
      authority?.assertCurrent();
      if (!current()) throw new Error('OWNER_CHANGED');
    };
    assertCurrent();
    const signal = authority?.signal ?? new AbortController().signal;
    let dispatched = false;
    let commit: (() => void) | undefined;
    const beforeDispatch = authority?.native || (authority?.signal && method !== 'GET') ? () => {
      assertCurrent();
      if (method !== 'GET' && authority?.native) commit = nativeGrant.getStore()?.onDispatch(route, method, body);
      dispatched = method !== 'GET';
    } : undefined;
    try {
      const result = await ports.request<T>(route, signal, method, body, actorId, () => {
        dispatched = false;
        assertCurrent();
      }, readOnly, undefined, beforeDispatch, beforeDispatch && authority?.singleDispatch);
      if (authority?.native && dispatched) {
        dispatched = false;
        commit?.();
        if (preparingReply) assertCurrent();
        else {
          authority.native.committed = true;
          authority.native.assertReceipt();
        }
      } else if (authority?.native || !beforeDispatch || authority?.preserveWriteError) assertCurrent();
      return result;
    } catch (error) {
      if (error instanceof RequestNotSentError) throw error.cause ?? error;
      if (dispatched && !preparingReply && !authority?.preserveWriteError && !(error instanceof ChatResponseError && error.status >= 400 && error.status < 500 && error.status !== 408)) {
        if (authority?.native) authority.native.uncertain = true;
        throwIpcError('RESULT_UNKNOWN', 'The group write was dispatched without a receipt');
      }
      throw error;
    }
  };

  const backgroundRead = <T>(route: string) =>
    writeAuthority.exit(() => nativeGrant.exit(() => request<T>(route, 'GET', undefined, undefined, true)));
  const threadDecorations = createHostThreadDecorations({
    scope: self => ({ key: JSON.stringify([historyKey(self), ports.profileHeld()]), current: captureScope() }),
    async threadPage(room, rootId, limit, before) {
      const query = new URLSearchParams({ threadRootId: chatId.parse(rootId), limit: String(limit), ...(before ? { before } : {}) });
      const rows = await backgroundRead<Message[]>(`/conversations/${chatId.parse(room)}/messages?${query}`);
      if (!Array.isArray(rows)) throw new Error('INVALID_CHAT_RESPONSE');
      return rows;
    },
    async message(room, messageId) {
      try {
        const source = await backgroundRead<Message>(`/conversations/${chatId.parse(room)}/messages/${chatId.parse(messageId)}`);
        return source?.id === messageId && Array.isArray(source.content) ? source : null;
      } catch (error) {
        if (error instanceof ChatResponseError && [403, 404, 410].includes(error.status)) return null;
        throw error;
      }
    },
    filled: room => emitChanged(room),
  });
  const threadIndex = createHostThreadIndex({
    scope: self => ({ key: JSON.stringify([historyKey(self), ports.profileHeld()]), current: captureScope() }),
    cache(self, current) {
      const endpoint = ports.endpoint?.();
      return endpoint && !ports.profileHeld() ? createChatThreadIndexCache(endpoint, () => self, current, 'host-chat-thread-index') : null;
    },
    async mainPage(room, before, limit) {
      const query = new URLSearchParams({ limit: String(limit), before });
      const rows = await backgroundRead<Message[]>(`/conversations/${chatId.parse(room)}/messages?${query}`);
      if (!Array.isArray(rows)) throw new Error('INVALID_CHAT_RESPONSE');
      return rows;
    },
    threads: (self, room) => threadDecorations.threads(self, room),
    forgetThreads: room => threadDecorations.forget(room),
    changed: room => writeAuthority.exit(() => emitChanged(room)),
    now: () => now(),
  });

  function readLocalProfilesSync(botIds?: string[]) {
    assertController();
    const query = getDbClient().drizzle.select({ id: botProfiles.id, avatar: botProfiles.avatar,
      avatarColor: botProfiles.avatarColor, status: botProfiles.status, displayName: botProfiles.displayName,
      description: botProfiles.description }).from(botProfiles);
    if (!botIds) return query.all();
    return botIds.length ? query.where(inArray(botProfiles.id, [...new Set(botIds)])).all() : [];
  }
  async function readLocalProfiles(botIds: string[]) {
    return readLocalProfilesSync(botIds);
  }
  function identityRetryAt(error: unknown, time: number): number {
    if (!(error instanceof ChatResponseError)) return 0;
    const cooldown = [401, 429].includes(error.status) ? time + CHAT_AUTH_RETRY_MS : 0;
    return Math.max(error.retryAt ?? 0, cooldown);
  }
  async function readIdentity(api: ChatRequest = request, includeLocalProfiles = true) {
    const [meRead, actorsRead] = await Promise.allSettled([readChatMe(api), readChatActors(api)]);
    if (meRead.status === 'rejected') {
      const time = now();
      if (actorsRead.status === 'rejected' && identityRetryAt(actorsRead.reason, time) > identityRetryAt(meRead.reason, time))
        throw actorsRead.reason;
      throw meRead.reason;
    }
    if (actorsRead.status === 'rejected') throw actorsRead.reason;
    assertController();
    return groupIdentity(meRead.value, actorsRead.value, includeLocalProfiles);
  }
  function groupIdentity(me: ChatMe, actors: readonly Actor[], includeLocalProfiles: boolean) {
    const self = chatId.parse(me?.actor?.id);
    if (!Array.isArray(actors)) throw new Error('INVALID_CHAT_RESPONSE');
    const directory = new Map(actors.filter(actor => actor && chatId.safeParse(actor.id).success).map(actor => [actor.id, actor]));
    const selfDeviceId = me.deviceId ?? null;
    const assistant = groupAssistantId(me);
    const capabilities = {
      ...chatGroupCapabilities(me),
      supportsListRemoval: false, supportsMemberAvatar: false, supportsMessageReaders: false,
      supportsPersonalMentionHistory: false, groupAssistant: false,
    };
    const profileIds = [...directory.values()].flatMap(actor => actor.kind === 'bot' && actor.externalId ? [actor.externalId] : []);
    const profileIdSet = new Set(profileIds);
    if (includeLocalProfiles) for (const id of profileIdSet) seenUnmatchedActiveBots.delete(id);
    let profiles = new Map((includeLocalProfiles ? readLocalProfilesSync(profileIds) : [])
      .map(profile => [profile.id, profile]));
    const botId = (actorId: string) => {
      const actor = directory.get(actorId);
      return actor?.kind === 'bot' ? actor.externalId || undefined : undefined;
    };
    const projection = createChatGroupProjection({
      selfId: () => self, selfDeviceId: () => selfDeviceId, assistantActorId: () => assistant,
      canChooseAssistantComputer: () => me.capabilities?.groupAssistantDevice === 1, botId,
      supportsTopicLock: () => capabilities.supportsTopicLock === true,
      supportsTopicRename: () => capabilities.supportsTopicRename === true,
      localBot: actorId => profiles.get(botId(actorId) ?? ''),
      actorHome: actorId => directory.get(actorId)?.homeDeviceId,
      attachmentName: block => chatAttachmentName(block, ports.untitledAttachment ?? (() => 'Attachment')),
      attachment: (_roomId, mediaId, name) => attachmentPlaceholder(mediaId, name),
    });
    return { self, selfDeviceId, directory, assistant, capabilities, profileIds, projection, me, botId,
      syncLocalProfiles() {
        const rows = readLocalProfilesSync();
        const next = new Map(rows.filter(profile => profileIdSet.has(profile.id)).map(profile => [profile.id, profile]));
        const changed = next.size !== profiles.size || [...next].some(([id, row]) => {
          const prev = profiles.get(id);
          return !prev || prev.status !== row.status || prev.displayName !== row.displayName
            || prev.avatar !== row.avatar || prev.avatarColor !== row.avatarColor || prev.description !== row.description;
        });
        if (changed) profiles = next;
        const activeUnmatched = new Set(rows.filter(row => row.status === 'active' && !profileIdSet.has(row.id)).map(row => row.id));
        for (const id of seenUnmatchedActiveBots) if (!activeUnmatched.has(id)) seenUnmatchedActiveBots.delete(id);
        let unknownActive = false;
        for (const id of activeUnmatched) {
          if (!seenUnmatchedActiveBots.has(id)) {
            seenUnmatchedActiveBots.add(id);
            unknownActive = true;
          }
        }
        return { changed, unknownActive };
      },
      executionDirectory: {
        actors: [...directory.values()],
        localBot: (actorId: string) => profiles.get(botId(actorId) ?? ''),
      },
    };
  }
  const identity = (read = readIdentity) => identityCache.fresh() ?? identityCache.pending() ?? identityCache.refresh(read, captureScope());
  type Identity = Awaited<ReturnType<typeof identity>>;

  function stopExecution() {
    executionGeneration++;
    executionScope = undefined;
    activeIdentity = undefined;
    starting = undefined;
    ownershipDirty = false;
    seenUnmatchedActiveBots.clear();
    clearTimeout(startupRetry); startupRetry = undefined;
    startupFailures = 0;
    unavailableUntil = 0;
    const previous = execution;
    execution = undefined;
    previous?.dispose();
  }
  function activeExecution() {
    if (!execution?.current()) throw new Error('CHAT_UNAVAILABLE');
    return execution;
  }
  function scheduleStartupRetry(current: () => boolean) {
    const delay = Math.max(1, Math.min(60_000, unavailableUntil - now()));
    startupRetry = setTimeout(() => {
      startupRetry = undefined;
      if (!current()) return;
      if (now() < unavailableUntil) scheduleStartupRetry(current);
      else refreshExecution();
    }, delay);
    startupRetry.unref();
  }
  function refreshExecution() {
    const install = ports.execution;
    const deviceId = install?.deviceId();
    const owner = getCurrentDbClientSnapshot();
    const endpoint = ports.endpoint?.();
    if (!install || !deviceId || !owner || !endpoint || !changes || disposed || isAppSessionBoundaryPending() || ports.profileHeld()) {
      if (executionScope) stopExecution();
      return;
    }
    if (executionScope && !executionScope()) stopExecution();
    if (execution?.current()) {
      try {
        const synced = activeIdentity?.syncLocalProfiles();
        if (synced?.changed) clearGroupReads();
        execution.refreshOwnership(synced?.unknownActive === true);
      } catch (error) {
        install.log(chatErrorDiagnostic(error));
        execution.refreshOwnership();
      }
      return;
    }
    if (starting) { ownershipDirty = true; return; }
    if (now() < unavailableUntil) return;
    clearTimeout(startupRetry); startupRetry = undefined;
    const generation = ++executionGeneration;
    const hold = ports.profileHoldGeneration();
    const current = () => !disposed && executionGeneration === generation && !isAppSessionBoundaryPending() && !ports.profileHeld()
      && owner === getCurrentDbClientSnapshot() && deviceId === install.deviceId() && endpoint === ports.endpoint?.()
      && hold === ports.profileHoldGeneration();
    executionScope = current;
    const controller = new AbortController();
    const assertCurrent = () => { if (!current()) throw new Error('OWNER_CHANGED'); };
    const executionRequest: ChatRequest = async <T>(route: string, method = 'GET', body?: unknown, actorId?: string) => {
      assertCurrent();
      const result = writeAuthority.getStore()?.native
        ? await request<T>(route, method, body, actorId)
        : await ports.request<T>(route, controller.signal, method, body, actorId, assertCurrent);
      assertCurrent();
      return result;
    };
    const pending = identity().then(person => {
      if (!current()) return;
      if (!supportsHostGroupExecution(person.me, deviceId)) {
        startupFailures = 0;
        unavailableUntil = now() + LIST_TTL_MS;
        return;
      }
      activeIdentity = person;
      const liveProjection = {
        isCompanion: (...args: Parameters<Identity['projection']['isCompanion']>) => (activeIdentity ?? person).projection.isCompanion(...args),
        memberName: (...args: Parameters<Identity['projection']['memberName']>) => (activeIdentity ?? person).projection.memberName(...args),
        publicMemberName: (...args: Parameters<Identity['projection']['publicMemberName']>) => (activeIdentity ?? person).projection.publicMemberName(...args),
        agentMemberName: (...args: Parameters<Identity['projection']['agentMemberName']>) => (activeIdentity ?? person).projection.agentMemberName(...args),
        messageView: (...args: Parameters<Identity['projection']['messageView']>) => (activeIdentity ?? person).projection.messageView(...args),
        isAssistant: (...args: Parameters<Identity['projection']['isAssistant']>) => (activeIdentity ?? person).projection.isAssistant(...args),
      };
      const scope = { owner, endpoint, deviceId, actorId: person.self, current, request: executionRequest };
      const bindings = install.bind(scope);
      const bound = createHostGroupExecutionEntry(scope, {
        ...bindings, assertController, me: person.me, assistant: person.assistant, projection: liveProjection,
        snapshot: id => validatedSnapshot(executionRequest, id), controllerSnapshot: snapshot,
        controllerDirectSnapshot: id => validatedSnapshot(request, id, 'direct'),
        controllerRequest: request, feed: changes, changed: emitChanged, directory: person.executionDirectory,
        outboxReceipt: () => writeAuthority.getStore()?.acknowledge,
        rethrowOutboxError(error) {
          const authority = writeAuthority.getStore();
          if (!authority?.signal) return;
          if (isIpcError(error)) throw error;
          authority.assertCurrent();
        },
        async refreshActors() {
          const refreshed = await (identityCache.pending() ?? identityCache.refresh(readIdentity, captureScope()));
          if (!current() || refreshed.self !== person.self || !supportsHostGroupExecution(refreshed.me, deviceId)) {
            stopExecution();
            throw new Error('OWNER_CHANGED');
          }
          activeIdentity = refreshed;
          return refreshed.executionDirectory;
        },
      });
      execution = { ...bound, bindings, dispose() { controller.abort(); bound.dispose(); } };
      startupFailures = 0;
      unavailableUntil = 0;
      emitChanged('');
      if (ownershipDirty) {
        ownershipDirty = false;
        refreshExecution();
      }
    }).catch(error => {
      if (!current()) return;
      install.log(chatErrorDiagnostic(error));
      if (error instanceof ZodError || (error instanceof ChatResponseError && !retryableResponse(error))) {
        startupFailures = 0;
        unavailableUntil = now() + LIST_TTL_MS;
        return;
      }
      const time = now();
      unavailableUntil = Math.max(identityRetryAt(error, time), time + chatWorkBackoffMs(++startupFailures));
      scheduleStartupRetry(current);
    }).finally(() => { if (starting === pending) starting = undefined; });
    starting = pending;
  }

  const safe = async <T>(run: () => Promise<T>) => {
    try { return { ok: true as const, ...await run() }; }
    catch (error) {
      if (isIpcError(error)) throw error;
      return chatGroupFailure(error instanceof ZodError ? new Error('INVALID_PARAMS') : error);
    }
  };
  const validatedSnapshot = async (api: ChatRequest, id: string, kind: 'group' | 'direct' = 'group', mismatch = 'CONVERSATION_NOT_FOUND') => {
    const value = await readChatSnapshot(api, id);
    if (!value?.room || value.room.id !== id || !Array.isArray(value.members) || !Array.isArray(value.messages)) throw new Error('CONVERSATION_NOT_FOUND');
    if (kind === 'direct' ? value.room.kind !== 'direct' : !isGroupRoom(value.room)) throw new Error(mismatch);
    if (writeAuthority.getStore()?.native && kind === 'group') nativeGrant.getStore()?.verify(value);
    return value;
  };
  const snapshot = (id: string) => validatedSnapshot(request, id);
  const historySnapshot = async (cache: ChatHistory, id: string, direct: boolean) => {
    const value = await cache.snapshot<Snapshot>(id);
    if (!value?.room || value.room.id !== id || !Array.isArray(value.members) || !Array.isArray(value.messages)) throw new Error('CONVERSATION_NOT_FOUND');
    if (direct ? value.room.kind !== 'direct' : !isGroupRoom(value.room)) throw new Error('NOT_A_GROUP');
    return value;
  };
  const listRooms = async (
    api: ChatRequest = request,
    visible = (room: Room) => !room.archived,
    desktop = false,
  ): Promise<Room[]> => {
    const rooms: Room[] = [];
    let after: string | undefined;
    const cursors = new Set<string>();
    for (let pageNumber = 1; ; pageNumber++) {
      const page = await readChatRooms(api, after);
      if (!Array.isArray(page) || page.length > 100) throw new Error('INVALID_CHAT_RESPONSE');
      const joined = page.filter(room => room.state === 'joined' && isGroupRoom(room) && visible(room));
      if (desktop) {
        rooms.push(...joined.filter(room => !inactiveRoom(room)), ...joined.filter(inactiveRoom));
      } else {
        rooms.push(...joined.slice(0, MAX_GROUPS - rooms.length));
      }
      if (page.length < 100 || (!desktop && (pageNumber === MAX_LIST_PAGES || rooms.length === MAX_GROUPS))) return rooms;
      const next = chatId.parse(page.at(-1)?.id);
      if (cursors.has(next)) throw new Error('INVALID_CHAT_RESPONSE');
      cursors.add(next);
      after = next;
    }
  };

  const mainChatForPreview = (read: ChatRequest, s: Snapshot, mainChat: Message[] = []) =>
    !inactiveRoom(s.room) && s.messages.length && !botGroupListMessage(s.messages) && !botGroupListMessage(mainChat)
      ? readBotGroupListMessagePage(query => readChatMessages(read, s.room.id, query))
      : Promise.resolve(mainChat);

  async function detail(
    id: string,
    summaryOnly: boolean,
    includeExecution = false,
    assistantIdsForRoom?: (roomId: string) => string[],
    window: DetailOptions = {},
  ): Promise<BotGroupDetail> {
    const current = captureScope();
    const direct = window.conversationKind === 'direct';
    const roomCache = window.history;
    const [person, value] = await Promise.all([identity(),
      roomCache ? historySnapshot(roomCache, id, direct) : validatedSnapshot(request, id, direct ? 'direct' : 'group', 'NOT_A_GROUP')]);
    const cacheGeneration = roomCache ? (value as Snapshot & { cacheGeneration?: string }).cacheGeneration : undefined;
    const { projection } = person;
    const s = projection.shownSnapshot(value);
    window.observe?.(!departedSnapshot(value, person.self));
    const assistantDevice = s.room.assistant_device_id ?? null;
    const limit = window.limit ?? MAX_MESSAGES;
    const latest = window.beforeSequence === undefined && window.afterSequence === undefined;
    const query = new URLSearchParams({ limit: String(limit) });
    if (window.beforeSequence !== undefined) query.set('before', String(window.beforeSequence));
    if (window.afterSequence !== undefined) query.set('after', window.afterSequence);
    const page = summaryOnly ? [] : roomCache ? await roomCache.page<Message>(id, query) : await readChatMessages(request, id, query);
    if (!Array.isArray(page)) throw new Error('INVALID_CHAT_RESPONSE');
    const visible = projection.shownMessages(page, s.members, assistantDevice);
    const ownerMembers = direct ? [] : s.room.assistant === false ? s.members.filter(member => !projection.isAssistant(member)) : s.members;
    const messages = projection.messageViews(id, visible, s.members, ownerMembers, assistantDevice,
      undefined, undefined, undefined, s.room.chat_mode)
      .filter(message => !message.threadRootId).sort((a, b) => a.sequence - b.sequence);
    const sourceRead = !summaryOnly && roomCache ? await roomCache.projection<Message>(id, [...window.sourceMessageIds ?? []]) : undefined;
    const sourceVisible = sourceRead ? projection.shownMessages(sourceRead.messages, s.members, assistantDevice) : [];
    const messageUpdates = sourceRead ? projection.messageViews(id, sourceVisible, s.members, ownerMembers, assistantDevice,
      undefined, undefined, undefined, s.room.chat_mode) : undefined;
    if (!summaryOnly) receipts.mark([...messages, ...messageUpdates ?? []],
      receipts.positions(person.self, chatGroupCapabilities(person.me).supportsMessageReaders, id, s, [...visible, ...sourceRead?.messages ?? []]));
    const g2 = includeExecution && !direct ? activeExecution() : undefined;
    const executionDetail = g2 ? await g2.detail({ ...s, messages: visible }) : undefined;
    const reads = !direct && !summaryOnly && s.reads
      ? new Map(s.reads.filter(read => /^\d{1,30}$/.test(read.read_seq)).map(read => [read.thread_key, BigInt(read.read_seq)]))
      : undefined;
    if (reads) for (const view of [...messages, ...messageUpdates ?? []]) {
      if (!view.threadRootId && (view.replyCount ?? 0) > 0) view.threadUnread = threadUnread(view.id, s.messages, reads, person.self, s.mentionReadIds);
    }
    const threadWritable = !!roomCache && !!cacheGeneration && !!window.canCommit && latest && !direct && !summaryOnly;
    const loadedIndex = reads && threadWritable ? await threadIndex.load(person.self, id) : null;
    if (!current()) throw new Error('OWNER_CHANGED');
    const decorated = summaryOnly || direct ? undefined : threadDecorations.decorate(person.self, id, {
      views: [...messages, ...messageUpdates ?? []], page: [...visible, ...sourceVisible], snapshot: s.messages,
      complete: value.messages.length < MAX_MESSAGES, shownShares: window.shownShares, versioned: window.shareVersions === true,
      view: message => projection.messageView(message, s.members, ownerMembers),
      shareable: rows => projection.messageViews(id, projection.shownMessages(rows, s.members, assistantDevice), s.members, ownerMembers),
      sharer: sharerId => [...person.directory.values()].find(actor => actor.externalId === sharerId)?.id ?? sharerId,
      attachmentName: block => chatAttachmentName(block, ports.untitledAttachment ?? (() => 'Attachment')),
    });
    const threadState = reads ? threadIndex.summaries(person.self, id, {
      s, page: visible, rawSnapshot: value.messages, rawPage: page, reads, writable: threadWritable, latestPage: latest,
      canCommit: window.canCommit,
      hydrate: !person.capabilities.supportsGroupThreadIndex && window.includeHistoricalThreads === true,
      historyRevision: cacheGeneration, cachedMessages: roomCache?.cachedMessages<Message>(id) ?? [],
      shown: rows => projection.shownMessages(rows, s.members, assistantDevice),
      view: (message, ownerMembers) => projection.messageView(message, s.members, ownerMembers),
      memberName: projection.memberName, isAssistant: projection.isAssistant, botId: person.botId,
      unread: rootId => threadUnread(rootId, s.messages, reads, person.self, s.mentionReadIds),
      attachmentName: block => chatAttachmentName(block, ports.untitledAttachment ?? (() => 'Attachment')),
    }, loadedIndex) : undefined;
    const reactionState = reactions.read(person.self, id);
    const mainChat = direct ? [] : !latest ? await mainChatForPreview(request, s, s.messages)
      : summaryOnly || page.length === limit ? await mainChatForPreview(request, s, page) : page;
    const threadMutationSignature = direct ? undefined
      : botGroupThreadMutationSignature(s.historicalMutationCursor, s.deletedRootIds, s.historicalTailCursor);
    const sequences = visible.length === page.length ? [] : page.map(message => Number(message.seq));
    const forward = window.afterSequence === undefined ? {} : {
      forwardCursor: page.length === limit
        ? page.map(message => String(message.seq)).filter(seq => /^\d+$/.test(seq))
          .reduce<string | null>((newest, seq) => newest === null || BigInt(seq) > BigInt(newest) ? seq : newest, null)
        : null,
    };
    if (!current()) throw new Error('OWNER_CHANGED');
    if (roomCache && roomCache.generation(id) !== cacheGeneration) throw new Error('CHAT_HISTORY_CHANGED');
    if (!summaryOnly && !writeAuthority.getStore()) historyWriter.exit(() => changes?.watchRoom(person.self, id, s.cursor));
    const assistantIds = assistantIdsForRoom
      ? assistantIdsForRoom(id)
      : (execution?.current() ? execution.assistantSessionIdsForRoom(id) : []);
    return {
      ...projection.summary(s, direct, summaryOnly || includeExecution
        ? { ...person.capabilities, groupAssistant: person.assistant !== null }
        : person.capabilities, mainChat),
      ...(assistantIds.length ? { assistantSessionIds: assistantIds } : {}),
      ...(!summaryOnly ? projection.readPosition(s) : {}),
      ...(!direct && person.capabilities.supportsGroupThreadIndex ? { supportsGroupThreadIndex: true } : {}),
      ...(reads ? { threadReadSignature: botGroupThreadReadSignature(s.reads, s.mentionReadIds) } : {}),
      ...(threadMutationSignature ? { threadMutationSignature } : {}),
      ...(direct ? { teammateActivity: teammateChatActivity({ executions: [], plans: [], archived: s.room.archived }) } : {}),
      projectDir: null, speakingBotIds: [], planningBotId: null, openPlan: null,
      messages, hasMoreBefore: !summaryOnly && page.length === limit,
      ...(sequences.length ? { pageOldestSequence: Math.min(...sequences), pageNewestSequence: Math.max(...sequences) } : {}),
      ...forward,
      ...(cacheGeneration ? { historyRevision: cacheGeneration } : {}),
      ...(messageUpdates ? { messageUpdates } : {}),
      ...(decorated && window.shareVersions ? { threadShareVersion: decorated.version } : {}),
      ...(decorated && Object.keys(decorated.updates).length ? { threadShareUpdates: decorated.updates } : {}),
      ...threadState,
      ...reactionState,
      round: { status: 'idle', speakers: [], canContinue: false, canStop: false }, plans: [], ...executionDetail,
    };
  }

  const fresh = <T>(read: GroupRead<T> | undefined) => read?.current() && now() < read.freshUntil ? read.promise : undefined;
  const startRead = <T>(run: () => Promise<T>, onFail: (entry: GroupRead<T>) => void, ttlFromCompletion = false): GroupRead<T> => {
    const current = captureScope();
    const entry = { current, freshUntil: ttlFromCompletion ? Infinity : now() + LIST_TTL_MS, promise: run().then(result => {
      if (!current()) throw new Error('OWNER_CHANGED');
      if (ttlFromCompletion) entry.freshUntil = now() + LIST_TTL_MS;
      return result;
    }).catch(error => { onFail(entry); throw error; }) };
    return entry;
  };
  const cachedRooms = () => fresh(roomsRead) ?? (roomsRead = startRead(() => listRooms(), entry => {
    if (roomsRead === entry) roomsRead = undefined;
  })).promise;
  const readSummary = <T>(reads: Map<string, GroupRead<T>>, id: string, run: () => Promise<T>) => {
    const cached = fresh(reads.get(id));
    if (cached) return cached;
    const entry = startRead(run, failed => {
      if (reads.get(id) === failed) reads.delete(id);
    });
    reads.set(id, entry);
    return entry.promise;
  };
  const listGroupSummaries = () => fresh(listRead) ?? (listRead = startRead(async () => {
    const rooms = await cachedRooms();
    const visible = new Set(rooms.map(room => room.id));
    for (const id of summaryReads.keys()) if (!visible.has(id)) summaryReads.delete(id);
    const activeExec = execution?.current() ? execution : undefined;
    const sharedAssistantIds = activeExec?.createAssistantSessionIdsLookup(() => assistantOwnershipRevision);
    const assistantIdsForRoom = sharedAssistantIds
      ? (roomId: string) => (activeExec?.current() && execution === activeExec ? sharedAssistantIds(roomId) : [])
      : undefined;
    const projected = await settleBounded(rooms, SUMMARY_CONCURRENCY, room =>
      readSummary(summaryReads, room.id, () => detail(room.id, true, false, assistantIdsForRoom)));
    return projected.flatMap(item => item.status === 'fulfilled' ? [item.value] : []);
  }, failed => { if (listRead === failed) listRead = undefined; })).promise;

  async function readDesktopRoster(
    read: ChatRequest,
    rosterCurrent: () => boolean,
    activeExec: typeof execution,
    sessionRoomIds: () => readonly string[],
  ) {
    const person = await readIdentity(read, false);
    const desktopCapabilities = chatGroupCapabilities(person.me);
    const visibility = createConversationListState();
    if (desktopCapabilities.supportsListRemoval) await visibility.sync(read);
    const candidates = activeExec?.current() ? await activeExec.collectLocalCloudRoomIds(sessionRoomIds()).catch(() => []) : [];
    const joinedRoomIds = new Set<string>();
    const dissolvedRoomIds = new Set<string>();
    const rooms = await listRooms(read, room => {
      joinedRoomIds.add(room.id);
      if (room.dissolved_at) dissolvedRoomIds.add(room.id);
      return !visibility.hidden(room.id);
    }, true);
    if (candidates.length && execution === activeExec && activeExec?.current() && rosterCurrent()) {
      void activeExec.reconcileRooms(candidates, joinedRoomIds, dissolvedRoomIds, id => visibility.hidden(id), rosterCurrent).catch(() => {});
    }
    return { person, desktopCapabilities, rooms };
  }

  async function readDesktopList(): Promise<DesktopGroupList> {
    const current = captureScope();
    const read: ChatRequest = async <T>(route: string, method = 'GET') => {
      if (!current()) throw new Error('OWNER_CHANGED');
      if (method !== 'GET') throwIpcError('PERMISSION_DENIED', 'Group listing is read-only');
      const deferred = desktopRateLimit;
      if (deferred?.current() && now() < deferred.retryAt) {
        throw new ChatResponseError('RATE_LIMITED', 429, deferred.retryAt);
      }
      try { return await request<T>(route, 'GET', undefined, undefined, true); }
      catch (error) {
        const retryAt = rateLimitDeadline(error, LIST_TTL_MS, now());
        if (current() && retryAt !== undefined && (!desktopRateLimit?.current() || desktopRateLimit.retryAt < retryAt)) {
          desktopRateLimit = { current, retryAt };
        }
        throw error;
      }
    };
    const activeExec = execution?.current() ? execution : undefined;
    const sharedAssistantIds = activeExec?.createAssistantSessionIdsLookup(() => assistantOwnershipRevision);
    let roster = fresh(desktopRosterRead);
    if (!roster) {
      desktopSummaryReads.clear();
      const entry: NonNullable<typeof desktopRosterRead> = startRead(
        () => readDesktopRoster(read, () => current() && desktopRosterRead === entry,
          activeExec, () => sharedAssistantIds?.trackedRoomIds() ?? []),
        failed => { if (desktopRosterRead === failed) desktopRosterRead = undefined; },
      );
      desktopRosterRead = entry;
      roster = entry.promise;
    }
    const { person, desktopCapabilities, rooms } = await roster;
    const projected = await settleBounded(rooms, SUMMARY_CONCURRENCY, room =>
      readSummary(desktopSummaryReads, room.id, async () => {
        const projection = person.projection;
        const snapshot = inactiveRoom(room)
          ? { room: { ...room, topic: room.topic ?? '', description: room.description ?? '' }, members: [], messages: [], cursor: '' }
          : projection.shownSnapshot(await validatedSnapshot(read, room.id));
        const mainChat = await mainChatForPreview(read, snapshot);
        const cursor = inactiveRoom(snapshot.room) ? null : snapshot.cursor;
        if (cursor !== null && !/^\d+$/.test(cursor)) throw new Error('INVALID_CHAT_RESPONSE');
        const assistantIds = inactiveRoom(snapshot.room) || !activeExec?.current() || execution !== activeExec || !sharedAssistantIds
          ? []
          : sharedAssistantIds(room.id);
        return { summary: desktopGroupSummary(projection, desktopCapabilities, snapshot, mainChat, assistantIds), cursor };
      }));
    const deferred = desktopRateLimit;
    if (deferred?.current() && now() < deferred.retryAt) throw new ChatResponseError('RATE_LIMITED', 429, deferred.retryAt);
    return { self: person.self, rooms: settledValues(projected) };
  }

  async function hiddenChatGroups(input: unknown, ctx: HostIpcHandlerContext) {
    const action = hiddenChatGroupsAction.safeParse(input);
    if (!action.success) throwIpcError('INVALID_PARAMS', 'Invalid hidden group action');
    const db = getCurrentDbClientSnapshot();
    if (!db || db.userId !== ctx.owner.dataOwnerId) throwIpcError('OWNER_CHANGED', 'Group account changed');
    const ownerCurrent = captureScope(false);
    const list = personalList;
    const stillCurrent = () => ownerCurrent() && list === personalList;
    ctx.registerReplyCheck?.(stillCurrent);
    const generation = ports.profileHoldGeneration();
    const assertCurrent = () => {
      ctx.signal.throwIfAborted();
      ctx.assertCallerAuthorized?.();
      if (!stillCurrent()) throwIpcError('OWNER_CHANGED', 'Group account changed');
      if (action.data.type === 'restore' && (ports.profileHeld() || generation !== ports.profileHoldGeneration())) {
        throwIpcError('PRECONDITION_FAILED', 'Group profile ownership changed');
      }
    };
    try {
      assertCurrent();
      const api: ChatRequest = (route, method = 'GET', body) => request(route, method, body, undefined, method === 'GET');
      const person = await identity(() => readIdentity(api));
      assertCurrent();
      const result = await writeAuthority.run({ assertCurrent, signal: ctx.signal, singleDispatch: true }, () =>
        runHiddenChatGroups(action.data, list, api, chatGroupCapabilities(person.me).supportsListRemoval, () => {
          if (stillCurrent()) emitChanged('');
        }));
      if (!stillCurrent()) throwIpcError('OWNER_CHANGED', 'Group account changed');
      return { ok: true as const, ...result };
    } catch (error) {
      if (action.data.type === 'restore' && stillCurrent()
        && (error instanceof InvalidConversationListReceipt || (isIpcError(error) && error.code === 'RESULT_UNKNOWN'))) {
        clearGroupReads();
      }
      if (isIpcError(error)) throw error;
      const retryAt = rateLimitDeadline(error, LIST_TTL_MS, now());
      if (error instanceof InvalidConversationListReceipt) throwIpcError('RESULT_UNKNOWN', 'The group restore receipt could not be verified');
      const errorCode = retryAt === undefined ? missingGroupCode(chatErrorDiagnostic(error).code) : 'RATE_LIMITED';
      return { ok: false as const, errorCode, ...(retryAt !== undefined ? { retryAt } : {}) };
    }
  }

  async function listDesktopGroups() {
    const current = captureScope();
    try {
      const reading = fresh(desktopListRead) ?? (desktopListRead = startRead(readDesktopList, failed => {
        if (desktopListRead === failed) desktopListRead = undefined;
      }, true)).promise;
      const { self, rooms } = await reading;
      if (!current()) throw new Error('OWNER_CHANGED');
      const groups = rooms.map(room => room.summary);
      desktopInactiveRooms = new Set(groups.filter(group => group.archived).map(group => group.id));
      const priority = ({ summary }: DesktopGroupRead) => Number(summary.notificationMode === 'all');
      const watchOrder = rooms.slice().sort((left, right) => priority(left) - priority(right));
      const scopes = new Map(watchOrder.map(({ summary, cursor }) => [summary.id, cursor]));
      changes?.watchDesktopList(self, scopes);
      return { ok: true as const, groups };
    } catch (error) {
      if (!current()) return chatGroupFailure(new Error('OWNER_CHANGED'));
      if (isIpcError(error)) throw error;
      const retryAt = rateLimitDeadline(error, LIST_TTL_MS, now());
      return { ...chatGroupFailure(error), ...(retryAt !== undefined ? { retryAt } : {}) };
    }
  }

  async function upgradedRoom(id: string, check: () => void) {
    const url = ports.endpoint?.();
    const current = captureScope(false);
    const live = () => {
      check();
      if (!current()) throw new Error('OWNER_CHANGED');
    };
    live();
    if (!url) throw new Error('CHAT_UNAVAILABLE');
    const person = await identity();
    live();
    let found: ReturnType<ReturnType<typeof chatMigrationReceipts>['inspect']>;
    try { found = chatMigrationReceipts(url, person.self, current).inspect(id); } catch (error) {
      if (error instanceof ZodError) return null;
      throw error;
    }
    live();
    if (found.source === 'missing') return null;
    if (found.source === 'failed') throw new Error('IMPORT_PENDING');
    return found.value;
  }

  function departed(state: ChatHistoryState | null, self: string) {
    if (!state) return true;
    const room = (state.snapshot.room as { state?: string }).state;
    return (!!room && room !== 'joined') || !!state.snapshot.members?.some(member => member.id === self && member.state !== 'joined');
  }

  function openRoomHistory(person: Identity, store: HostGroupHistoryStore) {
    const endpoint = ports.endpoint?.();
    if (!endpoint || ports.profileHeld()) return undefined;
    const key = historyKey(person.self);
    if (roomHistory?.key !== key || !roomHistory.current()) {
      const current = captureScope();
      const sameOwner = captureScope(false);
      const backing = store(endpoint, person.self, person.self, current);
      const guarded: ChatHistoryStore = {
        read: room => backing.read(room),
        write(room, state, delta) {
          const allowed = historyWriter.getStore();
          if (allowed && !allowed() && !departed(state, person.self)) throw new Error('CHAT_READ_INTERRUPTED');
          return backing.write(room, state, delta);
        },
      };
      roomHistory = { key, self: person.self, person, current, sameOwner, value: createChatHistory({
        api: route => request(route), store: guarded, current,
        newGeneration: randomUUID, readerId: person.self, coalesceWrites: true,
      }) };
    }
    roomHistory.person = person;
    return roomHistory.value;
  }

  function firstGroupPage(id: string, saved: BotGroupDetail | null): BotGroupDetail | null {
    const active = roomHistory && followedHistory(roomHistory.self);
    let live: (Snapshot & { cacheGeneration: string }) | undefined;
    try { live = active?.value.committedSnapshot<Snapshot>(id); } catch { live = undefined; }
    if (!active || !live || !isGroupRoom(live.room)) return saved;
    if ((live.room.state && live.room.state !== 'joined') || live.members.some(member => member.id === active.self && member.state !== 'joined')) return null;
    const { person } = active;
    const { projection } = person;
    const s = projection.shownSnapshot(live);
    const previous = saved?.historyRevision === live.cacheGeneration ? saved : null;
    const assistantDevice = s.room.assistant_device_id ?? null;
    const ownerMembers = s.room.assistant === false ? s.members.filter(member => !projection.isAssistant(member)) : s.members;
    const visible = projection.shownMessages(s.messages, s.members, assistantDevice);
    const projected = projection.messageViews(id, visible, s.members, ownerMembers, assistantDevice,
      undefined, undefined, undefined, s.room.chat_mode);
    const messages = projected.filter(message => !message.threadRootId).sort((a, b) => a.sequence - b.sequence);
    receipts.mark(messages, receipts.positions(person.self, chatGroupCapabilities(person.me).supportsMessageReaders, id, s));
    const reads = s.reads
      ? new Map(s.reads.filter(read => /^\d{1,30}$/.test(read.read_seq)).map(read => [read.thread_key, BigInt(read.read_seq)]))
      : undefined;
    if (reads) for (const view of messages) {
      if ((view.replyCount ?? 0) > 0) view.threadUnread = threadUnread(view.id, s.messages, reads, person.self, s.mentionReadIds);
    }
    const sources = new Map<string, Message | null>(s.messages.map(message => [message.id, message]));
    const shareable = new Map(projection.messageViews(id, projection.shownMessages(s.messages.filter(isShareableThreadReply), s.members, assistantDevice), s.members, ownerMembers)
      .map(view => [view.id, view]));
    const byId = new Map(messages.map(message => [message.id, message]));
    for (const message of visible) {
      const card = readBotGroupThreadShareCard(message);
      const view = card && byId.get(message.id);
      if (card && view) view.threadShare = projectThreadShare(card, sources, shareable, message.authorId, threadDecorations.version(person.self, id));
    }
    const threadMutationSignature = botGroupThreadMutationSignature(s.historicalMutationCursor, s.deletedRootIds, s.historicalTailCursor);
    const sequences = visible.length === live.messages.length ? [] : live.messages.map(message => Number(message.seq));
    const capabilities = execution?.current() ? { ...person.capabilities, groupAssistant: person.assistant !== null } : person.capabilities;
    return {
      projectDir: null, speakingBotIds: [], planningBotId: null, openPlan: null, plans: [],
      round: { status: 'idle', speakers: [], canContinue: false, canStop: false },
      ...previous,
      ...projection.summary(s, false, capabilities, s.messages),
      ...projection.readPosition(s),
      ...(person.capabilities.supportsGroupThreadIndex ? { supportsGroupThreadIndex: true } : {}),
      ...(reads ? { threadReadSignature: botGroupThreadReadSignature(s.reads, s.mentionReadIds) } : {}),
      ...(threadMutationSignature ? { threadMutationSignature } : {}),
      historyRevision: live.cacheGeneration, messages, hasMoreBefore: live.messages.length >= MAX_MESSAGES,
      pageOldestSequence: sequences.length ? Math.min(...sequences) : undefined,
      pageNewestSequence: sequences.length ? Math.max(...sequences) : undefined,
    };
  }

  function watchDepartures(listener: (room: string) => void) {
    departures.add(listener);
    return () => { departures.delete(listener); };
  }

  async function readGroupDetail(id: string, window: GroupDetailPage, check: () => void, writer?: GroupDetailWriter): Promise<GroupDetailRead> {
    const room = chatId.parse(id);
    const current = captureScope(false);
    const list = personalList;
    const live = () => {
      check();
      if (!current() || list !== personalList) throw new Error('OWNER_CHANGED');
    };
    live();
    const person = await identity();
    live();
    if (chatGroupCapabilities(person.me).supportsListRemoval && now() - personalListSyncedAt >= LIST_TTL_MS) {
      await list.sync((route, method = 'GET', body) => request(route, method, body, undefined, true));
      live();
      personalListSyncedAt = now();
    }
    if (list.hidden(room)) throw new Error('CONVERSATION_NOT_FOUND');
    let joined = false;
    const history = writer ? openRoomHistory(person, writer.store) : undefined;
    history?.invalidate(room, window.conversationKind !== 'direct' && receipts.stale(person.self, room));
    let group: BotGroupDetail;
    for (let attempt = 0; ; attempt++) {
      try {
        const allowed = () => { try { live(); return true; } catch { return false; } };
        group = await historyWriter.run(allowed, () => detail(room, false, false, undefined, {
          beforeSequence: window.beforeSequence, afterSequence: window.afterSequence, limit: window.limit,
          conversationKind: window.conversationKind, sourceMessageIds: window.sourceMessageIds, shownShares: window.shownShares,
          includeHistoricalThreads: window.includeHistoricalThreads, observe: value => { joined = value; }, history,
          canCommit: writer?.canCommit, shareVersions: true,
        }));
        break;
      } catch (error) {
        if (!history || attempt >= 2 || !(error instanceof Error) || error.message !== 'CHAT_HISTORY_CHANGED') throw error;
        live();
      }
    }
    live();
    if (!joined) {
      receipts.forget(room);
      threadIndex.forget(person.self, room, !!history);
      threadDecorations.forget(room);
      reactions.reset(room);
    }
    if (!joined && history) {
      await history.clear(room).catch(() => undefined);
      live();
    }
    if (list.hidden(room)) throw new Error('CONVERSATION_NOT_FOUND');
    return { group, joined };
  }

  function management(person: Identity, profiles: Awaited<ReturnType<typeof readLocalProfiles>> = []) {
    const statuses = new Map(profiles.map(profile => [profile.id, profile.status]));
    let lastSnapshot: Snapshot | undefined;
    let wroteReadState = false;
    const readSnapshot = async (id: string) => {
      const value = await snapshot(id);
      lastSnapshot = value;
      return value;
    };
    const core = createChatGroupManagement({
      request, snapshot: readSnapshot, recentSnapshot: readSnapshot, cachedSnapshot: () => undefined, selfId: () => person.self,
      selfDeviceId: () => person.selfDeviceId, assistantActorId: () => person.assistant,
      actors: () => [...person.directory.values()], localStatus: actor => statuses.get(actor.externalId),
      capabilities: () => ({ ...person.capabilities, groupAssistant: execution?.current() === true && person.assistant !== null }),
      async writeReadState(id, body) {
        wroteReadState = true;
        const result = await request(`/conversations/${id}/read`, 'POST', body);
        await noteReadState(id, body, result, undefined, { reader: person });
        return result;
      },
    });
    return {
      ...core,
      async manage(room: string, action: Parameters<typeof core.manage>[1]) {
        lastSnapshot = undefined;
        wroteReadState = false;
        const result = await core.manage(room, action);
        if (action.type === 'read' && !wroteReadState) {
          const synced = readSyncPayload(lastSnapshot, room);
          if (synced) await noteReadState(room, synced.body, synced.reply, undefined, { emitOnlyIfChanged: true, reader: person });
        }
        return result;
      },
    };
  }

  async function updateNativeRoom(input: ReturnType<typeof groupUpdateInput.parse>) {
    const { groupId, repository, autoContinue } = input;
    const [person, room] = await Promise.all([identity(), snapshot(groupId)]);
    assertController();
    const project = repository === undefined ? undefined : repository ? parseGroupRepository(repository) : null;
    if (repository && !project) throw new Error('INVALID_REPOSITORY');
    if (repository !== undefined && person.me.capabilities?.groupProject !== 1) throw new Error('CHAT_UNAVAILABLE');
    if (project?.kind === 'git' && person.me.capabilities?.groupProjectGit !== 1) throw new Error('REPOSITORY_HOST_UNSUPPORTED');
    let projectDir = input.projectDir;
    const active = projectDir !== undefined || autoContinue !== undefined ? activeExecution() : undefined;
    if (projectDir) {
      const result = await active?.bindings.projects.validate?.(projectDir);
      assertController();
      if (!result?.ok) throw new Error('INVALID_DIRECTORY');
      projectDir = result.dir;
    }
    await management(person).prepareUpdate(input)(room, project);
    if (!canPublish()) return {};
    if (active && projectDir !== undefined) {
      const workspace = active.bindings.local.workspaces();
      const previous = workspace.read(groupId, { repair: false });
      assertController();
      workspace.save(groupId, { ...previous ?? { plans: {} }, projectDir });
    }
    if (active && autoContinue !== undefined) {
      assertController();
      active.setAutoContinue(groupId, autoContinue);
    } else emitChanged(groupId);
    return {};
  }

  async function writeNativeThread(action: 'reply' | 'followThread' | 'shareToMain', input: unknown) {
    const person = await identity();
    assertController();
    const active = activeExecution();
    const mentions = active.threadMentions;
    const caps = person.me.capabilities;
    const endpoint = ports.endpoint?.();
    if (!endpoint) throw new Error('CHAT_ENDPOINT_UNAVAILABLE');
    let recent: Snapshot | undefined;
    const roomSnapshot = async (id: string) => {
      assertController();
      if (recent?.room.id !== id) recent = await snapshot(id);
      assertController();
      return recent;
    };
    const resolve = async (id: string) => (await roomSnapshot(id)).room.id;
    const readMessage = async (room: string, id: string) => {
      assertController();
      const message = await request<Message & { conversationId?: string }>(`/conversations/${room}/messages/${chatId.parse(id)}`);
      if (message.id !== id || (message.conversationId !== undefined && message.conversationId !== room)) throw new Error('INVALID_CHAT_RESPONSE');
      return message;
    };
    const media = createHostCompanionMedia(
      (route, method, body, actorId) => request(route, method, body, actorId, false, true),
      () => { assertController(); return active.current(); }, endpoint,
      (url, init) => hostOutbound.outboundFetch(url, init, assertController));
    const thread = createGroupThreadWrites({
      self: () => person.self, groupRoom: resolve, resolveGroup: resolve,
      recentSnapshot: roomSnapshot, replySnapshot: roomSnapshot,
      cachedSnapshot: id => recent?.room.id === id ? recent : undefined, history: () => undefined,
      readMessage, publishMessages: async id => { assertController(); clearGroupReads(id); },
      api: request, changed: emitChanged,
      async writeReadState<T>(room: string, data: Record<string, unknown>) {
        assertController();
        const result = await request<T>(`/conversations/${room}/read`, 'POST', data);
        await noteReadState(room, data, result);
        return result;
      },
      publicMemberName: person.projection.publicMemberName,
      attachmentName: block => chatAttachmentName(block, ports.untitledAttachment ?? (() => 'Attachment')),
      async resolveReply(room, selection, rootId, info, quoteId, skipRootAuthorInference) {
        const { members, messages } = await roomSnapshot(room);
        if (quoteId) {
          const quote = await createChatGroupQuote(request, person.projection)(room, quoteId, Promise.resolve(members), false, rootId);
          const recipients = mentions.resolveMentions(members, mentions.withReplyRecipient(members, selection, quote.recipientActorId));
          return { recipients, quote };
        }
        const infer = !skipRootAuthorInference && mentions.namesNobody(selection);
        if (infer && info?.chat_mode === 'topic') return { recipients: [] };
        const root = infer ? messages.find(row => row.id === rootId) ?? await readMessage(room, rootId) : undefined;
        const recipient = root && !root.deleted && root.threadRootId === null && root.origin !== 'system'
          && root.author.kind === 'bot' ? root.authorId : undefined;
        return { recipients: mentions.resolveMentions(members, mentions.withReplyRecipient(members, selection, recipient)) };
      },
      namedBroadcastMentions: mentions.namedBroadcastMentions,
      caps: () => ({ independentReplies: caps?.independentReplies === 1,
        supportsMemberMentionAll: caps?.groupMemberMentionAll === 1, supportsMentionAudiences: caps?.groupMentionAudiences === 1 }),
      prepareAttachments: active.bindings.prepareAttachments, upload: media.upload,
    }, { assertCurrent: assertController, canFinalize: canPublish });
    try { return await thread[action](input); }
    finally {
      try { thread.dispose(); } finally { media.dispose(); }
    }
  }

  function nativeGroupCommands(original: {
    db: CurrentDbClientSnapshot['client']; ownerId: string; ownerGeneration: number;
    signal: AbortSignal; check(): void; checkReceipt(): void; canFinalize(): boolean;
  }) {
    const current = captureScope(false);
    const hold = ports.profileHoldGeneration();
    const active = execution;
    const assertReceipt = () => {
      original.checkReceipt();
      const db = getCurrentDbClientSnapshot();
      const stamp = getActiveDataOwnerPushStamp();
      if (!current() || db?.client !== original.db || db.userId !== original.ownerId ||
        stamp.dataOwnerId !== original.ownerId || stamp.ownerGeneration !== original.ownerGeneration)
        throwIpcError('OWNER_CHANGED', 'Group owner changed');
    };
    const held = () => ports.profileHeld() || hold !== ports.profileHoldGeneration();
    const assertCurrent = () => {
      assertReceipt();
      original.check();
      if (held() || active !== execution || (active && !active.current()))
        throwIpcError('PRECONDITION_FAILED', 'Group execution changed');
    };
    assertReceipt();
    const native = {
      uncertain: false, committed: false, assertReceipt,
      canFinalize() {
        assertReceipt();
        if (native.committed && (held() || !original.canFinalize())) return false;
        assertCurrent();
        return true;
      },
    };
    const hasReceipt = () => native.committed || native.uncertain;
    async function run<T>(channel: string, execute: () => Promise<T>) {
      const grant = nativeGrant.getStore();
      if (grant && channel !== grant.channel) throwIpcError('PERMISSION_DENIED', 'Room action changed');
      assertCurrent();
      try {
        return await writeAuthority.run({ assertCurrent, signal: original.signal, native }, execute);
      } finally {
        if (hasReceipt()) assertReceipt();
        else assertCurrent();
        if (native.uncertain) throwIpcError('RESULT_UNKNOWN', 'Group write receipt unavailable');
      }
    }
    return {
      assertReceipt, hasReceipt,
      createGroup: (input: unknown) => run('maker:bot-group:create', () => service.createGroup(input)),
      updateGroup: (input: unknown) => run('maker:bot-group:update', () => service.updateGroup(input)),
      setMembers: (input: unknown) => run('maker:bot-group:set-members', () => service.setMembers(input)),
      deleteGroup: (id: unknown) => run('maker:bot-group:delete', () => service.deleteGroup(id)),
      continueRound: (id: unknown) => run('maker:bot-group:continue', () => service.continueRound!(id)),
      stopRound: (id: unknown, scope?: unknown) => run('maker:bot-group:stop', () => service.stopRound!(id, scope === 'all' ? 'all' : undefined)),
      startPlan: (input: unknown) => run('maker:bot-group:plan-start', () => service.startPlan!(input)),
      dismissPlan: (input: unknown) => run('maker:bot-group:plan-dismiss', () => service.dismissPlan!(input)),
      continuePlan: (input: unknown) => run('maker:bot-group:plan-continue', () => service.continuePlan!(input)),
      retryPlan: (input: unknown) => run('maker:bot-group:plan-retry', () => service.retryPlan!(input)),
      editPlanStep: (input: unknown) => run('maker:bot-group:plan-edit', () => service.editPlanStep!(input)),
      followThread: (input: unknown) => run('maker:chat-server:followThread', () => safe(() => writeNativeThread('followThread', input))),
      reply: (input: unknown) => run(input && typeof input === 'object' && 'pluginCard' in input ? 'maker:chat-server:reply:v2' : 'maker:chat-server:reply',
        () => safe(() => writeNativeThread('reply', input))),
      shareToMain: (input: unknown) => run('maker:chat-server:shareToMain', () => safe(() => writeNativeThread('shareToMain', input))),
    };
  }

  const service: BotGroupRemoteService = {
    chatServer: {
      ownedBots: () => safe(async () => {
        const person = await identity();
        return { bots: management(person, await readLocalProfiles(person.profileIds)).ownedBots() };
      }),
      manage: input => safe(async () => {
        const id = chatId.parse(input.groupId);
        const action = groupActionInput.parse(input.action);
        const person = await identity();
        const operations = management(person);
        switch (action.type) {
          case 'read': case 'notifications':
            await operations.manage(id, action);
            break;
          case 'hide':
            if (!chatGroupCapabilities(person.me).supportsListRemoval) throw new Error('LIFECYCLE_UNAVAILABLE');
            await personalList.setHidden(request, id, true, randomUUID());
            clearGroupReads();
            emitChanged('');
            return { listState: personalList.get(id) };
          case 'archive': case 'dissolve': case 'member': {
            const activeExec = execution;
            const managed = await operations.manage(id, action);
            if (action.type === 'dissolve') {
              let mergedHidden = false;
              if (managed && typeof managed === 'object' && 'listState' in managed && (managed as { listState?: unknown }).listState) {
                try {
                  personalList.merge((managed as { listState?: unknown }).listState);
                  mergedHidden = personalList.hidden(id);
                } catch {}
              }
              if (!mergedHidden && chatGroupCapabilities(person.me).supportsListRemoval) {
                await personalList.setHidden(request, id, true, randomUUID()).catch(() => {});
              }
              clearGroupReads();
              if (activeExec?.current()) void activeExec.cleanupDetachedRoom(id).catch(() => {});
            } else if (action.type === 'member' && action.action === 'leave' && action.actorId === person.self) {
              clearGroupReads();
              if (activeExec?.current()) void activeExec.cleanupDetachedRoom(id).catch(() => {});
            }
            emitChanged(action.type !== 'member' || action.action === 'leave' ? '' : id);
            break;
          }
          case 'assistantDevice':
            activeExecution();
            await request(`/conversations/${id}/assistant-device`, 'POST', { operationId: randomUUID(), deviceId: action.deviceId });
            emitChanged(id);
            break;
          case 'cancelAssistantDeviceWait': {
            activeExecution();
            const rows = await request<RoomExecution[]>(`/conversations/${id}/executions`);
            const value = rows.find(candidate => candidate.id === action.executionId);
            if (!value || !['queued', 'needs_input'].includes(value.status)) break;
            const person = await identity();
            if (value.bot_id !== person.assistant || value.requester_id !== person.self) throw new Error('ROLE_REQUIRED');
            activeExecution().cancelMessageEdits(id, value.source_message_id);
            const epoch = botGroupStopRunEpoch(value);
            await request(`/conversations/${id}/executions/${value.id}/control${epoch === undefined ? '' : `?runEpoch=${epoch}`}`, 'POST', {
              operationId: randomUUID(), action: 'stop',
            });
            emitChanged(id);
            break;
          }
          case 'update':
            activeExecution();
            await operations.manage(id, action);
            emitChanged(id);
            break;
          case 'lockTopic':
          case 'renameTopic':
            await operations.manage(id, action);
            emitChanged(id);
            break;
          case 'listJoinRequests': {
            const listed = await operations.manage(id, action) as { joinRequests?: import('@cindy/maker-shared/botGroupChat').ChatJoinRequestPage };
            return listed.joinRequests ? { joinRequests: listed.joinRequests } : {};
          }
          case 'withdrawJoinRequest':
            await operations.manage(id, action);
            return {};
          case 'decideJoinRequest': {
            const decided = await operations.manage(id, action) as { decidedBy?: string | null; finalStatus?: string } | undefined;
            emitChanged(id);
            return {
              ...(decided?.decidedBy !== undefined ? { decidedBy: decided.decidedBy } : {}),
              ...(decided?.finalStatus !== undefined ? { finalStatus: decided.finalStatus } : {}),
            };
          }
          default: throw new Error('CHAT_UNAVAILABLE');
        }
        return {};
      }),
    },
    listGroups: () => safe(async () => {
      const current = captureScope();
      const [groups, person] = await Promise.all([listGroupSummaries(), identity()]);
      if (!current()) throw new Error('OWNER_CHANGED');
      changes?.watchList(person.self, groups.map(group => group.id));
      return { groups: groups.map(({ supportsGroupAssistant: _supports, assistantEnabled: _enabled, ...room }) => room) };
    }),
    getGroup: id => safe(async () => ({ group: await detail(chatId.parse(id), false) })),
    getExecutionGroup: id => safe(async () => ({ group: await detail(chatId.parse(id), false, true) })),
    sendMessage: (...args) => activeExecution().sendMessage(...args),
    stopRound: (id, scope) => activeExecution().stopRound(chatId.parse(id), scope),
    continueRound: id => activeExecution().continueRound(chatId.parse(id)),
    startPlan: input => activeExecution().actPlan(input, 'start'),
    dismissPlan: input => activeExecution().actPlan(input, 'dismiss'),
    continuePlan: input => activeExecution().actPlan(input, 'continue'),
    retryPlan: input => activeExecution().actPlan(input, 'retry'),
    editPlanStep: input => activeExecution().actPlan(input, 'edit'),
    createGroup: input => safe(async () => {
      const parsed = groupCreateInput.parse(input);
      const person = await identity();
      const create = management(person, await readLocalProfiles(person.profileIds)).prepareCreate(parsed);
      const created = await create();
      emitChanged('');
      return { groupId: chatId.parse(created.id) };
    }),
    updateGroup: input => safe(async () => {
      const parsed = groupUpdateInput.parse(input);
      if (writeAuthority.getStore()?.native) return updateNativeRoom(parsed);
      if (parsed.autoContinue !== undefined) {
        const authority = writeAuthority.getStore();
        if (!authority) throwIpcError('PERMISSION_DENIED', 'Group write requires controller authorization');
        authority.assertCurrent();
        await activeExecution().setAutoContinue(parsed.groupId, parsed.autoContinue);
        return {};
      }
      const [person, s] = await Promise.all([identity(), snapshot(parsed.groupId)]);
      await management(person).prepareUpdate(parsed)(s);
      emitChanged(parsed.groupId);
      return {};
    }),
    setMembers: input => safe(async () => {
      const parsed = groupMembersInput.parse(input);
      const [person, s] = await Promise.all([identity(), snapshot(parsed.groupId)]);
      await management(person).setMembers(parsed.groupId, s, parsed);
      emitChanged(parsed.groupId);
      return {};
    }),
    deleteGroup: input => safe(async () => {
      const id = chatId.parse(input);
      const [person, s] = await Promise.all([identity(), snapshot(id)]);
      await management(person).delete(id, s);
      emitChanged('');
      return {};
    }),
  };
  const agentRequest = async <T>(
    route: string, method = 'GET', body?: unknown, actorId?: string, guard?: GroupMessageWriteGuard,
  ): Promise<T> => {
    const current = captureScope();
    const assertCurrent = () => {
      if (!current() || (method !== 'GET' && ports.profileHeld())) throw new Error('OWNER_CHANGED');
    };
    assertCurrent();
    const result = await ports.request<T>(route, new AbortController().signal, method, body, actorId, () => {
      assertCurrent();
      guard?.check?.();
    }, undefined, guard?.prepare ? () => {
      assertCurrent();
      return guard.prepare?.();
    } : undefined);
    assertCurrent();
    return result;
  };
  async function ensureAgentToolsReady() {
    const nextIdentity = await identity();
    if (latestIdentity && latestIdentity.self !== nextIdentity.self) {
      personalList = createConversationListState();
      personalListSyncedAt = -Infinity;
    }
    latestIdentity = nextIdentity;
    if (
      chatGroupCapabilities(latestIdentity.me).supportsListRemoval &&
      now() - personalListSyncedAt >= LIST_TTL_MS
    ) {
      await personalList.sync((route, method, body) => agentRequest(route, method, body));
      personalListSyncedAt = now();
    }
  }
  const agentImageDelivery = createTaskImageDelivery({
    ...hostMediaJournal,
    ingestMedia: (...args) => hostMediaIngest.ingestMedia(...args),
  });
  const agentReplyImages = createChatReplyImagePreparer({
    blobStore: hostBlobStore,
    db: () => getDbClient(),
    materializeTaskImageTextResult: (...args) => agentImageDelivery.materializeTaskImageTextResult(...args),
  });
  const agentTools = createChatServerAgentTools({
    ...(ports.uploadGroupAvatar && { groupAvatar: {
      upload: (image, check, signal) => {
        const current = captureScope();
        return ports.uploadGroupAvatar!(image, () => {
          if (!current() || ports.profileHeld()) throw new Error('OWNER_CHANGED');
          check();
        }, signal);
      },
      patch: agentRequest,
    } }),
    ensureReady: ensureAgentToolsReady,
    selfId: () => latestIdentity?.self ?? '',
    supportsMessageSearch: () => (latestIdentity?.me.capabilities as { messageSearch?: number } | undefined)?.messageSearch === 1,
    supportsListRemoval: () => latestIdentity ? chatGroupCapabilities(latestIdentity.me).supportsListRemoval : false,
    supportsPublicAddress: () => latestIdentity ? chatGroupCapabilities(latestIdentity.me).supportsPublicAddress : false,
    caps: () => {
      const serverCaps = latestIdentity ? chatGroupCapabilities(latestIdentity.me) : null;
      return {
        independentReplies: serverCaps?.independentReplies === true,
        supportsMemberMentionAll: serverCaps?.supportsMemberMentionAll === true,
        supportsMentionAudiences: serverCaps?.supportsMentionAudiences === true,
        supportsPersonalMentionHistory: serverCaps?.supportsPersonalMentionHistory === true,
      };
    },
    api: agentRequest,
    postMessage: (roomId, body, actorId, guard) =>
      agentRequest(`/conversations/${roomId}/messages`, 'POST', body, actorId, guard),
    postReaction: (roomId, messageId, body, actorId, guard) =>
      agentRequest(`/conversations/${roomId}/messages/${messageId}/reactions`, 'POST', body, actorId, guard),
    uploadAttachments: async (roomId, source, attachments, actorId, assertCurrent, options) => {
      const endpoint = ports.endpoint?.();
      if (!endpoint) throw new Error('CHAT_ENDPOINT_UNAVAILABLE');
      const current = captureScope();
      const check = () => {
        if (!current() || ports.profileHeld()) throw new Error('OWNER_CHANGED');
      };
      const api: ChatRequest = <T>(route: string, method = 'GET', body?: unknown, act?: string) =>
        agentRequest<T>(route, method, body, act);
      const fetchImpl = ports.mediaFetch
        ? (url: string | Request | URL, init?: RequestInit) => { check(); return ports.mediaFetch!(url, init); }
        : (url: string | Request | URL, init?: RequestInit) => hostOutbound.outboundFetch(url, init, check);
      const media = createHostCompanionMedia(
        api,
        () => {
          try {
            check();
            return true;
          } catch {
            return false;
          }
        },
        endpoint,
        fetchImpl,
      );
      try {
        return await media.upload(
          roomId,
          source,
          attachments,
          actorId,
          async () => {
            check();
            await assertCurrent?.();
          },
          undefined,
          undefined,
          options,
        );
      } finally {
        await media.dispose();
      }
    },
    changed: emitChanged,
    isHiddenRoom: roomId => personalList.hidden(roomId),
    recentSnapshot: id => validatedSnapshot(agentRequest, id),
    quoteSnapshot: (roomId, messageId, members, direct) =>
      createChatGroupQuote(agentRequest, latestIdentity!.projection)(roomId, messageId, members, direct),
    projection: {
      memberName: (member, members) => latestIdentity!.projection.memberName(member, members),
      shownMessages: (messages, members, assistantDeviceId) =>
        latestIdentity!.projection.shownMessages(messages, members, assistantDeviceId),
      isAssistant: member => latestIdentity!.projection.isAssistant(member),
      attachmentName: block => chatAttachmentName(block, ports.untitledAttachment ?? (() => 'Attachment')),
    },
    localBot: actorId => latestIdentity?.executionDirectory.localBot(actorId),
    assistantActorId: () => latestIdentity?.assistant ?? null,
    canPostAsBot: actorId => {
      const actor = latestIdentity?.directory.get(actorId);
      if (!actor || actor.kind !== 'bot' || actor.disabled) return false;
      const profile = latestIdentity?.executionDirectory.localBot(actorId);
      if (!profile || profile.status !== 'active') return false;
      const deviceId = ports.execution?.deviceId();
      return !!deviceId && actor.homeDeviceId === deviceId
        && ports.execution?.companionCanClaim?.(profile.id) === true;
    },
    async ensureAssistantSessionsReady() {
      if (execution?.current()) return;
      if (!starting) refreshExecution();
      await starting;
    },
    assistantSessions: () => (execution?.current() ? execution.assistantSessions() : {}),
    taskCards: () => ({}),
    uploadMedia: async (...args) => {
      const endpoint = ports.endpoint?.();
      if (!endpoint) throw new Error('CHAT_ENDPOINT_UNAVAILABLE');
      const scopeCurrent = captureScope();
      const assertWritable = () => {
        if (!scopeCurrent() || ports.profileHeld()) throw new Error('OWNER_CHANGED');
      };
      const media = createHostCompanionMedia(
        (route, method, body, actorId) => agentRequest(route, method, body, actorId),
        () => scopeCurrent() && !ports.profileHeld(),
        endpoint,
        (url, init) => hostOutbound.outboundFetch(url, init, assertWritable),
      );
      try {
        return await media.upload(...args);
      } finally {
        media.dispose();
      }
    },
    attachments: {
      blobStore: hostBlobStore,
      prepareReplyFiles: (...args) => prepareChatReplyFiles(...args),
      prepareReplyImages: (...args) => agentReplyImages(...args),
    },
  });
  const hostAgentTools: typeof agentTools = {
    ...agentTools,
    defaultGroupForSession: sessionId =>
      (execution?.current() ? execution.defaultGroupForSession(sessionId) : undefined) ??
      agentTools.defaultGroupForSession(sessionId),
  };
  const provider = createBotGroupRemoteResourceProvider(() => disposed ? null : service, {
    captureScope,
    captureWrite(context) { return ports.captureAccess(context.controllerDeviceId, true); },
    runWrite(context, run) {
      const assertAccess = ports.captureAccess(context.controllerDeviceId, true);
      const scopeCurrent = captureScope();
      const assertWrite = () => {
        assertAccess();
        if (!scopeCurrent() || ports.profileHeld()) throwIpcError('PRECONDITION_FAILED', 'Group profile ownership changed');
      };
      assertWrite();
      return writeAuthority.run({ assertCurrent: assertWrite }, run);
    },
    async remoteVisibility(botIds) {
      if (!botIds.length) return new Map();
      const rows = await getDbClient().drizzle.select({ id: botProfiles.id, hiddenAt: botProfiles.hiddenAt, status: botProfiles.status })
        .from(botProfiles).where(inArray(botProfiles.id, [...new Set(botIds)]));
      return new Map(rows.map(row => [row.id, isBotVisibleRemotely(row)]));
    },
    executionAvailable: false,
    hostExecutionReady: () => execution?.current() === true,
    topicLockManagement: true,
    topicRenameManagement: true,
  });
  const sendMessage = (input: unknown, origin?: { controllerDeviceId?: string }) => {
    if (!service.sendMessage) throw new Error('CHAT_UNAVAILABLE');
    return service.sendMessage(input, origin);
  };
  return { ...provider, nativeGroupCommands, refreshExecution, stopExecution, listDesktopGroups, hiddenChatGroups, sendMessage,
    readGroupDetail, firstGroupPage, watchDepartures, upgradedRoom,
    useHistoryStore(store: HostGroupHistoryStore, refresh?: typeof refreshReadPage) {
      historyStore = store;
      refreshReadPage = refresh;
    },
    isHiddenGroup: (id: string) => personalList.hidden(id),
    hasChatWorkspace: (groupId: string) =>
      execution?.current() ? execution.bindings.local.workspaces().read(groupId, { repair: false }) != null : false,
    readProjectDir: (groupId: string) =>
      execution?.current() ? execution.bindings.local.workspaces().read(groupId, { repair: false })?.projectDir ?? null : null,
    editMessage(input: unknown, assertWritable: () => void, signal: AbortSignal) {
      const current = captureScope();
      const assertCurrent = () => {
        signal.throwIfAborted();
        assertWritable();
        if (!current() || ports.profileHeld()) throwIpcError('PRECONDITION_FAILED', 'Group profile ownership changed');
      };
      assertCurrent();
      if (!execution?.current()) return Promise.resolve({ ok: false as const, errorCode: 'HOST_NOT_READY' });
      const active = execution;
      return writeAuthority.run({ assertCurrent, signal, preserveWriteError: true }, () => active.editMessage(input));
    },
    sendOutboxMessage(input: unknown, authority: BotGroupOutboxSendAuthority) {
      authority.assertCurrent();
      return writeAuthority.run(authority, () => sendMessage(input));
    },
    readOutboxReceipt(input: unknown, assertCurrent: () => void) {
      const endpoint = ports.endpoint?.();
      if (!disposed && endpoint) return readChatGroupSendReceipt(endpoint, input, assertCurrent);
    },
    captureConnectionLifetime,
    knownPersonalMask: () => BOT_GROUP_PERSONAL_REPLIES_ENABLED && (activeIdentity ?? latestIdentity)?.me?.capabilities?.personalMask === 1,
    personalList: () => personalList,
    emitChanged: (groupId: string) => { clearGroupReads(groupId); ports.changed?.(groupId); },
    noteReadState,
    subscribeRoom(groupId: string) {
      const actor = (activeIdentity ?? latestIdentity)?.self;
      if (actor) changes?.watchRoom(actor, groupId, '0');
    },
    async cleanupDetachedRoom(groupId: string) {
      clearGroupReads();
      if (execution?.current()) await execution.cleanupDetachedRoom(groupId).catch(() => undefined);
    },
    cancelMessageEdits(groupId: string, messageId: string | null | undefined) {
      if (execution?.current() && messageId) execution.cancelMessageEdits(groupId, messageId);
    },
    checkRoomLeases(groupId: string, scope?: 'own') {
      if (execution?.current()) execution.checkRoomLeases(groupId, scope);
    },
    companionCanClaim: (botId: string) => ports.execution?.companionCanClaim?.(botId) ?? true,
    async retryAttachment(groupId: string, mediaId: string, name: string, assertWritable: () => void) {
      const endpoint = ports.endpoint?.();
      if (!endpoint) throw new Error('CHAT_ENDPOINT_UNAVAILABLE');
      const current = captureScope();
      const check = () => { assertWritable(); if (!current()) throw new Error('OWNER_CHANGED'); };
      const api: ChatRequest = <T>(route: string, method = 'GET', body?: unknown, actorId?: string) =>
        ports.request<T>(route, new AbortController().signal, method, body, actorId, check, method === 'GET', undefined, check);
      const media = createHostCompanionMedia(api, () => { try { check(); return true; } catch { return false; } }, endpoint,
        (url, init) => hostOutbound.outboundFetch(url, init, check));
      try {
        const attachment = await media.download(groupId, mediaId, { forceRetry: true, assertWritable: check });
        return { ...attachment, ...(name && !attachment.name ? { name } : {}) };
      } finally {
        await media.dispose();
      }
    },
    retainRoomGrant(room: string | undefined, invalidate: (change?: ChatChange) => void,
      options?: { kind?: 'group' | 'direct'; detail?: boolean }) {
      if (!changes) throw Error('CHAT_UNAVAILABLE');
      const initial = captureScope(false);
      const hold = ports.profileHoldGeneration();
      const pin = changes.retainGrant(room, invalidate);
      const check = () => {
        pin.connection.assertCurrent();
        if (!initial()) throw Error('OWNER_CHANGED');
      };
      const assertWritable = () => {
        check();
        if (ports.profileHeld() || hold !== ports.profileHoldGeneration()) throw Error('HOLD_ADVANCED');
      };
      return {
        ...pin, check, assertWritable,
        async prefetch(signal: AbortSignal, authorize: () => void, writable = true) {
          const before = () => { signal.throwIfAborted(); authorize(); if (writable) assertWritable(); else check(); };
          const get: ChatRequest = async <T>(route: string) => {
            before();
            const value = await ports.request<T>(route, signal, 'GET', undefined, undefined, before, true, undefined, before);
            before();
            return value;
          };
          const { actor } = await readChatMe(get);
          const owner = getActiveDataOwnerPushStamp().dataOwnerId;
          const session = sessionIdentity(ports.token?.());
          if (actor.kind !== 'human' || actor.disabled || chatId.parse(actor.id) !== pin.self ||
              !owner || !session || session.subject !== owner || actor.externalId !== `${session.issuer}#${session.subject}`)
            throwIpcError('PERMISSION_DENIED', 'Chat identity does not match the active account');
          if (!room) return;
          const detail = options?.detail === true;
          const snapshot = await validatedSnapshot(get, chatId.parse(room), options?.kind ?? 'group', detail ? 'NOT_A_GROUP' : undefined);
          if (detail && (departedSnapshot(snapshot, pin.self) || !snapshot.members.some(member => member.id === pin.self))) {
            before();
            await forgetDeparted(pin.self, chatId.parse(room));
            return snapshot;
          }
          await pin.subscribe(snapshot.cursor);
          before();
          return snapshot;
        },
        assertRequest(id: string) {
          if (nativeGrant.getStore()?.requestId !== id) throwIpcError('PERMISSION_DENIED', 'Room request changed');
        },
        run<T>(hooks: NonNullable<ReturnType<typeof nativeGrant.getStore>>, execute: () => T) {
          return nativeGrant.run(hooks, execute);
        },
      };
    },
    agentTools: hostAgentTools,
    async listScheduleGroupRooms() {
      const current = captureScope();
      await ensureAgentToolsReady();
      const groups = await listGroupSummaries();
      if (!current()) throw new Error('OWNER_CHANGED');
      return groups.filter(group => !personalList.hidden(group.id));
    },
    executionReady: () => execution?.current() === true,
    settleLaneTurn: (terminal: BotGroupLaneTerminal) => execution?.settleLaneTurn(terminal),
    isTaskCardOpener: (taskId: string, openerTaskId: string) => execution?.isTaskCardOpener(taskId, openerTaskId) === true,
    dispose() { disposed = true; stopExecution(); invalidate(); offInvalidated(); offAuth?.(); changes?.dispose(); } };
}
