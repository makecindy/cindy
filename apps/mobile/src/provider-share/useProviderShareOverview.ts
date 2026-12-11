import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { toDeviceListItems } from '@/device-link/devices';
import { useRevokedDevices } from '@/device-link/revokedDevicesStore';

import {
  classifyShareManagementError,
  readOwnedShares,
  type ShareManagementErrorCode,
  type ShareManagementShare,
} from './providerShareManagement';

const READ_CONCURRENCY = 4;

export interface ProviderShareComputer {
  deviceId: string;
  name: string;
  reachable: boolean;
  loading: boolean;
  shares: ShareManagementShare[] | null;
  error: ShareManagementErrorCode | null;
}

export interface ProviderShareOverview {
  computers: ProviderShareComputer[];
  loaded: boolean;
  loading: boolean;
  failed: boolean;
  refresh(): Promise<void>;
}

export function useProviderShareOverview(active: boolean, onlyDeviceId?: string): ProviderShareOverview {
  const { invoke, readDeviceList } = useDeviceLinkActions();
  const revoked = useRevokedDevices();
  const revokedRef = useRef(revoked);
  revokedRef.current = revoked;
  const [computers, setComputers] = useState<ProviderShareComputer[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  const epoch = useRef(0);
  const running = useRef<Promise<void> | null>(null);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => setForeground(state === 'active'));
    return () => subscription.remove();
  }, []);

  const load = useCallback(async () => {
    const round = ++epoch.current;
    const owner = getMobileAuthOwner();
    const current = () => round === epoch.current && isMobileAuthOwnerCurrent(owner);
    setLoading(true);
    try {
      const roster = await readDeviceList();
      if (!current()) return;
      const items = toDeviceListItems(roster.devices, Date.now(), revokedRef.current)
        .filter((item) => !onlyDeviceId || item.device.deviceId === onlyDeviceId);
      setFailed(false);
      setLoaded(true);
      setComputers((previous) => items.map((item) => {
        const before = previous.find((entry) => entry.deviceId === item.device.deviceId);
        return {
          deviceId: item.device.deviceId,
          name: item.device.name,
          reachable: item.canOpen,
          loading: item.canOpen,
          shares: before?.shares ?? null,
          error: null,
        };
      }));
      const queue = items.filter((item) => item.canOpen).map((item) => item.device.deviceId);
      const settle = (deviceId: string, patch: Partial<ProviderShareComputer>) => {
        if (!current()) return;
        setComputers((value) => value.map((entry) => entry.deviceId === deviceId
          ? { ...entry, loading: false, ...patch }
          : entry));
      };
      await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, queue.length) }, async () => {
        for (let deviceId = queue.shift(); deviceId; deviceId = queue.shift()) {
          if (!current()) return;
          try {
            settle(deviceId, { shares: await readOwnedShares(invoke, deviceId), error: null });
          } catch (error) {
            settle(deviceId, { error: classifyShareManagementError(error) });
          }
        }
      }));
    } catch {
      if (current()) {
        setFailed(true);
        setLoaded(true);
      }
    } finally {
      if (current()) setLoading(false);
    }
  }, [invoke, onlyDeviceId, readDeviceList]);

  const refresh = useCallback(() => {
    if (!running.current) {
      const round: Promise<void> = load().finally(() => {
        if (running.current === round) running.current = null;
      });
      running.current = round;
    }
    return running.current;
  }, [load]);

  useEffect(() => {
    if (!active || !foreground) return;
    void refresh();
    return () => {
      epoch.current++;
      running.current = null;
    };
  }, [active, foreground, refresh]);

  return { computers, loaded, loading, failed, refresh };
}
