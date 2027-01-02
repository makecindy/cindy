import {
  DeviceLinkError,
  parseRemoteDesktopForceStopReply,
  parseRemoteDesktopSessionsReply,
  parseRemoteDesktopStandaloneLockReply,
  REMOTE_DESKTOP_CHANNEL,
  type RemoteDesktopActiveSession,
} from '@cindy/device-link';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import type { MachineStatusInvoker } from './machineStatusStore';
import {
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from './selfHostedRelayRouting';

export type MobileRemoteDesktopSessionEntry =
  | { kind: 'ready'; sessions: RemoteDesktopActiveSession[]; fetchedAt: number }
  | { kind: 'disabled'; fetchedAt: number }
  | { kind: 'unsupported'; fetchedAt: number }
  | { kind: 'unavailable'; fetchedAt: number };

export function canLockMobileRemoteDesktop(
  statusEligible: boolean,
  entry: MobileRemoteDesktopSessionEntry | undefined,
): boolean {
  return statusEligible && entry?.kind !== 'unsupported' && entry?.kind !== 'disabled';
}

export type MobileRemoteDesktopActionResult =
  | { ok: true; stopped?: number; locked?: boolean }
  | { ok: false; code: string };

export const MOBILE_REMOTE_DESKTOP_SESSION_COOLDOWN_MS = 15_000;
const MAX_CONCURRENT_SESSION_PROBES = 4;

interface Snapshot {
  entries: ReadonlyMap<string, MobileRemoteDesktopSessionEntry>;
}

const entries = new Map<string, MobileRemoteDesktopSessionEntry>();
const probedAt = new Map<string, number>();
const observedVersions = new Map<string, string>();
const probeEpoch = new Map<string, number>();
const committedSeq = new Map<string, number>();
let nextRequestSeq = 0;
const inflight = new Map<string, Promise<MobileRemoteDesktopSessionEntry>>();
const inflightEpoch = new Map<string, number>();
const inflightLocks = new Map<string, Set<object>>();
let snapshot: Snapshot = { entries: new Map() };
const listeners = new Set<() => void>();

function bumpEpoch(deviceId: string): number {
  const next = (probeEpoch.get(deviceId) ?? 0) + 1;
  probeEpoch.set(deviceId, next);
  return next;
}

function canCommitRequest(deviceId: string, seq: number): boolean {
  return seq > (committedSeq.get(deviceId) ?? 0);
}

function publish(): void {
  snapshot = { entries: new Map(entries) };
  for (const listener of listeners) listener();
}

function clearAllState(): void {
  entries.clear();
  probedAt.clear();
  observedVersions.clear();
  probeEpoch.clear();
  committedSeq.clear();
  inflight.clear();
  inflightEpoch.clear();
  inflightLocks.clear();
  publish();
}

subscribeMobileAuthOwner(() => {
  clearAllState();
});

subscribeSelfHostedRelayRoute(() => {
  clearAllState();
});

export const mobileRemoteDesktopSessionStore = {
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

export interface MobileRemoteDesktopPeerSyncItem {
  readonly deviceId: string;
  readonly online: boolean;
  readonly appVersion?: string | null;
}

export function syncMobileRemoteDesktopPeers(
  devices: readonly MobileRemoteDesktopPeerSyncItem[],
  options: { readonly loaded: boolean },
): void {
  const byId = new Map(devices.map((device) => [device.deviceId, device]));
  const trackedIds = new Set<string>([
    ...entries.keys(),
    ...inflight.keys(),
    ...inflightLocks.keys(),
  ]);
  let changed = false;
  for (const deviceId of trackedIds) {
    const entry = entries.get(deviceId);
    const peer = byId.get(deviceId);
    const offline = peer === undefined ? options.loaded : !peer.online;
    const nextVersion = peer?.appVersion?.trim() ?? '';
    const prevVersion = observedVersions.get(deviceId) ?? '';
    const versionChanged = Boolean(nextVersion && prevVersion && nextVersion !== prevVersion);
    if (offline || (entry?.kind === 'unsupported' && versionChanged)) {
      if (entry !== undefined) {
        entries.delete(deviceId);
        changed = true;
      }
      probedAt.delete(deviceId);
      observedVersions.delete(deviceId);
      bumpEpoch(deviceId);
    } else if (entry !== undefined && nextVersion) {
      observedVersions.set(deviceId, nextVersion);
    }
  }
  if (changed) publish();
}

function errorCodeOf(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message
      : error && typeof error === 'object' && 'message' in error
        ? String((error as { message?: unknown }).message ?? '')
        : String(error ?? '');
  const match = /\b(DESKTOP_[A-Z_]+|INVALID_REQUEST|INVALID_LEASE|CHANNEL_NOT_ALLOWED|UNSUPPORTED_CAPABILITY)\b/.exec(
    message,
  );
  if (match?.[1]) return match[1];
  if (error instanceof DeviceLinkError && error.code && error.code !== 'INTERNAL') {
    return String(error.code);
  }
  return 'UNKNOWN';
}

function isUnsupportedSessionError(error: unknown): boolean {
  const code = errorCodeOf(error);
  return (
    code === 'INVALID_REQUEST'
    || code === 'INVALID_LEASE'
    || code === 'CHANNEL_NOT_ALLOWED'
    || code === 'UNSUPPORTED_CAPABILITY'
  );
}

async function isRemoteDesktopDisabledByPeer(
  invoke: MachineStatusInvoker,
  deviceId: string,
  code: string,
): Promise<boolean> {
  if (code === 'DESKTOP_DISABLED') return true;
  if (code !== 'DESKTOP_UNAVAILABLE') return false;
  try {
    const raw = await invoke<unknown>(deviceId, REMOTE_DESKTOP_CHANNEL, [{ op: 'capabilities' }], {
      background: true,
      noResultCache: true,
    });
    return (
      typeof raw === 'object'
      && raw !== null
      && !Array.isArray(raw)
      && (raw as { version?: unknown }).version === 1
      && (raw as { enabled?: unknown }).enabled === false
    );
  } catch (capError) {
    return errorCodeOf(capError) === 'DESKTOP_DISABLED';
  }
}

export async function probeMobileRemoteDesktopSessions(
  invoke: MachineStatusInvoker,
  deviceId: string,
  options: { force?: boolean; now?: () => number; appVersion?: string | null } = {},
): Promise<MobileRemoteDesktopSessionEntry> {
  const now = options.now ?? Date.now;
  const existing = entries.get(deviceId);
  const last = probedAt.get(deviceId) ?? 0;
  if (!options.force && existing && now() - last < MOBILE_REMOTE_DESKTOP_SESSION_COOLDOWN_MS) {
    return existing;
  }

  const epoch = probeEpoch.get(deviceId) ?? 0;
  const running = inflight.get(deviceId);
  if (running && inflightEpoch.get(deviceId) === epoch) return running;

  const owner: MobileAuthOwnerGeneration = getMobileAuthOwner();
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  const seq = ++nextRequestSeq;
  const isScopeCurrent = () =>
    isMobileAuthOwnerCurrent(owner)
    && getSelfHostedRelayRouteGeneration() === relayGeneration
    && (probeEpoch.get(deviceId) ?? 0) === epoch
    && canCommitRequest(deviceId, seq);
  const version = options.appVersion?.trim() ?? '';

  const req = (async (): Promise<MobileRemoteDesktopSessionEntry> => {
    try {
      const raw = await invoke<unknown>(deviceId, REMOTE_DESKTOP_CHANNEL, [{ op: 'sessions' }], {
        background: true,
        noResultCache: true,
      });
      if (!isScopeCurrent()) {
        return entries.get(deviceId) ?? { kind: 'unavailable', fetchedAt: now() };
      }
      const parsed = parseRemoteDesktopSessionsReply(raw);
      const next: MobileRemoteDesktopSessionEntry = parsed
        ? { kind: 'ready', sessions: parsed.sessions, fetchedAt: now() }
        : { kind: 'unavailable', fetchedAt: now() };
      committedSeq.set(deviceId, seq);
      probedAt.set(deviceId, next.fetchedAt);
      if (version) observedVersions.set(deviceId, version);
      entries.set(deviceId, next);
      publish();
      return next;
    } catch (error) {
      if (!isScopeCurrent()) {
        return entries.get(deviceId) ?? { kind: 'unavailable', fetchedAt: now() };
      }
      const fetchedAt = now();
      if (isUnsupportedSessionError(error)) {
        const next: MobileRemoteDesktopSessionEntry = { kind: 'unsupported', fetchedAt };
        committedSeq.set(deviceId, seq);
        probedAt.set(deviceId, fetchedAt);
        if (version) observedVersions.set(deviceId, version);
        entries.set(deviceId, next);
        publish();
        return next;
      }
      if (await isRemoteDesktopDisabledByPeer(invoke, deviceId, errorCodeOf(error))) {
        if (!isScopeCurrent()) {
          return entries.get(deviceId) ?? { kind: 'unavailable', fetchedAt: now() };
        }
        const next: MobileRemoteDesktopSessionEntry = { kind: 'disabled', fetchedAt: now() };
        committedSeq.set(deviceId, seq);
        probedAt.set(deviceId, next.fetchedAt);
        if (version) observedVersions.set(deviceId, version);
        entries.set(deviceId, next);
        publish();
        return next;
      }
      if (!isScopeCurrent()) {
        return entries.get(deviceId) ?? { kind: 'unavailable', fetchedAt: now() };
      }
      const prior = entries.get(deviceId);
      if (!options.force && prior?.kind === 'ready') {
        probedAt.set(deviceId, fetchedAt);
        return prior;
      }
      const next: MobileRemoteDesktopSessionEntry = { kind: 'unavailable', fetchedAt };
      committedSeq.set(deviceId, seq);
      probedAt.set(deviceId, fetchedAt);
      entries.set(deviceId, next);
      publish();
      return next;
    }
  })();

  inflight.set(deviceId, req);
  inflightEpoch.set(deviceId, epoch);
  void req.finally(() => {
    if (inflight.get(deviceId) === req) {
      inflight.delete(deviceId);
      inflightEpoch.delete(deviceId);
    }
  });
  return req;
}

export async function probeMobileRemoteDesktopSessionsBatch(
  invoke: MachineStatusInvoker,
  deviceIds: readonly string[],
  options: { force?: boolean; now?: () => number; shouldContinue?: () => boolean } = {},
): Promise<void> {
  const unique = [...new Set(deviceIds.filter(Boolean))];
  if (unique.length === 0) return;
  const owner = getMobileAuthOwner();
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  const canContinue = () =>
    isMobileAuthOwnerCurrent(owner)
    && getSelfHostedRelayRouteGeneration() === relayGeneration
    && (options.shouldContinue?.() ?? true);
  let cursor = 0;
  const workerCount = Math.min(MAX_CONCURRENT_SESSION_PROBES, unique.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < unique.length && canContinue()) {
      const id = unique[cursor++];
      if (id) {
        await probeMobileRemoteDesktopSessions(invoke, id, options);
      }
    }
  });
  await Promise.all(workers);
}

export async function forceStopMobileRemoteDesktop(
  invoke: MachineStatusInvoker,
  deviceId: string,
  options: { peerDeviceId?: string; lockScreen?: boolean } = {},
): Promise<MobileRemoteDesktopActionResult> {
  const owner = getMobileAuthOwner();
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  const isScopeCurrent = () =>
    isMobileAuthOwnerCurrent(owner) && getSelfHostedRelayRouteGeneration() === relayGeneration;
  try {
    const request = {
      op: 'forceStop' as const,
      ...(options.peerDeviceId ? { peerDeviceId: options.peerDeviceId } : {}),
      ...(options.lockScreen ? { lockScreen: true as const } : {}),
    };
    const raw = await invoke<unknown>(deviceId, REMOTE_DESKTOP_CHANNEL, [request], {
      noResultCache: true,
    });
    if (!isScopeCurrent()) return { ok: false, code: 'DESKTOP_UNAVAILABLE' };
    const reply = parseRemoteDesktopForceStopReply(raw);
    if (!reply) return { ok: false, code: 'DESKTOP_UNAVAILABLE' };
    bumpEpoch(deviceId);
    const existing = entries.get(deviceId);
    if (existing?.kind === 'ready') {
      const remaining = options.peerDeviceId
        ? existing.sessions.filter((item) => item.peerDeviceId !== options.peerDeviceId)
        : [];
      entries.set(deviceId, { kind: 'ready', sessions: remaining, fetchedAt: Date.now() });
      publish();
    }
    return { ok: true, stopped: reply.stopped, locked: reply.locked };
  } catch (error) {
    return { ok: false, code: errorCodeOf(error) };
  }
}

export async function lockMobileRemoteDesktopScreen(
  invoke: MachineStatusInvoker,
  deviceId: string,
): Promise<MobileRemoteDesktopActionResult> {
  const owner = getMobileAuthOwner();
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  const epoch = probeEpoch.get(deviceId) ?? 0;
  const seq = ++nextRequestSeq;
  const isScopeCurrent = () =>
    isMobileAuthOwnerCurrent(owner) && getSelfHostedRelayRouteGeneration() === relayGeneration;
  const isDeviceCurrent = () =>
    isScopeCurrent() && (probeEpoch.get(deviceId) ?? 0) === epoch && canCommitRequest(deviceId, seq);
  const lockToken = {};
  let activeLocks = inflightLocks.get(deviceId);
  if (!activeLocks) {
    activeLocks = new Set();
    inflightLocks.set(deviceId, activeLocks);
  }
  activeLocks.add(lockToken);
  try {
    const raw = await invoke<unknown>(deviceId, REMOTE_DESKTOP_CHANNEL, [{ op: 'lockScreen' }], {
      noResultCache: true,
    });
    if (!isScopeCurrent()) return { ok: false, code: 'DESKTOP_UNAVAILABLE' };
    const reply = parseRemoteDesktopStandaloneLockReply(raw);
    if (!reply) return { ok: false, code: 'DESKTOP_LOCK_FAILED' };
    return { ok: true, locked: true };
  } catch (error) {
    const code = errorCodeOf(error);
    if (isDeviceCurrent() && await isRemoteDesktopDisabledByPeer(invoke, deviceId, code)) {
      if (isDeviceCurrent()) {
        const fetchedAt = Date.now();
        committedSeq.set(deviceId, seq);
        bumpEpoch(deviceId);
        probedAt.set(deviceId, fetchedAt);
        entries.set(deviceId, { kind: 'disabled', fetchedAt });
        publish();
      }
      return { ok: false, code: 'DESKTOP_DISABLED' };
    }
    return { ok: false, code };
  } finally {
    const tracked = inflightLocks.get(deviceId);
    if (tracked) {
      tracked.delete(lockToken);
      if (tracked.size === 0) inflightLocks.delete(deviceId);
    }
  }
}
