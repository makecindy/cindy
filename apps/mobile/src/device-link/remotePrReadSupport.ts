import { DeviceLinkError, type LinkAcceptPayload } from '@cindy/device-link';

const REMOTE_PR_READ_CHANNELS = new Set([
  'git-context:pr-refs:list',
  'git-context:pr-status',
  'git-context:mr-status',
  'git-context:github-read',
]);

const IPC_ERROR_PREFIX_RE = /^(?:Error invoking remote method '[^']+':\s*)?(?:Error:\s*)?\[([A-Z0-9_]+)\]\s*([\s\S]*)$/;
const MAX_TRACKED_PEERS = 256;

export interface RemotePrChannelRefusal {
  code: 'CHANNEL_NOT_ALLOWED';
  message: string;
}

interface PeerRecord {
  missing: Map<string, RemotePrChannelRefusal>;
  version?: string;
  offer?: string;
}

export interface RemotePrReadSupportCache {
  isTrackedChannel(channel: string): boolean;
  getRefusal(deviceId: string, channel: string): RemotePrChannelRefusal | null;
  trackedDeviceIds(): string[];
  captureEpoch(deviceId: string): string;
  recordSuccess(deviceId: string, channel: string, capturedEpoch: string): void;
  recordFailure(
    deviceId: string,
    channel: string,
    error: unknown,
    capturedEpoch: string,
  ): RemotePrChannelRefusal | null;
  observePresence(
    deviceId: string,
    snap: { available: boolean; recovered?: boolean; appVersion?: string },
  ): void;
  observeLinkAccept(
    deviceId: string,
    accepted: Pick<LinkAcceptPayload, 'appVersion' | 'allowlistHash' | 'capabilities'>,
  ): void;
  forgetDevice(deviceId: string): void;
  clearAll(): void;
}

function normalizeChannelErrorCode(code: string | null): string | null {
  if (code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') return 'CHANNEL_NOT_ALLOWED';
  return code;
}

function normalizeErrorParts(error: unknown): { code: string | null; message: string } | null {
  if (!error) return null;
  const rawCode = typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : null;
  const rawMessage = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : null;
  if (rawMessage === null && rawCode === null) return null;
  let code = normalizeChannelErrorCode(rawCode);
  let message = (rawMessage ?? '').trim();
  const matched = IPC_ERROR_PREFIX_RE.exec(message);
  if (matched) {
    const matchedCode = normalizeChannelErrorCode(matched[1] ?? null);
    if (!code) code = matchedCode;
    if (!rawCode || matchedCode === code) {
      message = (matched[2] ?? '').trim();
    }
  }
  const nested = IPC_ERROR_PREFIX_RE.exec(message);
  if (nested && code && normalizeChannelErrorCode(nested[1] ?? null) === code) {
    message = (nested[2] ?? '').trim();
  }
  return { code, message };
}

export function extractRemotePrChannelRefusal(
  error: unknown,
  channel: string,
): RemotePrChannelRefusal | null {
  if (!REMOTE_PR_READ_CHANNELS.has(channel) || !isRemoteChannelRefusal(error, channel)) return null;
  return { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${channel}' not allowed remotely` };
}

export function isRemoteChannelRefusal(error: unknown, channel: string): boolean {
  const parts = normalizeErrorParts(error);
  return parts?.code === 'CHANNEL_NOT_ALLOWED' && parts.message === `channel '${channel}' not allowed remotely`;
}

function linkAcceptOfferKey(
  accepted: Pick<LinkAcceptPayload, 'allowlistHash' | 'capabilities'>,
): string {
  const capabilities = Array.isArray(accepted.capabilities)
    ? [...accepted.capabilities].sort()
    : [];
  return JSON.stringify([accepted.allowlistHash ?? null, capabilities]);
}

export function createRemotePrReadSupportCache(): RemotePrReadSupportCache {
  const peers = new Map<string, PeerRecord>();
  const deviceForgetSeq = new Map<string, number>();
  let clearAllGeneration = 0;
  let nextForgetSeq = 0;
  let evictionFloor = 0;

  const currentEpoch = (deviceId: string): string =>
    `${clearAllGeneration}:${deviceForgetSeq.get(deviceId) ?? evictionFloor}`;

  const bumpDeviceForgetSeq = (deviceId: string): void => {
    nextForgetSeq += 1;
    if (deviceForgetSeq.has(deviceId)) {
      deviceForgetSeq.delete(deviceId);
    } else if (deviceForgetSeq.size >= MAX_TRACKED_PEERS) {
      const oldest = deviceForgetSeq.entries().next().value;
      if (oldest) {
        const [evictedId, evictedSeq] = oldest;
        deviceForgetSeq.delete(evictedId);
        if (evictedSeq > evictionFloor) evictionFloor = evictedSeq;
      }
    }
    deviceForgetSeq.set(deviceId, nextForgetSeq);
  };

  const invalidatePeer = (deviceId: string): void => {
    peers.delete(deviceId);
    bumpDeviceForgetSeq(deviceId);
  };

  const ensurePeer = (deviceId: string): PeerRecord => {
    const existing = peers.get(deviceId);
    if (existing) return existing;
    if (peers.size >= MAX_TRACKED_PEERS) {
      const oldestPeerId = peers.keys().next().value;
      if (oldestPeerId !== undefined) {
        invalidatePeer(oldestPeerId);
      }
    }
    const created: PeerRecord = { missing: new Map() };
    peers.set(deviceId, created);
    return created;
  };

  const clearAll = (): void => {
    peers.clear();
    deviceForgetSeq.clear();
    evictionFloor = 0;
    clearAllGeneration += 1;
  };

  return {
    isTrackedChannel(channel: string): boolean {
      return REMOTE_PR_READ_CHANNELS.has(channel);
    },

    getRefusal(deviceId: string, channel: string): RemotePrChannelRefusal | null {
      if (!REMOTE_PR_READ_CHANNELS.has(channel)) return null;
      return peers.get(deviceId)?.missing.get(channel) ?? null;
    },

    trackedDeviceIds(): string[] {
      return [...peers.keys()];
    },

    captureEpoch(deviceId: string): string {
      return currentEpoch(deviceId);
    },

    recordSuccess(deviceId: string, channel: string, capturedEpoch: string): void {
      if (!REMOTE_PR_READ_CHANNELS.has(channel)) return;
      if (currentEpoch(deviceId) !== capturedEpoch) return;
      peers.get(deviceId)?.missing.delete(channel);
    },

    recordFailure(
      deviceId: string,
      channel: string,
      error: unknown,
      capturedEpoch: string,
    ): RemotePrChannelRefusal | null {
      const refusal = extractRemotePrChannelRefusal(error, channel);
      if (!refusal) return null;
      if (currentEpoch(deviceId) !== capturedEpoch) return null;
      const peer = ensurePeer(deviceId);
      peer.missing.set(channel, refusal);
      return refusal;
    },

    observePresence(
      deviceId: string,
      snap: { available: boolean; recovered?: boolean; appVersion?: string },
    ): void {
      if (!snap.available || snap.recovered) {
        invalidatePeer(deviceId);
        if (snap.available && typeof snap.appVersion === 'string' && snap.appVersion.length > 0) {
          ensurePeer(deviceId).version = snap.appVersion;
        }
        return;
      }
      if (typeof snap.appVersion === 'string' && snap.appVersion.length > 0) {
        const existing = peers.get(deviceId);
        if (existing && existing.version !== undefined && existing.version !== snap.appVersion) {
          invalidatePeer(deviceId);
          ensurePeer(deviceId).version = snap.appVersion;
        } else {
          ensurePeer(deviceId).version = snap.appVersion;
        }
      }
    },

    observeLinkAccept(
      deviceId: string,
      accepted: Pick<LinkAcceptPayload, 'appVersion' | 'allowlistHash' | 'capabilities'>,
    ): void {
      const version = typeof accepted.appVersion === 'string' && accepted.appVersion.length > 0
        ? accepted.appVersion
        : undefined;
      const offer = linkAcceptOfferKey(accepted);
      const existing = peers.get(deviceId);
      const offerChanged = !existing || existing.offer !== offer;
      const versionChanged = existing !== undefined
        && version !== undefined
        && existing.version !== undefined
        && existing.version !== version;
      if (versionChanged || offerChanged) {
        invalidatePeer(deviceId);
      }
      const peer = ensurePeer(deviceId);
      if (version !== undefined) peer.version = version;
      peer.offer = offer;
    },

    forgetDevice: invalidatePeer,
    clearAll,
  };
}

export function assertRemotePrReadAllowed(
  cache: RemotePrReadSupportCache,
  deviceId: string,
  channel: string,
): void {
  if (!cache.isTrackedChannel(channel)) return;
  const refused = cache.getRefusal(deviceId, channel);
  if (refused) {
    throw new DeviceLinkError(refused.code, refused.message);
  }
}

export async function runWithRemotePrReadSupport<T>(
  cache: RemotePrReadSupportCache,
  deviceId: string,
  channel: string,
  run: () => Promise<T>,
): Promise<T> {
  if (!cache.isTrackedChannel(channel)) return run();
  assertRemotePrReadAllowed(cache, deviceId, channel);
  const epoch = cache.captureEpoch(deviceId);
  try {
    const result = await run();
    cache.recordSuccess(deviceId, channel, epoch);
    return result;
  } catch (error) {
    cache.recordFailure(deviceId, channel, error, epoch);
    throw error;
  }
}

const defaultCache = createRemotePrReadSupportCache();

export function assertMobilePrReadAllowed(deviceId: string, channel: string): void {
  assertRemotePrReadAllowed(defaultCache, deviceId, channel);
}

export function runMobilePrReadWithSupportCache<T>(
  deviceId: string,
  channel: string,
  run: () => Promise<T>,
): Promise<T> {
  return runWithRemotePrReadSupport(defaultCache, deviceId, channel, run);
}

export function observeMobilePrReadPresence(
  deviceId: string,
  snap: { available: boolean; recovered?: boolean; appVersion?: string },
): void {
  defaultCache.observePresence(deviceId, snap);
}

export function observeMobilePrReadLinkAccept(
  deviceId: string,
  accepted: Pick<LinkAcceptPayload, 'appVersion' | 'allowlistHash' | 'capabilities'>,
): void {
  defaultCache.observeLinkAccept(deviceId, accepted);
}

export function forgetMobilePrReadSupportForDevice(deviceId: string): void {
  defaultCache.forgetDevice(deviceId);
}

export function trackedMobilePrReadSupportDeviceIds(): string[] {
  return defaultCache.trackedDeviceIds();
}

export function resetMobilePrReadSupportCache(): void {
  defaultCache.clearAll();
}
