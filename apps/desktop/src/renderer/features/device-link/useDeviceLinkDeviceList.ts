import { useMemo, useSyncExternalStore } from 'react';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkPermissionDeniedError } from './deviceLinkDirectoryGuard';

let devices: DeviceLinkDeviceView[] | null = null;
let devicesUpdatedAt = 0;
let cachedForApi: object | null = null;
let cachedOwner: DataOwnerGeneration | null = null;
let onOwnerGenerationChanged: (() => void) | null = null;
let ownerRefreshPending = false;
subscribeDataOwnerGeneration(() => {
  cachedOwner = null;
  cachedForApi = null;
  devicesUpdatedAt = 0;
  onOwnerGenerationChanged?.();
});
let registeredDeviceIds: ReadonlySet<string> | null = null;
const subs = new Set<() => void>();
const changeListeners = new Set<() => void>();
function notifySubscribers(): void {
  subs.forEach((fn) => fn());
  changeListeners.forEach((fn) => fn());
}
const removalSubs = new Set<(deviceId: string) => void>();
let started = false;
const DEVICE_LIST_RETRY_BASE_MS = 2_000;
const DEVICE_LIST_RETRY_MAX_MS = 30_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
export type DeviceLinkDeviceListStatus = 'loading' | 'ready' | 'error';
export interface DeviceLinkDeviceListRequestState {
  status: DeviceLinkDeviceListStatus;
  error: string | null;
}
let requestState: DeviceLinkDeviceListRequestState = { status: 'loading', error: null };
let refreshImpl: (() => void) | null = null;
let directoryExpiryTimer: ReturnType<typeof setTimeout> | null = null;
let directoryExpiryToken = 0;
let directoryRefreshInFlight = 0;
let directoryWallUntil: number | null = null;
let directoryMonoUntil: number | null = null;
let directoryExpired = false;
let directoryRetired = false;
let directoryRetireScheduled = false;
let directoryRetireReplayPending = false;
const EXPIRED_REQUEST_STATE: DeviceLinkDeviceListRequestState = { status: 'loading', error: null };
let initialRequestSettled = false;
let directoryAuthoritative = false;
let accountDirectory = false;
let loadGeneration = 0;

function setRequestState(status: DeviceLinkDeviceListStatus, error: string | null): boolean {
  if (requestState.status === status && requestState.error === error) return false;
  requestState = { status, error };
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isDeviceLinkDeviceView(value: unknown): value is DeviceLinkDeviceView {
  if (!isRecord(value)) return false;
  return (
    typeof value.deviceId === 'string' &&
    value.deviceId.length > 0 &&
    typeof value.name === 'string' &&
    isNullableString(value.platform) &&
    typeof value.online === 'boolean' &&
    typeof value.remoteControlEnabled === 'boolean' &&
    typeof value.controlEnabled === 'boolean' &&
    typeof value.isSelf === 'boolean'
  );
}

function relevantEqual(a: DeviceLinkDeviceView[] | null, b: DeviceLinkDeviceView[]): boolean {
  if (a === null || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.deviceId !== y.deviceId ||
      x.name !== y.name ||
      (x.isSelf && x.selfName !== y.selfName) ||
      x.platform !== y.platform ||
      (x.app ?? 'cindy') !== (y.app ?? 'cindy') ||
      x.online !== y.online ||
      (!x.isSelf &&
        (normalizeDeviceMetadata(x.appVersion) !== normalizeDeviceMetadata(y.appVersion) ||
          normalizeDeviceMetadata(x.deviceInfo?.modelLabel) !==
            normalizeDeviceMetadata(y.deviceInfo?.modelLabel) ||
          (!y.online && x.lastSeenAt !== y.lastSeenAt))) ||
      x.remoteControlEnabled !== y.remoteControlEnabled ||
      x.remoteDesktopEnabled !== y.remoteDesktopEnabled ||
      x.controlEnabled !== y.controlEnabled ||
      x.isSelf !== y.isSelf
    ) {
      return false;
    }
  }
  return true;
}

function normalizeDeviceMetadata(value: string | null | undefined): string {
  return (value ?? '').trim();
}

export function shouldRefreshForPresence(
  current: readonly DeviceLinkDeviceView[] | null,
  snap: DeviceLinkPresenceSnapshot,
  requestStatus: DeviceLinkDeviceListStatus,
): boolean {
  if (requestStatus === 'error') return true;
  if (current === null) return true;
  const row = current.find((d) => d.deviceId === snap.deviceId);
  if (row === undefined) return true;
  if (row.isSelf) return false;
  return (
    row.online !== snap.online ||
    row.remoteControlEnabled !== snap.remoteControlEnabled ||
    (typeof snap.remoteDesktopEnabled === 'boolean' &&
      row.remoteDesktopEnabled !== snap.remoteDesktopEnabled) ||
    normalizeDeviceMetadata(row.platform) !== normalizeDeviceMetadata(snap.platform) ||
    normalizeDeviceMetadata(row.appVersion) !== normalizeDeviceMetadata(snap.appVersion) ||
    (snap.deviceInfo !== undefined &&
      normalizeDeviceMetadata(row.deviceInfo?.modelLabel) !==
        normalizeDeviceMetadata(snap.deviceInfo?.modelLabel)) ||
    (!snap.online &&
      snap.lastSeenAt > 0 &&
      (!row.lastSeenAt || snap.lastSeenAt > Date.parse(row.lastSeenAt))) ||
    (row.app ?? 'cindy') !== (snap.app ?? 'cindy') ||
    row.name.trim() !== snap.deviceName.trim()
  );
}

export function nextDeviceListRetryDelay(previousMs: number): number {
  if (!Number.isFinite(previousMs) || previousMs < DEVICE_LIST_RETRY_BASE_MS) {
    return DEVICE_LIST_RETRY_BASE_MS;
  }
  return Math.min(previousMs * 2, DEVICE_LIST_RETRY_MAX_MS);
}

export function applyDeviceRename(
  list: readonly DeviceLinkDeviceView[] | null,
  deviceId: string,
  name: string,
): readonly DeviceLinkDeviceView[] | null {
  const trimmed = name.trim();
  if (!trimmed || list === null) return list;
  const idx = list.findIndex((d) => d.deviceId === deviceId);
  if (idx < 0 || list[idx].name === trimmed) return list;
  const next = list.slice();
  next[idx] = { ...next[idx], name: trimmed };
  return next;
}

function setDevices(
  next: DeviceLinkDeviceView[],
  budget: { requestedAt: { wall: number; mono: number }; remainingMs: number } | undefined,
  source: 'complete' | 'partial' | 'stale',
  coversAccount: boolean,
  captureMeta?: { api: object | null; owner: DataOwnerGeneration },
): boolean {
  const authoritative = source === 'complete';
  const sorted = [...next].sort((a, b) => a.deviceId.localeCompare(b.deviceId));
  if (budget) {
    if (!armDirectoryExpiry(budget.requestedAt, budget.remainingMs, authoritative)) {
      retireDirectoryAtExpiry();
      return false;
    }
  } else clearDirectoryExpiry();
  const devicesChanged = !relevantEqual(devices, sorted);
  const previousIds = registeredDeviceIds;
  const hasNewIds = previousIds !== null && sorted.some(device => !previousIds.has(device.deviceId));
  const membershipChanged = (source !== 'stale' && hasNewIds)
    || (authoritative && previousIds?.size !== sorted.length);
  if (membershipChanged) {
    const nextIds = new Set(authoritative ? [] : previousIds);
    for (const device of sorted) nextIds.add(device.deviceId);
    registeredDeviceIds = nextIds;
  }
  const settledChanged = !initialRequestSettled;
  const requestChanged = setRequestState('ready', null);
  const authorityChanged = directoryAuthoritative !== authoritative || accountDirectory !== coversAccount;
  directoryAuthoritative = authoritative;
  accountDirectory = coversAccount;
  const resolvedOwner = captureMeta?.owner ?? getDataOwnerGeneration();
  const resolvedApi = captureMeta ? captureMeta.api : (typeof window !== 'undefined' ? (window.electronAPI?.deviceLink ?? null) : null);
  if (resolvedApi && isDataOwnerGenerationCurrent(resolvedOwner)) {
    cachedForApi = resolvedApi;
    cachedOwner = resolvedOwner;
    devicesUpdatedAt = Date.now();
  }
  if (!devicesChanged && !membershipChanged && !settledChanged && !requestChanged && !authorityChanged) return true;
  devices = sorted;
  initialRequestSettled = true;
  notifySubscribers();
  return true;
}

function clearDevices(): void {
  clearDirectoryExpiry();
  loadGeneration += 1;
  const requestChanged = setRequestState('ready', null);
  const changed = devices !== null || registeredDeviceIds !== null || !initialRequestSettled || requestChanged
    || directoryAuthoritative;
  registeredDeviceIds = null;
  directoryAuthoritative = false;
  accountDirectory = false;
  if (!changed) return;
  devices = null;
  devicesUpdatedAt = 0;
  cachedForApi = null;
  cachedOwner = null;
  initialRequestSettled = true;
  notifySubscribers();
}

function clearDirectoryExpiry(): void {
  if (directoryExpiryTimer !== null) clearTimeout(directoryExpiryTimer);
  directoryExpiryTimer = null;
  directoryExpiryToken += 1;
  directoryWallUntil = null;
  directoryMonoUntil = null;
  directoryExpired = false;
  directoryRetired = false;
  directoryRetireScheduled = false;
  directoryRetireReplayPending = false;
}

function armDirectoryExpiry(
  requestedAt: { wall: number; mono: number },
  remainingMs: number,
  authoritative: boolean,
): boolean {
  const wasExpired = directoryExpired;
  const wasRetired = directoryRetired;
  clearDirectoryExpiry();
  const wallUntil = requestedAt.wall + remainingMs;
  const monoUntil = requestedAt.mono + remainingMs;
  directoryWallUntil = wallUntil;
  directoryMonoUntil = monoUntil;
  const remaining = Math.min(wallUntil - Date.now(), monoUntil - performance.now());
  if (!(remainingMs > 0) || remaining <= 0 || (!authoritative && wasExpired)) {
    directoryExpired = true;
    directoryRetired = !authoritative && wasExpired && wasRetired;
    return false;
  }
  const token = directoryExpiryToken;
  directoryExpiryTimer = setTimeout(() => {
    if (token !== directoryExpiryToken) return;
    directoryExpiryTimer = null;
    directoryExpired = true;
    retireDirectoryAtExpiry();
  }, remaining);
  return true;
}

function scheduleDirectoryRetire(): void {
  if (directoryRetired || directoryRetireScheduled) return;
  const token = directoryExpiryToken;
  directoryRetireScheduled = true;
  queueMicrotask(() => {
    if (token !== directoryExpiryToken) return;
    directoryRetireScheduled = false;
    if (!directoryExpired) return;
    retireDirectoryAtExpiry();
  });
}

function retireDirectoryAtExpiry(): void {
  if (directoryRetired) return;
  directoryRetired = true;
  const hadRows = devices !== null;
  const wasSettled = initialRequestSettled;
  directoryAuthoritative = false;
  devices = null;
  initialRequestSettled = false;
  const requestChanged = setRequestState('loading', null);
  if (hadRows || wasSettled || requestChanged) notifySubscribers();
  directoryRetireReplayPending = true;
  if (directoryRefreshInFlight === 0) {
    directoryRetireReplayPending = false;
    refreshImpl?.();
  }
}

function markRequestFailed(error: unknown): void {
  const requestChanged = setRequestState(
    'error',
    error instanceof Error ? error.message : String(error),
  );
  if (initialRequestSettled && !requestChanged) return;
  initialRequestSettled = true;
  notifySubscribers();
}

export function renameDeviceLinkDevice(deviceId: string, name: string): void {
  const next = applyDeviceRename(devices, deviceId, name);
  if (next === devices) return;
  devices = next as DeviceLinkDeviceView[];
  devicesUpdatedAt = Date.now();
  notifySubscribers();
}

export function removeDeviceLinkDevice(deviceId: string): void {
  loadGeneration += 1;
  const hadAccountDirectory = accountDirectory;
  accountDirectory = false;
  removalSubs.forEach(fn => fn(deviceId));
  const membershipChanged = registeredDeviceIds?.has(deviceId);
  if (membershipChanged) {
    const remaining = new Set(registeredDeviceIds);
    remaining.delete(deviceId);
    registeredDeviceIds = remaining;
  }
  const previous = devices;
  if (devices?.some(device => device.deviceId === deviceId)) {
    devices = devices.filter(device => device.deviceId !== deviceId);
    devicesUpdatedAt = Date.now();
  }
  if (devices !== previous || membershipChanged || hadAccountDirectory) notifySubscribers();
  refreshImpl?.();
}

export function subscribeDeviceLinkDeviceListChanges(fn: () => void): () => void {
  changeListeners.add(fn);
  return () => { changeListeners.delete(fn); };
}

export function subscribeDeviceLinkDeviceRemoval(fn: (deviceId: string) => void): () => void {
  removalSubs.add(fn);
  return () => { removalSubs.delete(fn); };
}

function ensureStarted(): void {
  if (started || typeof window === 'undefined' || !window.electronAPI?.deviceLink?.onPresenceChanged) return;
  started = true;
  let linkStatus: 'stopped' | 'connecting' | 'online' | null = null;
  let linkStatusRevision = 0;
  let permissionDenied = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryDelayMs = 0;
  let retryDeadlineMs = 0;
  let backgroundRetryGeneration: number | null = null;
  let backgroundRetryRefreshPending = false;
  let backgroundRetryReplayActive = false;

  const finishRefresh = (gen: number, background: boolean): void => {
    if (directoryRefreshInFlight > 0) directoryRefreshInFlight -= 1;
    if (background) {
      if (backgroundRetryGeneration !== gen) return;
      backgroundRetryGeneration = null;
    }
    if (gen !== loadGeneration) return;
    const retireReplay = directoryRetireReplayPending;
    directoryRetireReplayPending = false;
    const shouldRefresh = (backgroundRetryRefreshPending || retireReplay) && linkStatus !== 'stopped' && !permissionDenied;
    backgroundRetryRefreshPending = false;
    backgroundRetryReplayActive = false;
    if (shouldRefresh) refresh(false, true);
  };

  const clearRetryTimer = (): void => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const clearPendingRetryState = (): void => {
    clearRetryTimer();
    retryDelayMs = 0;
    retryDeadlineMs = 0;
    backgroundRetryGeneration = null;
    backgroundRetryRefreshPending = false;
    backgroundRetryReplayActive = false;
  };

  const scheduleRetry = (): void => {
    if (retryTimer !== null || linkStatus === 'stopped' || permissionDenied) return;
    retryDelayMs = nextDeviceListRetryDelay(retryDelayMs);
    const wait = Math.max(retryDelayMs, Math.max(0, retryDeadlineMs - Date.now()));
    const armRetry = (remainingMs: number): void => {
      const chunk = Math.min(Math.max(0, remainingMs), MAX_TIMER_DELAY_MS);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        const left = Math.max(0, retryDeadlineMs - Date.now());
        if (left > 0 && chunk >= MAX_TIMER_DELAY_MS) {
          armRetry(left);
          return;
        }
        refresh(false, true);
      }, chunk);
    };
    armRetry(wait);
  };

  const enterLoading = (): void => {
    const settledChanged = devices === null && initialRequestSettled;
    if (settledChanged) initialRequestSettled = false;
    const requestChanged = setRequestState('loading', null);
    if (settledChanged || requestChanged) notifySubscribers();
  };

  const runRefresh = async (probeState: boolean, background = false): Promise<void> => {
    loadGeneration += 1;
    directoryRefreshInFlight += 1;
    const gen = loadGeneration;
    const statusRevisionAtStart = linkStatusRevision;
    const ownerAtStart = getDataOwnerGeneration();
    if (background) backgroundRetryGeneration = gen;
    if (!background) {
      if (backgroundRetryGeneration !== null) backgroundRetryReplayActive = true;
      backgroundRetryGeneration = null;
      enterLoading();
    }

    const deviceLink = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
    if (!deviceLink || typeof deviceLink.listDevices !== 'function') {
      directoryRetireReplayPending = false;
      clearPendingRetryState();
      finishRefresh(gen, background);
      return;
    }

    const getStateFn = deviceLink.getState;
    if ((probeState || linkStatus === null) && typeof getStateFn === 'function') {
      try {
        const state = await getStateFn();
        if (gen !== loadGeneration || statusRevisionAtStart !== linkStatusRevision || !isDataOwnerGenerationCurrent(ownerAtStart)) {
          finishRefresh(gen, background);
          return;
        }
        linkStatus = state.linkStatus;
        if (linkStatus !== 'stopped') permissionDenied = false;
      } catch (error) {
        if (gen !== loadGeneration || statusRevisionAtStart !== linkStatusRevision || !isDataOwnerGenerationCurrent(ownerAtStart)) {
          finishRefresh(gen, background);
          return;
        }
        if (isDeviceLinkPermissionDeniedError(error)) {
          permissionDenied = true;
          clearPendingRetryState();
          clearDevices();
        } else {
          markRequestFailed(error);
          scheduleRetry();
        }
        finishRefresh(gen, background);
        return;
      }
    }

    if (linkStatus === 'stopped' || (permissionDenied && !probeState)) {
      clearDevices();
      finishRefresh(gen, background);
      return;
    }

    try {
      const requestedAt = { wall: Date.now(), mono: performance.now() };
      const apiAtStart = typeof window !== 'undefined' ? (window.electronAPI?.deviceLink ?? null) : null;
      if (!apiAtStart || typeof apiAtStart.listDevices !== 'function') {
        directoryRetireReplayPending = false;
        clearPendingRetryState();
        finishRefresh(gen, background);
        return;
      }
      const result = await apiAtStart.listDevices();
      if (gen !== loadGeneration || !isDataOwnerGenerationCurrent(ownerAtStart)) {
        finishRefresh(gen, background);
        return;
      }
      const list = result?.devices;
      if (!Array.isArray(list) || !list.every(isDeviceLinkDeviceView)) {
        throw new Error('Invalid device list response');
      }
      permissionDenied = false;
      clearRetryTimer();
      const source = result.stale ? 'stale' : result.partial ? 'partial' : 'complete';
      const authoritative = source === 'complete';
      if (result?.partial !== true) retryDelayMs = 0;
      if (typeof result?.retryAtMs === 'number' && Number.isFinite(result.retryAtMs)) {
        retryDeadlineMs = Math.max(retryDeadlineMs, result.retryAtMs);
      } else if (authoritative) {
        retryDeadlineMs = 0;
      }
      const displayed = setDevices(
        list,
        result.displayBudget ? { requestedAt, remainingMs: result.displayBudget.remainingMs } : undefined,
        source,
        result.accountDirectory === true,
        { api: apiAtStart, owner: ownerAtStart },
      );
      if ((!displayed || result?.partial === true) && !directoryRetireReplayPending) scheduleRetry();
    } catch (error) {
      if (gen !== loadGeneration || !isDataOwnerGenerationCurrent(ownerAtStart)) {
        finishRefresh(gen, background);
        return;
      }
      if (isDeviceLinkPermissionDeniedError(error)) {
        permissionDenied = true;
        clearPendingRetryState();
        clearDevices();
        finishRefresh(gen, background);
        return;
      }
      markRequestFailed(error);
      scheduleRetry();
    }
    finishRefresh(gen, background);
  };

  const refresh = (probeState = false, background = false): void => {
    ownerRefreshPending = false;
    clearRetryTimer();
    void runRefresh(probeState, background);
  };
  refreshImpl = () => refresh(true);
  onOwnerGenerationChanged = () => {
    linkStatusRevision += 1;
    linkStatus = null;
    permissionDenied = false;
    ownerRefreshPending = getDataOwnerGeneration().dataOwnerId !== null;
    clearPendingRetryState();
    clearDevices();
    if (subs.size > 0 && ownerRefreshPending) {
      refresh(true);
    }
  };
  window.electronAPI.deviceLink.onPresenceChanged((snap) => {
    if (linkStatus === 'stopped' || permissionDenied) return;
    if (backgroundRetryGeneration !== null || backgroundRetryReplayActive) {
      if (shouldRefreshForPresence(devices, snap, 'ready')) backgroundRetryRefreshPending = true;
      return;
    }
    const retryPending = retryTimer !== null;
    if (retryPending && devices === null) return;
    if (!shouldRefreshForPresence(devices, snap, retryPending ? 'ready' : requestState.status))
      return;
    refresh(false, retryPending);
  });
  window.electronAPI.deviceLink.onStatusChanged?.((p) => {
    linkStatusRevision += 1;
    linkStatus = p.status;
    if (p.status === 'stopped') {
      clearPendingRetryState();
      clearDevices();
      return;
    }
    permissionDenied = false;
    refresh();
  });
  window.electronAPI.deviceLink.onDeviceDirectoryInvalidated?.(() => {
    clearPendingRetryState();
    clearDevices();
  });
  window.electronAPI.deviceLink.onControlTargetChanged?.(() => {
    if (linkStatus === 'stopped' || permissionDenied) return;
    refresh();
  });

  refresh(true);
}

function subscribe(fn: () => void): () => void {
  subs.add(fn);
  ensureStarted();
  if (ownerRefreshPending) refreshImpl?.();
  return () => {
    subs.delete(fn);
  };
}

function observeDirectoryExpiry(): boolean {
  if (directoryExpired) return true;
  if (directoryWallUntil === null || directoryMonoUntil === null) return false;
  if (Date.now() < directoryWallUntil && performance.now() < directoryMonoUntil) return false;
  directoryExpired = true;
  return true;
}

function getSnapshot(): DeviceLinkDeviceView[] | null {
  if (devices === null) return null;
  if (observeDirectoryExpiry()) {
    scheduleDirectoryRetire();
    return null;
  }
  return devices;
}

export function useDeviceLinkDeviceList(): DeviceLinkDeviceView[] | null {
  return useSyncExternalStore(subscribe, getSnapshot);
}

export function readDeviceLinkDeviceList(): DeviceLinkDeviceView[] | null {
  return getSnapshot();
}

export function readRegisteredDeviceIds(): ReadonlySet<string> | null {
  return registeredDeviceIds;
}

export function readDeviceLinkDeviceListSettled(): boolean {
  return getInitialRequestSettledSnapshot();
}

export interface DeviceLinkDeviceIconInputs {
  deviceId: string;
  platform: string | null;
  modelLabel: string | null;
  osVersion: string | null;
  app: string | null;
  name: string | null;
}

export function useDeviceLinkDeviceIconInputs(
  target: string | 'self' | null | undefined,
): DeviceLinkDeviceIconInputs | null {
  const key = useSyncExternalStore(subscribe, () => {
    if (!target) return null;
    const device = getSnapshot()?.find((entry) =>
      target === 'self' ? entry.isSelf : entry.deviceId === target,
    );
    if (!device) return null;
    return JSON.stringify([
      device.deviceId,
      device.platform ?? null,
      device.deviceInfo?.modelLabel ?? null,
      device.deviceInfo?.osVersion ?? null,
      device.app ?? null,
      (device.isSelf ? device.selfName || device.name : device.name) ?? null,
    ]);
  });
  return useMemo(() => {
    if (key === null) return null;
    const [deviceId, platform, modelLabel, osVersion, app, name] = JSON.parse(key) as [
      string,
      string | null,
      string | null,
      string | null,
      string | null,
      string | null,
    ];
    return { deviceId, platform, modelLabel, osVersion, app, name };
  }, [key]);
}

export function getCachedDeviceLinkDeviceList(
  api?: object | null,
): { devices: DeviceLinkDeviceView[]; updatedAt: number; authoritative: boolean } | null {
  const snap = getSnapshot();
  if (!snap || !cachedForApi || !cachedOwner || !isDataOwnerGenerationCurrent(cachedOwner)) return null;
  const targetApi = api ?? (typeof window !== 'undefined' ? window.electronAPI?.deviceLink ?? null : null);
  if (!targetApi || targetApi !== cachedForApi) return null;
  return { devices: snap, updatedAt: devicesUpdatedAt, authoritative: directoryAuthoritative };
}

export function useRegisteredDeviceIds(): ReadonlySet<string> | null {
  return useSyncExternalStore(subscribe, () => registeredDeviceIds);
}

export function useAccountRegisteredDeviceIds(): ReadonlySet<string> | null {
  return useSyncExternalStore(subscribe, () =>
    accountDirectory && requestState.status === 'ready' && getAuthoritativeSnapshot()
      ? registeredDeviceIds
      : null,
  );
}

function getInitialRequestSettledSnapshot(): boolean {
  if (observeDirectoryExpiry() && requestState.status !== 'error') {
    scheduleDirectoryRetire();
    return false;
  }
  return initialRequestSettled;
}

export function useDeviceLinkDeviceListSettled(): boolean {
  return useSyncExternalStore(subscribe, getInitialRequestSettledSnapshot);
}

function getRequestStateSnapshot(): DeviceLinkDeviceListRequestState {
  if (observeDirectoryExpiry()) {
    scheduleDirectoryRetire();
    return requestState.status === 'error' ? requestState : EXPIRED_REQUEST_STATE;
  }
  return requestState;
}

function getAuthoritativeSnapshot(): boolean {
  if (observeDirectoryExpiry()) {
    scheduleDirectoryRetire();
    return false;
  }
  return directoryAuthoritative;
}

export function useDeviceLinkDeviceListAuthoritative(): boolean {
  return useSyncExternalStore(subscribe, getAuthoritativeSnapshot);
}

export function useDeviceLinkDeviceListRequestState(): DeviceLinkDeviceListRequestState {
  return useSyncExternalStore(subscribe, getRequestStateSnapshot);
}

export function retryDeviceLinkDeviceList(): void {
  if (!started) {
    ensureStarted();
    return;
  }
  refreshImpl?.();
}
