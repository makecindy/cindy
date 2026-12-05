/**
 * useDeviceWol —— Desktop 设备列表 / 详情抽屉的同局域网 WOL 远程唤醒与可选远程休眠状态层。
 *
 * - 不设轮询定时器：仅在设备列表变化且存在离线/在线电脑时按需拉一次快照；
 * - 唤醒后进入 waiting 状态，目标设备通过 presence 上线后自动清除，最长等待 60 秒；
 * - 旧代理端返回 WOL_PROXY_UPDATE_REQUIRED 时明确提示升级代理端 Cindy。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';

import { toast } from '@/lib/toast';
import type {
  DeviceLinkDeviceView,
  DeviceLinkWolOfflineTargetView,
  DeviceLinkWolStatusSnapshot,
} from '../../../shared/deviceLinkIpc';

export type DesktopWolWakePhase = 'idle' | 'waking' | 'waiting';

const WAKE_WAITING_TIMEOUT_MS = 60_000;
const FOCUS_REFRESH_THROTTLE_MS = 3_000;

export function useDeviceWol(
  devices: readonly DeviceLinkDeviceView[] | null,
  selectedDeviceId?: string | null,
) {
  const { t } = useTranslation();
  const [snapshot, setSnapshot] = useState<DeviceLinkWolStatusSnapshot | null>(null);
  const [wakePhaseById, setWakePhaseById] = useState<Record<string, DesktopWolWakePhase>>({});
  const [powerBusyById, setPowerBusyById] = useState<Record<string, boolean>>({});
  const waitTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const lastFetchedAtRef = useRef(0);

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

  // Clear waiting phase as soon as a woken device comes back online.
  useEffect(() => {
    if (!devices) return;
    const onlineIds = new Set(devices.filter((d) => d.online).map((d) => d.deviceId));
    setWakePhaseById((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const [id, phase] of Object.entries(prev)) {
        if (phase === 'waiting' && onlineIds.has(id)) {
          delete next[id];
          const timer = waitTimersRef.current.get(id);
          if (timer) {
            clearTimeout(timer);
            waitTimersRef.current.delete(id);
          }
          changed = true;
        }
      }
      return changed ? next : prev;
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
        // Keep previous snapshot on transient failures.
      });
  }, [deviceKey]);

  useEffect(() => {
    refresh();
  }, [refresh, selectedDeviceId]);

  // Re-probe when the user switches back to this window (e.g. after toggling remote power
  // on the target computer), throttled to avoid redundant IPC calls.
  useEffect(() => {
    if (!deviceKey) return;
    const onFocus = () => {
      if (Date.now() - lastFetchedAtRef.current >= FOCUS_REFRESH_THROTTLE_MS) {
        refresh();
      }
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
    };
  }, [deviceKey, refresh]);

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
      setWakePhaseById((prev) => ({ ...prev, [deviceId]: 'waking' }));
      try {
        const res = await wakeDevice(deviceId);
        if (!mountedRef.current) return;
        if (res.ok) {
          if (res.alreadyOnline) {
            setWakePhaseById((prev) => {
              const next = { ...prev };
              delete next[deviceId];
              return next;
            });
            toast.info(t('settings.devices.wol.alreadyOnline', { name: deviceName }));
            return;
          }
          setWakePhaseById((prev) => ({ ...prev, [deviceId]: 'waiting' }));
          toast.success(t('settings.devices.wol.sent', { name: deviceName }));
          const timer = setTimeout(() => {
            waitTimersRef.current.delete(deviceId);
            if (!mountedRef.current) return;
            setWakePhaseById((prev) => {
              if (prev[deviceId] !== 'waiting') return prev;
              const next = { ...prev };
              delete next[deviceId];
              return next;
            });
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
          toast.error(t('settings.devices.wol.failed', { name: deviceName }));
        }
      } catch {
        if (!mountedRef.current) return;
        setWakePhaseById((prev) => {
          const next = { ...prev };
          delete next[deviceId];
          return next;
        });
        toast.error(t('settings.devices.wol.failed', { name: deviceName }));
      }
    },
    [clearWaitTimer, t],
  );

  const remoteSleep = useCallback(
    async (deviceId: string, deviceName: string) => {
      const remotePowerDevice = window.electronAPI?.deviceLink?.remotePowerDevice;
      if (!remotePowerDevice) return;
      setPowerBusyById((prev) => ({ ...prev, [deviceId]: true }));
      try {
        const res = await remotePowerDevice(deviceId, 'sleep');
        if (!mountedRef.current) return;
        if (res.ok) {
          toast.success(t('settings.devices.wol.sleepSent', { name: deviceName }));
        } else if (res.errorCode === 'WOL_POWER_CONTROL_DISABLED') {
          toast.error(t('settings.devices.wol.sleepDisabled', { name: deviceName }));
        } else if (res.errorCode === 'WOL_PROXY_UPDATE_REQUIRED') {
          toast.error(t('settings.devices.wol.proxyUpdateRequired'));
        } else if (res.errorCode === 'WOL_RATE_LIMITED') {
          toast.error(t('settings.devices.wol.rateLimited'));
        } else {
          toast.error(t('settings.devices.wol.sleepFailed', { name: deviceName }));
        }
      } catch {
        if (!mountedRef.current) return;
        toast.error(t('settings.devices.wol.sleepFailed', { name: deviceName }));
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
    trustedProxyIds,
    wakePhaseById,
    powerBusyById,
    refresh,
    setTrustedProxy,
    wake,
    remoteSleep,
  };
}
