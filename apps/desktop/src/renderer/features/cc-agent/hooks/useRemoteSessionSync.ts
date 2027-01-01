import { useCallback, useEffect, useRef, useState } from 'react';
import { isScopedPeer, isSharedTaskPeer } from '@cindy/device-link';
import { isPeerAppNotRunningError } from '@cindy/maker-shared/device-link-contract';
import { extractRemoteHistoryError } from '@cindy/maker-shared/message-window';

import { localDeviceControl, useLocalControlEpoch } from '@/features/device-link/localDeviceControl';
import { createLogger } from '@/lib/logger';
import { createRemoteSessionSubscription } from '@/lib/remoteSessionSubscription';
import { makerChatStore } from '@/lib/makerChatStore';
import { getSessionTurnActiveOn } from '@/lib/makerTransport';
import { clearPeerUpstreamDisconnected } from '@/features/device-link/remoteChannelBackoff';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { getRemoteResourcePeerEpoch } from '@/features/device-link/remoteResourceCollectionCooldown';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { refreshRemoteDeviceSessions } from '@/features/device-link/refreshRemoteSessions';
import {
  createRemoteContentRecovery,
  isTerminalRemoteContentError,
  remoteContentErrorCode,
  type RemoteContentRecoveryState,
} from './remoteContentRecovery';

const log = createLogger('useRemoteSessionSync');

const RECONCILE_DEBOUNCE_MS = 200;

function isTerminalTurnQueryError(error: unknown): boolean {
  const { code, message } = extractRemoteHistoryError(error);
  if (code === 'METHOD_NOT_FOUND' || code === 'UNSUPPORTED_CAPABILITY') return false;
  if (code === 'NOT_FOUND' && /no (?:local ipc )?handler|not registered/i.test(message)) return false;
  if (
    (code === 'CHANNEL_NOT_ALLOWED' || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED')
    && /channel 'maker:session-in-turn' not allowed/i.test(message)
  ) {
    return false;
  }
  return isTerminalRemoteContentError(error);
}

export interface RemoteSyncTarget {
  sessionId: string | undefined;
  deviceId: string | undefined;
}

export interface RemoteSyncEngineDeps {
  canRead?: () => boolean;
  subscribe: (deviceId: string, topics: string[]) => void;
  unsubscribe: (deviceId: string, topics: string[]) => void;
  reconcile: (sessionId: string) => void;
  refreshList: (deviceId: string) => void;
  debounceMs?: number;

  now?: () => number;
  getLastEventAt?: (sessionId: string) => number | undefined;
  isRunningNow?: (sessionId: string) => boolean;
  queryTurnRunning?: (sessionId: string) => Promise<boolean>;
  finalize?: (sessionId: string) => void;
  reconcileForce?: (sessionId: string) => void;
  onSuspectStall?: (sessionId: string) => void;
  onRecovered?: (sessionId: string) => void;
  stallThresholdMs?: number;
  watchdogIntervalMs?: number;
}

export interface RemoteSyncEngine {
  subscribeHeavy(): void;
  primeRunning(running: boolean): void;
  reconcileOnMount(): void;
  handleContentRecovered(): void;
  handleOnline(): void;
  handlePresence(deviceId: string, online: boolean): void;
  handleResponsivenessRecovered(deviceId: string): void;
  handleRunningChange(running: boolean): void;
  handleFocus(): void;
  resync(): void;
  startWatchdog(): void;
  stopWatchdog(): void;
  dispose(): void;
}

export function createRemoteSessionSyncEngine(
  getTarget: () => RemoteSyncTarget,
  deps: RemoteSyncEngineDeps,
): RemoteSyncEngine {
  const debounceMs = deps.debounceMs ?? RECONCILE_DEBOUNCE_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let prevRunning = false;

  const subscribeHeavy = (): void => {
    if (deps.canRead?.() === false) return;
    const { sessionId, deviceId } = getTarget();
    if (!sessionId || !deviceId) return;
    deps.subscribe(deviceId, [`session:${sessionId}`]);
  };

  const scheduleReconcile = (): void => {
    const { sessionId, deviceId } = getTarget();
    if (!sessionId || !deviceId) return;
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      const t = getTarget();
      if (t.sessionId && t.deviceId && deps.canRead?.() !== false) deps.reconcile(t.sessionId);
    }, debounceMs);
  };

  const now = deps.now ?? (() => Date.now());
  const stallThresholdMs = deps.stallThresholdMs ?? 90_000;
  const baseIntervalMs = deps.watchdogIntervalMs ?? 15_000;
  const watchdogEnabled = !!(
    deps.getLastEventAt && deps.isRunningNow && deps.queryTurnRunning &&
    deps.finalize && deps.reconcileForce
  );
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let watchdogStartedAt = 0;
  let watchdogStopped = false;
  let backoff = 1;
  let recovering = false;

  const lastSeen = (sessionId: string): number =>
    deps.getLastEventAt?.(sessionId) ?? watchdogStartedAt;

  const scheduleTick = (delayMs: number): void => {
    if (!watchdogEnabled || watchdogStopped) return;
    watchdogTimer = setTimeout(() => {
      watchdogTimer = null;
      void watchdogTick();
    }, delayMs);
  };

  const watchdogTick = async (): Promise<void> => {
    const { sessionId, deviceId } = getTarget();
    if (!sessionId || !deviceId || recovering || deps.canRead?.() === false) { scheduleTick(baseIntervalMs); return; }
    if (!deps.isRunningNow!(sessionId) || now() - lastSeen(sessionId) < stallThresholdMs) {
      deps.onRecovered?.(sessionId);
      backoff = 1;
      scheduleTick(baseIntervalMs);
      return;
    }
    recovering = true;
    try {
      subscribeHeavy();
      const stillRunning = await deps.queryTurnRunning!(sessionId);
      if (watchdogStopped || deps.canRead?.() === false) return;
      deps.onRecovered?.(sessionId);
      if (!stillRunning) {
        deps.finalize!(sessionId);
        deps.reconcileForce!(sessionId);
        backoff = 1;
      } else {
        backoff = Math.min(backoff * 2, 4);
      }
    } catch {
      if (watchdogStopped || deps.canRead?.() === false) return;
      deps.onSuspectStall?.(sessionId);
      backoff = Math.min(backoff * 2, 4);
    } finally {
      recovering = false;
      scheduleTick(baseIntervalMs * backoff);
    }
  };

  const startWatchdog = (): void => {
    if (!watchdogEnabled || watchdogTimer) return;
    watchdogStopped = false;
    watchdogStartedAt = now();
    backoff = 1;
    scheduleTick(baseIntervalMs);
  };

  const stopWatchdog = (): void => {
    watchdogStopped = true;
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
  };

  const MOUNT_RECONCILE_DELAY_MS = 1_000;
  let mountReconcileTimer: ReturnType<typeof setTimeout> | null = null;

  const verifyAndSettleRunningTurn = (): void => {
    if (!watchdogEnabled) return;
    const { sessionId } = getTarget();
    if (!sessionId || !deps.isRunningNow!(sessionId)) return;
    if (mountReconcileTimer !== null) return;
    mountReconcileTimer = setTimeout(() => {
      mountReconcileTimer = null;
      const { sessionId: sid } = getTarget();
      if (!sid || watchdogStopped || deps.canRead?.() === false) return;
      if (!deps.isRunningNow!(sid)) {
        return;
      }
      void (async () => {
        try {
          const stillRunning = await deps.queryTurnRunning!(sid);
          if (watchdogStopped || deps.canRead?.() === false) return;
          deps.onRecovered?.(sid);
          if (!stillRunning) {
            deps.finalize!(sid);
            deps.reconcileForce!(sid);
          }
        } catch {
        }
      })();
    }, MOUNT_RECONCILE_DELAY_MS);
  };

  const reconcileOnMount = (): void => {
    verifyAndSettleRunningTurn();
  };

  return {
    subscribeHeavy,
    primeRunning(running) {
      prevRunning = running;
    },
    reconcileOnMount,
    handleContentRecovered: verifyAndSettleRunningTurn,
    handleOnline() {
      subscribeHeavy();
      scheduleReconcile();
    },
    handleResponsivenessRecovered(deviceId) {
      if (deviceId !== getTarget().deviceId) return;
      subscribeHeavy();
      scheduleReconcile();
      verifyAndSettleRunningTurn();
    },
    handlePresence(deviceId, online) {
      if (deviceId !== getTarget().deviceId || !online) return;
      subscribeHeavy();
      scheduleReconcile();
    },
    handleRunningChange(running) {
      if (prevRunning && !running) scheduleReconcile();
      prevRunning = running;
    },
    handleFocus() {
      scheduleReconcile();
    },
    resync() {
      if (deps.canRead?.() === false) return;
      const { deviceId } = getTarget();
      if (!deviceId) return;
      subscribeHeavy();
      scheduleReconcile();
      deps.refreshList(deviceId);
    },
    startWatchdog,
    stopWatchdog,
    dispose() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (mountReconcileTimer) {
        clearTimeout(mountReconcileTimer);
        mountReconcileTimer = null;
      }
      stopWatchdog();
      const { sessionId, deviceId } = getTarget();
      if (sessionId && deviceId) deps.unsubscribe(deviceId, [`session:${sessionId}`]);
    },
  };
}

export interface RemoteSessionSync {
  contentState: RemoteContentRecoveryState;
  contentConnection: number | undefined;
  recheckContent: () => void;
  syncHalted: boolean;
  appNotRunning: boolean;
  resync: () => void;
  suspectStall: boolean;
  forceFinalize: () => void;
}

export function useRemoteSessionSync(
  sessionId: string | undefined,
  deviceId: string | undefined,
): RemoteSessionSync {
  const controlEpoch = useLocalControlEpoch(deviceId);
  const engineRef = useRef<RemoteSyncEngine | null>(null);
  const manualResyncRef = useRef<(() => void) | null>(null);
  const recheckRef = useRef<(() => void) | null>(null);
  const [suspectStall, setSuspectStall] = useState(false);
  const [content, setContent] = useState({
    sessionId,
    deviceId,
    state: 'syncing' as RemoteContentRecoveryState,
    halted: false,
    appNotRunning: false,
    connection: undefined as number | undefined,
  });

  const recheckContent = useCallback(() => recheckRef.current?.(), []);
  const resync = useCallback(() => {
    setSuspectStall(false);
    manualResyncRef.current?.();
  }, []);
  const forceFinalize = useCallback(() => {
    if (sessionId) makerChatStore.finalizeStuckRemoteTurn(sessionId);
    setSuspectStall(false);
  }, [sessionId]);

  useEffect(() => {
    setSuspectStall(false);
    if (!sessionId || !deviceId) {
      engineRef.current = null;
      manualResyncRef.current = null;
      return;
    }
    setContent({ sessionId, deviceId, state: 'syncing', halted: false, appNotRunning: false, connection: undefined });
    if (controlEpoch === null) return;
    const control = localDeviceControl();
    const isPeerRevoked = () => !isScopedPeer(deviceId) && revokedDevicesStore.has(deviceId);
    let peerRevoked = isPeerRevoked();
    let relayAvailable: boolean | undefined;
    let presentInStore = remoteProjectsStore.getDeviceIds().includes(deviceId);
    let peerAvailable = presentInStore;
    let peerResponsive: boolean | undefined;
    let contentRead: { connection: number; endedWith?: unknown } | undefined;
    const canRead = () => control.epoch(deviceId) === controlEpoch && !isPeerRevoked() && relayAvailable !== false && peerAvailable && peerResponsive !== false;
    const subscription = createRemoteSessionSubscription(deviceId, sessionId);
    let disposed = false;
    const subscribe = async () => {
      try {
        await subscription.subscribe();
      } catch (error) {
        if (!disposed) control.denied(deviceId, controlEpoch, error);
        throw error;
      }
    };
    const trackContentRead = async (read: Promise<boolean>) => {
      const current: NonNullable<typeof contentRead> = contentRead = { connection: getRemoteResourcePeerEpoch(deviceId) };
      try {
        return await read;
      } finally {
        current.endedWith = makerChatStore.getSnapshot(sessionId).messages;
      }
    };
    const reconcileFresh = async () => {
      try {
        return await trackContentRead(makerChatStore.reconcileRemoteMessages(sessionId, { freshHistory: true }));
      } catch (error) {
        if (!disposed) control.denied(deviceId, controlEpoch, error);
        throw error;
      }
    };
    const recovery = createRemoteContentRecovery({
      canRead,
      subscribe,
      reconcile: reconcileFresh,
      changed: (state) => setContent((prev) => ({
        sessionId,
        deviceId,
        state,
        halted: false,
        appNotRunning: state === 'syncing' && prev.sessionId === sessionId && prev.deviceId === deviceId && prev.appNotRunning,
        connection: contentRead?.connection,
      })),
      attemptFailed: (error) => {
        const appNotRunning = isPeerAppNotRunningError(error);
        setContent((prev) => prev.appNotRunning === appNotRunning ? prev : { ...prev, appNotRunning });
      },
      completed: (elapsedMs) => {
        log.info('remote content recovered', { elapsedMs });
        clearPeerUpstreamDisconnected(deviceId);
        engine.handleContentRecovered();
        makerChatStore.refreshRemoteQueue(sessionId, deviceId);
      },
      phaseCompleted: (phase, elapsedMs) => log.debug('remote recovery phase completed', { phase, elapsedMs }),
      onHalted: (error) => {
        setSuspectStall(false);
        setContent((prev) => ({
          sessionId,
          deviceId,
          connection: undefined,
          state: prev.sessionId === sessionId && prev.deviceId === deviceId ? prev.state : 'syncing',
          halted: true,
          appNotRunning: false,
        }));
        if (!disposed) control.denied(deviceId, controlEpoch, error);
        log.warn('remote content recovery halted', {
          hostRef: deviceId.slice(0, 8),
          sessionRef: sessionId.slice(0, 8),
          code: remoteContentErrorCode(error),
        });
      },
      onUnhalted: () => {
        setContent((prev) => (
          prev.sessionId === sessionId && prev.deviceId === deviceId && prev.halted
            ? { ...prev, halted: false }
            : prev
        ));
      },
    });
    const recoverFromClosedApp = (error: unknown, expectedGeneration: number) => {
      if (disposed || expectedGeneration !== recovery.generation() || !recovery.isReady() || !isPeerAppNotRunningError(error)) return;
      recovery.invalidate(canRead());
      recovery.request(canRead());
    };
    const refreshContent = async (read: Promise<boolean>) => {
      const gen = recovery.generation();
      const tracked = trackContentRead(read);
      const current = contentRead;
      try {
        if (!await tracked || current !== contentRead || gen !== recovery.generation()) return;
        setContent((prev) => prev.connection === current?.connection ? prev : { ...prev, connection: current?.connection });
      } catch (err) {
        if (disposed) return;
        control.denied(deviceId, controlEpoch, err);
        if (!recovery.halt(err, gen)) recoverFromClosedApp(err, gen);
      }
    };
    const engine = createRemoteSessionSyncEngine(
      () => ({ sessionId, deviceId }),
      {
        canRead: () => canRead() && !recovery.isHalted(),
        subscribe: () => {
          if (recovery.isHalted()) return;
          if (!recovery.isReady()) { recovery.request(canRead()); return; }
          const gen = recovery.generation();
          return subscribe()
            .catch((err) => {
              if (disposed) return;
              if (gen === recovery.generation() && recovery.halt(err, gen)) return;
              recoverFromClosedApp(err, gen);
              log.warn('device-link subscribe(session) failed', {
                hostRef: deviceId.slice(0, 8),
                sessionRef: sessionId.slice(0, 8),
                code: remoteContentErrorCode(err),
              });
            });
        },
        unsubscribe: () => subscription.release(),
        reconcile: (s) => {
          if (recovery.isHalted()) return;
          if (!recovery.isReady()) { recovery.request(canRead()); return; }
          void refreshContent(makerChatStore.reconcileRemoteMessages(s));
        },
        refreshList: (d) => { if (canRead()) void refreshRemoteDeviceSessions(d, remoteProjectsStore.getDeviceName(d) ?? d); },
        getLastEventAt: (s) => makerChatStore.getLastInboundEventAt(s),
        isRunningNow: (s) => makerChatStore.getSnapshot(s).agentStatus.isRunning,
        queryTurnRunning: async (s) => {
          const gen = recovery.generation();
          try {
            return await getSessionTurnActiveOn(s, deviceId);
          } catch (err) {
            if (!disposed) {
              control.denied(deviceId, controlEpoch, err);
              if (gen === recovery.generation() && isTerminalTurnQueryError(err)) {
                recovery.halt(err, gen);
              }
              recoverFromClosedApp(err, gen);
            }
            throw err;
          }
        },
        finalize: (s) => {
          makerChatStore.finalizeStuckRemoteTurn(s);
        },
        reconcileForce: (s) => {
          if (recovery.isHalted()) return;
          const gen = recovery.generation();
          void makerChatStore.reconcileRemoteMessages(s, { force: true }).catch((err) => {
            if (disposed) return;
            control.denied(deviceId, controlEpoch, err);
            if (gen === recovery.generation() && recovery.halt(err, gen)) return;
            recoverFromClosedApp(err, gen);
            log.warn('remote force reconcile failed', {
              hostRef: deviceId.slice(0, 8),
              sessionRef: sessionId.slice(0, 8),
              code: remoteContentErrorCode(err),
            });
          });
        },
        onSuspectStall: (s) => {
          setSuspectStall(true);
        },
        onRecovered: () => setSuspectStall(false),
      },
    );
    engineRef.current = engine;
    manualResyncRef.current = () => {
      if (disposed || !canRead()) return;
      if (recovery.isHalted()) recovery.invalidate(true);
      engine.resync();
    };
    recheckRef.current = () => {
      if (disposed || !recovery.isReady() || !canRead()) return;
      if (contentRead?.connection === getRemoteResourcePeerEpoch(deviceId)
        && (!contentRead.endedWith || contentRead.endedWith === makerChatStore.getSnapshot(sessionId).messages)) return;
      void refreshContent(makerChatStore.reconcileRemoteMessages(sessionId, { freshHistory: true }));
    };

    recovery.invalidate(canRead());
    engine.subscribeHeavy();
    engine.primeRunning(makerChatStore.getSnapshot(sessionId).agentStatus.isRunning);
    engine.startWatchdog();
    engine.reconcileOnMount();

    const offDevices = remoteProjectsStore.subscribe(() => {
      const inStore = remoteProjectsStore.getDeviceIds().includes(deviceId);
      const reappeared = !presentInStore && inStore;
      presentInStore = inStore;
      const peerChanged = peerAvailable !== inStore;
      peerAvailable = inStore;
      if (peerChanged) {
        recovery.invalidate(canRead());
        if (canRead()) engine.handleOnline();
        return;
      }
      if (reappeared && (recovery.isHalted() || !recovery.isReady())) {
        recovery.invalidate(canRead());
        if (canRead()) recovery.request(true);
      }
    });
    const offRevoked = revokedDevicesStore.subscribe(() => {
      const revoked = isPeerRevoked();
      if (peerRevoked === revoked) return;
      peerRevoked = revoked;
      if (revoked) {
        if (!recovery.isHalted()) recovery.invalidate(false);
        return;
      }
      if (!recovery.isHalted() && recovery.isReady()) return;
      recovery.invalidate(canRead());
      if (canRead()) recovery.request(true);
    });
    const offPeerReset = window.electronAPI.deviceLink.onPeerLinkReset?.((p) => {
      if (p.deviceId !== deviceId) return;
      recovery.invalidate(canRead());
      recovery.request(canRead());
    });
    const offPeerReopened = window.electronAPI.deviceLink.onPeerLinkReopened?.((p) => {
      if (p.deviceId !== deviceId || !recovery.isHalted()) return;
      recovery.invalidate(canRead());
      if (canRead()) recovery.request(true);
    });
    const offUntrustedTransport = window.electronAPI.deviceLink.onUntrustedTransportChanged?.((p) => {
      if (p.deviceId !== deviceId || p.untrusted || !recovery.isHalted()) return;
      recovery.invalidate(canRead());
      if (canRead()) recovery.request(true);
    });
    const offStatus = window.electronAPI.deviceLink.onStatusChanged((p) => {
      if (isSharedTaskPeer(deviceId)) return;
      if (p.dataPathChangedDeviceId && p.dataPathChangedDeviceId !== deviceId) return;
      const online = p.status === 'online' || p.directDataDeviceIds?.includes(deviceId) === true;
      const changed = relayAvailable !== online;
      relayAvailable = online;
      if (changed) recovery.invalidate(canRead());
      if (!online || (p.dataPathChangedDeviceId && !changed)) return;
      engine.handleOnline();
    });
    const offPresence = window.electronAPI.deviceLink.onPresenceChanged((snap) => {
      if (snap.deviceId !== deviceId) return;
      const available = snap.online && snap.remoteControlEnabled;
      const changed = peerAvailable !== available;
      peerAvailable = available;
      if (changed && (!isPeerRevoked() || !recovery.isHalted())) recovery.invalidate(canRead());
      if (!available || isPeerRevoked() || recovery.isHalted()) return;
      if (!changed && recovery.isReady()) return;
      engine.handlePresence(snap.deviceId, snap.online);
    });
    const offResponsiveness = window.electronAPI.deviceLink.onResponsivenessChanged((p) => {
      if (p.deviceId === deviceId) {
        const responsive = !p.unresponsive;
        if (peerResponsive !== responsive) {
          recovery.invalidate(
            responsive && p.recovered !== false && !isPeerRevoked() && relayAvailable !== false && peerAvailable !== false,
          );
        }
        peerResponsive = responsive;
      }
      if (p.unresponsive || p.recovered === false) return;
      engine.handleResponsivenessRecovered(p.deviceId);
    });
    const offStore = makerChatStore.subscribe(sessionId, () => {
      const running = makerChatStore.getSnapshot(sessionId).agentStatus.isRunning;
      if (!running) setSuspectStall(false);
      engine.handleRunningChange(running);
    });
    const onFocus = () => {
      if (recovery.isHalted()) {
        if (canRead()) recovery.probeIfCooldownElapsed(true);
        return;
      }
      engine.handleFocus();
    };
    window.addEventListener('focus', onFocus);

    return () => {
      disposed = true;
      manualResyncRef.current = null;
      recheckRef.current = null;
      recovery.dispose();
      offDevices();
      offRevoked();
      offStatus();
      offPresence();
      offResponsiveness();
      offPeerReset?.();
      offPeerReopened?.();
      offUntrustedTransport?.();
      offStore();
      window.removeEventListener('focus', onFocus);
      engine.dispose();
      engineRef.current = null;
    };
  }, [sessionId, deviceId, controlEpoch]);

  const matched = content.sessionId === sessionId && content.deviceId === deviceId;
  const contentState = matched ? content.state : 'syncing';
  const syncHalted = matched ? content.halted : false;
  const appNotRunning = matched ? content.appNotRunning : false;
  const contentConnection = matched ? content.connection : undefined;
  return { resync, recheckContent, suspectStall, syncHalted, appNotRunning, forceFinalize, contentState, contentConnection };
}
