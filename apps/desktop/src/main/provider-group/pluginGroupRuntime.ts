import { REMOTE_AGENT_CHANNEL, parseRemoteAgentCaps } from '@cindy/device-link';
import { PLUGIN_ENGINES_INVOKE, parseOfferedPluginEngines, type PluginEngineView } from '../../shared/pluginEngines.js';
import type { ProviderGroupRuntimePorts } from './runtimeCore.js';
import type { PluginGroupDirectoryPorts } from './pluginGroupDirectory.js';
import { readRemotePluginGroupQuota, type PluginGroupQuotaFacts } from './pluginGroupRoutingFacts.js';

export interface PluginGroupLocalPorts {
  listEngines(providerId: string, model?: string): Promise<PluginEngineView[]>;
  readQuota(engine: PluginEngineView): Promise<PluginGroupQuotaFacts>;
}

export function pluginGroupDirectoryPorts(ports: ProviderGroupRuntimePorts, isCurrent: () => boolean) {
  const local = ports.pluginGroups;
  if (!local) return undefined;
  const captureScope = () => {
    const endpoint = ports.deviceLinkEndpoint();
    return () => isCurrent() && ports.deviceLinkEndpoint() === endpoint;
  };
  const captureLink = (deviceId: string) => {
    const epoch = ports.getRemoteLinkCloseEpoch(deviceId);
    return () => ports.getRemoteLinkCloseEpoch(deviceId) === epoch;
  };
  function assertRemoteCurrent(deviceId: string) {
    const current = captureScope(), link = captureLink(deviceId);
    return () => {
      if (!current() || !link()) throw new Error('Plugin engine group access changed');
    };
  }
  return {
    listLocalEngines: (providerId, model) => local.listEngines(providerId, model),
    async readRemoteEngines(deviceId) {
      const reply = await ports.remoteBackgroundInvoke(deviceId, PLUGIN_ENGINES_INVOKE.LIST, [{ includeIcons: false }], { liveProviderMetadata: true, preSend: assertRemoteCurrent(deviceId) });
      if (!reply.ok) throw new Error('Plugin engine catalog unavailable');
      return parseOfferedPluginEngines(reply.result);
    },
    async readCaps(deviceId) {
      const reply = await ports.remoteBackgroundInvoke(deviceId, REMOTE_AGENT_CHANNEL, [{ op: 'caps' }], { noResultCache: true, preSend: assertRemoteCurrent(deviceId) });
      if (!reply.ok) throw new Error('Remote agent capabilities unavailable');
      return parseRemoteAgentCaps(reply.result);
    },
    async readQuota(member, engine) {
      if (!member.agentDeviceId) return local.readQuota(engine);
      const deviceId = member.agentDeviceId;
      const preSend = assertRemoteCurrent(deviceId);
      return readRemotePluginGroupQuota((channel, args) => ports.remoteBackgroundInvoke(deviceId, channel, args, { preSend }), engine, Date.now());
    },
    captureScope, captureLink,
  } satisfies Pick<PluginGroupDirectoryPorts, 'listLocalEngines' | 'readRemoteEngines' | 'readCaps' | 'readQuota' | 'captureScope' | 'captureLink'>;
}
