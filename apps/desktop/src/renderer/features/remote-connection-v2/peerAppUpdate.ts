import {
  parsePeerAppUpdateInstallAccepted,
  parsePeerAppUpdateStatus,
  peerAppUpdateErrorCode,
  type AutoUpdateWindow,
  type PeerAppUpdateErrorCode,
  type PeerAppUpdateIdleInstall,
  type PeerAppUpdateIdleWait,
  type PeerAppUpdateRequest,
  type PeerAppUpdateStatus,
} from '@cindy/device-link';
import { isCindyApp } from '@cindy/maker-shared/device-list';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import type { PeerAppUpdateReply } from '../../../shared/selfHostedRelay';
import type { TopologyNode } from './topologyModel';

export const SELF_UPDATE_TARGET_ID = '__self__';

export interface PeerUpdatePolicyMeta {
  autoRelaunchOnIdle?: boolean;
  autoUpdateWindow?: AutoUpdateWindow | null;
  unattendedInstallSupported?: boolean;
  canManageAutoUpdate?: boolean;
  timeZone?: string;
  runtimeKind?: 'desktop' | 'host';
  platform?: string;
}

export type PeerUpdateEntry =
  | { kind: 'checking' }
  | {
      kind: 'available';
      currentVersion: string;
      targetVersion: string;
      busy: boolean;
      activeTaskCount?: number;
      hasNonResumableBackgroundWork?: boolean;
      platform?: string;
      ready: boolean;
      idleInstallSupported?: boolean;
      idleBlockedBy?: PeerAppUpdateIdleWait | null;
      idleInstall?: PeerAppUpdateIdleInstall;
      policy?: PeerUpdatePolicyMeta;
    }
  | {
      kind: 'updating';
      phase: 'downloading' | 'relaunching';
      currentVersion: string;
      targetVersion: string;
      installing?: true;
      policy?: PeerUpdatePolicyMeta;
    }
  | { kind: 'up-to-date'; currentVersion: string; policy?: PeerUpdatePolicyMeta }
  | { kind: 'unsupported'; currentVersion?: string; policy?: PeerUpdatePolicyMeta }
  | { kind: 'unavailable' };

export type UpdatePeerPolicyResult =
  | { ok: true; entry: PeerUpdateEntry }
  | { ok: false; code: PeerAppUpdateErrorCode | 'UNREACHABLE' };

export interface PeerUpdateConfirmTarget {
  targetId: string;
  isSelf: boolean;
  deviceName: string;
  currentVersion: string;
  targetVersion: string;
  busy: boolean;
  platform?: string;
}

export type StartPeerUpdateResult =
  | { ok: true; state: 'downloading' | 'relaunching'; targetVersion: string }
  | { ok: false; code: PeerAppUpdateErrorCode | 'UNREACHABLE' };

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

export function canProbePeerUpdate(node: TopologyNode): boolean {
  return (
    isCindyApp(node.app)
    && !node.isMobile
    && node.status !== 'offline'
    && node.status !== 'connecting'
    && node.remoteControlEnabled
    && node.controlEnabled
    && isNonDevAppVersion(node.appVersion)
  );
}

const PROBE_COOLDOWN_MS = 15_000;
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
const watchAbort = new Map<string, () => void>();
let snapshot: Snapshot = { entries: new Map() };
const listeners = new Set<() => void>();

function publish(): void {
  snapshot = { entries: new Map(entries) };
  for (const listener of listeners) listener();
}

function setEntry(targetId: string, entry: PeerUpdateEntry | null): void {
  if (entry) entries.set(targetId, entry);
  else entries.delete(targetId);
  publish();
}

function clearAllState(): void {
  for (const stop of watchAbort.values()) stop();
  watchAbort.clear();
  entries.clear();
  probedAt.clear();
  probing.clear();
  publish();
}

subscribeDataOwnerGeneration(clearAllState);

export const peerUpdateStore = {
  subscribe(cb: () => void): () => void {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  },
  getSnapshot(): Snapshot {
    return snapshot;
  },
  resetForTest(): void {
    clearAllState();
  },
};

async function ask(targetId: string, request: PeerAppUpdateRequest): Promise<PeerAppUpdateReply> {
  const api = window.electronAPI?.selfHostedRelay;
  if (!api) return { ok: false, code: 'NOT_CONNECTED', message: 'no host' };
  try {
    const result = await api.command(
      targetId === SELF_UPDATE_TARGET_ID
        ? { type: 'self-app-update', request }
        : { type: 'peer-app-update', deviceId: targetId, request },
    );
    return result.peerUpdate ?? { ok: false, code: result.error ?? 'NOT_CONNECTED', message: '' };
  } catch (error) {
    return { ok: false, code: 'NOT_CONNECTED', message: error instanceof Error ? error.message : '' };
  }
}

function extractPolicy(status: PeerAppUpdateStatus): PeerUpdatePolicyMeta | undefined {
  const meta: PeerUpdatePolicyMeta = {
    ...(status.autoRelaunchOnIdle !== undefined ? { autoRelaunchOnIdle: status.autoRelaunchOnIdle } : {}),
    ...(status.autoUpdateWindow !== undefined ? { autoUpdateWindow: status.autoUpdateWindow } : {}),
    ...(status.unattendedInstallSupported !== undefined
      ? { unattendedInstallSupported: status.unattendedInstallSupported }
      : {}),
    ...(status.canManageAutoUpdate !== undefined ? { canManageAutoUpdate: status.canManageAutoUpdate } : {}),
    ...(status.timeZone ? { timeZone: status.timeZone } : {}),
    ...(status.runtimeKind ? { runtimeKind: status.runtimeKind } : {}),
    ...(status.platform ? { platform: status.platform } : {}),
  };
  return Object.keys(meta).length > 0 ? meta : undefined;
}

export const mayBeOwnDownload = (entry: Extract<PeerUpdateEntry, { kind: 'updating' }>): boolean =>
  entry.phase === 'downloading' && !entry.installing;

const asInstall = (entry: PeerUpdateEntry): PeerUpdateEntry =>
  entry.kind === 'updating' ? { ...entry, installing: true } : entry;

function entryFromStatus(status: PeerAppUpdateStatus): PeerUpdateEntry {
  const policy = extractPolicy(status);
  const isOwnDownload =
    status.state === 'downloading' && !status.installing && status.idleInstallSupported !== undefined;
  switch (isOwnDownload ? 'available' : status.state) {
    case 'available':
    case 'ready':
      if (!status.targetVersion) return { kind: 'unavailable' };
      return {
        kind: 'available',
        currentVersion: status.currentVersion,
        targetVersion: status.targetVersion,
        busy: status.busy === true,
        ...(status.activeTaskCount !== undefined ? { activeTaskCount: status.activeTaskCount } : {}),
        ...(status.hasNonResumableBackgroundWork !== undefined
          ? { hasNonResumableBackgroundWork: status.hasNonResumableBackgroundWork }
          : {}),
        platform: status.platform,
        ready: status.state === 'ready',
        ...(status.idleInstallSupported !== undefined ? { idleInstallSupported: status.idleInstallSupported } : {}),
        ...(status.idleBlockedBy !== undefined ? { idleBlockedBy: status.idleBlockedBy } : {}),
        ...(status.idleInstall ? { idleInstall: status.idleInstall } : {}),
        ...(policy ? { policy } : {}),
      };
    case 'downloading':
    case 'relaunching':
      if (!status.targetVersion) return { kind: 'unavailable' };
      return {
        kind: 'updating',
        phase: status.state === 'relaunching' ? 'relaunching' : 'downloading',
        currentVersion: status.currentVersion,
        targetVersion: status.targetVersion,
        ...(status.installing || status.state === 'relaunching' ? { installing: true as const } : {}),
        ...(policy ? { policy } : {}),
      };
    case 'up-to-date':
      return {
        kind: 'up-to-date',
        currentVersion: status.currentVersion,
        ...(policy ? { policy } : {}),
      };
    case 'unsupported':
      return {
        kind: 'unsupported',
        currentVersion: status.currentVersion,
        ...(policy ? { policy } : {}),
      };
    default:
      return { kind: 'unavailable' };
  }
}

function entryFromReply(reply: PeerAppUpdateReply): { entry: PeerUpdateEntry; status: PeerAppUpdateStatus | null } {
  if (!reply.ok) {
    return {
      entry: reply.code === 'CHANNEL_NOT_ALLOWED' ? { kind: 'unsupported' } : { kind: 'unavailable' },
      status: null,
    };
  }
  const status = parsePeerAppUpdateStatus(reply.result);
  if (!status) return { entry: { kind: 'unavailable' }, status: null };
  return { entry: entryFromStatus(status), status };
}

export function syncPeerUpdateVersion(targetId: string, observedVersion: string | null | undefined): void {
  const clean = observedVersion?.trim();
  if (!clean) return;
  const current = entries.get(targetId);
  if (!current) return;
  if (
    (current.kind === 'updating' && (current.targetVersion === clean || current.currentVersion !== clean))
    || (current.kind === 'available' && (current.targetVersion === clean || current.currentVersion !== clean))
    || (current.kind === 'up-to-date' && current.currentVersion !== clean)
  ) {
    watchAbort.get(targetId)?.();
    watchAbort.delete(targetId);
    probedAt.delete(targetId);
    setEntry(targetId, null);
  }
}

export function probePeerUpdate(
  targetId: string,
  options?: { force?: boolean; observedVersion?: string | null; maxAgeMs?: number },
): Promise<PeerUpdateEntry> {
  syncPeerUpdateVersion(targetId, options?.observedVersion);
  const existing = entries.get(targetId);
  if (existing?.kind === 'updating' && watchAbort.has(targetId)) return Promise.resolve(existing);
  const last = probedAt.get(targetId) ?? 0;
  if (
    !options?.force
    && existing
    && existing.kind !== 'checking'
    && existing.kind !== 'updating'
    && Date.now() - last < (existing.kind === 'unavailable' ? PROBE_COOLDOWN_MS : options?.maxAgeMs ?? PROBE_COOLDOWN_MS)
  ) {
    return Promise.resolve(existing);
  }
  const inflight = probing.get(targetId);
  if (inflight) return inflight;

  const owner = getDataOwnerGeneration();
  if (!existing) setEntry(targetId, { kind: 'checking' });
  const req = ask(
    targetId,
    options?.force ? { action: 'status', forceRefresh: true } : { action: 'status' },
  ).then((reply) => {
    if (probing.get(targetId) === req) probing.delete(targetId);
    if (!isDataOwnerGenerationCurrent(owner)) return { kind: 'unavailable' } as PeerUpdateEntry;
    const { entry } = entryFromReply(reply);
    if (entries.get(targetId)?.kind === 'updating' && watchAbort.has(targetId) && entry.kind !== 'updating') {
      return entries.get(targetId)!;
    }
    probedAt.set(targetId, Date.now());
    setEntry(targetId, entry);
    return entry;
  });
  probing.set(targetId, req);
  return req;
}

export type PeerUpdateStatusAnswer = { ok: true; status: PeerAppUpdateStatus } | { ok: false; code: string };

export async function askPeerUpdateStatus(
  targetId: string,
  request:
    | { action: 'status' }
    | { action: 'install'; expectedVersion: string; whenIdle: true }
    | { action: 'cancel-idle-install' },
): Promise<PeerUpdateStatusAnswer> {
  const owner = getDataOwnerGeneration();
  const reply = await ask(targetId, request);
  if (!isDataOwnerGenerationCurrent(owner)) return { ok: false, code: 'UNREACHABLE' };
  if (!reply.ok) return { ok: false, code: peerAppUpdateErrorCode(reply.message) ?? reply.code };
  const status = parsePeerAppUpdateStatus(reply.result);
  if (!status) return { ok: false, code: 'UNREACHABLE' };
  probedAt.set(targetId, Date.now());
  setEntry(targetId, entryFromStatus(status));
  return { ok: true, status };
}

function watchUpdatingPeer(
  targetId: string,
  expectedVersion: string,
  initialPhase: 'downloading' | 'relaunching',
  owner: DataOwnerGeneration,
  onBackgroundError?: (errorCode: string) => void,
): void {
  watchAbort.get(targetId)?.();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let phase: 'downloading' | 'relaunching' = initialPhase;
  let ticks = 0;

  const stop = () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    if (watchAbort.get(targetId) === stop) watchAbort.delete(targetId);
  };
  watchAbort.set(targetId, stop);

  const schedule = () => {
    if (stopped || !isDataOwnerGenerationCurrent(owner)) {
      stop();
      return;
    }
    const maxTicks = phase === 'downloading' ? MAX_DOWNLOAD_TICKS : MAX_RELAUNCH_TICKS;
    if (ticks >= maxTicks) {
      stop();
      return;
    }
    const delay = phase === 'downloading' ? WATCH_DOWNLOAD_INTERVAL_MS : WATCH_RELAUNCH_INTERVAL_MS;
    timer = setTimeout(async () => {
      timer = null;
      if (stopped || !isDataOwnerGenerationCurrent(owner)) {
        stop();
        return;
      }
      ticks += 1;
      const reply = await ask(targetId, { action: 'status' });
      if (stopped || !isDataOwnerGenerationCurrent(owner)) {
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
      const { entry, status } = entryFromReply(reply);
      if (!status) {
        schedule();
        return;
      }
      if (entry.kind === 'updating') {
        if (entry.phase === 'relaunching' && phase !== 'relaunching') {
          phase = 'relaunching';
          ticks = 0;
        }
        setEntry(targetId, asInstall(entry));
        schedule();
        return;
      }
      probedAt.set(targetId, Date.now());
      setEntry(targetId, entry);
      stop();
      if (status.lastErrorCode && status.currentVersion !== expectedVersion) {
        onBackgroundError?.(status.lastErrorCode);
      }
    }, delay);
  };

  schedule();
}

export async function startPeerUpdate(
  targetId: string,
  expectedVersion: string,
  currentVersion: string,
  onBackgroundError?: (errorCode: string) => void,
  options?: { watch?: boolean },
): Promise<StartPeerUpdateResult> {
  const owner = getDataOwnerGeneration();
  const reply = await ask(targetId, { action: 'install', expectedVersion });
  if (!isDataOwnerGenerationCurrent(owner)) {
    return { ok: false, code: 'UNREACHABLE' };
  }
  if (!reply.ok) {
    const code = peerAppUpdateErrorCode(reply.message);
    if (code === 'PEER_APP_UPDATE_VERSION_CHANGED' || code === 'PEER_APP_UPDATE_NO_UPDATE') {
      void probePeerUpdate(targetId, { force: true });
    }
    return { ok: false, code: code ?? 'UNREACHABLE' };
  }
  const accepted = parsePeerAppUpdateInstallAccepted(reply.result);
  if (!accepted) return { ok: false, code: 'UNREACHABLE' };

  const existing = entries.get(targetId);
  const existingPolicy =
    existing && 'policy' in existing ? existing.policy : undefined;
  setEntry(targetId, {
    kind: 'updating',
    phase: accepted.state,
    currentVersion,
    targetVersion: accepted.targetVersion,
    installing: true,
    ...(existingPolicy ? { policy: existingPolicy } : {}),
  });
  if (options?.watch !== false) {
    watchUpdatingPeer(targetId, accepted.targetVersion, accepted.state, owner, onBackgroundError);
  }
  return { ok: true, state: accepted.state, targetVersion: accepted.targetVersion };
}

export async function updatePeerAutoUpdatePolicy(
  targetId: string,
  patch: {
    autoRelaunchOnIdle?: boolean;
    autoUpdateWindow?: AutoUpdateWindow | null;
  },
): Promise<UpdatePeerPolicyResult> {
  const owner = getDataOwnerGeneration();
  const reply = await ask(targetId, { action: 'set-policy', ...patch });
  if (!isDataOwnerGenerationCurrent(owner)) {
    return { ok: false, code: 'UNREACHABLE' };
  }
  if (!reply.ok) {
    const code = peerAppUpdateErrorCode(reply.message);
    if (reply.code === 'CHANNEL_NOT_ALLOWED' || code === 'PEER_APP_UPDATE_UNSUPPORTED') {
      return { ok: false, code: 'PEER_APP_UPDATE_UNSUPPORTED' };
    }
    return { ok: false, code: code ?? 'UNREACHABLE' };
  }
  const { entry } = entryFromReply(reply);
  probedAt.set(targetId, Date.now());
  setEntry(targetId, entry);
  return { ok: true, entry };
}
