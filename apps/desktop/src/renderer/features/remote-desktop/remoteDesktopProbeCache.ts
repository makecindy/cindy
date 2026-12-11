import { REMOTE_DESKTOP_CHANNEL, type RemoteDesktopCapabilities } from '@cindy/device-link';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { isTransientRemoteError } from '@/features/device-link/refreshRemoteSessions';
import { extractIpcError } from '@/utils/ipcError';

export const CHECK_INTERRUPTED = 'remoteDesktop.shortcut.checkInterrupted';
export const OFFLINE = 'remoteDesktop.shortcut.offline';
export const RETRYABLE_PROBE_REASONS = new Set([CHECK_INTERRUPTED, OFFLINE]);

const MAX_CACHED_DEVICES = 128;

export function remoteDesktopUnavailableReason(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return 'remoteDesktop.shortcut.checkFailed';
  const caps = value as Partial<RemoteDesktopCapabilities>;
  if (caps.version !== 1) return 'remoteDesktop.upgrade';
  if (typeof caps.enabled !== 'boolean') return 'remoteDesktop.shortcut.checkFailed';
  if (!caps.enabled) return 'remoteDesktop.disabled';
  if (caps.permissions?.screenRecording === 'missing')
    return 'remoteDesktop.shortcut.screenRecordingRequired';
  if (
    !Array.isArray(caps.displays) ||
    !caps.displays.some(
      (display) =>
        display &&
        typeof display.id === 'string' &&
        display.id.length > 0 &&
        Number.isFinite(display.width) &&
        display.width > 0 &&
        Number.isFinite(display.height) &&
        display.height > 0,
    )
  )
    return 'remoteDesktop.shortcut.noDisplay';
  return null;
}

export function remoteDesktopAvailabilityError(error: unknown): string {
  const parsed = extractIpcError(error);
  const code = parsed
    ? parsed.code + ' ' + parsed.message
    : error instanceof Error
      ? error.message
      : '';
  if (code.includes('ACCESS_REVOKED')) return 'remoteDesktop.accessRevoked';
  if (code.includes('CONTROL_DISABLED')) return 'remoteDesktop.shortcut.controlDisabled';
  if (code.includes('REMOTE_DISABLED')) return 'remoteDesktop.remoteDisabled';
  if (code.includes('CHANNEL_NOT_ALLOWED')) return 'remoteDesktop.upgrade';
  if (code.includes('DESKTOP_DISABLED')) return 'remoteDesktop.disabled';
  if (code.includes('PEER_OFFLINE') || code.includes('DEVICE_OFFLINE')) return OFFLINE;
  if (
    isTransientRemoteError(code) ||
    code.includes('DEVICE_UNRESPONSIVE') ||
    code.includes('DEVICE_LINK_BUSY')
  )
    return CHECK_INTERRUPTED;
  return 'remoteDesktop.shortcut.checkFailed';
}

export function remoteDesktopProbeFingerprint(device: {
  appVersion?: string | null;
  platform?: string | null;
  remoteDesktopEnabled?: boolean;
}): string {
  const version = device.appVersion ?? '';
  const platform = device.platform ?? '';
  const remoteDesktopFlag =
    device.remoteDesktopEnabled === undefined ? '' : String(device.remoteDesktopEnabled);
  return `${version}\0${platform}\0${remoteDesktopFlag}`;
}

export interface CachedRemoteDesktopCapabilities {
  deviceId: string;
  fingerprint: string;
  resetEpoch: number;
  capabilities: RemoteDesktopCapabilities | null;
  reason: string | null;
}

interface CachedRemoteDesktopScreens {
  raw: unknown;
  fetchedAt: number;
}

export interface RemoteDesktopProbeApi {
  invoke: (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>;
  onStatusChanged?: (cb: (payload: { status: 'stopped' | 'connecting' | 'online' }) => void) => () => void;
  onDeviceDirectoryInvalidated?: (cb: () => void) => () => void;
  onPeerLinkReset?: (cb: (payload: { deviceId: string }) => void) => () => void;
  onPresenceChanged?: (
    cb: (snapshot: {
      deviceId: string;
      online: boolean;
      remoteControlEnabled: boolean;
      remoteDesktopEnabled?: boolean;
    }) => void,
  ) => () => void;
}

export interface RemoteDesktopProbeHub {
  subscribe(listener: () => void): () => void;
  getResetEpoch(deviceId: string): number;
  getCachedCapabilities(deviceId: string): CachedRemoteDesktopCapabilities | null;
  probeCapabilities(
    deviceId: string,
    fingerprint: string,
    options?: { force?: boolean },
  ): Promise<CachedRemoteDesktopCapabilities>;
  markCapabilitiesUnavailable(expected: CachedRemoteDesktopCapabilities, error: unknown): void;
  invalidateDevice(deviceId: string): void;
  getCachedScreens(deviceId: string, maxAgeMs: number): CachedRemoteDesktopScreens | null;
  readScreens(deviceId: string, options?: { maxAgeMs?: number }): Promise<unknown>;
}

const hubsByOwner = new WeakMap<DataOwnerGeneration, WeakMap<object, RemoteDesktopProbeHub>>();

function trimMap<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function createProbeHub(
  owner: DataOwnerGeneration,
  api: RemoteDesktopProbeApi,
): RemoteDesktopProbeHub {
  const capabilitiesByDevice = new Map<string, CachedRemoteDesktopCapabilities>();
  const capabilityInFlight = new Map<
    string,
    { fingerprint: string; epoch: number; promise: Promise<CachedRemoteDesktopCapabilities> }
  >();
  const screensByDevice = new Map<string, CachedRemoteDesktopScreens>();
  const screensInFlight = new Map<string, { epoch: number; promise: Promise<unknown> }>();
  const deviceEpochs = new Map<string, number>();
  let globalEpoch = 0;
  const subscribers = new Set<() => void>();
  let detachListeners: (() => void) | null = null;

  const currentEpoch = (deviceId: string): number =>
    globalEpoch + (deviceEpochs.get(deviceId) ?? 0);

  const settleProbe = <Pending extends { promise: Promise<unknown>; epoch: number }>(
    requests: Map<string, Pending>,
    deviceId: string,
    promise: Promise<unknown>,
  ): boolean => {
    const pending = requests.get(deviceId);
    if (!pending || pending.promise !== promise) return false;
    requests.delete(deviceId);
    return isDataOwnerGenerationCurrent(owner) && currentEpoch(deviceId) === pending.epoch;
  };

  const notify = (): void => {
    for (const listener of subscribers) listener();
  };

  const invalidateDevice = (deviceId: string): void => {
    const hadState =
      capabilitiesByDevice.has(deviceId) ||
      capabilityInFlight.has(deviceId) ||
      screensByDevice.has(deviceId) ||
      screensInFlight.has(deviceId);
    deviceEpochs.set(deviceId, (deviceEpochs.get(deviceId) ?? 0) + 1);
    capabilitiesByDevice.delete(deviceId);
    capabilityInFlight.delete(deviceId);
    screensByDevice.delete(deviceId);
    screensInFlight.delete(deviceId);
    if (hadState) notify();
  };

  const invalidateAll = (): void => {
    const hadState =
      capabilitiesByDevice.size > 0 ||
      capabilityInFlight.size > 0 ||
      screensByDevice.size > 0 ||
      screensInFlight.size > 0;
    globalEpoch += 1;
    capabilitiesByDevice.clear();
    capabilityInFlight.clear();
    screensByDevice.clear();
    screensInFlight.clear();
    if (hadState) notify();
  };

  const ensureListeners = (): void => {
    if (detachListeners) return;
    const offStatus = api.onStatusChanged?.(({ status }) => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (status !== 'online') invalidateAll();
    });
    const offInvalidated = api.onDeviceDirectoryInvalidated?.(() => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      invalidateAll();
    });
    const offPeerReset = api.onPeerLinkReset?.(({ deviceId }) => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      invalidateDevice(deviceId);
    });
    const offPresence = api.onPresenceChanged?.((snapshot) => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      const existing = capabilitiesByDevice.get(snapshot.deviceId);
      if (
        !snapshot.online ||
        !snapshot.remoteControlEnabled ||
        snapshot.remoteDesktopEnabled === false ||
        (snapshot.remoteDesktopEnabled === true &&
          existing !== undefined &&
          existing.reason !== null)
      ) {
        invalidateDevice(snapshot.deviceId);
      }
    });
    detachListeners = () => {
      offStatus?.();
      offInvalidated?.();
      offPeerReset?.();
      offPresence?.();
      detachListeners = null;
      invalidateAll();
    };
  };

  const probeCapabilities = (
    deviceId: string,
    fingerprint: string,
    options?: { force?: boolean },
  ): Promise<CachedRemoteDesktopCapabilities> => {
    const epoch = currentEpoch(deviceId);
    if (!options?.force) {
      const cached = capabilitiesByDevice.get(deviceId);
      if (cached && cached.fingerprint === fingerprint && cached.resetEpoch === epoch) {
        return Promise.resolve(cached);
      }
      const pending = capabilityInFlight.get(deviceId);
      if (pending && pending.fingerprint === fingerprint && pending.epoch === epoch) {
        return pending.promise;
      }
    } else {
      capabilitiesByDevice.delete(deviceId);
      capabilityInFlight.delete(deviceId);
    }

    const requestEpoch = currentEpoch(deviceId);
    const promise = api
      .invoke(deviceId, REMOTE_DESKTOP_CHANNEL, [{ op: 'capabilities' }])
      .then((value): CachedRemoteDesktopCapabilities => {
        const capabilities =
          value && typeof value === 'object' && !Array.isArray(value)
            ? (value as RemoteDesktopCapabilities)
            : null;
        return {
          deviceId,
          fingerprint,
          resetEpoch: requestEpoch,
          capabilities,
          reason: remoteDesktopUnavailableReason(value),
        };
      })
      .catch((error: unknown): CachedRemoteDesktopCapabilities => ({
        deviceId,
        fingerprint,
        resetEpoch: requestEpoch,
        capabilities: null,
        reason: remoteDesktopAvailabilityError(error),
      }))
      .then((result) => {
        if (settleProbe(capabilityInFlight, deviceId, promise)) {
          capabilitiesByDevice.set(deviceId, result);
          trimMap(capabilitiesByDevice, MAX_CACHED_DEVICES);
          notify();
        }
        return result;
      });

    capabilityInFlight.set(deviceId, { fingerprint, epoch: requestEpoch, promise });
    return promise;
  };

  const readScreens = (
    deviceId: string,
    options?: { maxAgeMs?: number },
  ): Promise<unknown> => {
    const maxAgeMs = options?.maxAgeMs ?? 0;
    const cached = screensByDevice.get(deviceId);
    if (cached && maxAgeMs > 0 && Date.now() - cached.fetchedAt < maxAgeMs) {
      return Promise.resolve(cached.raw);
    }
    const epoch = currentEpoch(deviceId);
    const pending = screensInFlight.get(deviceId);
    if (pending && pending.epoch === epoch) {
      return pending.promise;
    }
    const promise = api
      .invoke(deviceId, REMOTE_DESKTOP_CHANNEL, [{ op: 'screens' }])
      .then((raw) => {
        if (settleProbe(screensInFlight, deviceId, promise)) {
          screensByDevice.set(deviceId, { raw, fetchedAt: Date.now() });
          trimMap(screensByDevice, MAX_CACHED_DEVICES);
        }
        return raw;
      })
      .catch((error: unknown) => {
        if (settleProbe(screensInFlight, deviceId, promise)) screensByDevice.delete(deviceId);
        throw error;
      });
    screensInFlight.set(deviceId, { epoch, promise });
    return promise;
  };

  return {
    subscribe(listener) {
      subscribers.add(listener);
      ensureListeners();
      return () => {
        subscribers.delete(listener);
        if (subscribers.size !== 0) return;
        const detach = detachListeners;
        queueMicrotask(() => {
          if (subscribers.size === 0 && detachListeners === detach) detach?.();
        });
      };
    },
    getResetEpoch: currentEpoch,
    getCachedCapabilities(deviceId) {
      if (!isDataOwnerGenerationCurrent(owner)) return null;
      return capabilitiesByDevice.get(deviceId) ?? null;
    },
    probeCapabilities,
    markCapabilitiesUnavailable(expected, error) {
      const { deviceId } = expected;
      if (
        !isDataOwnerGenerationCurrent(owner) ||
        capabilitiesByDevice.get(deviceId) !== expected ||
        capabilityInFlight.has(deviceId)
      ) return;
      const next: CachedRemoteDesktopCapabilities = {
        ...expected,
        capabilities: null,
        reason: remoteDesktopAvailabilityError(error),
      };
      capabilitiesByDevice.set(deviceId, next);
      trimMap(capabilitiesByDevice, MAX_CACHED_DEVICES);
      notify();
    },
    invalidateDevice,
    getCachedScreens(deviceId, maxAgeMs) {
      if (!isDataOwnerGenerationCurrent(owner)) return null;
      const cached = screensByDevice.get(deviceId);
      if (!cached || Date.now() - cached.fetchedAt >= maxAgeMs) return null;
      return cached;
    },
    readScreens,
  };
}

export function getRemoteDesktopProbeHub(
  api: RemoteDesktopProbeApi | undefined,
): RemoteDesktopProbeHub | null {
  if (!api || typeof api !== 'object') return null;
  const owner = getDataOwnerGeneration();
  let byApi = hubsByOwner.get(owner);
  if (!byApi) {
    byApi = new WeakMap();
    hubsByOwner.set(owner, byApi);
  }
  let hub = byApi.get(api);
  if (!hub) {
    hub = createProbeHub(owner, api);
    byApi.set(api, hub);
  }
  return hub;
}
