import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { isScopedPeer } from '@cindy/device-link';

import { useAuth } from '@/contexts/AuthContext';
import {
  useDeviceLinkDeviceList,
  useDeviceLinkDeviceListAuthoritative,
} from '@/features/device-link/useDeviceLinkDeviceList';

import { useControlledBy } from './ControlledBanner';

const STORAGE_PREFIX = 'cindy.remoteDevices.seen.v1:';
const MAX_SEEN_IDS = 200;

export interface SeenDeviceAccountState {
  initialized: boolean;
  seenIds: string[];
}

export interface NewDeviceArrival {
  deviceId: string;
  name: string;
  platform: string | null;
  controlling: boolean;
}

export interface DeviceSeenInput {
  devices: readonly DeviceLinkDeviceView[] | null;
  authoritative: boolean;
  controlledBy: readonly { deviceId: string; name: string }[];
}

export interface ReconcileSeenResult {
  nextState: SeenDeviceAccountState;
  stateChanged: boolean;
  newArrivals: NewDeviceArrival[];
}

const EMPTY_STATE: SeenDeviceAccountState = { initialized: false, seenIds: [] };

function storageKey(accountKey: string): string {
  return `${STORAGE_PREFIX}${accountKey}`;
}

function readStoredState(accountKey: string): SeenDeviceAccountState {
  if (typeof window === 'undefined') return EMPTY_STATE;
  try {
    const raw = window.localStorage.getItem(storageKey(accountKey));
    if (!raw) return EMPTY_STATE;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return EMPTY_STATE;
    const record = parsed as Record<string, unknown>;
    const initialized = record.initialized === true;
    const seenIds = Array.isArray(record.seenIds)
      ? record.seenIds.filter((id): id is string => typeof id === 'string' && id.length > 0).slice(-MAX_SEEN_IDS)
      : [];
    return { initialized, seenIds };
  } catch {
    return EMPTY_STATE;
  }
}

function writeStoredState(accountKey: string, state: SeenDeviceAccountState): void {
  if (typeof window === 'undefined') return;
  try {
    const trimmed: SeenDeviceAccountState = {
      initialized: state.initialized,
      seenIds: [...new Set(state.seenIds)].slice(-MAX_SEEN_IDS),
    };
    window.localStorage.setItem(storageKey(accountKey), JSON.stringify(trimmed));
  } catch {
  }
}

export function reconcileSeenDevices(
  current: SeenDeviceAccountState,
  input: DeviceSeenInput,
): ReconcileSeenResult {
  const { devices, authoritative } = input;
  const controlledBy = input.controlledBy.filter((c) => !isScopedPeer(c.deviceId));
  const controllingIds = new Set(controlledBy.map((c) => c.deviceId));

  if (!current.initialized) {
    if (!devices || !authoritative) {
      return { nextState: current, stateChanged: false, newArrivals: [] };
    }
    const baseline = new Set<string>(current.seenIds);
    for (const d of devices) {
      if (!d.isSelf) baseline.add(d.deviceId);
    }
    for (const c of controlledBy) {
      baseline.add(c.deviceId);
    }
    return {
      nextState: { initialized: true, seenIds: [...baseline].slice(-MAX_SEEN_IDS) },
      stateChanged: true,
      newArrivals: [],
    };
  }

  const seen = new Set(current.seenIds);
  const arrivalsById = new Map<string, NewDeviceArrival>();

  if (devices) {
    for (const d of devices) {
      if (d.isSelf || !d.online || seen.has(d.deviceId)) continue;
      arrivalsById.set(d.deviceId, {
        deviceId: d.deviceId,
        name: d.name,
        platform: d.platform,
        controlling: controllingIds.has(d.deviceId),
      });
    }
  }

  for (const c of controlledBy) {
    if (seen.has(c.deviceId)) continue;
    const existing = arrivalsById.get(c.deviceId);
    if (existing) {
      existing.controlling = true;
    } else {
      const fromList = devices?.find((d) => d.deviceId === c.deviceId);
      arrivalsById.set(c.deviceId, {
        deviceId: c.deviceId,
        name: fromList?.name || c.name,
        platform: fromList?.platform ?? null,
        controlling: true,
      });
    }
  }

  return {
    nextState: current,
    stateChanged: false,
    newArrivals: [...arrivalsById.values()],
  };
}

export function markDevicesSeen(
  current: SeenDeviceAccountState,
  deviceIds: readonly string[],
): SeenDeviceAccountState {
  if (deviceIds.length === 0) return current;
  const next = new Set(current.seenIds);
  let changed = !current.initialized;
  for (const id of deviceIds) {
    if (id && !next.has(id)) {
      next.add(id);
      changed = true;
    }
  }
  if (!changed) return current;
  return { initialized: true, seenIds: [...next].slice(-MAX_SEEN_IDS) };
}

export function removeSeenDevice(
  current: SeenDeviceAccountState,
  deviceId: string,
): SeenDeviceAccountState {
  if (!current.seenIds.includes(deviceId)) return current;
  return {
    initialized: current.initialized,
    seenIds: current.seenIds.filter((id) => id !== deviceId),
  };
}

const stateCache = new Map<string, SeenDeviceAccountState>();
const listeners = new Set<() => void>();
let storageListenerInstalled = false;
let version = 0;

function notify() {
  version += 1;
  for (const fn of listeners) fn();
}

function ensureStorageListener() {
  if (storageListenerInstalled || typeof window === 'undefined') return;
  storageListenerInstalled = true;
  window.addEventListener('storage', (event) => {
    if (!event.key || !event.key.startsWith(STORAGE_PREFIX)) return;
    const accountKey = event.key.slice(STORAGE_PREFIX.length);
    stateCache.set(accountKey, readStoredState(accountKey));
    notify();
  });
}

function getAccountState(accountKey: string): SeenDeviceAccountState {
  ensureStorageListener();
  const cached = stateCache.get(accountKey);
  if (cached) return cached;
  const loaded = readStoredState(accountKey);
  stateCache.set(accountKey, loaded);
  return loaded;
}

function setAccountState(accountKey: string, next: SeenDeviceAccountState) {
  stateCache.set(accountKey, next);
  writeStoredState(accountKey, next);
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function acknowledgeNewDevices(accountKey: string | null, deviceIds: readonly string[]): void {
  if (!accountKey || deviceIds.length === 0) return;
  const current = getAccountState(accountKey);
  const next = markDevicesSeen(current, deviceIds);
  if (next !== current) setAccountState(accountKey, next);
}

export function forgetSeenDevice(accountKey: string | null, deviceId: string): void {
  if (!accountKey || !deviceId) return;
  const current = getAccountState(accountKey);
  const next = removeSeenDevice(current, deviceId);
  if (next !== current) setAccountState(accountKey, next);
}

export function __resetDeviceSeenRegistryForTests(): void {
  stateCache.clear();
  listeners.clear();
  version += 1;
}

export function useNewDeviceArrival(): {
  accountKey: string | null;
  pendingNewDevices: readonly NewDeviceArrival[];
  acknowledgeAll: () => void;
  acknowledgeIds: (ids: readonly string[]) => void;
} {
  const { mode, dataOwnerId } = useAuth();
  const accountKey = mode === 'cloud' && dataOwnerId ? dataOwnerId : null;
  const devices = useDeviceLinkDeviceList();
  const authoritative = useDeviceLinkDeviceListAuthoritative();
  const controlledBy = useControlledBy();
  const snapVersion = useSyncExternalStore(subscribe, () => version, () => version);

  const reconciled = useMemo(() => {
    void snapVersion;
    if (!accountKey) {
      return { nextState: EMPTY_STATE, stateChanged: false, newArrivals: [] as NewDeviceArrival[] };
    }
    return reconcileSeenDevices(getAccountState(accountKey), {
      devices,
      authoritative,
      controlledBy,
    });
  }, [accountKey, devices, authoritative, controlledBy, snapVersion]);

  useEffect(() => {
    if (accountKey && reconciled.stateChanged) {
      setAccountState(accountKey, reconciled.nextState);
    }
  }, [accountKey, reconciled]);

  const acknowledgeIds = (ids: readonly string[]) => {
    acknowledgeNewDevices(accountKey, ids);
  };
  const acknowledgeAll = () => {
    acknowledgeNewDevices(
      accountKey,
      reconciled.newArrivals.map((d) => d.deviceId),
    );
  };

  return {
    accountKey,
    pendingNewDevices: reconciled.newArrivals,
    acknowledgeAll,
    acknowledgeIds,
  };
}
