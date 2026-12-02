import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { Button } from '@/components/ui/button';
import { REMOTE_RESOURCE_GET_CHANNEL, type RemoteResourceGetRequest } from '@cindy/device-link';
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, useLocation, useParams, type NavigateProps } from 'react-router-dom';
import { standardSessionRoute } from '@/lib/orcaSessionIdentity';
import { useTranslation } from 'react-i18next';
import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { Session } from '@/lib/ccAgent.types';
import { Spinner } from '@/components/ui/spinner';
import { useBotPluginFocusedSession } from './useBotPluginFocusedSession';
import { BotAvatar } from './BotAvatar';
import { parseRemoteBots, type RemoteBot } from './remoteBotRoster';
import { markRemoteBotRead, retryRemoteBotRoster, useRemoteBots } from './useRemoteBots';
import { useCompanionCloud } from './companionCloudStore';
import { cloudCompanionAt, homeControlOff, localCompanionNeedsRecovery } from './companionCloudPresentation';
import { retryDeviceLinkDeviceList, useDeviceLinkDeviceList, useDeviceLinkDeviceListRequestState } from '@/features/device-link/useDeviceLinkDeviceList';
import { useDeviceLinkFirstConnectionPending } from '@/features/device-link/deviceLinkFirstConnection';
import { useDelayedFlag } from '@/features/cc-agent/workdir-browse/hooks/useDelayedFlag';
import { useBotProfilesLoadState } from './botStore';
// Loaded only when a main computer is offline; keeps the live remote path light.
const CloudCompanionOfflineView = lazy(() => import('./CloudCompanionOfflineView')
  .then((module) => ({ default: module.CloudCompanionOfflineView })));

/** How long an open chat stays in place while its main computer cannot be reached. */
export const CLOUD_HOME_GRACE_MS = 15_000;
const ROSTER_WAIT_MS = 30_000;

// A moved companion can redirect before its session gate ever mounts.
function RemoteHomeRedirect(props: NavigateProps) {
  useBotPluginFocusedSession(null);
  return <Navigate {...props} />;
}

/** Verify companion identity with its host; pinned task links never adopt a replacement chat. */
export function RemoteBotSessionView() {
  const { deviceId, botId, sessionId: requestedSessionId } = useParams();
  const owner = getDataOwnerGeneration();
  const cloud = useCompanionCloud();
  const location = useLocation();
  const home = cloud.enabled ? cloud.actors.find(actor => actor.externalId === botId)?.homeDeviceId : null;
  // An ordinary companion URL follows its confirmed remote home. Do this outside
  // the session gate so a former host cannot start (or finish) a stale chat lookup.
  // Local arrival still uses the gate's profile-failure / completed-restore path;
  // a cloud home on this computer alone does not prove its local copy is ready.
  if (!requestedSessionId && deviceId && botId && home && home !== deviceId && home !== cloud.selfDeviceId) {
    return <RemoteHomeRedirect to={`/bots/remote/${encodeURIComponent(home)}/${encodeURIComponent(botId)}${location.search}`} state={location.state} replace />;
  }
  return <RemoteBotSessionGate key={JSON.stringify([owner.dataOwnerId, owner.generation, deviceId, botId, requestedSessionId])} />;
}

function RemoteBotSessionGate() {
  const { deviceId, botId, sessionId: requestedSessionId } = useParams();
  const location = useLocation();
  const [originalTask, setOriginalTask] = useState(false);
  const { t } = useTranslation();
  const bots = useRemoteBots();
  const bot = bots.find((row) => row.id === botId && row.deviceId === deviceId);
  const cloud = useCompanionCloud();
  const profileLoadState = useBotProfilesLoadState();
  const deviceList = useDeviceLinkDeviceList();
  const cloudActor = cloudCompanionAt(cloud, deviceId, botId);
  const homeActor = cloud.enabled ? cloud.actors.find(actor => actor.externalId === botId) : undefined;
  const recoveryHere = localCompanionNeedsRecovery(cloud, botId);
  const deviceListState = useDeviceLinkDeviceListRequestState();
  // Right after launch or waking, "not connected yet" is not "offline" (cloud-companions.md §3.1).
  // Only a chat opened inside the window waits for it; an open chat keeps its 15 s grace below,
  // and a later drop does not re-protect a chat that was already open (#6257).
  const firstConnectionPending = useDeviceLinkFirstConnectionPending();
  const openedConnecting = useRef(firstConnectionPending);
  if (!firstConnectionPending) openedConnecting.current = false;
  const connecting = openedConnecting.current;
  const recoveringHere = useRef(false);
  if (recoveryHere) recoveringHere.current = true;
  const recoveryHydrationPending = !requestedSessionId && recoveringHere.current
    && homeActor?.homeDeviceId === cloud.selfDeviceId
    && profileLoadState !== 'ready' && !cloud.demotedBotIds.includes(botId!);
  const [ready, setReady] = useState<(RemoteBot & { sessionId: string; canonicalChat: true }) | null>(() => {
    if (!bot?.sessionId || !deviceId || (requestedSessionId && requestedSessionId !== bot.sessionId)
      || remoteProjectsStore.getSessionDeviceId(bot.sessionId) !== deviceId) return null;
    const session = remoteProjectsStore.getDeviceSessions(deviceId).find(row => row.id === bot.sessionId);
    return session?.source === 'bot' && session.status === 'active' ? { ...bot, sessionId: bot.sessionId, canonicalChat: true } : null;
  });
  const [validatedSessionId, setValidatedSessionId] = useState<string | null | undefined>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const sessionId = bot?.sessionId;
  const readOwner = useRef(getDataOwnerGeneration());
  useEffect(() => {
    let disposed = false;
    const owner = getDataOwnerGeneration();
    setFailed(false);
    setOriginalTask(false);
    if (!deviceId || !bot?.online || (!requestedSessionId && recoveringHere.current && homeActor?.homeDeviceId === cloud.selfDeviceId)) return;
    setValidatedSessionId(null);
    const request: RemoteResourceGetRequest = {
      client: { protocolVersion: 1, primitives: ['status', 'session-link'] },
      ref: { collectionId: 'teammates', kind: 'bot', id: bot.id },
    };
    void (async () => {
      const resource = await window.electronAPI.deviceLink.invoke(
        deviceId,
        REMOTE_RESOURCE_GET_CHANNEL,
        [request],
      );
      if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
      if (!resource) { setReady(null); throw new Error('Companion is not ready'); }
      const [resolved] = parseRemoteBots(
        { collectionId: 'teammates', items: [resource] },
        deviceId,
        bot.deviceName,
      );
      if (!resolved || resolved.id !== bot.id || !resolved.sessionId) { setReady(null); throw new Error('Companion is not ready'); }
      const canonicalId = resolved.sessionId;
      if (requestedSessionId && canonicalId !== requestedSessionId) {
        setOriginalTask(true);
        return;
      }
      const existingOrigin = remoteProjectsStore.getSessionDeviceId(canonicalId);
      if (existingOrigin && existingOrigin !== deviceId)
        throw new Error('Conflicting remote session owner');
      // Origin must precede every read/write in the shared conversation view.
      remoteProjectsStore.pinSessionOrigin(deviceId, canonicalId);
      const isSessionReadCurrent = remoteProjectsStore.captureSessionRead(deviceId, canonicalId);
      const value = await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:sessions:get', [
        canonicalId,
      ]);
      if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
      // A settings change or reconnect may finish while this GET is in flight.
      // Use the newer mirror when available; never publish the late response.
      const readIsCurrent = isSessionReadCurrent();
      const currentMirror = remoteProjectsStore.getDeviceSessions(deviceId).find((row) => row.id === canonicalId);
      const session = readIsCurrent ? value as Session | null : currentMirror;
      if (!session || session.id !== canonicalId || session.source !== 'bot' ||
        session.status !== 'active' ||
        (!readIsCurrent && session.deviceLinkConnectionStatus !== 'connected'))
        { setReady(null); throw new Error('Invalid remote companion session'); }
      if (readIsCurrent) remoteProjectsStore.mergeDeviceSessions(deviceId, currentMirror?.deviceLinkDeviceName ?? bot.deviceName, [
        isSessionReadCurrent.mergeActivity(session),
      ]);
      readOwner.current = owner;
      setReady({ ...resolved, sessionId: canonicalId, canonicalChat: true });
      setValidatedSessionId(sessionId);
    })().catch((error: unknown) => {
      if (!disposed && isDataOwnerGenerationCurrent(owner)) {
        const code = (error as { code?: string })?.code;
        const denied = [
          'NOT_FOUND',
          'FORBIDDEN',
          'PERMISSION_DENIED',
          'ACCESS_REVOKED',
          'DEVICE_REVOKED',
          'AUTH_REQUIRED',
          'REMOTE_DISABLED',
          'DEVICE_LINK_REMOTE_DISABLED',
        ];
        if (denied.includes(code ?? '') || denied.some(value => String(error).includes(`[${value}]`))) setReady(null);
        setFailed(true);
      }
    });
    return () => {
      disposed = true;
    };
  }, [deviceId, botId, sessionId, bot?.online, bot?.deviceName, retry, requestedSessionId, recoveryHere, homeActor?.homeDeviceId, cloud.selfDeviceId]);

  useEffect(() => {
    if (!failed || !bot?.online || !ready) return;
    const timer = setTimeout(() => setRetry(value => value + 1), 5_000);
    return () => clearTimeout(timer);
  }, [failed, bot?.online, ready]);
  const identity = useMemo(() => ready ? { ...ready, canonicalChat: !failed && validatedSessionId === bot?.sessionId } : null,
    [ready, failed, validatedSessionId, bot?.sessionId]);

  const acknowledge = useCallback((at: number) => {
    if ((!requestedSessionId || ready?.sessionId === requestedSessionId) && !originalTask && isDataOwnerGenerationCurrent(readOwner.current) && bot?.online && !failed && ready?.id === bot.id && ready.deviceId === bot.deviceId
      && validatedSessionId === bot.sessionId) {
      markRemoteBotRead(bot.deviceId, bot.id, Math.min(at, bot.lastReplyAt ?? 0));
    }
  }, [bot, failed, ready, validatedSessionId, requestedSessionId, originalTask]);

  const liveChat = !originalTask && (!requestedSessionId || requestedSessionId === ready?.sessionId)
    && !!bot && !!ready?.sessionId && ready.id === botId && ready.deviceId === deviceId;
  const homeAway = !!cloudActor && !!deviceId && !!botId && cloudActor.homeDeviceId !== cloud.selfDeviceId
    && (!bot || (!bot.online && bot.connectionKnown !== false));
  const homeDevice = cloudActor?.homeDeviceId
    ? deviceList?.find((device) => device.deviceId === cloudActor.homeDeviceId)
    : undefined;
  // The device directory can confirm the home is reachable before its retained roster row updates.
  const homeConfirmedOnline = deviceListState.status === 'ready' && homeDevice?.online === true
    && homeDevice.remoteControlEnabled && homeDevice.controlEnabled;
  // A missing teammate row is not evidence that its home computer is offline. Only
  // classify it as offline when the live device directory says so, or when a settled
  // directory has no row and the cloud snapshot itself carries an explicit offline state.
  const homeOffline = !!cloudActor && !homeConfirmedOnline && (
    bot ? (!bot.online && bot.connectionKnown !== false)
      : homeDevice ? !homeDevice.online
        : deviceListState.status === 'ready' && cloudActor.homeDevice?.online === false
  );
  const controlOff = !bot && homeControlOff(cloudActor ?? undefined, deviceList);
  // Like IM, a brief drop keeps the open chat in place (cloud-companions.md §3.1).
  const homeAwayLong = useDelayedFlag(homeAway && liveChat, CLOUD_HOME_GRACE_MS);
  const waitingForRoster = !requestedSessionId && !liveChat && !bot?.online
    && !recoveryHere && !recoveryHydrationPending && !controlOff && !homeOffline
    && (homeConfirmedOnline || (!connecting && (!bot || bot.connectionKnown === false)));
  const [rosterTimedOut, setRosterTimedOut] = useState(false);
  useEffect(() => {
    setRosterTimedOut(false);
    if (!waitingForRoster) return;
    const timer = window.setTimeout(() => setRosterTimedOut(true), ROSTER_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [waitingForRoster, retry]);
  const showFailure = failed || (waitingForRoster && rosterTimedOut);
  const redirectToTask = requestedSessionId && deviceId
    && (originalTask || failed || !bot?.online || bot.sessionId !== requestedSessionId);
  const redirectToLocal = !requestedSessionId && recoveringHere.current && homeActor?.homeDeviceId === cloud.selfDeviceId
    && !recoveryHere && !cloud.demotedBotIds.includes(botId!) && profileLoadState === 'ready';
  const offlineActor = !requestedSessionId && (recoveryHere || recoveryHydrationPending) ? homeActor : cloudActor;
  const showOffline = offlineActor && deviceId && botId && (recoveryHere || recoveryHydrationPending
    || (homeAway && !connecting && (homeOffline || controlOff) && (!liveChat || homeAwayLong)));
  const readOnly = !bot?.online || validatedSessionId !== bot.sessionId || failed;
  useBotPluginFocusedSession(liveChat && !readOnly && !redirectToTask && !redirectToLocal && !showOffline
    ? ready.sessionId : null);

  if (redirectToTask) {
    const query = new URLSearchParams(location.search);
    query.set('device', deviceId);
    return <Navigate to={`${standardSessionRoute(requestedSessionId)}?${query}`} state={location.state} replace />;
  }
  if (redirectToLocal) {
    return <Navigate to={`/bots/${encodeURIComponent(botId!)}`} replace />;
  }
  // Its main computer is offline (or never reachable here): read the cloud conversation
  // and offer to continue on this computer instead of a stale read-only mirror.
  if (showOffline) {
    return (
      <Suspense fallback={<main className="flex h-full items-center justify-center bg-[var(--surface)]"><Spinner size={18} /></main>}>
      <CloudCompanionOfflineView
        key={`${deviceId}:${botId}`}
        botId={botId}
        deviceId={deviceId}
        name={bot?.name || offlineActor.name}
        avatar={bot?.avatar || offlineActor.avatar}
        avatarColor={bot?.avatarColor}
        deviceName={bot?.deviceName || offlineActor.homeDevice?.name || ''}
        controlOff={controlOff}
        profileFailure={offlineActor.profileFailure}
      />
      </Suspense>
    );
  }
  if (liveChat && bot && ready) {
    return (
      <CCAgentSessionView
        key={`${deviceId}:${ready.sessionId}`}
        sessionIdProp={ready.sessionId}
        routeOwner
        botIdentity={identity!}
        onBotReadThrough={acknowledge}
        readOnly={readOnly}
      />
    );
  }
  return (
    <main className="flex h-full flex-col items-center justify-center gap-3 bg-[var(--surface)] px-6 text-center">
      {bot ? <BotAvatar bot={bot} size="lg" /> : null}
      <p className="text-14 text-[var(--text-secondary)]">
        {showFailure
          ? t('bots.sessionLoadFailedDescription')
          // Undetermined right after launch or waking reads "connecting"; a directory that
          // already confirms the home online keeps main's preparation copy (#10758).
          : connecting && !bot?.online && !homeConfirmedOnline
            ? t('ccAgent.sidebar.machineSwitcher.connecting')
            : bot && !bot.online && bot.connectionKnown !== false && !homeConfirmedOnline
              ? t('bots.remote.offlineDescription', { name: bot.name, device: bot.deviceName })
              : !bot?.online || !sessionId
                ? t('bots.remote.preparing')
                : t('ccAgent.common.loading')}
      </p>
      {!showFailure && (bot?.online ? sessionId : connecting && !homeConfirmedOnline) ? <Spinner size={18} /> : null}
      {showFailure ? (
        <Button
          variant="secondary"
          size="md"
          compact
          type="button"
          onClick={() => {
            if (waitingForRoster && deviceId) {
              if (deviceList?.some(device => device.deviceId === deviceId && device.online && device.remoteControlEnabled && device.controlEnabled)) {
                retryRemoteBotRoster(deviceId);
              } else {
                retryDeviceLinkDeviceList();
              }
            }
            setRetry((n) => n + 1);
          }}
        >
          {t('bots.retry')}
        </Button>
      ) : null}
    </main>
  );
}
