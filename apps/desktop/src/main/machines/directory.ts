import type { ProviderLocalLoadDeps } from '../provider-group/localLoad.js';
import { isPeerAppNotRunningError } from '@cindy/maker-shared/device-link-contract';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import { MACHINE_STATUS_CHANNEL, parseMachineStatus, type MachineStatus } from '@cindy/device-link';
import type { DeviceLinkDeviceView, DeviceLinkWolStatusSnapshot } from '../../shared/deviceLinkIpc.js';
import { parseSshStatus } from './sshStatus.js';

export type MachineAvailability =
  | 'available'
  | 'offline'
  | 'remote_control_off'
  | 'control_off'
  | 'update_required'
  | 'unreachable';

export interface ComputerMachine {
  kind: 'computer';
  deviceId: string;
  name: string;
  isSelf: boolean;
  platform: string | null;
  appVersion: string | null;
  lastSeenAt: string | null;
  cpuLabel: string | null;
  modelLabel: string | null;
  osVersion: string | null;
  availability: MachineAvailability;
  unreachableReason?: 'app_not_running';
  status: MachineStatus | null;
  wol?: {
    canWake: boolean;
    proxyDeviceIds: string[];
    proxyUpdateRequired?: boolean;
  };
}

export interface SshMachine {
  kind: 'ssh';
  id: string;
  hostname: string;
  port: number;
  user: string;
  connection: string;
  availability: 'reachable' | 'unreachable' | 'unreadable' | 'host_key_changed' | 'unverified';
  sameAddressAs?: string[];
  os: string | null;
  arch: string | null;
  status: MachineStatus | null;
  errorCode?: string;
}

export interface MachineDirectory {
  computers: ComputerMachine[];
  ssh: SshMachine[];
  sshError?: string;
  computersError?: string;
}

export interface MachineDirectoryDeps {
  listDevices(): Promise<readonly DeviceLinkDeviceView[]>;
  invokeStatus(deviceId: string): Promise<unknown>;
  readLocal(): Promise<MachineStatus>;
  selfName(): string;
  listSsh(): Promise<Array<Pick<SshMachine, 'kind' | 'id' | 'hostname' | 'port' | 'user' | 'connection'> & { hostKeyAlias?: string }>>;
  sshConfigProblem?(): string | null;
  readSsh(id: string, options: { allowFirstTrust: false }): Promise<string>;
  isSshKeyKnown(hostname: string, port: number, hostKeyAlias?: string): Promise<boolean>;
  probeTimeoutMs?: number;
  getWolStatus?(
    devices: readonly DeviceLinkDeviceView[],
    probeTimeoutMs?: number,
  ): Promise<DeviceLinkWolStatusSnapshot | null>;
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const SSH_PROBE_TIMEOUT_MS = 8_000;

const withTimeout = async <T>(work: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('[INVOKE_TIMEOUT]')), ms);
    })]);
  } finally { clearTimeout(timer); }
};

async function probeSsh(host: Awaited<ReturnType<MachineDirectoryDeps['listSsh']>>[number], deps: MachineDirectoryDeps): Promise<SshMachine> {
  const { hostKeyAlias, ...publicHost } = host;
  const empty = { os: null, arch: null, status: null };
  try {
    if (!await deps.isSshKeyKnown(publicHost.hostname, publicHost.port, hostKeyAlias)) return { ...publicHost, availability: 'unverified', ...empty };
    const parsed = parseSshStatus(await withTimeout(deps.readSsh(publicHost.id, { allowFirstTrust: false }), deps.probeTimeoutMs ?? SSH_PROBE_TIMEOUT_MS));
    return parsed
      ? { ...publicHost, availability: 'reachable', os: parsed.os, arch: parsed.arch, status: parsed.status }
      : { ...publicHost, availability: 'unreadable', ...empty };
  } catch (error) {
    const code = /^\[([A-Z_]+)\]/.exec(message(error))?.[1];
    return { ...publicHost, availability: code === 'SSH_HOST_KEY_MISMATCH' ? 'host_key_changed' : code === 'SSH_HOST_UNVERIFIED' ? 'unverified' : 'unreachable', ...empty, ...(code ? { errorCode: code } : {}) };
  }
}

async function probe(device: DeviceLinkDeviceView, deps: MachineDirectoryDeps): Promise<Pick<ComputerMachine, 'availability' | 'unreachableReason' | 'status'>> {
  if (device.isSelf) return { availability: 'available', status: await deps.readLocal() };
  if (!device.online) return { availability: 'offline', status: null };
  if (!device.remoteControlEnabled) return { availability: 'remote_control_off', status: null };
  if (!device.controlEnabled) return { availability: 'control_off', status: null };
  try {
    const value = await withTimeout(deps.invokeStatus(device.deviceId), deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
    const status = parseMachineStatus(value);
    return status ? { availability: 'available', status } : { availability: 'update_required', status: null };
  } catch (error) {
    if (isPeerAppNotRunningError(error)) return { availability: 'unreachable', unreachableReason: 'app_not_running', status: null };
    return { availability: /CHANNEL_NOT_ALLOWED|UNSUPPORTED_CAPABILITY/.test(message(error)) ? 'update_required' : 'unreachable', status: null };
  }
}

export async function countMachineRunningTasks(deps: Pick<ProviderLocalLoadDeps,
  'listTurnRunningSessions' | 'readSessionRoutes' | 'hostRunningProviders' | 'applicationRunningProviders'>): Promise<number> {
  const running = deps.listTurnRunningSessions();
  const routes = running.length ? await deps.readSessionRoutes(running) : [];
  return deps.hostRunningProviders().length + (deps.applicationRunningProviders?.().length ?? 0)
    + routes.filter(route => !route.agentDeviceId && !route.remoteHostId).length;
}

export async function listMachines(deps: MachineDirectoryDeps): Promise<MachineDirectory> {
  const listed = await withTimeout(deps.listDevices(), deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS)
    .then(devices => ({ devices }), (error: unknown) => ({ error: message(error) }));
  const known = 'devices' in listed ? listed.devices.filter(device => !isMobilePlatform(device.platform)) : [];
  const devices = known.some(device => device.isSelf) ? known : [...known, {
    deviceId: 'local', name: deps.selfName(), platform: process.platform, appVersion: null, lastSeenAt: null,
    online: true, busy: false, remoteControlEnabled: false, controlEnabled: false, isSelf: true,
  } satisfies DeviceLinkDeviceView];
  const hasOfflineComputers = devices.some(device => !device.isSelf && !device.online);
  const [computers, ssh, wolSnapshot] = await Promise.all([
    Promise.all(devices.map(async (device): Promise<ComputerMachine> => ({
      kind: 'computer',
      deviceId: device.deviceId,
      name: device.name,
      isSelf: device.isSelf,
      platform: device.platform,
      appVersion: device.appVersion,
      lastSeenAt: device.lastSeenAt,
      cpuLabel: device.deviceInfo?.cpuLabel ?? null,
      modelLabel: device.deviceInfo?.modelLabel ?? null,
      osVersion: device.deviceInfo?.osVersion ?? null,
      ...await probe(device, deps),
    }))),
    deps.listSsh().then(async hosts => ({ hosts: (await Promise.all(hosts.map(host => probeSsh(host, deps)))).map(host => {
      const others = hosts.filter(other => other.id !== host.id && other.hostname === host.hostname).map(other => other.id);
      return others.length ? { ...host, sameAddressAs: others } : host;
    }) }), (error: unknown) => ({ error: message(error) })),
    hasOfflineComputers && deps.getWolStatus
      ? (() => {
          const outerTimeoutMs = deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
          const totalWolBudgetMs = Math.max(500, outerTimeoutMs - 400);
          return withTimeout(deps.getWolStatus(devices, totalWolBudgetMs), outerTimeoutMs).catch(() => null);
        })()
      : Promise.resolve(null),
  ]);
  const enrichedComputers = wolSnapshot
    ? computers.map((computer) => {
        if (computer.availability !== 'offline') return computer;
        const wolEntry = wolSnapshot.offlineTargets[computer.deviceId];
        if (!wolEntry) return computer;
        return {
          ...computer,
          wol: {
            canWake: wolEntry.canWake,
            proxyDeviceIds: wolEntry.proxyDeviceIds,
            ...(wolEntry.proxyUpdateRequired ? { proxyUpdateRequired: true } : {}),
          },
        };
      })
    : computers;
  const sshProblem = deps.sshConfigProblem?.() ?? null;
  return {
    computers: enrichedComputers,
    ssh: 'hosts' in ssh ? ssh.hosts : [],
    ...('error' in ssh ? { sshError: ssh.error } : sshProblem ? { sshError: sshProblem } : {}),
    ...('error' in listed ? { computersError: listed.error } : {}),
  };
}
