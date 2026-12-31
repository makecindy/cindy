import {
  createWolPeerVerdict,
  extractWolErrorCode,
  isWolPeerVerdictCurrent,
  parseWolPowerReply,
  parseWolProbeReply,
  parseWolWakeReply,
  resolveSupportedWolPowerActions,
  WOL_WAKE_CHANNEL,
  type DeviceView,
  type WolErrorCode,
  type WolPeerLinkIdentity,
  type WolPeerVerdict,
  type WolPowerAction,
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
import {
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from './selfHostedRelayRouting';

export type MobileWolProxyEntry =
  | {
      kind: 'ready';
      wakeableDeviceIds: string[];
      remotePowerEnabled: boolean;
      supportedPowerActions: WolPowerAction[];
      fetchedAt: number;
    }
  | { kind: 'update-required'; fetchedAt: number }
  | { kind: 'unavailable'; fetchedAt: number };

export type MobileWolPowerResult =
  | { ok: true; action: WolPowerAction }
  | { ok: false; errorCode: WolErrorCode };

export type MobileWolWakePhase = 'idle' | 'waking' | 'waiting';

export interface MobileWolTargetInfo {
  deviceId: string;
  canWake: boolean;
  proxyDeviceIds: string[];
  proxyUpdateRequired: boolean;
  phase: MobileWolWakePhase;
  timedOut?: boolean;
}

export type MobileWolWakeResult =
  | { ok: true; alreadyOnline: boolean; proxyDeviceId: string; packetsSent: number }
  | { ok: false; errorCode: WolErrorCode };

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
  wakeTimedOutIds: ReadonlySet<string>;
}

const proxyEntries = new Map<string, MobileWolProxyEntry>();
const probedAt = new Map<string, number>();
const inflight = new Map<string, Promise<MobileWolProxyEntry>>();
const updateRequiredVerdicts = new Map<string, WolPeerVerdict>();
const pendingVerdictProbes = new Map<string, { revoked: boolean }>();
const wakePhases = new Map<string, 'waking' | 'waiting'>();
const wakeTimedOutIds = new Set<string>();
const wakeGen = new Map<string, number>();
const onlineDeviceIds = new Set<string>();
const waitTimers = new Map<string, ReturnType<typeof setTimeout>>();
let snapshot: Snapshot = {
  proxyEntries: new Map(),
  wakePhases: new Map(),
  wakeTimedOutIds: new Set(),
};
const listeners = new Set<() => void>();

function publish(): void {
  snapshot = {
    proxyEntries: new Map(proxyEntries),
    wakePhases: new Map(wakePhases),
    wakeTimedOutIds: new Set(wakeTimedOutIds),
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
  wakeTimedOutIds.clear();
  wakeGen.clear();
  onlineDeviceIds.clear();
  for (const timer of waitTimers.values()) clearTimeout(timer);
  waitTimers.clear();
  publish();
}

subscribeMobileAuthOwner(() => {
  clearAllState();
});

subscribeSelfHostedRelayRoute(() => {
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

export function clearMobileWolTimeout(deviceId?: string): void {
  if (deviceId) {
    if (!wakeTimedOutIds.delete(deviceId)) return;
    publish();
    return;
  }
  if (wakeTimedOutIds.size === 0) return;
  wakeTimedOutIds.clear();
  publish();
}

export function syncMobileWolOnlineDevices(
  devices: readonly MobileWolListedDevice[],
  options: { readonly loaded: boolean },
): void {
  const listedOnline = new Map(devices.map((device) => [device.deviceId, device.online]));
  const onlineSet = new Set(devices.filter((device) => device.online).map((device) => device.deviceId));
  for (const [deviceId, isOnline] of listedOnline) {
    if (isOnline) onlineDeviceIds.add(deviceId);
    else onlineDeviceIds.delete(deviceId);
  }
  if (options.loaded) {
    for (const deviceId of [...onlineDeviceIds]) {
      if (!listedOnline.has(deviceId)) onlineDeviceIds.delete(deviceId);
    }
  }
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
  if (wakePhases.size === 0 && wakeTimedOutIds.size === 0) return;
  let changed = false;
  for (const [deviceId] of wakePhases) {
    const removed = options.loaded && !listedOnline.has(deviceId);
    if (onlineSet.has(deviceId) || removed) {
      wakePhases.delete(deviceId);
      clearWaitTimer(deviceId);
      wakeGen.set(deviceId, (wakeGen.get(deviceId) ?? 0) + 1);
      changed = true;
    }
  }
  for (const deviceId of wakeTimedOutIds) {
    if (onlineSet.has(deviceId) || (options.loaded && !listedOnline.has(deviceId))) {
      wakeTimedOutIds.delete(deviceId);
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
    if (isWolPeerVerdictCurrent(verdict, peer.link, peer.appVersion, now())) return existing;
    updateRequiredVerdicts.delete(proxyDeviceId);
    verdictExpired = true;
  }
  const last = probedAt.get(proxyDeviceId) ?? 0;
  if (!options.force && !verdictExpired && existing && now() - last < MOBILE_WOL_PROBE_COOLDOWN_MS) {
    return existing;
  }

  const running = inflight.get(proxyDeviceId);
  if (running) return running;

  const owner: MobileAuthOwnerGeneration = getMobileAuthOwner();
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  const isScopeCurrent = () =>
    isMobileAuthOwnerCurrent(owner) && getSelfHostedRelayRouteGeneration() === relayGeneration;
  const atRequest = options.readPeer?.(proxyDeviceId);
  const pending = { revoked: false };
  pendingVerdictProbes.set(proxyDeviceId, pending);
  const req = (async (): Promise<MobileWolProxyEntry> => {
    try {
      const raw = await invoke<unknown>(proxyDeviceId, WOL_WAKE_CHANNEL, [{ op: 'probe' }], {
        background: true,
        noResultCache: true,
      });
      if (!isScopeCurrent()) {
        return { kind: 'unavailable', fetchedAt: now() };
      }
      const parsed = parseWolProbeReply(raw);
      const next: MobileWolProxyEntry = parsed
        ? {
            kind: 'ready',
            wakeableDeviceIds: parsed.wakeableTargets.map((item) => item.deviceId),
            remotePowerEnabled: parsed.remotePowerEnabled,
            supportedPowerActions: resolveSupportedWolPowerActions(
              parsed.remotePowerEnabled,
              parsed.supportedPowerActions,
            ),
            fetchedAt: now(),
          }
        : { kind: 'unavailable', fetchedAt: now() };
      updateRequiredVerdicts.delete(proxyDeviceId);
      probedAt.set(proxyDeviceId, next.fetchedAt);
      proxyEntries.set(proxyDeviceId, next);
      publish();
      return next;
    } catch (error) {
      if (!isScopeCurrent()) {
        return { kind: 'unavailable', fetchedAt: now() };
      }
      const fetchedAt = now();
      if (extractWolErrorCode(error) === 'WOL_PROXY_UPDATE_REQUIRED') {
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
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  const canContinue = () =>
    isMobileAuthOwnerCurrent(owner)
    && getSelfHostedRelayRouteGeneration() === relayGeneration
    && (options.shouldContinue?.() ?? true);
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
  timedOutIds?: ReadonlySet<string>,
): ReadonlyMap<string, MobileWolTargetInfo> {
  const result = new Map<string, MobileWolTargetInfo>();
  const onlineProxyIds = rows
    .filter((row) => row.device.online && row.canOpen && isDesktopDevicePlatform(row.device.platform))
    .map((row) => row.device.deviceId);
  if (onlineProxyIds.length === 0 && phases.size === 0 && (!timedOutIds || timedOutIds.size === 0)) {
    return result;
  }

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
    const timedOut = timedOutIds?.has(deviceId) === true;
    if (proxyDeviceIds.length > 0 || phase !== 'idle' || hasOutdatedProxy || timedOut) {
      result.set(deviceId, {
        deviceId,
        canWake: proxyDeviceIds.length > 0,
        proxyDeviceIds,
        proxyUpdateRequired: proxyDeviceIds.length === 0 && hasOutdatedProxy,
        phase,
        ...(timedOut ? { timedOut: true } : {}),
      });
    }
  }
  return result;
}

export async function wakeMobileOfflineDevice(
  invoke: MachineStatusInvoker,
  targetDeviceId: string,
  proxyDeviceIds: readonly string[],
  options?: { onTimeout?: () => void },
): Promise<MobileWolWakeResult> {
  const owner = getMobileAuthOwner();
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  const isScopeCurrent = () =>
    isMobileAuthOwnerCurrent(owner) && getSelfHostedRelayRouteGeneration() === relayGeneration;
  const candidates = [...new Set(proxyDeviceIds.filter(Boolean))];
  if (candidates.length === 0) {
    return { ok: false, errorCode: 'WOL_LAN_MISMATCH' };
  }

  clearWaitTimer(targetDeviceId);
  const gen = (wakeGen.get(targetDeviceId) ?? 0) + 1;
  wakeGen.set(targetDeviceId, gen);
  wakeTimedOutIds.delete(targetDeviceId);
  wakePhases.set(targetDeviceId, 'waking');
  publish();

  const isWakeCurrent = () =>
    isScopeCurrent() && wakeGen.get(targetDeviceId) === gen;

  let lastErrorCode: WolErrorCode = 'WOL_UNAVAILABLE';
  for (const proxyId of candidates) {
    if (!isWakeCurrent()) {
      return { ok: false, errorCode: 'WOL_UNAVAILABLE' };
    }
    try {
      const raw = await invoke<unknown>(
        proxyId,
        WOL_WAKE_CHANNEL,
        [{ op: 'wake', targetDeviceId }],
        { background: false, noResultCache: true },
      );
      if (!isScopeCurrent()) {
        return { ok: false, errorCode: 'WOL_UNAVAILABLE' };
      }
      const reply = parseWolWakeReply(raw);
      if (!reply) {
        lastErrorCode = 'WOL_UNAVAILABLE';
        continue;
      }
      if (!isWakeCurrent()) {
        return {
          ok: true,
          alreadyOnline: reply.alreadyOnline || onlineDeviceIds.has(targetDeviceId),
          proxyDeviceId: reply.proxyDeviceId,
          packetsSent: reply.packetsSent,
        };
      }
      if (reply.alreadyOnline || onlineDeviceIds.has(targetDeviceId)) {
        wakePhases.delete(targetDeviceId);
        wakeTimedOutIds.delete(targetDeviceId);
        publish();
        return {
          ok: true,
          alreadyOnline: true,
          proxyDeviceId: reply.proxyDeviceId,
          packetsSent: reply.packetsSent,
        };
      }
      wakePhases.set(targetDeviceId, 'waiting');
      publish();
      const timer = setTimeout(() => {
        if (waitTimers.get(targetDeviceId) !== timer) return;
        waitTimers.delete(targetDeviceId);
        if (!isWakeCurrent() || onlineDeviceIds.has(targetDeviceId)) return;
        if (wakePhases.get(targetDeviceId) === 'waiting') {
          wakePhases.delete(targetDeviceId);
          wakeTimedOutIds.add(targetDeviceId);
          publish();
          options?.onTimeout?.();
        }
      }, WAKE_WAITING_TIMEOUT_MS);
      waitTimers.set(targetDeviceId, timer);
      return {
        ok: true,
        alreadyOnline: reply.alreadyOnline,
        proxyDeviceId: reply.proxyDeviceId,
        packetsSent: reply.packetsSent,
      };
    } catch (error) {
      if (!isWakeCurrent()) {
        return { ok: false, errorCode: 'WOL_UNAVAILABLE' };
      }
      lastErrorCode = extractWolErrorCode(error) ?? 'WOL_UNAVAILABLE';
      if (lastErrorCode === 'WOL_RATE_LIMITED') {
        break;
      }
    }
  }

  if (isWakeCurrent()) {
    wakePhases.delete(targetDeviceId);
    publish();
  }
  return { ok: false, errorCode: lastErrorCode };
}

export function deriveMobileRemotePowerActions(
  deviceId: string,
  entries: ReadonlyMap<string, MobileWolProxyEntry>,
): WolPowerAction[] {
  const entry = entries.get(deviceId);
  if (!entry || entry.kind !== 'ready' || !entry.remotePowerEnabled) return [];
  return entry.supportedPowerActions;
}

export async function requestMobileRemotePower(
  invoke: MachineStatusInvoker,
  targetDeviceId: string,
  action: WolPowerAction,
): Promise<MobileWolPowerResult> {
  const owner = getMobileAuthOwner();
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  const isScopeCurrent = () =>
    isMobileAuthOwnerCurrent(owner) && getSelfHostedRelayRouteGeneration() === relayGeneration;
  try {
    const raw = await invoke<unknown>(
      targetDeviceId,
      WOL_WAKE_CHANNEL,
      [{ op: 'power', action }],
      { noResultCache: true },
    );
    if (!isScopeCurrent()) return { ok: false, errorCode: 'WOL_UNAVAILABLE' };
    const reply = parseWolPowerReply(raw);
    if (!reply) return { ok: false, errorCode: 'WOL_UNAVAILABLE' };
    return { ok: true, action: reply.action };
  } catch (error) {
    return { ok: false, errorCode: extractWolErrorCode(error) ?? 'WOL_UNAVAILABLE' };
  }
}
