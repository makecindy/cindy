import { useCallback, useEffect, useState } from 'react';
import { createLogger } from '@/lib/logger';

const log = createLogger('UseWorktreeQueries');

import type {
  DetectCwdResp,
  ListBranchesResp,
  ListSparseProfilesResp,
  SuggestNameResp,
  WorktreeSparseProfileOption,
} from '@/lib/worktree.types';

function invokeDetectCwd(cwd: string, deviceId?: string | null): Promise<DetectCwdResp> {
  if (deviceId) {
    return window.electronAPI.deviceLink.invoke(deviceId, 'worktree:detect-cwd', [
      { cwd },
    ]) as Promise<DetectCwdResp>;
  }
  return window.electronAPI.worktreeDetectCwd({ cwd });
}

function invokeListBranches(baseRepo: string, deviceId?: string | null): Promise<ListBranchesResp> {
  if (deviceId) {
    return window.electronAPI.deviceLink.invoke(deviceId, 'worktree:list-branches', [
      { baseRepo },
    ]) as Promise<ListBranchesResp>;
  }
  return window.electronAPI.worktreeListBranches({ baseRepo });
}

function invokeSuggestName(baseRepo: string, deviceId?: string | null): Promise<SuggestNameResp> {
  if (deviceId) {
    return window.electronAPI.deviceLink.invoke(deviceId, 'worktree:suggest-name', [
      { baseRepo },
    ]) as Promise<SuggestNameResp>;
  }
  return window.electronAPI.worktreeSuggestName({ baseRepo });
}

function normalizeSparseProfilesResponse(raw: unknown): ListSparseProfilesResp {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { profiles: [] };
  }
  const obj = raw as { profiles?: unknown; defaultProfile?: unknown };
  if (!Array.isArray(obj.profiles)) {
    return { profiles: [] };
  }
  const profiles: WorktreeSparseProfileOption[] = [];
  for (const item of obj.profiles) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.id !== 'string' || !entry.id.trim()) continue;
    const pathCount = typeof entry.pathCount === 'number' && Number.isFinite(entry.pathCount)
      ? entry.pathCount
      : 0;
    profiles.push({
      id: entry.id,
      ...(typeof entry.label === 'string' && entry.label.trim() ? { label: entry.label } : {}),
      ...(typeof entry.summary === 'string' && entry.summary.trim() ? { summary: entry.summary } : {}),
      pathCount,
    });
  }
  const defaultProfile = typeof obj.defaultProfile === 'string' && profiles.some((p) => p.id === obj.defaultProfile)
    ? obj.defaultProfile
    : undefined;
  return {
    profiles,
    ...(defaultProfile ? { defaultProfile } : {}),
  };
}

async function invokeListSparseProfiles(
  baseRepo: string,
  deviceId?: string | null,
): Promise<ListSparseProfilesResp> {
  if (deviceId) {
    const raw = await window.electronAPI.deviceLink.invoke(deviceId, 'worktree:list-sparse-profiles', [
      { baseRepo },
    ]);
    return normalizeSparseProfilesResponse(raw);
  }
  const fn = window.electronAPI?.worktreeListSparseProfiles;
  if (typeof fn !== 'function') return { profiles: [] };
  return normalizeSparseProfilesResponse(await fn({ baseRepo }));
}

export interface DetectCwdState {
  data: DetectCwdResp | null;
  loading: boolean;
}

export interface DetectCwdTarget {
  cwd: string;
  deviceLinkDeviceId: string | null;
  refreshEpoch?: number;
}

export interface DetectCwdSnapshot extends DetectCwdState {
  target: DetectCwdTarget | null;
}

export function detectCwdStateForTarget(
  snapshot: DetectCwdSnapshot,
  target: DetectCwdTarget | null,
): DetectCwdState {
  if (!target) return { data: null, loading: false };
  if (
    !snapshot.target
    || snapshot.target.cwd !== target.cwd
    || snapshot.target.deviceLinkDeviceId !== target.deviceLinkDeviceId
    || snapshot.target.refreshEpoch !== target.refreshEpoch
  ) {
    return { data: null, loading: true };
  }
  return { data: snapshot.data, loading: snapshot.loading };
}

export function useDetectCwd(
  cwd: string | null | undefined,
  deviceLinkDeviceId?: string | null,
  refreshEpoch = 0,
): DetectCwdState {
  const [snapshot, setSnapshot] = useState<DetectCwdSnapshot>({
    target: null,
    data: null,
    loading: false,
  });
  const target: DetectCwdTarget | null = cwd
    ? { cwd, deviceLinkDeviceId: deviceLinkDeviceId ?? null, refreshEpoch }
    : null;

  useEffect(() => {
    if (!cwd) {
      setSnapshot({ target: null, data: null, loading: false });
      return;
    }
    const requestTarget: DetectCwdTarget = {
      cwd,
      deviceLinkDeviceId: deviceLinkDeviceId ?? null,
      refreshEpoch,
    };
    let cancelled = false;
    setSnapshot({ target: requestTarget, data: null, loading: true });
    invokeDetectCwd(cwd, deviceLinkDeviceId)
      .then((data) => {
        if (cancelled) return;
        setSnapshot({ target: requestTarget, data, loading: false });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        log.warn('[useDetectCwd] failed:', err);
        setSnapshot({ target: requestTarget, data: null, loading: false });
      });
    return () => {
      cancelled = true;
    };
  }, [cwd, deviceLinkDeviceId, refreshEpoch]);

  return detectCwdStateForTarget(snapshot, target);
}

interface BranchesState {
  remoteDefaultBranch?: string;
  branches: string[];
  current: string | null;
  loading: boolean;
  failed: boolean;
  refetch: () => void;
}

export interface BranchesTarget {
  baseRepo: string;
  deviceLinkDeviceId: string | null;
}

export interface BranchesSnapshot extends Omit<BranchesState, 'refetch'> {
  target: BranchesTarget | null;
}

export function branchesStateForTarget(
  snapshot: BranchesSnapshot,
  target: BranchesTarget | null,
): Omit<BranchesState, 'refetch'> {
  if (!target) {
    return { branches: [], current: null, loading: false, failed: false };
  }
  if (
    !snapshot.target
    || snapshot.target.baseRepo !== target.baseRepo
    || snapshot.target.deviceLinkDeviceId !== target.deviceLinkDeviceId
  ) {
    return { branches: [], current: null, loading: true, failed: false };
  }
  const { branches, current, loading, failed, remoteDefaultBranch } = snapshot;
  return { branches, current, loading, failed, remoteDefaultBranch };
}

export function useBranches(
  baseRepo: string | null,
  deviceLinkDeviceId?: string | null,
): BranchesState {
  const [snapshot, setSnapshot] = useState<BranchesSnapshot>({
    target: null,
    branches: [],
    current: null,
    loading: false,
    failed: false,
  });
  const [tick, setTick] = useState(0);
  const target: BranchesTarget | null = baseRepo
    ? { baseRepo, deviceLinkDeviceId: deviceLinkDeviceId ?? null }
    : null;

  const refetch = useCallback(() => {
    setTick((t) => t + 1);
  }, []);

  useEffect(() => {
    if (!baseRepo) {
      setSnapshot({
        target: null,
        branches: [],
        current: null,
        loading: false,
        failed: false,
      });
      return;
    }
    const requestTarget: BranchesTarget = {
      baseRepo,
      deviceLinkDeviceId: deviceLinkDeviceId ?? null,
    };
    const isSameTarget = (prev: BranchesSnapshot) =>
      prev.target?.baseRepo === requestTarget.baseRepo &&
      prev.target?.deviceLinkDeviceId === requestTarget.deviceLinkDeviceId;
    let cancelled = false;
    setSnapshot((prev) => {
      if (isSameTarget(prev) && !prev.failed && !prev.loading) {
        return prev;
      }
      return {
        target: requestTarget,
        branches: [],
        current: null,
        loading: true,
        failed: false,
      };
    });
    invokeListBranches(baseRepo, deviceLinkDeviceId)
      .then((res: ListBranchesResp) => {
        if (cancelled) return;
        setSnapshot({
          target: requestTarget,
          remoteDefaultBranch: res.remoteDefaultBranch,
          branches: res.branches ?? [],
          current: res.current ?? null,
          loading: false,
          failed: false,
        });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        log.warn('[useBranches] failed:', err);
        setSnapshot((prev) => {
          if (isSameTarget(prev) && !prev.failed && !prev.loading) {
            return prev;
          }
          return {
            target: requestTarget,
            branches: [],
            current: null,
            loading: false,
            failed: true,
          };
        });
      });
    return () => {
      cancelled = true;
    };
  }, [baseRepo, deviceLinkDeviceId, tick]);

  return { ...branchesStateForTarget(snapshot, target), refetch };
}

interface SuggestNameState {
  name: string;
  loading: boolean;
  regenerate: () => void;
}

export interface SuggestNameTarget {
  baseRepo: string;
  deviceLinkDeviceId: string | null;
}

export interface SuggestNameSnapshot extends Omit<SuggestNameState, 'regenerate'> {
  target: SuggestNameTarget | null;
}

export function suggestNameStateForTarget(
  snapshot: SuggestNameSnapshot,
  target: SuggestNameTarget | null,
): Omit<SuggestNameState, 'regenerate'> {
  if (!target) return { name: '', loading: false };
  if (
    !snapshot.target
    || snapshot.target.baseRepo !== target.baseRepo
    || snapshot.target.deviceLinkDeviceId !== target.deviceLinkDeviceId
  ) {
    return { name: '', loading: true };
  }
  return { name: snapshot.name, loading: snapshot.loading };
}

export function useSuggestName(
  baseRepo: string | null,
  deviceLinkDeviceId?: string | null,
): SuggestNameState {
  const [snapshot, setSnapshot] = useState<SuggestNameSnapshot>({
    target: null,
    name: '',
    loading: false,
  });
  const [tick, setTick] = useState(0);
  const target: SuggestNameTarget | null = baseRepo
    ? { baseRepo, deviceLinkDeviceId: deviceLinkDeviceId ?? null }
    : null;

  const regenerate = useCallback(() => {
    setTick((t) => t + 1);
  }, []);

  useEffect(() => {
    if (!baseRepo) {
      setSnapshot({ target: null, name: '', loading: false });
      return;
    }
    const requestTarget: SuggestNameTarget = {
      baseRepo,
      deviceLinkDeviceId: deviceLinkDeviceId ?? null,
    };
    let cancelled = false;
    setSnapshot({ target: requestTarget, name: '', loading: true });
    invokeSuggestName(baseRepo, deviceLinkDeviceId)
      .then((res: SuggestNameResp) => {
        if (cancelled) return;
        setSnapshot({
          target: requestTarget,
          name: res.name ?? '',
          loading: false,
        });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        log.warn('[useSuggestName] failed:', err);
        setSnapshot({ target: requestTarget, name: '', loading: false });
      });
    return () => {
      cancelled = true;
    };
  }, [baseRepo, deviceLinkDeviceId, tick]);

  return { ...suggestNameStateForTarget(snapshot, target), regenerate };
}

export interface SparseProfilesState {
  profiles: WorktreeSparseProfileOption[];
  defaultProfile?: string;
  loading: boolean;
  failed: boolean;
}

export interface SparseProfilesTarget {
  baseRepo: string;
  deviceLinkDeviceId: string | null;
}

export interface SparseProfilesSnapshot extends SparseProfilesState {
  target: SparseProfilesTarget | null;
}

export function sparseProfilesStateForTarget(
  snapshot: SparseProfilesSnapshot,
  target: SparseProfilesTarget | null,
): SparseProfilesState {
  if (!target) return { profiles: [], loading: false, failed: false };
  if (
    !snapshot.target
    || snapshot.target.baseRepo !== target.baseRepo
    || snapshot.target.deviceLinkDeviceId !== target.deviceLinkDeviceId
  ) {
    return { profiles: [], loading: true, failed: false };
  }
  return {
    profiles: snapshot.profiles,
    ...(snapshot.defaultProfile ? { defaultProfile: snapshot.defaultProfile } : {}),
    loading: snapshot.loading,
    failed: snapshot.failed,
  };
}

function isUnsupportedSparseProfilesChannel(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /(?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED|unsupported channel|legacy peer/i.test(message);
}

export function useSparseProfiles(
  baseRepo: string | null,
  deviceLinkDeviceId?: string | null,
): SparseProfilesState & { retry: () => void } {
  const [tick, setTick] = useState(0);
  const [snapshot, setSnapshot] = useState<SparseProfilesSnapshot>({
    target: null,
    profiles: [],
    loading: false,
    failed: false,
  });
  const target: SparseProfilesTarget | null = baseRepo
    ? { baseRepo, deviceLinkDeviceId: deviceLinkDeviceId ?? null }
    : null;

  useEffect(() => {
    if (!baseRepo) {
      setSnapshot({ target: null, profiles: [], loading: false, failed: false });
      return;
    }
    const requestTarget: SparseProfilesTarget = {
      baseRepo,
      deviceLinkDeviceId: deviceLinkDeviceId ?? null,
    };
    let cancelled = false;
    setSnapshot({ target: requestTarget, profiles: [], loading: true, failed: false });
    invokeListSparseProfiles(baseRepo, deviceLinkDeviceId)
      .then((res) => {
        if (cancelled) return;
        setSnapshot({
          target: requestTarget,
          profiles: res.profiles,
          ...(res.defaultProfile ? { defaultProfile: res.defaultProfile } : {}),
          loading: false,
          failed: false,
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        log.warn('[useSparseProfiles] failed:', error);
        setSnapshot({
          target: requestTarget,
          profiles: [],
          loading: false,
          failed: !isUnsupportedSparseProfilesChannel(error),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [baseRepo, deviceLinkDeviceId, tick]);

  return {
    ...sparseProfilesStateForTarget(snapshot, target),
    retry: useCallback(() => setTick((current) => current + 1), []),
  };
}
