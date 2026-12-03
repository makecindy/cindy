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
import { createWolRegistryStore, type WolRegistryStore } from './wolRegistryStore.js';

const log = createLogger('device-link:wol');

const MAX_CONCURRENT_PEER_OPS = 4;
const PEER_PROFILE_SYNC_COOLDOWN_MS = 60_000;
const REMOTE_POWER_EXECUTION_DELAY_MS = 250;

export interface WolAccountDevice {
  deviceId: string;
  online: boolean;
  platform: string | null;
  remoteControlEnabled: boolean;
  controlEnabled: boolean;
  isSelf: boolean;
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
  listAccountDevices: () => Promise<readonly WolAccountDevice[]>;
  isRemotePowerControlEnabled: () => boolean;
  invokePeerWol: (deviceId: string, request: WolRequest) => Promise<unknown>;
  readNetworkInterfaces?: () => Readonly<Record<string, readonly NetworkInterfaceEntryLike[] | undefined>>;
  sendUdpPacket?: (packet: Uint8Array, broadcastAddress: string, port: WolPort) => Promise<void>;
  executePowerAction?: (action: WolPowerAction) => Promise<void>;
  schedulePowerAction?: (fn: () => void, delayMs: number) => void;
  now?: () => number;
  registryStore?: WolRegistryStore;
  rateLimiter?: WolRateLimiter;
}

function shortRef(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

export function sendWolMagicPacketUdp(
  packet: Uint8Array,
  broadcastAddress: string,
  port: WolPort = WOL_DEFAULT_PORT,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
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
    });
  const registry =
    ports.registryStore ?? createWolRegistryStore({ getUserDataDir: ports.getUserDataDir, now });
  const rateLimiter = ports.rateLimiter ?? new WolRateLimiter({ now });

  const peerSyncedAt = new Map<string, number>();
  let syncInFlight: Promise<void> | null = null;

  function getLocalInterfaces(): WolInterfaceTarget[] {
    return collectWolInterfacesFromNetworkMap(readNetworkInterfaces());
  }

  function requireAccountContext(): { accountScope: string; selfDeviceId: string } {
    const accountScope = ports.getAccountScope()?.trim();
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
  ): Promise<WolWakeReply> {
    const normalizedTarget = targetDeviceId.trim();
    if (!normalizedTarget || normalizedTarget.length > 256) {
      throw new Error('[WOL_INVALID_TARGET] A valid target device ID is required');
    }
    const { accountScope, selfDeviceId } = requireAccountContext();
    if (normalizedTarget === selfDeviceId) {
      throw new Error('[WOL_INVALID_TARGET] Cannot wake the current device');
    }

    const devices = await ports.listAccountDevices();
    const targetDevice = devices.find((d) => d.deviceId === normalizedTarget);
    if (!targetDevice) {
      throw new Error('[WOL_TARGET_NOT_REGISTERED] Target device does not belong to this account');
    }
    if (targetDevice.isSelf || isMobilePlatform(targetDevice.platform)) {
      throw new Error('[WOL_INVALID_TARGET] Target device is not eligible for Wake-on-LAN');
    }
    if (targetDevice.online) {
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
    if (!stored || stored.interfaces.length === 0) {
      throw new Error('[WOL_TARGET_UNKNOWN] No Wake-on-LAN profile is cached for this device on this proxy');
    }

    const localInterfaces = getLocalInterfaces();
    const matched = matchWolInterfacesBySubnet(localInterfaces, stored.interfaces);
    if (matched.length === 0) {
      throw new Error('[WOL_LAN_MISMATCH] Target device is not on the same local subnet as this proxy');
    }

    const limit = rateLimiter.checkWake(controllerDeviceId, normalizedTarget);
    if (!limit.allowed) {
      throw new Error(`[WOL_RATE_LIMITED] Wake rate limit exceeded; retry after ${Math.ceil(limit.retryAfterMs / 1000)}s`);
    }

    let packetsSent = 0;
    const sentCidrs: string[] = [];
    for (const iface of matched) {
      const packet = buildWolMagicPacket(iface.mac);
      try {
        await sendUdpPacket(packet, iface.broadcastAddress, port);
        packetsSent += 1;
        if (!sentCidrs.includes(iface.subnetCidr)) {
          sentCidrs.push(iface.subnetCidr);
        }
      } catch {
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

    rateLimiter.recordWake(controllerDeviceId, normalizedTarget);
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
  }

  async function handleRemoteRequest(
    rawRequest: unknown,
    controllerDeviceId: string,
  ): Promise<WolProfileReply | WolProbeReply | WolWakeReply | WolPowerReply> {
    const request = parseWolRequest(rawRequest);
    if (!request) {
      throw new Error('[WOL_INVALID_PARAMS] Invalid Wake-on-LAN request payload');
    }

    if (request.op === 'profile') {
      return {
        version: WOL_PROTOCOL_VERSION,
        interfaces: getLocalInterfaces(),
        remotePowerEnabled: ports.isRemotePowerControlEnabled() === true,
      };
    }

    if (request.op === 'probe') {
      const { accountScope, selfDeviceId } = requireAccountContext();
      const localInterfaces = getLocalInterfaces();
      const selfSubnets = [...new Set(localInterfaces.map((item) => item.subnetCidr))];
      const devices = await ports.listAccountDevices();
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
      );
    }

    // request.op === 'power'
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
    schedulePowerAction(() => {
      void executePowerAction(request.action).catch(() => {
        log.warn('scheduled remote power action failed', { action: request.action });
      });
    }, REMOTE_POWER_EXECUTION_DELAY_MS);
    return {
      version: WOL_PROTOCOL_VERSION,
      action: request.action,
      accepted: true,
      scheduledAt,
    };
  }

  async function syncOnlinePeers(
    providedDevices?: readonly WolAccountDevice[],
    options: { force?: boolean } = {},
  ): Promise<void> {
    if (syncInFlight && !options.force) return syncInFlight;
    const work = (async () => {
      const accountScope = ports.getAccountScope()?.trim();
      const selfDeviceId = ports.getSelfDeviceId()?.trim();
      if (!accountScope || !selfDeviceId) return;

      const devices = providedDevices ?? (await ports.listAccountDevices().catch(() => []));
      if (devices.length === 0) return;

      const registeredIds = new Set(devices.map((d) => d.deviceId));
      registry.pruneUnregisteredDevices(accountScope, registeredIds);

      const currentTs = now();
      const onlinePeers = devices.filter((d) => {
        if (d.isSelf || d.deviceId === selfDeviceId) return false;
        if (!d.online || !d.remoteControlEnabled || !d.controlEnabled) return false;
        if (isMobilePlatform(d.platform)) return false;
        const last = peerSyncedAt.get(d.deviceId) ?? 0;
        return options.force === true || currentTs - last >= PEER_PROFILE_SYNC_COOLDOWN_MS;
      });

      await mapBounded(onlinePeers, MAX_CONCURRENT_PEER_OPS, async (peer) => {
        peerSyncedAt.set(peer.deviceId, now());
        try {
          const raw = await ports.invokePeerWol(peer.deviceId, { op: 'profile' });
          const parsed = parseWolProfileReply(raw);
          if (parsed && parsed.interfaces.length > 0) {
            registry.upsertDevice(accountScope, peer.deviceId, parsed.interfaces, now());
          }
        } catch {
          // Older peers or transiently unreachable peers are skipped without failing sync.
        }
      });
    })();
    syncInFlight = work;
    try {
      await work;
    } finally {
      if (syncInFlight === work) syncInFlight = null;
    }
  }

  async function getControllerStatusSnapshot(
    providedDevices?: readonly WolAccountDevice[],
  ): Promise<WolControllerStatusSnapshot> {
    const accountScope = ports.getAccountScope()?.trim();
    const selfDeviceId = ports.getSelfDeviceId()?.trim();
    if (!accountScope || !selfDeviceId) {
      return { offlineTargets: {}, remotePowerEnabledDeviceIds: [], outdatedProxyDeviceIds: [] };
    }

    const devices = providedDevices ?? (await ports.listAccountDevices());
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

    // 2. Probe online controllable same-account desktop peers (for both remote WOL proxies
    //    and whether each online peer opted into remotePowerControlEnabled).
    await mapBounded(onlineDesktopPeers, MAX_CONCURRENT_PEER_OPS, async (peer) => {
      try {
        const raw = await ports.invokePeerWol(peer.deviceId, { op: 'probe' });
        const parsed = parseWolProbeReply(raw);
        if (!parsed) return;
        if (parsed.remotePowerEnabled) {
          remotePowerEnabledDeviceIds.push(peer.deviceId);
        }
        for (const item of parsed.wakeableTargets) {
          const list = proxyMap.get(item.deviceId) ?? [];
          if (!list.includes(peer.deviceId)) list.push(peer.deviceId);
          proxyMap.set(item.deviceId, list);
        }
      } catch (error) {
        if (extractWolErrorCode(error) === 'WOL_PROXY_UPDATE_REQUIRED') {
          outdatedProxies.push(peer.deviceId);
        }
      }
    });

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
    const accountScope = ports.getAccountScope()?.trim();
    const selfDeviceId = ports.getSelfDeviceId()?.trim();
    if (!accountScope || !selfDeviceId) {
      return { ok: false, errorCode: 'WOL_UNAVAILABLE', message: 'Device Link is not ready' };
    }

    let devices: readonly WolAccountDevice[];
    try {
      devices = await ports.listAccountDevices();
    } catch {
      return { ok: false, errorCode: 'WOL_UNAVAILABLE', message: 'Unable to read account devices' };
    }
    const targetDevice = devices.find((d) => d.deviceId === normalizedTarget);
    if (!targetDevice) {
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

    const status = await getControllerStatusSnapshot(devices);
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
          const reply = await executeLocalWake(normalizedTarget, selfDeviceId, WOL_DEFAULT_PORT);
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
      try {
        const raw = await ports.invokePeerWol(proxyId, { op: 'wake', targetDeviceId: normalizedTarget });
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
    try {
      const raw = await ports.invokePeerWol(normalizedTarget, { op: 'power', action });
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
    const accountScope = ports.getAccountScope()?.trim();
    if (accountScope) {
      registry.removeDevice(accountScope, deviceId);
    }
    peerSyncedAt.delete(deviceId);
  }

  function resetRuntimeState(): void {
    peerSyncedAt.clear();
    rateLimiter.reset();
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
    resetRuntimeState,
    registry,
  };
}

export type WolService = ReturnType<typeof createWolService>;
