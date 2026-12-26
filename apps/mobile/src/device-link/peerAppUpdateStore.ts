import {
  DeviceLinkError,
  PEER_APP_UPDATE_CHANNEL,
  parsePeerAppUpdateInstallAccepted,
  parsePeerAppUpdateStatus,
  peerAppUpdateErrorCode,
  type AutoUpdateWindow,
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
      verifiedAt?: number;
      legacyChannel?: boolean;
    }
  | {
      kind: 'updating';
      phase: 'downloading' | 'relaunching';
      currentVersion: string;
      targetVersion: string;
    }
  | { kind: 'up-to-date'; currentVersion: string; verifiedAt?: number }
  | { kind: 'unsupported' }
  | { kind: 'unavailable'; reason?: string; currentVersion?: string };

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

export interface MobilePeerUpdatePolicy {
  autoRelaunchOnIdle: boolean;
  autoUpdateWindow: AutoUpdateWindow | null;
  timeZone?: string;
}

export type MobilePeerUpdatePolicyPatch = Partial<Omit<MobilePeerUpdatePolicy, 'timeZone'>>;

interface Snapshot {
  entries: ReadonlyMap<string, PeerUpdateEntry>;
  policies: ReadonlyMap<string, MobilePeerUpdatePolicy>;
}

const entries = new Map<string, PeerUpdateEntry>();
const probedAt = new Map<string, number>();
const probing = new Map<string, Promise<PeerUpdateEntry>>();
const freshProbes = new Set<string>();
const policies = new Map<string, MobilePeerUpdatePolicy>();
const policyRevision = new Map<string, number>();
const probingVersion = new Map<string, string>();
const observedVersions = new Map<string, string>();
const watchAbort = new Map<string, () => void>();

function currentPolicyRevision(deviceId: string): number {
  return policyRevision.get(deviceId) ?? 0;
}

function bumpPolicyRevision(deviceId: string): number {
  const next = currentPolicyRevision(deviceId) + 1;
  policyRevision.set(deviceId, next);
  return next;
}

function dropInflightProbe(deviceId: string): void {
  probing.delete(deviceId);
  freshProbes.delete(deviceId);
  probingVersion.delete(deviceId);
}
let snapshot: Snapshot = { entries: new Map(), policies: new Map() };
const listeners = new Set<() => void>();

function publish(): void {
  snapshot = { entries: new Map(entries), policies: new Map(policies) };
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
  policies.clear();
  policyRevision.clear();
  freshProbes.clear();
  probing.clear();
  probingVersion.clear();
  observedVersions.clear();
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

function readPolicy(deviceId: string, status: PeerAppUpdateStatus | null): MobilePeerUpdatePolicy | undefined {
  if (
    status?.canManageAutoUpdate === true
    && status.unattendedInstallSupported === true
    && status.autoRelaunchOnIdle !== undefined
    && status.autoUpdateWindow !== undefined
  ) {
    const policy = {
      autoRelaunchOnIdle: status.autoRelaunchOnIdle,
      autoUpdateWindow: status.autoUpdateWindow,
      timeZone: status.timeZone,
    };
    policies.set(deviceId, policy);
    return policy;
  }
  policies.delete(deviceId);
  return undefined;
}

function entryFromStatus(status: PeerAppUpdateStatus, checkedAt?: number): PeerUpdateEntry {
  const legacyChannel = checkedAt !== undefined && status.channelChecked !== true;
  const verifiedAt = checkedAt !== undefined && !legacyChannel ? checkedAt : undefined;
  const verified = verifiedAt !== undefined ? { verifiedAt } : {};
  if (status.lastErrorCode && verifiedAt === undefined) {
    return { kind: 'unavailable', reason: status.lastErrorCode, currentVersion: status.currentVersion };
  }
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
        ...verified,
        ...(legacyChannel ? { legacyChannel } : {}),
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
      return legacyChannel
        ? { kind: 'unavailable', currentVersion: status.currentVersion, reason: 'legacy_channel_unverified' }
        : { kind: 'up-to-date', currentVersion: status.currentVersion, ...verified };
    case 'unsupported':
      return { kind: 'unsupported' };
    case 'failed':
      return { kind: 'unavailable', reason: status.lastErrorCode ?? status.errorCode, currentVersion: status.currentVersion };
  }
}

function preserveSameVersionVerification(
  previous: PeerUpdateEntry | undefined,
  next: PeerUpdateEntry,
): PeerUpdateEntry {
  if (!previous) return next;
  if (
    previous.kind === 'up-to-date'
    && next.kind === 'up-to-date'
    && previous.verifiedAt !== undefined
    && next.verifiedAt === undefined
    && previous.currentVersion === next.currentVersion
  ) {
    return { ...next, verifiedAt: previous.verifiedAt };
  }
  if (
    previous.kind === 'available'
    && next.kind === 'available'
    && previous.verifiedAt !== undefined
    && next.verifiedAt === undefined
    && previous.currentVersion === next.currentVersion
    && previous.targetVersion === next.targetVersion
  ) {
    return { ...next, verifiedAt: previous.verifiedAt };
  }
  return next;
}

function isUnsupportedChannelError(error: unknown): boolean {
  return error === 'CHANNEL_NOT_ALLOWED' || error === 'UNSUPPORTED_CAPABILITY';
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : '';
}

async function askPeerUpdate(
  invoke: PeerAppUpdateInvoker,
  deviceId: string,
  request: PeerAppUpdateRequest,
): Promise<{ ok: true; result: unknown } | { ok: false; unsupported: boolean; code?: string; message: string }> {
  try {
    const result = await invoke<unknown>(deviceId, PEER_APP_UPDATE_CHANNEL, [request], {
      background: true,
      noResultCache: true,
    });
    return { ok: true, result };
  } catch (error) {
    const code = error instanceof DeviceLinkError ? String(error.code) : (error as { code?: unknown } | null)?.code;
    return {
      ok: false,
      unsupported: isUnsupportedChannelError(code),
      code: typeof code === 'string' ? code : undefined,
      message: errorMessageOf(error),
    };
  }
}

export function suspendMobilePeerUpdateVerification(deviceId: string): void {
  watchAbort.get(deviceId)?.();
  dropInflightProbe(deviceId);
  bumpPolicyRevision(deviceId);
  probedAt.delete(deviceId);
  policies.delete(deviceId);
  if (entries.get(deviceId)?.kind !== 'updating') setEntry(deviceId, null);
  else publish();
}

export function syncMobilePeerUpdateVersion(deviceId: string, observedVersion: string | null | undefined): void {
  const clean = typeof observedVersion === 'string' ? observedVersion.trim() : '';
  if (!clean || observedVersions.get(deviceId) === clean) return;
  observedVersions.set(deviceId, clean);
  const inflightVersion = probingVersion.get(deviceId);
  if (probing.has(deviceId) && inflightVersion !== undefined && inflightVersion !== clean) {
    dropInflightProbe(deviceId);
  }
  const current = entries.get(deviceId);
  if (!current || !('currentVersion' in current) || current.currentVersion === clean) return;
  if (current.kind === 'updating') return;
  dropInflightProbe(deviceId);
  probedAt.delete(deviceId);
  setEntry(deviceId, null);
}

export async function probeMobilePeerUpdate(
  invoke: PeerAppUpdateInvoker,
  deviceId: string,
  options: { force?: boolean; silent?: boolean; observedVersion?: string | null; now?: () => number } = {},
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
  if (inflight && (!options.force || freshProbes.has(deviceId))) {
    if (options.force && !options.silent && existing?.kind !== 'updating') {
      setEntry(deviceId, { kind: 'checking' });
    }
    return inflight;
  }

  const owner = getMobileAuthOwner();
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  const probePolicyRev = currentPolicyRevision(deviceId);
  if (options.force) watchAbort.get(deviceId)?.();
  if (!existing || (options.force && !options.silent && existing.kind !== 'updating')) {
    setEntry(deviceId, { kind: 'checking' });
  }

  const req = askPeerUpdate(invoke, deviceId, {
    action: 'status',
    ...(options.force ? { forceRefresh: true } : {}),
  }).then((reply) => {
    const stillCurrent = probing.get(deviceId) === req;
    if (stillCurrent) dropInflightProbe(deviceId);
    if (!isMobileAuthOwnerCurrent(owner) || getSelfHostedRelayRouteGeneration() !== relayGeneration) {
      return { kind: 'unavailable' } as PeerUpdateEntry;
    }
    if (!stillCurrent) {
      return entries.get(deviceId) ?? ({ kind: 'unavailable' } as PeerUpdateEntry);
    }
    let next: PeerUpdateEntry;
    let nextPolicyStatus: PeerAppUpdateStatus | null = null;
    if (!reply.ok) {
      next = reply.unsupported ? { kind: 'unsupported' } : {
        kind: 'unavailable',
        ...(reply.code ? { reason: reply.code } : {}),
      };
    } else {
      const parsed = parsePeerAppUpdateStatus(reply.result);
      nextPolicyStatus = parsed;
      const stillOnPreviousVersion = existing?.kind === 'updating'
        && parsed?.state === 'up-to-date' && parsed.currentVersion === existing.currentVersion;
      if (stillOnPreviousVersion) {
        next = {
          kind: 'unavailable',
          reason: parsed?.lastErrorCode ?? 'running_previous_version',
          currentVersion: parsed?.currentVersion,
        };
      } else if (!parsed) {
        next = { kind: 'unavailable' };
      } else {
        const parsedEntry = entryFromStatus(parsed, options.force ? now() : undefined);
        next = options.force ? parsedEntry : preserveSameVersionVerification(existing, parsedEntry);
      }
    }
    if (entries.get(deviceId)?.kind === 'updating' && watchAbort.has(deviceId) && next.kind !== 'updating') {
      return entries.get(deviceId)!;
    }
    if (currentPolicyRevision(deviceId) === probePolicyRev) {
      readPolicy(deviceId, nextPolicyStatus);
    }
    probedAt.set(deviceId, now());
    setEntry(deviceId, next);
    if (next.kind === 'updating' && !watchAbort.has(deviceId)) {
      watchUpdatingPeer(invoke, deviceId, next.targetVersion, next.phase, owner, relayGeneration);
    }
    return next;
  });

  probing.set(deviceId, req);
  if (options.force) freshProbes.add(deviceId);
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
      const current = entries.get(deviceId);
      if (current?.kind === 'updating') setEntry(deviceId, { kind: 'unavailable', reason: 'restart_unverified' });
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
      const watchPolicyRev = currentPolicyRevision(deviceId);
      const reply = await askPeerUpdate(invoke, deviceId, { action: 'status' });
      if (stopped || !isScopeCurrent()) {
        stop();
        return;
      }
      if (!reply.ok) {
        if (reply.unsupported) {
          stop();
          setEntry(deviceId, { kind: 'unsupported' });
          return;
        }
        stop();
        probedAt.delete(deviceId);
        setEntry(deviceId, { kind: 'unavailable', reason: reply.code ?? 'restart_unverified' });
        return;
      }
      const status = parsePeerAppUpdateStatus(reply.result);
      if (!status) {
        schedule();
        return;
      }
      if (status.state === 'downloading' || status.state === 'relaunching') {
        if (status.state === 'relaunching' && phase !== 'relaunching') {
          phase = 'relaunching';
          ticks = 0;
        }
        const next = entryFromStatus(status);
        if (next.kind === 'updating') {
          setEntry(deviceId, next);
        }
        schedule();
        return;
      }
      stop();
      const failureCode = status.state === 'failed'
        ? status.errorCode ?? status.lastErrorCode ?? 'PEER_APP_UPDATE_FAILED'
        : status.lastErrorCode;
      if (failureCode && status.currentVersion !== expectedVersion) {
        if (currentPolicyRevision(deviceId) === watchPolicyRev) {
          readPolicy(deviceId, status);
        }
        setEntry(deviceId, { kind: 'unavailable', reason: failureCode, currentVersion: status.currentVersion });
        onBackgroundError?.(failureCode);
        return;
      }
      await probeMobilePeerUpdate(invoke, deviceId, { force: true });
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

export async function saveMobilePeerUpdatePolicy(
  invoke: PeerAppUpdateInvoker,
  deviceId: string,
  patch: MobilePeerUpdatePolicyPatch,
): Promise<boolean> {
  const owner = getMobileAuthOwner();
  if (!policies.has(deviceId)) return false;
  const startRev = bumpPolicyRevision(deviceId);
  const reply = await askPeerUpdate(invoke, deviceId, { action: 'set-policy', ...patch });
  if (!isMobileAuthOwnerCurrent(owner)) return false;
  const readback = await askPeerUpdate(invoke, deviceId, { action: 'status' });
  if (!isMobileAuthOwnerCurrent(owner)) return false;
  if (currentPolicyRevision(deviceId) !== startRev) return false;
  bumpPolicyRevision(deviceId);
  const policy = readPolicy(deviceId, readback.ok ? parsePeerAppUpdateStatus(readback.result) : null);
  publish();
  if (!reply.ok || !policy) return false;
  const window = patch.autoUpdateWindow;
  return (patch.autoRelaunchOnIdle === undefined || patch.autoRelaunchOnIdle === policy.autoRelaunchOnIdle)
    && (window === undefined || (
      window === null
        ? policy.autoUpdateWindow === null
        : window.startHour === policy.autoUpdateWindow?.startHour
          && window.durationHours === policy.autoUpdateWindow.durationHours
    ));
}
