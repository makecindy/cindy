import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Redirect, useIsFocused, useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { isSharedTaskPeer } from '@cindy/device-link';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { useCloudCompanionHome } from '@/chat/useCloudCompanion';
import { appNotRunningI18nKey } from '@/device-link/appNotRunningCopy';
import { useDeviceLinkHomeState } from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { getRemoteResource } from '@/device-link/remoteResources';
import { retryRemoteSyncRead } from '@/device-link/remoteSyncTask';
import { useUnresponsiveDevices } from '@/device-link/unresponsiveDevicesStore';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { useMobileMakerTransport } from '@/device-link/useMobileMakerTransport';
import { getEffectiveAppState, subscribeAppForegroundState } from '@/platform/appForegroundState';
import { isSessionDeniedError, resolveColdStartSessionDevice } from './coldStartSessionDeviceResolver';
import { getHomeDeviceDirectoryScopeKey } from './mobileHomeListCache';
import { rememberResolvedCompanionSession } from './companionHomeResolution';
import { remoteSessionStore, useRemoteSessionDetail } from './remoteSessionStore';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { useNewSessionCreationTask, usePendingHostDialogueCreation } from './newSessionCreation';
import { SessionEntryStatus } from './SessionEntryRecovery';
import { inheritSessionEntry } from './taskListNavigationPolicy';
import { useCachedCompanionSession } from './useCachedCompanionSession';
import { forgetCachedSessionHistory, useCachedSessionHistory } from './useCachedSessionHistory';
import type { RemoteSession } from './types';
import { forgetRemoteResource } from '@/device-link/remoteResourceCache';

export const SESSION_ENTRY_LOOKUP_TIMEOUT_MS = 20_000;
type Lookup = { key: string; status: 'loading' | 'failed' | 'missing' | 'timedOut' | 'loaded'; waitingForChange?: string; errorKey?: string | null };

function subscribeForeground(onChange: () => void) {
  const subscription = subscribeAppForegroundState(onChange);
  return () => subscription.remove();
}

export function CindyMakeSessionGate({ sessionId, deviceId: routeDeviceId, children, renderPage, ownsSessionSubscription = false, preserveMountedCompanion = false, onBack }: {
  sessionId: string;
  deviceId?: string;
  children: ReactNode;
  renderPage?(session: RemoteSession, deviceId: string): ReactNode;
  ownsSessionSubscription?: boolean;
  preserveMountedCompanion?: boolean;
  onBack?: () => void;
}) {
  const { t } = useTranslation();
  const { user, accountGeneration } = useAuth();
  const authOwner = getMobileAuthOwner();
  const homeDeviceDirectoryScopeKey = authOwner.accountKey
    ? getHomeDeviceDirectoryScopeKey(authOwner.accountKey)
    : authOwner.accountId;
  const {
    openLink,
    invoke,
    readDeviceList,
    unsubscribe,
    getPresenceAvailability,
  } = useDeviceLinkActions();
  const { connectionEpoch, status: relayStatus, availabilityVersion, rosterVersion } = useDeviceLinkHomeState();
  const focused = useIsFocused();
  const foreground = useSyncExternalStore(subscribeForeground, getEffectiveAppState) === 'active';
  const readStoreDeviceId = useCallback(
    () => routeDeviceId || remoteSessionStore.getSessionDeviceId(sessionId) || '',
    [routeDeviceId, sessionId],
  );
  const deviceId = useSyncExternalStore(remoteSessionStore.subscribe, readStoreDeviceId);
  const cachedCompanion = useCachedCompanionSession(deviceId, sessionId);
  const cachedRef = useRef(cachedCompanion); cachedRef.current = cachedCompanion;
  const maker = useMobileMakerTransport(deviceId);
  const listed = useRemoteSessionDetail(deviceId, sessionId);
  const presence = getPresenceAvailability(deviceId);
  useEffect(() => () => {
    if (!ownsSessionSubscription || !deviceId || !sessionId) return;
    void unsubscribe(`session:${sessionId}`, deviceId, ['sessions', `session:${sessionId}`]).catch(() => undefined);
  }, [deviceId, sessionId, unsubscribe, ownsSessionSubscription]);
  const readSource = useCallback(() => remoteSessionStore.getSessions().find(session => session.id === sessionId
    && (!deviceId
      || session.deviceLinkDeviceId === deviceId
      || (session.source !== 'plugin-page' && session.canonicalDeviceId === deviceId)))?.source, [deviceId, sessionId]);
  const cachedSource = useSyncExternalStore(remoteSessionStore.subscribe, readSource);
  const knownSource = listed?.source === 'plugin-page' ? listed.source : cachedSource;
  const cachedHistory = useCachedSessionHistory(deviceId, sessionId, ownsSessionSubscription && knownSource === undefined);
  const task = useNewSessionCreationTask(sessionId);
  const pendingDialogueCreation = usePendingHostDialogueCreation(sessionId, deviceId);
  const localCreation = (task?.sessionId === sessionId && task.deviceId === deviceId
    && (task.status === 'running' || task.status === 'create-failed')) || pendingDialogueCreation;
  const creationBlocked = localCreation;
  const [attempt, setAttempt] = useState(0);
  const [discoveryRetry, setDiscoveryRetry] = useState(0);
  const unresponsiveDevices = useUnresponsiveDevices();
  const discoverySignal = deviceId ? '' : JSON.stringify([availabilityVersion, rosterVersion, ...unresponsiveDevices]);
  const scope = JSON.stringify([sessionId, deviceId, accountGeneration]);
  const key = JSON.stringify([scope, connectionEpoch, relayStatus, presence, focused, foreground, attempt, discoveryRetry]);
  const budgetKey = deviceId ? key : JSON.stringify([scope, attempt]);
  const budgetDeadlineRef = useRef<{ budgetKey: string; deadlineAt: number } | null>(null);
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const [blockedScope, setBlockedScope] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<{ scope: string; source: string | null; page?: RemoteSession } | null>(null);
  const loadedScopeRef = useRef(loaded?.scope);
  loadedScopeRef.current = loaded?.scope;

  useEffect(() => {
    if (lookup?.key === key && lookup.waitingForChange !== undefined && lookup.waitingForChange !== discoverySignal) {
      setDiscoveryRetry(value => value + 1);
    }
  }, [discoverySignal, key, lookup]);

  useEffect(() => {
    if (CINDY_MAKE_ENABLED && !renderPage) return;
    if (knownSource !== undefined && blockedScope !== scope) {
      setLoaded({ scope, source: knownSource, ...(listed?.source === 'plugin-page' ? { page: listed } : {}) });
      return;
    }
    if (creationBlocked || !focused || !foreground) {
      budgetDeadlineRef.current = null;
      return;
    }
    if (!sessionId) {
      setLookup({ key, status: 'failed' });
      return;
    }
    const now = Date.now();
    const existingBudget = budgetDeadlineRef.current;
    const deadlineAt = existingBudget?.budgetKey === budgetKey
      ? existingBudget.deadlineAt
      : now + SESSION_ENTRY_LOOKUP_TIMEOUT_MS;
    budgetDeadlineRef.current = { budgetKey, deadlineAt };
    const remainingTimeoutMs = Math.max(0, deadlineAt - now);
    if (remainingTimeoutMs === 0) {
      setLookup({ key, status: 'timedOut' });
      return;
    }
    const controller = new AbortController();
    const cancelled = () => controller.signal.aborted || !isMobileAuthOwnerCurrent(authOwner);
    const forgetHistory = (targetDeviceId = deviceId) => {
      if (targetDeviceId && authOwner.accountId === (user?.id ?? '')) {
        forgetCachedSessionHistory(targetDeviceId, sessionId);
      }
    };
    setLookup({ key, status: 'loading' });
    const timeout = setTimeout(() => {
      controller.abort();
      setLookup({ key, status: 'timedOut' });
    }, remainingTimeoutMs);
    const dispose = () => { controller.abort(); clearTimeout(timeout); };
    if (relayStatus !== 'online' || (deviceId && presence === false && !isSharedTaskPeer(deviceId))) {
      return dispose;
    }
    if (!deviceId) {
      void resolveColdStartSessionDevice({
        sessionId,
        userId: user?.id ?? '',
        scopeKey: homeDeviceDirectoryScopeKey,
        signal: controller.signal,
        isStale: cancelled,
        readDeviceList,
        getPresenceAvailability,
        openLink,
        invoke,
      })
        .then((result) => {
          if (cancelled()) return;
          if (result.status === 'waiting') {
            setLookup({ key, status: 'loading', waitingForChange: discoverySignal });
            return;
          }
          clearTimeout(timeout);
          if (result.status !== 'found') {
            setLookup({ key, status: result.status });
            return;
          }
          if (revokedDevicesStore.has(result.deviceId)) {
            setLookup({ key, status: 'failed' });
            return;
          }
          const source = result.session.source ?? null;
          if (!CINDY_MAKE_ENABLED && isCindyMakeSource(source)) {
            forgetHistory(result.deviceId);
            setLoaded({ scope, source });
            return;
          }
          remoteSessionStore.upsertDeviceSession(result.deviceId, result.deviceName, { ...result.session, source });
          if (!remoteSessionStore.getSessionDeviceId(sessionId)) setLookup({ key, status: 'failed' });
        })
        .catch(() => {
          if (cancelled()) return;
          clearTimeout(timeout);
          setLookup({ key, status: 'failed' });
        });
      return dispose;
    }
    void retryRemoteSyncRead({ signal: controller.signal, isStale: cancelled }, async () => {
      await openLink(deviceId);
      if (cancelled()) return null;
      return maker.getSession(sessionId);
    })
      .then(session => {
        if (cancelled()) return;
        if (session?.id === sessionId) {
          if (!CINDY_MAKE_ENABLED && isCindyMakeSource(session.source)) forgetHistory();
          setBlockedScope(null);
          setLoaded({ scope, source: session.source ?? null, ...(session.source === 'plugin-page' ? { page: session } : {}) });
        }
        else if (loadedScopeRef.current !== scope || cachedRef.current) {
          setBlockedScope(scope);
          if (user?.id && cachedRef.current) void forgetRemoteResource(user.id, cachedRef.current.ref.id, deviceId);
          forgetHistory();
        }
        setLookup(session?.id === sessionId
          ? { key, status: 'loaded' }
          : { key, status: 'missing' });
      })
      .catch(error => {
        if (cancelled()) return;
        const denied = isSessionDeniedError(error);
        if (denied) {
          setBlockedScope(scope);
          if (user?.id && cachedRef.current) void forgetRemoteResource(user.id, cachedRef.current.ref.id, deviceId);
          forgetHistory();
        }
        setLookup(denied ? { key, status: 'missing' } : { key, status: 'failed', errorKey: appNotRunningI18nKey(error) });
      })
      .finally(() => clearTimeout(timeout));
    return dispose;
  }, [key, budgetKey, scope, sessionId, deviceId, authOwner, homeDeviceDirectoryScopeKey, user?.id, knownSource, maker, invoke, readDeviceList, openLink, getPresenceAvailability, creationBlocked, focused, foreground, relayStatus, presence, Boolean(renderPage), listed?.source === 'plugin-page' ? listed : undefined]);

  const source = knownSource !== undefined ? knownSource : (
    loaded?.scope === scope ? loaded.source : undefined
  );
  if (!CINDY_MAKE_ENABLED && isCindyMakeSource(source)) return <Redirect href="/" />;
  if (localCreation && ownsSessionSubscription) return children;
  if (ownsSessionSubscription && (cachedCompanion || cachedHistory || preserveMountedCompanion) && source === undefined && blockedScope !== scope
    && !(lookup?.key === key && lookup.status === 'missing')) return children;
  const page = listed?.source === 'plugin-page' ? listed : loaded?.scope === scope ? loaded.page : undefined;
  if (source === 'plugin-page' && renderPage && blockedScope !== scope) return page ? renderPage(page, deviceId) : null;
  if (blockedScope === scope || ((!CINDY_MAKE_ENABLED || renderPage) && source === undefined)) {
    const status = blockedScope === scope ? 'missing' : lookup?.key === key ? lookup.status : 'loading';
    const errorKey = status === 'failed' ? lookup?.errorKey : null;
    return <SessionEntryStatus title={t('session.entry.title')}
      copy={t(errorKey ?? `session.entry.${status}`)} loading={status === 'loading'} resetHeader onBack={onBack}>
      {status !== 'loading' ? <MainWindowActionButton action={{
        label: t('session.entry.retry'), testID: 'session.entryRetry',
        onPress: () => setAttempt(value => value + 1),
      }} numberOfLines={0} /> : null}
    </SessionEntryStatus>;
  }
  return children;
}

export function CompanionHomeEntryResolver({
  deviceId,
  deviceName,
  botId,
  onResolved,
  onBack,
  sessionEntry,
  taskListEntry,
}: {
  deviceId: string;
  deviceName: string;
  botId: string;
  onResolved: (sessionId: string) => void;
  onBack?: () => void;
  sessionEntry?: string;
  taskListEntry?: string;
}) {
  const { t, i18n } = useTranslation();
  const { accountGeneration } = useAuth();
  const authOwner = getMobileAuthOwner();
  const { openLink, invoke, getPresenceAvailability } = useDeviceLinkActions();
  const { connectionEpoch, status: relayStatus } = useDeviceLinkHomeState();
  const focused = useIsFocused();
  const router = useRouter();
  const foreground = useSyncExternalStore(subscribeForeground, getEffectiveAppState) === 'active';
  const cloudHome = useCloudCompanionHome(focused && foreground);
  const onResolvedRef = useRef(onResolved);
  onResolvedRef.current = onResolved;
  const presence = getPresenceAvailability(deviceId);
  const [attempt, setAttempt] = useState(0);
  const language = i18n?.language;
  const key = JSON.stringify([
    deviceId, botId, accountGeneration, connectionEpoch, relayStatus, presence, focused, foreground, attempt, language ?? '',
  ]);
  const [lookup, setLookup] = useState<Lookup>({ key, status: 'loading' });

  useEffect(() => {
    if (!focused || !foreground) return;
    if (!deviceId || !botId) {
      setLookup({ key, status: 'failed' });
      return;
    }
    const controller = new AbortController();
    const cancelled = () => controller.signal.aborted || !isMobileAuthOwnerCurrent(authOwner);
    setLookup({ key, status: 'loading' });
    const timeout = setTimeout(() => {
      controller.abort();
      setLookup({ key, status: 'timedOut' });
    }, SESSION_ENTRY_LOOKUP_TIMEOUT_MS);
    if (relayStatus !== 'online' || (presence === false && !isSharedTaskPeer(deviceId))) {
      return () => {
        controller.abort();
        clearTimeout(timeout);
      };
    }
    void retryRemoteSyncRead({ signal: controller.signal, isStale: cancelled }, async () => {
      await openLink(deviceId);
      if (cancelled()) return null;
      return getRemoteResource(
        invoke,
        { deviceId, deviceName },
        { collectionId: 'teammates', id: botId, kind: 'bot' },
        language,
      );
    })
      .then((resource) => {
        if (cancelled()) return;
        const stage = (resource?.blocks?.find(
          (block) => block.id === 'invitation' && block.primitive === 'status',
        )?.data as { stage?: string } | undefined)?.stage;
        if (stage && stage !== 'ready') {
          router.replace(inheritSessionEntry({
            pathname: '/resources/[collectionId]/[resourceId]',
            params: { collectionId: 'teammates', resourceId: botId, resourceKind: 'bot', deviceId, deviceName },
          }, { sessionEntry, taskListEntry }));
          return;
        }
        const target = resource?.links.find((link) => link.rel === 'conversation')?.target;
        const canonicalSessionId = target?.kind === 'session' && target.sessionId ? target.sessionId : null;
        if (!canonicalSessionId) {
          setLookup({ key, status: 'missing' });
          return;
        }
        rememberResolvedCompanionSession(canonicalSessionId, { deviceId, deviceName, botId });
        onResolvedRef.current(canonicalSessionId);
      })
      .catch((error) => {
        if (cancelled()) return;
        const code = (error as { code?: string })?.code;
        const missingCodes = [
          'CHANNEL_NOT_ALLOWED',
          'NOT_FOUND',
          'FORBIDDEN',
          'PERMISSION_DENIED',
          'ACCESS_REVOKED',
          'DEVICE_REVOKED',
        ];
        const missing = missingCodes.includes(code ?? '')
          || missingCodes.some((value) => String(error).includes(`[${value}]`));
        setLookup(missing ? { key, status: 'missing' } : { key, status: 'failed', errorKey: appNotRunningI18nKey(error) });
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      controller.abort();
      clearTimeout(timeout);
    };
  }, [attempt, authOwner, botId, connectionEpoch, deviceId, deviceName, focused, foreground, invoke, key, language, openLink, presence, relayStatus, router, sessionEntry, taskListEntry]);

  const status = lookup.key === key ? lookup.status : 'loading';
  return (
    <SessionEntryStatus
      title={t('session.entry.title')}
      copy={t((status === 'failed' && lookup.errorKey) || `session.entry.${status}`)}
      loading={status === 'loading'}
      resetHeader
      onBack={onBack}
    >
      {status !== 'loading' ? (
        <MainWindowActionButton
          action={{
            label: t('session.entry.retry'),
            testID: 'session.entryRetry',
            onPress: () => {
              void cloudHome.refresh();
              setAttempt((value) => value + 1);
            },
          }}
          numberOfLines={0}
        />
      ) : null}
    </SessionEntryStatus>
  );
}
