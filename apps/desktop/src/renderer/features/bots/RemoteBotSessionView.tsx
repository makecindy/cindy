import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { Button } from '@/components/ui/button';
import { REMOTE_RESOURCE_GET_CHANNEL, type RemoteResourceGetRequest } from '@cindy/device-link';
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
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
import { markRemoteBotRead, readRemoteBots, retryRemoteBotRoster, useRemoteBots } from './useRemoteBots';
import { CANONICAL_COMPANION_ROUTE_PARAM } from './botSessionOwners';
import { companionCloudApi, useCompanionCloud } from './companionCloudStore';
import { cloudCompanionAt, homeControlOff, localCompanionNeedsRecovery } from './companionCloudPresentation';
import { retryDeviceLinkDeviceList, useDeviceLinkDeviceList, useDeviceLinkDeviceListRequestState } from '@/features/device-link/useDeviceLinkDeviceList';
import { useDeviceLinkFirstConnectionPending } from '@/features/device-link/deviceLinkFirstConnection';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { isPeerUpstreamDisconnectedError } from '@/features/device-link/remoteChannelBackoff';
import { extractIpcError } from '@/utils/ipcError';
import type { IpcErrorCode } from '../../../shared/ipc-errors';
import { useWindowShown } from '@/hooks/useWindowVisible';
import { useDelayedFlag } from '@/features/cc-agent/workdir-browse/hooks/useDelayedFlag';
import { ensureBotProfilesLoaded, useBotProfilesLoadState } from './botStore';
import { PartnerTaskDoneVisitScope } from './partnerTaskDoneAckStore';
import { RemoteBotDmThreadHost } from './RemoteBotDmThreadHost';
const CloudCompanionOfflineView = lazy(() => import('./CloudCompanionOfflineView')
  .then((module) => ({ default: module.CloudCompanionOfflineView })));

export const CLOUD_HOME_GRACE_MS = 15_000;
const ROSTER_WAIT_MS = 30_000;
const HOME_UNREACHABLE_CODES: ReadonlySet<IpcErrorCode> = new Set([
  'DEVICE_LINK_DEVICE_UNRESPONSIVE',
  'DEVICE_LINK_TIMEOUT',
  'DEVICE_LINK_NOT_CONNECTED',
  'DEVICE_LINK_DEVICE_OFFLINE',
]);
function isHomeUnreachableError(error: unknown): boolean {
  const code = extractIpcError(error)?.code;
  return (code !== undefined && HOME_UNREACHABLE_CODES.has(code)) || isPeerUpstreamDisconnectedError(error);
}

interface PendingMigration {
  botId: string;
  sessionId: string;
  origin: string;
}

function canConfirmMigration(bots: readonly RemoteBot[], pending: PendingMigration, deviceId: string): boolean {
  const copies = bots.filter(row => row.id === pending.botId && row.sessionId === pending.sessionId);
  const online = copies.filter(row => row.online);
  return online.length === 1 && online[0]?.deviceId === deviceId
    && copies.some(row => row.deviceId === pending.origin && !row.online && row.connectionKnown !== false);
}

function RemoteHomeRedirect(props: NavigateProps) {
  useBotPluginFocusedSession(null);
  return <Navigate {...props} />;
}

export function RemoteBotSessionView() {
  const { deviceId, botId, sessionId: requestedSessionId } = useParams();
  const owner = getDataOwnerGeneration();
  const cloud = useCompanionCloud();
  const bots = useRemoteBots();
  const profileLoadState = useBotProfilesLoadState();
  const location = useLocation();
  const home = cloud.enabled ? cloud.actors.find(actor => actor.externalId === botId)?.homeDeviceId : null;
  if (!requestedSessionId && deviceId && botId) {
    if (home && home !== deviceId && home !== cloud.selfDeviceId) {
      return <RemoteHomeRedirect to={`/bots/remote/${encodeURIComponent(home)}/${encodeURIComponent(botId)}${location.search}`} state={location.state} replace />;
    }
    if (
      home && home === cloud.selfDeviceId && deviceId !== cloud.selfDeviceId
      && !localCompanionNeedsRecovery(cloud, botId)
      && !cloud.demotedBotIds.includes(botId)
      && profileLoadState === 'ready'
    ) {
      return <RemoteHomeRedirect to={`/bots/${encodeURIComponent(botId)}`} replace />;
    }
    if (!home) {
      const current = bots.find(row => row.id === botId && row.deviceId === deviceId);
      if (current && !current.online && current.sessionId) {
        const migrated = bots.filter(row =>
          row.id === botId && row.deviceId !== deviceId && row.online && row.sessionId === current.sessionId);
        if (migrated.length === 1) {
          return <RemoteHomeRedirect to={`/bots/remote/${encodeURIComponent(migrated[0]!.deviceId)}/${encodeURIComponent(botId)}${location.search}`} state={location.state} replace />;
        }
      }
    }
  }
  return <PartnerTaskDoneVisitScope key={JSON.stringify([owner.dataOwnerId, owner.generation, deviceId, botId, requestedSessionId])}>
    <RemoteBotSessionGate />
  </PartnerTaskDoneVisitScope>;
}

function RemoteBotSessionGate() {
  const { deviceId, botId, sessionId: requestedSessionId } = useParams();
  const location = useLocation();
  const canonicalEntry = new URLSearchParams(location.search).get(CANONICAL_COMPANION_ROUTE_PARAM) === '1';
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
  const windowShown = useWindowShown();
  const homeUnresponsive = useSyncExternalStore(
    unresponsiveDevicesStore.subscribe,
    () => (cloudActor && deviceId ? unresponsiveDevicesStore.getSnapshot().has(deviceId) : false),
  );
  const [unreachableDeviceId, setUnreachableDeviceId] = useState<string | null>(() => (
    !requestedSessionId
    && !!cloudActor
    && !!deviceId
    && cloudActor.homeDeviceId !== cloud.selfDeviceId
    && !recoveryHere
    && unresponsiveDevicesStore.getSnapshot().has(deviceId)
      ? deviceId
      : null
  ));
  const [readInFlight, setReadInFlight] = useState<boolean | null>(null);
  const readInFlightRef = useRef(false);
  const homeUnreachable = !!cloudActor && !!bot?.online && !!deviceId && unreachableDeviceId === deviceId;
  const homeUnavailable = !!cloudActor && (homeUnresponsive || homeUnreachable);
  const firstConnectionPending = useDeviceLinkFirstConnectionPending();
  const openedConnecting = useRef(firstConnectionPending);
  if (!firstConnectionPending) openedConnecting.current = false;
  const connecting = openedConnecting.current;
  const recoveringHere = useRef(false);
  if (recoveryHere) recoveringHere.current = true;
  const recoveryHydrationPending = !requestedSessionId && recoveringHere.current
    && homeActor?.homeDeviceId === cloud.selfDeviceId
    && profileLoadState !== 'ready' && !cloud.demotedBotIds.includes(botId!);
  const localHomePending = !requestedSessionId && !!homeActor?.homeDeviceId
    && homeActor.homeDeviceId === cloud.selfDeviceId && deviceId !== cloud.selfDeviceId
    && !recoveryHere && !recoveryHydrationPending && profileLoadState !== 'ready';
  const localLoadFailed = useRef(false);
  if (!localHomePending) localLoadFailed.current = false;
  else if (profileLoadState === 'error') localLoadFailed.current = true;
  const recoveringLocalLoad = localLoadFailed.current;
  const localReloadInFlight = useRef(false);
  const [ready, setReady] = useState<(RemoteBot & { sessionId: string; canonicalChat: true }) | null>(() => {
    if (!bot?.sessionId || !deviceId || (requestedSessionId && requestedSessionId !== bot.sessionId)
      || remoteProjectsStore.getSessionDeviceId(bot.sessionId) !== deviceId) return null;
    const session = remoteProjectsStore.getDeviceSessions(deviceId).find(row => row.id === bot.sessionId);
    return session?.source === 'bot' && session.status === 'active' ? { ...bot, sessionId: bot.sessionId, canonicalChat: true } : null;
  });
  const [validatedSessionId, setValidatedSessionId] = useState<string | null | undefined>(null);
  const [taskGraceSessionId, setTaskGraceSessionId] = useState<string | null>(null);
  const taskGraceSessionRef = useRef<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [pendingMigration, setPendingMigration] = useState<PendingMigration | null>(null);
  useEffect(() => {
    if (failed && pendingMigration && !cloud.enabled && deviceId && canConfirmMigration(bots, pendingMigration, deviceId)) {
      setRetry(value => value + 1);
    }
  }, [bots, cloud.enabled, deviceId, failed, pendingMigration]);
  const sessionId = bot?.sessionId;
  const readOwner = useRef(getDataOwnerGeneration());
  useEffect(() => {
    let disposed = false;
    const owner = getDataOwnerGeneration();
    setPendingMigration(null);
    setFailed(false);
    setOriginalTask(false);
    if (recoveringLocalLoad || (homeUnresponsive && cloudActor) || !deviceId || !bot?.online || (!requestedSessionId && recoveringHere.current && homeActor?.homeDeviceId === cloud.selfDeviceId)) {
      if (
        homeUnresponsive
        && cloudActor
        && deviceId
        && !recoveringLocalLoad
        && cloudActor.homeDeviceId !== cloud.selfDeviceId
        && (!requestedSessionId || taskGraceSessionRef.current === requestedSessionId)
      ) {
        setUnreachableDeviceId(deviceId);
      } else if (!bot?.online) {
        setUnreachableDeviceId(null);
        taskGraceSessionRef.current = null;
        setTaskGraceSessionId(null);
      }
      readInFlightRef.current = false;
      setReadInFlight(false);
      return;
    }
    readInFlightRef.current = true;
    setReadInFlight(true);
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
        setUnreachableDeviceId(null);
        taskGraceSessionRef.current = null;
        setTaskGraceSessionId(null);
        setOriginalTask(true);
        return;
      }
      const existingOrigin = remoteProjectsStore.getSessionDeviceId(canonicalId);
      const localOrigin = remoteProjectsStore.hasLocalCompanionSessionOrigin(canonicalId);
      const needsRebind = localOrigin || Boolean(existingOrigin && existingOrigin !== deviceId);
      if (needsRebind && !remoteProjectsStore.canRebindCompanionSessionOrigin(canonicalId, deviceId))
        throw new Error('Conflicting remote session owner');
      const confirmHome = async () => {
        if (requestedSessionId && !canonicalEntry) throw new Error('Conflicting remote session owner');
        if (!cloud.enabled && !localOrigin && existingOrigin) {
          const migration = { botId: resolved.id, sessionId: canonicalId, origin: existingOrigin };
          if (canConfirmMigration(readRemoteBots(), migration, deviceId)) return;
          setPendingMigration(migration);
        }
        if (!cloud.enabled || !cloud.humanActorId || !homeActor?.id
          || homeActor.homeDeviceId !== deviceId) throw new Error('Conflicting remote session owner');
        const current = await companionCloudApi()?.getCompanionCloudState();
        if (!current?.enabled || current.humanActorId !== cloud.humanActorId
          || current.selfDeviceId !== cloud.selfDeviceId
          || !current.actors.some(actor => actor.id === homeActor.id
            && actor.externalId === resolved.id && actor.homeDeviceId === deviceId))
          throw new Error('Conflicting remote session owner');
      };
      if (needsRebind) {
        await confirmHome();
        if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
      } else remoteProjectsStore.pinSessionOrigin(deviceId, canonicalId);
      const isSessionReadCurrent = remoteProjectsStore.captureSessionRead(deviceId, canonicalId);
      const value = await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:sessions:get', [
        canonicalId,
      ]);
      if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
      if (!localOrigin && remoteProjectsStore.hasLocalCompanionSessionOrigin(canonicalId)) {
        setUnreachableDeviceId(null);
        return;
      }
      const readIsCurrent = isSessionReadCurrent();
      const currentMirror = remoteProjectsStore.getDeviceSessions(deviceId).find((row) => row.id === canonicalId);
      const session = readIsCurrent ? value as Session | null : currentMirror;
      if (!session || session.id !== canonicalId || session.source !== 'bot' ||
        session.status !== 'active' ||
        (!readIsCurrent && session.deviceLinkConnectionStatus !== 'connected'))
        { setReady(null); throw new Error('Invalid remote companion session'); }
      if (needsRebind) {
        await confirmHome();
        if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
        const origin = remoteProjectsStore.getSessionDeviceId(canonicalId);
        if (!readIsCurrent || !isSessionReadCurrent()
          || (origin && origin !== existingOrigin && origin !== deviceId)
          || (!localOrigin && remoteProjectsStore.hasLocalCompanionSessionOrigin(canonicalId)))
          throw new Error('Conflicting remote session owner');
        const rebound = remoteProjectsStore.rebindCompanionSessionOrigin?.(
          deviceId,
          currentMirror?.deviceLinkDeviceName ?? bot.deviceName,
          readIsCurrent ? isSessionReadCurrent.mergeActivity(session) : session,
          { merge: readIsCurrent, companionId: resolved.id },
        );
        if (rebound !== true) { setReady(null); throw new Error('Conflicting remote session owner'); }
      } else {
        remoteProjectsStore.markCompanionSessionOrigin(deviceId, canonicalId, resolved.id);
        if (readIsCurrent) {
          remoteProjectsStore.mergeDeviceSessions(deviceId, currentMirror?.deviceLinkDeviceName ?? bot.deviceName, [
            isSessionReadCurrent.mergeActivity(session),
          ]);
        }
      }
      readOwner.current = owner;
      setUnreachableDeviceId(null);
      setReady({ ...resolved, sessionId: canonicalId, canonicalChat: true });
      setValidatedSessionId(sessionId);
      const nextTaskGrace = requestedSessionId && canonicalId === requestedSessionId && sessionId === requestedSessionId
        ? requestedSessionId
        : null;
      taskGraceSessionRef.current = nextTaskGrace;
      setTaskGraceSessionId(nextTaskGrace);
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
        if (denied.includes(code ?? '') || denied.some(value => String(error).includes(`[${value}]`))) {
          setReady(null);
          taskGraceSessionRef.current = null;
          setTaskGraceSessionId(null);
        }
        if (isHomeUnreachableError(error) && cloudActor) {
          setUnreachableDeviceId(deviceId);
        } else {
          setUnreachableDeviceId(null);
          taskGraceSessionRef.current = null;
          setTaskGraceSessionId(null);
          setFailed(true);
        }
      }
    }).finally(() => {
      if (!disposed && isDataOwnerGenerationCurrent(owner)) {
        readInFlightRef.current = false;
        setReadInFlight(false);
      }
    });
    return () => {
      disposed = true;
    };
  }, [deviceId, botId, sessionId, bot?.online, bot?.deviceName, retry, requestedSessionId, canonicalEntry, recoveryHere, recoveringLocalLoad, homeUnresponsive, homeActor?.id, homeActor?.homeDeviceId, cloud.enabled, cloud.humanActorId, cloud.selfDeviceId]);

  useEffect(() => {
    if (!failed || !bot?.online || !ready || !windowShown) return;
    const timer = setTimeout(() => setRetry(value => value + 1), 5_000);
    return () => clearTimeout(timer);
  }, [failed, bot?.online, ready, windowShown]);
  const identity = useMemo(
    () =>
      ready
        ? {
            ...ready,
            name: bot?.name || ready.name,
            avatar: bot?.avatar ?? ready.avatar,
            avatarColor: bot?.avatarColor ?? ready.avatarColor,
            canonicalChat: !failed && validatedSessionId === bot?.sessionId,
          }
        : null,
    [ready, failed, validatedSessionId, bot?.sessionId, bot?.name, bot?.avatar, bot?.avatarColor],
  );

  const acknowledge = useCallback((at: number) => {
    if ((!requestedSessionId || ready?.sessionId === requestedSessionId) && !originalTask && isDataOwnerGenerationCurrent(readOwner.current) && bot?.online && !failed && ready?.id === bot.id && ready.deviceId === bot.deviceId
      && validatedSessionId === bot.sessionId) {
      markRemoteBotRead(bot.deviceId, bot.id, Math.min(at, bot.lastReplyAt ?? 0));
    }
  }, [bot, failed, ready, validatedSessionId, requestedSessionId, originalTask]);

  const liveChat = !recoveringLocalLoad && !originalTask && (!requestedSessionId || requestedSessionId === ready?.sessionId)
    && !!bot && !!ready?.sessionId && ready.id === botId && ready.deviceId === deviceId;
  const homeAway = !!cloudActor && !!deviceId && !!botId && cloudActor.homeDeviceId !== cloud.selfDeviceId
    && (homeUnavailable || !bot || (!bot.online && bot.connectionKnown !== false));
  const homeDevice = cloudActor?.homeDeviceId
    ? deviceList?.find((device) => device.deviceId === cloudActor.homeDeviceId)
    : undefined;
  const homeConfirmedOnline = deviceListState.status === 'ready' && homeDevice?.online === true
    && homeDevice.remoteControlEnabled && homeDevice.controlEnabled;
  const homeDeviceOffline = homeDevice
    ? !homeDevice.online
    : deviceListState.status === 'ready' && cloudActor?.homeDevice?.online === false;
  const homeOffline = !!cloudActor && (homeUnavailable || (!homeConfirmedOnline && (
    bot ? (!bot.online && bot.connectionKnown !== false) : homeDeviceOffline
  )));
  const controlOff = !bot && homeControlOff(cloudActor ?? undefined, deviceList);
  const homeAwayLong = useDelayedFlag(homeAway && liveChat, CLOUD_HOME_GRACE_MS);
  const waitingForRoster = !recoveringLocalLoad && !requestedSessionId && !liveChat && !bot?.online
    && !recoveryHere && !recoveryHydrationPending && !controlOff && !homeOffline
    && (homeConfirmedOnline || (!connecting && (!bot || bot.connectionKnown === false)));
  const [rosterTimedOut, setRosterTimedOut] = useState(false);
  useEffect(() => {
    setRosterTimedOut(false);
    if (!waitingForRoster) return;
    const timer = window.setTimeout(() => setRosterTimedOut(true), ROSTER_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [waitingForRoster, retry]);
  const showFailure = recoveringLocalLoad ? profileLoadState === 'error' : failed || (waitingForRoster && rosterTimedOut);
  const reloadLocalProfiles = () => {
    if (localReloadInFlight.current || !isDataOwnerGenerationCurrent(readOwner.current)) return;
    localReloadInFlight.current = true;
    void ensureBotProfilesLoaded(true).catch(() => undefined).finally(() => { localReloadInFlight.current = false; });
  };
  const taskInGrace = !!requestedSessionId && homeUnavailable && homeAway && liveChat
    && taskGraceSessionId === requestedSessionId && !homeAwayLong;
  useEffect(() => {
    if (!homeUnreachable || homeUnresponsive || !bot?.online || (requestedSessionId && !taskInGrace) || readInFlight || readInFlightRef.current || !windowShown) return;
    const timer = setTimeout(() => setRetry(value => value + 1), 5_000);
    return () => clearTimeout(timer);
  }, [homeUnreachable, homeUnresponsive, bot?.online, requestedSessionId, taskInGrace, readInFlight, windowShown]);
  const redirectToTask = requestedSessionId && deviceId
    && (originalTask || failed || (homeUnavailable && !taskInGrace)
      || !bot?.online || bot.sessionId !== requestedSessionId);
  const redirectToLocal = !requestedSessionId && recoveringHere.current && homeActor?.homeDeviceId === cloud.selfDeviceId
    && !recoveryHere && !cloud.demotedBotIds.includes(botId!) && profileLoadState === 'ready';
  const offlineActor = !requestedSessionId && (recoveryHere || recoveryHydrationPending) ? homeActor : cloudActor;
  const showOffline = offlineActor && deviceId && botId && (recoveryHere || recoveryHydrationPending
    || (homeAway && !connecting && (homeOffline || controlOff) && (!liveChat || homeAwayLong)));
  const readOnly = !bot?.online || validatedSessionId !== bot.sessionId || failed
    || (!!cloudActor && homeUnavailable);
  const stayingOnChat = !redirectToTask && !redirectToLocal && !showOffline;
  const verifying = stayingOnChat && !!bot?.online && !failed && !homeUnavailable && !recoveringLocalLoad
    && readInFlight !== false && validatedSessionId !== bot.sessionId;
  useBotPluginFocusedSession(liveChat && !readOnly && stayingOnChat ? ready.sessionId : null, verifying);

  if (redirectToTask) {
    const query = new URLSearchParams(location.search);
    query.set('device', deviceId);
    return <Navigate to={`${standardSessionRoute(requestedSessionId)}?${query}`} state={location.state} replace />;
  }
  if (redirectToLocal) {
    return <Navigate to={`/bots/${encodeURIComponent(botId!)}`} replace />;
  }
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
      <RemoteBotDmThreadHost
        key={`${deviceId}:${botId}:${ready.sessionId}`}
        enabled={!readOnly && bot.online}
        deviceId={deviceId!}
        deviceName={bot.deviceName}
        bot={identity!}
        rootSessionId={ready.sessionId}
      >
        <CCAgentSessionView
          key={`${deviceId}:${ready.sessionId}`}
          sessionIdProp={ready.sessionId}
          routeOwner
          botIdentity={identity!}
          onBotReadThrough={acknowledge}
          readOnly={readOnly}
        />
      </RemoteBotDmThreadHost>
    );
  }
  return (
    <main className="flex h-full flex-col items-center justify-center gap-3 bg-[var(--surface)] px-6 text-center">
      {bot ? <BotAvatar bot={bot} size="lg" /> : null}
      <p className="text-14 text-[var(--text-secondary)]">
        {showFailure
          ? t('bots.sessionLoadFailedDescription')
          : recoveringLocalLoad
            ? t('ccAgent.common.loading')
          : connecting && !bot?.online && !homeConfirmedOnline
            ? t('ccAgent.sidebar.machineSwitcher.connecting')
            : bot && !bot.online && bot.connectionKnown !== false && !homeConfirmedOnline
              ? t('bots.remote.offlineDescription', { name: bot.name, device: bot.deviceName })
              : !bot?.online || !sessionId
                ? t('bots.remote.preparing')
                : t('ccAgent.common.loading')}
      </p>
      {!showFailure && (recoveringLocalLoad || (bot?.online ? sessionId : connecting && !homeConfirmedOnline)) ? <Spinner size={18} /> : null}
      {showFailure ? (
        <Button
          variant="secondary"
          size="md"
          compact
          type="button"
          onClick={() => {
            if (recoveringLocalLoad) {
              reloadLocalProfiles();
              return;
            }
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
