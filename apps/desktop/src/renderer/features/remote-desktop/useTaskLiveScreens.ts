import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { taskLiveScreens, type RemoteLiveScreen } from '@cindy/device-link';
import {
  getDataOwnerGeneration,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { isWindowHidden } from '@/lib/hiddenAnimationGate';
import { useIsSecondaryWindowWaitingForAssignment } from '@/lib/secondaryWindow';
import {
  getRemoteDesktopProbeHub,
  nextLiveScreenFailureDelayMs,
  PERMANENT_UNAVAILABLE_REASONS,
  remoteDesktopAvailabilityError,
  remoteDesktopDirectoryBlockedReason,
  remoteDesktopProbeFingerprint,
  RETRYABLE_PROBE_REASONS,
  type RemoteDesktopProbeHub,
  type RemoteDesktopProbeReachability,
} from './remoteDesktopProbeCache';

const REFRESH_MS = 15_000;
const REFOCUS_MS = 3_000;
const NONE: RemoteLiveScreen[] = [];

export interface TaskLiveScreens {
  screens: RemoteLiveScreen[];
  loaded: boolean;
}
const UNKNOWN: TaskLiveScreens = { screens: NONE, loaded: false };

function subscribeInert(): () => void {
  return () => {};
}

function getReachable(): RemoteDesktopProbeReachability {
  return 'reachable';
}

export function useTaskLiveScreens(
  deviceId: string | null | undefined,
  sessionId: string | null | undefined,
): TaskLiveScreens {
  const waitingForAssignment = useIsSecondaryWindowWaitingForAssignment();
  const devices = useDeviceLinkDeviceList();
  const revoked = useSyncExternalStore(
    revokedDevicesStore.subscribe,
    revokedDevicesStore.getSnapshot,
  );
  const unresponsive = useSyncExternalStore(
    unresponsiveDevicesStore.subscribe,
    unresponsiveDevicesStore.getSnapshot,
  );
  const device = deviceId ? devices?.find((entry) => entry.deviceId === deviceId) : undefined;
  const blockedReason = deviceId
    ? remoteDesktopDirectoryBlockedReason(deviceId, device, revoked, unresponsive)
    : null;
  const listReachable = !waitingForAssignment && !!device && !blockedReason;
  const owner = useSyncExternalStore(
    subscribeDataOwnerGeneration,
    getDataOwnerGeneration,
    getDataOwnerGeneration,
  );
  const fingerprint = listReachable && device ? remoteDesktopProbeFingerprint(device) : '';
  const api = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
  const hub = useMemo(
    () => (waitingForAssignment ? null : getRemoteDesktopProbeHub(api)),
    [api, owner, waitingForAssignment],
  );
  const watchHub = !!(listReachable && deviceId && sessionId && hub);
  const activeTaskKey = watchHub ? `${deviceId}:${sessionId}` : '';
  const lastActiveTaskRef = useRef<{ hub: RemoteDesktopProbeHub | null; key: string }>({
    hub: null,
    key: '',
  });
  const hubReachability = useSyncExternalStore(
    watchHub ? hub.subscribe : subscribeInert,
    () => (watchHub && deviceId ? hub.getDeviceReachability(deviceId) : getReachable()),
    getReachable,
  );
  const reachable = listReachable && hubReachability === 'reachable';
  const key = reachable && deviceId && sessionId ? `${deviceId}:${sessionId}` : '';
  const [state, setState] = useState<{ key: string; value: TaskLiveScreens }>({
    key: '',
    value: UNKNOWN,
  });

  useEffect(() => {
    if (waitingForAssignment || !hub || !deviceId || !blockedReason) return;
    hub.clearDeviceForBlockedReason(deviceId, blockedReason);
  }, [waitingForAssignment, hub, deviceId, blockedReason]);

  useEffect(() => {
    const previous = lastActiveTaskRef.current;
    lastActiveTaskRef.current = { hub, key: activeTaskKey };
    if (
      !activeTaskKey ||
      !deviceId ||
      !hub ||
      (previous.hub === hub && previous.key === activeTaskKey)
    ) {
      return;
    }
    if (hub.getDeviceReachability(deviceId) === 'peer-reset') {
      hub.clearPeerReset(deviceId);
    }
  }, [activeTaskKey, deviceId, hub]);

  useEffect(() => {
    if (!watchHub || !deviceId || !hub || hubReachability !== 'peer-reset') return;
    let windowHidden = isWindowHidden();
    let initialized = false;
    const inFront = () => !windowHidden && !document.hidden && document.hasFocus();
    const tryRecover = () => {
      if (!inFront()) return;
      hub.clearPeerReset(deviceId);
    };
    const offHidden = window.electronAPI?.onWindowHiddenChange?.((hidden) => {
      const wasHidden = windowHidden;
      windowHidden = hidden;
      if (!initialized) return;
      if (!hidden && wasHidden) tryRecover();
    });
    initialized = true;
    document.addEventListener('visibilitychange', tryRecover);
    window.addEventListener('focus', tryRecover);
    return () => {
      offHidden?.();
      document.removeEventListener('visibilitychange', tryRecover);
      window.removeEventListener('focus', tryRecover);
    };
  }, [watchHub, deviceId, hub, hubReachability]);

  useEffect(() => {
    if (!key || !deviceId || !sessionId || !hub) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let busy = false;
    let readAt = 0;
    let consecutiveFailures = 0;
    let stoppedForUnsupported = false;
    let pendingResetRefresh = false;
    let pendingResumeRefresh = false;
    let windowHidden = isWindowHidden();
    let initialized = false;
    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const publish = (screens: RemoteLiveScreen[], loaded = true) => {
      if (cancelled) return;
      setState((current) =>
        current.key === key &&
        current.value.loaded === loaded &&
        JSON.stringify(current.value.screens) === JSON.stringify(screens)
          ? current
          : { key, value: { screens, loaded } },
      );
    };
    const isHubReachable = () => hub.getDeviceReachability(deviceId) === 'reachable';
    const inFront = () => !windowHidden && !document.hidden && document.hasFocus();
    const refresh = async (maxScreensAgeMs = 0) => {
      clearTimer();
      if (cancelled || busy || stoppedForUnsupported || !inFront() || !isHubReachable()) return;
      busy = true;
      const requestEpoch = hub.getResetEpoch(deviceId);
      const isCurrentRefresh = () =>
        !cancelled && isHubReachable() && hub.getResetEpoch(deviceId) === requestEpoch;
      let nextDelayMs: number | null = REFRESH_MS;
      try {
        const cachedCaps = hub.getCachedCapabilities(deviceId);
        const shouldForceCaps =
          cachedCaps !== null &&
          cachedCaps.fingerprint === fingerprint &&
          cachedCaps.capabilities === null &&
          cachedCaps.reason !== null &&
          RETRYABLE_PROBE_REASONS.has(cachedCaps.reason);
        const entry = await hub.probeCapabilities(deviceId, fingerprint, {
          force: shouldForceCaps,
        });
        if (!isCurrentRefresh()) {
          nextDelayMs = null;
          return;
        }
        const caps = entry.capabilities;
        if (caps === null) {
          readAt = Date.now();
          publish(NONE, false);
          if (entry.reason !== null && RETRYABLE_PROBE_REASONS.has(entry.reason)) {
            consecutiveFailures += 1;
            nextDelayMs = nextLiveScreenFailureDelayMs(consecutiveFailures);
          } else {
            stoppedForUnsupported = true;
            nextDelayMs = null;
          }
          return;
        }
        const supported = caps.version === 1 && caps.enabled && caps.liveScreens === true;
        if (!supported) {
          readAt = Date.now();
          stoppedForUnsupported = true;
          nextDelayMs = null;
          publish(NONE);
          return;
        }
        if (!inFront()) {
          nextDelayMs = null;
          return;
        }
        const cachedScreens =
          maxScreensAgeMs > 0 ? hub.getCachedScreens(deviceId, maxScreensAgeMs) : null;
        if (cachedScreens) {
          readAt = cachedScreens.fetchedAt;
          consecutiveFailures = 0;
          publish(taskLiveScreens(cachedScreens.raw, sessionId));
          nextDelayMs = Math.max(0, REFRESH_MS - (Date.now() - cachedScreens.fetchedAt));
          return;
        }
        readAt = Date.now();
        try {
          const rawScreens = await hub.readScreens(deviceId);
          if (!isCurrentRefresh()) {
            nextDelayMs = null;
            return;
          }
          consecutiveFailures = 0;
          publish(taskLiveScreens(rawScreens, sessionId));
        } catch (error) {
          if (!isCurrentRefresh()) {
            nextDelayMs = null;
            return;
          }
          publish(NONE, false);
          const errorReason = remoteDesktopAvailabilityError(error);
          if (PERMANENT_UNAVAILABLE_REASONS.has(errorReason)) {
            hub.markCapabilitiesUnavailable(entry, error);
            stoppedForUnsupported = true;
            nextDelayMs = null;
            return;
          }
          consecutiveFailures += 1;
          nextDelayMs = nextLiveScreenFailureDelayMs(consecutiveFailures);
        }
      } catch {
        if (isCurrentRefresh()) {
          publish(NONE, false);
          consecutiveFailures += 1;
          nextDelayMs = nextLiveScreenFailureDelayMs(consecutiveFailures);
        } else {
          nextDelayMs = null;
        }
      } finally {
        busy = false;
        const shouldResetNow = pendingResetRefresh || hub.getResetEpoch(deviceId) !== requestEpoch;
        const shouldResumeNow = pendingResumeRefresh;
        pendingResetRefresh = false;
        pendingResumeRefresh = false;
        if (shouldResetNow) {
          stoppedForUnsupported = false;
          consecutiveFailures = 0;
          readAt = 0;
        }
        if (!cancelled && inFront() && isHubReachable()) {
          if (shouldResetNow) {
            timer = setTimeout(() => void refresh(0), 0);
          } else if (shouldResumeNow && !stoppedForUnsupported && consecutiveFailures > 0) {
            consecutiveFailures = 0;
            timer = setTimeout(
              () => void refresh(REFOCUS_MS),
              Math.max(0, readAt + REFOCUS_MS - Date.now()),
            );
          } else if (!stoppedForUnsupported && nextDelayMs !== null) {
            timer = setTimeout(() => void refresh(0), nextDelayMs);
          }
        }
      }
    };
    const returned = () => {
      if (cancelled || !isHubReachable()) return;
      if (!inFront()) {
        clearTimer();
        return;
      }
      if (stoppedForUnsupported) return;
      consecutiveFailures = 0;
      if (busy) {
        pendingResumeRefresh = true;
        return;
      }
      clearTimer();
      timer = setTimeout(
        () => void refresh(REFOCUS_MS),
        Math.max(0, readAt + REFOCUS_MS - Date.now()),
      );
    };
    const onBlur = () => {
      if (!inFront()) clearTimer();
    };
    let lastEpoch = hub.getResetEpoch(deviceId);
    const offHub = hub.subscribe(() => {
      if (!isHubReachable()) {
        clearTimer();
        return;
      }
      const nextEpoch = hub.getResetEpoch(deviceId);
      if (nextEpoch === lastEpoch) return;
      lastEpoch = nextEpoch;
      stoppedForUnsupported = false;
      consecutiveFailures = 0;
      readAt = 0;
      if (cancelled || !inFront()) return;
      if (busy) {
        pendingResetRefresh = true;
        return;
      }
      clearTimer();
      void refresh(0);
    });
    const offHidden = window.electronAPI?.onWindowHiddenChange?.((hidden) => {
      const wasHidden = windowHidden;
      windowHidden = hidden;
      if (!initialized) return;
      if (hidden) {
        clearTimer();
        return;
      }
      if (wasHidden) returned();
    });
    initialized = true;
    document.addEventListener('visibilitychange', returned);
    window.addEventListener('focus', returned);
    window.addEventListener('blur', onBlur);
    void refresh(REFRESH_MS);
    return () => {
      cancelled = true;
      clearTimer();
      offHub();
      offHidden?.();
      document.removeEventListener('visibilitychange', returned);
      window.removeEventListener('focus', returned);
      window.removeEventListener('blur', onBlur);
    };
  }, [key, deviceId, sessionId, fingerprint, hub]);
  return key && state.key === key ? state.value : UNKNOWN;
}
