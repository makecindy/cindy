import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import type { RemoteResource } from '@cindy/device-link';
import { getEffectiveAppState, subscribeAppForegroundState } from '@/platform/appForegroundState';
import { useFocusEffect, useIsFocused, useLocalSearchParams, useRouter } from 'expo-router';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { useDeviceLinkPeerConnection } from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { getRemoteResource, invokeRemoteResourceAction } from '@/device-link/remoteResources';
import { readRemoteCollectionCache } from '@/device-link/remoteResourceAvailability';
import { createRemoteReadRecovery } from '@/device-link/remoteReadRecovery';
import { createRemoteSyncCoordinator, retryRemoteSyncRead, type RemoteSyncRun } from '@/device-link/remoteSyncTask';
import { isAutoRecoveringRemoteError, formatRemoteError } from '@/device-link/remoteStatus';
import { forgetRemoteResource, markRemoteResourceRead, remoteResourceStorageKey } from '@/device-link/remoteResourceCache';
import { keepPendingCompanionRead, readPendingCompanionRead, settlePendingCompanionRead } from '@/device-link/pendingCompanionReads';
import { getSelfHostedRelayRouteGeneration, subscribeSelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';
import { startFocusedTopicSubscription } from '@/device-link/focusedTopicSubscription';
import { rememberResolvedCompanionSession } from './companionHomeResolution';
import { remoteSessionStore } from './remoteSessionStore';
import { inheritSessionEntry } from './taskListNavigationPolicy';
import type { RemoteSession } from './types';
import { useCachedCompanionSession } from './useCachedCompanionSession';

export function useRemoteResourceSession(
  deviceId: string, deviceName: string, sessionId: string, canMarkRead: boolean, metadataVerified = false,
  onCanonicalRedirect?: (resource: RemoteResource['ref']) => void,
) {
  const { sessionEntry, taskListEntry, ...params } = useLocalSearchParams<{
    resourceCollectionId?: string; resourceId?: string; resourceKind?: string; openSearch?: string;
    resourceHistorySessionId?: string; resourceThreadRootSessionId?: string; resourceThreadRootClientId?: string;
    notificationResponse?: string; sessionEntry?: string; taskListEntry?: string;
  }>();
  const savedCompanion = useCachedCompanionSession(deviceId, sessionId);
  const collectionId = typeof params.resourceCollectionId === 'string' ? params.resourceCollectionId : savedCompanion ? 'teammates' : '';
  const resourceId = typeof params.resourceId === 'string' ? params.resourceId : savedCompanion?.ref.id ?? '';
  const resourceKind = typeof params.resourceKind === 'string' ? params.resourceKind : savedCompanion?.ref.kind ?? '';
  const historyEntry = params.openSearch === '1';
  const threadRootSessionId = typeof params.resourceThreadRootSessionId === 'string' ? params.resourceThreadRootSessionId : '';
  const threadRootClientId = typeof params.resourceThreadRootClientId === 'string' ? params.resourceThreadRootClientId : '';
  const notified = !!params.notificationResponse;
  const threadEntry = !!(threadRootSessionId || threadRootClientId);
  const transcriptEntry = params.resourceHistorySessionId === sessionId;
  const { invoke, openLink, onRemoteResourceChanged, subscribe, unsubscribe } = useDeviceLinkActions();
  const { connectionEpoch, online } = useDeviceLinkPeerConnection(deviceId);
  const { user, accountGeneration } = useAuth();
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const focused = useIsFocused();
  const identity = JSON.stringify([accountGeneration, deviceId, sessionId, collectionId, resourceKind, resourceId, historyEntry, transcriptEntry, threadRootSessionId, threadRootClientId]);
  const [display, setDisplay] = useState<{ identity: string; resource: RemoteResource } | null>(null);
  const binding = JSON.stringify([identity, connectionEpoch, online, i18n.language]);
  const current = useRef(binding); current.current = binding;
  const required = !!(collectionId && resourceId && resourceKind && deviceId);
  const [verified, setVerified] = useState<string | null>(null);
  const [pendingActivity, setPendingActivity] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ binding: string; message: string; waitForDeleteReceipt: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt(value => value + 1), []);
  const deletion = useRef<{ identity: string; resourceGone: boolean } | null>(null);
  const beginDeletion = useCallback(() => {
    const operation = { identity, resourceGone: false };
    deletion.current = operation;
    return () => {
      if (deletion.current !== operation) return;
      deletion.current = null;
      if (operation.resourceGone) retry();
    };
  }, [identity, retry]);
  const cached = readRemoteCollectionCache(`${user?.id ?? ''}:${accountGeneration}`, collectionId)
    .find(row => row.host.deviceId === deviceId && row.item.ref.id === resourceId && row.item.ref.kind === resourceKind)?.item;
  const savedMatches = savedCompanion?.ref.id === resourceId && savedCompanion.ref.kind === resourceKind && collectionId === 'teammates';
  const resource = display?.identity === identity ? display.resource : cached ?? (savedMatches ? savedCompanion : null);
  const stage = (display?.identity === identity
    ? display.resource.blocks?.find(block => block.id === 'invitation' && block.primitive === 'status')?.data as { stage?: string } | undefined
    : undefined)?.stage;
  const cachedTarget = resource?.links.find(link => link.rel === 'conversation')?.target;
  const canCompose = !transcriptEntry && (!threadEntry || verified === binding) && (!required || (!!resource && cachedTarget?.kind === 'session' && (threadEntry || cachedTarget.sessionId === sessionId)
    && (!stage || stage === 'ready') && (!failure || failure.binding !== binding || isAutoRecoveringRemoteError(failure.message))));
  const stopReady = !transcriptEntry && (!threadEntry || (required && verified === binding)) && (!required || (focused && getEffectiveAppState() === 'active' && online && verified === binding && metadataVerified));
  const ready = stopReady && pendingActivity !== binding;
  const readable = useMemo(() => ({ binding, resource, allowed: ready && canMarkRead }), [binding, resource, ready, canMarkRead]);
  const currentReadable = useRef(readable);
  currentReadable.current = readable;
  const userId = user?.id ?? '';
  const relayGeneration = useSyncExternalStore(subscribeSelfHostedRelayRoute, getSelfHostedRelayRouteGeneration);
  const readTarget = useMemo(() => {
    const owner = getMobileAuthOwner();
    return {
      storageKey: `${remoteResourceStorageKey(userId)}.pendingReads`,
      deviceId, botId: resourceId, ...(threadEntry ? { threadSessionId: sessionId } : {}),
      current: () => !!userId && current.current === binding && isMobileAuthOwnerCurrent(owner)
        && getSelfHostedRelayRouteGeneration() === relayGeneration,
    };
  }, [binding, relayGeneration, userId, deviceId, resourceId, threadEntry, sessionId]);
  const reportedRead = useRef<{ target: object; at: number } | null>(null);
  const reportRead = useCallback((at: number, hostRead: number | undefined) => {
    if (typeof hostRead !== 'number' || !readTarget.current()) return;
    if (reportedRead.current?.target === readTarget && at <= reportedRead.current.at) return;
    const report = { target: readTarget, at };
    reportedRead.current = report;
    if (!threadEntry && at <= hostRead) {
      void settlePendingCompanionRead(readTarget, hostRead).catch(() => undefined);
      return;
    }
    void keepPendingCompanionRead(readTarget, at).catch(() => undefined);
    void invokeRemoteResourceAction(invoke, { deviceId, deviceName }, {
      collectionId, actionId: 'read', resourceRef: { collectionId, kind: resourceKind, id: resourceId },
      input: { at: Math.floor(at), ...(threadEntry ? { threadSessionId: sessionId } : {}) },
    }, i18n.language).then((response) => {
      const accepted = (response as { lastReadAt?: unknown } | null | undefined)?.lastReadAt;
      if (typeof accepted === 'number' && accepted < Math.floor(at)) report.at = accepted;
      void settlePendingCompanionRead(readTarget, at).catch(() => undefined);
    }, () => {
      if (reportedRead.current === report) reportedRead.current = null;
    });
  }, [collectionId, deviceId, deviceName, i18n.language, invoke, readTarget, resourceId, resourceKind, sessionId, threadEntry]);
  const hostReadAt = resource?.display.lastReadAt;
  const resendsPendingRead = ready && resourceKind === 'bot';
  useEffect(() => {
    if (!resendsPendingRead) return;
    let disposed = false;
    void readPendingCompanionRead(readTarget).then((at) => {
      if (!disposed && at > 0 && getEffectiveAppState() === 'active') reportRead(at, hostReadAt);
    }).catch(() => undefined);
    return () => { disposed = true; };
  }, [resendsPendingRead, readTarget, reportRead, hostReadAt]);
  const markReadThrough = useCallback((at: number) => {
    if (transcriptEntry || currentReadable.current !== readable || !readable.allowed || getEffectiveAppState() !== 'active'
      || resourceKind !== 'bot' || !resource || !Number.isFinite(at) || at <= 0) return;
    if (!threadEntry) void markRemoteResourceRead(userId, deviceId, resourceId, at);
    reportRead(at, resource.display.lastReadAt);
  }, [deviceId, readable, reportRead, resource, resourceId, resourceKind, transcriptEntry, threadEntry, userId]);
  const verifiedTopic = useRef('');
  useFocusEffect(useCallback(() => {
    if (!collectionId || !resourceId || !resourceKind || !deviceId || !online) return;
    setVerified(null);
    let disposed = false;
    let generation = 0;
    let activityVersion = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const recovery = createRemoteReadRecovery(() => { void coordinator.request({ reason: 'retry' }); },
      () => !disposed && current.current === binding && getEffectiveAppState() === 'active');
    const openResourceResolver = () => router.replace(inheritSessionEntry({
      pathname: '/resources/[collectionId]/[resourceId]',
      params: { collectionId, resourceId, resourceKind, deviceId, deviceName },
    }, { sessionEntry: threadEntry ? 'drillDown' : sessionEntry, taskListEntry }));
    const opensAsTask = () => threadEntry && notified && verifiedTopic.current !== identity;
    const openAsTask = () => router.setParams({ resourceCollectionId: undefined, resourceKind: undefined, resourceId: undefined,
      resourceThreadRootSessionId: undefined, resourceThreadRootClientId: undefined, sessionEntry: 'drillDown' });
    const load = async (run: RemoteSyncRun) => {
      if (getEffectiveAppState() !== 'active') return;
      const expected = ++generation;
      const expectedActivity = activityVersion;
      const valid = () => !run.isStale() && !disposed && current.current === binding && generation === expected && getEffectiveAppState() === 'active';
      try {
        const resource = await retryRemoteSyncRead(run, async () => {
          await openLink(deviceId);
          return getRemoteResource(invoke, { deviceId, deviceName }, { collectionId, id: resourceId, kind: resourceKind }, i18n.language);
        });
        if (!valid()) return;
        if (threadEntry) {
          const profile = await retryRemoteSyncRead(run, () => invoke<{
            dmThreadsSupported?: boolean;
            sessions?: Array<{ id: string; role: string; status: string; threadRoot?: { rootSessionId: string; rootClientId: string } }>;
          }>(deviceId, 'local-db:bots:get', [resourceId]));
          if (!valid()) return;
          if (resourceKind !== 'bot' || !profile?.dmThreadsSupported || !profile.sessions?.some(row =>
            row.id === sessionId && row.role === 'thread' && row.status === 'active'
            && row.threadRoot?.rootSessionId === threadRootSessionId && row.threadRoot.rootClientId === threadRootClientId)) {
            if (opensAsTask() && Array.isArray(profile?.sessions)) { openAsTask(); return; }
            throw new Error(t('devices.resources.noConversation'));
          }
          verifiedTopic.current = identity;
          if (activityVersion === expectedActivity) setPendingActivity(null);
          setDisplay({ identity, resource });
          setFailure(null);
          setVerified(binding);
          recovery.succeeded();
          return;
        }
        if (transcriptEntry) {
          const profile = await retryRemoteSyncRead(run, () => invoke<{
            sessions?: Array<{ id: string; role: string; status: string }>;
          }>(deviceId, 'local-db:bots:get', [resourceId]));
          if (!valid()) return;
          if (!profile?.sessions?.some(row => row.id === sessionId && row.status !== 'deleted'
            && (row.role === 'canonical' || row.role === 'history'))) {
            throw new Error(t('devices.resources.noConversation'));
          }
          setDisplay({ identity, resource });
          setFailure(null);
          setVerified(binding);
          recovery.succeeded();
          return;
        }
        setDisplay({ identity, resource });
        setFailure(null);
        const stage = (resource.blocks?.find(block => block.id === 'invitation' && block.primitive === 'status')?.data as { stage?: string } | undefined)?.stage;
        const invitationPending = !!stage && stage !== 'ready';
        if (invitationPending && !historyEntry) {
          setVerified(null);
          openResourceResolver();
          return;
        }
        const target = resource.links.find((link) => link.rel === 'conversation')?.target;
        if (target?.kind !== 'session') throw new Error(t('devices.resources.noConversation'));
        if (target.sessionId !== sessionId) {
          setVerified(null);
          const session = await retryRemoteSyncRead(run, () => invoke<RemoteSession>(deviceId, 'local-db:sessions:get', [target.sessionId]));
          if (!valid()) return;
          if (!session || session.id !== target.sessionId || (resourceKind === 'bot' && session.source !== 'bot')) throw new Error(t('devices.resources.noConversation'));
          const prior = remoteSessionStore.getSessionDeviceId(session.id);
          if (prior && prior !== deviceId) {
            const rebound = resourceKind === 'bot' && session.source === 'bot'
              && remoteSessionStore.rebindCompanionSessionDevice?.(deviceId, deviceName, session) === true;
            if (!rebound) throw new Error(t('devices.resources.noConversation'));
          } else {
            remoteSessionStore.upsertDeviceSession(deviceId, deviceName, session);
          }
          if (resourceKind === 'bot') {
            rememberResolvedCompanionSession(session.id, { deviceId, deviceName, botId: resourceId });
          }
          onCanonicalRedirect?.({ collectionId, kind: resourceKind, id: resourceId });
          router.setParams({ sessionId: session.id });
          return;
        }
        if (activityVersion === expectedActivity) setPendingActivity(null);
        setVerified(invitationPending ? null : binding);
        recovery.succeeded();
      } catch (error) {
        if (!valid()) return;
        setVerified(null);
        const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
        const message = error instanceof Error ? error.message : String(error);
        const operation = deletion.current;
        const notFound = code === 'NOT_FOUND' ||
          ((code == null || code === 'IPC_ERROR') && /^\[NOT_FOUND\](?:\s|$)/.test(message));
        const waitForDeleteReceipt = operation?.identity === identity && notFound;
        setFailure({ binding, message: formatRemoteError(error), waitForDeleteReceipt });
        if (waitForDeleteReceipt) {
          operation.resourceGone = true;
          return;
        }
        recovery.failed(error);
        const denied = ['NOT_FOUND', 'FORBIDDEN', 'PERMISSION_DENIED', 'ACCESS_REVOKED', 'DEVICE_REVOKED'];
        if (denied.includes(String(code)) || denied.some(value => message.includes(`[${value}]`))) {
          setDisplay(null);
          if (user?.id) void forgetRemoteResource(user.id, resourceId, deviceId);
          if (notFound && opensAsTask()) openAsTask(); else openResourceResolver();
        }
      }
    };
    const coordinator = createRemoteSyncCoordinator(load);
    coordinator.setContext(binding);
    const refresh = () => { void coordinator.request({ reason: 'changed' }); };
    const offPush = onRemoteResourceChanged((source, payload) => {
      if (source !== deviceId || payload.collectionId !== collectionId) return;
      if (payload.resourceRefs?.length && !payload.resourceRefs.some((ref) => ref.id === resourceId && ref.kind === resourceKind)) return;
      const activity = payload.activity;
      const activityOnly = collectionId === 'teammates' && resourceKind === 'bot' && !transcriptEntry
        && payload.resourceRefs?.length === 1 && (activity?.kind === 'read-position' || activity?.kind === 'topic-message'
          || (activity?.kind === 'message' && (activity.sessionId === sessionId
            || (threadEntry && Boolean(threadRootSessionId) && activity.sessionId === threadRootSessionId))));
      if (activityOnly) {
        activityVersion += 1;
        setPendingActivity(binding);
      } else {
        generation += 1;
        setVerified(null);
      }
      if (timer) return;
      timer = setTimeout(() => { timer = undefined; refresh(); }, 300);
    });
    const offTopic = startFocusedTopicSubscription({ deviceId, owner: `resource-session:${sessionId}`, topic: 'sessions', subscribe, unsubscribe });
    const appState = subscribeAppForegroundState((state) => { generation += 1; setVerified(null); if (state === 'active') { coordinator.setContext(binding); refresh(); } else coordinator.setContext('background'); });
    refresh();
    return () => { disposed = true; recovery.dispose(); coordinator.setContext('disposed'); setVerified(null); offPush(); offTopic(); appState.remove(); if (timer) clearTimeout(timer); };
  }, [attempt, binding, historyEntry, transcriptEntry, threadEntry, notified, threadRootSessionId, threadRootClientId, collectionId, deviceId, deviceName, identity, invoke, openLink, i18n.language, onCanonicalRedirect, onRemoteResourceChanged, resourceId, resourceKind, router, sessionEntry, sessionId, online, subscribe, t, taskListEntry, unsubscribe, user?.id]));
  const error = failure?.binding === binding && !failure.waitForDeleteReceipt ? failure.message : null;
  return { resource, ready, stopReady, canCompose, threadRootSessionId, threadRootClientId, readOnly: transcriptEntry, markReadThrough, beginDeletion, error, retry };
}
