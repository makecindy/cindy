/**
 * LAN Proxy Wake-on-LAN (WOL) & opt-in Remote Power service core.
 *
 * Pure Node (no Electron imports) so Desktop and Node Host share the exact same
 * validation, subnet matching, UDP broadcast, rate-limiting, and security gates.
 *
 * Privacy invariant: raw MAC addresses and LAN IPs are NEVER written to logs or
 * returned to controllers in `probe` / `wake` / status snapshots.
 */
import { execFile } from 'node:child_process';
import dgram from 'node:dgram';
import os from 'node:os';
import {
  buildWolMagicPacket,
  collectWolInterfacesFromNetworkMap,
  extractWolErrorCode,
  isScopedPeer,
  matchWolInterfacesBySubnet,
  parseWolProbeReply,
  parseWolProfileReply,
  parseWolRequest,
  parseWolWakeReply,
  parseWolPowerReply,
  WOL_DEFAULT_PORT,
  WOL_PROTOCOL_VERSION,
  WolRateLimiter,
  type NetworkInterfaceEntryLike,
  type WolErrorCode,
  type WolInterfaceTarget,
  type WolPort,
  type WolPowerAction,
  type WolPowerReply,
  type WolProbeReply,
  type WolProfileReply,
  type WolRequest,
  type WolWakeableTargetSummary,
  type WolWakeReply,
} from '@cindy/device-link';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import { createLogger } from '../logger.js';
import {
  buildWolRelayDirectoryScope,
  createWolRegistryStore,
  hashWolAccountScope,
  isWolRecordWakeable,
  WOL_OFFICIAL_DIRECTORY_SCOPE,
  type WolRegistryStore,
} from './wolRegistryStore.js';

export { buildWolRelayDirectoryScope, WOL_OFFICIAL_DIRECTORY_SCOPE };

const log = createLogger('device-link:wol');

const MAX_CONCURRENT_PEER_OPS = 4;
const PEER_PROFILE_SYNC_COOLDOWN_MS = 60_000;
const MAX_TRACKED_CAPABILITY_PEERS = 256;
const REMOTE_POWER_EXECUTION_DELAY_MS = 250;
const DEFAULT_PEER_PROBE_TIMEOUT_MS = 3_000;
const DEFAULT_SNAPSHOT_TOTAL_TIMEOUT_MS = 4_000;

export interface WolRemoteRequestContext {
  controllerPlatform?: string | null;
  isMobileController?: boolean;
  assertAccessCurrent?: () => void;
}

export interface WolAccountDevice {
  deviceId: string;
  online: boolean;
  platform: string | null;
  /** Optional observed peer Cindy app version (used to invalidate cached WOL channel misses on upgrade). */
  appVersion?: string | null;
  remoteControlEnabled: boolean;
  /**
   * Authoritative signal that the peer is online and explicitly disabled remote control.
   * Separated from UI-projected `remoteControlEnabled` (which may also be `false` when the
   * local control path is transiently unreachable) so transient reachability blips never purge
   * cached WOL profiles. When omitted, falls back to `online && !remoteControlEnabled`.
   */
  remoteControlExplicitlyDisabled?: boolean;
  controlEnabled: boolean;
  isSelf: boolean;
}

export interface WolAccountDirectorySnapshot {
  devices: readonly WolAccountDevice[];
  /**
   * `true` only when the directory snapshot is a fresh, complete official account directory
   * (`!partial && !stale && accountDirectory`). When `false`, absence from `devices` MUST NOT
   * reject `wake` / `op: 'profile'` as permanently unregistered or forbidden (`[WOL_UNAVAILABLE]`).
   */
  authoritative: boolean;
  /**
   * Source member directory scope that produced `devices` (e.g. `'official'` or `'relay:<hash>'`).
   * Preserved even on `partial`, `stale`, or `encryptedOnly` snapshots so in-flight wakes bind to
   * their source directory for pre-send cancellation.
   */
  directoryScope?: string;
  /**
   * `true` only when this snapshot is fresh and complete enough (`!partial && !stale && !encryptedOnly`)
   * to prune absent devices and tag synced profiles under `directoryScope`. Defaults to
   * `Boolean(directoryScope)` when omitted.
   */
  pruneAuthoritative?: boolean;
}

export type WolAccountDevicesResult = readonly WolAccountDevice[] | WolAccountDirectorySnapshot;

function normalizeDirectorySnapshot(raw: WolAccountDevicesResult): WolAccountDirectorySnapshot {
  if (Array.isArray(raw)) {
    return {
      devices: raw,
      authoritative: true,
      directoryScope: WOL_OFFICIAL_DIRECTORY_SCOPE,
      pruneAuthoritative: true,
    };
  }
  const snapshot = raw as WolAccountDirectorySnapshot;
  const authoritative = snapshot.authoritative !== false;
  const explicitScope = snapshot.directoryScope?.trim() || undefined;
  const directoryScope = explicitScope ?? (authoritative ? WOL_OFFICIAL_DIRECTORY_SCOPE : undefined);
  const pruneAuthoritative =
    snapshot.pruneAuthoritative !== undefined
      ? snapshot.pruneAuthoritative === true && Boolean(directoryScope)
      : Boolean(directoryScope);
  return {
    devices: snapshot.devices,
    authoritative,
    ...(directoryScope ? { directoryScope } : {}),
    pruneAuthoritative,
  };
}

export interface WolOfflineDeviceAvailability {
  deviceId: string;
  canWake: boolean;
  proxyDeviceIds: string[];
  /** At least one online same-account desktop peer returned CHANNEL_NOT_ALLOWED. */
  proxyUpdateRequired: boolean;
}

export interface WolControllerStatusSnapshot {
  offlineTargets: Record<string, WolOfflineDeviceAvailability>;
  remotePowerEnabledDeviceIds: string[];
  outdatedProxyDeviceIds: string[];
}

export type WolWakeControllerResult =
  | { ok: true; reply: WolWakeReply }
  | { ok: false; errorCode: WolErrorCode; message: string };

export type WolPowerControllerResult =
  | { ok: true; reply: WolPowerReply }
  | { ok: false; errorCode: WolErrorCode; message: string };

export interface WolServicePorts {
  getUserDataDir: () => string;
  getAccountScope: () => string | null;
  getSelfDeviceId: () => string | null;
  listAccountDevices: () => Promise<WolAccountDevicesResult>;
  isRemotePowerControlEnabled: () => boolean;
  /** Optional live check verifying remote control is still enabled and controller is not revoked. */
  isControllerAuthorized?: (controllerDeviceId: string) => boolean;
  /**
   * Independent proxy authorization bound to the authenticated controller device identity
   * (e.g. account-scoped `wolTrustedProxyDeviceIdsByAccount` grant). Required before returning raw NIC/MAC profiles
   * (`op: 'profile'`); defaults to fail-closed (`false`) so self-reported `platform` alone never grants access.
   */
  isProfileProxyAuthorized?: (controllerDeviceId: string) => boolean;
  invokePeerWol: (deviceId: string, request: WolRequest) => Promise<unknown>;
  readNetworkInterfaces?: () => Readonly<Record<string, readonly NetworkInterfaceEntryLike[] | undefined>>;
  sendUdpPacket?: (
    packet: Uint8Array,
    broadcastAddress: string,
    port: WolPort,
    beforeSend?: () => void,
  ) => Promise<void>;
  executePowerAction?: (action: WolPowerAction) => Promise<void>;
  /** Schedules a delayed power action and optionally returns a cancellation handle. */
  schedulePowerAction?: (fn: () => void, delayMs: number) => (() => void) | void;
  /** Per-peer timeout for `op: 'probe'` calls inside `getControllerStatusSnapshot`. */
  probeTimeoutMs?: number;
  /** Overall deadline across all probe batches inside `getControllerStatusSnapshot`. */
  snapshotTotalTimeoutMs?: number;
  now?: () => number;
  registryStore?: WolRegistryStore;
  rateLimiter?: WolRateLimiter;
}

function shortRef(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

export interface WolUdpSocketLike {
  once(event: 'error', listener: (err: Error) => void): unknown;
  bind(port: number, callback: () => void): unknown;
  setBroadcast(flag: boolean): unknown;
  send(
    msg: Buffer,
    offset: number,
    length: number,
    port: number,
    address: string,
    callback: (err: Error | null) => void,
  ): unknown;
  close(): unknown;
}

export function readTrustedWolProxyIdsForAccount(
  trustedByAccount: Readonly<Record<string, readonly string[]>> | undefined,
  accountScope: string | null | undefined,
): string[] {
  const scope = accountScope?.trim();
  if (!scope || !trustedByAccount) return [];
  const key = hashWolAccountScope(scope);
  const list = trustedByAccount[key];
  return Array.isArray(list) ? [...list] : [];
}

export function isWolProfileProxyAuthorizedForAccount(params: {
  remoteControlEnabled: boolean;
  isControllerAllowed: boolean;
  trustedByAccount: Readonly<Record<string, readonly string[]>> | undefined;
  accountScope: string | null | undefined;
  controllerDeviceId: string;
}): boolean {
  if (!params.remoteControlEnabled || !params.isControllerAllowed) return false;
  const controllerId = params.controllerDeviceId.trim();
  if (!controllerId) return false;
  const trusted = readTrustedWolProxyIdsForAccount(params.trustedByAccount, params.accountScope);
  return trusted.includes(controllerId);
}

export function updateTrustedWolProxyMapForAccount(
  currentMap: Readonly<Record<string, readonly string[]>> | undefined,
  accountScope: string | null | undefined,
  deviceId: string,
  trusted: boolean,
): Record<string, string[]> | undefined {
  const scope = accountScope?.trim();
  const normalizedDeviceId = deviceId.trim();
  if (!scope || !normalizedDeviceId) {
    if (!currentMap) return undefined;
    const copy: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(currentMap)) {
      if (v.length > 0) copy[k] = [...v];
    }
    return Object.keys(copy).length > 0 ? copy : undefined;
  }
  const key = hashWolAccountScope(scope);
  const nextMap: Record<string, string[]> = {};
  if (currentMap) {
    for (const [k, v] of Object.entries(currentMap)) {
      if (v.length > 0) nextMap[k] = [...v];
    }
  }
  const existing = nextMap[key] ?? [];
  const updated = trusted
    ? (existing.includes(normalizedDeviceId) ? existing : [...existing, normalizedDeviceId])
    : existing.filter((id) => id !== normalizedDeviceId);
  if (updated.length > 0) {
    nextMap[key] = updated;
  } else {
    delete nextMap[key];
  }
  return Object.keys(nextMap).length > 0 ? nextMap : undefined;
}

function isExplicitWolProfileRevocationError(error: unknown): boolean {
  const extracted = extractWolErrorCode(error);
  if (extracted === 'WOL_PROFILE_FORBIDDEN' || extracted === 'WOL_ACCESS_REVOKED') {
    return true;
  }
  const obj = error && typeof error === 'object' ? (error as { code?: unknown; message?: unknown }) : null;
  const rawCode = typeof obj?.code === 'string' ? obj.code : '';
  if (rawCode === 'ACCESS_REVOKED' || rawCode === 'REMOTE_DISABLED') {
    return true;
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof obj?.message === 'string'
        ? obj.message
        : String(error ?? '');
  return /\b(?:WOL_PROFILE_FORBIDDEN|WOL_ACCESS_REVOKED|ACCESS_REVOKED|REMOTE_DISABLED)\b/.test(message);
}

function isWakeAbortError(error: unknown): boolean {
  const obj = error && typeof error === 'object' ? (error as { code?: unknown }) : null;
  const rawCode = typeof obj?.code === 'string' ? obj.code : '';
  if (rawCode === 'ACCESS_REVOKED' || rawCode === 'REMOTE_DISABLED') {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? '');
  return (
    /\[WOL_ACCESS_REVOKED\]/.test(message)
    || /\[WOL_TARGET_UNKNOWN\]/.test(message)
    || /\[WOL_UNAVAILABLE\]\s+(?:Wake-on-LAN service has stopped|Account context changed)/.test(message)
  );
}

export function sendWolMagicPacketUdp(
  packet: Uint8Array,
  broadcastAddress: string,
  port: WolPort = WOL_DEFAULT_PORT,
  beforeSend?: () => void,
  createSocket: () => WolUdpSocketLike = () => dgram.createSocket('udp4'),
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const socket = createSocket();
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      try {
        socket.close();
      } catch {
        // ignore close failure
      }
      if (err) reject(err);
      else resolve();
    };
    socket.once('error', (err) => finish(err));
    socket.bind(0, () => {
      try {
        // Final authorization, account-generation, and Host lifecycle re-check immediately
        // before committing the packet to the bound UDP socket.
        beforeSend?.();
        socket.setBroadcast(true);
        const buf = Buffer.from(packet.buffer, packet.byteOffset, packet.byteLength);
        socket.send(buf, 0, buf.length, port, broadcastAddress, (err) => {
          finish(err ?? undefined);
        });
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

export function executeLocalPowerActionDefault(
  action: WolPowerAction,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  let command: string;
  let args: string[];
  if (platform === 'darwin') {
    if (action === 'sleep') {
      command = 'pmset';
      args = ['sleepnow'];
    } else {
      command = 'osascript';
      args = ['-e', 'tell application "System Events" to restart'];
    }
  } else if (platform === 'win32') {
    if (action === 'sleep') {
      command = 'rundll32.exe';
      args = ['powrprof.dll,SetSuspendState', '0,1,0'];
    } else {
      command = 'shutdown';
      args = ['/r', '/t', '0'];
    }
  } else if (platform === 'linux') {
    command = 'systemctl';
    args = [action === 'sleep' ? 'suspend' : 'reboot'];
  } else {
    return Promise.reject(new Error('[WOL_POWER_UNSUPPORTED] Remote power control is not supported on this platform'));
  }

  return new Promise<void>((resolve, reject) => {
    execFile(command, args, { timeout: 10_000 }, (err) => {
      if (err) {
        reject(new Error('[WOL_SEND_FAILED] Failed to trigger local power action'));
        return;
      }
      resolve();
    });
  });
}

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index]!);
    }
  });
  await Promise.all(runners);
  return results;
}

function withProbeTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('[WOL_UNAVAILABLE] WOL peer probe timed out'));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function isTrustedDesktopProxyPlatform(platform: string | null | undefined): boolean {
  if (typeof platform !== 'string') return false;
  const trimmed = platform.trim();
  if (!trimmed) return false;
  return !isMobilePlatform(trimmed);
}

export function createWolService(ports: WolServicePorts) {
  const now = ports.now ?? Date.now;
  const readNetworkInterfaces =
    ports.readNetworkInterfaces
    ?? (() => os.networkInterfaces() as Record<string, readonly NetworkInterfaceEntryLike[] | undefined>);
  const sendUdpPacket = ports.sendUdpPacket ?? sendWolMagicPacketUdp;
  const executePowerAction = ports.executePowerAction ?? executeLocalPowerActionDefault;
  const schedulePowerAction =
    ports.schedulePowerAction
    ?? ((fn: () => void, delayMs: number) => {
      const timer = setTimeout(fn, delayMs);
      timer.unref?.();
      return () => clearTimeout(timer);
    });
  const defaultProbeTimeoutMs = ports.probeTimeoutMs ?? DEFAULT_PEER_PROBE_TIMEOUT_MS;
  const defaultSnapshotTotalTimeoutMs =
    ports.snapshotTotalTimeoutMs ?? DEFAULT_SNAPSHOT_TOTAL_TIMEOUT_MS;
  const registry =
    ports.registryStore ?? createWolRegistryStore({ getUserDataDir: ports.getUserDataDir, now });
  const rateLimiter = ports.rateLimiter ?? new WolRateLimiter({ now });

  interface ActiveSyncEntry {
    invalidationScope: string;
    bucketKey: string;
    confirmedPersistScope?: string;
  }

  interface PeerWolCapabilityState {
    /** True when the peer explicitly rejected WOL_WAKE_CHANNEL as unsupported in this link/version epoch. */
    unsupported: boolean;
    /** Number of WOL RPCs currently in flight within this capability epoch. */
    inFlightCount: number;
    /** Normalized appVersion known when this capability epoch was created (if any). */
    version?: string;
  }

  interface PeerKnownVersion {
    version: string;
    fromPresence: boolean;
  }

  const peerSyncedAtByScope = new Map<string, number>();
  // Bounded per-peer negative capability cache (scoped to link lifecycle + observed appVersion + account).
  // Object identity of each PeerWolCapabilityState prevents late in-flight rejections from an older
  // link epoch or appVersion from poisoning a freshly reset/upgraded peer.
  const peerCapabilities = new Map<string, PeerWolCapabilityState>();
  const knownPeerVersions = new Map<string, PeerKnownVersion>();
  const deviceGeneration = new Map<string, number>();
  const deviceScopeGeneration = new Map<string, number>();
  const anyScopePruneGeneration = new Map<string, number>();
  let nextProfileSyncSeq = 0;
  const lastAcceptedProfileSeqByPeer = new Map<string, number>();
  const lastAcceptedRegistrationByPeer = new Map<string, { registrationId: string; scope?: string }>();
  // Per-request unique entry objects / tokens prevent an exiting pre-switch request from clearing
  // a new account's registration for the same deviceId, while separating invalidation scope from
  // partial vs complete dedup/cooldown buckets.
  const activeSyncEntriesByPeer = new Map<string, Set<ActiveSyncEntry>>();
  const activeWakeTokensByTarget = new Map<string, Set<symbol>>();
  let activeProfileRpcCount = 0;
  const profileSlotWaiters: Array<() => void> = [];
  const pendingPowerActions = new Map<number, { controllerDeviceId: string; cancel: () => void }>();

  function scopedPeerKey(scopeKey: string, deviceId: string): string {
    return `${scopeKey}\0${deviceId}`;
  }

  function clearPeerSyncTimestampsForDevice(deviceId: string): void {
    const suffix = `\0${deviceId}`;
    for (const key of peerSyncedAtByScope.keys()) {
      if (key.endsWith(suffix)) {
        peerSyncedAtByScope.delete(key);
      }
    }
  }

  function normalizePeerAppVersion(raw: string | null | undefined): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : undefined;
  }

  function setBoundedCapabilityEntry<V>(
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

  function getOrCreatePeerCapabilityState(peerId: string): PeerWolCapabilityState {
    const existing = peerCapabilities.get(peerId);
    if (existing) {
      peerCapabilities.delete(peerId);
      peerCapabilities.set(peerId, existing);
      return existing;
    }
    const created: PeerWolCapabilityState = {
      unsupported: false,
      inFlightCount: 0,
      version: knownPeerVersions.get(peerId)?.version,
    };
    setBoundedCapabilityEntry(peerCapabilities, peerId, created, (evicted) => {
      knownPeerVersions.delete(evicted);
    });
    return created;
  }

  function isPeerWolUnsupported(peerId: string): boolean {
    return peerCapabilities.get(peerId)?.unsupported === true;
  }

  function invalidatePeerCapability(
    peerId: string,
    options: { keepKnownVersion?: boolean; versionChanged?: boolean } = {},
  ): void {
    const normalized = peerId.trim();
    if (!normalized || isScopedPeer(normalized)) return;
    const previous = peerCapabilities.get(normalized);
    peerCapabilities.delete(normalized);
    if (!options.keepKnownVersion) {
      knownPeerVersions.delete(normalized);
    }
    if (previous && (previous.unsupported || previous.inFlightCount > 0 || options.versionChanged)) {
      clearPeerSyncTimestampsForDevice(normalized);
    }
  }

  function clearAllPeerCapabilities(): void {
    for (const [deviceId, state] of peerCapabilities.entries()) {
      if (state.unsupported || state.inFlightCount > 0) {
        clearPeerSyncTimestampsForDevice(deviceId);
      }
    }
    peerCapabilities.clear();
    knownPeerVersions.clear();
  }

  function observePeerVersion(
    peerId: string,
    rawVersion: string | null | undefined,
    options: { fromPresence: boolean },
  ): void {
    const normalizedId = peerId.trim();
    const version = normalizePeerAppVersion(rawVersion);
    if (!normalizedId || !version) return;
    const prevKnown = knownPeerVersions.get(normalizedId);
    // Live presence from the peer takes precedence over directory snapshots within the same
    // link epoch so lagging REST directory rows cannot roll back the observed version and flap.
    if (!options.fromPresence && prevKnown?.fromPresence) {
      return;
    }
    setBoundedCapabilityEntry(knownPeerVersions, normalizedId, {
      version,
      fromPresence: options.fromPresence || prevKnown?.fromPresence === true,
    });
    const existing = peerCapabilities.get(normalizedId);
    if (!existing) return;
    if (existing.version !== version) {
      invalidatePeerCapability(normalizedId, { keepKnownVersion: true, versionChanged: true });
    }
  }

  function observeDirectoryPeerCapabilities(
    selfDeviceId: string,
    devices: readonly WolAccountDevice[],
    freshDirectory: boolean,
  ): void {
    if (!freshDirectory) return;
    for (const d of devices) {
      if (d.isSelf || d.deviceId === selfDeviceId || isScopedPeer(d.deviceId) || isMobilePlatform(d.platform)) continue;
      if (!d.online) {
        invalidatePeerCapability(d.deviceId);
      } else {
        observePeerVersion(d.deviceId, d.appVersion, { fromPresence: false });
      }
    }
  }

  async function invokePeerWolChecked(
    accountScope: string,
    capturedAccountGen: number,
    peerId: string,
    request: WolRequest,
  ): Promise<unknown> {
    const capState = getOrCreatePeerCapabilityState(peerId);
    capState.inFlightCount += 1;
    try {
      const raw = await ports.invokePeerWol(peerId, request);
      if (
        !disposed
        && observeAccountScope() === accountScope
        && accountGeneration === capturedAccountGen
        && peerCapabilities.get(peerId) === capState
      ) {
        capState.unsupported = false;
      }
      return raw;
    } catch (error) {
      if (
        extractWolErrorCode(error) === 'WOL_PROXY_UPDATE_REQUIRED'
        && !disposed
        && observeAccountScope() === accountScope
        && accountGeneration === capturedAccountGen
        && peerCapabilities.get(peerId) === capState
      ) {
        capState.unsupported = true;
      }
      throw error;
    } finally {
      capState.inFlightCount = Math.max(0, capState.inFlightCount - 1);
    }
  }

  function hasActiveSyncInBucket(peerId: string, bucketKey: string): boolean {
    const entries = activeSyncEntriesByPeer.get(peerId);
    if (!entries) return false;
    for (const entry of entries) {
      if (entry.bucketKey === bucketKey) return true;
    }
    return false;
  }

  function getDeviceScopeGeneration(scopeKey: string, deviceId: string): number {
    return deviceScopeGeneration.get(scopedPeerKey(scopeKey, deviceId)) ?? 0;
  }

  function getAnyScopePruneGeneration(deviceId: string): number {
    return anyScopePruneGeneration.get(deviceId) ?? 0;
  }

  function captureDeviceScopeGenerations(deviceId: string): Map<string, number> {
    const captured = new Map<string, number>();
    const suffix = `\0${deviceId}`;
    for (const [key, gen] of deviceScopeGeneration.entries()) {
      if (key.endsWith(suffix)) {
        captured.set(key.slice(0, -suffix.length), gen);
      }
    }
    return captured;
  }

  function bumpDeviceScopeGeneration(scopeKey: string, deviceId: string): void {
    const key = scopedPeerKey(scopeKey, deviceId);
    deviceScopeGeneration.set(key, (deviceScopeGeneration.get(key) ?? 0) + 1);
    anyScopePruneGeneration.set(deviceId, (anyScopePruneGeneration.get(deviceId) ?? 0) + 1);
  }

  function wakeProfileSlotWaiters(all = false): void {
    if (all) {
      while (profileSlotWaiters.length > 0) {
        profileSlotWaiters.shift()?.();
      }
      return;
    }
    while (activeProfileRpcCount < MAX_CONCURRENT_PEER_OPS && profileSlotWaiters.length > 0) {
      profileSlotWaiters.shift()?.();
    }
  }
  let nextPowerActionId = 1;
  let accountGeneration = 0;
  let directoryEpoch = 0;
  let lastSeenAccountScope: string | null = null;
  let disposed = false;

  function cancelPendingPowerActions(filter?: { controllerDeviceId?: string }): void {
    const targetController = filter?.controllerDeviceId?.trim();
    for (const [id, entry] of pendingPowerActions.entries()) {
      if (targetController && entry.controllerDeviceId !== targetController) continue;
      pendingPowerActions.delete(id);
      try {
        entry.cancel();
      } catch {
        // Ignore timer cancel errors.
      }
    }
  }

  function observeAccountScope(): string | null {
    const current = ports.getAccountScope()?.trim() || null;
    if (current !== lastSeenAccountScope) {
      lastSeenAccountScope = current;
      accountGeneration += 1;
      directoryEpoch += 1;
      peerSyncedAtByScope.clear();
      peerCapabilities.clear();
      knownPeerVersions.clear();
      deviceGeneration.clear();
      deviceScopeGeneration.clear();
      anyScopePruneGeneration.clear();
      lastAcceptedProfileSeqByPeer.clear();
      lastAcceptedRegistrationByPeer.clear();
      activeSyncEntriesByPeer.clear();
      activeWakeTokensByTarget.clear();
      rateLimiter.reset();
      cancelPendingPowerActions();
      wakeProfileSlotWaiters(true);
    }
    return current;
  }

  function getDeviceGeneration(deviceId: string): number {
    return deviceGeneration.get(deviceId) ?? 0;
  }

  function invalidateTargetProfile(accountScope: string, deviceId: string): void {
    const id = deviceId.trim();
    if (!id) return;
    clearPeerSyncTimestampsForDevice(id);
    lastAcceptedProfileSeqByPeer.delete(id);
    lastAcceptedRegistrationByPeer.delete(id);
    deviceGeneration.set(id, getDeviceGeneration(id) + 1);
    const removeResult = registry.removeDevice(accountScope, id);
    if (!removeResult.persisted) {
      log.warn('wol target profile blocked in-memory; disk deletion failed and will retry', {
        target: shortRef(id),
        code: removeResult.errorCode ?? 'WRITE_ERROR',
      });
    }
  }

  function isExplicitlyDisabledOnline(device: WolAccountDevice, allowFallback = true): boolean {
    if (device.remoteControlExplicitlyDisabled !== undefined) {
      return device.remoteControlExplicitlyDisabled === true;
    }
    return allowFallback && device.online === true && device.remoteControlEnabled === false;
  }

  function applyPerDeviceDisabledState(
    accountScope: string,
    selfDeviceId: string,
    devices: readonly WolAccountDevice[],
    allowFallback: boolean,
  ): void {
    for (const d of devices) {
      if (d.isSelf || d.deviceId === selfDeviceId || isMobilePlatform(d.platform)) continue;
      // Only an authoritative, explicit online-disabled signal invalidates the cached profile
      // and in-flight syncs/wakes. Offline peers and peers with transiently unreachable control
      // paths retain their cached profile so normal Wake-on-LAN continues to work.
      if (isExplicitlyDisabledOnline(d, allowFallback)) {
        invalidateTargetProfile(accountScope, d.deviceId);
      }
    }
  }

  function applyScopedDirectoryMembership(
    accountScope: string,
    selfDeviceId: string,
    devices: readonly WolAccountDevice[],
    directoryScope: string,
    allowFallbackDisabled: boolean,
  ): void {
    const registeredIds = new Set(devices.map((d) => d.deviceId));
    // Reconcile membership atomically: stamp `directoryScope` onto existing cached records for
    // confirmed members (covering offline peers or peers whose 2nd RPC later times out, while
    // preserving independent other-relay scopes) AND prune absent records owned by `directoryScope`.
    const pruned = registry.pruneUnregisteredDevices(accountScope, registeredIds, directoryScope, {
      tagRegisteredMembers: true,
    });
    for (const removedId of pruned.removedIds) {
      lastAcceptedProfileSeqByPeer.delete(removedId);
      lastAcceptedRegistrationByPeer.delete(removedId);
      invalidatePeerCapability(removedId);
    }
    // Directory absence ONLY invalidates syncs, cooldowns, and wakes bound to THIS `directoryScope`.
    // Global `deviceGeneration` is reserved for explicit cross-scope revocations (`forgetDevice`,
    // online-disabled, `WOL_PROFILE_FORBIDDEN`) so removing a device from directory A never drops
    // an in-flight profile sync or active wake belonging to directory B.
    const invalidatedInScope = new Set<string>(pruned.prunedScopeIds ?? pruned.removedIds);
    for (const [activePeerId, entries] of activeSyncEntriesByPeer.entries()) {
      if (registeredIds.has(activePeerId)) {
        // Also propagate confirmed membership onto any in-flight same-source partial sync so a
        // late-arriving profile reply still records `directoryScope` on disk.
        for (const entry of entries) {
          if (entry.invalidationScope === directoryScope) {
            entry.confirmedPersistScope = directoryScope;
          }
        }
        continue;
      }
      for (const entry of entries) {
        if (entry.invalidationScope === directoryScope || entry.invalidationScope === '') {
          invalidatedInScope.add(activePeerId);
          break;
        }
      }
    }
    for (const [activeWakePeerId, tokens] of activeWakeTokensByTarget.entries()) {
      if (tokens.size > 0 && !registeredIds.has(activeWakePeerId)) {
        invalidatedInScope.add(activeWakePeerId);
      }
    }
    const completePrefix = `${directoryScope}\0`;
    const partialPrefix = `partial:${directoryScope}\0`;
    for (const key of peerSyncedAtByScope.keys()) {
      let peerId: string | null = null;
      if (key.startsWith(completePrefix)) {
        peerId = key.slice(completePrefix.length);
      } else if (key.startsWith(partialPrefix)) {
        peerId = key.slice(partialPrefix.length);
      }
      if (peerId !== null && !registeredIds.has(peerId)) {
        invalidatedInScope.add(peerId);
      }
    }
    for (const peerId of invalidatedInScope) {
      peerSyncedAtByScope.delete(scopedPeerKey(directoryScope, peerId));
      peerSyncedAtByScope.delete(scopedPeerKey(`partial:${directoryScope}`, peerId));
      bumpDeviceScopeGeneration(directoryScope, peerId);
    }
    if (!pruned.persisted) {
      log.warn('wol unregistered profile prune blocked in-memory; disk deletion failed and will retry', {
        count: pruned.removedIds.length,
        code: pruned.errorCode ?? 'WRITE_ERROR',
      });
    }

    applyPerDeviceDisabledState(accountScope, selfDeviceId, devices, allowFallbackDisabled);
  }

  async function readDirectorySnapshot(): Promise<WolAccountDirectorySnapshot> {
    return normalizeDirectorySnapshot(await ports.listAccountDevices());
  }

  function getLocalInterfaces(): WolInterfaceTarget[] {
    return collectWolInterfacesFromNetworkMap(readNetworkInterfaces());
  }

  function requireAccountContext(): { accountScope: string; selfDeviceId: string } {
    if (disposed) {
      throw new Error('[WOL_UNAVAILABLE] Wake-on-LAN service has stopped');
    }
    const accountScope = observeAccountScope();
    const selfDeviceId = ports.getSelfDeviceId()?.trim();
    if (!accountScope || !selfDeviceId) {
      throw new Error('[WOL_UNAVAILABLE] Account or device identity is not ready');
    }
    return { accountScope, selfDeviceId };
  }

  async function computeLocalWakeableTargets(
    accountScope: string,
    selfDeviceId: string,
    devices: readonly WolAccountDevice[],
    localInterfaces: readonly WolInterfaceTarget[],
  ): Promise<WolWakeableTargetSummary[]> {
    if (localInterfaces.length === 0) return [];
    const computerIds = new Set<string>();
    for (const d of devices) {
      if (!d.isSelf && d.deviceId !== selfDeviceId && !isMobilePlatform(d.platform)) {
        computerIds.add(d.deviceId);
      }
    }
    const stored = registry.listAccountDevices(accountScope);
    const wakeable: WolWakeableTargetSummary[] = [];
    for (const record of stored) {
      if (!computerIds.has(record.deviceId)) continue;
      if (!isWolRecordWakeable(record)) continue;
      const matched = matchWolInterfacesBySubnet(localInterfaces, record.interfaces);
      if (matched.length === 0) continue;
      const subnetCidrs = [...new Set(matched.map((item) => item.subnetCidr))];
      wakeable.push({
        deviceId: record.deviceId,
        subnetCidrs,
        updatedAt: record.updatedAt,
      });
    }
    return wakeable;
  }

  async function executeLocalWake(
    targetDeviceId: string,
    controllerDeviceId: string,
    port: WolPort = WOL_DEFAULT_PORT,
    context?: WolRemoteRequestContext,
    options: { isLocalController?: boolean } = {},
  ): Promise<WolWakeReply> {
    const normalizedTarget = targetDeviceId.trim();
    if (!normalizedTarget || normalizedTarget.length > 256) {
      throw new Error('[WOL_INVALID_TARGET] A valid target device ID is required');
    }
    const { accountScope, selfDeviceId } = requireAccountContext();
    const capturedAccountGen = accountGeneration;
    const capturedTargetGen = getDeviceGeneration(normalizedTarget);
    const capturedScopeGensBeforeRead = captureDeviceScopeGenerations(normalizedTarget);
    const capturedAnyScopePruneGenBeforeRead = getAnyScopePruneGeneration(normalizedTarget);
    let wakeDirectoryScope: string | undefined;
    let capturedWakeScopeGen: number | null = null;
    if (normalizedTarget === selfDeviceId) {
      throw new Error('[WOL_INVALID_TARGET] Cannot wake the current device');
    }
    const assertWakeContextAndAuth = () => {
      if (disposed) {
        throw new Error('[WOL_UNAVAILABLE] Wake-on-LAN service has stopped');
      }
      if (observeAccountScope() !== accountScope || accountGeneration !== capturedAccountGen) {
        throw new Error('[WOL_UNAVAILABLE] Account context changed while executing Wake-on-LAN');
      }
      if (!options.isLocalController) {
        assertRemoteControllerAuthorized(controllerDeviceId, context);
      }
      if (getDeviceGeneration(normalizedTarget) !== capturedTargetGen) {
        throw new Error('[WOL_TARGET_UNKNOWN] Target Wake-on-LAN profile was revoked or removed');
      }
    };
    const assertWakeStillValid = (requireCachedProfile = false) => {
      assertWakeContextAndAuth();
      const scopeInvalidated = wakeDirectoryScope !== undefined
        ? (
          capturedWakeScopeGen !== null
          && getDeviceScopeGeneration(wakeDirectoryScope, normalizedTarget) !== capturedWakeScopeGen
        )
        // Unknown-source snapshot (no `directoryScope`): any authoritative directory removal of
        // this target while the wake is in flight invalidates sending before `socket.send`.
        : getAnyScopePruneGeneration(normalizedTarget) !== capturedAnyScopePruneGenBeforeRead;
      if (
        scopeInvalidated
        || (requireCachedProfile && !isWolRecordWakeable(registry.getDevice(accountScope, normalizedTarget)))
      ) {
        throw new Error('[WOL_TARGET_UNKNOWN] Target Wake-on-LAN profile was revoked or removed');
      }
    };

    const wakeToken = Symbol('wol-wake');
    let wakeTokenSet = activeWakeTokensByTarget.get(normalizedTarget);
    if (!wakeTokenSet) {
      wakeTokenSet = new Set<symbol>();
      activeWakeTokensByTarget.set(normalizedTarget, wakeTokenSet);
    }
    wakeTokenSet.add(wakeToken);
    try {
      assertWakeContextAndAuth();
      const { devices, authoritative, directoryScope } = await readDirectorySnapshot();
      // Re-verify account, controller auth, and explicit global revocation first, then handle
      // snapshot absence BEFORE checking directory-scope generation (since Desktop `handleListDevices`
      // notifies `onDevicesListed` synchronously before returning an empty directory).
      assertWakeContextAndAuth();

      const targetDevice = devices.find((d) => d.deviceId === normalizedTarget);
      if (!targetDevice) {
        if (!authoritative) {
          throw new Error('[WOL_UNAVAILABLE] Account device directory is temporarily incomplete');
        }
        throw new Error('[WOL_TARGET_NOT_REGISTERED] Target device does not belong to this account');
      }
      wakeDirectoryScope = directoryScope?.trim() || undefined;
      capturedWakeScopeGen = wakeDirectoryScope !== undefined
        ? (capturedScopeGensBeforeRead.get(wakeDirectoryScope) ?? 0)
        : null;
      assertWakeStillValid(false);
      if (targetDevice.isSelf || isMobilePlatform(targetDevice.platform)) {
        throw new Error('[WOL_INVALID_TARGET] Target device is not eligible for Wake-on-LAN');
      }
      if (targetDevice.online) {
        if (isExplicitlyDisabledOnline(targetDevice, authoritative)) {
          invalidateTargetProfile(accountScope, normalizedTarget);
        }
        return {
          version: WOL_PROTOCOL_VERSION,
          targetDeviceId: normalizedTarget,
          proxyDeviceId: selfDeviceId,
          alreadyOnline: true,
          packetsSent: 0,
          port,
          subnetCidrs: [],
          sentAt: now(),
        };
      }

      const stored = registry.getDevice(accountScope, normalizedTarget);
      if (!stored || !isWolRecordWakeable(stored)) {
        throw new Error('[WOL_TARGET_UNKNOWN] No Wake-on-LAN profile is cached for this device on this proxy');
      }

      const localInterfaces = getLocalInterfaces();
      const matched = matchWolInterfacesBySubnet(localInterfaces, stored.interfaces);
      if (matched.length === 0) {
        throw new Error('[WOL_LAN_MISMATCH] Target device is not on the same local subnet as this proxy');
      }

      assertWakeStillValid(true);
      const limit = rateLimiter.checkWake(controllerDeviceId, normalizedTarget);
      if (!limit.allowed) {
        throw new Error(`[WOL_RATE_LIMITED] Wake rate limit exceeded; retry after ${Math.ceil(limit.retryAfterMs / 1000)}s`);
      }
      // Synchronously reserve the rate-limit slot BEFORE awaiting UDP I/O so concurrent
      // wake requests for the same target cannot bypass per-target cooldown or window caps.
      rateLimiter.recordWake(controllerDeviceId, normalizedTarget);

      let packetsSent = 0;
      const sentCidrs: string[] = [];
      for (const iface of matched) {
        assertWakeStillValid(true);
        const packet = buildWolMagicPacket(iface.mac);
        let abortedByGuard = false;
        const beforeSend = () => {
          try {
            assertWakeStillValid(true);
          } catch (err) {
            abortedByGuard = true;
            throw err;
          }
        };
        try {
          await sendUdpPacket(packet, iface.broadcastAddress, port, beforeSend);
          packetsSent += 1;
          if (!sentCidrs.includes(iface.subnetCidr)) {
            sentCidrs.push(iface.subnetCidr);
          }
        } catch (error) {
          if (abortedByGuard || isWakeAbortError(error)) {
            throw error;
          }
          // Continue trying remaining matched interfaces if multiple NICs share the LAN.
        }
      }

      if (packetsSent === 0) {
        log.warn('wol magic packet broadcast failed', {
          target: shortRef(normalizedTarget),
          controller: shortRef(controllerDeviceId),
          port,
        });
        throw new Error('[WOL_SEND_FAILED] Failed to send Wake-on-LAN magic packet');
      }

      const sentAt = now();
      log.info('wol magic packet sent', {
        target: shortRef(normalizedTarget),
        controller: shortRef(controllerDeviceId),
        packetsSent,
        port,
      });
      return {
        version: WOL_PROTOCOL_VERSION,
        targetDeviceId: normalizedTarget,
        proxyDeviceId: selfDeviceId,
        alreadyOnline: false,
        packetsSent,
        port,
        subnetCidrs: sentCidrs,
        sentAt,
      };
    } finally {
      const currentSet = activeWakeTokensByTarget.get(normalizedTarget);
      if (currentSet) {
        currentSet.delete(wakeToken);
        if (currentSet.size === 0) {
          activeWakeTokensByTarget.delete(normalizedTarget);
        }
      }
    }
  }

  function assertRemoteControllerAuthorized(
    controllerDeviceId: string,
    context?: WolRemoteRequestContext,
  ): void {
    context?.assertAccessCurrent?.();
    if (ports.isControllerAuthorized && !ports.isControllerAuthorized(controllerDeviceId)) {
      throw new Error('[WOL_ACCESS_REVOKED] Remote control access has been revoked');
    }
  }

  async function handleRemoteRequest(
    rawRequest: unknown,
    controllerDeviceId: string,
    context?: WolRemoteRequestContext,
  ): Promise<WolProfileReply | WolProbeReply | WolWakeReply | WolPowerReply> {
    if (disposed) {
      throw new Error('[WOL_UNAVAILABLE] Wake-on-LAN service has stopped');
    }
    const request = parseWolRequest(rawRequest);
    if (!request) {
      throw new Error('[WOL_INVALID_PARAMS] Invalid Wake-on-LAN request payload');
    }
    assertRemoteControllerAuthorized(controllerDeviceId, context);

    if (request.op === 'profile') {
      // Raw NIC / MAC profiles require an explicit, identity-bound proxy authorization
      // (`isProfileProxyAuthorized(controllerDeviceId)`). Self-reported `platform` values
      // alone are never trusted; unauthorized same-account peers only receive redacted `probe` summaries.
      if (
        !ports.isProfileProxyAuthorized
        || !ports.isProfileProxyAuthorized(controllerDeviceId)
        || context?.isMobileController === true
        || (context?.controllerPlatform && isMobilePlatform(context.controllerPlatform))
      ) {
        throw new Error('[WOL_PROFILE_FORBIDDEN] Device is not explicitly authorized to receive raw Wake-on-LAN network profiles');
      }
      const { accountScope, selfDeviceId } = requireAccountContext();
      const capturedAccountGen = accountGeneration;
      const { devices, authoritative } = await readDirectorySnapshot();
      if (disposed || observeAccountScope() !== accountScope || accountGeneration !== capturedAccountGen) {
        throw new Error('[WOL_UNAVAILABLE] Account context changed while validating WOL profile request');
      }
      assertRemoteControllerAuthorized(controllerDeviceId, context);
      if (!ports.isProfileProxyAuthorized(controllerDeviceId)) {
        throw new Error('[WOL_PROFILE_FORBIDDEN] Device is not explicitly authorized to receive raw Wake-on-LAN network profiles');
      }
      const caller = devices.find((d) => d.deviceId === controllerDeviceId);
      if (!caller) {
        if (!authoritative) {
          throw new Error('[WOL_UNAVAILABLE] Account device directory is temporarily incomplete');
        }
        throw new Error('[WOL_PROFILE_FORBIDDEN] Device is not explicitly authorized to receive raw Wake-on-LAN network profiles');
      }
      if (caller.isSelf || caller.deviceId === selfDeviceId || !isTrustedDesktopProxyPlatform(caller.platform)) {
        throw new Error('[WOL_PROFILE_FORBIDDEN] Device is not explicitly authorized to receive raw Wake-on-LAN network profiles');
      }
      return {
        version: WOL_PROTOCOL_VERSION,
        interfaces: getLocalInterfaces(),
        remotePowerEnabled: ports.isRemotePowerControlEnabled() === true,
      };
    }

    if (request.op === 'probe') {
      const { accountScope, selfDeviceId } = requireAccountContext();
      const capturedAccountGen = accountGeneration;
      const localInterfaces = getLocalInterfaces();
      const selfSubnets = [...new Set(localInterfaces.map((item) => item.subnetCidr))];
      const { devices } = await readDirectorySnapshot();
      if (disposed || observeAccountScope() !== accountScope || accountGeneration !== capturedAccountGen) {
        throw new Error('[WOL_UNAVAILABLE] Account context changed while probing WOL targets');
      }
      assertRemoteControllerAuthorized(controllerDeviceId, context);
      const wakeableTargets = await computeLocalWakeableTargets(
        accountScope,
        selfDeviceId,
        devices,
        localInterfaces,
      );
      return {
        version: WOL_PROTOCOL_VERSION,
        selfSubnets,
        wakeableTargets,
        remotePowerEnabled: ports.isRemotePowerControlEnabled() === true,
      };
    }

    if (request.op === 'wake') {
      return executeLocalWake(
        request.targetDeviceId,
        controllerDeviceId,
        request.port ?? WOL_DEFAULT_PORT,
        context,
      );
    }

    // request.op === 'power'
    const { accountScope } = requireAccountContext();
    const capturedAccountGen = accountGeneration;
    if (ports.isRemotePowerControlEnabled() !== true) {
      throw new Error('[WOL_POWER_CONTROL_DISABLED] Remote sleep/restart is disabled on this computer');
    }
    const limit = rateLimiter.checkPower();
    if (!limit.allowed) {
      throw new Error(`[WOL_RATE_LIMITED] Power action rate limit exceeded; retry after ${Math.ceil(limit.retryAfterMs / 1000)}s`);
    }
    rateLimiter.recordPower();
    const scheduledAt = now();
    log.info('accepted remote power action', {
      action: request.action,
      controller: shortRef(controllerDeviceId),
    });
    const actionId = nextPowerActionId++;
    let cancelTimer: (() => void) | null = null;
    pendingPowerActions.set(actionId, {
      controllerDeviceId,
      cancel: () => {
        cancelTimer?.();
      },
    });
    const cancelHandle = schedulePowerAction(() => {
      if (!pendingPowerActions.delete(actionId)) return;
      if (
        disposed
        || observeAccountScope() !== accountScope
        || accountGeneration !== capturedAccountGen
        || ports.isRemotePowerControlEnabled() !== true
      ) {
        log.info('cancelled scheduled remote power action after state/setting change', {
          action: request.action,
          controller: shortRef(controllerDeviceId),
        });
        return;
      }
      try {
        assertRemoteControllerAuthorized(controllerDeviceId, context);
      } catch {
        log.info('cancelled scheduled remote power action after authorization revocation', {
          action: request.action,
          controller: shortRef(controllerDeviceId),
        });
        return;
      }
      void executePowerAction(request.action).catch(() => {
        log.warn('scheduled remote power action failed', { action: request.action });
      });
    }, REMOTE_POWER_EXECUTION_DELAY_MS);
    if (typeof cancelHandle === 'function') {
      cancelTimer = cancelHandle;
    }
    return {
      version: WOL_PROTOCOL_VERSION,
      action: request.action,
      accepted: true,
      scheduledAt,
    };
  }

  async function syncOnlinePeers(
    providedDevices?: WolAccountDevicesResult,
    options: { force?: boolean } = {},
  ): Promise<void> {
    if (disposed) return;
    const providedSnapshot = providedDevices ? normalizeDirectorySnapshot(providedDevices) : null;
    const accountScope = observeAccountScope();
    const selfDeviceId = ports.getSelfDeviceId()?.trim();
    if (!accountScope || !selfDeviceId) return;
    const capturedAccountGen = accountGeneration;
    const syncSeq = ++directoryEpoch;

    const flushed = registry.flushPendingChanges();
    if (!flushed.persisted) {
      log.warn('wol pending registry flush still failing', {
        code: flushed.errorCode ?? 'WRITE_ERROR',
      });
    }

    // Authoritative directory membership updates (pruning, online-disabled revocation, and
    // invalidating queued/in-flight first-time syncs) ALWAYS read and apply independently of
    // any hung/slow peer `op: 'profile'` syncs so fresh removals are never swallowed.
    let snapshot: WolAccountDirectorySnapshot;
    if (providedSnapshot) {
      snapshot = providedSnapshot;
    } else {
      try {
        snapshot = normalizeDirectorySnapshot(await ports.listAccountDevices());
      } catch {
        snapshot = { devices: [], authoritative: false };
      }
      if (
        disposed
        || observeAccountScope() !== accountScope
        || accountGeneration !== capturedAccountGen
        || syncSeq !== directoryEpoch
      ) {
        return;
      }
    }

    const { devices, authoritative, directoryScope, pruneAuthoritative } = snapshot;
    const effectiveScope = directoryScope?.trim() || undefined;
    const canPruneScope = Boolean(effectiveScope) && pruneAuthoritative !== false;
    if (canPruneScope && effectiveScope) {
      applyScopedDirectoryMembership(accountScope, selfDeviceId, devices, effectiveScope, authoritative);
    } else {
      // Transport-subset (`encryptedOnly`) / partial / stale snapshots cannot prove directory-wide
      // absence, so never prune absent devices or invalidate unrelated in-flight syncs.
      // Still apply explicit per-device online-disable signals (strictly marked
      // `remoteControlExplicitlyDisabled: true`) on returned rows.
      applyPerDeviceDisabledState(accountScope, selfDeviceId, devices, false);
    }
    if (devices.length === 0) return;

    observeDirectoryPeerCapabilities(selfDeviceId, devices, canPruneScope);

    // Bind in-flight invalidation to the device rows' known originating directory (`effectiveScope`)
    // even when this snapshot is partial/non-pruning, while keeping dedup & cooldown buckets
    // (`syncBucket`) separate between partial and complete directories so a partial sync never
    // blocks a subsequent complete directory from stamping `directoryScopes` on confirmed members.
    const syncInvalidationScope = effectiveScope ?? '';
    const persistScope = canPruneScope ? effectiveScope : undefined;
    const syncBucket = persistScope ?? `partial:${syncInvalidationScope}`;
    const currentTs = now();
    const onlinePeers = devices.filter((d) => {
      if (d.isSelf || d.deviceId === selfDeviceId) return false;
      if (!d.online || !d.remoteControlEnabled || !d.controlEnabled) return false;
      if (isMobilePlatform(d.platform)) return false;
      if (isPeerWolUnsupported(d.deviceId)) return false;
      if (!options.force && hasActiveSyncInBucket(d.deviceId, syncBucket)) return false;
      const last = peerSyncedAtByScope.get(scopedPeerKey(syncBucket, d.deviceId)) ?? 0;
      const needsReverification = Boolean(
        persistScope
        && registry.getDevice(accountScope, d.deviceId)?.unverifiedDirectoryScopes?.includes(persistScope),
      );
      return options.force === true || needsReverification || currentTs - last >= PEER_PROFILE_SYNC_COOLDOWN_MS;
    });
    if (onlinePeers.length === 0) return;

    // Capture each queued peer's global AND scope-specific generations at batch-selection time and
    // register a unique per-request entry so a peer removed from `syncInvalidationScope` while
    // waiting for a slot OR awaiting its first profile reply is skipped and never written back,
    // while an exiting pre-account-switch sync can never clear a new account's registration.
    const versionScope = persistScope ?? (syncInvalidationScope || undefined);
    const batch = onlinePeers.map((peer) => {
      const syncEntry: ActiveSyncEntry = {
        invalidationScope: syncInvalidationScope,
        bucketKey: syncBucket,
      };
      let entries = activeSyncEntriesByPeer.get(peer.deviceId);
      if (!entries) {
        entries = new Set<ActiveSyncEntry>();
        activeSyncEntriesByPeer.set(peer.deviceId, entries);
      }
      entries.add(syncEntry);
      return {
        peer,
        syncEntry,
        capturedPeerGen: getDeviceGeneration(peer.deviceId),
        capturedScopeGen: getDeviceScopeGeneration(syncInvalidationScope, peer.deviceId),
        capturedAnyScopePruneGen: getAnyScopePruneGeneration(peer.deviceId),
        // Cross-handle disk/cache snapshot at directory-selection time so a sibling handle pruning,
        // deleting, or isolating this device's `versionScope` before our RPC reply arrives rejects
        // stale write-back even on a clean disk read.
        capturedScopeVersion: registry.captureDeviceScopeVersion(accountScope, peer.deviceId, versionScope),
      };
    });

    const releasePeerSync = (peerId: string, syncEntry: ActiveSyncEntry) => {
      const entries = activeSyncEntriesByPeer.get(peerId);
      if (!entries) return;
      entries.delete(syncEntry);
      if (entries.size === 0) {
        activeSyncEntriesByPeer.delete(peerId);
      }
    };

    const isPeerSyncStillValid = (
      peerId: string,
      capturedPeerGen: number,
      capturedScopeGen: number,
      capturedAnyScopePruneGen: number,
    ): boolean => (
      !disposed
      && observeAccountScope() === accountScope
      && accountGeneration === capturedAccountGen
      && getDeviceGeneration(peerId) === capturedPeerGen
      && (
        syncInvalidationScope !== ''
          ? getDeviceScopeGeneration(syncInvalidationScope, peerId) === capturedScopeGen
          : getAnyScopePruneGeneration(peerId) === capturedAnyScopePruneGen
      )
    );

    // Share a single service-wide MAX_CONCURRENT_PEER_OPS limit across overlapping sync batches
    // so concurrent directory refreshes never exceed MAX_CONCURRENT_PEER_OPS in-flight profile RPCs.
    await Promise.all(
      batch.map(async ({
        peer,
        syncEntry,
        capturedPeerGen,
        capturedScopeGen,
        capturedAnyScopePruneGen,
        capturedScopeVersion,
      }) => {
        try {
          while (activeProfileRpcCount >= MAX_CONCURRENT_PEER_OPS) {
            if (!isPeerSyncStillValid(peer.deviceId, capturedPeerGen, capturedScopeGen, capturedAnyScopePruneGen)) {
              return;
            }
            await new Promise<void>((resolve) => {
              profileSlotWaiters.push(resolve);
            });
          }
          if (
            !isPeerSyncStillValid(peer.deviceId, capturedPeerGen, capturedScopeGen, capturedAnyScopePruneGen)
            || isPeerWolUnsupported(peer.deviceId)
          ) {
            wakeProfileSlotWaiters();
            return;
          }
          activeProfileRpcCount += 1;
          try {
            peerSyncedAtByScope.set(scopedPeerKey(syncBucket, peer.deviceId), now());
            try {
              const rpcSeq = ++nextProfileSyncSeq;
              const raw = await invokePeerWolChecked(accountScope, capturedAccountGen, peer.deviceId, { op: 'profile' });
              if (!isPeerSyncStillValid(peer.deviceId, capturedPeerGen, capturedScopeGen, capturedAnyScopePruneGen)) {
                return;
              }
              const parsed = parseWolProfileReply(raw);
              if (parsed && parsed.interfaces.length > 0) {
                const finalPersistScope = persistScope ?? syncEntry.confirmedPersistScope;
                const lastAcceptedSeq = lastAcceptedProfileSeqByPeer.get(peer.deviceId) ?? 0;
                const preserveExistingInterfaces = rpcSeq < lastAcceptedSeq;
                const lastAcceptedReg = lastAcceptedRegistrationByPeer.get(peer.deviceId);
                const sameScopeAcceptedRegId =
                  lastAcceptedReg && lastAcceptedReg.scope === finalPersistScope
                    ? lastAcceptedReg.registrationId
                    : null;
                const expectedRegistrationId = capturedScopeVersion.scopePresent
                  ? capturedScopeVersion.registrationId
                  : (preserveExistingInterfaces
                    ? sameScopeAcceptedRegId
                    : capturedScopeVersion.registrationId);
                const upsertResult = registry.upsertDeviceProfile(
                  accountScope,
                  peer.deviceId,
                  parsed.interfaces,
                  now(),
                  {
                    ...(finalPersistScope ? { directoryScope: finalPersistScope } : {}),
                    preserveExistingInterfaces,
                    expectedScopeVersion: {
                      ...capturedScopeVersion,
                      registrationId: expectedRegistrationId,
                    },
                  },
                );
                if (upsertResult.interfacesPersisted) {
                  lastAcceptedProfileSeqByPeer.set(peer.deviceId, rpcSeq);
                  if (upsertResult.registrationId) {
                    lastAcceptedRegistrationByPeer.set(peer.deviceId, {
                      registrationId: upsertResult.registrationId,
                      ...(finalPersistScope ? { scope: finalPersistScope } : {}),
                    });
                  }
                }
              }
            } catch (error) {
              // Explicit revocation / refusal from the target (e.g. "代发唤醒" revoked, controller
              // revoked, or remote control disabled) MUST purge cached disk/memory profiles and bump
              // device generation so stale in-flight syncs/wakes cannot proceed. Transient offline /
              // timeout / network failures keep the cached profile so normal offline WOL still works.
              if (
                isExplicitWolProfileRevocationError(error)
                && !disposed
                && observeAccountScope() === accountScope
                && accountGeneration === capturedAccountGen
              ) {
                invalidateTargetProfile(accountScope, peer.deviceId);
              }
            }
          } finally {
            activeProfileRpcCount = Math.max(0, activeProfileRpcCount - 1);
            wakeProfileSlotWaiters();
          }
        } finally {
          releasePeerSync(peer.deviceId, syncEntry);
        }
      }),
    );
  }

  async function getControllerStatusSnapshot(
    providedDevices?: WolAccountDevicesResult,
    options: { probeTimeoutMs?: number; totalTimeoutMs?: number } = {},
  ): Promise<WolControllerStatusSnapshot> {
    if (disposed) {
      return { offlineTargets: {}, remotePowerEnabledDeviceIds: [], outdatedProxyDeviceIds: [] };
    }
    const accountScope = observeAccountScope();
    const selfDeviceId = ports.getSelfDeviceId()?.trim();
    if (!accountScope || !selfDeviceId) {
      return { offlineTargets: {}, remotePowerEnabledDeviceIds: [], outdatedProxyDeviceIds: [] };
    }
    const capturedAccountGen = accountGeneration;
    const probeTimeoutMs = options.probeTimeoutMs ?? defaultProbeTimeoutMs;
    const totalTimeoutMs = options.totalTimeoutMs ?? Math.max(probeTimeoutMs, defaultSnapshotTotalTimeoutMs);

    const directorySnapshot = providedDevices
      ? normalizeDirectorySnapshot(providedDevices)
      : await readDirectorySnapshot();
    const { devices } = directorySnapshot;
    if (disposed || observeAccountScope() !== accountScope || accountGeneration !== capturedAccountGen) {
      return { offlineTargets: {}, remotePowerEnabledDeviceIds: [], outdatedProxyDeviceIds: [] };
    }
    observeDirectoryPeerCapabilities(
      selfDeviceId,
      devices,
      directorySnapshot.pruneAuthoritative !== false,
    );
    const offlineComputers = devices.filter(
      (d) => !d.isSelf && !d.online && !isMobilePlatform(d.platform),
    );
    const onlineDesktopPeers = devices.filter(
      (d) =>
        !d.isSelf
        && d.deviceId !== selfDeviceId
        && d.online
        && d.remoteControlEnabled
        && d.controlEnabled
        && !isMobilePlatform(d.platform),
    );

    const proxyMap = new Map<string, string[]>();
    const outdatedProxies: string[] = [];
    const remotePowerEnabledDeviceIds: string[] = [];

    // 1. Check whether THIS computer itself can act as a same-LAN WOL proxy.
    const localInterfaces = getLocalInterfaces();
    const localWakeable = await computeLocalWakeableTargets(
      accountScope,
      selfDeviceId,
      devices,
      localInterfaces,
    );
    for (const item of localWakeable) {
      const list = proxyMap.get(item.deviceId) ?? [];
      if (!list.includes(selfDeviceId)) list.push(selfDeviceId);
      proxyMap.set(item.deviceId, list);
    }

    // 2. Probe online controllable same-account desktop peers under a single overall round
    //    deadline so multi-batch slow/unresponsive peers never exceed caller timeouts or drop
    //    local + already-completed proxy results. Peers already known to lack WOL_WAKE_CHANNEL
    //    in this link/version epoch skip the wire RPC while preserving `outdatedProxies`.
    const peersToProbe: WolAccountDevice[] = [];
    for (const peer of onlineDesktopPeers) {
      if (isPeerWolUnsupported(peer.deviceId)) {
        if (!outdatedProxies.includes(peer.deviceId)) {
          outdatedProxies.push(peer.deviceId);
        }
      } else {
        peersToProbe.push(peer);
      }
    }
    if (peersToProbe.length > 0) {
      const deadlineAt = now() + Math.max(1, totalTimeoutMs);
      let deadlineReached = false;
      let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
      const overallDeadline = new Promise<void>((resolve) => {
        deadlineTimer = setTimeout(() => {
          deadlineReached = true;
          resolve();
        }, Math.max(1, totalTimeoutMs));
        deadlineTimer.unref?.();
      });
      const probeAll = mapBounded(peersToProbe, MAX_CONCURRENT_PEER_OPS, async (peer) => {
        const remainingMs = deadlineAt - now();
        if (deadlineReached || remainingMs <= 0) return;
        if (isPeerWolUnsupported(peer.deviceId)) {
          if (!outdatedProxies.includes(peer.deviceId)) {
            outdatedProxies.push(peer.deviceId);
          }
          return;
        }
        try {
          const raw = await withProbeTimeout(
            invokePeerWolChecked(accountScope, capturedAccountGen, peer.deviceId, { op: 'probe' }),
            Math.min(probeTimeoutMs, remainingMs),
          );
          if (
            deadlineReached
            || disposed
            || observeAccountScope() !== accountScope
            || accountGeneration !== capturedAccountGen
          ) {
            return;
          }
          const parsed = parseWolProbeReply(raw);
          if (!parsed) return;
          if (parsed.remotePowerEnabled && !remotePowerEnabledDeviceIds.includes(peer.deviceId)) {
            remotePowerEnabledDeviceIds.push(peer.deviceId);
          }
          for (const item of parsed.wakeableTargets) {
            const list = proxyMap.get(item.deviceId) ?? [];
            if (!list.includes(peer.deviceId)) list.push(peer.deviceId);
            proxyMap.set(item.deviceId, list);
          }
        } catch (error) {
          if (
            deadlineReached
            || disposed
            || observeAccountScope() !== accountScope
            || accountGeneration !== capturedAccountGen
          ) {
            return;
          }
          if (
            extractWolErrorCode(error) === 'WOL_PROXY_UPDATE_REQUIRED'
            && !outdatedProxies.includes(peer.deviceId)
          ) {
            outdatedProxies.push(peer.deviceId);
          }
        }
      });
      try {
        await Promise.race([probeAll, overallDeadline]);
      } finally {
        deadlineReached = true;
        if (deadlineTimer) clearTimeout(deadlineTimer);
      }
    }

    if (disposed || observeAccountScope() !== accountScope || accountGeneration !== capturedAccountGen) {
      return { offlineTargets: {}, remotePowerEnabledDeviceIds: [], outdatedProxyDeviceIds: [] };
    }

    const offlineTargets: Record<string, WolOfflineDeviceAvailability> = {};
    for (const target of offlineComputers) {
      const proxyDeviceIds = proxyMap.get(target.deviceId) ?? [];
      offlineTargets[target.deviceId] = {
        deviceId: target.deviceId,
        canWake: proxyDeviceIds.length > 0,
        proxyDeviceIds,
        proxyUpdateRequired: proxyDeviceIds.length === 0 && outdatedProxies.length > 0,
      };
    }

    return {
      offlineTargets,
      remotePowerEnabledDeviceIds,
      outdatedProxyDeviceIds: outdatedProxies,
    };
  }

  async function wakeTargetFromController(
    targetDeviceId: string,
    preferredProxyDeviceId?: string,
  ): Promise<WolWakeControllerResult> {
    const normalizedTarget = targetDeviceId.trim();
    if (!normalizedTarget || normalizedTarget.length > 256) {
      return { ok: false, errorCode: 'WOL_INVALID_TARGET', message: 'A valid target device ID is required' };
    }
    const accountScope = observeAccountScope();
    const selfDeviceId = ports.getSelfDeviceId()?.trim();
    if (!accountScope || !selfDeviceId) {
      return { ok: false, errorCode: 'WOL_UNAVAILABLE', message: 'Device Link is not ready' };
    }
    const capturedAccountGen = accountGeneration;

    let directorySnapshot: WolAccountDirectorySnapshot;
    try {
      directorySnapshot = await readDirectorySnapshot();
    } catch {
      return { ok: false, errorCode: 'WOL_UNAVAILABLE', message: 'Unable to read account devices' };
    }
    const { devices, authoritative } = directorySnapshot;
    const targetDevice = devices.find((d) => d.deviceId === normalizedTarget);
    if (!targetDevice) {
      if (!authoritative) {
        return { ok: false, errorCode: 'WOL_UNAVAILABLE', message: 'Account device directory is temporarily incomplete' };
      }
      return { ok: false, errorCode: 'WOL_TARGET_NOT_REGISTERED', message: 'Target device does not belong to this account' };
    }
    if (targetDevice.isSelf || isMobilePlatform(targetDevice.platform)) {
      return { ok: false, errorCode: 'WOL_INVALID_TARGET', message: 'Target device cannot be woken via WOL' };
    }
    if (targetDevice.online) {
      return {
        ok: true,
        reply: {
          version: WOL_PROTOCOL_VERSION,
          targetDeviceId: normalizedTarget,
          proxyDeviceId: selfDeviceId,
          alreadyOnline: true,
          packetsSent: 0,
          port: WOL_DEFAULT_PORT,
          subnetCidrs: [],
          sentAt: now(),
        },
      };
    }

    const status = await getControllerStatusSnapshot(directorySnapshot);
    const availability = status.offlineTargets[normalizedTarget];
    const candidateProxies: string[] = [];
    if (preferredProxyDeviceId?.trim()) {
      candidateProxies.push(preferredProxyDeviceId.trim());
    }
    for (const proxyId of availability?.proxyDeviceIds ?? []) {
      if (!candidateProxies.includes(proxyId)) candidateProxies.push(proxyId);
    }

    if (candidateProxies.length === 0) {
      if (availability?.proxyUpdateRequired || status.outdatedProxyDeviceIds.length > 0) {
        return {
          ok: false,
          errorCode: 'WOL_PROXY_UPDATE_REQUIRED',
          message: 'Online computers on your account need a newer Cindy version to act as a LAN Wake-on-LAN proxy',
        };
      }
      return {
        ok: false,
        errorCode: 'WOL_LAN_MISMATCH',
        message: 'No online Cindy computer on the same LAN has cached Wake-on-LAN info for this device',
      };
    }

    let lastErrorCode: WolErrorCode = 'WOL_UNAVAILABLE';
    let lastMessage = 'Failed to send Wake-on-LAN packet';
    for (const proxyId of candidateProxies) {
      if (proxyId === selfDeviceId) {
        try {
          const reply = await executeLocalWake(
            normalizedTarget,
            selfDeviceId,
            WOL_DEFAULT_PORT,
            undefined,
            { isLocalController: true },
          );
          return { ok: true, reply };
        } catch (error) {
          lastErrorCode = extractWolErrorCode(error) ?? 'WOL_SEND_FAILED';
          lastMessage = error instanceof Error ? error.message : String(error);
          if (lastErrorCode === 'WOL_RATE_LIMITED') {
            return { ok: false, errorCode: lastErrorCode, message: lastMessage };
          }
          continue;
        }
      }
      if (isPeerWolUnsupported(proxyId)) {
        lastErrorCode = 'WOL_PROXY_UPDATE_REQUIRED';
        lastMessage = 'Online computers on your account need a newer Cindy version to act as a LAN Wake-on-LAN proxy';
        continue;
      }
      try {
        const raw = await invokePeerWolChecked(accountScope, capturedAccountGen, proxyId, {
          op: 'wake',
          targetDeviceId: normalizedTarget,
        });
        const reply = parseWolWakeReply(raw);
        if (reply) return { ok: true, reply };
        lastErrorCode = 'WOL_UNAVAILABLE';
        lastMessage = 'Proxy returned an invalid Wake-on-LAN reply';
      } catch (error) {
        lastErrorCode = extractWolErrorCode(error) ?? 'WOL_UNAVAILABLE';
        lastMessage = error instanceof Error ? error.message : String(error);
        if (lastErrorCode === 'WOL_RATE_LIMITED') {
          return { ok: false, errorCode: lastErrorCode, message: lastMessage };
        }
      }
    }

    return { ok: false, errorCode: lastErrorCode, message: lastMessage };
  }

  async function requestRemotePowerFromController(
    targetDeviceId: string,
    action: WolPowerAction,
  ): Promise<WolPowerControllerResult> {
    const normalizedTarget = targetDeviceId.trim();
    if (!normalizedTarget || normalizedTarget.length > 256) {
      return { ok: false, errorCode: 'WOL_INVALID_TARGET', message: 'A valid target device ID is required' };
    }
    const selfDeviceId = ports.getSelfDeviceId()?.trim();
    if (selfDeviceId && normalizedTarget === selfDeviceId) {
      return { ok: false, errorCode: 'WOL_INVALID_TARGET', message: 'Cannot invoke remote power action on self' };
    }
    const accountScope = observeAccountScope();
    const capturedAccountGen = accountGeneration;
    if (isPeerWolUnsupported(normalizedTarget)) {
      return {
        ok: false,
        errorCode: 'WOL_PROXY_UPDATE_REQUIRED',
        message: 'Target computer needs a newer Cindy version for remote power control',
      };
    }
    try {
      const raw = accountScope
        ? await invokePeerWolChecked(accountScope, capturedAccountGen, normalizedTarget, { op: 'power', action })
        : await ports.invokePeerWol(normalizedTarget, { op: 'power', action });
      const reply = parseWolPowerReply(raw);
      if (!reply) {
        return { ok: false, errorCode: 'WOL_UNAVAILABLE', message: 'Target returned an invalid power reply' };
      }
      return { ok: true, reply };
    } catch (error) {
      const code = extractWolErrorCode(error) ?? 'WOL_UNAVAILABLE';
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, errorCode: code, message };
    }
  }

  function forgetDevice(deviceId: string): void {
    const normalized = deviceId.trim();
    if (!normalized) return;
    invalidatePeerCapability(normalized);
    const accountScope = observeAccountScope();
    if (accountScope) {
      invalidateTargetProfile(accountScope, normalized);
    } else {
      deviceGeneration.set(normalized, getDeviceGeneration(normalized) + 1);
      clearPeerSyncTimestampsForDevice(normalized);
    }
    directoryEpoch += 1;
  }

  /**
   * Invalidates cached WOL channel capability misses when a peer's link resets or reconnects
   * (or for peers matching a predicate / all peers when called without arguments on full teardown).
   * Never removes persisted MAC/subnet profiles so offline Wake-on-LAN remains available.
   * Strictly non-throwing so best-effort WOL cache resets can never disrupt link recovery or teardown.
   */
  function handlePeerLinkReset(target?: string | ((deviceId: string) => boolean)): void {
    if (disposed) return;
    try {
      if (target === undefined) {
        clearAllPeerCapabilities();
        return;
      }
      if (typeof target === 'function') {
        const tracked = new Set<string>([...peerCapabilities.keys(), ...knownPeerVersions.keys()]);
        for (const deviceId of tracked) {
          if (isScopedPeer(deviceId)) continue;
          let matched = false;
          try {
            matched = Boolean(target(deviceId));
          } catch {
            matched = false;
          }
          if (matched) {
            invalidatePeerCapability(deviceId);
          }
        }
        return;
      }
      if (typeof target === 'string') {
        invalidatePeerCapability(target);
      }
    } catch {
      // Best-effort sidecar invalidation; never propagate errors into transport lifecycle callers.
    }
  }

  /**
   * Handles an authenticated peer presence event (shared by Desktop & Node Host `onPresenceChanged`).
   * Only an explicit online-disabled presence (`online === true && remoteControlEnabled === false`)
   * invalidates the cached WOL profile and in-flight work; normal offline (`online === false`)
   * preserves the cached MAC/subnet profile so Wake-on-LAN remains available while still clearing
   * transient negative capability caches so an upgraded peer is re-probed once on reconnect.
   */
  function handlePeerPresenceChange(presence: {
    deviceId: string;
    online: boolean;
    remoteControlEnabled?: boolean;
    appVersion?: string | null;
  }): { invalidated: boolean } {
    if (disposed) return { invalidated: false };
    const id = presence.deviceId.trim();
    if (!id || isScopedPeer(id)) return { invalidated: false };
    observeAccountScope();
    if (!presence.online) {
      invalidatePeerCapability(id);
      return { invalidated: false };
    }
    observePeerVersion(id, presence.appVersion, { fromPresence: true });
    if (presence.remoteControlEnabled === false) {
      forgetDevice(id);
      return { invalidated: true };
    }
    return { invalidated: false };
  }

  function resetRuntimeState(): void {
    accountGeneration += 1;
    directoryEpoch += 1;
    peerSyncedAtByScope.clear();
    peerCapabilities.clear();
    knownPeerVersions.clear();
    deviceGeneration.clear();
    deviceScopeGeneration.clear();
    anyScopePruneGeneration.clear();
    lastAcceptedProfileSeqByPeer.clear();
    lastAcceptedRegistrationByPeer.clear();
    activeSyncEntriesByPeer.clear();
    activeWakeTokensByTarget.clear();
    rateLimiter.reset();
    cancelPendingPowerActions();
    wakeProfileSlotWaiters(true);
  }

  function dispose(): void {
    disposed = true;
    resetRuntimeState();
  }

  return {
    getLocalInterfaces,
    handleRemoteRequest,
    executeLocalWake,
    syncOnlinePeers,
    getControllerStatusSnapshot,
    wakeTargetFromController,
    requestRemotePowerFromController,
    forgetDevice,
    handlePeerLinkReset,
    handlePeerPresenceChange,
    cancelPendingPowerActions,
    resetRuntimeState,
    dispose,
    registry,
  };
}

export type WolService = ReturnType<typeof createWolService>;

export interface WolPeerLinkResetEventSource {
  connectionFor(deviceId: string): {
    getConnectionEpoch(): number;
    getPeerLinkGeneration(deviceId: string): number;
  };
  onPeerRouteStateChanged(
    cb: (change: {
      state: string;
      deviceId: string;
      connectionEpoch: number;
      linkGeneration: number;
    }) => void,
  ): () => void;
  onPeerTransportReset(cb: (event: { deviceId: string }) => void): () => void;
  onStatusChange(cb: (status: string) => void): () => void;
}

/**
 * Attaches isolated, best-effort WOL negative-capability invalidation observers to a
 * Device Link client. Registered after primary recovery listeners (mirroring
 * `peerLinksPush.attach(client)`) so WOL invalidation never interferes with primary
 * route-offline, transport-reset, or disconnect recovery callbacks.
 */
export function attachWolPeerLinkResetObservers(
  client: WolPeerLinkResetEventSource,
  wolService: Pick<WolService, 'handlePeerLinkReset'>,
  options: {
    shouldResetOnDisconnect?: (deviceId: string) => boolean;
  } = {},
): () => void {
  const safeReset = (target?: string | ((deviceId: string) => boolean)): void => {
    try {
      wolService.handlePeerLinkReset(target);
    } catch {
      // Best-effort sidecar invalidation; never disrupt client event emitters.
    }
  };
  const offs: Array<() => void> = [
    client.onPeerRouteStateChanged((change) => {
      if (change.state !== 'offline') return;
      let connection: ReturnType<WolPeerLinkResetEventSource['connectionFor']> | undefined;
      try {
        connection = client.connectionFor(change.deviceId);
      } catch {
        return;
      }
      if (
        !connection
        || change.connectionEpoch !== connection.getConnectionEpoch()
        || change.linkGeneration < connection.getPeerLinkGeneration(change.deviceId)
      ) {
        return;
      }
      safeReset(change.deviceId);
    }),
    client.onPeerTransportReset(({ deviceId }) => {
      safeReset(deviceId);
    }),
    client.onStatusChange((status) => {
      if (status === 'online') return;
      if (options.shouldResetOnDisconnect) {
        safeReset(options.shouldResetOnDisconnect);
      } else {
        safeReset();
      }
    }),
  ];
  let detached = false;
  return () => {
    if (detached) return;
    detached = true;
    for (const off of offs) {
      try {
        off();
      } catch {
        // Ignore unsubscribe errors during teardown.
      }
    }
  };
}
