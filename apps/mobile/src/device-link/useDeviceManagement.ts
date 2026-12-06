import { useCallback, useEffect, useRef, useState } from 'react';
import type { DeviceView } from '@cindy/device-link';
import type { ApiFetchOptions } from '@/api/client';
import { DEVICE_LINK_API_BASE_URL, MOBILE_VISUAL_MOCK_ENABLED } from '@/config/env';
import { formatRemoteError } from '@/device-link/remoteStatus';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { i18n } from '@/i18n';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
} from '@/auth/authOwnerGeneration';
import {
  hydrateDeviceIdentityCache,
  normalizeDeviceDisplayName,
  reconcileDeviceIdentities,
} from './deviceIdentityStore';
import { MAX_DEVICE_NAME_LENGTH } from './deviceName';
import { getActiveSelfHostedRelay, getSelfHostedRelayRouteGeneration } from './selfHostedRelayRouting';
import { getMobileAgentNetPreferences, mobileAgentNetRequiresEncryption } from './agentNetPreferences';
import {
  forgetMobileDeviceCustomIcon,
  recordMobileDeviceIconMetadata,
} from './mobileDeviceIconStore';

type ApiFetch = <T>(path: string, options: ApiFetchOptions) => Promise<T>;
const DEVICE_TIMEOUT_MS = 8_000;
const REJECTED_DELETE_REFRESH_TIMEOUT_MS = 5_000;

function reconcileListedDevices(incoming: DeviceView[], current: DeviceView[]) {
  // Prefer home's latest valid identities, falling back to this account's
  // last successful view. No extra persistent cache is needed.
  const known = [...current, ...remoteSessionStore.getDeviceIdentity()];
  const cache = hydrateDeviceIdentityCache({
    names: Object.fromEntries(
      known
        .filter((item) => normalizeDeviceDisplayName(item.name))
        .map((item) => [item.deviceId, item.name]),
    ),
    order: Object.fromEntries(
      known.map((item, index) => [item.deviceId, index]),
    ),
  });
  return reconcileDeviceIdentities(incoming, cache).devices;
}

async function fetchMockManagement<T>(path: string, options: ApiFetchOptions): Promise<T> {
  const { visualMockApiFetch } = await import('@/debug/visualMock');
  return visualMockApiFetch<T>(path, options, true);
}

/** The screen is keyed by accountGeneration so a previous account never shares this state. */
export function useDeviceManagement(accountFetch: ApiFetch, focused: boolean, view: 'directory' | 'management' = 'directory') {
  const apiFetch = view === 'management' && MOBILE_VISUAL_MOCK_ENABLED ? fetchMockManagement : accountFetch;
  const [devices, setDevices] = useState<DeviceView[]>([]);
  const [loading, setLoading] = useState(true);
  // True once this screen has read the list from the server; until then `devices` is only the empty initial list.
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<DeviceView | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameSaving, setRenameSaving] = useState(false);
  const [renameError, setRenameError] = useState<Error | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeviceView | null>(null);
  const [deleteSaving, setDeleteSaving] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const devicesRef = useRef<DeviceView[]>(devices);
  devicesRef.current = devices;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const savingRef = useRef(false);
  const editingRef = useRef(false);
  editingRef.current = renameTarget !== null || deleteTarget !== null;
  const requestSeqRef = useRef(0);
  const refreshWaitersRef = useRef<Set<(devices: DeviceView[] | null) => void>>(
    new Set(),
  );
  const settleRefreshWaiters = useCallback((result: DeviceView[] | null) => {
    if (refreshWaitersRef.current.size === 0) return;
    const waiters = [...refreshWaitersRef.current];
    refreshWaitersRef.current.clear();
    for (const resolve of waiters) resolve(result);
  }, []);
  const lifetimeRef = useRef({ active: true, owner: getMobileAuthOwner() });
  useEffect(() => {
    const lifetime = { active: true, owner: lifetimeRef.current.owner };
    lifetimeRef.current = lifetime;
    return () => {
      lifetime.active = false;
      requestSeqRef.current += 1;
      settleRefreshWaiters(null);
    };
  }, [settleRefreshWaiters]);

  const loadDevices = useCallback((): Promise<DeviceView[] | null> => {
    const lifetime = lifetimeRef.current;
    const owner = lifetime.owner;
    if (
      !lifetime.active ||
      !focusedRef.current ||
      savingRef.current ||
      editingRef.current ||
      !isMobileAuthOwnerCurrent(owner)
    ) {
      return Promise.resolve(null);
    }
    const seq = ++requestSeqRef.current;
    const isCurrent = () =>
      lifetime.active &&
      focusedRef.current &&
      requestSeqRef.current === seq &&
      isMobileAuthOwnerCurrent(owner);
    setLoading(true);
    setError(null);
    return new Promise<DeviceView[] | null>((resolve) => {
      refreshWaitersRef.current.add(resolve);
      void apiFetch<{ devices: DeviceView[] }>('/api/device-link/devices', {
        baseUrl: DEVICE_LINK_API_BASE_URL,
        timeoutMs: DEVICE_TIMEOUT_MS,
      })
        .then((result) => {
          if (!isCurrent()) return;
          const next = reconcileListedDevices(result.devices, devicesRef.current);
          devicesRef.current = next;
          recordMobileDeviceIconMetadata(next);
          setDevices(next);
          setLoaded(true);
          setLoading(false);
          settleRefreshWaiters(next);
        })
        .catch((cause) => {
          // Keep the last successful list on transient network errors.
          if (!isCurrent()) return;
          setError(formatRemoteError(cause));
          setLoading(false);
          settleRefreshWaiters(null);
        })
        .finally(() => {
          // If this was still the latest request when owner/focus/unmount invalidated it,
          // release any awaiting pull-to-refresh indicator cleanly.
          if (requestSeqRef.current === seq && !isCurrent()) {
            settleRefreshWaiters(null);
          }
        });
    });
  }, [apiFetch, settleRefreshWaiters]);

  useEffect(() => {
    // Closing an editor must preserve scroll position and keep the next action
    // immediately available. Refresh only on focus or an explicit retry.
    if (!focused) {
      requestSeqRef.current += 1;
      settleRefreshWaiters(null);
      return;
    }
    if (editingRef.current) return;
    void loadDevices();
    return () => {
      requestSeqRef.current += 1;
      settleRefreshWaiters(null);
    };
  }, [focused, loadDevices, settleRefreshWaiters]);

  const refresh = loadDevices;

  const openRename = useCallback(
    (device: DeviceView) => {
      // Do not race a pending list snapshot or another rename.
      if (loading || savingRef.current || deleteTarget) return;
      setRenameTarget(device);
      setRenameDraft(device.name);
      setRenameError(null);
    },
    [loading, deleteTarget],
  );

  const closeRename = useCallback(() => {
    if (!savingRef.current) setRenameTarget(null);
  }, []);

  const confirmRename = useCallback(
    async (draft?: string) => {
      const target = renameTarget;
      const name = (draft ?? renameDraft).trim();
      const lifetime = lifetimeRef.current;
      const owner = lifetime.owner;
      const isCurrent = () =>
        lifetime.active && isMobileAuthOwnerCurrent(owner);
      if (!isCurrent() || !target || !name || savingRef.current) return;
      if (name === target.name.trim()) {
        setRenameTarget(null);
        return;
      }
      if (name.length > MAX_DEVICE_NAME_LENGTH) {
        setRenameDraft(name);
        // A fresh error also reopens the native prompt after repeated invalid submissions.
        setRenameError(
          new Error(
            i18n.t('devices.management.nameTooLong', {
              limit: MAX_DEVICE_NAME_LENGTH,
            }),
          ),
        );
        return;
      }
      savingRef.current = true;
      setRenameSaving(true);
      setRenameError(null);
      try {
        const result = await apiFetch<{ deviceId: string; name: string }>(
          `/api/device-link/devices/${encodeURIComponent(target.deviceId)}`,
          {
            baseUrl: DEVICE_LINK_API_BASE_URL,
            body: { name },
            method: 'PATCH',
            timeoutMs: DEVICE_TIMEOUT_MS,
          },
        );
        if (!isCurrent()) return;
        setDevices((current) =>
          current.map((device) =>
            device.deviceId === target.deviceId
              ? { ...device, name: result.name }
              : device,
          ),
        );
        remoteSessionStore.renameDevice(target.deviceId, result.name);
        remoteSessionStore.setDeviceIdentity(
          remoteSessionStore
            .getDeviceIdentity()
            .map((item) =>
              item.deviceId === target.deviceId
                ? { ...item, name: result.name }
                : item,
            ),
        );
        setRenameTarget(null);
      } catch (cause) {
        if (isCurrent()) setRenameError(new Error(formatRemoteError(cause)));
      } finally {
        if (isCurrent()) {
          savingRef.current = false;
          setRenameSaving(false);
        }
      }
    },
    [apiFetch, renameDraft, renameTarget],
  );

  const openDelete = useCallback(
    (device: DeviceView) => {
      if (loading || savingRef.current || renameTarget) return;
      setDeleteError(null);
      setDeleteTarget(device);
    },
    [loading, renameTarget],
  );

  const closeDelete = useCallback(() => {
    if (!savingRef.current) setDeleteTarget(null);
  }, []);

  const confirmDelete = useCallback(async () => {
    const target = deleteTarget;
    const lifetime = lifetimeRef.current;
    const owner = lifetime.owner;
    const isCurrent = () => lifetime.active && isMobileAuthOwnerCurrent(owner);
    if (!isCurrent() || !target || savingRef.current) return false;
    const route = getSelfHostedRelayRouteGeneration();
    const agentNetGeneration = getMobileAgentNetPreferences().generation;
    const accountDirectory = getActiveSelfHostedRelay() === null && !mobileAgentNetRequiresEncryption();
    savingRef.current = true;
    setDeleteSaving(true);
    setDeleteError(null);
    try {
      const result = await apiFetch<{ deviceId: string; deleted: boolean }>(
        `/api/device-link/devices/${encodeURIComponent(target.deviceId)}`,
        {
          baseUrl: DEVICE_LINK_API_BASE_URL,
          method: 'DELETE',
          timeoutMs: DEVICE_TIMEOUT_MS,
        },
      );
      if (!isCurrent()) return false;
      if (!result.deleted)
        throw new Error(i18n.t('devices.management.deleteFailed'));
      setDevices((current) =>
        current.filter((device) => device.deviceId !== target.deviceId),
      );
      remoteSessionStore.removeDevice(target.deviceId);
      if (accountDirectory && getSelfHostedRelayRouteGeneration() === route
        && getMobileAgentNetPreferences().generation === agentNetGeneration) {
        remoteSessionStore.removeDeviceFromDirectory(target.deviceId);
      }
      remoteSessionStore.setDeviceIdentity(
        remoteSessionStore
          .getDeviceIdentity()
          .filter((item) => item.deviceId !== target.deviceId),
      );
      revokedDevicesStore.clearRevoked(target.deviceId);
      void forgetMobileDeviceCustomIcon(target.deviceId);
      setDeleteTarget(null);
      return true;
    } catch (cause) {
      if (!isCurrent()) return false;
      if ((cause as { code?: string })?.code !== 'ALREADY_EXISTS') {
        setDeleteError(formatRemoteError(cause));
        return false;
      }
      // A rejection is not proof that the device is online in the list (#7742).
      // The editor/saving guards prevent a competing refresh while this runs.
      let message = i18n.t('devices.management.deleteOnline');
      try {
        const result = await apiFetch<{ devices: DeviceView[] }>(
          '/api/device-link/devices',
          {
            baseUrl: DEVICE_LINK_API_BASE_URL,
            timeoutMs: REJECTED_DELETE_REFRESH_TIMEOUT_MS,
            cache: 'no-store',
            assertCurrent: () => {
              if (!isCurrent()) throw new Error('STALE_DEVICE_MANAGEMENT');
            },
          },
        );
        if (!isCurrent()) return false;
        const listed = result.devices.find(
          (item) => item.deviceId === target.deviceId,
        );
        setDevices((current) =>
          isCurrent()
            ? reconcileListedDevices(result.devices, current)
            : current,
        );
        message = i18n.t(
          !listed
            ? 'devices.management.deleteFailed'
            : listed.online
              ? 'devices.management.deleteOnline'
              : 'devices.management.deleteRejectedWhileOffline',
        );
      } catch {
        // Keep the previous list and the existing rejection message on failure
        // or timeout. Only a confirmed DELETE may clear shared device state.
      }
      if (isCurrent()) setDeleteError(message);
      return false;
    } finally {
      if (isCurrent()) {
        savingRef.current = false;
        setDeleteSaving(false);
      }
    }
  }, [apiFetch, deleteTarget]);

  return {
    devices,
    loading,
    loaded,
    error,
    refresh,
    openRename,
    closeRename,
    confirmRename,
    renameTarget,
    renameDraft,
    setRenameDraft,
    renameSaving,
    renameError,
    deleteTarget,
    deleteSaving,
    deleteError,
    openDelete,
    closeDelete,
    confirmDelete,
  };
}
