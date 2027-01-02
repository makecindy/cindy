import { isBotGroupPluginCard } from '@cindy/maker-shared/botGroupChat';
import { randomUUID } from 'expo-crypto';
import { createConversationListState } from '@cindy/maker-shared/chatConversationList';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { getEffectiveAppState, subscribeAppForegroundState } from '@/platform/appForegroundState';
import { useFocusEffect, useIsFocused } from 'expo-router';
import type { RemoteActionInvokeResponse } from '@cindy/device-link';
import { normalizeBotGroupTopicTitle, resolveBotGroupSlowmodeScope, type BotGroupAttachment, type BotGroupRemoteActionId } from '@cindy/maker-shared/botGroupChat';
import { useAuth } from '@/auth/AuthContext';
import { mobileDebugEnabled, mobileDebugLog } from '@/debug/mobileDebugLog';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { mobileDurableOutbox } from '@/session/mobileDurableOutbox';
import { removeOutboxFiles, retainOutboxFile } from '@/session/durableOutboxFiles';
import {
  cancelAdoptedInFlightUploads,
  outboxUploadAdoptionKey,
  outboxUploadAdoptionPrefix,
} from '@/session/inFlightUploadAdoption';
import { cancelNativeBackgroundUpload } from '@/session/nativeBackgroundUpload';
import { buildOutboxItem } from '@/session/sessionOutbox';
import type { DurableOutboxRecord, DurableUpload } from '@/session/durableOutbox';
import { enqueueChatMessage, enqueueChatShare, isChatSendCandidate, pendingChatProjection, settleChatOutbox, type ChatPendingAction } from './chatOutbox';
import { BUILD_AUTH_REGION, getActiveMobileSessionRealm, getMobileEndpointForRealm, loadMobileEndpointsForRealm } from '@/config/env';
import { createChatInviteShares } from './chatInviteShare';
import { cacheChatRoster, forgetRemoteResource, hideCachedChatRooms, markRemoteResourceRead, peekCachedChatRoster, type ChatRosterRow, readCachedChatRoster } from '@/device-link/remoteResourceCache';
import { useRemoteSyncCoordinator, waitForRemoteSync } from '@/device-link/remoteSyncTask';
import type { BotGroupChatState } from '@/session/useBotGroupChat';
import { createChatOptimisticReadStore, type ChatOptimisticReadSendResult, type ChatOptimisticReadStore } from '@cindy/maker-shared/optimistic-read-state';
import { chatAccessLost, chatCursor, chatGroupAssistantChanged, chatGroupManager, chatGroupView, chatId, chatThreadMetadata, chatHttpsUrl, chatRateLimitDeadline, chatRetryWaitMs, chatRoomRow, chatReadAt, chatReadSequence, chatLastReplyAt, chatLastReplySequence, createChatServerClient, type ChatAccountIdentity, type ChatActor, type ChatMessage, type ChatRoom, type ChatThreadListOptions, type ChatThreadListPage, type ThreadBackfill, type ChatPage, type ChatRequest, type ChatSnapshot, type ResolveChatServerMedia } from './chatServerClient';
import type { TeammateActivity } from '@cindy/maker-shared/teammate-status';
import { subscribeChatServer, type ChatChangesFrame } from './chatServerSubscription';
import { createChatHistory, type ChatHistory } from '@cindy/maker-shared/chat-history';
import { createMobileChatHistoryStore, mobileChatHistoryStoreEpoch } from './chatHistoryStore';
import { cacheChatMessages, cacheChatThreadIndex, flushChatMessageCache, forgetChatMessages, forgetChatThreadIndex, getRetainedChatRoomIds, peekChatMessages, peekChatThreadIndex, readChatMessages, readChatThreadIndex, retainChatMessageCache, subscribeChatInvalidation } from './chatMessageCache';
import { getRetainedCloudRoomIds } from './cloudConversationCache';
import { clearChatServerMediaCache, forgetChatServerMediaRoom } from './chatServerMediaCache';
import { registerMemoryPressureReleaser } from '@/session/memoryPressureRegistry';
import { useJsonSnapshotState } from '@/utils/useStableValue';
import { CHAT_ATTACHMENT_MAX_BYTES, createChatServerUpload } from './chatServerUpload';
import { uploadPublicAvatar } from './publicAvatarUpload';
import type {
  MobileAttachmentHandoffReleaseOptions,
  MobileLocalAttachmentUploadDeps,
  PreparedOutboxAttachment,
} from '@/session/mobileLocalAttachmentUpload';
import type { RemoteSerializedAttachment } from '@/session/types';
import { useTranslation } from 'react-i18next';

type RosterEntry = { owner: string; head: string | undefined; room: ChatRoom; value: ChatSnapshot; activity?: TeammateActivity; mainChat?: ChatMessage[]; at: number };

function chatRosterRow(room: ChatRoom, snapshot: ChatSnapshot, selfId: string, activity?: TeammateActivity, mainChat?: ChatMessage[]): ChatRosterRow {
  return chatRoomRow(room, snapshot, selfId, activity, mainChat);
}

let listOwner = '';
let accountList = createConversationListState();
function listFor(owner: string) {
  if (listOwner !== owner) { listOwner = owner; accountList = createConversationListState(); }
  return accountList;
}

type ChatAuth = ReturnType<typeof useAuth>;
const IDLE_ROOM_MESSAGES = 4000;
interface ChatAccountSession {
  owner: string; realm: ReturnType<typeof getActiveMobileSessionRealm>; authOwner: ReturnType<typeof getMobileAuthOwner>; storeEpoch: number;
  auth: ChatAuth; identity: ChatAccountIdentity;
  current(): boolean; baseUrl(): string; endpoint(): Promise<string>; request: ChatRequest;
  interruptDiscovery(): void;
  history(human: string): Promise<ChatHistory>;
  peekHistory(human: string): ChatHistory | undefined;
  releaseIdleHistories(keepRooms?: ReadonlySet<string>): number;
  noteRateLimit(error: unknown): number | undefined;
  rateLimitRemainingMs(): number;
  notifyPosted(roomId: string, message: ChatMessage): void;
  subscribePosted(listener: (roomId: string, message: ChatMessage) => void): () => void;
  notifyActorsChanged(): void;
  subscribeActorsChanged(listener: () => void): () => void;
  optimisticReads: ChatOptimisticReadStore;
  applyOptimisticReads<T extends ChatSnapshot>(roomId: string, snapshot: T): T;
  flushOptimisticReads(roomId?: string): Promise<void>;
}
let accountSession: ChatAccountSession | undefined;

export function releaseIdleChatServerHistories(): number {
  const session = accountSession;
  if (!session || !session.current()) return 0;
  const keepRooms = new Set<string>([
    ...getRetainedChatRoomIds(),
    ...getRetainedCloudRoomIds(),
  ]);
  return session.releaseIdleHistories(keepRooms);
}

registerMemoryPressureReleaser('chat-server-history-memory', releaseIdleChatServerHistories);

subscribeMobileAuthOwner(() => {
  const identity = accountSession?.identity;
  if (identity?.groupAssistant?.size) { identity.groupAssistant.clear(); chatGroupAssistantChanged(identity); }
  accountSession?.optimisticReads.reset();
});
function chatAccountSession(owner: string, auth: ChatAuth): ChatAccountSession {
  const realm = getActiveMobileSessionRealm();
  const authOwner = getMobileAuthOwner();
  const existing = accountSession;
  if (existing && existing.owner === owner && existing.realm === realm && existing.authOwner === authOwner
    && existing.storeEpoch === mobileChatHistoryStoreEpoch()) { existing.auth = auth; return existing; }
  const current = () => getActiveMobileSessionRealm() === realm && isMobileAuthOwnerCurrent(authOwner);
  const check = () => { if (!current()) throw new Error('OWNER_CHANGED'); };
  const baseUrl = () => {
    try { return chatHttpsUrl(getMobileEndpointForRealm(realm, 'chatApiBaseUrl')).replace(/\/$/, ''); }
    catch { throw new Error('CHAT_ENDPOINT_UNAVAILABLE'); }
  };
  let discovering: Promise<string> | undefined;
  let readRetryAt = 0;
  const noteRateLimit = (error: unknown): number | undefined => {
    const deadline = chatRateLimitDeadline(error);
    if (deadline !== undefined && deadline > readRetryAt) readRetryAt = deadline;
    return deadline;
  };
  const rateLimitRemainingMs = () => chatRetryWaitMs(readRetryAt);
  const endpoint = async () => {
    check();
    try { return baseUrl(); } catch { }
    const pending = discovering ??= loadMobileEndpointsForRealm(realm, { refresh: true })
      .then(() => { check(); return baseUrl(); })
      .catch(() => { check(); throw new Error('CHAT_ENDPOINT_UNAVAILABLE'); })
      .finally(() => { if (discovering === pending) discovering = undefined; });
    return pending;
  };
  const request: ChatRequest = async <T,>(path: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE' = 'GET', body?: unknown, actorId?: string, signal?: AbortSignal) => {
    check();
    const url = await endpoint(); check();
    try {
      const result = await session.auth.apiFetch<T>(`/v1${path}`, { baseUrl: url, method, cache: 'no-store', ...(body !== undefined ? { body } : {}),
        headers: { 'X-Chat-Join-Control': '1', ...(actorId ? { 'X-Chat-Actor': actorId } : {}) }, ...(signal ? { signal } : {}), assertCurrent: check });
      check();
      return result;
    } catch (error) {
      noteRateLimit(error);
      throw error;
    }
  };
  const histories = new Map<string, Promise<ChatHistory>>();
  const resolvedHistories = new Map<string, ChatHistory>();
  const postedListeners = new Set<(roomId: string, message: ChatMessage) => void>();
  const userId = auth.user?.id ?? '';
  const peekHistory = (human: string) => resolvedHistories.get(human);
  const releaseIdleHistories = (keepRooms?: ReadonlySet<string>) => {
    let evicted = 0;
    for (const history of resolvedHistories.values()) {
      evicted += history.releaseIdle(keepRooms);
    }
    return evicted;
  };
  const notifyPosted = (roomId: string, message: ChatMessage) => {
    if (!current()) return;
    for (const listener of [...postedListeners]) listener(roomId, message);
  };
  const subscribePosted = (listener: (roomId: string, message: ChatMessage) => void) => {
    postedListeners.add(listener);
    return () => { postedListeners.delete(listener); };
  };
  const actorListeners = new Set<() => void>();
  const subscribeActorsChanged = (listener: () => void) => {
    actorListeners.add(listener);
    return () => { actorListeners.delete(listener); };
  };
  const notifyActorsChanged = () => {
    if (current()) for (const listener of actorListeners) listener();
  };
  const optimisticReads = createChatOptimisticReadStore({
    current: () => owner,
    isCurrent: candidate => candidate === owner && current(),
  });
  const applyOptimisticReads = <T extends ChatSnapshot>(roomId: string, snapshot: T): T => {
    const reads = optimisticReads.overlayReads(roomId, snapshot.reads);
    return reads === snapshot.reads ? snapshot : { ...snapshot, reads };
  };
  const flushOptimisticReads = (roomId?: string) =>
    optimisticReads.flush(async (item): Promise<ChatOptimisticReadSendResult> => {
      if (!current()) return { status: 'drop' };
      try {
        const saved = await request<{ readSeq?: string }>(`/conversations/${chatId(item.roomId)}/read`, 'POST', {
          operationId: item.operationId,
          readSeq: item.readSeq,
          ...(item.threadRootId ? { threadRootId: item.threadRootId } : {}),
        });
        let confirmedSeq = item.readSeq;
        if (typeof saved?.readSeq === 'string' && /^\d+$/.test(saved.readSeq)) {
          const returned = BigInt(saved.readSeq);
          const requested = BigInt(item.readSeq);
          const clamped = !item.threadRootId && returned > requested ? requested : returned;
          confirmedSeq = chatCursor(String(clamped));
        }
        const human = session.identity.known?.id;
        if (human && current()) {
          const receipt = saved && typeof saved === 'object'
            ? { ...saved, readSeq: confirmedSeq, threadRootId: item.threadRootId ?? null }
            : { readSeq: confirmedSeq, threadRootId: item.threadRootId ?? null };
          const cache = peekHistory(human);
          if (cache) {
            void cache.readState(item.roomId, receipt, true).then(applied => {
              if (!applied && current()) cache.invalidate(item.roomId, true);
            }).catch(() => undefined);
          }
        }
        return { status: 'ok', confirmedSeq };
      } catch (error) {
        if (error instanceof Error && error.message === 'OWNER_CHANGED') return { status: 'drop' };
        if (chatAccessLost(error)) {
          optimisticReads.forgetRoom(item.roomId);
          return { status: 'drop' };
        }
        const status = typeof (error as { status?: unknown })?.status === 'number'
          ? (error as { status: number }).status
          : undefined;
        if (status === 429) {
          const deadline = noteRateLimit(error);
          return { status: 'retry', retryAfterMs: chatRetryWaitMs(deadline) || 1_000 };
        }
        if (status === 400 || status === 422 || status === 501) return { status: 'drop' };
        return { status: 'retry' };
      }
    }, { roomId });
  const session: ChatAccountSession = { owner, realm, authOwner, storeEpoch: mobileChatHistoryStoreEpoch(), auth,
    interruptDiscovery() { discovering = undefined; },
    identity: { request, peekHistory }, current, baseUrl, endpoint, request, peekHistory, releaseIdleHistories, noteRateLimit, rateLimitRemainingMs,
    notifyPosted, subscribePosted, notifyActorsChanged, subscribeActorsChanged, optimisticReads, applyOptimisticReads, flushOptimisticReads,
    history(human) {
      let opened = histories.get(human);
      if (!opened) {
        opened = (async () => {
          const url = await endpoint(); check();
          const { randomUUID } = await import('expo-crypto');
          let created: ChatHistory | undefined;
          created = createChatHistory({
            api: request,
            current,
            newGeneration: randomUUID,
            coalesceWrites: true,
            maxIdleMessages: IDLE_ROOM_MESSAGES,
            store: createMobileChatHistoryStore(userId, realm, url, human, current, room => {
              if (current()) created?.invalidate(room, true);
            }),
          });
          resolvedHistories.set(human, created);
          return created;
        })();
        histories.set(human, opened);
        const pending = opened;
        void pending.catch(() => {
          if (histories.get(human) === pending) {
            histories.delete(human);
            resolvedHistories.delete(human);
          }
        });
      }
      return opened;
    } };
  accountSession = session;
  return session;
}
function ordinaryRead(path: string, room: string, body: unknown): body is { threadRootId?: string } {
  if (path !== `/conversations/${room}/read` || !body || typeof body !== 'object') return false;
  const read = body as Record<string, unknown>;
  return ['following', 'muted', 'markedUnread', 'notificationMode'].every(field => read[field] === undefined);
}

export function useChatClient() {
  const auth = useAuth();
  const owner = `${auth.user?.id ?? ''}:${auth.accountGeneration}:${getActiveMobileSessionRealm()}`;
  const active = useRef(owner); active.current = owner;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const deps = useRef(auth); deps.current = auth;
  if (accountSession?.owner === owner) accountSession.auth = auth;
  return useMemo(() => {
    const session = chatAccountSession(owner, deps.current);
    const realm = session.realm;
    const current = () => mounted.current && active.current === owner && session.current();
    const check = () => { if (!current()) throw new Error('OWNER_CHANGED'); };
    const baseUrl = session.baseUrl;
    const endpoint = async () => { check(); const url = await session.endpoint(); check(); return url; };
    const request: ChatRequest = async <T,>(path: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE' = 'GET', body?: unknown, actorId?: string, signal?: AbortSignal) => {
      check();
      const result = await session.request<T>(path, method, body, actorId, signal);
      check();
      if (method !== 'GET') {
        const room = path.match(/^\/conversations\/([^/]+)/)?.[1];
        if (room && ordinaryRead(path, room, body)) await client.acceptRead(room, result, body.threadRootId, true).catch(() => client.invalidateHistory(room, true));
        else if (room) client.invalidateHistory(room, path.endsWith('/read'));
      }
      return result;
    };
    const client = createChatServerClient(request, listFor(owner), human => session.history(human), createChatInviteShares({
      baseUrl: () => getMobileEndpointForRealm(BUILD_AUTH_REGION, 'shareBaseUrl'), region: BUILD_AUTH_REGION, realm, current,
      apiFetch: (path, options) => deps.current.apiFetch(path, options),
    }), session.identity);
    const upload = createChatServerUpload({ request: session.request, current: session.current,
      operationId: () => `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      put: async (url, uri, type, signal, onTransferAttempt, assertCurrent, progress) => {
        const { putMobileAttachmentUploadFromFile } = await import('@/session/mobileAttachmentUpload');
        await putMobileAttachmentUploadFromFile(url, uri, type, {}, {
          signal,
          ...progress,
          signedHeaders: { 'Content-Type': type },
          onTransferAttempt,
          assertCurrent,
        });
      },
    });
    const uploadAvatar = (file: { uri: string; size: number; mimeType: 'image/jpeg' | 'image/png' }) => uploadPublicAvatar({ current,
      presign: async body => {
        check();
        let base: string;
        try { base = chatHttpsUrl(getMobileEndpointForRealm(realm, 'ossApiBaseUrl')).replace(/\/$/, ''); }
        catch { throw new Error('PROFILE_AVATAR_UPLOAD_FAILED'); }
        return deps.current.apiFetch('/api/oss/presign-put', { baseUrl: base, method: 'POST', body, cache: 'no-store', assertCurrent: check });
      },
      put: async (url, uri, headers) => {
        const { putMobileAttachmentUploadFromFile } = await import('@/session/mobileAttachmentUpload');
        check();
        await putMobileAttachmentUploadFromFile(url, uri, file.mimeType, {}, { signedHeaders: headers });
      },
    }, file);
    return { interruptDeliveryReads() { session.interruptDiscovery(); client.interruptPendingReads(); }, owner, realm, userId: auth.user?.id ?? '', current, baseUrl, endpoint, request, client, upload, uploadAvatar,
      async writeMaskMentionRead(roomId: string, batch: { readIds: string[]; operationId: string }) {
        await session.request(`/conversations/${chatId(roomId)}/mentions/read`, 'POST', {
          operationId: batch.operationId,
          messageIds: batch.readIds.map(chatId),
        });
        if (session.current()) session.peekHistory(session.identity.known?.id ?? '')?.invalidate(roomId);
      },
      knownSelfId: () => session.identity.known?.id,
      rateLimitRemainingMs: session.rateLimitRemainingMs,
      noteRateLimit: session.noteRateLimit,
      notifyPosted: (roomId: string, message: ChatMessage) => { if (current()) session.notifyPosted(roomId, message); },
      subscribePosted: session.subscribePosted,
      notifyActorsChanged: session.notifyActorsChanged,
      subscribeActorsChanged: session.subscribeActorsChanged,
      optimisticReads: session.optimisticReads,
      applyOptimisticReads: session.applyOptimisticReads,
      flushOptimisticReads: session.flushOptimisticReads,
      token: async () => { check(); await client.me(); const token = await deps.current.getAccessToken(); check(); return token; }, enabled: !!auth.user };
  }, [owner, !!auth.user]);
}

export function useChatServerRoster(enabled: boolean) {
  const api = useChatClient();
  const saved = peekCachedChatRoster(api.userId, api.realm);
  const known = useRef({ owner: api.owner, ids: new Set(saved?.ids) });
  if (known.current.owner !== api.owner) known.current = { owner: api.owner, ids: new Set(saved?.ids) };
  for (const id of api.client.personalList.ids()) known.current.ids.add(id);
  const snapshots = useRef(new Map<string, RosterEntry>());
  const selfIdRef = useRef({ owner: api.owner, id: '' });
  if (selfIdRef.current.owner !== api.owner) selfIdRef.current = { owner: api.owner, id: '' };
  const [state, setState] = useState(() => ({ owner: api.owner,
    rooms: saved?.items.filter(row => !api.client.personalList.hidden(row.item.ref.id)) ?? [] as ChatRosterRow[],
    loading: !saved, refreshing: false, error: null as string | null }));
  const activeVisit = useRef<{ lastFullSync?: number } | null>(null);
  const invalidatedRooms = useRef(new Set<string>());
  const read = useRemoteSyncCoordinator(async run => {
    const visit = activeVisit.current;
    const current = () => activeVisit.current === visit && !run.isStale() && api.current();
    if (!visit || !api.enabled || !enabled || !current()) return;
    const invalidated = invalidatedRooms.current;
    invalidatedRooms.current = new Set();
    setState(old => ({ ...old, refreshing: run.reasons.includes('visible') }));
    const saved = await readCachedChatRoster(api.userId, api.realm);
    const cached = saved ?? { items: [], ids: [] };
    if (!current()) return;
    for (const id of cached.ids) known.current.ids.add(id);
    if (saved) setState(old => old.owner === api.owner && !old.loading ? old : { owner: api.owner,
      rooms: cached.items.filter(row => !api.client.personalList.hidden(row.item.ref.id)), loading: false, refreshing: false, error: null });
    try {
      const explicitRefresh = run.reasons.includes('visible');
      const fullMetadata = visit.lastFullSync === undefined || run.reasons.some(reason => ['focus', 'connected', 'visible'].includes(reason));
      const readMarkersOnly = !fullMetadata && run.reasons.every(reason => reason === 'read-markers');
      const connectedOnly = run.reasons.every(reason => reason === 'connected')
        && visit.lastFullSync !== undefined
        && Date.now() - visit.lastFullSync < FULL_READ_REUSE_MS;
      const refreshMetadata = fullMetadata && !connectedOnly;
      if (refreshMetadata) visit.lastFullSync = undefined;
      const self = await api.client.me();
      if (!current()) return;
      const [, rawRooms] = await Promise.all([
        api.client.syncListState(refreshMetadata),
        api.client.list({ includeHidden: true }),
      ]);
      if (!current()) return;
      const rooms = rawRooms.filter(room => !api.client.personalList.hidden(room.id));
      selfIdRef.current = { owner: api.owner, id: self };
      if (api.optimisticReads.hasPending()) {
        void api.flushOptimisticReads();
      }
      const rows: ChatRosterRow[] = [];
      const fresh = new Map<string, RosterEntry>();
      const visibleRooms = rooms.filter(room => !room.archived);
      let partial = false;
      const now = Date.now();
      const cachedById = new Map(cached.items.map(row => [row.item.ref.id, row]));
      const fallbackRow = (room: (typeof visibleRooms)[number]) => {
        const previous = cachedById.get(room.id);
        const row = chatRoomRow(room);
        return previous ? { ...previous, item: { ...row.item,
          display: { ...previous.item.display, title: row.item.display.title, badges: row.item.display.badges },
          links: previous.item.links } } : row;
      };
      const roomPriorityAt = (room: (typeof visibleRooms)[number]) => {
        const cachedAt = cachedById.get(room.id)?.item.display.timestamp ?? 0;
        const updatedAt = Date.parse(room.updated_at);
        return Math.max(cachedAt, Number.isFinite(updatedAt) ? updatedAt : 0);
      };
      const orderedEntries = visibleRooms
        .map((room, index) => ({ room, index, priorityAt: roomPriorityAt(room) }))
        .sort((a, b) => b.priorityAt - a.priorityAt || a.index - b.index);
      const pollOnly = !fullMetadata && !run.reasons.includes('changed') && !run.reasons.includes('read-markers');
      const settled = new Set<string>();
      for (let offset = 0; offset < orderedEntries.length; offset += 4) {
        await Promise.all(orderedEntries.slice(offset, offset + 4).map(async ({ room, index }) => {
          const prev = invalidated.has(room.id) ? undefined : snapshots.current.get(room.id);
          const sameOwner = prev?.owner === api.owner;
          const headUnchanged = sameOwner && room.head !== undefined && prev.head === room.head;
          const reuseRecentConnected = connectedOnly && sameOwner && now - prev.at < FULL_READ_REUSE_MS
            && (room.head === undefined || prev.head === room.head);
          if (!explicitRefresh && api.rateLimitRemainingMs() > 0 && (sameOwner || cachedById.has(room.id))) {
            partial = true;
            if (sameOwner) {
              fresh.set(room.id, { ...prev, room });
              if (!prev.value.room.archived) rows[index] = chatRosterRow(room, api.applyOptimisticReads(room.id, prev.value), self, prev.activity, prev.mainChat);
            } else {
              rows[index] = fallbackRow(room);
            }
            settled.add(room.id);
            return;
          }
          let prefetchedActivity: ReturnType<typeof api.client.prefetchRosterActivity> | undefined;
          try {
            const reuseSnapshot = reuseRecentConnected || (headUnchanged && (
              readMarkersOnly ? now - prev.at < FULL_READ_REUSE_MS
                : !fullMetadata && !run.reasons.includes('changed') && !run.reasons.includes('read-markers')
            ));
            const prevActivityIdle = prev?.activity?.phase === 'idle';
            const reuseActivity = reuseRecentConnected
              || (pollOnly && reuseSnapshot && prevActivityIdle)
              || (!readMarkersOnly && reuseSnapshot && prevActivityIdle && now - prev!.at < FULL_READ_REUSE_MS)
              || (!explicitRefresh && api.rateLimitRemainingMs() > 0 && sameOwner);
            prefetchedActivity = reuseActivity ? undefined : api.client.prefetchRosterActivity(room.id);
            const value = reuseSnapshot
              ? prev!.value
              : await api.client.snapshot(room.id, room.head === undefined || fullMetadata || invalidated.has(room.id), room.head);
            if (!current()) return;
            if (!reuseSnapshot) api.optimisticReads.reconcileReads(room.id, value.reads);
            let activity: TeammateActivity | undefined;
            let mainChat: ChatMessage[] | undefined;
            if (!value.room.archived) {
              activity = reuseActivity ? prev?.activity : await api.client.rosterActivity(room.id, value, prefetchedActivity);
              if (activity === undefined && sameOwner && api.rateLimitRemainingMs() > 0) activity = prev.activity;
              if (!current()) return;
              mainChat = await api.client.rowMainChat(room.id, value).catch(() => undefined);
              rows[index] = chatRosterRow(room, api.applyOptimisticReads(room.id, value), self, activity, mainChat);
            }
            fresh.set(room.id, { owner: api.owner, head: room.head, room, value, activity, mainChat, at: reuseSnapshot ? prev!.at : Date.now() });
          } catch (error) {
            if (chatAccessLost(error)) {
              api.optimisticReads.forgetRoom(room.id);
              forgetChatServerMediaRoom(room.id);
            } else {
              mobileDebugLog('warn', 'recovery', 'companion-roster-refresh', { source: 'group-detail', status: (error as { status?: number })?.status });
              partial = true;
              rows[index] = fallbackRow(room);
            }
          } finally {
            settled.add(room.id);
            if (current()) await prefetchedActivity;
          }
        }));
        if (!current()) return;
        if (offset + 4 < orderedEntries.length) {
          const progressive = visibleRooms.flatMap((room, idx) => {
            if (api.client.personalList.hidden(room.id)) return [];
            const row = rows[idx] ?? (settled.has(room.id) ? undefined : fallbackRow(room));
            return row ? [row] : [];
          });
          setState(old => ({
            owner: api.owner,
            rooms: progressive,
            loading: false,
            refreshing: old.refreshing || run.reasons.includes('visible'),
            error: old.error,
          }));
        }
      }
      if (current()) {
        const marks: Promise<void>[] = [];
        for (const [id, snapshot] of fresh) {
          if (!current()) return;
          const effective = api.applyOptimisticReads(id, snapshot.value);
          marks.push(markRemoteResourceRead(api.userId, '', id, chatReadAt(effective, self), chatReadSequence(effective)));
        }
        await Promise.all(marks);
        if (!current()) return;
        snapshots.current = fresh;
        if (!partial) visit.lastFullSync = Date.now();
        for (const room of rooms) known.current.ids.add(room.id);
        for (const id of api.client.personalList.ids()) known.current.ids.add(id);
        const visible = rows.filter(row => !api.client.personalList.hidden(row.item.ref.id));
        setState({ owner: api.owner, rooms: visible, loading: false, refreshing: false, error: partial ? 'CHAT_LIST_FAILED' : null });
        await cacheChatRoster(api.userId, api.realm, visible, known.current.ids);
      }
    } catch (error) {
      if (current()) {
        mobileDebugLog('warn', 'recovery', 'companion-roster-refresh', { source: 'group-list', status: (error as { status?: number })?.status });
        setState(old => ({ owner: api.owner, rooms: old.owner === api.owner && !chatAccessLost(error) ? old.rooms.filter(row => !api.client.personalList.hidden(row.item.ref.id)) : [], loading: false, refreshing: false, error: error instanceof Error && error.message === 'CHAT_ENDPOINT_UNAVAILABLE' ? error.message : 'CHAT_LIST_FAILED' }));
        if (chatAccessLost(error)) {
          clearChatServerMediaCache({ clearNativeImageCache: true });
          await cacheChatRoster(api.userId, api.realm, [], known.current.ids);
        }
      }
    }
  }, api.owner);
  const refresh = useCallback(() => read({ reason: 'visible' }), [read]);
  useFocusEffect(useCallback(() => {
    if (!enabled || !api.enabled) return;
    let stopSocket: (() => void) | undefined;
    let socketState: 'connecting' | 'syncing' | 'subscribed' = 'connecting';
    let lastActorHead: string | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    const start = () => {
      if (getEffectiveAppState() !== 'active') return;
      activeVisit.current ??= {};
      stopSocket?.();
      socketState = 'connecting';
      void read({ reason: 'focus' });
      clearInterval(poll);
      poll = setInterval(() => {
        if (socketState === 'connecting') start();
        else if (socketState === 'subscribed') void read({ reason: 'poll' });
      }, 30_000);
      let cancelled = false;
      let disposeSocket: (() => void) | undefined;
      stopSocket = () => { cancelled = true; disposeSocket?.(); };
      void api.endpoint().then(baseUrl => {
        if (cancelled || !api.current()) return;
        disposeSocket = subscribeChatServer({ baseUrl, token: api.token, current: api.current, socket: url => new WebSocket(url),
        ready: async actorId => {
          socketState = 'syncing';
          let cursor: string;
          try { cursor = chatCursor((await api.request<{ head: string }>(`/changes?scope=actor:${actorId}&after=0&limit=1`)).head); }
          catch (error) {
            if ((error as { code?: string }).code !== 'RESET_REQUIRED') throw error;
            cursor = '0';
          }
          if (api.optimisticReads.hasPending()) await api.flushOptimisticReads();
          if (!cancelled && api.current()) {
            const missed = lastActorHead !== undefined && lastActorHead !== cursor;
            await read({ reason: missed ? 'focus' : 'connected' });
            if (!cancelled && api.current()) lastActorHead = cursor;
          }
          return { scope: `actor:${actorId}`, cursor };
        }, reset: async () => { await api.client.resyncListState(); if (api.optimisticReads.hasPending()) await api.flushOptimisticReads(); await read({ reason: 'focus' }); }, changed: changes => {
          const markersOnly = !!changes?.length && changes.every(change =>
            change.type === 'read.changed' && typeof change.entityId === 'string'
            && snapshots.current.get(change.entityId)?.owner === api.owner);
          if (!changes || changes.some(change => change.type === 'actor.changed')) api.notifyActorsChanged();
          for (const change of changes ?? []) {
            if (change.type === 'conversation.list.changed') api.client.personalList.merge(change.data);
            if ((change.type === 'read.changed' || change.type === 'membership.changed') && typeof change.entityId === 'string') {
              api.client.invalidateHistory(change.entityId, true);
              invalidatedRooms.current.add(change.entityId);
              snapshots.current.delete(change.entityId);
            }
          }
          return read({ reason: markersOnly ? 'read-markers' : 'changed' });
        }, available: () => { socketState = 'subscribed'; api.notifyActorsChanged(); }, unavailable: () => { socketState = 'connecting'; } });
      }).catch(() => {});
    };
    const stop = () => {
      activeVisit.current = null;
      clearInterval(poll);
      stopSocket?.();
      stopSocket = undefined;
    };
    start();
    const foreground = subscribeAppForegroundState(value => { if (value === 'active') start(); else stop(); });
    return () => { stop(); foreground.remove(); };
  }, [api, enabled, read]));
  useEffect(() => api.client.personalList.subscribe(({ conversationId, hidden }) => {
    if (!api.current()) return;
    known.current.ids.add(conversationId);
    if (hidden) {
      api.optimisticReads.forgetRoom(conversationId);
      forgetChatServerMediaRoom(conversationId);
    }
    setState(old => old.owner !== api.owner ? old : { ...old, rooms: old.rooms.filter(row => !api.client.personalList.hidden(row.item.ref.id)) });
    if (hidden) void hideCachedChatRooms(api.userId, api.realm, [conversationId]);
  }), [api]);
  const [optimisticPersistGen, setOptimisticPersistGen] = useState(0);
  useEffect(() => api.optimisticReads.subscribe(() => {
    if (!api.current() || selfIdRef.current.owner !== api.owner || !selfIdRef.current.id) return;
    const self = selfIdRef.current.id;
    setState(old => {
      if (old.owner !== api.owner || !old.rooms.length) return old;
      let changed = false;
      const nextRooms = old.rooms.map(row => {
        const entry = snapshots.current.get(row.item.ref.id);
        if (!entry || entry.owner !== api.owner || entry.value.room.archived) return row;
        const effective = api.applyOptimisticReads(entry.room.id, entry.value);
        const projected = chatRosterRow(entry.room, effective, self, entry.activity, entry.mainChat);
        if (
          projected.chatUnread?.count === row.chatUnread?.count
          && projected.chatUnread?.mentioned === row.chatUnread?.mentioned
          && projected.chatUnread?.threadCount === row.chatUnread?.threadCount
          && projected.chatUnread?.threadMentioned === row.chatUnread?.threadMentioned
          && projected.notificationMode === row.notificationMode
        ) {
          return row;
        }
        changed = true;
        return projected;
      });
      return changed ? { ...old, rooms: nextRooms } : old;
    });
    setOptimisticPersistGen(n => n + 1);
  }), [api]);
  useEffect(() => {
    if (optimisticPersistGen === 0 || !api.current() || state.owner !== api.owner || !state.rooms.length) return;
    void cacheChatRoster(api.userId, api.realm, state.rooms, known.current.ids);
  }, [api, optimisticPersistGen, state.owner, state.rooms]);
  const own = state.owner === api.owner;
  return { items: own ? state.rooms : [], serverIds: known.current.ids, loading: api.enabled && (!own || state.loading),
    refreshing: own && state.refreshing, error: own ? state.error : null, refresh };
}

const FULL_READ_REUSE_MS = 30_000;
const METADATA_READS = ['connected', 'reads'];
const GROUP_RECOVERY_BACKOFF_MS = [2_000, 4_000, 8_000, 15_000, 30_000];
const GROUP_CONNECTION_INIT_TIMEOUT_MS = 120_000;

function mergeTimelineMessages(
  existing: readonly ChatMessage[] | undefined,
  incoming: readonly ChatMessage[],
  threadRootId?: string,
  minSequence?: string | null,
): ChatMessage[] {
  const byId = new Map<string, ChatMessage>();
  for (const message of existing ?? []) byId.set(message.id, message);
  const floor = minSequence && /^\d+$/.test(minSequence) ? BigInt(minSequence) : null;
  for (const message of incoming) {
    const matches = threadRootId
      ? message.threadRootId === threadRootId || message.id === threadRootId
      : !message.threadRootId;
    if (!matches) continue;
    const prev = byId.get(message.id);
    if (!prev && floor !== null && BigInt(message.seq) < floor) continue;
    if (!prev || (message.revision ?? 0) >= (prev.revision ?? 0)) {
      byId.set(message.id, prev ? { ...prev, ...message } : message);
    }
  }
  return [...byId.values()].sort((a, b) => {
    const sa = BigInt(a.seq), sb = BigInt(b.seq);
    return sa > sb ? -1 : sa < sb ? 1 : 0;
  });
}

function mergeMessageUpdates(
  base: readonly ChatMessage[] | undefined,
  incoming: readonly ChatMessage[] | undefined,
): ChatMessage[] | undefined {
  if (!base?.length && !incoming?.length) return undefined;
  const byId = new Map<string, ChatMessage>();
  for (const message of base ?? []) byId.set(message.id, message);
  for (const message of incoming ?? []) {
    const prev = byId.get(message.id);
    if (!prev || (message.deleted && !prev.deleted) || (!prev.deleted && (message.revision ?? 0) >= (prev.revision ?? 0))) {
      byId.set(message.id, prev ? { ...prev, ...message } : message);
    }
  }
  return byId.size ? [...byId.values()] : undefined;
}

function hasLiveRoomWork(page: ChatPage | undefined): boolean {
  if (!page) return false;
  if ((page.executions ?? []).some(e => ['queued', 'running', 'needs_input', 'stopping'].includes(e.status))) return true;
  if ((page.plans ?? []).some(p => ['proposed', 'running', 'waiting'].includes(p.status))) return true;
  return false;
}

function changeContainsPlanCard(change: { type: string; data: unknown }): boolean {
  const message = (change.data as { message?: ChatMessage } | null | undefined)?.message;
  if (!message || !Array.isArray(message.content)) return false;
  return message.content.some(block => block?.type === 'card' && block.namespace === 'cindy.plan');
}

function changeAffectsThreadAggregate(change: { type: string; data: unknown }, threadRootId?: string): boolean {
  if (change.type === 'reaction.changed') return true;
  const message = (change.data as { message?: ChatMessage } | null | undefined)?.message;
  if (!message) return false;
  if (!threadRootId && message.threadRootId) return true;
  return Array.isArray(message.content) && message.content.some(block => block?.type === 'card' && block.namespace === 'cindy.thread-share');
}

type RoomOutbox = {
  pending: readonly DurableOutboxRecord[];
  pendingBlocker?: { clientId: string; threadRootId?: string };
};

function useRoomOutboxRows(accountId: string | null, groupId: string, threadRootId?: string): RoomOutbox {
  const getSnapshot = useMemo(() => {
    let source: readonly DurableOutboxRecord[] | null = null;
    let snapshot: RoomOutbox = { pending: [] };
    return () => {
      const records = mobileDurableOutbox.getSnapshot();
      if (records === source) return snapshot;
      const room = records.filter(row => accountId !== null && row.accountId === accountId && row.chat?.roomId === groupId);
      const next = room.filter(row => row.chat!.input.threadRootId === threadRootId);
      const head = next.some(row => row.state === 'queued') ? room.find(isChatSendCandidate) : undefined;
      const waitingOnUpload = head?.state === 'queued' && head.uploads.some(file => !head.item.attachmentSlots[file.slot])
        && next.some(row => row !== head && row.state === 'queued');
      const blocker = head && (head.state === 'failed' || waitingOnUpload) && !head.suspended && !head.chat?.messageId
        ? head : undefined;
      source = records;
      const pending = next.length === snapshot.pending.length && next.every((row, index) => row === snapshot.pending[index])
        ? snapshot.pending : next;
      if (pending === snapshot.pending && blocker?.item.clientId === snapshot.pendingBlocker?.clientId
        && blocker?.chat?.input.threadRootId === snapshot.pendingBlocker?.threadRootId) return snapshot;
      snapshot = { pending, pendingBlocker: blocker && { clientId: blocker.item.clientId, threadRootId: blocker.chat!.input.threadRootId } };
      return snapshot;
    };
  }, [accountId, groupId, threadRootId]);
  return useSyncExternalStore(mobileDurableOutbox.subscribe, getSnapshot);
}

export function useChatServerGroup(groupId: string, enabled: boolean, threadRootId?: string, notificationResponse?: string) {
  const api = useChatClient();
  const focused = useIsFocused();
  const { t } = useTranslation();
  const identity = `${api.owner}:${groupId}:${threadRootId ?? 'main'}`;
  const active = useRef(identity); active.current = identity;
  useEffect(() => {
    if (!enabled || !groupId) return;
    return retainChatMessageCache(groupId);
  }, [enabled, groupId]);
  const notificationKey = notificationResponse || '';
  const notificationRef = useRef({ identity, key: notificationKey, triggeredKey: '', verifiedKey: '' });
  if (notificationRef.current.identity !== identity) {
    notificationRef.current = { identity, key: notificationKey, triggeredKey: '', verifiedKey: '' };
  } else {
    notificationRef.current.key = notificationKey;
  }
  const stopOwner = useMemo(() => ({}), [identity, enabled, focused]);
  const stopOwnerRef = useRef(stopOwner); stopOwnerRef.current = stopOwner;
  const pendingAccount = enabled && api.current() ? getMobileAuthOwner().accountKey : null;
  const { pending, pendingBlocker } = useRoomOutboxRows(pendingAccount, groupId, threadRootId);
  const cached = (() => {
    if (!enabled || !api.enabled || !groupId || api.client.personalList.hidden(groupId)) return null;
    const saved = peekChatMessages(groupId, threadRootId);
    const liveSnap = api.client.peekSnapshot(groupId);
    const selfId = saved?.self ?? api.knownSelfId();
    if (liveSnap && liveSnap.room.id === groupId && selfId) {
      const liveNewer = !saved || BigInt(liveSnap.cursor) > BigInt(saved.page.snapshot.cursor);
      if (liveNewer) {
        const merged = mergeTimelineMessages(saved?.page.messages, liveSnap.messages, threadRootId, saved?.page.before);
        if (merged.length > 0 || saved) {
          return {
            version: 1 as const,
            self: selfId,
            actors: saved?.actors ?? [],
            page: {
              ...(saved?.page ?? { before: null }),
              snapshot: liveSnap,
              messages: merged,
              historyRevision: liveSnap.cacheGeneration,
              ...(threadRootId ? { threadRootId } : {}),
            },
          };
        }
      }
    }
    return saved;
  })();
  const [state, setState] = useJsonSnapshotState<{ identity: string; value: BotGroupChatState; online: boolean; verified: boolean; verifiedNotification?: string; loadingOlder: boolean }>(() => {
    if (cached) api.client.groupAssistant(cached.page.snapshot.room, cached.self);
    const cachedPage = cached ? { ...cached.page, snapshot: api.applyOptimisticReads(groupId, cached.page.snapshot) } : null;
    return { identity, value: cached && cachedPage ? { kind: 'ready', group: chatGroupView(cachedPage, cached.self, cached.actors, 'group') } : { kind: 'loading' },
      online: true, verified: false, loadingOlder: false };
  });
  const optimisticReadVersion = useSyncExternalStore(api.optimisticReads.subscribe, api.optimisticReads.getVersion);
  const page = useRef<{ identity: string; page: ChatPage; self: string; actors: ChatActor[] } | null>(cached ? { identity, ...cached } : null);
  const accessGeneration = useRef(0);
  const deferredMetadataVersion = useRef(0);
  const freshRead = useRef(false);
  const connectionRead = useRef<{ identity: string; current: () => boolean; pending: boolean } | null>(null);
  const fullRead = useRef({ identity, at: 0 });
  const recoveryControl = useRef<{ identity: string; schedule: (retryAt?: number) => void; ensureScheduled: (retryAt?: number) => void; clear: () => void; reset: () => void } | null>(null);
  const actorsRead = useRef({ identity, ok: false });
  const opening = useRef({ identity, at: Date.now(), shownMs: cached ? 0 : -1, source: cached ? 'memory' : '', fresh: false });
  if (opening.current.identity !== identity) opening.current = { identity, at: Date.now(), shownMs: cached ? 0 : -1, source: cached ? 'memory' : '', fresh: false };
  const olderPending = useRef<Promise<void> | null>(null);
  const readingIdsRef = useRef<{ identity: string; ids: Set<string> }>({ identity, ids: new Set() });
  if (readingIdsRef.current.identity !== identity) readingIdsRef.current = { identity, ids: new Set() };
  const readingUpdateSeqRef = useRef(0);
  const bufferedReadingUpdatesRef = useRef<{
    identity: string;
    entries: Map<string, { message: ChatMessage; seq: number; historyRevision?: string; aggregate: boolean }>;
  }>({ identity, entries: new Map() });
  if (bufferedReadingUpdatesRef.current.identity !== identity) {
    bufferedReadingUpdatesRef.current = { identity, entries: new Map() };
  }
  const recordReadingUpdates = useCallback((
    messages: readonly ChatMessage[],
    historyRevision: string | undefined,
    aggregateIds?: ReadonlySet<string>,
  ) => {
    if (!messages.length) return;
    const store = bufferedReadingUpdatesRef.current;
    if (store.identity !== identity) {
      store.identity = identity;
      store.entries.clear();
    }
    for (const message of messages) {
      const matches = threadRootId
        ? message.threadRootId === threadRootId || message.id === threadRootId
        : !message.threadRootId;
      if (!matches) continue;
      const prev = store.entries.get(message.id);
      const sameRev = !!prev && prev.historyRevision === historyRevision;
      const isAggregateDelta = !!aggregateIds?.has(message.id);
      const nextAggregate = aggregateIds === undefined ? false : isAggregateDelta || (sameRev && prev.aggregate);
      if (
        sameRev
        && !message.deleted
        && (prev.message.deleted || (message.revision ?? 0) < (prev.message.revision ?? 0))
      ) {
        if (nextAggregate && !prev.aggregate) {
          store.entries.set(message.id, { ...prev, seq: ++readingUpdateSeqRef.current, aggregate: true });
        }
        continue;
      }
      const mergedMessage = sameRev
        ? {
            ...prev.message,
            ...message,
            ...(isAggregateDelta && message.reactions === undefined ? { reactions: prev.message.reactions } : {}),
          }
        : message;
      store.entries.delete(message.id);
      store.entries.set(message.id, {
        message: mergedMessage,
        seq: ++readingUpdateSeqRef.current,
        historyRevision,
        aggregate: nextAggregate,
      });
      if (store.entries.size > 256) {
        const oldestKey = store.entries.keys().next().value;
        if (oldestKey !== undefined) store.entries.delete(oldestKey);
      }
    }
  }, [identity, threadRootId]);
  const planAction = useRef<{ identity: string; key: string; operationId: string; pending: boolean; controller: AbortController } | null>(null);
  if (!enabled || !focused || planAction.current?.identity !== identity) {
    planAction.current?.controller.abort();
    planAction.current = null;
  }
  useFocusEffect(useCallback(() => () => {
    planAction.current?.controller.abort();
    planAction.current = null;
  }, [identity, enabled]));
  const valid = useCallback(() => api.current() && active.current === identity, [api, identity]);
  const loseAccess = useCallback(() => {
    accessGeneration.current++; freshRead.current = false; page.current = null;
    readingIdsRef.current.ids.clear();
    bufferedReadingUpdatesRef.current.entries.clear();
    if (recoveryControl.current?.identity === identity) recoveryControl.current.clear();
    api.optimisticReads.forgetRoom(groupId);
    forgetChatServerMediaRoom(groupId);
    if (valid()) { void forgetRemoteResource(api.userId, groupId); void forgetChatMessages(groupId); void api.client.clearHistory(groupId).catch(() => undefined); }
    setState({ identity, value: { kind: 'missing' }, online: false, verified: false, loadingOlder: false });
  }, [valid, api, groupId, identity]);
  const [threadsSyncing, setThreadsSyncing] = useState(false);
  const index = useRef<{ identity: string; generation: number; cursor: string; revision?: string; result: ThreadBackfill; mentionVersion: string } | null>(null);
  const backfillInFlight = useRef<AbortController | null>(null);
  const retryAtRef = useRef(0);
  if (enabled && api.enabled && !threadRootId && index.current?.identity !== identity) {
    const cached = peekChatThreadIndex(groupId);
    index.current = cached
      ? { identity, generation: accessGeneration.current, cursor: cached.cursor, revision: cached.revision, result: cached.result, mentionVersion: cached.mentionVersion }
      : null;
  }
  useEffect(() => {
    setThreadsSyncing(false);
    return () => {
      backfillInFlight.current?.abort();
      backfillInFlight.current = null;
      retryAtRef.current = 0;
    };
  }, [identity]);
  const currentIndex = useCallback((revision?: string) => {
    const saved = index.current;
    return saved?.identity === identity && saved.generation === accessGeneration.current && saved.revision === revision ? saved : null;
  }, [identity]);
  const view = useCallback((next: ChatPage, self: string, actors: ChatActor[]) => {
    const history = currentIndex(next.historyRevision)?.result;
    const effectiveSnapshot = api.applyOptimisticReads(groupId, next.snapshot);
    const withReads = effectiveSnapshot === next.snapshot ? next : { ...next, snapshot: effectiveSnapshot };
    const shown = history ? { ...withReads, cachedMessages: [...history.messages, ...(withReads.cachedMessages ?? [])],
      threadRoots: { ...history.roots, ...withReads.threadRoots } } : withReads;
    const capabilities = api.client.lifecycleCapabilities();
    return { ...chatGroupView(shown, self, actors, 'group', capabilities), ...capabilities, ...api.client.groupAssistant(shown.snapshot.room, self) };
  }, [api, currentIndex, groupId]);
  const hydrate = useCallback(async (previous: NonNullable<typeof page.current>) => {
    const enriched = await api.client.hydrateThreads(groupId, previous.page);
    if (!valid() || page.current !== previous || olderPending.current) return;
    page.current = { ...previous, page: enriched };
    setState(old => ({ ...old, value: { kind: 'ready', group: view(enriched, previous.self, previous.actors) } }));
    void cacheChatMessages(groupId, { version: 1, page: enriched, self: previous.self, actors: previous.actors }, true);
  }, [api, groupId, valid, view]);
  useEffect(() => subscribeChatInvalidation(roomId => {
    if (roomId !== groupId || !valid()) return;
    accessGeneration.current++; freshRead.current = false; page.current = null;
    readingIdsRef.current.ids.clear();
    bufferedReadingUpdatesRef.current.entries.clear();
    setState({ identity, value: { kind: 'missing' }, online: false, verified: false, loadingOlder: false });
  }), [api, identity, groupId]);
  useEffect(() => {
    if (!enabled || !api.enabled || api.client.personalList.hidden(groupId)) return;
    let cancelled = false;
    const generation = accessGeneration.current;
    const before = page.current;
    if (!threadRootId && !peekChatThreadIndex(groupId)) {
      void readChatThreadIndex(groupId).then(cachedIndex => {
        if (cancelled || !cachedIndex || !valid() || generation !== accessGeneration.current) return;
        if (index.current?.identity === identity) return;
        index.current = { identity, generation, cursor: cachedIndex.cursor, revision: cachedIndex.revision, result: cachedIndex.result, mentionVersion: cachedIndex.mentionVersion };
        const latest = page.current;
        if (latest?.identity === identity && latest.page.historyRevision === cachedIndex.revision) {
          setState(old => old.identity === identity ? { ...old, value: { kind: 'ready', group: view(latest.page, latest.self, latest.actors) } } : old);
        }
      });
    }
    void readChatMessages(groupId, threadRootId).then(saved => {
      if (cancelled || !saved || !valid() || generation !== accessGeneration.current
        || page.current !== before) return;
      const liveSnap = api.client.peekSnapshot(groupId);
      const preferredSnap = before && BigInt(before.page.snapshot.cursor) >= BigInt(saved.page.snapshot.cursor)
        ? before.page.snapshot
        : liveSnap && liveSnap.room.id === groupId && BigInt(liveSnap.cursor) >= BigInt(saved.page.snapshot.cursor)
          ? liveSnap
          : null;
      const hydrated = preferredSnap
        ? {
            self: before?.self ?? saved.self,
            actors: saved.actors.length ? saved.actors : (before?.actors ?? []),
            page: {
              ...saved.page,
              snapshot: preferredSnap,
              messages: mergeTimelineMessages(
                saved.page.messages,
                before ? before.page.messages : preferredSnap.messages,
                threadRootId,
                saved.page.before,
              ),
              historyRevision: (preferredSnap as { cacheGeneration?: string }).cacheGeneration
                ?? before?.page.historyRevision
                ?? saved.page.historyRevision,
              ...(threadRootId ? { threadRootId } : {}),
            },
          }
        : saved;
      page.current = { identity, ...hydrated };
      if (opening.current.identity === identity && opening.current.shownMs < 0) { opening.current.shownMs = Date.now() - opening.current.at; opening.current.source = 'disk'; }
      setState(old => ({ identity, value: { kind: 'ready', group: view(hydrated.page, hydrated.self, hydrated.actors) },
        online: old.identity === identity ? old.online : true, verified: false, loadingOlder: false }));
    });
    return () => { cancelled = true; };
  }, [api, identity, enabled, groupId, threadRootId]);
  const request = useRemoteSyncCoordinator(async run => {
    if (!enabled || !api.enabled) return;
    const generation = accessGeneration.current;
    const connection = run.reasons.includes('connected') && connectionRead.current?.identity === identity && connectionRead.current.pending
      ? connectionRead.current : null;
    const current = () => !run.isStale() && valid() && generation === accessGeneration.current && (!connection || connection.current());
    if (!current()) return;
    const requestNotification = notificationRef.current.key;
    const needsNotificationRefresh = !!requestNotification && notificationRef.current.verifiedKey !== requestNotification;
    if (needsNotificationRefresh) {
      notificationRef.current.triggeredKey = requestNotification;
      api.client.invalidateHistory(groupId, true);
    }
    const verified = !needsNotificationRefresh && freshRead.current && fullRead.current.identity === identity && page.current?.identity === identity
      && (run.reasons.every(reason => reason === 'reads')
        || run.reasons.every(reason => METADATA_READS.includes(reason)) && Date.now() - fullRead.current.at < FULL_READ_REUSE_MS) ? page.current : null;
    const skipMetadata = !needsNotificationRefresh && run.reasons.every(reason => reason === 'push-message') && page.current?.identity === identity;
    freshRead.current = false;
    const started = Date.now();
    let stopTrackingPosts: (() => void) | undefined;
    try {
      await waitForRemoteSync(run.signal, () => api.client.syncListState(run.reasons.some(reason => ['focus', 'visible', 'connected'].includes(reason)), { signal: run.signal }));
      if (!current()) return;
      if (api.client.personalList.hidden(groupId)) { loseAccess(); return; }
      const previousEntry = page.current?.identity === identity ? page.current : null;
      const previous = previousEntry?.page ?? null;
      const oldest = previous?.messages.filter(message => !threadRootId || message.threadRootId === threadRootId).reduce<string | undefined>((oldest, message) => !oldest || BigInt(message.seq) < BigInt(oldest) ? message.seq : oldest, undefined);
      const knownActors = (verified || skipMetadata) && actorsRead.current.identity === identity && actorsRead.current.ok
        ? (verified?.actors ?? previousEntry?.actors ?? null) : null;
      const loadSeq = readingUpdateSeqRef.current;
      const postedDuringRead = new Map<string, string | undefined>();
      stopTrackingPosts = api.subscribePosted((roomId, message) => {
        if (roomId === groupId && current()) {
          postedDuringRead.set(message.id, page.current?.page.historyRevision);
        }
      });
      const preserveNewerMessages = (candidate: ChatPage): ChatPage => {
        const liveSnap = api.client.peekSnapshot(groupId);
        const current = page.current?.identity === identity ? page.current.page : null;
        const sameRevision = (rev: string | undefined) => !candidate.historyRevision || !rev || rev === candidate.historyRevision;
        const newerBuffered = [...bufferedReadingUpdatesRef.current.entries.values()]
          .filter(entry => entry.seq > loadSeq && sameRevision(entry.historyRevision)
            && !(entry.aggregate && entry.message.reactions === undefined))
          .map(entry => entry.message);
        const currentNewer = current && sameRevision(current.historyRevision)
          && BigInt(current.snapshot.cursor) > BigInt(candidate.snapshot.cursor) ? current : null;
        const liveNewer = liveSnap && sameRevision(liveSnap.cacheGeneration)
          && BigInt(liveSnap.cursor) > BigInt(candidate.snapshot.cursor) ? liveSnap : null;
        const messageUpdates = mergeMessageUpdates(candidate.messageUpdates, newerBuffered);
        const currentPosts = current && postedDuringRead.size
          ? current.messages.filter(message => postedDuringRead.has(message.id)
            && postedDuringRead.get(message.id) === candidate.historyRevision)
          : [];
        const received = currentPosts.length ? new Set([
          ...candidate.messages.map(message => message.id),
          ...(messageUpdates ?? []).filter(message => message.deleted).map(message => message.id),
        ]) : null;
        const missingPosts = currentPosts.filter(message => !received?.has(message.id));
        if (!currentNewer && !liveNewer && !missingPosts.length) {
          return messageUpdates === candidate.messageUpdates ? candidate : { ...candidate, messageUpdates };
        }
        const newestSnapshot = liveNewer && (!currentNewer || BigInt(liveNewer.cursor) >= BigInt(currentNewer.snapshot.cursor))
          ? liveNewer : currentNewer?.snapshot ?? candidate.snapshot;
        return {
          ...candidate,
          snapshot: newestSnapshot,
          messages: mergeTimelineMessages(
            candidate.messages,
            [...missingPosts, ...(currentNewer?.messages ?? []), ...(liveNewer?.messages ?? [])],
            threadRootId,
            candidate.before,
          ),
          ...(messageUpdates ? { messageUpdates } : {}),
        };
      };
      const onMessages = (partial: ChatPage) => {
        if (!current()) return;
        api.optimisticReads.reconcileReads(groupId, partial.snapshot.reads);
        const selfId = previousEntry?.self ?? api.knownSelfId();
        if (!selfId) return;
        const actorsList = previousEntry?.actors ?? [];
        const mergedPartial = preserveNewerMessages(partial);
        page.current = { identity, page: mergedPartial, self: selfId, actors: actorsList };
        setState(old => ({ identity, value: { kind: 'ready', group: view(mergedPartial, selfId, actorsList) }, online: true, verified: old.identity === identity && old.verified, verifiedNotification: old.identity === identity ? old.verifiedNotification : undefined, loadingOlder: false }));
      };
      const metadataVersionAtLoad = deferredMetadataVersion.current;
      const shownMessageIds = readingIdsRef.current.ids.size ? [...readingIdsRef.current.ids] : undefined;
      const [loadedNext, self, actors] = await waitForRemoteSync(run.signal, () => Promise.all([
        api.client.load(groupId, oldest, threadRootId, 0, verified?.page, {
          previous: previous ?? undefined, skipMetadata, onMessages, ...(shownMessageIds ? { shownMessageIds } : {}),
        }),
        api.client.me(),
        knownActors ?? api.client.actors().then(value => { if (current()) actorsRead.current = { identity, ok: true }; return value; },
          (): ChatActor[] => { if (current()) actorsRead.current = { identity, ok: false }; return []; }),
      ]));
      if (!current()) return;
      if (api.client.personalList.hidden(groupId)) { loseAccess(); return; }
      api.optimisticReads.reconcileReads(groupId, loadedNext.snapshot.reads);
      if (api.optimisticReads.hasPending(groupId)) void api.flushOptimisticReads(groupId);
      if (loadedNext.messageUpdates?.length) {
        recordReadingUpdates(loadedNext.messageUpdates, loadedNext.historyRevision);
      }
      const deferredDuringLoad = deferredMetadataVersion.current !== metadataVersionAtLoad;
      const next = preserveNewerMessages(deferredDuringLoad ? { ...loadedNext, metadataIncomplete: true } : loadedNext);
      const complete = !next.metadataIncomplete;
      freshRead.current = complete;
      const reused = !!verified && next.messages === verified.page.messages;
      if (!reused && complete) fullRead.current = { identity, at: Date.now() };
      if (complete && recoveryControl.current?.identity === identity) recoveryControl.current.reset();
      if (opening.current.identity === identity && !opening.current.fresh) {
        opening.current.fresh = true;
        const verifiedMs = Date.now() - opening.current.at;
        if (mobileDebugEnabled()) mobileDebugLog('info', 'performance', 'chat-group-open', {
          shownFrom: opening.current.shownMs < 0 ? 'network' : opening.current.source, shownMs: opening.current.shownMs < 0 ? verifiedMs : opening.current.shownMs,
          verifiedMs, readMs: Date.now() - started, messages: next.messages.length, thread: !!threadRootId });
      }
      page.current = { identity, page: next, self, actors };
      const confirming = mobileDurableOutbox.getSnapshot().some(row => row.chat?.roomId === groupId && !!row.chat.messageId);
      const cachedPage = next.messageUpdates ? { ...next, messageUpdates: undefined } : next;
      void cacheChatMessages(groupId, { version: 1, page: cachedPage, self, actors }, !confirming).then(saved => {
        if (saved && valid() && generation === accessGeneration.current) return settleChatOutbox(mobileDurableOutbox, groupId, new Set(next.messages.map(message => message.id)),
          new Set(Object.entries(chatThreadMetadata(next, self).shares).filter(([, share]) => share.bySelf).map(([replyId]) => replyId)));
      }).catch(() => undefined);
      if (requestNotification && notificationRef.current.identity === identity) {
        notificationRef.current.verifiedKey = requestNotification;
      }
      setState({ identity, value: { kind: 'ready', group: view(next, self, actors) }, online: true, verified: true, verifiedNotification: requestNotification, loadingOlder: false });
      void hydrate(page.current).catch(() => undefined);
      if (!complete && recoveryControl.current?.identity === identity) {
        if (deferredDuringLoad && !loadedNext.metadataRetryAt) recoveryControl.current.ensureScheduled();
        else recoveryControl.current.schedule(next.metadataRetryAt);
      }
    } catch (error) {
      if (!current()) return;
      if (chatAccessLost(error)) loseAccess();
      else {
        const rawCode = (error as { code?: unknown })?.code ?? (error instanceof Error ? error.message : undefined);
        const code = typeof rawCode === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(rawCode) ? rawCode : 'CHAT_READ_FAILED';
        const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : undefined;
        mobileDebugLog('warn', 'recovery', 'chat-group-sync-failed', {
          code,
          ...(status !== undefined ? { status } : {}),
          reasons: run.reasons,
          elapsedMs: Date.now() - started,
          thread: !!threadRootId,
        });
        setState(old => ({ identity, value: old.identity === identity && old.value.kind === 'ready' ? old.value : { kind: 'error', message: error instanceof Error && error.message === 'CHAT_ENDPOINT_UNAVAILABLE' ? error.message : 'CHAT_READ_FAILED' }, online: false, verified: old.identity === identity && old.verified, verifiedNotification: old.identity === identity ? old.verifiedNotification : undefined, loadingOlder: false }));
        if (recoveryControl.current?.identity === identity) {
          recoveryControl.current.schedule(api.noteRateLimit(error));
        }
      }
    } finally { stopTrackingPosts?.(); }
  }, identity);
  const reload = useCallback(() => { api.client.invalidateHistory(groupId, true); void request({ reason: 'changed' }); }, [api, groupId, request]);
  useFocusEffect(useCallback(() => {
    if (!enabled || !api.enabled || !groupId) return;
    let stop: (() => void) | undefined;
    let socketState: 'endpoint' | 'connecting' | 'syncing' | 'retrying' | 'subscribed' | 'terminal' = 'endpoint';
    let connectingSince = 0;
    let recovery: ReturnType<typeof setInterval> | undefined;
    let backoffTimer: ReturnType<typeof setTimeout> | undefined;
    let backoffAttempts = 0;
    const clearBackoff = () => { if (backoffTimer) { clearTimeout(backoffTimer); backoffTimer = undefined; } };
    const control = {
      identity,
      clear: clearBackoff,
      reset: () => { backoffAttempts = 0; clearBackoff(); },
      schedule: (retryAt?: number) => {
        if (getEffectiveAppState() !== 'active' || active.current !== identity) return;
        clearBackoff();
        const step = GROUP_RECOVERY_BACKOFF_MS[Math.min(backoffAttempts, GROUP_RECOVERY_BACKOFF_MS.length - 1)]!;
        backoffAttempts++;
        const waitMs = Math.max(step, chatRetryWaitMs(retryAt), api.rateLimitRemainingMs());
        const retry = () => {
          backoffTimer = undefined;
          if (active.current !== identity || getEffectiveAppState() !== 'active' || freshRead.current) return;
          const remaining = api.rateLimitRemainingMs();
          if (remaining > 0) backoffTimer = setTimeout(retry, remaining);
          else void request({ reason: 'changed' });
        };
        backoffTimer = setTimeout(retry, waitMs);
      },
      ensureScheduled: (retryAt?: number) => {
        if (!backoffTimer) control.schedule(retryAt);
      },
    };
    recoveryControl.current = control;
    const invalidateThreadIndex = (change: ChatChangesFrame['changes'][number]) => {
      if (change.type !== 'message.updated' && change.type !== 'message.deleted' && change.type !== 'membership.changed') return;
      if (change.type === 'membership.changed') {
        backfillInFlight.current?.abort();
        index.current = null;
        forgetChatThreadIndex(groupId);
        return;
      }
      const data = change.data as { threadRootId?: unknown; message?: { id?: unknown; threadRootId?: unknown } } | null;
      const id = change.entityId ?? data?.message?.id;
      const saved = index.current?.result;
      const retained = saved && typeof id === 'string' ? saved.messages.findIndex(message => message.id === id) : -1;
      const affectsCached = !!saved && typeof id === 'string' && (retained >= 0 || Object.hasOwn(saved.roots, id));
      const isThreadMessage = typeof data?.threadRootId === 'string' || typeof data?.message?.threadRootId === 'string';
      if (affectsCached || isThreadMessage) backfillInFlight.current?.abort();
      if (!saved || typeof id !== 'string') return;
      if (change.type === 'message.deleted') saved.pendingEdits.delete(id);
      else if (retained >= 0 || saved.roots[id]) saved.pendingEdits.add(id);
      if (retained >= 0) saved.messages.splice(retained, 1);
      delete saved.roots[id];
      if (affectsCached && index.current) {
        cacheChatThreadIndex(groupId, {
          version: 1,
          roomId: groupId,
          cursor: index.current.cursor,
          revision: index.current.revision,
          mentionVersion: index.current.mentionVersion,
          result: saved,
        });
      }
    };
    const start = (opened = false) => {
      stop?.(); socketState = 'endpoint'; clearInterval(recovery); control.reset();
      if (getEffectiveAppState() !== 'active') return;
      if (opened) void request({ reason: 'changed' }); else reload();
      recovery = setInterval(() => {
        if (api.optimisticReads.hasPending(groupId)) void api.flushOptimisticReads(groupId);
        if (api.rateLimitRemainingMs() > 0) return;
        if (socketState === 'endpoint' || socketState === 'terminal'
          || socketState === 'connecting' && Date.now() - connectingSince >= 30_000) start();
        else if (!backoffTimer && (socketState === 'connecting' || socketState === 'retrying'
          || socketState === 'subscribed' && !freshRead.current)) reload();
      }, 30000);
      let cancelled = false;
      let disposeSocket: (() => void) | undefined;
      stop = () => { cancelled = true; stop = undefined; disposeSocket?.(); };
      const current = () => !cancelled && valid() && getEffectiveAppState() === 'active';
      void api.endpoint().then(baseUrl => {
        if (!current()) return;
        disposeSocket = subscribeChatServer({ baseUrl, token: api.token, current,
        socket: url => new WebSocket(url), readyTimeoutMs: GROUP_CONNECTION_INIT_TIMEOUT_MS,
        connecting: () => { socketState = 'connecting'; connectingSince = Date.now(); },
        ready: async (actorId, isCurrent) => {
          if (!isCurrent()) throw new Error('CHAT_READ_FAILED');
          socketState = 'syncing';
          const head = api.client.lifecycleCapabilities().supportsListRemoval ? await api.request<{ head: string }>(`/changes?scope=actor:${actorId}&after=0&limit=1`).then(value => chatCursor(value.head)).catch(error => {
            if ((error as { code?: string }).code !== 'RESET_REQUIRED') throw error;
            return '0';
          }) : null;
          if (!isCurrent()) throw new Error('CHAT_READ_FAILED');
          if (api.optimisticReads.hasPending(groupId)) await api.flushOptimisticReads(groupId);
          if (!isCurrent()) throw new Error('CHAT_READ_FAILED');
          api.client.invalidateHistory(groupId, true);
          const previous = connectionRead.current;
          const replacesAbandonedRead = previous?.identity === identity && previous.pending && !previous.current();
          const connected = { identity, current: isCurrent, pending: true };
          connectionRead.current = connected;
          try {
            await request({ reason: 'connected', ...(replacesAbandonedRead ? { replaceMessages: true } : {}) });
          } finally {
            connected.pending = false;
            if (connectionRead.current === connected) connectionRead.current = null;
          }
          if (!isCurrent()) throw new Error('CHAT_READ_FAILED');
          const latest = page.current;
          if ((!freshRead.current && !latest?.page.metadataIncomplete) || !latest || latest.identity !== identity) throw new Error('CHAT_READ_FAILED');
          return head === null ? { scope: `conversation:${groupId}`, cursor: latest.page.snapshot.cursor }
            : [{ scope: `conversation:${groupId}`, cursor: latest.page.snapshot.cursor }, { scope: `actor:${actorId}`, cursor: head }];
        }, reset: async () => { await api.client.resyncListState(); if (api.optimisticReads.hasPending(groupId)) await api.flushOptimisticReads(groupId); await api.client.refreshHistory(groupId, true); await request({ reason: 'connected' }); },
        changed: async changes => {
          let personalOnly = !!changes?.length, reads = true, membershipChanged = false;
          for (const change of changes ?? []) {
            invalidateThreadIndex(change);
            if (change.type === 'conversation.list.changed') api.client.personalList.merge(change.data);
            else if (change.type === 'read.changed' && typeof change.entityId === 'string') {
              const applied = await api.client.acceptRead(change.entityId, change.data).catch(() => false);
              if (change.entityId === groupId && !applied) reads = false;
            } else {
              personalOnly = false;
              if (change.type === 'membership.changed' && change.entityId === groupId) membershipChanged = true;
            }
          }
          if (personalOnly && reads) {
            if (!api.client.personalList.hidden(groupId)) void request({ reason: 'reads' });
            return;
          }
          try {
            await api.client.refreshHistory(groupId, membershipChanged || !reads);
          } catch (error) {
            if (valid() && chatAccessLost(error)) loseAccess();
            else if (recoveryControl.current?.identity === identity) recoveryControl.current.schedule(api.noteRateLimit(error));
            throw error;
          }
          void request({ reason: 'changed' });
        },
        receive: async frame => {
          const generation = accessGeneration.current;
          const changes = frame.changes;
          let personalOnly = changes.length > 0, reads = true, membershipChanged = false;
          let needsExecutions = false, needsPlans = false, hasRoomMeta = false, hasPlanCard = false, hasAggregate = false;
          for (const change of changes) {
            invalidateThreadIndex(change);
            if (change.type === 'conversation.list.changed') api.client.personalList.merge(change.data);
            else if (change.type === 'read.changed' && typeof change.entityId === 'string') {
              const applied = await api.client.acceptRead(change.entityId, change.data).catch(() => false);
              if (change.entityId === groupId && !applied) reads = false;
            } else {
              personalOnly = false;
              if (change.type === 'execution.changed') needsExecutions = true;
              else if (change.type === 'plan.changed') needsPlans = true;
              else if (/^(message\.|reaction\.|pin\.)/.test(change.type)) {
                if (changeContainsPlanCard(change)) hasPlanCard = true;
                if (changeAffectsThreadAggregate(change, threadRootId)) hasAggregate = true;
              } else {
                hasRoomMeta = true;
                if (change.type === 'membership.changed' && change.entityId === groupId) membershipChanged = true;
              }
            }
          }
          if (!valid() || generation !== accessGeneration.current) return;
          if (personalOnly && reads) {
            if (!api.client.personalList.hidden(groupId)) void request({ reason: 'reads' });
            return;
          }
          if (frame.scope === `conversation:${groupId}` && changes.length > 0 && !hasRoomMeta) {
            const appliedCursor = await api.client.receiveChanges(groupId, {
              cursor: frame.cursor,
              changes: changes as Parameters<typeof api.client.receiveChanges>[1]['changes'],
            }, frame.subscribedAfter);
            if (!valid() || generation !== accessGeneration.current) return;
            if (appliedCursor !== undefined) {
              const liveSnap = api.client.peekSnapshot(groupId);
              const currentEntry = page.current?.identity === identity ? page.current : null;
              let projectedDirectly = false;
              if (liveSnap && currentEntry) {
                const aggregateIds = new Set(
                  changes
                    .filter(change => change.type === 'reaction.changed')
                    .map(change => (change.data as { message?: ChatMessage } | null | undefined)?.message?.id)
                    .filter((id): id is string => typeof id === 'string'),
                );
                const deltaMessages = changes
                  .map(change => (change.data as { message?: ChatMessage } | null | undefined)?.message)
                  .filter((message): message is ChatMessage => !!message && typeof message.id === 'string');
                recordReadingUpdates(deltaMessages, liveSnap.cacheGeneration, aggregateIds);
                const minFloor = currentEntry.page.before && /^\d+$/.test(currentEntry.page.before)
                  ? BigInt(currentEntry.page.before) : null;
                const readingUpdates = deltaMessages.filter(message => {
                  const matches = threadRootId
                    ? message.threadRootId === threadRootId || message.id === threadRootId
                    : !message.threadRootId;
                  if (!matches) return false;
                  if (aggregateIds.has(message.id) && message.reactions === undefined) return false;
                  return readingIdsRef.current.ids.has(message.id)
                    || (minFloor !== null && BigInt(message.seq) < minFloor);
                });
                const merged = mergeTimelineMessages(
                  currentEntry.page.messages,
                  [...liveSnap.messages, ...deltaMessages],
                  threadRootId,
                  currentEntry.page.before,
                );
                const nextPage: ChatPage = {
                  ...currentEntry.page,
                  snapshot: liveSnap,
                  messages: merged,
                  historyRevision: liveSnap.cacheGeneration,
                  messageUpdates: readingUpdates.length ? readingUpdates : undefined,
                };
                page.current = { ...currentEntry, page: nextPage };
                const confirming = mobileDurableOutbox.getSnapshot().some(row => row.chat?.roomId === groupId && !!row.chat.messageId);
                const cachedPage = nextPage.messageUpdates ? { ...nextPage, messageUpdates: undefined } : nextPage;
                void cacheChatMessages(groupId, { version: 1, page: cachedPage, self: currentEntry.self, actors: currentEntry.actors }, !confirming).then(saved => {
                  if (saved && valid() && generation === accessGeneration.current) return settleChatOutbox(mobileDurableOutbox, groupId, new Set(nextPage.messages.map(message => message.id)),
                    new Set(Object.entries(chatThreadMetadata(nextPage, currentEntry.self).shares).filter(([, share]) => share.bySelf).map(([replyId]) => replyId)));
                }).catch(() => undefined);
                setState(old => ({ identity, value: { kind: 'ready', group: view(nextPage, currentEntry.self, currentEntry.actors) }, online: true, verified: old.identity === identity && old.verified, verifiedNotification: old.identity === identity ? old.verifiedNotification : undefined, loadingOlder: false }));
                projectedDirectly = true;
                if (hasAggregate) void hydrate(page.current).catch(() => undefined);
              }
              const metadataCoolingDown = api.rateLimitRemainingMs() > 0 || (page.current?.page.metadataRetryAt ?? 0) > Date.now();
              const wantsMetadata = needsExecutions || needsPlans || hasPlanCard
                || hasLiveRoomWork(page.current?.page) || !!page.current?.page.metadataIncomplete;
              if (!projectedDirectly) {
                void request({ reason: 'changed' });
              } else if (wantsMetadata) {
                if (metadataCoolingDown) {
                  deferredMetadataVersion.current++;
                  if (page.current?.identity === identity && !page.current.page.metadataIncomplete) {
                    page.current = { ...page.current, page: { ...page.current.page, metadataIncomplete: true } };
                  }
                  freshRead.current = false;
                  if (recoveryControl.current?.identity === identity) {
                    recoveryControl.current.ensureScheduled(page.current?.page.metadataRetryAt);
                  }
                } else {
                  void request({ reason: 'changed' });
                }
              } else if (hasAggregate) {
                void request({ reason: 'push-message' });
              }
              return;
            }
          }
          try {
            await api.client.refreshHistory(groupId, membershipChanged || !reads);
          } catch (error) {
            if (valid() && chatAccessLost(error)) loseAccess();
            else if (recoveryControl.current?.identity === identity) recoveryControl.current.schedule(api.noteRateLimit(error));
            throw error;
          }
          void request({ reason: 'changed' });
        }, available: () => { socketState = 'subscribed'; }, unavailable: reason => { socketState = reason; freshRead.current = false; api.client.invalidateHistory(groupId); } });
      }).catch(() => {});
    };
    start(true);
    const foreground = subscribeAppForegroundState(value => { if (value === 'active') start(); else { stop?.(); clearInterval(recovery); control.clear(); flushChatMessageCache(); } });
    return () => { stop?.(); clearInterval(recovery); control.clear(); if (recoveryControl.current === control) recoveryControl.current = null; foreground.remove(); flushChatMessageCache(); };
  }, [api, enabled, groupId, hydrate, identity, loseAccess, recordReadingUpdates, reload, request, threadRootId, valid, view]));
  useEffect(() => {
    if (!enabled || !api.enabled || !groupId || !focused || !notificationKey) return;
    if (notificationRef.current.triggeredKey === notificationKey || getEffectiveAppState() !== 'active') return;
    notificationRef.current.triggeredKey = notificationKey;
    reload();
  }, [enabled, api.enabled, groupId, focused, notificationKey, reload]);
  useEffect(() => {
    if (!enabled || !api.enabled || !groupId) return;
    return api.subscribePosted((roomId, message) => {
      if (roomId !== groupId || !valid()) return;
      const matches = threadRootId
        ? message.threadRootId === threadRootId || message.id === threadRootId
        : !message.threadRootId;
      if (!matches) return;
      const currentEntry = page.current?.identity === identity ? page.current : null;
      if (!currentEntry) return;
      const merged = mergeTimelineMessages(currentEntry.page.messages, [message], threadRootId, currentEntry.page.before);
      const nextPage: ChatPage = { ...currentEntry.page, messages: merged };
      page.current = { ...currentEntry, page: nextPage };
      setState(old => ({
        identity,
        value: { kind: 'ready', group: view(nextPage, currentEntry.self, currentEntry.actors) },
        online: true,
        verified: old.identity === identity && old.verified,
        verifiedNotification: old.identity === identity ? old.verifiedNotification : undefined,
        loadingOlder: false,
      }));
    });
  }, [api, enabled, groupId, identity, threadRootId, valid, view]);
  const previousUnresolvedReceipts = useRef('');
  useEffect(() => {
    let cancelled = false;
    const generation = accessGeneration.current;
    const reconcile = () => {
      if (cancelled || !valid() || generation !== accessGeneration.current) return;
      const currentEntry = page.current?.identity === identity ? page.current : null;
      const unresolved = pending.filter(row => {
        const id = row.chat?.messageId;
        if (!id) return false;
        if (!currentEntry || !currentEntry.page.messages.some(message => message.id === id)) return true;
        return row.chat?.shareToMain?.state === 'sent'
          && !chatThreadMetadata(currentEntry.page, currentEntry.self).shares[id]?.bySelf;
      }).map(row => `${row.chat!.messageId}:${row.chat!.shareToMain?.state ?? ''}`).join('|');
      if (unresolved && unresolved !== previousUnresolvedReceipts.current) void request({ reason: 'changed' });
      previousUnresolvedReceipts.current = unresolved;
    };
    const projections: Promise<void>[] = [];
    for (const row of pending) {
      const projection = row.chat?.messageId && pendingChatProjection(row);
      if (projection) projections.push(projection);
    }
    if (projections.length) void Promise.all(projections).then(reconcile);
    else reconcile();
    return () => { cancelled = true; };
  }, [pending, state.value, identity, valid, request]);
  const pendingAction = useCallback(async (clientId: string, action: ChatPendingAction) => {
    const row = pending.find(row => row.item.clientId === clientId);
    if (!row || !valid()) return;
    if (action === 'dismiss-receipt') {
      if (!row.chat?.messageId || row.chat.shareToMain) return;
      await mobileDurableOutbox.remove(row);
      if (row.uploads.length) void removeOutboxFiles(row).catch(() => undefined);
      return;
    }
    if (action === 'dismiss-share' && row.chat?.messageId && row.chat.shareToMain && (row.chat.shareToMain.state === 'unavailable' || row.suspended)) { await mobileDurableOutbox.remove(row); return; }
    if (action === 'retry' && row.chat?.shareToMain?.state === 'failed' && !row.suspended) {
      await mobileDurableOutbox.update(row, { chat: { ...row.chat, shareToMain: { ...row.chat.shareToMain, state: 'pending', error: undefined } } }); return;
    }
    if (action === 'cancel') {
      if (row.chat?.messageId || row.enqueueStarted || row.state === 'sending') throw new Error('MESSAGE_ALREADY_SENDING');
      const owner = getMobileAuthOwner();
      const cancelled = await mobileDurableOutbox.cancelPending(row, current => {
        if (!isMobileAuthOwnerCurrent(owner) || owner.accountKey !== current.accountId) throw new Error('OWNER_CHANGED');
        if (current.enqueueStarted || current.state === 'sending' || current.chat?.messageId) {
          throw new Error('MESSAGE_ALREADY_SENDING');
        }
        return 'remove';
      });
      if (!cancelled) return;
      cancelAdoptedInFlightUploads(cancelled);
      for (const upload of cancelled.uploads) {
        if (upload.pendingTransfer?.transferId) {
          void cancelNativeBackgroundUpload(upload.pendingTransfer.transferId).catch(() => undefined);
        }
      }
      if (cancelled.uploads.length > 0) {
        void removeOutboxFiles(cancelled).catch(() => undefined);
      }
    } else if (row.state === 'failed' && !row.suspended) {
      await mobileDurableOutbox.update(row, { state: 'queued', error: undefined });
    }
  }, [pending, valid]);
  const loadReadingPage = useCallback(async (cursor: string, direction: 'after' | 'before' = 'after') => {
    const entry = page.current;
    const generation = accessGeneration.current;
    if (!entry || entry.identity !== identity || !valid()) throw new Error('CHAT_UNAVAILABLE');
    const readSeq = readingUpdateSeqRef.current;
    try {
      const result = await api.client.readingPage(groupId, entry.page, cursor, direction);
      if (!valid() || accessGeneration.current !== generation || !page.current || page.current.page.historyRevision !== entry.page.historyRevision) throw new Error('STALE_HISTORY');
      const currentRevision = page.current.page.historyRevision;
      let needsAggregateRefresh = false;
      const mergedMessages = result.page.messages.map(message => {
        const buffered = bufferedReadingUpdatesRef.current.entries.get(message.id);
        if (!buffered || buffered.seq <= readSeq) return message;
        if (currentRevision && buffered.historyRevision && buffered.historyRevision !== currentRevision) return message;
        if (buffered.aggregate) needsAggregateRefresh = true;
        if (buffered.message.deleted || (!message.deleted && (buffered.message.revision ?? 0) >= (message.revision ?? 0))) {
          return {
            ...message,
            ...buffered.message,
            ...(buffered.aggregate && buffered.message.reactions === undefined ? { reactions: message.reactions } : {}),
          };
        }
        return message;
      });
      for (const message of mergedMessages) readingIdsRef.current.ids.add(message.id);
      if (needsAggregateRefresh) void request({ reason: 'push-message' });
      const shown = view({ ...result.page, messages: mergedMessages }, entry.self, entry.actors);
      return {
        messages: shown.messages,
        plans: shown.plans,
        ...(shown.executionFailures?.length ? { executionFailures: shown.executionFailures } : {}),
        next: result.next,
      };
    } catch (error) {
      if (valid() && generation === accessGeneration.current && chatAccessLost(error)) loseAccess();
      throw error;
    }
  }, [api, groupId, identity, valid, view, loseAccess, request]);
  const loadOlder = useCallback((options?: { commit?: () => boolean; stale?: () => void }) => {
    const previous = page.current;
    if (!previous || previous.identity !== identity) return Promise.resolve();
    if (olderPending.current) return olderPending.current;
    setState(old => ({ ...old, loadingOlder: true }));
    olderPending.current = (async () => {
      try {
        const next = await api.client.older(groupId, previous.page);
        if (!valid()) return;
        if (page.current !== previous) { options?.stale?.(); return; }
        if (options?.commit?.() === false) return;
        page.current = { ...previous, page: next };
        void cacheChatMessages(groupId, { version: 1, page: next, self: previous.self, actors: previous.actors }, true);
        setState(old => ({ ...old, value: { kind: 'ready', group: view(next, previous.self, previous.actors) }, online: true, loadingOlder: false }));
        void hydrate(page.current).catch(() => undefined);
      } catch (error) {
        if (valid() && page.current === previous && chatAccessLost(error)) loseAccess();
        throw error;
      } finally { olderPending.current = null; if (valid()) setState(old => ({ ...old, loadingOlder: false })); }
    })();
    return olderPending.current;
  }, [identity, api, groupId, valid, view, hydrate, loseAccess]);
  const act = useCallback(async (action: BotGroupRemoteActionId, input?: Record<string, unknown>): Promise<RemoteActionInvokeResponse> => {
    if (['plan-start', 'plan-dismiss', 'plan-continue', 'plan-retry', 'plan-edit'].includes(action)) {
      if (!enabled || !focused || !valid() || threadRootId) throw new Error('OWNER_CHANGED');
      const latest = page.current;
      const plan = latest?.identity === identity ? latest.page.plans?.find(plan => plan.id === input?.planId) : undefined;
      if (!plan || !freshRead.current) throw new Error('CHAT_READ_FAILED');
      if (input?.expectedRevision !== plan.revision) { reload(); throw new Error('REVISION_CONFLICT'); }
      if (planAction.current?.identity === identity && planAction.current.pending) throw new Error('PLAN_OPEN');
      const edit = action === 'plan-edit';
      if (edit && (!['remove','reassign','skip'].includes(String(input?.action)) || !Number.isInteger(input?.position))) throw new Error('INVALID_PARAMS');
      if (edit && input?.action === 'skip' && input.executionId !== undefined && typeof input.executionId !== 'string') throw new Error('INVALID_PARAMS');
      const command: import('./chatServerClient').ChatPlanAction = edit
        ? input!.action === 'skip'
          ? { action: 'skip', position: input!.position as number, ...(typeof input!.executionId === 'string' ? { executionId: input!.executionId } : {}) }
          : { action: input!.action as 'remove' | 'reassign', position: input!.position as number, ...(typeof input!.botId === 'string' ? { botId: input!.botId } : {}) }
        : { action: action.slice(5) as 'start' | 'dismiss' | 'continue' | 'retry' };
      const key = JSON.stringify([plan.id, plan.revision, command]);
      const previous = planAction.current;
      const attempt = { identity, key, pending: true, controller: new AbortController(),
        operationId: previous?.identity === identity && previous.key === key ? previous.operationId : '' };
      planAction.current = attempt;
      const generation = accessGeneration.current;
      const current = () => valid() && accessGeneration.current === generation && planAction.current === attempt;
      try {
        attempt.operationId ||= (await import('expo-crypto')).randomUUID();
        await api.client.actPlan(groupId, plan, command, attempt.operationId, current, attempt.controller.signal);
        if (!current()) throw new Error('OWNER_CHANGED');
        return { effects: [] };
      } finally {
        attempt.pending = false;
        if (current()) reload();
      }
    }
    if (action === 'stop') {
      if (!enabled || !focused || !valid()) throw new Error('OWNER_CHANGED');
      if (input?.scope !== undefined && input.scope !== 'all') throw new Error('INVALID_PARAMS');
      const generation = accessGeneration.current;
      const current = () => valid() && stopOwnerRef.current === stopOwner && accessGeneration.current === generation;
      const operationId = (await import('expo-crypto')).randomUUID();
      try { await api.client.stop(groupId, operationId, input?.scope as 'all' | undefined, current, threadRootId); } finally { if (valid()) reload(); }
      return { effects: [] };
    }
    if (action === 'dissolve' || action === 'leave' || action === 'hide') {
      const operationId = (await import('expo-crypto')).randomUUID();
      if (action === 'hide') {
        await api.client.hide(groupId, operationId);
        api.optimisticReads.forgetRoom(groupId);
        forgetChatServerMediaRoom(groupId);
        if (valid()) { accessGeneration.current++; page.current = null; setState({ identity, value: { kind: 'missing' }, online: true, verified: false, loadingOlder: false });
          await forgetRemoteResource(api.userId, groupId); await forgetChatMessages(groupId); }
      } else if (action === 'leave') {
        const transferToActorId = typeof input?.transferToActorId === 'string' && input.transferToActorId ? input.transferToActorId : undefined;
        try { await api.client.leave(groupId, operationId, transferToActorId); } catch (error) { if (valid()) reload(); throw error; }
        if (valid()) loseAccess();
      } else {
        try {
          await api.client.dissolve(groupId, input?.expectedRevision, operationId);
        } catch (error) {
          if (valid()) reload();
          throw error;
        }
        api.optimisticReads.forgetRoom(groupId);
        forgetChatServerMediaRoom(groupId);
        void hideCachedChatRooms(api.userId, api.realm, [groupId]);
        if (valid()) {
          accessGeneration.current++;
          page.current = null;
          setState({ identity, value: { kind: 'missing' }, online: true, verified: false, loadingOlder: false });
          await forgetRemoteResource(api.userId, groupId);
          await forgetChatMessages(groupId);
        }
      }
      return { effects: [] };
    }
    if (action === 'assistantDevice' || action === 'cancelAssistantDeviceWait') {
      if (!enabled || !focused || !valid()) throw new Error('OWNER_CHANGED');
      const value = action === 'assistantDevice' ? input?.deviceId : input?.executionId;
      if (typeof value !== 'string' || !value) throw new Error('INVALID_PARAMS');
      const operationId = (await import('expo-crypto')).randomUUID();
      try {
        if (action === 'assistantDevice') await api.client.manageGroup(groupId, undefined, { type: 'assistantDevice', deviceId: value }, operationId);
        else await api.client.cancelAssistantDeviceWait(groupId, value, operationId);
      } finally { if (valid()) reload(); }
      return { effects: [] };
    }
    if (action === 'deleteMessage') {
      if (!enabled || !focused || !valid()) throw new Error('OWNER_CHANGED');
      const messageId = typeof input?.messageId === 'string' ? input.messageId : '';
      if (!messageId) throw new Error('INVALID_PARAMS');
      const operationId = (await import('expo-crypto')).randomUUID();
      try {
        await api.client.manageGroup(groupId, undefined, { type: 'deleteMessage', messageId }, operationId);
      } finally { if (valid()) reload(); }
      return { effects: [] };
    }
    if (action === 'lockTopic') {
      if (!enabled || !focused || !valid()) throw new Error('OWNER_CHANGED');
      const messageId = typeof input?.messageId === 'string' ? input.messageId : '';
      const locked = input?.locked;
      if (!messageId || typeof locked !== 'boolean') throw new Error('INVALID_PARAMS');
      const latest = page.current;
      const manager = latest && latest.identity === identity ? chatGroupManager(latest.page.snapshot, latest.self) : undefined;
      const operationId = (await import('expo-crypto')).randomUUID();
      try {
        await api.client.manageGroup(groupId, manager?.id, { type: 'lockTopic', messageId, locked }, operationId);
      } finally { if (valid()) reload(); }
      return { effects: [] };
    }
    if (action === 'renameTopic') {
      if (!enabled || !focused || !valid()) throw new Error('OWNER_CHANGED');
      const messageId = typeof input?.messageId === 'string' ? input.messageId : '';
      const rawTitle = typeof input?.title === 'string' ? input.title : '';
      const title = normalizeBotGroupTopicTitle(rawTitle);
      if (!messageId) throw new Error('INVALID_PARAMS');
      if (!title) throw new Error('TOPIC_TITLE_REQUIRED');
      const latest = page.current;
      const targetMessage = latest && latest.identity === identity
        ? latest.page.messages.find(message => message.id === messageId)
          ?? latest.page.snapshot.messages.find(message => message.id === messageId)
        : undefined;
      const isSelfAuthor = Boolean(targetMessage && latest && targetMessage.authorId === latest.self);
      const manager = !isSelfAuthor && latest && latest.identity === identity
        ? chatGroupManager(latest.page.snapshot, latest.self)
        : undefined;
      const operationId = (await import('expo-crypto')).randomUUID();
      try {
        await api.client.manageGroup(groupId, manager?.id, { type: 'renameTopic', messageId, title }, operationId);
      } finally { if (valid()) reload(); }
      return { effects: [] };
    }
    if (action !== 'send' || !input || input.division) throw new Error('UNSUPPORTED_CHAT_ACTION');
    const latest = page.current;
    if (!latest || latest.identity !== identity) throw new Error('CHAT_READ_FAILED');
    const owner = getMobileAuthOwner();
    if (!valid() || owner.accountId !== api.userId || mobileDurableOutbox.getAccountId() !== owner.accountKey) throw new Error('OWNER_CHANGED');
    const mentions = input.mentions as import('@cindy/maker-shared/botGroupChat').BotGroupMention;
    const topicMode = latest.page.snapshot.room.chat_mode === 'topic';
    const slowmodeScope = resolveBotGroupSlowmodeScope({ chatMode: latest.page.snapshot.room.chat_mode, threadRootId });
    const inferAuthor = !input.quote && input.skipRootAuthorInference !== true && !topicMode && threadRootId && !mentions.all && !mentions.allBots && !mentions.botIds.length;
    const root = inferAuthor ? latest.page.messages.find(message => message.id === threadRootId) : undefined;
    const recipients = [...mentions.botIds];
    if (root && latest.page.snapshot.members.some(member => member.id === root.authorId && member.kind === 'bot' && member.state === 'joined')) recipients.push(root.authorId);
    const title = !threadRootId && typeof input.title === 'string' && input.title.trim() ? input.title : undefined;
    const readyAttachments = (input.attachments as RemoteSerializedAttachment[] | undefined) ?? [];
    const pendingUploads = (input.pendingUploads as PreparedOutboxAttachment[] | undefined) ?? [];
    if (pendingUploads.some(({ source }) => source.size > CHAT_ATTACHMENT_MAX_BYTES)) {
      throw new Error('ATTACHMENT_TOO_LARGE');
    }
    const onUploadsCommitted = input.onUploadsCommitted as ((adopt?: MobileAttachmentHandoffReleaseOptions['adopt']) => void) | undefined;
    if (input.pluginCard !== undefined && (latest.page.snapshot.room.kind === 'direct' || !isBotGroupPluginCard(input.pluginCard))) throw new Error('INVALID_PARAMS');
    const sendInput = {
      ...(isBotGroupPluginCard(input.pluginCard) ? { pluginCard: input.pluginCard } : {}),
      ...(latest.page.snapshot.room.kind === 'direct' ? { conversationKind: 'direct' as const } : {}),
      clientId: String(input.clientId), text: String(input.text), ...(title ? { title } : {}), threadRootId,
      ...(threadRootId && !topicMode && input.alsoSendToMain === true ? { alsoSendToMain: true as const } : {}),
      ...(readyAttachments.length > 0 ? { attachments: readyAttachments } : {}),
      ...(input.quote && typeof input.quote === 'object' && 'messageId' in input.quote
        ? { quote: { messageId: String(input.quote.messageId) } } : {}),
      mentions: { ...mentions, botIds: [...new Set(recipients)] },
    };
    const afterSeq = latest.page.messages.reduce<string | undefined>(
      (seq, message) => !seq || BigInt(message.seq) > BigInt(seq) ? message.seq : seq,
      undefined,
    );
    if (pendingUploads.length > 0) {
      const item = buildOutboxItem({
        clientId: sendInput.clientId,
        sessionId: groupId,
        text: sendInput.text,
        permissionModeAtSend: 'default',
        readyAttachments: [...readyAttachments],
        attachmentOrder: input.attachmentOrder as number[] | undefined,
        claimedUploads: pendingUploads.map(({ localId, source }) => ({
          localId,
          failed: false,
          kind: source.kind,
          previewUri: source.uri,
          name: source.name,
        })),
      });
      const draftRecord = {
        version: 1 as const,
        accountId: owner.accountKey,
        deviceId: '',
        createdAt: Date.now(),
        state: 'queued' as const,
        uploads: [] as DurableUpload[],
        item,
      };
      const uploads: DurableUpload[] = [];
      try {
        for (const { localId, source } of pendingUploads) {
          const slot = item.slotByLocalId[localId];
          if (slot === undefined) continue;
          uploads.push(await retainOutboxFile(draftRecord, slot, source));
        }
        await enqueueChatMessage(
          mobileDurableOutbox,
          owner.accountKey,
          groupId,
          sendInput,
          latest.page.messages.length,
          input.quote as import('@cindy/maker-shared/botGroupChat').BotGroupQuoteView | undefined,
          afterSeq,
          {
            uploads,
            item,
            beforePublish: (saved) => onUploadsCommitted?.((localId) => {
              const slot = item.slotByLocalId[localId];
              if (slot === undefined) return null;
              return {
                key: outboxUploadAdoptionKey(saved, slot),
                prefix: outboxUploadAdoptionPrefix(saved),
              };
            }),
          },
          slowmodeScope,
        );
      } catch (error) {
        if (uploads.length > 0) {
          void removeOutboxFiles({ ...draftRecord, uploads }).catch(() => undefined);
        }
        throw error;
      }
    } else {
      await enqueueChatMessage(
        mobileDurableOutbox,
        owner.accountKey,
        groupId,
        sendInput,
        latest.page.messages.length,
        input.quote as import('@cindy/maker-shared/botGroupChat').BotGroupQuoteView | undefined,
        afterSeq,
        undefined,
        slowmodeScope,
      );
    }
    if (!isMobileAuthOwnerCurrent(owner)) throw new Error('OWNER_CHANGED');
    return { effects: [] };
  }, [enabled, focused, valid, threadRootId, identity, reload, api, groupId, loseAccess]);
  const uploadAttachment = useCallback<MobileLocalAttachmentUploadDeps['upload']>(async (candidate, uri, options) => {
    const generation = accessGeneration.current;
    if (!enabled || !valid() || page.current?.identity !== identity) throw new Error('OWNER_CHANGED');
    try {
      return await api.upload(groupId, candidate, uri, options.signal, {
        onProgress: options.onProgress,
        restartProgress: options.restartProgress,
        isCurrent: () => options.isAdopted?.() === true || (valid() && generation === accessGeneration.current),
      });
    } catch (error) {
      if (valid() && generation === accessGeneration.current && chatAccessLost(error)) loseAccess();
      if (error instanceof Error && error.message === 'ATTACHMENT_TOO_LARGE') {
        throw new Error(t('groupChat.errors.attachmentTooLarge'));
      }
      if (error instanceof Error && error.message === 'ATTACHMENT_UNAVAILABLE') throw new Error(t('composer.upload.noFileRead'));
      if (error instanceof Error && error.message === 'UPLOAD_CANCELLED') throw new Error(t('composer.upload.cancelled'));
      throw error;
    }
  }, [enabled, valid, identity, api, groupId, loseAccess, t]);
  const media = useCallback<ResolveChatServerMedia>(async (mediaId, signal, options) => {
    const generation = accessGeneration.current;
    try {
      const attachment = await api.client.media(groupId, mediaId, signal, options);
      if (!valid() || generation !== accessGeneration.current) throw new Error('OWNER_CHANGED');
      return attachment;
    } catch (error) {
      if (valid() && generation === accessGeneration.current && chatAccessLost(error)
        && (error as { code?: string }).code !== 'MEDIA_NOT_FOUND') loseAccess();
      throw error;
    }
  }, [api, groupId, valid, loseAccess]);
  useEffect(() => api.client.personalList.subscribe(({ conversationId, hidden }) => {
    if (valid() && conversationId === groupId && hidden) {
      loseAccess();
      void forgetRemoteResource(api.userId, groupId);
    }
  }), [api, identity, groupId]);
  useEffect(() => {
    if (!enabled || !api.enabled || !groupId) return;
    return api.optimisticReads.subscribe(() => {
      if (!valid()) return;
      const latest = page.current;
      if (!latest || latest.identity !== identity) return;
      setState(old => old.identity === identity && old.value.kind === 'ready'
        ? { ...old, value: { kind: 'ready', group: view(latest.page, latest.self, latest.actors) } }
        : old);
    });
  }, [api, enabled, groupId, identity, valid, view]);
  const markRead = useCallback(async (messageIds: readonly string[]) => {
    const latest = page.current;
    if (!api.current() || active.current !== identity || !latest || latest.identity !== identity) return;
    const seen = new Set(messageIds);
    const messages = latest.page.messages.filter(message => seen.has(message.id));
    let shouldFlush = false;
    if (latest.page.snapshot.reads) {
      const key = threadRootId ?? 'main';
      const effectiveSnap = api.applyOptimisticReads(groupId, latest.page.snapshot);
      const before = effectiveSnap.reads?.find(read => read.thread_key === key)?.read_seq ?? '0';
      const newest = latest.page.messages.reduce(
        (maxSeq, message) => seen.has(message.id) && (message.threadRootId ?? undefined) === threadRootId
          && BigInt(chatCursor(message.seq)) > BigInt(maxSeq) ? message.seq : maxSeq,
        before,
      );
      if (BigInt(newest) > BigInt(before)) {
        api.optimisticReads.advance(groupId, threadRootId ?? null, newest);
        const cachedPage: ChatPage = { ...latest.page, snapshot: api.applyOptimisticReads(groupId, latest.page.snapshot) };
        void cacheChatMessages(groupId, { version: 1, page: cachedPage.messageUpdates ? { ...cachedPage, messageUpdates: undefined } : cachedPage, self: latest.self, actors: latest.actors }, true);
        shouldFlush = true;
      }
    }
    if (!threadRootId) await markRemoteResourceRead(api.userId, '', groupId, chatLastReplyAt(messages, latest.self), chatLastReplySequence(messages, latest.self));
    if (shouldFlush && api.current()) await api.flushOptimisticReads(groupId);
  }, [api, groupId, identity, threadRootId]);
  const acceptListState = useCallback(async (value: unknown) => {
    if (!api.current()) throw new Error('OWNER_CHANGED');
    if ((value as { conversationId?: unknown } | null)?.conversationId !== groupId) throw new Error('INVALID_CHAT_LIST_STATE');
    api.client.personalList.merge(value);
    if (api.current() && api.client.personalList.hidden(groupId)) {
      forgetChatServerMediaRoom(groupId);
      await forgetRemoteResource(api.userId, groupId);
    }
  }, [api, groupId]);
  const followThread = useCallback(async (following: boolean) => {
    if (!valid() || !enabled || !threadRootId) throw new Error('THREAD_FOLLOW_UNSUPPORTED');
    const operationId = (await import('expo-crypto')).randomUUID();
    const result = await api.client.followThread(groupId, threadRootId, following, operationId);
    while (olderPending.current) await olderPending.current.catch(() => undefined);
    if (valid()) {
      const latest = page.current;
      if (latest?.identity === identity && latest.page.snapshot.reads) {
        const reads = latest.page.snapshot.reads;
        const previous = reads.find(read => read.thread_key === threadRootId);
        const next = { ...latest.page, snapshot: { ...latest.page.snapshot,
          reads: [...reads.filter(read => read.thread_key !== threadRootId), { ...previous, thread_key: threadRootId, read_seq: previous?.read_seq ?? '0', following: result.following }] } };
        page.current = { ...latest, page: next };
        setState(old => ({ ...old, value: { kind: 'ready', group: view(next, latest.self, latest.actors) } }));
      }
      reload();
    }
    return result.following;
  }, [valid, enabled, threadRootId, api, groupId, identity, view, reload]);
  const shareToMain = useCallback(async (messageId: string) => {
    const latest = page.current;
    if (!valid() || !enabled || !latest || latest.identity !== identity) throw new Error('SHARE_UNAVAILABLE');
    const message = view(latest.page, latest.self, latest.actors).messages.find(message => message.id === messageId);
    if (!message || latest.page.snapshot.room.archived || latest.page.snapshot.room.dissolved_at) throw new Error('SHARE_UNAVAILABLE');
    const owner = getMobileAuthOwner();
    await enqueueChatShare(mobileDurableOutbox, owner.accountKey, groupId, message);
  }, [valid, enabled, identity, view, groupId]);
  const react = useCallback(async (messageId: string, emoji: string, present: boolean) => {
    if (!valid() || !enabled) throw new Error('OWNER_CHANGED');
    const operationId = randomUUID();
    await api.client.react(groupId, messageId, emoji, present, operationId);
    if (valid()) reload();
  }, [valid, enabled, api, groupId, reload]);
  const reactors = useCallback(async (messageId: string, emoji: string, signal?: AbortSignal) => {
    if (!valid() || !enabled) throw new Error('OWNER_CHANGED');
    const current = page.current?.identity === identity ? page.current : undefined;
    const recentMembers = current && (
      freshRead.current
      || (fullRead.current.identity === identity && Date.now() - fullRead.current.at < FULL_READ_REUSE_MS)
    ) ? current.page.snapshot.members : undefined;
    const list = await api.client.reactors(groupId, messageId, emoji, signal, {
      members: recentMembers,
      selfId: current?.self,
    });
    return valid() ? list : [];
  }, [valid, enabled, identity, api, groupId]);
  const listThreads = useCallback(async (options: Omit<ChatThreadListOptions, 'members'> = {}, signal?: AbortSignal): Promise<ChatThreadListPage> => {
    if (!valid() || !enabled) throw new Error('OWNER_CHANGED');
    const waitMs = api.rateLimitRemainingMs();
    if (waitMs > 0) {
      throw Object.assign(new Error('RATE_LIMITED'), { status: 429, code: 'RATE_LIMITED', retryAt: Date.now() + waitMs });
    }
    const snapshot = page.current?.identity === identity ? page.current.page.snapshot : undefined;
    return api.client.listThreads(groupId, { ...options, members: snapshot?.members, chatMode: snapshot?.room.chat_mode }, signal);
  }, [valid, enabled, identity, api, groupId]);
  const backfillThreads = useCallback((mentions: readonly ChatMessage[] = []) => {
    const current = page.current;
    if (!valid() || !enabled || threadRootId || !current || current.identity !== identity
      || current.page.snapshot.room.kind === 'direct' || backfillInFlight.current
      || api.client.lifecycleCapabilities().supportsGroupThreadIndex) return;
    const previous = currentIndex(current.page.historyRevision);
    const mentionVersion = mentions.map(m => m.id + ':' + (m.revision ?? 0)).join(',');
    const snapshotMinSeq = current.page.snapshot.messages.length < 100
      ? null
      : current.page.snapshot.messages.reduce<bigint | null>((min, m) => {
        const seq = BigInt(chatCursor(m.seq));
        return min === null || seq < min ? seq : min;
      }, null);
    const hasGap = !!previous && snapshotMinSeq !== null && snapshotMinSeq > 1n && snapshotMinSeq > BigInt(chatCursor(previous.cursor));
    const knownReadIds = previous
      ? new Set([
        ...Object.keys(previous.result.roots),
        ...previous.result.messages.map(m => m.id),
        ...current.page.snapshot.messages.map(m => m.id),
        ...current.page.messages.map(m => m.id),
      ])
      : null;
    const topReads = knownReadIds
      ? (current.page.snapshot.reads ?? [])
        .filter(read => read.thread_key !== 'main')
        .sort((a, b) => {
          const followDiff = Number(b.following === true) - Number(a.following === true);
          if (followDiff !== 0) return followDiff;
          const seqDiff = BigInt(chatCursor(b.read_seq)) - BigInt(chatCursor(a.read_seq));
          return seqDiff > 0n ? 1 : seqDiff < 0n ? -1 : 0;
        })
        .slice(0, 40)
      : [];
    const hasUntrackedRead = !!knownReadIds && topReads.some(read => !knownReadIds.has(read.thread_key));
    if (previous && !hasGap && !hasUntrackedRead && !previous.result.retryRoots.length && !previous.result.pendingEdits.size && previous.mentionVersion === mentionVersion) return;
    if (Date.now() < retryAtRef.current) return;
    const controller = new AbortController();
    const generation = accessGeneration.current;
    backfillInFlight.current = controller;
    setThreadsSyncing(true);
    const scannedCursor = chatCursor(current.page.snapshot.cursor);
    void api.client.backfillThreads(groupId, current.page.snapshot, current.page.messages, controller.signal, mentions, previous?.result, previous?.cursor)
      .then(result => {
        const latest = page.current;
        if (controller.signal.aborted || !valid() || generation !== accessGeneration.current || latest?.identity !== identity
          || current.page.historyRevision !== latest.page.historyRevision) return;
        const coveredCursor = previous && BigInt(chatCursor(previous.cursor)) > BigInt(scannedCursor) ? previous.cursor : scannedCursor;
        index.current = { identity, generation, cursor: coveredCursor, revision: latest.page.historyRevision, result, mentionVersion };
        cacheChatThreadIndex(groupId, {
          version: 1,
          roomId: groupId,
          cursor: coveredCursor,
          revision: latest.page.historyRevision,
          mentionVersion,
          result,
        });
        retryAtRef.current = result.retryRoots.length || result.pendingEdits.size ? Date.now() + 60_000 : 0;
        setState(old => old.identity === identity ? { ...old, value: { kind: 'ready', group: view(latest.page, latest.self, latest.actors) } } : old);
      })
      .catch(() => { if (!controller.signal.aborted) retryAtRef.current = Date.now() + 60_000; })
      .finally(() => {
        if (backfillInFlight.current === controller) {
          backfillInFlight.current = null;
          if (valid()) setThreadsSyncing(false);
        }
      });
  }, [valid, enabled, threadRootId, currentIndex, identity, api, groupId, view]);
  const latest = page.current?.identity === identity ? page.current : null;
  const retryAt = latest?.page.threadRetryAt;
  useEffect(() => {
    if (!enabled || !focused || retryAt === undefined || getEffectiveAppState() !== 'active') return;
    const timer = setTimeout(() => { if (valid() && getEffectiveAppState() === 'active') void request({ reason: 'changed' }); }, Math.max(0, retryAt - Date.now()));
    return () => clearTimeout(timer);
  }, [identity, enabled, focused, retryAt, request]);
  const resolveMessage = useCallback(async (messageId: string): Promise<Pick<ChatMessage, 'id' | 'threadRootId' | 'deleted'> | null> => {
    if (!valid()) throw new Error('CHAT_UNAVAILABLE');
    try {
      const msg = await api.client.message(groupId, messageId);
      return { id: msg.id, threadRootId: msg.threadRootId ?? null, deleted: Boolean(msg.deleted) };
    } catch (error) {
      const status = (error as { status?: number } | null)?.status;
      if (status === 403 || status === 404 || status === 410) return null;
      throw error;
    }
  }, [api, groupId, valid]);
  const threadMeta = useMemo(() => {
    void optimisticReadVersion;
    if (!enabled || !latest) return undefined;
    const effectiveSnapshot = api.applyOptimisticReads(groupId, latest.page.snapshot);
    const shown = effectiveSnapshot === latest.page.snapshot ? latest.page : { ...latest.page, snapshot: effectiveSnapshot };
    return chatThreadMetadata(shown, latest.self);
  }, [api, enabled, groupId, latest, optimisticReadVersion]);
  return { state: state.identity === identity ? state.value : { kind: 'loading' } as BotGroupChatState,
    listHidden: api.current() && api.client.personalList.hidden(groupId),
    online: state.identity === identity && state.online, verified: state.identity === identity && state.verified && (!notificationKey || state.verifiedNotification === notificationKey), reload, act, pending, pendingBlocker, pendingAction, threadMeta, followThread, shareToMain, react, reactors,
    listThreads, backfillThreads, threadsSyncing: state.identity === identity && threadsSyncing,
    canQueue: enabled && api.enabled && state.identity === identity && state.value.kind === 'ready' && !api.client.personalList.hidden(groupId),
    acceptListState, isListHidden: () => api.client.personalList.hidden(groupId), loadReadingPage, loadOlder, loadingOlder: state.loadingOlder, media, markRead, uploadAttachment, resolveMessage };
}
