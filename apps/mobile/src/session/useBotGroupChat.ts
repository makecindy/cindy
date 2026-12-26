import { useChatServerGroup } from '@/chat/useChatServer';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { botGroupViewTopic, type RemoteActionInvokeResponse, type RemoteResource } from '@cindy/device-link';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { useRevokedDevices } from '@/device-link/revokedDevicesStore';
import { clearHistoryDisk, historyDiskAuthority, readConversationDisk, writeConversationDisk } from './remoteHistoryDiskCache';
import { BOT_GROUP_PERSONAL_REPLIES_ENABLED, BOT_GROUP_REMOTE_COLLECTION_ID, type BotGroupRemoteActionId, type BotGroupRemoteChatData } from '@cindy/maker-shared/botGroupChat';
import { latestBotGroupMainReadMessage } from '@cindy/maker-shared/botGroupPresentation';
import { useAuth } from '@/auth/AuthContext';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { useLocalNetworkStatus } from '@/device-link/localNetworkStatus';
import { startFocusedTopicSubscription } from '@/device-link/focusedTopicSubscription';
import { getRemoteResource, invokeRemoteResourceAction, type RemoteResourceHostTarget } from '@/device-link/remoteResources';
import { formatRemoteError } from '@/device-link/remoteStatus';
import { useRemoteSyncCoordinator } from '@/device-link/remoteSyncTask';
import { isTransientRemoteError } from '@/device-link/remoteRetry';
import { BOT_GROUP_CLIENT_PRIMITIVES, botGroupChatDataFromResource, botGroupErrorCode, botGroupResourceRef } from './botGroupRemote';
import type { DurableOutboxRecord } from './durableOutbox';
import { reuseJsonSnapshot } from '@/utils/reuseJsonSnapshot';
import { captureHostGroupReadScope, isHostGroupReadScopeCurrent, clearPendingHostGroupRead, queuePendingHostGroupRead, isRetryableHostGroupReadError, type PendingHostGroupRead } from './pendingHostGroupReads';
export { resetPendingHostGroupReadsForTests } from './pendingHostGroupReads';

export type BotGroupChatState =
  | { kind: 'loading' }
  | { kind: 'ready'; group: BotGroupRemoteChatData }
  | { kind: 'missing' }
  | { kind: 'error'; message: string };

const PUSH_COALESCE_MS = 150;
const READ_RECOVERY_MS = 30_000;
const NO_PENDING: readonly DurableOutboxRecord[] = [];
const MAX_CACHED_GROUPS = 32;
let cacheOwner = getMobileAuthOwner();
const cachedGroups = new Map<string, BotGroupRemoteChatData>();
function rememberCachedGroup(key: string, group: BotGroupRemoteChatData): void {
  cachedGroups.delete(key);
  cachedGroups.set(key, group);
  while (cachedGroups.size > MAX_CACHED_GROUPS) {
    const oldest = cachedGroups.keys().next().value;
    if (oldest === undefined) break;
    cachedGroups.delete(oldest);
  }
}
export function useBotGroupChat(host: RemoteResourceHostTarget, groupId: string, threadRootId?: string, notificationResponse?: string) {
  const server = useChatServerGroup(groupId, !host.deviceId, threadRootId, notificationResponse);
  const { invoke, openLink, status, connectionEpoch, presenceVersion, getPresenceAvailability, onRemoteResourceChanged, subscribe, unsubscribe } = useDeviceLink();
  const network = useLocalNetworkStatus();
  const { accountGeneration } = useAuth();
  const revoked = useRevokedDevices().has(host.deviceId);
  if (!isMobileAuthOwnerCurrent(cacheOwner)) { cacheOwner = getMobileAuthOwner(); cachedGroups.clear(); }
  const namespace = `remote-group:${host.deviceId}`;
  const cacheKey = JSON.stringify([host.deviceId, groupId]);
  const { i18n } = useTranslation();
  const identity = JSON.stringify([accountGeneration, host.deviceId, groupId]);
  const identityRef = useRef(identity); identityRef.current = identity;
  const notificationKey = notificationResponse || '';
  const notificationRef = useRef({ identity, key: notificationKey, triggeredKey: '' });
  if (notificationRef.current.identity !== identity) notificationRef.current = { identity, key: notificationKey, triggeredKey: '' };
  else notificationRef.current.key = notificationKey;
  const [state, setState] = useState<{ identity: string; value: BotGroupChatState; verified?: boolean; verifiedNotification?: string }>(() => ({ identity,
    value: !revoked && cachedGroups.has(cacheKey) ? { kind: 'ready', group: cachedGroups.get(cacheKey)! } : { kind: 'loading' } }));
  const recovery = useRef({ identity, hasGroup: false });
  if (recovery.current.identity !== identity) recovery.current = { identity, hasGroup: false };
  const recoveryControl = useRef<{ identity: string; awaitingCache: boolean; clear: () => void; schedule: (current: () => boolean) => void } | null>(null);
  const fresh = useRef(0);
  useEffect(() => {
    if (!host.deviceId || !groupId) return;
    if (revoked) {
      fresh.current++; cachedGroups.delete(cacheKey); clearPendingHostGroupRead(host.deviceId, groupId); void clearHistoryDisk(namespace, groupId);
      setState({ identity, value: { kind: 'missing' } }); return;
    }
    const known = cachedGroups.get(cacheKey);
    if (known) {
      recovery.current.hasGroup = true;
      setState(previous => previous.identity === identity && previous.value.kind === 'ready' && previous.value.group === known
        ? previous : { identity, value: { kind: 'ready', group: known } });
      return;
    }
    let cancelled = false;
    const revision = fresh.current;
    const authority = historyDiskAuthority(namespace, groupId);
    void readConversationDisk(authority, (value): value is RemoteResource => {
      if (!value || typeof value !== 'object' || !('blocks' in value)) return false;
      return botGroupChatDataFromResource(value as RemoteResource)?.id === groupId;
    }).then(resource => {
      if (!resource || cancelled || !authority.current() || revision !== fresh.current || identityRef.current !== identity) return;
      const group = botGroupChatDataFromResource(resource)!;
      rememberCachedGroup(cacheKey, group); recovery.current.hasGroup = true;
      const control = recoveryControl.current;
      if (control?.identity === identity && control.awaitingCache) control.schedule(authority.current);
      setState({ identity, value: { kind: 'ready', group } });
    });
    return () => { cancelled = true; };
  }, [cacheKey, namespace, groupId, host.deviceId, identity, revoked]);

  const read = useCallback(async (isStale: () => boolean) => {
    const owner = identity;
    const requestNotification = notificationRef.current.key;
    if (requestNotification) notificationRef.current.triggeredKey = requestNotification;
    const authority = historyDiskAuthority(namespace, groupId);
    const valid = () => !isStale() && identityRef.current === owner && authority.current();
    if (recoveryControl.current?.identity === owner) recoveryControl.current.clear();
    if (!host.deviceId || !groupId) {
      setState({ identity: owner, value: { kind: 'missing' } });
      return;
    }
    try {
      await openLink(host.deviceId);
      const resource = await getRemoteResource(invoke, host, botGroupResourceRef(groupId), i18n.language, BOT_GROUP_CLIENT_PRIMITIVES);
      if (!valid()) return;
      const incoming = botGroupChatDataFromResource(resource);
      if (!incoming || incoming.id !== groupId) throw new Error('INVALID_GROUP_DATA');
      const group = reuseJsonSnapshot(cachedGroups.get(cacheKey), incoming);
      fresh.current++; rememberCachedGroup(cacheKey, group);
      void writeConversationDisk(authority, resource);
      recovery.current.hasGroup = true;
      setState(previous => previous.identity === owner && previous.verified && previous.verifiedNotification === requestNotification && previous.value.kind === 'ready' && previous.value.group === group
        ? previous : { identity: owner, value: { kind: 'ready', group }, verified: true, verifiedNotification: requestNotification });
    } catch (error) {
      if (!valid()) return;
      if (['NOT_FOUND', 'PERMISSION_DENIED'].includes(botGroupErrorCode(error) ?? '')) {
        fresh.current++; cachedGroups.delete(cacheKey); clearPendingHostGroupRead(host.deviceId, groupId); void clearHistoryDisk(namespace, groupId);
        recovery.current.hasGroup = false;
        setState({ identity: owner, value: { kind: 'missing' } });
        return;
      }
      setState((previous) => previous.identity === owner && previous.value.kind === 'ready'
        ? previous
        : { identity: owner, value: { kind: 'error', message: formatRemoteError(error) } });
      const code = botGroupErrorCode(error);
      if ((isTransientRemoteError(error)
        || code === 'SERVICE_ERROR' || code === 'CHAT_UNAVAILABLE' || code === 'HOST_NOT_READY')
        && recoveryControl.current?.identity === owner) recoveryControl.current.schedule(authority.current);
    }
  }, [cacheKey, namespace, groupId, host, i18n.language, identity, invoke, openLink]);

  const request = useRemoteSyncCoordinator((run) => read(run.isStale), identity);
  const reload = useCallback(() => { void request({ reason: 'changed' }); }, [request]);

  useFocusEffect(useCallback(() => {
    if (!host.deviceId || !groupId || status !== 'online') return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const control = {
      identity,
      awaitingCache: false,
      clear: () => { control.awaitingCache = false; clearTimeout(retryTimer); retryTimer = undefined; },
      schedule: (current: () => boolean) => {
        control.clear();
        if (AppState.currentState !== 'active') return;
        if (!recovery.current.hasGroup) {
          control.awaitingCache = true;
          return;
        }
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          if (current() && identityRef.current === identity && AppState.currentState === 'active') reload();
        }, READ_RECOVERY_MS);
      },
    };
    recoveryControl.current = control;
    const schedule = () => {
      if (timer) return;
      timer = setTimeout(() => { timer = undefined; if (AppState.currentState === 'active') reload(); }, PUSH_COALESCE_MS);
    };
    const offPush = onRemoteResourceChanged((source, payload) => {
      if (source !== host.deviceId || payload.collectionId !== BOT_GROUP_REMOTE_COLLECTION_ID) return;
      if (payload.resourceRefs?.length && !payload.resourceRefs.some((ref) => ref.id === groupId)) return;
      schedule();
    });
    const offTopic = startFocusedTopicSubscription({ deviceId: host.deviceId, owner: `bot-group:${groupId}`, topic: 'sessions', subscribe, unsubscribe });
    let offView: (() => void) | undefined;
    const foreground = () => {
      offView ??= startFocusedTopicSubscription({ deviceId: host.deviceId, owner: `bot-group-view:${groupId}`,
        topic: botGroupViewTopic(groupId), subscribe, unsubscribe });
      reload();
    };
    const appState = AppState.addEventListener('change', (value) => {
      control.clear();
      if (value === 'active') foreground();
      else { offView?.(); offView = undefined; }
    });
    if (AppState.currentState === 'active') foreground();
    return () => {
      offPush(); offTopic(); offView?.(); appState.remove(); if (timer) clearTimeout(timer); control.clear();
      if (recoveryControl.current === control) recoveryControl.current = null;
    };
  }, [connectionEpoch, groupId, host.deviceId, identity, onRemoteResourceChanged, reload, status, subscribe, unsubscribe]));

  useFocusEffect(useCallback(() => {
    if (!host.deviceId || !groupId || status !== 'online' || !notificationKey) return;
    if (notificationRef.current.triggeredKey === notificationKey || AppState.currentState !== 'active') return;
    notificationRef.current.triggeredKey = notificationKey;
    reload();
  }, [host.deviceId, groupId, status, notificationKey, reload]));

  const act = useCallback(async (actionId: BotGroupRemoteActionId, input?: Record<string, unknown>): Promise<RemoteActionInvokeResponse> => {
    if (actionId === 'mask' && input?.action && !BOT_GROUP_PERSONAL_REPLIES_ENABLED) throw new Error('UNSUPPORTED_OPERATION');
    const owner = getMobileAuthOwner();
    const readScope = actionId === 'read' ? captureHostGroupReadScope(host.deviceId) : undefined;
    const mentionRead = actionId === 'mask-mentions' && Array.isArray(input?.readIds);
    const current = () => isMobileAuthOwnerCurrent(owner) && (!readScope || isHostGroupReadScopeCurrent(readScope))
      && (mentionRead || identityRef.current === identity);
    try {
      await openLink(host.deviceId);
      if (!current()) throw new Error('OWNER_CHANGED');
      const receipt = await invokeRemoteResourceAction(<T,>(deviceId: string, channel: string, args?: unknown[]) =>
        invoke<T>(deviceId, channel, args, { preSend: () => { if (!current()) throw new Error('OWNER_CHANGED'); } }), host, {
        collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
        actionId,
        resourceRef: botGroupResourceRef(groupId),
        ...(input ? { input } : {}),
      }, i18n.language);
      if (actionId === 'hide' && identityRef.current === identity) {
        await server.acceptListState((receipt.result as { listState?: unknown } | undefined)?.listState);
      }
      if (['hide', 'delete', 'leave'].includes(actionId) && identityRef.current === identity) {
        fresh.current++; cachedGroups.delete(cacheKey); clearPendingHostGroupRead(host.deviceId, groupId); void clearHistoryDisk(namespace, groupId);
        setState({ identity, value: { kind: 'missing' } });
      }
      return receipt;
    } finally {
      if (actionId !== 'delete' && actionId !== 'read' && actionId !== 'mask' && actionId !== 'mask-mentions' && identityRef.current === identity) reload();
    }
  }, [cacheKey, namespace, groupId, host, i18n.language, identity, invoke, openLink, reload, server.acceptListState]);

  const value: BotGroupChatState = !host.deviceId || !groupId || server.isListHidden() || revoked
    ? { kind: 'missing' }
    : state.identity === identity ? state.value : { kind: 'loading' };
  const reportedLocalRead = useRef({ identity, at: 0 });
  const markRead = useCallback(async (messageIds: string[]) => {
    if (state.identity !== identity || state.value.kind !== 'ready') return;
    const scope = captureHostGroupReadScope(host.deviceId);
    if (!isHostGroupReadScopeCurrent(scope)) return;
    if (!state.value.group.supportsReadReceipts) {
      if (!state.value.group.supportsLocalReadSync) return;
      const seenIds = new Set(messageIds);
      const at = state.value.group.messages.reduce((latest, message) =>
        seenIds.has(message.id) && !message.threadRootId ? Math.max(latest, message.createdAt) : latest, 0);
      if (reportedLocalRead.current.identity !== identity) reportedLocalRead.current = { identity, at: 0 };
      if (at <= reportedLocalRead.current.at) return;
      reportedLocalRead.current = { identity, at };
      const pendingEntry: PendingHostGroupRead = { kind: 'local', at };
      try {
        await act('read', { at });
        if (isHostGroupReadScopeCurrent(scope)) clearPendingHostGroupRead(host.deviceId, groupId, pendingEntry);
      } catch (error) {
        if (!isHostGroupReadScopeCurrent(scope)) return;
        if (isRetryableHostGroupReadError(error)) {
          queuePendingHostGroupRead(scope, host, groupId, i18n.language, pendingEntry);
        } else if (reportedLocalRead.current.identity === identity && reportedLocalRead.current.at === at) {
          reportedLocalRead.current = { identity, at: 0 };
        }
      }
      return;
    }
    const seen = new Set(messageIds);
    const message = latestBotGroupMainReadMessage(state.value.group.messages, row => !row.deleted && seen.has(row.id));
    if (!message) return;
    const pendingEntry: PendingHostGroupRead = {
      kind: 'receipt',
      messageId: message.id,
      sequence: message.sequence,
    };
    try {
      await act('read', { messageId: message.id });
      if (isHostGroupReadScopeCurrent(scope)) clearPendingHostGroupRead(host.deviceId, groupId, pendingEntry);
    } catch (error) {
      if (!isHostGroupReadScopeCurrent(scope)) return;
      if (isRetryableHostGroupReadError(error)) {
        queuePendingHostGroupRead(scope, host, groupId, i18n.language, pendingEntry);
      }
    }
  }, [state, identity, act, host, groupId, i18n.language]);
  void presenceVersion;
  const online = status === 'online' && !!host.deviceId && getPresenceAvailability(host.deviceId) !== false;
  const hostOffline = network !== 'unavailable'
    && status === 'online'
    && !!host.deviceId
    && getPresenceAvailability(host.deviceId) === false;
  const serverMedia = online && state.verified && value.kind === 'ready' && value.group.serverBacked
    && typeof value.group.supportsGroupExecution === 'boolean' ? server.media : undefined;
  return !host.deviceId ? { ...server, server: true as const, hostOffline: false } : { state: value, reload, act, online, hostOffline, verified: value.kind === 'ready' && state.verified === true && (!notificationKey || state.verifiedNotification === notificationKey), server: false as const, listHidden: server.listHidden, loadOlder: undefined, loadReadingPage: undefined, loadingOlder: false, media: serverMedia, markRead,
    uploadAttachment: undefined, resolveMessage: undefined, pending: NO_PENDING, pendingAction: undefined, canQueue: false, threadMeta: undefined, followThread: undefined, shareToMain: undefined, react: undefined, reactors: undefined, listThreads: undefined, backfillThreads: undefined, threadsSyncing: false };
}
