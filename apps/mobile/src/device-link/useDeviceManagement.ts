import { useCallback, useEffect, useRef, useState } from 'react';
import type { DeviceView } from '@cindy/device-link';
import type { ApiFetchOptions } from '@/api/client';
import { DEVICE_LINK_API_BASE_URL, MOBILE_VISUAL_MOCK_ENABLED } from '@/config/env';
import { formatRemoteError, isAutoRecoveringRemoteError } from '@/device-link/remoteStatus';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { getHomeDeviceDirectoryScopeKey, removeDeletedHomeDevice } from '@/session/mobileHomeListCache';
import { clearHomeDeviceSelection } from '@/session/homeViewPreferenceStore';
import { i18n } from '@/i18n';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
} from '@/auth/authOwnerGeneration';
import {
  getCachedDeviceDirectory,
  putCachedDeviceDirectory,
  removeCachedDeviceDirectoryEntry,
  renameCachedDeviceDirectoryEntry,
} from './deviceDirectoryCache';
import {
  hydrateDeviceIdentityCache,
  reconcileDeviceIdentities,
} from './deviceIdentityStore';
import { MAX_DEVICE_NAME_LENGTH, normalizeDeviceDisplayName } from './deviceName';
import { getActiveSelfHostedRelay, getSelfHostedRelayRouteGeneration } from './selfHostedRelayRouting';
import { getMobileAgentNetPreferences, mobileAgentNetRequiresEncryption } from './agentNetPreferences';
import {
  forgetMobileDeviceCustomIcon,
  recordMobileDeviceIconMetadata,
} from './mobileDeviceIconStore';

type ApiFetch = <T>(path: string, options: ApiFetchOptions) => Promise<T>;
const DEVICE_TIMEOUT_MS = 8_000;
const REJECTED_DELETE_REFRESH_TIMEOUT_MS = 5_000;

function directoryLoadError(cause: unknown) {
  const message = formatRemoteError(cause);
  if (!isAutoRecoveringRemoteError(cause)) return { transient: false, message };
  return {
    transient: true,
    message: message.includes('REQUEST_TIMEOUT')
      ? i18n.t('apiErrors.requestTimeout')
      : i18n.t('apiErrors.requestFailed'),
  };
}

function reconcileListedDevices(incoming: DeviceView[], current: DeviceView[]) {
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

export function useDeviceManagement(accountFetch: ApiFetch, focused: boolean, view: 'directory' | 'management' = 'directory') {
  const isVisualMock = view === 'management' && MOBILE_VISUAL_MOCK_ENABLED;
  const apiFetch = isVisualMock ? fetchMockManagement : accountFetch;
  const initialCachedDevices = useRef<DeviceView[] | null>(null);
  if (initialCachedDevices.current === null) {
    const cached = isVisualMock ? null : getCachedDeviceDirectory(Date.now(), view === 'management');
    initialCachedDevices.current = cached ? reconcileListedDevices([...cached], []) : [];
  }
  const [devices, setDevices] = useState<DeviceView[]>(initialCachedDevices.current);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(initialCachedDevices.current.length > 0);
  const [loadError, setLoadError] = useState<ReturnType<typeof directoryLoadError> | null>(null);
  const [renameTarget, setRenameTarget] = useState<DeviceView | null>(null);
  const [renameDraft, setRenameDraftValue] = useState('');
  const renameInput = useRef<{ target: DeviceView; text: string } | null>(null);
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
    const relayGeneration = getSelfHostedRelayRouteGeneration();
    const isCurrent = () =>
      lifetime.active &&
      focusedRef.current &&
      requestSeqRef.current === seq &&
      isMobileAuthOwnerCurrent(owner);
    setLoading(true);
    setLoadError(null);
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
          if (!isVisualMock && getSelfHostedRelayRouteGeneration() === relayGeneration) {
            putCachedDeviceDirectory(owner, relayGeneration, next);
          }
          setDevices(next);
          setLoaded(true);
          setLoading(false);
          settleRefreshWaiters(next);
        })
        .catch((cause) => {
          if (!isCurrent()) return;
          setLoadError(directoryLoadError(cause));
          setLoading(false);
          settleRefreshWaiters(null);
        })
        .finally(() => {
          if (requestSeqRef.current === seq && !isCurrent()) {
            settleRefreshWaiters(null);
          }
        });
    });
  }, [apiFetch, settleRefreshWaiters]);

  useEffect(() => {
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
      if (loading || savingRef.current || deleteTarget) return;
      const target = { ...device };
      renameInput.current = { target, text: target.name };
      setRenameTarget(target);
      setRenameDraftValue(target.name);
      setRenameError(null);
    },
    [loading, deleteTarget],
  );

  const setRenameDraft = useCallback(
    (value: string) => {
      const input = renameInput.current;
      if (!input || input.target !== renameTarget || savingRef.current) return;
      input.text = value;
      setRenameDraftValue(value);
    },
    [renameTarget],
  );

  const closeRename = useCallback(() => {
    if (savingRef.current || renameInput.current?.target !== renameTarget) return;
    renameInput.current = null;
    setRenameTarget(null);
  }, [renameTarget]);

  const confirmRename = useCallback(
    async (draft?: string) => {
      const target = renameTarget;
      const input = renameInput.current;
      const lifetime = lifetimeRef.current;
      const owner = lifetime.owner;
      const relayGeneration = getSelfHostedRelayRouteGeneration();
      const isCurrent = () =>
        lifetime.active && isMobileAuthOwnerCurrent(owner);
      if (!isCurrent() || !target || input?.target !== target || savingRef.current) return;
      const name = (draft ?? input.text).trim();
      if (!name) return;
      if (name === target.name.trim()) {
        closeRename();
        return;
      }
      if (name.length > MAX_DEVICE_NAME_LENGTH) {
        setRenameDraft(name);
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
        if (!isVisualMock) {
          renameCachedDeviceDirectoryEntry(owner, relayGeneration, target.deviceId, result.name);
        }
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
        renameInput.current = null;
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
    [apiFetch, closeRename, renameTarget, setRenameDraft],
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
    if (!lifetime.active || !isMobileAuthOwnerCurrent(owner) || !target || savingRef.current) return false;
    const route = getSelfHostedRelayRouteGeneration();
    const agentNetGeneration = getMobileAgentNetPreferences().generation;
    const directoryScopeKey = getHomeDeviceDirectoryScopeKey(owner.accountKey);
    const homeDirectory = !mobileAgentNetRequiresEncryption();
    const accountDirectory = getActiveSelfHostedRelay() === null && homeDirectory;
    const isScopeCurrent = () => isMobileAuthOwnerCurrent(owner)
      && getSelfHostedRelayRouteGeneration() === route;
    const isCurrent = () => lifetime.active && isScopeCurrent();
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
      if (!isScopeCurrent()) return false;
      const isHomeDirectoryCurrent = () => homeDirectory && isScopeCurrent()
        && getMobileAgentNetPreferences().generation === agentNetGeneration;
      const removeFromHomeDirectory = isHomeDirectoryCurrent();
      const removeFromAccountDirectory = accountDirectory && removeFromHomeDirectory;
      if (!lifetime.active && (!removeFromHomeDirectory || !owner.accountId)) return false;
      if (result.deleted !== true || result.deviceId !== target.deviceId)
        throw new Error(i18n.t('devices.management.deleteFailed'));
      if (lifetime.active) {
        setDevices((current) => current.filter((device) => device.deviceId !== target.deviceId));
      }
      if (!isVisualMock) removeCachedDeviceDirectoryEntry(owner, route, target.deviceId);
      remoteSessionStore.removeDevice(target.deviceId);
      if (removeFromAccountDirectory) remoteSessionStore.removeDeviceFromDirectory(target.deviceId);
      let clearHome: Promise<unknown> | undefined;
      if (removeFromHomeDirectory) {
        clearHome = Promise.all([
          removeDeletedHomeDevice(owner.accountId, target.deviceId, directoryScopeKey),
          clearHomeDeviceSelection(owner.accountKey, target.deviceId, isHomeDirectoryCurrent, directoryScopeKey),
        ]);
      }
      remoteSessionStore.setDeviceIdentity(
        remoteSessionStore
          .getDeviceIdentity()
          .filter((item) => item.deviceId !== target.deviceId),
      );
      revokedDevicesStore.clearRevoked(target.deviceId);
      void forgetMobileDeviceCustomIcon(target.deviceId);
      if (clearHome) await clearHome;
      if (!isCurrent()) return false;
      setDeleteTarget(null);
      return true;
    } catch (cause) {
      if (!isCurrent()) return false;
      if ((cause as { code?: string })?.code !== 'ALREADY_EXISTS') {
        setDeleteError(formatRemoteError(cause));
        return false;
      }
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
      }
      if (isCurrent()) setDeleteError(message);
      return false;
    } finally {
      if (lifetime.active && isMobileAuthOwnerCurrent(owner)) {
        savingRef.current = false;
        setDeleteSaving(false);
      }
    }
  }, [apiFetch, deleteTarget]);

  return {
    devices,
    loading,
    loaded,
    error: loadError?.message ?? null,
    transientError: loadError?.transient ?? false,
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
