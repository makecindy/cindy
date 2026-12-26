import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import {
  loadDeviceLinkExistingProjects,
  recentProjectsSnapshot,
  removeDeviceLinkExistingProject,
  type ExistingRemoteProject,
} from '@/components/new-chat/remoteExistingProjects';

export function toDeviceProjectOptions(
  deviceId: string,
  deviceName: string | null,
  rows: readonly ExistingRemoteProject[],
): FolderPickerOption[] {
  return rows.map((row) => ({
    key: `device-link:${deviceId}:${row.path}`,
    path: row.path,
    name: row.name,
    description: row.path,
    missing: row.exists === false,
    remoteDevice: { deviceId, deviceName: deviceName ?? deviceId },
  }));
}

const EMPTY_PATHS: ReadonlySet<string> = new Set<string>();

export type DeviceLinkProjectsStatus = 'idle' | 'loading' | 'ready' | 'error';

export function useDeviceLinkProjects(
  deviceId: string | null,
  deviceName: string | null,
  enabled: boolean,
): {
  projects: FolderPickerOption[];
  loading: boolean;
  status: DeviceLinkProjectsStatus;
  error: string | null;
  retry: () => void;
  removeProject: (option: FolderPickerOption) => Promise<void>;
} {
  const connected = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () => remoteProjectsStore.getDeviceList().find(device => device.deviceId === deviceId)?.connected !== false,
  );
  const snapshot = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () => deviceId ? recentProjectsSnapshot(deviceId) : undefined,
  );
  const [loaded, setLoaded] = useState<{
    deviceId: string | null;
    rows: ExistingRemoteProject[];
    scope?: typeof snapshot;
  }>({ deviceId: null, rows: [] });
  const [requestState, setRequestState] = useState<{
    deviceId: string | null;
    status: DeviceLinkProjectsStatus;
    error: string | null;
  }>({ deviceId: null, status: 'idle', error: null });
  const [retryNonce, setRetryNonce] = useState(0);
  const loadedRef = useRef<typeof loaded>({
    deviceId: null,
    rows: [],
  });
  const commitRows = useCallback((ownerDeviceId: string | null, next: ExistingRemoteProject[]) => {
    const scope = ownerDeviceId ? recentProjectsSnapshot(ownerDeviceId) : undefined;
    loadedRef.current = { deviceId: ownerDeviceId, rows: next, scope };
    setLoaded(loadedRef.current);
  }, []);
  const requestIdRef = useRef(0);
  const currentDeviceIdRef = useRef<string | null>(null);
  const pendingRemovalsRef = useRef<Map<string, Set<string>>>(new Map());
  const fetchSeqRef = useRef(0);
  const tombstonesRef = useRef<Map<string, Map<string, number>>>(new Map());
  const appliedSeqRef = useRef<Map<string, number>>(new Map());
  const lastSnapshotPathsRef = useRef<Map<string, ReadonlySet<string>>>(new Map());
  const applySnapshot = useCallback(
    (
      ownerDeviceId: string,
      issueSeq: number,
      list: readonly ExistingRemoteProject[],
      hiddenPaths: ReadonlySet<string>,
    ): boolean => {
      if (issueSeq < (appliedSeqRef.current.get(ownerDeviceId) ?? 0)) return false;
      appliedSeqRef.current.set(ownerDeviceId, issueSeq);
      lastSnapshotPathsRef.current.set(ownerDeviceId, new Set(list.map((r) => r.path)));
      const tomb = tombstonesRef.current.get(ownerDeviceId);
      if (tomb) {
        for (const [path, seq] of [...tomb]) if (seq < issueSeq) tomb.delete(path);
        if (tomb.size === 0) tombstonesRef.current.delete(ownerDeviceId);
      }
      const stillTombstoned = tombstonesRef.current.get(ownerDeviceId);
      const drop = (path: string) => hiddenPaths.has(path) || stillTombstoned?.has(path) === true;
      commitRows(
        ownerDeviceId,
        list.some((row) => drop(row.path)) ? list.filter((row) => !drop(row.path)) : [...list],
      );
      return true;
    },
    [commitRows],
  );

  useEffect(() => {
    currentDeviceIdRef.current = deviceId;
    if (!enabled || !deviceId) {
      commitRows(null, []);
      setRequestState({ deviceId, status: 'idle', error: null });
      return;
    }
    if (!connected) return;
    let cancelled = false;
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    const issueSeq = ++fetchSeqRef.current;
    const pending = pendingRemovalsRef.current.get(deviceId);
    const previous = snapshot?.rows?.filter(row => !pending?.has(row.path));
    commitRows(deviceId, previous ?? []);
    setRequestState({ deviceId, status: previous?.length ? 'ready' : 'loading', error: null });
    void loadDeviceLinkExistingProjects(deviceId)
      .then((list) => {
        if (cancelled || requestIdRef.current !== requestId || snapshot !== recentProjectsSnapshot(deviceId)) return;
        applySnapshot(
          deviceId,
          issueSeq,
          list,
          pendingRemovalsRef.current.get(deviceId) ?? EMPTY_PATHS,
        );
        setRequestState({ deviceId, status: 'ready', error: null });
      })
      .catch((error: unknown) => {
        if (cancelled || requestIdRef.current !== requestId || snapshot !== recentProjectsSnapshot(deviceId)) return;
        if (previous && !snapshot?.rows) commitRows(deviceId, []);
        setRequestState({
          deviceId,
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [deviceId, enabled, retryNonce, snapshot, connected]);

  const removeProject = useCallback(async (option: FolderPickerOption) => {
    const target = option.remoteDevice;
    if (!target) return;
    const removalScope = recentProjectsSnapshot(target.deviceId);

    const devicePending = pendingRemovalsRef.current.get(target.deviceId) ?? new Set<string>();
    devicePending.add(option.path);
    pendingRemovalsRef.current.set(target.deviceId, devicePending);
    const before = loadedRef.current.deviceId === target.deviceId ? loadedRef.current.rows : [];
    const removedIndex = before.findIndex((row) => row.path === option.path);
    const removedRow = removedIndex >= 0 ? before[removedIndex] : undefined;
    if (removedIndex >= 0) {
      commitRows(target.deviceId, [
        ...before.slice(0, removedIndex),
        ...before.slice(removedIndex + 1),
      ]);
    }

    const restoreRemovedRow = (readbackSeq?: number) => {
      const restored = removedRow;
      if (!restored) return;
      if (currentDeviceIdRef.current !== target.deviceId) return;
      if (recentProjectsSnapshot(target.deviceId) !== removalScope) return;
      if (loadedRef.current.deviceId !== target.deviceId) return;
      if (readbackSeq !== undefined) {
        const applied = appliedSeqRef.current.get(target.deviceId) ?? 0;
        const snapshotPaths = lastSnapshotPathsRef.current.get(target.deviceId);
        if (applied > readbackSeq && snapshotPaths && !snapshotPaths.has(restored.path)) return;
      }
      if (tombstonesRef.current.get(target.deviceId)?.has(restored.path)) return;
      const current = loadedRef.current.rows;
      if (current.some((row) => row.path === restored.path)) return;
      const at =
        removedIndex >= 0 && removedIndex <= current.length ? removedIndex : current.length;
      commitRows(target.deviceId, [...current.slice(0, at), restored, ...current.slice(at)]);
    };

    try {
      await removeDeviceLinkExistingProject(target.deviceId, option.path);
      if (recentProjectsSnapshot(target.deviceId) !== removalScope) return;
      const deviceTombstones =
        tombstonesRef.current.get(target.deviceId) ?? new Map<string, number>();
      deviceTombstones.set(option.path, fetchSeqRef.current);
      tombstonesRef.current.set(target.deviceId, deviceTombstones);
    } catch {
      if (recentProjectsSnapshot(target.deviceId) !== removalScope) return;
      const readbackSeq = ++fetchSeqRef.current;
      try {
        const list = await loadDeviceLinkExistingProjects(target.deviceId);
        if (currentDeviceIdRef.current !== target.deviceId) return;
        if (recentProjectsSnapshot(target.deviceId) !== removalScope) return;
        const othersPending = new Set(
          [...(pendingRemovalsRef.current.get(target.deviceId) ?? [])].filter(
            (path) => path !== option.path,
          ),
        );
        if (!applySnapshot(target.deviceId, readbackSeq, list, othersPending)) {
          restoreRemovedRow(readbackSeq);
        }
      } catch {
        restoreRemovedRow();
      }
    } finally {
      const set = pendingRemovalsRef.current.get(target.deviceId);
      set?.delete(option.path);
      if (set && set.size === 0) pendingRemovalsRef.current.delete(target.deviceId);
    }
  }, []);

  const rows = deviceId && loaded.deviceId === deviceId && loaded.scope === snapshot
    ? loaded.rows : snapshot?.rows;
  const projects = useMemo<FolderPickerOption[]>(
    () => deviceId && rows ? toDeviceProjectOptions(deviceId, deviceName, rows) : [],
    [deviceId, deviceName, rows],
  );

  const status: DeviceLinkProjectsStatus =
    !enabled || !deviceId
      ? 'idle'
      : requestState.deviceId !== deviceId || requestState.status === 'idle'
        ? snapshot?.rows ? 'ready' : 'loading'
        : requestState.status;
  const error = status === 'error' ? requestState.error : null;
  const retry = useCallback(() => {
    if (!enabled || !deviceId) return;
    setRequestState({ deviceId, status: 'loading', error: null });
    setRetryNonce((value) => value + 1);
  }, [deviceId, enabled]);

  return {
    projects,
    loading: status === 'loading',
    status,
    error,
    retry,
    removeProject,
  };
}
