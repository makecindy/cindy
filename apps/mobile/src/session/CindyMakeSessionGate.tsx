import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Redirect, useIsFocused } from 'expo-router';
import { AppState } from 'react-native';
import { useTranslation } from 'react-i18next';
import { isSharedTaskPeer } from '@cindy/device-link';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { retryRemoteSyncRead } from '@/device-link/remoteSyncTask';
import { useMobileMakerTransport } from '@/device-link/useMobileMakerTransport';
import { remoteSessionStore } from './remoteSessionStore';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { useNewSessionCreationTask, usePendingHostDialogueCreation } from './newSessionCreation';
import { SessionEntryStatus } from './SessionEntryRecovery';
import { useCachedCompanionSession } from './useCachedCompanionSession';
import { forgetCachedSessionHistory, useCachedSessionHistory } from './useCachedSessionHistory';
import { useRemoteSessionDetail } from './remoteSessionStore';
import type { RemoteSession } from './types';
import { forgetRemoteResource } from '@/device-link/remoteResourceCache';

export const SESSION_ENTRY_LOOKUP_TIMEOUT_MS = 20_000;
type Lookup = { key: string; status: 'loading' | 'failed' | 'missing' | 'timedOut' | 'loaded' };

/** Use the raw mirror to recognize hidden tasks opened by an old link. */
export function CindyMakeSessionGate({ sessionId, deviceId: routeDeviceId, children, renderPage, ownsSessionSubscription = false }: {
  sessionId: string;
  deviceId?: string;
  children: ReactNode;
  renderPage?(session: RemoteSession, deviceId: string): ReactNode;
  /** Only the task route owns the pipeline subscription; file routes also use this gate. */
  ownsSessionSubscription?: boolean;
}) {
  const { t } = useTranslation();
  const { user, accountGeneration } = useAuth();
  const authOwner = getMobileAuthOwner();
  const { openLink, connectionEpoch, unsubscribe, status: relayStatus, getPresenceAvailability } = useDeviceLink();
  const focused = useIsFocused();
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => setForeground(state === 'active'));
    return () => subscription.remove();
  }, []);
  const deviceId = routeDeviceId ?? remoteSessionStore.getSessionDeviceId(sessionId) ?? '';
  const cachedCompanion = useCachedCompanionSession(deviceId, sessionId);
  const cachedRef = useRef(cachedCompanion); cachedRef.current = cachedCompanion;
  const maker = useMobileMakerTransport(deviceId);
  const listed = useRemoteSessionDetail(deviceId, sessionId);
  const presence = getPresenceAvailability(deviceId);
  // The creation pipeline registers this owner before navigating here. The gate
  // owns its lifetime even when source lookup keeps the task content unmounted.
  useEffect(() => () => {
    if (!ownsSessionSubscription || !deviceId || !sessionId) return;
    void unsubscribe(`session:${sessionId}`, deviceId, ['sessions', `session:${sessionId}`]).catch(() => undefined);
  }, [deviceId, sessionId, unsubscribe, ownsSessionSubscription]);
  // Entry only depends on this task's source. A roster refresh or another task's
  // token update must not rerender the gate or its whole chat subtree.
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
  const scope = JSON.stringify([sessionId, deviceId, accountGeneration]);
  const key = JSON.stringify([sessionId, deviceId, accountGeneration, connectionEpoch, relayStatus, presence, focused, foreground, attempt]);
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const [blockedScope, setBlockedScope] = useState<string | null>(null);
  // Reconnecting must not unmount content whose source was already confirmed for this owner.
  const [loaded, setLoaded] = useState<{ scope: string; source: string | null; page?: RemoteSession } | null>(null);
  const loadedScopeRef = useRef(loaded?.scope);
  loadedScopeRef.current = loaded?.scope;

  useEffect(() => {
    if (CINDY_MAKE_ENABLED && !renderPage) return;
    if (knownSource !== undefined && blockedScope !== scope) {
      // A mirror confirmation is as authoritative as a direct lookup. Preserve
      // the latest source for this scope when reconnecting clears the mirror.
      setLoaded({ scope, source: knownSource, ...(listed?.source === 'plugin-page' ? { page: listed } : {}) });
      return;
    }
    if (creationBlocked || !focused || !foreground) return;
    if (!sessionId || !deviceId) {
      setLookup({ key, status: 'failed' });
      return;
    }
    const controller = new AbortController();
    const cancelled = () => controller.signal.aborted || !isMobileAuthOwnerCurrent(authOwner);
    const forgetHistory = () => {
      if (authOwner.accountId === (user?.id ?? '')) forgetCachedSessionHistory(deviceId, sessionId);
    };
    setLookup({ key, status: 'loading' });
    // This deadline only closes this read attempt; it never tears down the shared link.
    const timeout = setTimeout(() => {
      controller.abort();
      setLookup({ key, status: 'timedOut' });
    }, SESSION_ENTRY_LOOKUP_TIMEOUT_MS);
    // Login restoration can route a notification before DeviceLinkProvider has
    // started. Wait for transport evidence, not an arbitrary startup delay.
    // Presence changes also resume this lookup without a relay reconnect.
    // Shared-task peers report link readiness instead of host presence: their
    // first open must still run, or waiting for availability would deadlock.
    if (relayStatus !== 'online' || (presence === false && !isSharedTaskPeer(deviceId))) {
      return () => { controller.abort(); clearTimeout(timeout); };
    }
    void retryRemoteSyncRead({ signal: controller.signal, isStale: cancelled }, async () => {
      await openLink(deviceId);
      // Do not issue metadata reads after a late accept for an abandoned route.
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
          if (user?.id && cachedRef.current) void forgetRemoteResource(user.id, cachedRef.current.ref.id);
          forgetHistory();
        }
        setLookup(session?.id === sessionId
          ? { key, status: 'loaded' }
          : { key, status: 'missing' });
      })
      .catch(error => {
        if (cancelled()) return;
        const code = (error as { code?: string })?.code;
        const deniedCodes = ['NOT_FOUND', 'FORBIDDEN', 'PERMISSION_DENIED', 'ACCESS_REVOKED', 'DEVICE_REVOKED'];
        const denied = deniedCodes.includes(code ?? '') || deniedCodes.some(value => String(error).includes(`[${value}]`));
        if (denied) {
          setBlockedScope(scope);
          if (user?.id && cachedRef.current) void forgetRemoteResource(user.id, cachedRef.current.ref.id);
          forgetHistory();
        }
        setLookup({ key, status: denied ? 'missing' : 'failed' });
      })
      .finally(() => clearTimeout(timeout));
    return () => { controller.abort(); clearTimeout(timeout); };
  }, [key, scope, sessionId, deviceId, authOwner, user?.id, knownSource, maker, openLink, creationBlocked, focused, foreground, relayStatus, presence, Boolean(renderPage), listed?.source === 'plugin-page' ? listed : undefined]);

  const source = knownSource !== undefined ? knownSource : (
    loaded?.scope === scope ? loaded.source : undefined
  );
  if (!CINDY_MAKE_ENABLED && isCindyMakeSource(source)) return <Redirect href="/" />;
  // Locally initiated tasks already have an optimistic message/composer. Keep
  // that screen mounted; it also owns automatic draft recovery after failure.
  // File routes still require confirmed remote metadata.
  if (localCreation && ownsSessionSubscription) return children;
  // Notification/cached routes can precede the home/session mirror on a cold launch
  // or while the host is offline. Mount the real chat so its history cache hydrates
  // while metadata is checked. A raw push resourceId never grants this path: the saved
  // device/session link or locally cached task history for this account/device/task must match.
  if (ownsSessionSubscription && (cachedCompanion || cachedHistory) && source === undefined && blockedScope !== scope
    && !(lookup?.key === key && lookup.status === 'missing')) return children;
  const page = listed?.source === 'plugin-page' ? listed : loaded?.scope === scope ? loaded.page : undefined;
  if (source === 'plugin-page' && renderPage && blockedScope !== scope) return page ? renderPage(page, deviceId) : null;
  if (blockedScope === scope || ((!CINDY_MAKE_ENABLED || renderPage) && source === undefined)) {
    const status = blockedScope === scope ? 'missing' : lookup?.key === key ? lookup.status : 'loading';
    return <SessionEntryStatus title={t('session.entry.title')}
      copy={t(`session.entry.${status}`)} loading={status === 'loading'} resetHeader>
      {status !== 'loading' ? <MainWindowActionButton action={{
        label: t('session.entry.retry'), testID: 'session.entryRetry',
        onPress: () => setAttempt(value => value + 1),
      }} numberOfLines={0} /> : null}
    </SessionEntryStatus>;
  }
  return children;
}
