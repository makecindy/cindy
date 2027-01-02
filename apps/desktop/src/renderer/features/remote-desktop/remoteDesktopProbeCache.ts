import {
  REMOTE_DESKTOP_CHANNEL,
  remoteDesktopRequiresEncryption,
  type RemoteDesktopCapabilities,
} from '@cindy/device-link';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { isTransientRemoteError } from '@/features/device-link/refreshRemoteSessions';
import { extractIpcError } from '@/utils/ipcError';
import { isHostWithoutRemoteDesktop } from '../../../shared/remoteDesktopDiagnostics';

export const CHECK_INTERRUPTED = 'remoteDesktop.shortcut.checkInterrupted';
export const OFFLINE = 'remoteDesktop.shortcut.offline';
const UNSUPPORTED = 'remoteDesktop.shortcut.unsupported';
export const RETRYABLE_PROBE_REASONS = new Set([CHECK_INTERRUPTED, OFFLINE, 'remoteDesktop.encryptionRequired']);
const PERMANENT_UNAVAILABLE_REASONS = new Set([
  'remoteDesktop.accessRevoked',
  'remoteDesktop.shortcut.controlDisabled',
  'remoteDesktop.remoteDisabled',
  'remoteDesktop.upgrade',
  'remoteDesktop.disabled',
]);

export const LIVE_SCREEN_FAILURE_BACKOFF_BASE_MS = 15_000;
export const LIVE_SCREEN_FAILURE_BACKOFF_MAX_MS = 120_000;

const NEGATIVE_PROBE_TTL_MS = 300_000;
const MAX_CACHED_DEVICES = 128;
const GET_STATE_HYDRATION_TIMEOUT_MS = 1_500;
const EMPTY_DIRECT_DEVICES: ReadonlySet<string> = new Set();

export type LocalLinkStatus = 'stopped' | 'connecting' | 'online';

export type PeerSuspendedReason =
  | 'peer-reset'
  | 'peer-offline'
  | 'peer-remote-disabled'
  | 'peer-desktop-disabled'
  | 'peer-control-disabled';

export type RemoteDesktopProbeReachability =
  | 'reachable'
  | 'hydrating'
  | 'connecting'
  | 'stopped'
  | PeerSuspendedReason;

export function nextLiveScreenFailureDelayMs(consecutiveFailures: number): number {
  const exponent = Math.max(0, consecutiveFailures - 1);
  return Math.min(
    LIVE_SCREEN_FAILURE_BACKOFF_BASE_MS * 2 ** exponent,
    LIVE_SCREEN_FAILURE_BACKOFF_MAX_MS,
  );
}

export function remoteDesktopDirectoryBlockedReason(
  deviceId: string,
  device:
    | {
        isSelf?: boolean;
        platform?: string | null;
        online: boolean;
        controlEnabled: boolean;
        remoteControlEnabled: boolean;
        remoteDesktopEnabled?: boolean;
      }
    | undefined,
  revoked: ReadonlySet<string>,
  unresponsive: ReadonlySet<string>,
  options?: { missingDeviceReason?: string | null },
): string | null {
  if (revoked.has(deviceId)) return 'remoteDesktop.accessRevoked';
  if (!device) return options?.missingDeviceReason ?? null;
  if (device.isSelf || isMobilePlatform(device.platform)) return UNSUPPORTED;
  if (!device.online) return OFFLINE;
  if (!device.controlEnabled) return 'remoteDesktop.shortcut.controlDisabled';
  if (!device.remoteControlEnabled) return 'remoteDesktop.remoteDisabled';
  if (device.remoteDesktopEnabled === false) return 'remoteDesktop.disabled';
  if (unresponsive.has(deviceId)) return 'remoteDesktop.shortcut.unresponsive';
  return null;
}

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

function remoteErrorDetail(error: unknown): string {
  const message = error && typeof error === 'object' && 'message' in error &&
    typeof error.message === 'string' ? error.message : '';
  const detail = message.startsWith('Error invoking remote method ')
    ? message.split(': Error: ').at(-1) ?? ''
    : message;
  return (detail.startsWith('[IPC_ERROR]') ? detail.slice('[IPC_ERROR]'.length) : detail).trim();
}

export function remoteDesktopAvailabilityError(error: unknown): string {
  if (isHostWithoutRemoteDesktop(remoteErrorDetail(error))) return UNSUPPORTED;
  const parsed = extractIpcError(error);
  const code = parsed
    ? parsed.code + ' ' + parsed.message
    : error instanceof Error
      ? error.message
      : '';
  if (code.includes('ACCESS_REVOKED')) return 'remoteDesktop.accessRevoked';
  if (code.includes('CONTROL_DISABLED')) return 'remoteDesktop.shortcut.controlDisabled';
  if (code.includes('REMOTE_DISABLED')) return 'remoteDesktop.remoteDisabled';
  if (code.includes('DESKTOP_ENCRYPTION_REQUIRED') || remoteDesktopRequiresEncryption(parsed?.code, code))
    return 'remoteDesktop.encryptionRequired';
  if (code.includes('CHANNEL_NOT_ALLOWED')) return 'remoteDesktop.upgrade';
  if (code.includes('DESKTOP_DISABLED')) return 'remoteDesktop.disabled';
  if (code.includes('PEER_OFFLINE') || code.includes('DEVICE_OFFLINE')) return OFFLINE;
  if (
    isTransientRemoteError(error) ||
    code.includes('DEVICE_UNRESPONSIVE') ||
    code.includes('DEVICE_LINK_BUSY')
  )
    return CHECK_INTERRUPTED;
  return 'remoteDesktop.shortcut.checkFailed';
}

export function liveScreenFailureScope(error: unknown): 'device' | 'screens' | 'retry' {
  if (PERMANENT_UNAVAILABLE_REASONS.has(remoteDesktopAvailabilityError(error))) return 'device';
  const code = remoteErrorDetail(error).split(/\s+/, 1)[0];
  switch (code) {
    case 'DESKTOP_SCREEN_UNAVAILABLE':
      return 'screens';
    case '[NOT_SUPPORTED]':
    case 'NOT_SUPPORTED':
    case 'DESKTOP_UNAVAILABLE':
    case 'DESKTOP_DELEGATED_TO_DAEMON':
      return 'device';
    default:
      return 'retry';
  }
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

function fingerprintRemoteDesktopEnabled(fingerprint: string | undefined): boolean | undefined {
  if (!fingerprint) return undefined;
  const separator = fingerprint.lastIndexOf('\0');
  if (separator < 0) return undefined;
  const flag = fingerprint.slice(separator + 1);
  if (flag === 'true') return true;
  if (flag === 'false') return false;
  return undefined;
}

function isLinkStatus(value: unknown): value is LocalLinkStatus {
  return value === 'stopped' || value === 'connecting' || value === 'online';
}

function toDirectDeviceSet(ids: readonly string[] | undefined): ReadonlySet<string> {
  if (!ids || ids.length === 0) return EMPTY_DIRECT_DEVICES;
  return new Set(ids);
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

export interface CachedRemoteDesktopCapabilities {
  deviceId: string;
  fingerprint: string;
  resetEpoch: number;
  checkedAt: number;
  capabilities: RemoteDesktopCapabilities | null;
  reason: string | null;
  linkInterrupted?: boolean;
}

function isNegativeProbe(entry: CachedRemoteDesktopCapabilities): boolean {
  return (
    entry.capabilities === null &&
    entry.reason !== null &&
    !RETRYABLE_PROBE_REASONS.has(entry.reason)
  );
}

function isExpiredProbe(entry: CachedRemoteDesktopCapabilities): boolean {
  if (!isNegativeProbe(entry)) return false;
  if (entry.reason === UNSUPPORTED && !entry.linkInterrupted) return false;
  const age = Date.now() - entry.checkedAt;
  return age < 0 || age >= NEGATIVE_PROBE_TTL_MS;
}

type ResetCause = 'link' | 'invalidate';

interface CachedRemoteDesktopScreens {
  raw: unknown;
  fetchedAt: number;
}

interface ObservedPeerPresence {
  online: boolean;
  remoteControlEnabled: boolean;
  remoteDesktopEnabled: boolean | undefined;
}

export interface RemoteDesktopProbeApi {
  invoke: (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>;
  getState?: () => Promise<
    { linkStatus?: unknown; directDataDeviceIds?: readonly string[] } | null | undefined
  >;
  onStatusChanged?: (
    cb: (payload: {
      status: LocalLinkStatus;
      directDataDeviceIds?: readonly string[];
      dataPathChangedDeviceId?: string;
    }) => void,
  ) => () => void;
  onDeviceDirectoryInvalidated?: (cb: () => void) => () => void;
  onPeerLinkReset?: (cb: (payload: { deviceId: string; offline?: boolean }) => void) => () => void;
  onPeerLinkReopened?: (cb: (payload: { deviceId: string }) => void) => () => void;
  onControlTargetChanged?: (
    cb: (payload: { deviceId: string; enabled: boolean }) => void,
  ) => () => void;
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
  getDeviceReachability(deviceId: string): RemoteDesktopProbeReachability;
  getCapabilitySnapshot(deviceId: string): CachedRemoteDesktopCapabilities | 'expired' | null;
  getCachedCapabilities(deviceId: string): CachedRemoteDesktopCapabilities | null;
  probeCapabilities(
    deviceId: string,
    fingerprint: string,
    options?: { force?: boolean },
  ): Promise<CachedRemoteDesktopCapabilities>;
  markCapabilitiesUnavailable(expected: CachedRemoteDesktopCapabilities, error: unknown): void;
  invalidateDevice(deviceId: string): void;
  clearPeerReset(deviceId: string): void;
  clearDeviceForBlockedReason(deviceId: string, blockedReason: string): void;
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
  const observedPresence = new Map<string, ObservedPeerPresence>();
  const peerSuspendedReason = new Map<string, PeerSuspendedReason>();
  const deviceEpochs = new Map<string, number>();
  const hasGetState = typeof api.getState === 'function';
  let localLinkStatus: LocalLinkStatus | null = null;
  let directDataDeviceIds: ReadonlySet<string> = EMPTY_DIRECT_DEVICES;
  let hydrated = false;
  let hydrationFailed = false;
  let statusPushSeen = false;
  let hydrationSeq = 0;
  let hydrationTimer: ReturnType<typeof setTimeout> | null = null;
  let globalEpoch = 0;
  const subscribers = new Set<() => void>();
  let detachListeners: (() => void) | null = null;

  const currentEpoch = (deviceId: string): number =>
    globalEpoch + (deviceEpochs.get(deviceId) ?? 0);

  const clearHydrationTimer = (): void => {
    if (hydrationTimer !== null) {
      clearTimeout(hydrationTimer);
      hydrationTimer = null;
    }
  };

  const getDeviceReachability = (deviceId: string): RemoteDesktopProbeReachability => {
    if (!isDataOwnerGenerationCurrent(owner)) return 'stopped';
    if (hasGetState && !statusPushSeen && !hydrated && !hydrationFailed) return 'hydrating';
    if (
      localLinkStatus !== null &&
      localLinkStatus !== 'online' &&
      !directDataDeviceIds.has(deviceId)
    ) {
      return localLinkStatus;
    }
    return peerSuspendedReason.get(deviceId) ?? 'reachable';
  };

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

  const getCapabilitySnapshot = (deviceId: string) => {
    if (!isDataOwnerGenerationCurrent(owner)) return null;
    const cached = capabilitiesByDevice.get(deviceId);
    if (!cached) return null;
    return isExpiredProbe(cached) ? 'expired' as const : cached;
  };

  const getCachedCapabilities = (deviceId: string) => {
    const snapshot = getCapabilitySnapshot(deviceId);
    return snapshot === 'expired' ? null : snapshot;
  };

  const resetCapability = (deviceId: string, cause: ResetCause): void => {
    const cached = cause === 'link' ? getCachedCapabilities(deviceId) : null;
    if (cached && isNegativeProbe(cached)) {
      capabilitiesByDevice.set(deviceId, {
        ...cached,
        resetEpoch: currentEpoch(deviceId),
        linkInterrupted: true,
      });
    } else {
      capabilitiesByDevice.delete(deviceId);
    }
  };

  const clearDeviceEntries = (deviceId: string, cause: ResetCause = 'invalidate'): boolean => {
    const hadState =
      capabilitiesByDevice.has(deviceId) ||
      capabilityInFlight.has(deviceId) ||
      screensByDevice.has(deviceId) ||
      screensInFlight.has(deviceId);
    deviceEpochs.set(deviceId, (deviceEpochs.get(deviceId) ?? 0) + 1);
    resetCapability(deviceId, cause);
    capabilityInFlight.delete(deviceId);
    screensByDevice.delete(deviceId);
    screensInFlight.delete(deviceId);
    return hadState;
  };

  const suspendDevice = (
    deviceId: string,
    reason: PeerSuspendedReason,
    cause: ResetCause = 'invalidate',
  ): void => {
    const previous = peerSuspendedReason.get(deviceId);
    peerSuspendedReason.set(deviceId, reason);
    trimMap(peerSuspendedReason, MAX_CACHED_DEVICES);
    const hadState = clearDeviceEntries(deviceId, cause);
    if (hadState || previous !== reason) notify();
  };

  const invalidateDevice = (deviceId: string): void => {
    const hadSuspension = peerSuspendedReason.delete(deviceId);
    const hadState = clearDeviceEntries(deviceId);
    if (hadState || hadSuspension) notify();
  };

  const clearPeerReset = (deviceId: string): void => {
    if (!isDataOwnerGenerationCurrent(owner)) return;
    if (peerSuspendedReason.get(deviceId) !== 'peer-reset') return;
    peerSuspendedReason.delete(deviceId);
    clearDeviceEntries(deviceId, 'link');
    notify();
  };

  const clearDirectPeerResets = (
    prevDirect: ReadonlySet<string>,
    nextDirect: ReadonlySet<string>,
    changedDeviceId: string | undefined,
  ): boolean => {
    let cleared = false;
    for (const id of nextDirect) {
      if (peerSuspendedReason.get(id) !== 'peer-reset') continue;
      if (!prevDirect.has(id) || changedDeviceId === id) {
        peerSuspendedReason.delete(id);
        clearDeviceEntries(id, 'link');
        cleared = true;
      }
    }
    return cleared;
  };

  const clearDeviceForBlockedReason = (deviceId: string, blockedReason: string): void => {
    const suspended = peerSuspendedReason.get(deviceId);
    const matchesSuspended =
      suspended === 'peer-reset' ||
      (blockedReason === OFFLINE && suspended === 'peer-offline') ||
      (blockedReason === 'remoteDesktop.remoteDisabled' && suspended === 'peer-remote-disabled') ||
      (blockedReason === 'remoteDesktop.disabled' && suspended === 'peer-desktop-disabled') ||
      (blockedReason === 'remoteDesktop.shortcut.controlDisabled' &&
        suspended === 'peer-control-disabled');
    const reachability = getDeviceReachability(deviceId);
    const directoryLostWithLink =
      (reachability === 'connecting' || reachability === 'stopped') &&
      (blockedReason === OFFLINE || blockedReason === 'remoteDesktop.shortcut.checkFailed');
    if (directoryLostWithLink) return;
    const hadSuspension = matchesSuspended ? peerSuspendedReason.delete(deviceId) : false;
    const hadState = clearDeviceEntries(deviceId);
    if (hadState || hadSuspension) notify();
  };

  const clearNonDirectState = (
    preservedDirect: ReadonlySet<string>,
    cause: ResetCause,
  ): boolean => {
    if (preservedDirect.size === 0) {
      const hadState =
        capabilitiesByDevice.size > 0 ||
        capabilityInFlight.size > 0 ||
        screensByDevice.size > 0 ||
        screensInFlight.size > 0 ||
        peerSuspendedReason.size > 0;
      globalEpoch += 1;
      for (const id of capabilitiesByDevice.keys()) resetCapability(id, cause);
      capabilityInFlight.clear();
      screensByDevice.clear();
      screensInFlight.clear();
      observedPresence.clear();
      peerSuspendedReason.clear();
      return hadState;
    }
    const candidateIds = new Set<string>();
    for (const id of capabilitiesByDevice.keys()) candidateIds.add(id);
    for (const id of capabilityInFlight.keys()) candidateIds.add(id);
    for (const id of screensByDevice.keys()) candidateIds.add(id);
    for (const id of screensInFlight.keys()) candidateIds.add(id);
    for (const id of observedPresence.keys()) candidateIds.add(id);
    for (const id of peerSuspendedReason.keys()) candidateIds.add(id);
    let changed = false;
    for (const id of candidateIds) {
      if (preservedDirect.has(id)) continue;
      if (clearDeviceEntries(id, cause)) changed = true;
      if (peerSuspendedReason.delete(id)) changed = true;
      observedPresence.delete(id);
    }
    return changed;
  };

  const startHydration = (): void => {
    if (!hasGetState || statusPushSeen || hydrated || hydrationFailed) return;
    clearHydrationTimer();
    const seq = ++hydrationSeq;
    hydrationTimer = setTimeout(() => {
      if (seq !== hydrationSeq || statusPushSeen || !isDataOwnerGenerationCurrent(owner)) return;
      hydrationTimer = null;
      hydrationSeq += 1;
      hydrationFailed = true;
      notify();
    }, GET_STATE_HYDRATION_TIMEOUT_MS);
    void Promise.resolve(api.getState!())
      .then((state) => {
        if (seq !== hydrationSeq || statusPushSeen || !isDataOwnerGenerationCurrent(owner)) return;
        clearHydrationTimer();
        if (!state || !isLinkStatus(state.linkStatus)) {
          hydrationFailed = true;
          notify();
          return;
        }
        hydrated = true;
        localLinkStatus = state.linkStatus;
        directDataDeviceIds = toDirectDeviceSet(state.directDataDeviceIds);
        if (localLinkStatus !== 'online') clearNonDirectState(directDataDeviceIds, 'link');
        notify();
      })
      .catch(() => {
        if (seq !== hydrationSeq || statusPushSeen || !isDataOwnerGenerationCurrent(owner)) return;
        clearHydrationTimer();
        hydrationFailed = true;
        notify();
      });
  };

  const ensureListeners = (): void => {
    if (detachListeners) return;
    const offStatus = api.onStatusChanged?.((payload) => {
      if (!isDataOwnerGenerationCurrent(owner) || !isLinkStatus(payload.status)) return;
      clearHydrationTimer();
      const prevStatus = localLinkStatus;
      const prevDirect = directDataDeviceIds;
      const nextDirect = toDirectDeviceSet(payload.directDataDeviceIds);
      const wasHydrating = hasGetState && !statusPushSeen && !hydrated && !hydrationFailed;
      statusPushSeen = true;
      hydrated = true;
      hydrationFailed = false;
      localLinkStatus = payload.status;
      directDataDeviceIds = nextDirect;
      const statusChanged = prevStatus !== payload.status;
      const directChanged = !sameStringSet(prevDirect, nextDirect);
      const clearedDirectPeerReset = clearDirectPeerResets(
        prevDirect,
        nextDirect,
        payload.dataPathChangedDeviceId,
      );
      if (payload.status !== 'online') {
        const cleared = clearNonDirectState(nextDirect, 'link');
        if (wasHydrating || statusChanged || directChanged || cleared || clearedDirectPeerReset) {
          notify();
        }
        return;
      }
      if (
        wasHydrating ||
        (prevStatus !== null && prevStatus !== 'online') ||
        clearedDirectPeerReset
      ) {
        notify();
      }
    });
    const offInvalidated = api.onDeviceDirectoryInvalidated?.(() => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (clearNonDirectState(EMPTY_DIRECT_DEVICES, 'invalidate')) notify();
    });
    const offPeerReset = api.onPeerLinkReset?.(({ deviceId, offline }) => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      suspendDevice(deviceId, offline === true ? 'peer-offline' : 'peer-reset', 'link');
    });
    const offPeerReopened = api.onPeerLinkReopened?.(({ deviceId }) => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      const suspended = peerSuspendedReason.get(deviceId);
      const hadSuspension =
        suspended === 'peer-reset' || suspended === 'peer-offline'
          ? peerSuspendedReason.delete(deviceId)
          : false;
      const hadState = clearDeviceEntries(deviceId, 'link');
      if (hadState || hadSuspension) notify();
    });
    const offControlTarget = api.onControlTargetChanged?.(({ deviceId, enabled }) => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (enabled === false) {
        suspendDevice(deviceId, 'peer-control-disabled');
        return;
      }
      if (enabled === true) {
        const hadSuspension =
          peerSuspendedReason.get(deviceId) === 'peer-control-disabled'
            ? peerSuspendedReason.delete(deviceId)
            : false;
        const hadState = clearDeviceEntries(deviceId);
        if (hadState || hadSuspension) notify();
      }
    });
    const offPresence = api.onPresenceChanged?.((snapshot) => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      const prevPresence = observedPresence.get(snapshot.deviceId);
      const suspended = peerSuspendedReason.get(snapshot.deviceId);
      const existing = capabilitiesByDevice.get(snapshot.deviceId);
      observedPresence.set(snapshot.deviceId, {
        online: snapshot.online,
        remoteControlEnabled: snapshot.remoteControlEnabled,
        remoteDesktopEnabled: snapshot.remoteDesktopEnabled,
      });
      trimMap(observedPresence, MAX_CACHED_DEVICES);
      if (!snapshot.online) {
        suspendDevice(snapshot.deviceId, 'peer-offline');
        return;
      }
      if (!snapshot.remoteControlEnabled) {
        suspendDevice(snapshot.deviceId, 'peer-remote-disabled');
        return;
      }
      if (snapshot.remoteDesktopEnabled === false) {
        suspendDevice(snapshot.deviceId, 'peer-desktop-disabled');
        return;
      }
      const prevRemoteDesktopEnabled =
        prevPresence?.remoteDesktopEnabled !== undefined
          ? prevPresence.remoteDesktopEnabled
          : fingerprintRemoteDesktopEnabled(existing?.fingerprint);
      const recoveredFromOffline = suspended === 'peer-offline' || prevPresence?.online === false;
      const recoveredFromRemoteDisabled =
        suspended === 'peer-remote-disabled' || prevPresence?.remoteControlEnabled === false;
      const recoveredFromDesktopDisabled =
        suspended === 'peer-desktop-disabled' ||
        (snapshot.remoteDesktopEnabled === true &&
          (prevRemoteDesktopEnabled === false ||
            (prevRemoteDesktopEnabled === undefined &&
              existing?.reason === 'remoteDesktop.disabled')));
      if (recoveredFromOffline || recoveredFromRemoteDisabled || recoveredFromDesktopDisabled) {
        const hadSuspension =
          suspended !== 'peer-control-disabled'
            ? peerSuspendedReason.delete(snapshot.deviceId)
            : false;
        const hadState = clearDeviceEntries(snapshot.deviceId);
        if (hadState || hadSuspension) notify();
      }
    });
    startHydration();
    detachListeners = () => {
      clearHydrationTimer();
      hydrationSeq += 1;
      hydrated = false;
      hydrationFailed = false;
      statusPushSeen = false;
      localLinkStatus = null;
      directDataDeviceIds = EMPTY_DIRECT_DEVICES;
      offStatus?.();
      offInvalidated?.();
      offPeerReset?.();
      offPeerReopened?.();
      offControlTarget?.();
      offPresence?.();
      detachListeners = null;
      clearNonDirectState(EMPTY_DIRECT_DEVICES, 'invalidate');
    };
  };

  const probeCapabilities = (
    deviceId: string,
    fingerprint: string,
    options?: { force?: boolean },
  ): Promise<CachedRemoteDesktopCapabilities> => {
    const epoch = currentEpoch(deviceId);
    if (getDeviceReachability(deviceId) !== 'reachable') {
      return Promise.resolve({
        deviceId, fingerprint, resetEpoch: epoch, checkedAt: Date.now(),
        capabilities: null, reason: CHECK_INTERRUPTED,
      });
    }
    if (!options?.force) {
      const cached = getCachedCapabilities(deviceId);
      if (cached && cached.fingerprint === fingerprint && cached.resetEpoch === epoch) {
        return Promise.resolve(cached);
      }
      const pending = capabilityInFlight.get(deviceId);
      if (pending && pending.fingerprint === fingerprint && pending.epoch === epoch) {
        return pending.promise;
      }
    }
    capabilitiesByDevice.delete(deviceId);
    screensInFlight.delete(deviceId);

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
          resetEpoch: epoch,
          checkedAt: Date.now(),
          capabilities,
          reason: remoteDesktopUnavailableReason(value),
        };
      })
      .catch((error: unknown): CachedRemoteDesktopCapabilities => ({
        deviceId,
        fingerprint,
        resetEpoch: epoch,
        checkedAt: Date.now(),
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

    capabilityInFlight.set(deviceId, { fingerprint, epoch, promise });
    return promise;
  };

  const readScreens = (
    deviceId: string,
    options?: { maxAgeMs?: number },
  ): Promise<unknown> => {
    if (getDeviceReachability(deviceId) !== 'reachable') {
      return Promise.reject(new Error('DEVICE_LINK_NOT_CONNECTED'));
    }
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
    getDeviceReachability,
    getCapabilitySnapshot,
    getCachedCapabilities,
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
        checkedAt: Date.now(),
        capabilities: null,
        reason: remoteDesktopAvailabilityError(error),
      };
      capabilitiesByDevice.set(deviceId, next);
      trimMap(capabilitiesByDevice, MAX_CACHED_DEVICES);
      notify();
    },
    invalidateDevice,
    clearPeerReset,
    clearDeviceForBlockedReason,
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
