import type { RemoteAgentCaps } from '@cindy/device-link';
import { isProviderSharePeer, isSharedTaskPeer } from '@cindy/device-link';
import type { DeviceLinkDeviceView } from '../../shared/deviceLinkIpc.js';
import { isPluginEngineOfferedRemotely, type PluginEngineView } from '../../shared/pluginEngines.js';
import { pluginGroupEngineIdentity, pluginGroupIdentity } from '../../shared/pluginGroupIdentity.js';
import { providerGroupMemberKey, readProviderGroupAppVersion, type ProviderGroupCandidate, type ProviderGroupConfig, type ProviderGroupMember, type PluginGroupUnavailableReason } from '../../shared/providerGroup.js';
import type { ResolvedProviderGroupMember } from './directory.js';
import type { PluginGroupQuotaFacts } from './pluginGroupRoutingFacts.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const TTL_MS = 15_000;
const FAILURE_TTL_MS = 5_000;
const READ_TIMEOUT_MS = 3_000;

export interface PluginGroupDirectoryPorts {
  listLocalEngines(providerId: string, model?: string): Promise<PluginEngineView[]>;
  readRemoteEngines(deviceId: string): Promise<PluginEngineView[]>;
  readCaps(deviceId: string): Promise<RemoteAgentCaps>;
  readQuota(member: ProviderGroupMember, engine: PluginEngineView): Promise<PluginGroupQuotaFacts>;
  captureScope(): () => boolean;
  captureLink(deviceId: string): () => boolean;
  now(): number;
  localName(): string;
  localVersion(): string | undefined;
  isControllable(device: DeviceLinkDeviceView): boolean;
}

type RemoteRead = { engines: PluginEngineView[]; supported: boolean; isCurrent(): boolean } | null;

async function bounded<T>(read: Promise<T>, ms = READ_TIMEOUT_MS): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read.catch(() => null), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

function matchingEngines(engines: readonly PluginEngineView[], providerId: string): PluginEngineView[] {
  const identity = pluginGroupIdentity(providerId);
  return engines.filter(engine => identity !== null && pluginGroupEngineIdentity(engine) === identity);
}

export function createPluginGroupDirectory(ports: PluginGroupDirectoryPorts) {
  const cache = new Map<string, { at: number; current(): boolean; result: Promise<RemoteRead>; ttl: number }>();
  const currentDevice = (device: DeviceLinkDeviceView) => ports.isControllable(device)
    && !isProviderSharePeer(device.deviceId) && !isSharedTaskPeer(device.deviceId);

  async function remote(deviceId: string): Promise<RemoteRead> {
    let entry = cache.get(deviceId);
    if (!entry || !entry.current() || ports.now() - entry.at >= entry.ttl) {
      const scope = ports.captureScope(), link = ports.captureLink(deviceId);
      const current = () => scope() && link();
      const next = {
        at: ports.now(), current, ttl: TTL_MS,
        result: bounded(Promise.all([ports.readRemoteEngines(deviceId), ports.readCaps(deviceId)])).then(result => {
          if (!current() || !result) return null;
          const [engines, caps] = result;
          return { engines, supported: caps.pluginEngines === true && caps.pluginEngineGroupAssigned === true && caps.virtualWorkspace === true,
            isCurrent: () => current() && cache.get(deviceId) === next && ports.now() - next.at < next.ttl };
        }),
      };
      void next.result.then(result => { if (!result) next.ttl = FAILURE_TTL_MS; });
      cache.set(deviceId, next);
      entry = next;
    }
    const result = await entry.result;
    return entry.current() && cache.get(deviceId) === entry && ports.now() - entry.at < entry.ttl ? result : null;
  }

  async function local(providerId: string, model?: string) {
    const engines = await ports.listLocalEngines(providerId, model);
    const matches = matchingEngines(engines, providerId);
    return matches.length === 1 && matches[0]!.providerId === providerId ? matches[0]! : null;
  }

  return {
    async candidates(providerId: string, config: ProviderGroupConfig | null, devices: readonly DeviceLinkDeviceView[], requireLocal = false): Promise<ProviderGroupCandidate[]> {
      const current = ports.captureScope();
      const root = await local(providerId);
      if (!root && requireLocal) throwIpcError('PRECONDITION_FAILED', 'The local plugin engine is not available or is ambiguous');
      const failures = new Map<string, PluginGroupUnavailableReason>();
      const links = new Map<string, () => boolean>();
      const rows = await Promise.all((root ? devices.filter(currentDevice) : []).map(async device => {
        const link = ports.captureLink(device.deviceId);
        const result = await remote(device.deviceId);
        links.set(device.deviceId, () => link() && result?.isCurrent() === true);
        const reject = (reason: PluginGroupUnavailableReason) => { failures.set(device.deviceId, reason); return null; };
        if (!result) return reject('read-failed');
        if (!result.supported) return reject('peer-too-old');
        const matches = matchingEngines(result.engines, providerId);
        if (matches.length > 1) return reject('ambiguous-engine');
        const engine = matches[0];
        if (!engine || !isPluginEngineOfferedRemotely(engine)) return reject('engine-unavailable');
        const key = providerGroupMemberKey(device.deviceId, engine.providerId);
        return { key, kind: 'device' as const, agentDeviceId: device.deviceId, providerId: engine.providerId,
          label: device.name || device.deviceId, providerName: engine.name,
          ...(config?.members.some(member => member.key === key) ? { blocked: 'member' as const } : {}) };
      }));
      if (!current()) return [];
      const candidates: ProviderGroupCandidate[] = rows.filter(row => row !== null).filter(row => links.get(row.agentDeviceId)?.());
      for (const member of config?.members ?? []) {
        if (member.kind !== 'device' || !member.agentDeviceId || candidates.some(row => row.key === member.key)) continue;
        const device = devices.find(row => row.deviceId === member.agentDeviceId);
        const controllable = device && currentDevice(device);
        candidates.push({ key: member.key, kind: 'device', agentDeviceId: member.agentDeviceId, providerId: member.providerId,
          label: device?.name || member.label || member.agentDeviceId, providerName: member.providerName || member.providerId,
          blocked: controllable ? 'mismatch' : 'offline',
          ...(controllable ? { pluginGroupReason: failures.get(member.agentDeviceId) ?? 'engine-unavailable' } : {}) });
      }
      return candidates.sort((a, b) => a.label.localeCompare(b.label));
    },

    async resolve(providerId: string, config: ProviderGroupConfig, devices: readonly DeviceLinkDeviceView[], skipUsage: boolean, model?: string): Promise<ResolvedProviderGroupMember[]> {
      const current = ports.captureScope();
      const root = await local(providerId, model);
      const links = new Map<string, () => boolean>();
      const resolved = await Promise.all(config.members.map(async member => {
        const device = devices.find(row => row.deviceId === member.agentDeviceId);
        const label = member.kind === 'local' ? ports.localName() : device?.name || member.label || member.key;
        const appVersion = readProviderGroupAppVersion(member.kind === 'local' ? ports.localVersion() : device?.appVersion);
        const base = { member, label, ...(appVersion ? { appVersion } : {}) };
        const offline = { ...base, state: 'offline' as const };
        const unavailable = { ...base, state: 'unavailable' as const, reason: 'provider-off' as const };
        if (!root || member.kind === 'share') return { ...unavailable, pluginGroupReason: 'engine-unavailable' as const };
        const link = device ? ports.captureLink(device.deviceId) : () => true;
        if (member.kind === 'device' && (!device || !currentDevice(device))) return offline;
        const result = device ? await remote(device.deviceId) : null;
        if (device) links.set(device.deviceId, () => link() && result?.isCurrent() === true);
        if (device && !result) return { ...offline, pluginGroupReason: 'read-failed' as const };
        if (result && !result.supported) return { ...unavailable, pluginGroupReason: 'peer-too-old' as const };
        const matches = result ? matchingEngines(result.engines, providerId) : [root];
        if (matches.length > 1) return { ...unavailable, pluginGroupReason: 'ambiguous-engine' as const };
        const engine = matches[0];
        if (!engine || engine.providerId !== member.providerId || engine.suspended
          || (device && !isPluginEngineOfferedRemotely(engine))) return { ...unavailable, pluginGroupReason: 'engine-unavailable' as const };
        const pluginQuota = skipUsage ? null : await bounded(ports.readQuota(member, engine), 1500);
        if (!current() || !link()) return offline;
        if (engine.availability.state === 'unavailable') return {
          ...unavailable, pluginGroupReason: 'engine-unavailable' as const, pluginEngine: engine, pluginQuota,
        };
        return { ...base, state: 'ok' as const, pluginEngine: engine, pluginQuota };
      }));
      return resolved.map(row => current() && (row.state !== 'ok' || !row.member.agentDeviceId
        || links.get(row.member.agentDeviceId)?.())
        ? row : { member: row.member, label: row.label, state: 'offline' as const });
    },

    invalidate(deviceId?: string) {
      if (deviceId === undefined) cache.clear();
      else cache.delete(deviceId);
    },
  };
}

export function unsupportedPluginGroupDirectory(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Plugin engine group directory is unavailable on this host');
}
