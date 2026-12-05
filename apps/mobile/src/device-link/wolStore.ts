/**
 * Pure JS/TS Mobile Wake-on-LAN (WOL) proxy store.
 *
 * - Probes online controllable same-account computers via `WOL_WAKE_CHANNEL` (`op: 'probe'`)
 *   using background invoke with 15s cooldown and a 4-way concurrency cap.
 * - Never receives or stores raw MAC addresses; only tracks which online LAN proxy computer(s)
 *   can wake each offline computer on the same account.
 * - Clears all state immediately when the signed-in account changes.
 */
import {
  extractWolErrorCode,
  isScopedPeer,
  parseWolProbeReply,
  parseWolWakeReply,
  WOL_WAKE_CHANNEL,
  type DeviceView,
  type WolErrorCode,
} from '@cindy/device-link';
import type { DeviceListItem } from '@cindy/maker-shared/device-list';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import type { MachineStatusInvoker } from './machineStatusStore';
import { isDesktopDevicePlatform } from './machineStatusPresentation';

export type MobileWolProxyEntry =
  | { kind: 'ready'; wakeableDeviceIds: string[]; remotePowerEnabled: boolean; fetchedAt: number }
  | { kind: 'update-required'; fetchedAt: number }
  | { kind: 'unavailable'; fetchedAt: number };

export type MobileWolWakePhase = 'idle' | 'waking' | 'waiting';

export interface MobileWolTargetInfo {
  deviceId: string;
  canWake: boolean;
  proxyDeviceIds: string[];
  proxyUpdateRequired: boolean;
  phase: MobileWolWakePhase;
}

export type MobileWolWakeResult =
  | { ok: true; alreadyOnline: boolean; proxyDeviceId: string; packetsSent: number }
  | { ok: false; errorCode: WolErrorCode };

export const MOBILE_WOL_PROBE_COOLDOWN_MS = 15_000;
const MAX_CONCURRENT_WOL_PROBES = 4;
const MAX_TRACKED_CAPABILITY_PEERS = 256;
const WAKE_WAITING_TIMEOUT_MS = 60_000;

interface PeerCapabilityScope {
  version?: string;
  connectionEpoch?: number;
}

interface PeerKnownVersion {
  version: string;
  fromPresence: boolean;
}

interface Snapshot {
  proxyEntries: ReadonlyMap<string, MobileWolProxyEntry>;
  wakePhases: ReadonlyMap<string, 'waking' | 'waiting'>;
}

const proxyEntries = new Map<string, MobileWolProxyEntry>();
const probedAt = new Map<string, number>();
const inflight = new Map<string, Promise<MobileWolProxyEntry>>();
// Object identity scopes negative `update-required` results to a peer's current link epoch
// and observed appVersion so late in-flight rejections cannot poison a reset/upgraded peer.
const peerCapabilityScopes = new Map<string, PeerCapabilityScope>();
const knownPeerVersions = new Map<string, PeerKnownVersion>();
const knownPeerEpochs = new Map<string, number>();
const wakePhases = new Map<string, 'waking' | 'waiting'>();
const waitTimers = new Map<string, ReturnType<typeof setTimeout>>();
let snapshot: Snapshot = { proxyEntries: new Map(), wakePhases: new Map() };
const listeners = new Set<() => void>();

function normalizePeerVersion(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : undefined;
}

function setBoundedEntry<V>(
  map: Map<string, V>,
  key: string,
  value: V,
  onEvict?: (evictedKey: string) => void,
): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= MAX_TRACKED_CAPABILITY_PEERS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
      onEvict?.(oldest);
    }
  }
  map.set(key, value);
}

function getOrCreatePeerCapabilityScope(deviceId: string): PeerCapabilityScope {
  const existing = peerCapabilityScopes.get(deviceId);
  if (existing) {
    peerCapabilityScopes.delete(deviceId);
    peerCapabilityScopes.set(deviceId, existing);
    return existing;
  }
  const created: PeerCapabilityScope = {
    version: knownPeerVersions.get(deviceId)?.version,
    connectionEpoch: knownPeerEpochs.get(deviceId),
  };
  let evictedNegativeEntry = false;
  setBoundedEntry(peerCapabilityScopes, deviceId, created, (evictedId) => {
    knownPeerVersions.delete(evictedId);
    knownPeerEpochs.delete(evictedId);
    if (proxyEntries.get(evictedId)?.kind === 'update-required') {
      proxyEntries.delete(evictedId);
      probedAt.delete(evictedId);
      evictedNegativeEntry = true;
    }
  });
  if (evictedNegativeEntry) publish();
  return created;
}

function publish(): void {
  snapshot = {
    proxyEntries: new Map(proxyEntries),
    wakePhases: new Map(wakePhases),
  };
  for (const listener of listeners) listener();
}

function clearWaitTimer(deviceId: string): void {
  const timer = waitTimers.get(deviceId);
  if (timer) {
    clearTimeout(timer);
    waitTimers.delete(deviceId);
  }
}

function clearAllState(): void {
  proxyEntries.clear();
  probedAt.clear();
  inflight.clear();
  peerCapabilityScopes.clear();
  knownPeerVersions.clear();
  knownPeerEpochs.clear();
  wakePhases.clear();
  for (const timer of waitTimers.values()) clearTimeout(timer);
  waitTimers.clear();
  publish();
}

subscribeMobileAuthOwner(() => {
  clearAllState();
});

export const mobileWolStore = {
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

function clearPeerCapabilityEntry(
  normalized: string,
  options: { keepKnownVersion?: boolean; keepKnownEpoch?: boolean } = {},
): boolean {
  peerCapabilityScopes.delete(normalized);
  if (!options.keepKnownVersion) {
    knownPeerVersions.delete(normalized);
  }
  if (!options.keepKnownEpoch) {
    knownPeerEpochs.delete(normalized);
  }
  inflight.delete(normalized);
  if (proxyEntries.get(normalized)?.kind === 'update-required') {
    proxyEntries.delete(normalized);
    probedAt.delete(normalized);
    return true;
  }
  return false;
}

/**
 * Invalidates cached `update-required` state for a peer (or peers matching a predicate / all peers
 * when omitted) and detaches any pre-reset in-flight probes so a late rejection from the previous
 * link generation cannot poison the next generation.
 */
export function invalidateMobileWolPeerCapability(
  target?: string | ((deviceId: string) => boolean),
  options: { keepKnownVersion?: boolean; keepKnownEpoch?: boolean } = {},
): void {
  try {
    if (target === undefined) {
      peerCapabilityScopes.clear();
      knownPeerVersions.clear();
      knownPeerEpochs.clear();
      inflight.clear();
      let changed = false;
      for (const [id, entry] of [...proxyEntries.entries()]) {
        if (entry.kind === 'update-required') {
          proxyEntries.delete(id);
          probedAt.delete(id);
          changed = true;
        }
      }
      if (changed) publish();
      return;
    }
    if (typeof target === 'function') {
      const tracked = new Set<string>([
        ...peerCapabilityScopes.keys(),
        ...knownPeerVersions.keys(),
        ...knownPeerEpochs.keys(),
        ...inflight.keys(),
      ]);
      for (const [id, entry] of proxyEntries.entries()) {
        if (entry.kind === 'update-required') tracked.add(id);
      }
      let changed = false;
      for (const id of tracked) {
        if (isScopedPeer(id)) continue;
        let matched = false;
        try {
          matched = Boolean(target(id));
        } catch {
          matched = false;
        }
        if (matched && clearPeerCapabilityEntry(id, options)) {
          changed = true;
        }
      }
      if (changed) publish();
      return;
    }
    const normalized = target.trim();
    if (!normalized || isScopedPeer(normalized)) return;
    if (clearPeerCapabilityEntry(normalized, options)) {
      publish();
    }
  } catch {
    // Best-effort WOL capability cache reset must never disrupt mobile transport recovery.
  }
}

export function noteMobileWolPeerVersion(
  deviceId: string,
  rawVersion: string | null | undefined,
  options: { fromPresence?: boolean } = {},
): void {
  try {
    const normalized = deviceId.trim();
    const version = normalizePeerVersion(rawVersion);
    if (!normalized || !version || isScopedPeer(normalized)) return;
    const prevKnown = knownPeerVersions.get(normalized);
    // Live WS presence takes precedence over cached roster rows within the same link epoch
    // so lagging REST directory snapshots cannot roll back appVersion and flap the cache.
    if (!options.fromPresence && prevKnown?.fromPresence) {
      return;
    }
    setBoundedEntry(knownPeerVersions, normalized, {
      version,
      fromPresence: options.fromPresence === true || prevKnown?.fromPresence === true,
    });
    const scope = peerCapabilityScopes.get(normalized);
    if (
      (scope && scope.version !== version)
      || (!scope && proxyEntries.get(normalized)?.kind === 'update-required')
    ) {
      invalidateMobileWolPeerCapability(normalized, { keepKnownVersion: true, keepKnownEpoch: true });
    }
  } catch {
    // Best-effort version observation must never disrupt presence handling.
  }
}

function observePeerConnectionEpoch(deviceId: string, connectionEpoch: number | undefined): void {
  const normalized = deviceId.trim();
  if (!normalized || connectionEpoch === undefined) return;
  const prevEpoch = knownPeerEpochs.get(normalized);
  setBoundedEntry(knownPeerEpochs, normalized, connectionEpoch);
  const scope = peerCapabilityScopes.get(normalized);
  if (
    (prevEpoch !== undefined && prevEpoch !== connectionEpoch)
    || (scope && scope.connectionEpoch !== undefined && scope.connectionEpoch !== connectionEpoch)
  ) {
    invalidateMobileWolPeerCapability(normalized, { keepKnownEpoch: true });
  }
}

export function syncMobileWolPeers(
  peers: readonly { deviceId: string; online: boolean; appVersion?: string | null; connectionEpoch?: number }[],
  fallbackConnectionEpoch?: number,
): void {
  for (const peer of peers) {
    observePeerConnectionEpoch(peer.deviceId, peer.connectionEpoch ?? fallbackConnectionEpoch);
    if (!peer.online) {
      invalidateMobileWolPeerCapability(peer.deviceId, { keepKnownEpoch: true });
    } else {
      noteMobileWolPeerVersion(peer.deviceId, peer.appVersion, { fromPresence: false });
    }
  }
}

export function syncMobileWolOnlineDevices(onlineDeviceIds: readonly string[]): void {
  if (wakePhases.size === 0) return;
  const onlineSet = new Set(onlineDeviceIds);
  let changed = false;
  for (const [deviceId, phase] of wakePhases) {
    if (phase === 'waiting' && onlineSet.has(deviceId)) {
      wakePhases.delete(deviceId);
      clearWaitTimer(deviceId);
      changed = true;
    }
  }
  if (changed) publish();
}

export async function probeMobileWolProxy(
  invoke: MachineStatusInvoker,
  proxyDeviceId: string,
  options: { force?: boolean; now?: () => number; observedVersion?: string | null; connectionEpoch?: number } = {},
): Promise<MobileWolProxyEntry> {
  const now = options.now ?? Date.now;
  observePeerConnectionEpoch(proxyDeviceId, options.connectionEpoch);
  if (options.observedVersion !== undefined) {
    noteMobileWolPeerVersion(proxyDeviceId, options.observedVersion, { fromPresence: false });
  }
  const existing = proxyEntries.get(proxyDeviceId);
  const last = probedAt.get(proxyDeviceId) ?? 0;
  if (!options.force && existing) {
    if (existing.kind === 'update-required') {
      if (peerCapabilityScopes.has(proxyDeviceId)) {
        return existing;
      }
    } else if (now() - last < MOBILE_WOL_PROBE_COOLDOWN_MS) {
      return existing;
    }
  }

  const running = inflight.get(proxyDeviceId);
  if (running) return running;

  const owner: MobileAuthOwnerGeneration = getMobileAuthOwner();
  const capScope = getOrCreatePeerCapabilityScope(proxyDeviceId);
  const req = (async (): Promise<MobileWolProxyEntry> => {
    try {
      const raw = await invoke<unknown>(proxyDeviceId, WOL_WAKE_CHANNEL, [{ op: 'probe' }], {
        background: true,
        noResultCache: true,
      });
      if (!isMobileAuthOwnerCurrent(owner) || peerCapabilityScopes.get(proxyDeviceId) !== capScope) {
        return { kind: 'unavailable', fetchedAt: now() };
      }
      const parsed = parseWolProbeReply(raw);
      const next: MobileWolProxyEntry = parsed
        ? {
            kind: 'ready',
            wakeableDeviceIds: parsed.wakeableTargets.map((item) => item.deviceId),
            remotePowerEnabled: parsed.remotePowerEnabled,
            fetchedAt: now(),
          }
        : { kind: 'unavailable', fetchedAt: now() };
      probedAt.set(proxyDeviceId, next.fetchedAt);
      proxyEntries.set(proxyDeviceId, next);
      publish();
      return next;
    } catch (error) {
      if (!isMobileAuthOwnerCurrent(owner) || peerCapabilityScopes.get(proxyDeviceId) !== capScope) {
        return { kind: 'unavailable', fetchedAt: now() };
      }
      const fetchedAt = now();
      if (extractWolErrorCode(error) === 'WOL_PROXY_UPDATE_REQUIRED') {
        const next: MobileWolProxyEntry = { kind: 'update-required', fetchedAt };
        probedAt.set(proxyDeviceId, fetchedAt);
        proxyEntries.set(proxyDeviceId, next);
        publish();
        return next;
      }
      const prior = proxyEntries.get(proxyDeviceId);
      if (!options.force && prior?.kind === 'ready') {
        probedAt.set(proxyDeviceId, fetchedAt);
        return prior;
      }
      const next: MobileWolProxyEntry = { kind: 'unavailable', fetchedAt };
      probedAt.set(proxyDeviceId, fetchedAt);
      proxyEntries.set(proxyDeviceId, next);
      publish();
      return next;
    }
  })();

  inflight.set(proxyDeviceId, req);
  void req.finally(() => {
    if (inflight.get(proxyDeviceId) === req) {
      inflight.delete(proxyDeviceId);
    }
  });
  return req;
}

export async function probeMobileWolProxies(
  invoke: MachineStatusInvoker,
  proxyDeviceIds: readonly string[],
  options: { force?: boolean; now?: () => number; shouldContinue?: () => boolean } = {},
): Promise<void> {
  const unique = [...new Set(proxyDeviceIds.filter(Boolean))];
  if (unique.length === 0) return;
  const owner = getMobileAuthOwner();
  const canContinue = () => isMobileAuthOwnerCurrent(owner) && (options.shouldContinue?.() ?? true);
  let cursor = 0;
  const workerCount = Math.min(MAX_CONCURRENT_WOL_PROBES, unique.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < unique.length && canContinue()) {
      const proxyId = unique[cursor++];
      if (proxyId) {
        await probeMobileWolProxy(invoke, proxyId, options);
      }
    }
  });
  await Promise.all(workers);
}

export function deriveMobileWolTargets(
  rows: readonly DeviceListItem<DeviceView>[],
  entries: ReadonlyMap<string, MobileWolProxyEntry>,
  phases: ReadonlyMap<string, 'waking' | 'waiting'>,
): ReadonlyMap<string, MobileWolTargetInfo> {
  const result = new Map<string, MobileWolTargetInfo>();
  const onlineProxyIds = rows
    .filter((row) => row.device.online && row.canOpen && isDesktopDevicePlatform(row.device.platform))
    .map((row) => row.device.deviceId);
  if (onlineProxyIds.length === 0 && phases.size === 0) return result;

  const proxiesByTarget = new Map<string, string[]>();
  let hasOutdatedProxy = false;
  for (const proxyId of onlineProxyIds) {
    const entry = entries.get(proxyId);
    if (!entry) continue;
    if (entry.kind === 'update-required') {
      hasOutdatedProxy = true;
      continue;
    }
    if (entry.kind !== 'ready') continue;
    for (const targetId of entry.wakeableDeviceIds) {
      const list = proxiesByTarget.get(targetId) ?? [];
      if (!list.includes(proxyId)) list.push(proxyId);
      proxiesByTarget.set(targetId, list);
    }
  }

  for (const row of rows) {
    if (row.device.online || !isDesktopDevicePlatform(row.device.platform)) continue;
    const deviceId = row.device.deviceId;
    const proxyDeviceIds = proxiesByTarget.get(deviceId) ?? [];
    const phase = phases.get(deviceId) ?? 'idle';
    if (proxyDeviceIds.length > 0 || phase !== 'idle' || hasOutdatedProxy) {
      result.set(deviceId, {
        deviceId,
        canWake: proxyDeviceIds.length > 0,
        proxyDeviceIds,
        proxyUpdateRequired: proxyDeviceIds.length === 0 && hasOutdatedProxy,
        phase,
      });
    }
  }
  return result;
}

export async function wakeMobileOfflineDevice(
  invoke: MachineStatusInvoker,
  targetDeviceId: string,
  proxyDeviceIds: readonly string[],
): Promise<MobileWolWakeResult> {
  const owner = getMobileAuthOwner();
  const candidates = [...new Set(proxyDeviceIds.filter(Boolean))];
  if (candidates.length === 0) {
    return { ok: false, errorCode: 'WOL_LAN_MISMATCH' };
  }

  clearWaitTimer(targetDeviceId);
  wakePhases.set(targetDeviceId, 'waking');
  publish();

  let lastErrorCode: WolErrorCode = 'WOL_UNAVAILABLE';
  for (const proxyId of candidates) {
    if (!isMobileAuthOwnerCurrent(owner)) {
      return { ok: false, errorCode: 'WOL_UNAVAILABLE' };
    }
    if (proxyEntries.get(proxyId)?.kind === 'update-required' && peerCapabilityScopes.has(proxyId)) {
      lastErrorCode = 'WOL_PROXY_UPDATE_REQUIRED';
      continue;
    }
    const capScope = getOrCreatePeerCapabilityScope(proxyId);
    try {
      const raw = await invoke<unknown>(
        proxyId,
        WOL_WAKE_CHANNEL,
        [{ op: 'wake', targetDeviceId }],
        { background: true, noResultCache: true },
      );
      if (!isMobileAuthOwnerCurrent(owner)) {
        return { ok: false, errorCode: 'WOL_UNAVAILABLE' };
      }
      const reply = parseWolWakeReply(raw);
      if (!reply) {
        lastErrorCode = 'WOL_UNAVAILABLE';
        continue;
      }
      if (reply.alreadyOnline) {
        wakePhases.delete(targetDeviceId);
        publish();
      } else {
        wakePhases.set(targetDeviceId, 'waiting');
        publish();
        const timer = setTimeout(() => {
          waitTimers.delete(targetDeviceId);
          if (wakePhases.get(targetDeviceId) === 'waiting') {
            wakePhases.delete(targetDeviceId);
            publish();
          }
        }, WAKE_WAITING_TIMEOUT_MS);
        waitTimers.set(targetDeviceId, timer);
      }
      return {
        ok: true,
        alreadyOnline: reply.alreadyOnline,
        proxyDeviceId: reply.proxyDeviceId,
        packetsSent: reply.packetsSent,
      };
    } catch (error) {
      if (!isMobileAuthOwnerCurrent(owner)) {
        return { ok: false, errorCode: 'WOL_UNAVAILABLE' };
      }
      lastErrorCode = extractWolErrorCode(error) ?? 'WOL_UNAVAILABLE';
      if (
        lastErrorCode === 'WOL_PROXY_UPDATE_REQUIRED'
        && peerCapabilityScopes.get(proxyId) === capScope
      ) {
        const fetchedAt = Date.now();
        probedAt.set(proxyId, fetchedAt);
        proxyEntries.set(proxyId, { kind: 'update-required', fetchedAt });
        publish();
      }
      if (lastErrorCode === 'WOL_RATE_LIMITED') {
        break;
      }
    }
  }

  if (isMobileAuthOwnerCurrent(owner)) {
    wakePhases.delete(targetDeviceId);
    publish();
  }
  return { ok: false, errorCode: lastErrorCode };
}
