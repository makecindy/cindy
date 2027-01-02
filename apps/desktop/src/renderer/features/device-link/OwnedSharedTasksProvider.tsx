import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { isScopedPeer, startSharedTaskListPoller, type SharedTaskOwnedItem } from '@cindy/device-link';
import { useAuth } from '@/contexts/AuthContext';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { useIsSecondaryWindowWaitingForAssignment } from '@/lib/secondaryWindow';
import { OwnedSharedTasksContext, publishOwnedSharedTasks } from './ownedSharedTasks';
import { revokedDevicesStore } from './revokedDevicesStore';
import { useRemoteConnectionV2 } from '@/features/remote-connection-v2/useRemoteConnectionV2';
import { isSharedTaskVaultUnreadableError, SHARED_TASK_VAULT_UNREADABLE_RETRY_MS } from './sharedTaskVaultRetry';
import { useDeviceLinkDeviceList } from './useDeviceLinkDeviceList';
import {
  clearAllSharedTaskRemoteDisabled,
  clearSharedTaskHostRemoteDisabled,
  excludeClosedOwnedShares,
  filterVisibleSharedTasks,
  subscribeOwnedShareClosure,
  handleSharedTaskHostPresence,
  subscribeSharedTaskPeerRecovery,
} from './sharedTaskVisibility';

const EMPTY_TASKS: readonly SharedTaskOwnedItem[] = [];

export function OwnedSharedTasksProvider({ children }: { children: ReactNode }) {
  const { isAuthenticated, dataOwnerId } = useAuth();
  const generation = getDataOwnerGeneration().generation;
  const waitingForAssignment = useIsSecondaryWindowWaitingForAssignment();
  const devices = useDeviceLinkDeviceList();
  const devicesRef = useRef(devices);
  devicesRef.current = devices;
  const sharingVaultUnreadable = useRemoteConnectionV2().localCredentialsUnreadable?.sharingVault === true;
  const sharingVaultUnreadableRef = useRef(sharingVaultUnreadable);
  sharingVaultUnreadableRef.current = sharingVaultUnreadable;
  const vaultRetryRef = useRef<{
    owner: ReturnType<typeof getDataOwnerGeneration>;
    retryAt: number;
  } | null>(null);
  const wasSharingVaultUnreadableRef = useRef(sharingVaultUnreadable);
  const pollerRefreshRef = useRef<(() => void) | null>(null);
  const prevControllableRef = useRef<Map<string, boolean>>(new Map());
  const [snapshot, setSnapshot] = useState<{ owner: ReturnType<typeof getDataOwnerGeneration>; tasks: SharedTaskOwnedItem[] }>();
  useEffect(() => {
    const prev = prevControllableRef.current;
    const next = new Map<string, boolean>();
    let recovered = false;
    for (const device of devices ?? []) {
      const controllable = device.online && device.remoteControlEnabled && device.controlEnabled;
      next.set(device.deviceId, controllable);
      if (controllable && prev.get(device.deviceId) === false) {
        clearSharedTaskHostRemoteDisabled(device.deviceId);
        recovered = true;
      }
    }
    prevControllableRef.current = next;
    if (recovered) pollerRefreshRef.current?.();
  }, [devices]);
  useEffect(() => {
    let disposed = false;
    const owner = getDataOwnerGeneration();
    setSnapshot(undefined);
    if (!isAuthenticated || waitingForAssignment) return;
    const vaultRetry = {
      owner,
      retryAt: sharingVaultUnreadableRef.current
        ? Date.now() + SHARED_TASK_VAULT_UNREADABLE_RETRY_MS
        : 0,
    };
    vaultRetryRef.current = vaultRetry;
    let bypassNextPoll = false;
    const current = () => !disposed && isDataOwnerGenerationCurrent(owner);
    const poll = async ({ fresh }: { fresh: boolean }): Promise<number | null> => {
      if (!current()) return null;
      if (Date.now() < vaultRetry.retryAt) return null;
      const bypassRemoteDisabledCooldown = bypassNextPoll;
      bypassNextPoll = false;
      try {
        const items = await window.electronAPI.sharedTask.account({
          action: 'owned',
          ...(fresh ? { fresh: true } : {}),
        }) as SharedTaskOwnedItem[];
        if (!current()) return null;
        vaultRetry.retryAt = 0;
        const visible = await filterVisibleSharedTasks(items, current, {
          bypassRemoteDisabledCooldown,
          devices: devicesRef.current,
        });
        if (current()) setSnapshot({ owner, tasks: excludeClosedOwnedShares(visible) });
        return items.length;
      } catch (error) {
        if (!current()) return null;
        if (sharingVaultUnreadableRef.current && isSharedTaskVaultUnreadableError(error)) {
          vaultRetry.retryAt = Date.now() + SHARED_TASK_VAULT_UNREADABLE_RETRY_MS;
        }
        return null;
      }
    };
    const poller = startSharedTaskListPoller({ poll, isVisible: () => document.visibilityState !== 'hidden' });
    pollerRefreshRef.current = () => poller.refresh();
    const visibilityChanged = () => poller.visibilityChanged();
    const refreshOwnedChanged = () => {
      bypassNextPoll = true;
      clearAllSharedTaskRemoteDisabled();
      poller.refresh();
    };
    window.addEventListener('cindy:shared-task-owned-changed', refreshOwnedChanged);
    document.addEventListener('visibilitychange', visibilityChanged);
    const offClosure = subscribeOwnedShareClosure(() => {
      if (!current()) return;
      setSnapshot(previous => previous && { ...previous, tasks: excludeClosedOwnedShares(previous.tasks) });
      poller.refresh();
    });
    const offRecovery = subscribeSharedTaskPeerRecovery(() => {
      if (current()) poller.refresh();
    });
    const offPresence = window.electronAPI.deviceLink.onPresenceChanged?.((snap) => {
      if (current()) handleSharedTaskHostPresence(snap);
    });
    const offStatus = window.electronAPI.deviceLink.onStatusChanged?.((state) => {
      if (current() && state.status === 'online') {
        clearAllSharedTaskRemoteDisabled();
        poller.refresh();
      }
    });
    const offPeerReopened = window.electronAPI.deviceLink.onPeerLinkReopened?.(({ deviceId }) => {
      if (current() && !isScopedPeer(deviceId)) clearSharedTaskHostRemoteDisabled(deviceId);
    });
    const offControlTarget = window.electronAPI.deviceLink.onControlTargetChanged?.(() => {
      if (!current()) return;
      clearAllSharedTaskRemoteDisabled();
      poller.refresh();
    });
    let prevRevoked = revokedDevicesStore.getSnapshot();
    const offRevoked = revokedDevicesStore.subscribe(() => {
      const nextRevoked = revokedDevicesStore.getSnapshot();
      let unrevoked = false;
      for (const id of prevRevoked) {
        if (!nextRevoked.has(id)) {
          clearSharedTaskHostRemoteDisabled(id);
          unrevoked = true;
        }
      }
      prevRevoked = nextRevoked;
      if (unrevoked && current()) poller.refresh();
    });
    return () => {
      disposed = true;
      if (vaultRetryRef.current === vaultRetry) vaultRetryRef.current = null;
      pollerRefreshRef.current = null;
      poller.dispose();
      window.removeEventListener('cindy:shared-task-owned-changed', refreshOwnedChanged);
      document.removeEventListener('visibilitychange', visibilityChanged);
      offClosure();
      offRecovery();
      offPresence?.();
      offStatus?.();
      offPeerReopened?.();
      offControlTarget?.();
      offRevoked();
    };
  }, [isAuthenticated, dataOwnerId, generation, waitingForAssignment]);
  useEffect(() => {
    const retry = vaultRetryRef.current;
    if (sharingVaultUnreadable) {
      wasSharingVaultUnreadableRef.current = true;
      if (retry && isDataOwnerGenerationCurrent(retry.owner)) {
        retry.retryAt = Math.max(
          retry.retryAt,
          Date.now() + SHARED_TASK_VAULT_UNREADABLE_RETRY_MS,
        );
      }
      return;
    }
    const wasUnreadable = wasSharingVaultUnreadableRef.current;
    wasSharingVaultUnreadableRef.current = false;
    if (!wasUnreadable) return;
    if (retry && isDataOwnerGenerationCurrent(retry.owner)) {
      retry.retryAt = 0;
      pollerRefreshRef.current?.();
    }
  }, [sharingVaultUnreadable]);
  const owned = isAuthenticated && !waitingForAssignment && snapshot?.tasks.length && isDataOwnerGenerationCurrent(snapshot.owner)
    ? snapshot.tasks : EMPTY_TASKS;
  const confirmed = owned === EMPTY_TASKS ? null : snapshot ?? null;
  useLayoutEffect(() => {
    publishOwnedSharedTasks(confirmed);
    return () => publishOwnedSharedTasks(null);
  }, [confirmed]);
  return <OwnedSharedTasksContext.Provider value={owned}>{children}</OwnedSharedTasksContext.Provider>;
}
