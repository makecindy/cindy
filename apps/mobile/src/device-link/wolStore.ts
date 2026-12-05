/**
 * Pure JS/TS Mobile Wake-on-LAN (WOL) proxy store.
 *
 * - Probes online controllable same-account computers via `WOL_WAKE_CHANNEL` (`op: 'probe'`)
 *   using background invoke with 15s cooldown and a 4-way concurrency cap.
 * - A computer that answered the channel as unknown (older Cindy) is not probed again while its
 *   link identity and app version stay the same, for at most `WOL_PEER_VERDICT_TTL_MS`, and until it is listed
 *   offline or leaves a loaded list (`isWolPeerVerdictCurrent`, shared with Desktop/Host).
 * - Never receives or stores raw MAC addresses; only tracks which online LAN proxy computer(s)
 *   can wake each offline computer on the same account.
 * - Clears all state immediately when the signed-in account changes.
 */
import {
  createWolPeerVerdict,
  extractWolErrorCode,
  isWolPeerVerdictCurrent,
  parseWolProbeReply,
  parseWolWakeReply,
  WOL_WAKE_CHANNEL,
  type DeviceView,
  type WolErrorCode,
  type WolPeerLinkIdentity,
  type WolPeerVerdict,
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

/** Current link and directory app version of a proxy computer, used to keep or drop an `update-required` verdict. */
export type MobileWolPeerReader = (deviceId: string) => {
  link: WolPeerLinkIdentity | null;
  appVersion?: string | null;
};

export const MOBILE_WOL_PROBE_COOLDOWN_MS = 15_000;
const MAX_CONCURRENT_WOL_PROBES = 4;
const MAX_UPDATE_REQUIRED_VERDICTS = 256;
const WAKE_WAITING_TIMEOUT_MS = 60_000;

interface Snapshot {
  proxyEntries: ReadonlyMap<string, MobileWolProxyEntry>;
  wakePhases: ReadonlyMap<string, 'waking' | 'waiting'>;
}

const proxyEntries = new Map<string, MobileWolProxyEntry>();
const probedAt = new Map<string, number>();
const inflight = new Map<string, Promise<MobileWolProxyEntry>>();
const updateRequiredVerdicts = new Map<string, WolPeerVerdict>();
// Probes whose rejection may still become a verdict; revoked when the computer goes offline or leaves the list.
const pendingVerdictProbes = new Map<string, { revoked: boolean }>();
const wakePhases = new Map<string, 'waking' | 'waiting'>();
const waitTimers = new Map<string, ReturnType<typeof setTimeout>>();
let snapshot: Snapshot = { proxyEntries: new Map(), wakePhases: new Map() };
const listeners = new Set<() => void>();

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
  updateRequiredVerdicts.clear();
  for (const probe of pendingVerdictProbes.values()) probe.revoked = true;
  pendingVerdictProbes.clear();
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

export interface MobileWolListedDevice {
  readonly deviceId: string;
  readonly online: boolean;
}

/**
 * Called with the device list whenever it changes. `loaded` is true only once the list has been read from the server
 * (a screen starts with an empty list while the first read is in flight, which says nothing about absent devices).
 */
export function syncMobileWolOnlineDevices(
  devices: readonly MobileWolListedDevice[],
  options: { readonly loaded: boolean },
): void {
  const listedOnline = new Map(devices.map((device) => [device.deviceId, device.online]));
  const onlineSet = new Set(devices.filter((device) => device.online).map((device) => device.deviceId));
  // Listed offline, or missing from a loaded list: an older Cindy may come back upgraded, so its update-required
  // verdict does not carry over and a probe still in flight must not write one back.
  const gone = (deviceId: string) => {
    const online = listedOnline.get(deviceId);
    return online === undefined ? options.loaded : !online;
  };
  for (const deviceId of updateRequiredVerdicts.keys()) {
    if (gone(deviceId)) updateRequiredVerdicts.delete(deviceId);
  }
  for (const [deviceId, probe] of pendingVerdictProbes) {
    if (gone(deviceId)) probe.revoked = true;
  }
  if (wakePhases.size === 0) return;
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
  options: { force?: boolean; now?: () => number; readPeer?: MobileWolPeerReader } = {},
): Promise<MobileWolProxyEntry> {
  const now = options.now ?? Date.now;
  const existing = proxyEntries.get(proxyDeviceId);
  const verdict = updateRequiredVerdicts.get(proxyDeviceId);
  let verdictExpired = false;
  if (existing?.kind === 'update-required' && verdict && options.readPeer) {
    const peer = options.readPeer(proxyDeviceId);
    // Same link and version, within the time limit: the older Cindy would reject again, even on an explicit refresh.
    if (isWolPeerVerdictCurrent(verdict, peer.link, peer.appVersion, now())) return existing;
    updateRequiredVerdicts.delete(proxyDeviceId);
    // The link, version or time limit changed: the cached "needs update" is stale, so ask now rather than after cooldown.
    verdictExpired = true;
  }
  const last = probedAt.get(proxyDeviceId) ?? 0;
  if (!options.force && !verdictExpired && existing && now() - last < MOBILE_WOL_PROBE_COOLDOWN_MS) {
    return existing;
  }

  const running = inflight.get(proxyDeviceId);
  if (running) return running;

  const owner: MobileAuthOwnerGeneration = getMobileAuthOwner();
  // The link and version the probe goes out on; a rejection is remembered only if the link is the same afterwards.
  const atRequest = options.readPeer?.(proxyDeviceId);
  const pending = { revoked: false };
  pendingVerdictProbes.set(proxyDeviceId, pending);
  const req = (async (): Promise<MobileWolProxyEntry> => {
    try {
      const raw = await invoke<unknown>(proxyDeviceId, WOL_WAKE_CHANNEL, [{ op: 'probe' }], {
        background: true,
        noResultCache: true,
      });
      if (!isMobileAuthOwnerCurrent(owner)) {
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
      updateRequiredVerdicts.delete(proxyDeviceId);
      probedAt.set(proxyDeviceId, next.fetchedAt);
      proxyEntries.set(proxyDeviceId, next);
      publish();
      return next;
    } catch (error) {
      if (!isMobileAuthOwnerCurrent(owner)) {
        return { kind: 'unavailable', fetchedAt: now() };
      }
      const fetchedAt = now();
      if (extractWolErrorCode(error) === 'WOL_PROXY_UPDATE_REQUIRED') {
        // A reply whose link has since changed leaves the verdict alone: a newer probe may already hold it.
        const verdict = atRequest && options.readPeer && !pending.revoked
          ? createWolPeerVerdict(atRequest.link, options.readPeer(proxyDeviceId).link, atRequest.appVersion, fetchedAt)
          : null;
        if (verdict) {
          updateRequiredVerdicts.delete(proxyDeviceId);
          if (updateRequiredVerdicts.size >= MAX_UPDATE_REQUIRED_VERDICTS) {
            const oldest = updateRequiredVerdicts.keys().next().value;
            if (oldest !== undefined) updateRequiredVerdicts.delete(oldest);
          }
          updateRequiredVerdicts.set(proxyDeviceId, verdict);
        }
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
      updateRequiredVerdicts.delete(proxyDeviceId);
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
    if (pendingVerdictProbes.get(proxyDeviceId) === pending) {
      pendingVerdictProbes.delete(proxyDeviceId);
    }
  });
  return req;
}

export async function probeMobileWolProxies(
  invoke: MachineStatusInvoker,
  proxyDeviceIds: readonly string[],
  options: { force?: boolean; now?: () => number; shouldContinue?: () => boolean; readPeer?: MobileWolPeerReader } = {},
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
