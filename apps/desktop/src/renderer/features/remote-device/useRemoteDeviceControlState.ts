import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  MACHINE_STATUS_CHANNEL,
  parseMachineStatus,
  parseRemoteDesktopForceStopReply,
  parseRemoteDesktopSessionsReply,
  parseRemoteDesktopStandaloneLockReply,
  REMOTE_DESKTOP_CHANNEL,
  type RemoteDesktopActiveSession,
} from '@cindy/device-link';
import { APP_NOT_RUNNING_CONFIRM_MS } from '@cindy/maker-shared/app-not-running-devices';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';

import { appNotRunningDevicesStore } from '@/features/device-link/appNotRunningDevicesStore';
import {
  capturePeerUpstreamAttempt,
  isPermanentRemoteRejection,
  latestAppReplySentOrder,
  noteAppReplyFailure,
  noteAppReplySuccess,
  subscribeAppAnswered,
} from '@/features/device-link/remoteChannelBackoff';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { toast } from '@/lib/toast';
import type { DeviceLinkDeviceView } from '../../../shared/deviceLinkIpc';
import { isUnsupportedControlError, remoteControlErrorMessage } from './remoteControlErrors';

const PROBE_COOLDOWN_MS = 15_000;
const FOCUS_REFRESH_THROTTLE_MS = 3_000;
const MAX_CONCURRENT_PROBES = 4;

export interface RemoteDeviceActivitySnapshot {
  sessions: RemoteDesktopActiveSession[];
  sessionsSupported: boolean;
  controlUnsupported: boolean;
  runningTasks: number | null;
}

export function useRemoteDeviceControlState(
  devices: readonly DeviceLinkDeviceView[] | null,
  selectedDeviceId?: string | null,
) {
  const { t } = useTranslation();
  const [activeLocalViewerIds, setActiveLocalViewerIds] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const [activityById, setActivityById] = useState<Record<string, RemoteDeviceActivitySnapshot>>(
    {},
  );
  const [actionBusyById, setActionBusyById] = useState<Record<string, boolean>>({});
  const mountedRef = useRef(true);
  const probedAtRef = useRef<Map<string, number>>(new Map());
  const unsupportedSessionPeerRef = useRef<Map<string, string>>(new Map());
  const probeEpochRef = useRef<Map<string, number>>(new Map());
  const inflightEpochRef = useRef<Map<string, number>>(new Map());
  const runningTasksRef = useRef<Map<string, { sentOrder: number; count: number | null }>>(new Map());
  const awaitingTaskCountRef = useRef<Map<string, number>>(new Map());
  const confirmTimersRef = useRef<Map<string, number>>(new Map());
  const lastFocusRefreshRef = useRef(0);
  const prevLocalViewerIdsRef = useRef<Set<string>>(new Set());

  const bumpProbeEpoch = useCallback((deviceId: string): number => {
    const next = (probeEpochRef.current.get(deviceId) ?? 0) + 1;
    probeEpochRef.current.set(deviceId, next);
    return next;
  }, []);

  const probeTargets = useMemo(() => {
    if (!devices) return [];
    return devices
      .filter(
        (d) =>
          !d.isSelf
          && d.online
          && d.remoteControlEnabled
          && d.controlEnabled
          && !isMobilePlatform(d.platform),
      )
      .map((d) => ({
        deviceId: d.deviceId,
        appVersion: d.appVersion ?? '',
        remoteDesktopEnabled: d.remoteDesktopEnabled !== false,
      }));
  }, [devices]);

  const probeTargetsRef = useRef(probeTargets);
  probeTargetsRef.current = probeTargets;
  const selectedDeviceIdRef = useRef<string | null>(selectedDeviceId ?? null);
  selectedDeviceIdRef.current = selectedDeviceId ?? null;

  const probeTargetKey = useMemo(
    () =>
      probeTargets
        .map((d) => `${d.deviceId}:${d.appVersion}:${d.remoteDesktopEnabled ? '1' : '0'}`)
        .sort()
        .join('|'),
    [probeTargets],
  );
  const hasProbeTargets = probeTargets.length > 0;
  const activityRef = useRef(activityById);
  activityRef.current = activityById;
  const selectedTargetKey = useMemo(() => {
    if (!selectedDeviceId) return '';
    const match = probeTargets.find((item) => item.deviceId === selectedDeviceId);
    return match ? `${match.deviceId}:${match.appVersion}:${match.remoteDesktopEnabled ? '1' : '0'}` : '';
  }, [probeTargets, selectedDeviceId]);

  useEffect(() => {
    const onlineIds = new Set(probeTargetsRef.current.map((item) => item.deviceId));
    for (const [id] of unsupportedSessionPeerRef.current) {
      if (!onlineIds.has(id)) unsupportedSessionPeerRef.current.delete(id);
    }
    for (const [id] of probedAtRef.current) {
      if (!onlineIds.has(id)) {
        runningTasksRef.current.delete(id);
        awaitingTaskCountRef.current.delete(id);
        probedAtRef.current.delete(id);
        bumpProbeEpoch(id);
      }
    }
    setActivityById((prev) => {
      let changed = false;
      const next: Record<string, RemoteDeviceActivitySnapshot> = {};
      for (const [id, value] of Object.entries(prev)) {
        if (onlineIds.has(id)) {
          next[id] = value;
        } else {
          bumpProbeEpoch(id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [bumpProbeEpoch, probeTargetKey]);

  const confirmAppNotRunningRef = useRef<(deviceId: string) => void>(() => {});
  const readAwaitedTaskCountRef = useRef<(deviceId: string) => void>(() => {});

  const setRunningTasks = useCallback((deviceId: string, sentOrder: number, count: number | null): boolean => {
    if (sentOrder < (runningTasksRef.current.get(deviceId)?.sentOrder ?? 0)) return false;
    runningTasksRef.current.set(deviceId, { sentOrder, count });
    setActivityById((prev) => {
      const known = prev[deviceId];
      return known && known.runningTasks !== count ? { ...prev, [deviceId]: { ...known, runningTasks: count } } : prev;
    });
    return true;
  }, []);

  useEffect(() => {
    let marked = appNotRunningDevicesStore.getSnapshot();
    return appNotRunningDevicesStore.subscribe(() => {
      const previous = marked;
      marked = appNotRunningDevicesStore.getSnapshot();
      for (const deviceId of new Set([...previous, ...marked])) {
        if (previous.has(deviceId) === marked.has(deviceId)) continue;
        setRunningTasks(deviceId, latestAppReplySentOrder(deviceId), null);
        awaitingTaskCountRef.current.set(deviceId, -Infinity);
      }
    });
  }, [setRunningTasks]);

  useEffect(
    () => subscribeAppAnswered((deviceId) => queueMicrotask(() => readAwaitedTaskCountRef.current(deviceId))),
    [],
  );

  const readMachineStatus = useCallback(
    async (deviceId: string): Promise<void> => {
      const attempt = capturePeerUpstreamAttempt(deviceId);
      const epoch = probeEpochRef.current.get(deviceId) ?? 0;
      const stopAwaitingIfLatest = () => {
        if (attempt.sentOrder >= latestAppReplySentOrder(deviceId)) awaitingTaskCountRef.current.delete(deviceId);
      };
      try {
        const raw = await window.electronAPI.deviceLink.invoke(deviceId, MACHINE_STATUS_CHANNEL, [], { background: true });
        noteAppReplySuccess(deviceId, attempt);
        if (!mountedRef.current || (probeEpochRef.current.get(deviceId) ?? 0) !== epoch) return;
        if (appNotRunningDevicesStore.getSnapshot().has(deviceId)) return;
        if (setRunningTasks(deviceId, attempt.sentOrder, parseMachineStatus(raw)?.runningTasks ?? null)) {
          stopAwaitingIfLatest();
        }
      } catch (error) {
        if (isPermanentRemoteRejection(error)) stopAwaitingIfLatest();
        if (noteAppReplyFailure(deviceId, error, attempt)) confirmAppNotRunningRef.current(deviceId);
      }
    },
    [setRunningTasks],
  );

  const probeDevice = useCallback(
    async (
      target: { deviceId: string; appVersion: string; remoteDesktopEnabled: boolean },
      force = false,
    ) => {
      const invoke = window.electronAPI?.deviceLink?.invoke;
      if (!invoke) return;
      const { deviceId, appVersion, remoteDesktopEnabled } = target;
      const now = Date.now();
      const last = probedAtRef.current.get(deviceId) ?? 0;
      if (!force && now - last < PROBE_COOLDOWN_MS) return;
      const epoch = probeEpochRef.current.get(deviceId) ?? 0;
      if (inflightEpochRef.current.get(deviceId) === epoch) return;
      inflightEpochRef.current.set(deviceId, epoch);
      probedAtRef.current.set(deviceId, now);
      try {
        const knownUnsupported =
          appVersion.length > 0 && unsupportedSessionPeerRef.current.get(deviceId) === appVersion;
        const sessionsPromise: Promise<
          | { kind: 'ready'; sessions: RemoteDesktopActiveSession[]; supported: boolean }
          | { kind: 'disabled' }
          | { kind: 'unsupported' }
          | { kind: 'error' }
        > =
          !remoteDesktopEnabled
            ? Promise.resolve({ kind: 'disabled' as const })
            : knownUnsupported
              ? Promise.resolve({ kind: 'unsupported' as const })
              : invoke(deviceId, REMOTE_DESKTOP_CHANNEL, [{ op: 'sessions' }], {
                  background: true,
                })
                  .then((raw) => {
                    const parsed = parseRemoteDesktopSessionsReply(raw);
                    if (!parsed) return { kind: 'error' as const };
                    unsupportedSessionPeerRef.current.delete(deviceId);
                    return { kind: 'ready' as const, sessions: parsed.sessions, supported: true };
                  })
                  .catch((error) => {
                    const unsupported = isUnsupportedControlError(error);
                    if (unsupported && appVersion.length > 0) {
                      unsupportedSessionPeerRef.current.set(deviceId, appVersion);
                    }
                    return unsupported ? { kind: 'unsupported' as const } : { kind: 'error' as const };
                  });

        const [sessionsResult] = await Promise.all([
          sessionsPromise,
          readMachineStatus(deviceId),
        ]);
        if (!mountedRef.current) return;
        if ((probeEpochRef.current.get(deviceId) ?? 0) !== epoch) return;
        if (!probeTargetsRef.current.some((item) => item.deviceId === deviceId)) return;
        const runningTasks = runningTasksRef.current.get(deviceId)?.count ?? null;
        setActivityById((prev) => {
          const existing = prev[deviceId];
          if (sessionsResult.kind === 'ready') {
            return {
              ...prev,
              [deviceId]: {
                sessions: sessionsResult.sessions,
                sessionsSupported: sessionsResult.supported,
                controlUnsupported: false,
                runningTasks,
              },
            };
          }
          if (sessionsResult.kind === 'unsupported') {
            return {
              ...prev,
              [deviceId]: {
                sessions: [],
                sessionsSupported: false,
                controlUnsupported: true,
                runningTasks,
              },
            };
          }
          if (sessionsResult.kind === 'disabled') {
            return {
              ...prev,
              [deviceId]: {
                sessions: [],
                sessionsSupported: false,
                controlUnsupported: false,
                runningTasks,
              },
            };
          }
          return {
            ...prev,
            [deviceId]: {
              sessions: existing?.sessions ?? [],
              sessionsSupported: existing?.sessionsSupported ?? false,
              controlUnsupported: false,
              runningTasks,
            },
          };
        });
      } finally {
        if (inflightEpochRef.current.get(deviceId) === epoch) {
          inflightEpochRef.current.delete(deviceId);
        }
      }
    },
    [readMachineStatus],
  );

  readAwaitedTaskCountRef.current = (deviceId) => {
    const lastReadAt = awaitingTaskCountRef.current.get(deviceId);
    if (!mountedRef.current || lastReadAt === undefined || Date.now() - lastReadAt < PROBE_COOLDOWN_MS) return;
    if (revokedDevicesStore.has(deviceId)) return;
    if (!probeTargetsRef.current.some((item) => item.deviceId === deviceId)) return;
    awaitingTaskCountRef.current.set(deviceId, Date.now());
    void readMachineStatus(deviceId);
  };

  confirmAppNotRunningRef.current = (deviceId) => {
    const timers = confirmTimersRef.current;
    if (!mountedRef.current || timers.has(deviceId) || !appNotRunningDevicesStore.isUnconfirmed(deviceId)) return;
    timers.set(deviceId, window.setTimeout(() => {
      timers.delete(deviceId);
      if (!appNotRunningDevicesStore.isUnconfirmed(deviceId)) return;
      if (!probeTargetsRef.current.some((item) => item.deviceId === deviceId)) return;
      void readMachineStatus(deviceId);
    }, APP_NOT_RUNNING_CONFIRM_MS));
  };

  useEffect(() => {
    const timers = confirmTimersRef.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const getTargets = window.electronAPI?.getActiveRemoteDesktopTargets;
    const subscribe = window.electronAPI?.onActiveRemoteDesktopTargetsChanged;
    const applyTargets = (ids: readonly string[]) => {
      const next = new Set(ids);
      const removed: string[] = [];
      for (const prevId of prevLocalViewerIdsRef.current) {
        if (!next.has(prevId)) removed.push(prevId);
      }
      prevLocalViewerIdsRef.current = next;
      setActiveLocalViewerIds(next);
      for (const removedId of removed) {
        const match = probeTargetsRef.current.find((item) => item.deviceId === removedId);
        if (match) {
          bumpProbeEpoch(removedId);
          void probeDevice(match, true);
        }
      }
    };
    if (getTargets) {
      void getTargets()
        .then((ids) => {
          if (mountedRef.current && Array.isArray(ids)) {
            applyTargets(ids);
          }
        })
        .catch(() => {});
    }
    const off = subscribe?.((ids) => {
      if (mountedRef.current) {
        applyTargets(ids);
      }
    });
    return () => {
      mountedRef.current = false;
      off?.();
    };
  }, [bumpProbeEpoch, probeDevice]);

  const probeAll = useCallback(
    (force = false) => {
      const targets = probeTargetsRef.current;
      if (targets.length === 0) return;
      const queue = [...targets];
      const selected = selectedDeviceIdRef.current;
      if (selected) {
        const idx = queue.findIndex((item) => item.deviceId === selected);
        if (idx > 0) {
          const [picked] = queue.splice(idx, 1);
          queue.unshift(picked!);
        }
      }
      let cursor = 0;
      const workerCount = Math.min(MAX_CONCURRENT_PROBES, queue.length);
      for (let i = 0; i < workerCount; i += 1) {
        void (async () => {
          while (cursor < queue.length && mountedRef.current) {
            const item = queue[cursor++]!;
            await probeDevice(item, force);
          }
        })();
      }
    },
    [probeDevice],
  );

  useEffect(() => {
    probeAll(false);
  }, [probeAll, probeTargetKey]);

  useEffect(() => {
    if (!selectedTargetKey) return;
    const selected = selectedDeviceIdRef.current;
    if (!selected) return;
    const match = probeTargetsRef.current.find((item) => item.deviceId === selected);
    if (match) void probeDevice(match, true);
  }, [probeDevice, selectedTargetKey]);

  useEffect(() => {
    if (!hasProbeTargets) return;
    const onFocus = () => {
      const now = Date.now();
      if (now - lastFocusRefreshRef.current < FOCUS_REFRESH_THROTTLE_MS) return;
      lastFocusRefreshRef.current = now;
      probeAll(true);
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
    };
  }, [hasProbeTargets, probeAll]);

  const refreshActive = useCallback(() => {
    const appNotRunning = appNotRunningDevicesStore.getSnapshot();
    for (const target of probeTargetsRef.current) {
      const known = activityRef.current[target.deviceId];
      const active = known && (known.sessions.length > 0 || (known.runningTasks ?? 0) > 0);
      const awaiting = awaitingTaskCountRef.current.has(target.deviceId) && !revokedDevicesStore.has(target.deviceId);
      if (active || appNotRunning.has(target.deviceId) || awaiting) void probeDevice(target);
    }
  }, [probeDevice]);

  const forceDisconnect = useCallback(
    async (
      deviceId: string,
      deviceName: string,
      options: { peerDeviceId?: string; lockScreen?: boolean } = {},
    ): Promise<boolean> => {
      const invoke = window.electronAPI?.deviceLink?.invoke;
      if (!invoke) return false;
      setActionBusyById((prev) => ({ ...prev, [deviceId]: true }));
      try {
        const request = {
          op: 'forceStop' as const,
          ...(options.peerDeviceId ? { peerDeviceId: options.peerDeviceId } : {}),
          ...(options.lockScreen ? { lockScreen: true as const } : {}),
        };
        const raw = await invoke(deviceId, REMOTE_DESKTOP_CHANNEL, [request]);
        if (!mountedRef.current) return false;
        const reply = parseRemoteDesktopForceStopReply(raw);
        if (!reply) {
          toast.error(t('settings.devices.control.disconnectFailed', { name: deviceName }));
          return false;
        }
        bumpProbeEpoch(deviceId);
        setActivityById((prev) => {
          const current = prev[deviceId];
          if (!current) return prev;
          const remaining = options.peerDeviceId
            ? current.sessions.filter((item) => item.peerDeviceId !== options.peerDeviceId)
            : [];
          return {
            ...prev,
            [deviceId]: {
              ...current,
              sessions: remaining,
            },
          };
        });
        toast.success(
          options.lockScreen
            ? t('settings.devices.control.disconnectedAndLocked', { name: deviceName })
            : t('settings.devices.control.disconnected', { name: deviceName }),
        );
        const target = probeTargetsRef.current.find((item) => item.deviceId === deviceId);
        if (target) void probeDevice(target, true);
        return true;
      } catch (error) {
        if (!mountedRef.current) return false;
        const message = remoteControlErrorMessage(error);
        if (/\bDESKTOP_LOCK_UNAVAILABLE\b/.test(message)) {
          toast.error(t('settings.devices.control.lockUnsupported', { name: deviceName }));
        } else if (isUnsupportedControlError(error)) {
          toast.error(t('settings.devices.control.upgradeRequired', { name: deviceName }));
        } else {
          toast.error(t('settings.devices.control.disconnectFailed', { name: deviceName }));
        }
        return false;
      } finally {
        if (mountedRef.current) {
          setActionBusyById((prev) => {
            const next = { ...prev };
            delete next[deviceId];
            return next;
          });
        }
      }
    },
    [bumpProbeEpoch, probeDevice, t],
  );

  const remoteLockScreen = useCallback(
    async (deviceId: string, deviceName: string): Promise<boolean> => {
      const invoke = window.electronAPI?.deviceLink?.invoke;
      if (!invoke) return false;
      setActionBusyById((prev) => ({ ...prev, [deviceId]: true }));
      try {
        const raw = await invoke(deviceId, REMOTE_DESKTOP_CHANNEL, [{ op: 'lockScreen' }]);
        if (!mountedRef.current) return false;
        const reply = parseRemoteDesktopStandaloneLockReply(raw);
        if (!reply) {
          toast.error(t('settings.devices.control.lockFailed', { name: deviceName }));
          return false;
        }
        toast.success(t('settings.devices.control.locked', { name: deviceName }));
        return true;
      } catch (error) {
        if (!mountedRef.current) return false;
        const message = remoteControlErrorMessage(error);
        if (/\bDESKTOP_LOCK_UNAVAILABLE\b/.test(message) || isUnsupportedControlError(error)) {
          toast.error(t('settings.devices.control.lockUnsupported', { name: deviceName }));
        } else {
          toast.error(t('settings.devices.control.lockFailed', { name: deviceName }));
        }
        return false;
      } finally {
        if (mountedRef.current) {
          setActionBusyById((prev) => {
            const next = { ...prev };
            delete next[deviceId];
            return next;
          });
        }
      }
    },
    [t],
  );

  return {
    activeLocalViewerIds,
    activityById,
    actionBusyById,
    forceDisconnect,
    remoteLockScreen,
    refresh: () => probeAll(true),
    refreshActive,
  };
}
