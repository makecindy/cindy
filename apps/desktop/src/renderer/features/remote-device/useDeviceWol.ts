import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { resolveSupportedWolPowerActions } from '@cindy/device-link';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';

import { toast } from '@/lib/toast';
import type {
  DeviceLinkDeviceView,
  DeviceLinkWolOfflineTargetView,
  DeviceLinkWolPowerAction,
  DeviceLinkWolStatusSnapshot,
} from '../../../shared/deviceLinkIpc';

export type DesktopWolWakePhase = 'idle' | 'waking' | 'waiting';
export type DesktopRemotePowerUnavailableReason = 'disabled' | 'update-required';

const WAKE_WAITING_TIMEOUT_MS = 60_000;
const FOCUS_REFRESH_THROTTLE_MS = 3_000;

export function useDeviceWol(
  devices: readonly DeviceLinkDeviceView[] | null,
  selectedDeviceId?: string | null,
) {
  const { t } = useTranslation();
  const [snapshot, setSnapshot] = useState<DeviceLinkWolStatusSnapshot | null>(null);
  const [wakePhaseById, setWakePhaseById] = useState<Record<string, DesktopWolWakePhase>>({});
  const [wakeFailedIds, setWakeFailedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [powerBusyById, setPowerBusyById] = useState<Record<string, boolean>>({});
  const waitTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const wakeGenRef = useRef<Map<string, number>>(new Map());
  const devicesRef = useRef(devices);
  devicesRef.current = devices;
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const lastFetchedAtRef = useRef(0);
  const markWakeFailed = useCallback((deviceId: string, failed: boolean) => {
    setWakeFailedIds((prev) => {
      if (prev.has(deviceId) === failed) return prev;
      const next = new Set(prev);
      if (failed) next.add(deviceId);
      else next.delete(deviceId);
      return next;
    });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      for (const timer of waitTimersRef.current.values()) clearTimeout(timer);
      waitTimersRef.current.clear();
    };
  }, []);

  const deviceKey = useMemo(() => {
    if (!devices) return '';
    return devices
      .filter((d) => !d.isSelf && !isMobilePlatform(d.platform))
      .map((d) => `${d.deviceId}:${d.online ? '1' : '0'}:${d.remoteControlEnabled ? '1' : '0'}:${d.controlEnabled ? '1' : '0'}`)
      .sort()
      .join('|');
  }, [devices]);

  useEffect(() => {
    if (!devices) return;
    const onlineIds = new Set(devices.filter((d) => d.online).map((d) => d.deviceId));
    const knownIds = new Set(devices.map((d) => d.deviceId));
    const shouldClear = (id: string) => onlineIds.has(id) || !knownIds.has(id);
    for (const [id, timer] of waitTimersRef.current) {
      if (shouldClear(id)) {
        clearTimeout(timer);
        waitTimersRef.current.delete(id);
      }
    }
    for (const id of wakeGenRef.current.keys()) {
      if (shouldClear(id)) {
        wakeGenRef.current.set(id, (wakeGenRef.current.get(id) ?? 0) + 1);
      }
    }
    setWakePhaseById((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of Object.keys(prev)) {
        if (shouldClear(id)) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setWakeFailedIds((prev) => {
      const next = [...prev].filter((id) => !shouldClear(id));
      return next.length === prev.size ? prev : new Set(next);
    });
  }, [devices]);

  const refresh = useCallback(() => {
    const getWolStatus = window.electronAPI?.deviceLink?.getWolStatus;
    if (!getWolStatus || !deviceKey) {
      requestSeqRef.current += 1;
      setSnapshot(null);
      return;
    }
    const seq = ++requestSeqRef.current;
    lastFetchedAtRef.current = Date.now();
    void getWolStatus()
      .then((next) => {
        if (mountedRef.current && requestSeqRef.current === seq) {
          setSnapshot(next);
        }
      })
      .catch(() => {
      });
  }, [deviceKey]);

  useEffect(() => {
    refresh();
  }, [refresh, selectedDeviceId]);

  const refreshIfStale = useCallback(() => {
    if (Date.now() - lastFetchedAtRef.current >= FOCUS_REFRESH_THROTTLE_MS) {
      refresh();
    }
  }, [refresh]);

  useEffect(() => {
    if (!deviceKey) return;
    window.addEventListener('focus', refreshIfStale);
    return () => {
      window.removeEventListener('focus', refreshIfStale);
    };
  }, [deviceKey, refreshIfStale]);

  const clearWaitTimer = useCallback((deviceId: string) => {
    const existing = waitTimersRef.current.get(deviceId);
    if (existing) {
      clearTimeout(existing);
      waitTimersRef.current.delete(deviceId);
    }
  }, []);

  const wake = useCallback(
    async (deviceId: string, deviceName: string) => {
      const wakeDevice = window.electronAPI?.deviceLink?.wakeDevice;
      if (!wakeDevice) return;
      clearWaitTimer(deviceId);
      const gen = (wakeGenRef.current.get(deviceId) ?? 0) + 1;
      wakeGenRef.current.set(deviceId, gen);
      markWakeFailed(deviceId, false);
      setWakePhaseById((prev) => ({ ...prev, [deviceId]: 'waking' }));
      try {
        const res = await wakeDevice(deviceId);
        if (!mountedRef.current || wakeGenRef.current.get(deviceId) !== gen) return;
        const currentDevice = devicesRef.current?.find((d) => d.deviceId === deviceId);
        if (!currentDevice) {
          setWakePhaseById((prev) => {
            if (!(deviceId in prev)) return prev;
            const next = { ...prev };
            delete next[deviceId];
            return next;
          });
          return;
        }
        if (res.ok) {
          if (res.alreadyOnline || currentDevice.online) {
            setWakePhaseById((prev) => {
              const next = { ...prev };
              delete next[deviceId];
              return next;
            });
            if (res.alreadyOnline) {
              toast.info(t('settings.devices.wol.alreadyOnline', { name: deviceName }));
            }
            return;
          }
          setWakePhaseById((prev) => ({ ...prev, [deviceId]: 'waiting' }));
          toast.success(t('settings.devices.wol.sent', { name: deviceName }));
          const timer = setTimeout(() => {
            if (waitTimersRef.current.get(deviceId) !== timer) return;
            waitTimersRef.current.delete(deviceId);
            if (!mountedRef.current || wakeGenRef.current.get(deviceId) !== gen) return;
            const latestDevice = devicesRef.current?.find((d) => d.deviceId === deviceId);
            setWakePhaseById((prev) => {
              if (prev[deviceId] !== 'waiting') return prev;
              const next = { ...prev };
              delete next[deviceId];
              return next;
            });
            if (latestDevice && !latestDevice.online) {
              markWakeFailed(deviceId, true);
              toast.warning(t('settings.devices.wol.timeout', { name: deviceName }));
            }
          }, WAKE_WAITING_TIMEOUT_MS);
          waitTimersRef.current.set(deviceId, timer);
          return;
        }
        setWakePhaseById((prev) => {
          const next = { ...prev };
          delete next[deviceId];
          return next;
        });
        if (res.errorCode === 'WOL_PROXY_UPDATE_REQUIRED') {
          toast.error(t('settings.devices.wol.proxyUpdateRequired'));
        } else if (res.errorCode === 'WOL_RATE_LIMITED') {
          toast.error(t('settings.devices.wol.rateLimited'));
        } else if (res.errorCode === 'WOL_LAN_MISMATCH') {
          toast.error(t('settings.devices.wol.noLanProxy'));
        } else {
          markWakeFailed(deviceId, true);
          toast.error(t('settings.devices.wol.failed', { name: deviceName }));
        }
      } catch {
        if (!mountedRef.current || wakeGenRef.current.get(deviceId) !== gen) return;
        setWakePhaseById((prev) => {
          const next = { ...prev };
          delete next[deviceId];
          return next;
        });
        markWakeFailed(deviceId, true);
        toast.error(t('settings.devices.wol.failed', { name: deviceName }));
      }
    },
    [clearWaitTimer, markWakeFailed, t],
  );

  const remotePower = useCallback(
    async (deviceId: string, deviceName: string, action: DeviceLinkWolPowerAction) => {
      const remotePowerDevice = window.electronAPI?.deviceLink?.remotePowerDevice;
      if (!remotePowerDevice) return;
      setPowerBusyById((prev) => ({ ...prev, [deviceId]: true }));
      const sentKey =
        action === 'sleep'
          ? 'settings.devices.wol.sleepSent'
          : action === 'restart'
            ? 'settings.devices.wol.restartSent'
            : 'settings.devices.wol.shutdownSent';
      const failedKey =
        action === 'sleep'
          ? 'settings.devices.wol.sleepFailed'
          : action === 'restart'
            ? 'settings.devices.wol.restartFailed'
            : 'settings.devices.wol.shutdownFailed';
      try {
        const res = await remotePowerDevice(deviceId, action);
        if (!mountedRef.current) return;
        if (res.ok) {
          toast.success(t(sentKey, { name: deviceName }));
        } else if (res.errorCode === 'WOL_POWER_CONTROL_DISABLED') {
          toast.error(t('settings.devices.wol.powerDisabled', { name: deviceName }));
        } else if (res.errorCode === 'WOL_PROXY_UPDATE_REQUIRED' || res.errorCode === 'WOL_INVALID_PARAMS') {
          toast.error(t('settings.devices.wol.powerUpdateRequired', { name: deviceName }));
        } else if (res.errorCode === 'WOL_RATE_LIMITED') {
          toast.error(t('settings.devices.wol.rateLimited'));
        } else {
          toast.error(t(failedKey, { name: deviceName }));
        }
      } catch {
        if (!mountedRef.current) return;
        toast.error(t(failedKey, { name: deviceName }));
      } finally {
        if (mountedRef.current) {
          setPowerBusyById((prev) => {
            const next = { ...prev };
            delete next[deviceId];
            return next;
          });
        }
      }
    },
    [t],
  );

  const remotePowerEnabledIds = useMemo(
    () => new Set(snapshot?.remotePowerEnabledDeviceIds ?? []),
    [snapshot],
  );

  const remotePowerDisabledIds = useMemo(
    () => new Set(snapshot?.remotePowerDisabledDeviceIds ?? []),
    [snapshot],
  );

  const outdatedProxyIds = useMemo(
    () => new Set(snapshot?.outdatedProxyDeviceIds ?? []),
    [snapshot],
  );

  const remotePowerActionsOf = useCallback(
    (deviceId: string): DeviceLinkWolPowerAction[] =>
      resolveSupportedWolPowerActions(
        remotePowerEnabledIds.has(deviceId),
        snapshot?.remotePowerActionsByDeviceId?.[deviceId],
      ),
    [remotePowerEnabledIds, snapshot],
  );

  const remotePowerUnavailableReasonOf = useCallback(
    (deviceId: string): DesktopRemotePowerUnavailableReason | null => {
      if (remotePowerActionsOf(deviceId).length > 0) return null;
      if (outdatedProxyIds.has(deviceId)) return 'update-required';
      if (remotePowerDisabledIds.has(deviceId)) return 'disabled';
      return null;
    },
    [outdatedProxyIds, remotePowerActionsOf, remotePowerDisabledIds],
  );

  const trustedProxyIds = useMemo(
    () => new Set(snapshot?.trustedProxyDeviceIds ?? []),
    [snapshot],
  );

  const setTrustedProxy = useCallback(
    async (deviceId: string, trusted: boolean) => {
      const api = window.electronAPI?.deviceLink?.setWolTrustedProxy;
      if (!api) return;
      try {
        const res = await api(deviceId, trusted);
        if (!mountedRef.current) return;
        setSnapshot((prev) =>
          prev
            ? { ...prev, trustedProxyDeviceIds: res.trustedProxyDeviceIds }
            : {
                offlineTargets: {},
                remotePowerEnabledDeviceIds: [],
                outdatedProxyDeviceIds: [],
                trustedProxyDeviceIds: res.trustedProxyDeviceIds,
              },
        );
      } catch {
        if (!mountedRef.current) return;
        toast.error(t('settings.devices.wol.trustedProxyFailed'));
      }
    },
    [t],
  );

  const offlineTargetOf = useCallback(
    (deviceId: string): DeviceLinkWolOfflineTargetView | null =>
      snapshot?.offlineTargets[deviceId] ?? null,
    [snapshot],
  );

  return {
    offlineTargetOf,
    remotePowerEnabledIds,
    remotePowerActionsOf,
    remotePowerUnavailableReasonOf,
    trustedProxyIds,
    outdatedProxyIds,
    wakePhaseById,
    wakeFailedIds,
    powerBusyById,
    refresh,
    refreshIfStale,
    setTrustedProxy,
    wake,
    remotePower,
  };
}
