import {
  CONTROLLED_MODEL_CATALOG_CHANNEL,
  CONTROLLED_MODEL_CATALOG_RETRY_SHARE,
  isLiveShareCatalogRead,
} from '../../shared/controlledModelCatalog.js';
import { PLUGIN_ENGINES_INVOKE } from '../../shared/pluginEngines.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { PROVIDER_SHARE_GROUP_STATUS_REQUEST } from '@cindy/device-link';

const CAPABILITY_READS = new Map<unknown, string>([
  ['claude-code', 'capabilities-claude-code'],
  ['codex', 'capabilities-codex'],
  ['pi', 'capabilities-pi'],
]);

function readItem(channel: unknown, args: readonly unknown[]): string {
  switch (channel) {
    case 'maker:provider:list': {
      if (isLiveShareCatalogRead(channel, [...args])) return 'providers-live';
      const option = args[0] as Record<string, unknown> | null | undefined;
      return option && typeof option === 'object' && Object.hasOwn(option, PROVIDER_SHARE_GROUP_STATUS_REQUEST)
        && option[PROVIDER_SHARE_GROUP_STATUS_REQUEST] === true
        ? 'providers-group-status' : 'providers';
    }
    case 'maker:get-capabilities': return CAPABILITY_READS.get(args[0]) ?? 'capabilities-other';
    case 'maker:agent:status': return 'agent-status';
    case 'maker:list-available-agents': return 'available-agents';
    case PLUGIN_ENGINES_INVOKE.LIST: return 'plugin-engines';
    default: return 'other';
  }
}

export function modelCatalogReadKind(channel: string, args: readonly unknown[]): string | undefined {
  if (channel !== CONTROLLED_MODEL_CATALOG_CHANNEL) return undefined;
  const request = args[0];
  if (!request || typeof request !== 'object') return 'other';
  const { op, agentDeviceId, channel: item, args: itemArgs } = request as Record<string, unknown>;
  if (op === 'locations') return 'locations';
  if (op === CONTROLLED_MODEL_CATALOG_RETRY_SHARE) return 'retry-share';
  if (op !== 'read' || typeof agentDeviceId !== 'string') return 'other';
  const source = isProviderShareAgentDeviceId(agentDeviceId) ? 'share' : 'device';
  return `${source}-${readItem(item, Array.isArray(itemArgs) ? itemArgs : [])}`;
}
