import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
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
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from './selfHostedRelayRouting';
import { getMobileAgentNetPreferences, mobileAgentNetRequiresEncryption } from './agentNetPreferences';
import {
  forgetMobileDeviceCustomIcon,
  recordMobileDeviceIconMetadata,
} from './mobileDeviceIconStore';

type ApiFetch = <T>(path: string, options: ApiFetchOptions) => Promise<T>;
const DEVICE_TIMEOUT_MS = 8_000;
const REJECTED_DELETE_REFRESH_TIMEOUT_MS = 5_000;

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

const EMPTY_DEVICES: DeviceView[] = [];

export function useDeviceManagement(accountFetch: ApiFetch, focused: boolean, view: 'directory' | 'management' = 'directory') {
  const isVisualMock = view === 'management' && MOBILE_VISUAL_MOCK_ENABLED;
  const apiFetch = isVisualMock ? fetchMockManagement : accountFetch;
  const relayGeneration = useSyncExternalStore(
    subscribeSelfHostedRelayRoute,
    getSelfHostedRelayRouteGeneration,
    getSelfHostedRelayRouteGeneration,
  );
  const scopeKey = `${relayGeneration}`;
  const readInitialDevices = (): DeviceView[] => {
    const cached = isVisualMock ? null : getCachedDeviceDirectory();
    return cached ? reconcileListedDevices([...cached], []) : [];
  };
  const [devicesState, setDevicesState] = useState<{ scopeKey: string; devices: DeviceView[] }>(() => ({
    scopeKey,
    devices: readInitialDevices(),
  }));
  const [loadingState, setLoadingState] = useState<{ scopeKey: string; loading: boolean }>(() => ({
    scopeKey,
    loading: true,
  }));
  const [loadedState, setLoadedState] = useState<{ scopeKey: string; loaded: boolean }>(() => ({
    scopeKey,
    loaded: devicesState.devices.length > 0,
  }));
  const [errorState, setErrorState] = useState<{ scopeKey: string; error: string | null }>(() => ({
    scopeKey,
    error: null,
  }));
  const devices = devicesState.scopeKey === scopeKey ? devicesState.devices : EMPTY_DEVICES;
  const loading = loadingState.scopeKey === scopeKey ? loadingState.loading : true;
  const loaded = loadedState.scopeKey === scopeKey ? loadedState.loaded : false;
  const error = errorState.scopeKey === scopeKey ? errorState.error : null;
  const setDevices = useCallback(
    (next: DeviceView[] | ((current: DeviceView[]) => DeviceView[])) => {
      setDevicesState((prev) => {
        const current = prev.scopeKey === scopeKey ? prev.devices : EMPTY_DEVICES;
        return {
          scopeKey,
          devices: typeof next === 'function' ? next(current) : next,
        };
      });
    },
    [scopeKey],
  );
  const setLoading = useCallback(
    (next: boolean) => setLoadingState({ scopeKey, loading: next }),
    [scopeKey],
  );
  const setLoaded = useCallback(
    (next: boolean) => setLoadedState({ scopeKey, loaded: next }),
    [scopeKey],
  );
  const setError = useCallback(
    (next: string | null) => setErrorState({ scopeKey, error: next }),
    [scopeKey],
  );
  const [renameTargetState, setRenameTargetState] = useState<{ scopeKey: string; target: DeviceView | null }>({
    scopeKey,
    target: null,
  });
  const [renameDraft, setRenameDraft] = useState('');
  const [renameSaving, setRenameSaving] = useState(false);
  const [renameError, setRenameError] = useState<Error | null>(null);
  const [deleteTargetState, setDeleteTargetState] = useState<{ scopeKey: string; target: DeviceView | null }>({
    scopeKey,
    target: null,
  });
  const [deleteSaving, setDeleteSaving] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const renameTarget = renameTargetState.scopeKey === scopeKey ? renameTargetState.target : null;
  const deleteTarget = deleteTargetState.scopeKey === scopeKey ? deleteTargetState.target : null;
  const setRenameTarget = useCallback(
    (target: DeviceView | null) => setRenameTargetState({ scopeKey, target }),
    [scopeKey],
  );
  const setDeleteTarget = useCallback(
    (target: DeviceView | null) => setDeleteTargetState({ scopeKey, target }),
    [scopeKey],
  );
  const devicesRef = useRef<DeviceView[]>(devices);
  devicesRef.current = devices;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const savingRef = useRef(false);
  const editingRef = useRef(false);
  editingRef.current = renameTarget !== null || deleteTarget !== null;
  const renameScopeRef = useRef<number | null>(null);
  const deleteScopeRef = useRef<number | null>(null);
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
  const lifetimeRef = useRef({ active: true, owner: getMobileAuthOwner(), relayGeneration });
  const prevScopeKeyRef = useRef(scopeKey);
  useEffect(() => {
    const scopeChanged = prevScopeKeyRef.current !== scopeKey;
    prevScopeKeyRef.current = scopeKey;
    const lifetime = { active: true, owner: getMobileAuthOwner(), relayGeneration };
    lifetimeRef.current = lifetime;
    if (scopeChanged) {
      const cached = isVisualMock ? null : getCachedDeviceDirectory();
      const nextDevices = cached ? reconcileListedDevices([...cached], []) : [];
      devicesRef.current = nextDevices;
      savingRef.current = false;
      editingRef.current = false;
      renameScopeRef.current = null;
      deleteScopeRef.current = null;
      setDevicesState({ scopeKey, devices: nextDevices });
      setLoadingState({ scopeKey, loading: true });
      setLoadedState({ scopeKey, loaded: nextDevices.length > 0 });
      setErrorState({ scopeKey, error: null });
      setRenameTargetState({ scopeKey, target: null });
      setRenameDraft('');
      setRenameSaving(false);
      setRenameError(null);
      setDeleteTargetState({ scopeKey, target: null });
      setDeleteSaving(false);
      setDeleteError(null);
    }
    return () => {
      lifetime.active = false;
      requestSeqRef.current += 1;
      settleRefreshWaiters(null);
    };
  }, [isVisualMock, relayGeneration, scopeKey, settleRefreshWaiters]);

  const loadDevices = useCallback((): Promise<DeviceView[] | null> => {
    const lifetime = lifetimeRef.current;
    const owner = lifetime.owner;
    if (
      !lifetime.active ||
      !focusedRef.current ||
      savingRef.current ||
      editingRef.current ||
      owner.switching ||
      lifetime.relayGeneration !== relayGeneration ||
      !isMobileAuthOwnerCurrent(owner) ||
      getSelfHostedRelayRouteGeneration() !== relayGeneration
    ) {
      return Promise.resolve(null);
    }
    const seq = ++requestSeqRef.current;
    const isCurrent = () =>
      lifetime.active &&
      focusedRef.current &&
      requestSeqRef.current === seq &&
      isMobileAuthOwnerCurrent(owner) &&
      getSelfHostedRelayRouteGeneration() === relayGeneration;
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
          setError(formatRemoteError(cause));
          setLoading(false);
          settleRefreshWaiters(null);
        })
        .finally(() => {
          if (requestSeqRef.current === seq && !isCurrent()) {
            settleRefreshWaiters(null);
          }
        });
    });
  }, [apiFetch, isVisualMock, relayGeneration, setDevices, setError, setLoaded, setLoading, settleRefreshWaiters]);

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
  }, [focused, loadDevices, scopeKey, settleRefreshWaiters]);

  const refresh = loadDevices;

  const openRename = useCallback(
    (device: DeviceView) => {
      if (loading || savingRef.current || deleteTarget) return;
      renameScopeRef.current = relayGeneration;
      setRenameTarget(device);
      setRenameDraft(device.name);
      setRenameError(null);
    },
    [loading, deleteTarget, relayGeneration],
  );

  const closeRename = useCallback(() => {
    if (!savingRef.current) {
      renameScopeRef.current = null;
      setRenameTarget(null);
    }
  }, []);

  const confirmRename = useCallback(
    async (draft?: string) => {
      const target = renameTarget;
      const name = (draft ?? renameDraft).trim();
      const lifetime = lifetimeRef.current;
      const owner = lifetime.owner;
      const openedRelayGeneration = renameScopeRef.current;
      const isCurrent = () =>
        lifetime.active &&
        openedRelayGeneration === relayGeneration &&
        lifetime.relayGeneration === relayGeneration &&
        isMobileAuthOwnerCurrent(owner) &&
        getSelfHostedRelayRouteGeneration() === relayGeneration;
      if (!isCurrent() || !target || !name || savingRef.current) return;
      if (name === target.name.trim()) {
        setRenameTarget(null);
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
        renameScopeRef.current = null;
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
    [apiFetch, isVisualMock, relayGeneration, renameDraft, renameTarget, setDevices],
  );

  const openDelete = useCallback(
    (device: DeviceView) => {
      if (loading || savingRef.current || renameTarget) return;
      deleteScopeRef.current = relayGeneration;
      setDeleteError(null);
      setDeleteTarget(device);
    },
    [loading, relayGeneration, renameTarget],
  );

  const closeDelete = useCallback(() => {
    if (!savingRef.current) {
      deleteScopeRef.current = null;
      setDeleteTarget(null);
    }
  }, []);

  const confirmDelete = useCallback(async () => {
    const target = deleteTarget;
    const lifetime = lifetimeRef.current;
    const owner = lifetime.owner;
    const route = relayGeneration;
    const openedRelayGeneration = deleteScopeRef.current;
    const isCurrent = () =>
      lifetime.active &&
      openedRelayGeneration === route &&
      lifetime.relayGeneration === route &&
      isMobileAuthOwnerCurrent(owner) &&
      getSelfHostedRelayRouteGeneration() === route;
    if (!isCurrent() || !target || savingRef.current) return false;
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
      if (!isVisualMock) {
        removeCachedDeviceDirectoryEntry(owner, route, target.deviceId);
      }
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
      deleteScopeRef.current = null;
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
      if (isCurrent()) {
        savingRef.current = false;
        setDeleteSaving(false);
      }
    }
  }, [apiFetch, deleteTarget, isVisualMock, relayGeneration, setDevices]);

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
