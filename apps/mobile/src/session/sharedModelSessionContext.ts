import type { RemoteAgentCatalog } from './remoteAgentCatalogs';
import { isProviderShareAgentDeviceId } from './providerShareAgentDevice';

/** Display the configured route, not where an individual tool actually ran. */
export function sharedModelSessionContext({
  catalogs,
  agentDeviceId,
  providerId,
  sessionComputerId,
  sessionComputerName,
}: {
  catalogs: readonly Pick<RemoteAgentCatalog, 'deviceId' | 'name' | 'shareSource' | 'offline'>[];
  agentDeviceId: string | null | undefined;
  providerId: string | null | undefined;
  sessionComputerId: string;
  sessionComputerName: string | null | undefined;
}) {
  if (!isProviderShareAgentDeviceId(agentDeviceId) || !providerId || !sessionComputerId) return null;
  const computer = sessionComputerName?.trim();
  if (!computer || computer === sessionComputerId || isProviderShareAgentDeviceId(computer)) return null;
  const entry = catalogs.find((candidate) => candidate.deviceId === agentDeviceId);
  // A placeholder for a removed share has no shareSource. A paused share has
  // offline on the row, but is not the offline host continuity case.
  if (!entry?.shareSource || entry.shareSource.providerId !== providerId
    || (entry.offline && !entry.shareSource.offline)) return null;
  const source = entry.name.trim();
  const provider = entry.shareSource.providerLabel.trim();
  if (!source || !provider || source === sessionComputerId || isProviderShareAgentDeviceId(source)
    || isProviderShareAgentDeviceId(provider)) return null;
  return { computer, source, provider };
}
