import {
  DeviceLinkError,
  PEER_APP_UPDATE_CHANNEL,
  parsePeerAppUpdateInstallAccepted,
  parsePeerAppUpdateStatus,
  peerAppUpdateErrorCode,
  type DeviceView,
  type PeerAppUpdateErrorCode,
  type PeerAppUpdateRequest,
  type PeerAppUpdateStatus,
} from '@cindy/device-link';
import { isCindyApp } from '@cindy/maker-shared/device-list';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import type { DeviceLinkInvokeOptions } from './DeviceLinkContext';
import { isDesktopDevicePlatform } from './machineStatusPresentation';
import {
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from './selfHostedRelayRouting';

export type PeerUpdateEntry =
  | { kind: 'checking' }
  | {
      kind: 'available';
      currentVersion: string;
      targetVersion: string;
      busy: boolean;
      platform?: string;
      ready: boolean;
    }
  | {
      kind: 'updating';
      phase: 'downloading' | 'relaunching';
      currentVersion: string;
      targetVersion: string;
    }
  | { kind: 'up-to-date'; currentVersion: string }
  | { kind: 'unsupported' }
  | { kind: 'unavailable' };

export interface PeerUpdateConfirmTarget {
  deviceId: string;
  deviceName: string;
  currentVersion: string;
  targetVersion: string;
  busy: boolean;
  platform?: string;
}

export type StartPeerUpdateResult =
  | { ok: true; state: 'downloading' | 'relaunching'; targetVersion: string }
  | { ok: false; code: PeerAppUpdateErrorCode | 'UNREACHABLE' };

export type PeerAppUpdateInvoker = <T = unknown>(
  deviceId: string,
  channel: string,
  args?: unknown[],
  opts?: DeviceLinkInvokeOptions,
) => Promise<T>;

const SEMVER_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const DEV_PRERELEASE_PATTERN = /(?:^|[.-])dev(?:[.-]|$)/i;

export function isNonDevAppVersion(version: string | null | undefined): boolean {
  if (typeof version !== 'string') return false;
  const trimmed = version.trim();
  if (!trimmed || trimmed === '0.0.0' || trimmed.startsWith('0.0.0-')) return false;
  if (!SEMVER_PATTERN.test(trimmed)) return false;
  const dash = trimmed.indexOf('-');
  if (dash !== -1) {
    const prerelease = trimmed.slice(dash + 1).split('+')[0] ?? '';
    if (DEV_PRERELEASE_PATTERN.test(prerelease)) return false;
  }
  return true;
}

export function canProbeMobilePeerUpdate(
  device: Pick<DeviceView, 'app' | 'appVersion' | 'online' | 'platform' | 'remoteControlEnabled' | 'isSelf'>,
  canOpen: boolean,
): boolean {
  return (
    canOpen
    && !device.isSelf
    && device.online
    && device.remoteControlEnabled
    && isCindyApp(device.app)
    && isDesktopDevicePlatform(device.platform)
    && isNonDevAppVersion(device.appVersion)
  );
}

export const PEER_UPDATE_PROBE_COOLDOWN_MS = 15_000;
const MAX_CONCURRENT_PROBES = 4;
const WATCH_DOWNLOAD_INTERVAL_MS = 3_000;
const WATCH_RELAUNCH_INTERVAL_MS = 4_000;
const MAX_DOWNLOAD_TICKS = 60;
const MAX_RELAUNCH_TICKS = 5;

interface Snapshot {
  entries: ReadonlyMap<string, PeerUpdateEntry>;
}

const entries = new Map<string, PeerUpdateEntry>();
const probedAt = new Map<string, number>();
const probing = new Map<string, Promise<PeerUpdateEntry>>();
const probingVersion = new Map<string, string>();
const watchAbort = new Map<string, () => void>();

function dropInflightProbe(deviceId: string): void {
  probing.delete(deviceId);
  probingVersion.delete(deviceId);
}
let snapshot: Snapshot = { entries: new Map() };
const listeners = new Set<() => void>();

function publish(): void {
  snapshot = { entries: new Map(entries) };
  for (const listener of listeners) listener();
}

function setEntry(deviceId: string, entry: PeerUpdateEntry | null): void {
  if (entry) entries.set(deviceId, entry);
  else entries.delete(deviceId);
  publish();
}

function clearAllState(): void {
  for (const stop of watchAbort.values()) stop();
  watchAbort.clear();
  entries.clear();
  probedAt.clear();
  probing.clear();
  probingVersion.clear();
  publish();
}

subscribeMobileAuthOwner(() => {
  clearAllState();
});

subscribeSelfHostedRelayRoute(() => {
  clearAllState();
});

export const peerAppUpdateStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  getSnapshot(): Snapshot {
    return snapshot;
  },
  resetForTests(): void {
    clearAllState();
  },
};

function entryFromStatus(status: PeerAppUpdateStatus): PeerUpdateEntry {
  switch (status.state) {
    case 'available':
    case 'ready':
      if (!status.targetVersion) return { kind: 'unavailable' };
      return {
        kind: 'available',
        currentVersion: status.currentVersion,
        targetVersion: status.targetVersion,
        busy: status.busy === true,
        platform: status.platform,
        ready: status.state === 'ready',
      };
    case 'downloading':
    case 'relaunching':
      if (!status.targetVersion) return { kind: 'unavailable' };
      return {
        kind: 'updating',
        phase: status.state,
        currentVersion: status.currentVersion,
        targetVersion: status.targetVersion,
      };
    case 'up-to-date':
      return { kind: 'up-to-date', currentVersion: status.currentVersion };
    case 'unsupported':
      return { kind: 'unsupported' };
    case 'failed':
      return { kind: 'unavailable' };
  }
}

function isUnsupportedChannelError(error: unknown): boolean {
  const code = error instanceof DeviceLinkError
    ? String(error.code)
    : (error as { code?: unknown } | null)?.code;
  return code === 'CHANNEL_NOT_ALLOWED' || code === 'UNSUPPORTED_CAPABILITY';
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : '';
}

async function askPeerUpdate(
  invoke: PeerAppUpdateInvoker,
  deviceId: string,
  request: PeerAppUpdateRequest,
): Promise<{ ok: true; result: unknown } | { ok: false; unsupported: boolean; message: string }> {
  try {
    const result = await invoke<unknown>(deviceId, PEER_APP_UPDATE_CHANNEL, [request], {
      background: true,
      noResultCache: true,
    });
    return { ok: true, result };
  } catch (error) {
    return {
      ok: false,
      unsupported: isUnsupportedChannelError(error),
      message: errorMessageOf(error),
    };
  }
}

export function syncMobilePeerUpdateVersion(deviceId: string, observedVersion: string | null | undefined): void {
  const clean = typeof observedVersion === 'string' ? observedVersion.trim() : '';
  if (!clean) return;
  const inflightVersion = probingVersion.get(deviceId);
  if (probing.has(deviceId) && inflightVersion !== undefined && inflightVersion !== clean) {
    dropInflightProbe(deviceId);
  }
  const current = entries.get(deviceId);
  if (!current || !('currentVersion' in current) || current.currentVersion === clean) return;
  watchAbort.get(deviceId)?.();
  dropInflightProbe(deviceId);
  if ((current.kind === 'updating' || current.kind === 'available') && current.targetVersion === clean) {
    probedAt.set(deviceId, Date.now());
    setEntry(deviceId, { kind: 'up-to-date', currentVersion: clean });
    return;
  }
  probedAt.delete(deviceId);
  setEntry(deviceId, null);
}

export async function probeMobilePeerUpdate(
  invoke: PeerAppUpdateInvoker,
  deviceId: string,
  options: { force?: boolean; observedVersion?: string | null; now?: () => number } = {},
): Promise<PeerUpdateEntry> {
  const now = options.now ?? Date.now;
  syncMobilePeerUpdateVersion(deviceId, options.observedVersion);
  const existing = entries.get(deviceId);

  if (existing?.kind === 'updating' && watchAbort.has(deviceId) && !options.force) {
    return existing;
  }

  const last = probedAt.get(deviceId) ?? 0;
  if (!options.force && existing && existing.kind !== 'checking' && now() - last < PEER_UPDATE_PROBE_COOLDOWN_MS) {
    return existing;
  }

  const inflight = probing.get(deviceId);
  if (inflight) return inflight;

  const owner = getMobileAuthOwner();
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  if (!existing) {
    setEntry(deviceId, { kind: 'checking' });
  }

  const req = askPeerUpdate(invoke, deviceId, { action: 'status' }).then((reply) => {
    const stillCurrent = probing.get(deviceId) === req;
    if (stillCurrent) dropInflightProbe(deviceId);
    if (!isMobileAuthOwnerCurrent(owner) || getSelfHostedRelayRouteGeneration() !== relayGeneration) {
      return { kind: 'unavailable' } as PeerUpdateEntry;
    }
    if (!stillCurrent) {
      return entries.get(deviceId) ?? ({ kind: 'unavailable' } as PeerUpdateEntry);
    }
    let next: PeerUpdateEntry;
    if (!reply.ok) {
      next = reply.unsupported ? { kind: 'unsupported' } : { kind: 'unavailable' };
    } else {
      const parsed = parsePeerAppUpdateStatus(reply.result);
      next = parsed ? entryFromStatus(parsed) : { kind: 'unavailable' };
    }
    if (entries.get(deviceId)?.kind === 'updating' && watchAbort.has(deviceId) && next.kind !== 'updating') {
      return entries.get(deviceId)!;
    }
    probedAt.set(deviceId, now());
    setEntry(deviceId, next);
    if (next.kind === 'updating' && !watchAbort.has(deviceId)) {
      watchUpdatingPeer(invoke, deviceId, next.targetVersion, next.phase, owner, relayGeneration);
    }
    return next;
  });

  probing.set(deviceId, req);
  const observed = typeof options.observedVersion === 'string' ? options.observedVersion.trim() : '';
  if (observed) probingVersion.set(deviceId, observed);
  else probingVersion.delete(deviceId);
  return req;
}

export async function probeMobilePeerUpdates(
  invoke: PeerAppUpdateInvoker,
  targets: readonly { deviceId: string; observedVersion?: string | null }[],
  options: { force?: boolean; now?: () => number; shouldContinue?: () => boolean } = {},
): Promise<void> {
  if (targets.length === 0) return;
  const owner = getMobileAuthOwner();
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  const canContinue = () =>
    isMobileAuthOwnerCurrent(owner)
    && getSelfHostedRelayRouteGeneration() === relayGeneration
    && (options.shouldContinue?.() ?? true);
  let cursor = 0;
  const workerCount = Math.min(MAX_CONCURRENT_PROBES, targets.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < targets.length && canContinue()) {
      const target = targets[cursor++];
      if (target) {
        await probeMobilePeerUpdate(invoke, target.deviceId, {
          force: options.force,
          observedVersion: target.observedVersion,
          now: options.now,
        });
      }
    }
  });
  await Promise.all(workers);
}

function watchUpdatingPeer(
  invoke: PeerAppUpdateInvoker,
  deviceId: string,
  expectedVersion: string,
  initialPhase: 'downloading' | 'relaunching',
  owner: MobileAuthOwnerGeneration,
  relayGeneration: number,
  onBackgroundError?: (errorCode: string) => void,
): void {
  watchAbort.get(deviceId)?.();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let phase: 'downloading' | 'relaunching' = initialPhase;
  let ticks = 0;

  const isScopeCurrent = () =>
    isMobileAuthOwnerCurrent(owner) && getSelfHostedRelayRouteGeneration() === relayGeneration;

  const stop = () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    if (watchAbort.get(deviceId) === stop) watchAbort.delete(deviceId);
  };
  watchAbort.set(deviceId, stop);

  const schedule = () => {
    if (stopped || !isScopeCurrent()) {
      stop();
      return;
    }
    const maxTicks = phase === 'downloading' ? MAX_DOWNLOAD_TICKS : MAX_RELAUNCH_TICKS;
    if (ticks >= maxTicks) {
      stop();
      probedAt.delete(deviceId);
      if (entries.get(deviceId)?.kind === 'updating') setEntry(deviceId, null);
      return;
    }
    const delay = phase === 'downloading' ? WATCH_DOWNLOAD_INTERVAL_MS : WATCH_RELAUNCH_INTERVAL_MS;
    timer = setTimeout(async () => {
      timer = null;
      if (stopped || !isScopeCurrent()) {
        stop();
        return;
      }
      ticks += 1;
      const reply = await askPeerUpdate(invoke, deviceId, { action: 'status' });
      if (stopped || !isScopeCurrent()) {
        stop();
        return;
      }
      if (!reply.ok) {
        if (phase === 'relaunching') {
          stop();
          return;
        }
        schedule();
        return;
      }
      const status = parsePeerAppUpdateStatus(reply.result);
      if (!status) {
        schedule();
        return;
      }
      const next = entryFromStatus(status);
      if (status.state === 'downloading' || status.state === 'relaunching') {
        if (status.state === 'relaunching' && phase !== 'relaunching') {
          phase = 'relaunching';
          ticks = 0;
        }
        if (next.kind === 'updating') {
          setEntry(deviceId, next);
        }
        schedule();
        return;
      }
      probedAt.set(deviceId, Date.now());
      setEntry(deviceId, next);
      stop();
      const failureCode = status.state === 'failed'
        ? status.errorCode ?? status.lastErrorCode ?? 'PEER_APP_UPDATE_FAILED'
        : status.lastErrorCode;
      if (failureCode && status.currentVersion !== expectedVersion) {
        onBackgroundError?.(failureCode);
      }
    }, delay);
  };

  schedule();
}

export function isStalePeerUpdateTarget(result: Extract<StartPeerUpdateResult, { ok: false }>): boolean {
  return result.code === 'PEER_APP_UPDATE_VERSION_CHANGED' || result.code === 'PEER_APP_UPDATE_NO_UPDATE';
}

export async function startMobilePeerUpdate(
  invoke: PeerAppUpdateInvoker,
  deviceId: string,
  expectedVersion: string,
  currentVersion: string,
  onBackgroundError?: (errorCode: string) => void,
): Promise<StartPeerUpdateResult> {
  const owner = getMobileAuthOwner();
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  const reply = await askPeerUpdate(invoke, deviceId, { action: 'install', expectedVersion });
  if (!isMobileAuthOwnerCurrent(owner) || getSelfHostedRelayRouteGeneration() !== relayGeneration) {
    return { ok: false, code: 'UNREACHABLE' };
  }
  if (!reply.ok) {
    const code = peerAppUpdateErrorCode(reply.message);
    if (code === 'PEER_APP_UPDATE_VERSION_CHANGED' || code === 'PEER_APP_UPDATE_NO_UPDATE') {
      dropInflightProbe(deviceId);
      void probeMobilePeerUpdate(invoke, deviceId, { force: true });
    }
    return { ok: false, code: code ?? 'UNREACHABLE' };
  }
  const accepted = parsePeerAppUpdateInstallAccepted(reply.result);
  if (!accepted) return { ok: false, code: 'UNREACHABLE' };

  dropInflightProbe(deviceId);
  setEntry(deviceId, {
    kind: 'updating',
    phase: accepted.state,
    currentVersion,
    targetVersion: accepted.targetVersion,
  });
  watchUpdatingPeer(invoke, deviceId, accepted.targetVersion, accepted.state, owner, relayGeneration, onBackgroundError);
  return { ok: true, state: accepted.state, targetVersion: accepted.targetVersion };
}
