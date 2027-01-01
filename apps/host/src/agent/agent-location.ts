import { isProviderShareAgentDeviceId } from '../../../desktop/src/shared/providerShare.js';
import type { createHostScheduleAgentLocation } from './scheduler-agent-location.js';

interface DeviceLocation {
  captureAccess(agentDeviceId: string): () => void;
  readRuntimeCatalog: ReturnType<typeof createHostScheduleAgentLocation>['readRuntimeCatalog'];
}

export interface HostAgentLocation extends DeviceLocation {
  prepareAccess(agentDeviceId: string): Promise<() => void>;
}

export function createHostTaskAgentLocation(devices: DeviceLocation, shares: HostAgentLocation): HostAgentLocation {
  return {
    captureAccess: agentDeviceId => isProviderShareAgentDeviceId(agentDeviceId)
      ? shares.captureAccess(agentDeviceId) : devices.captureAccess(agentDeviceId),
    prepareAccess: async agentDeviceId => isProviderShareAgentDeviceId(agentDeviceId)
      ? shares.prepareAccess(agentDeviceId) : devices.captureAccess(agentDeviceId),
    readRuntimeCatalog: (agentDeviceId, agentKind, model, providerId, runtimeSelection) =>
      isProviderShareAgentDeviceId(agentDeviceId)
        ? shares.readRuntimeCatalog(agentDeviceId, agentKind, model, providerId, runtimeSelection)
        : devices.readRuntimeCatalog(agentDeviceId, agentKind, model, providerId, runtimeSelection),
  };
}
